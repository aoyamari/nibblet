# Stocks Maxxing: paid preflight for tokenized stocks on Base

`GET /preflight?token=<symbol>&usd=<amount>` answers whether buying that tokenized stock with that much USDC would go
through right now, as an x402 paid call ($0.01 in USDC). The money goes to the vault contract (`payTo`), whose own
`buy()` enforces the same checks on chain. `server.mjs` serves it; `lib/chain.mjs` computes the verdict.

Live (Base Sepolia until the mainnet vault exists): `https://preflight.147-135-78-16.sslip.io`

## Endpoints

| Path | Price | What |
|---|---|---|
| `GET /health` | free | network, `payTo` (vault), asset, price, tokens on the allowlist, minimum amount, and a market-hours hint |
| `GET /preflight?token=&usd=` | $0.01 (x402 v2 `exact`, EIP-3009 USDC) | the verdict: `GO` or `NO_GO` with stable reason codes |

## When you are charged

You pay only for a verdict. The verdict is what is sold, so a `NO_GO` costs the same as a `GO`.

**Charged (200):**

- `GO`.
- `NO_GO` for any reason, including `MARKET_CLOSED` outside US market hours.

**Free, and never asked to pay:**

| Status | When |
|---|---|
| 400 | a token off the allowlist, a malformed amount, or an amount under the vault minimum (`BELOW_MINIMUM`) |
| 405 | any method other than GET, HEAD included |
| 413 | a GET with a body |
| 429 | rate limits (see below) |

**Not charged:**

| Status | When |
|---|---|
| 503 | the chain could not be read, or not within 15 s (`CHAIN_TIMEOUT`), so there is no verdict; retry |
| 502 | the facilitator did not verify in time (`FACILITATOR_TIMEOUT`) or failed (`FACILITATOR_UNAVAILABLE`) |
| 500 | an internal error |
| 499 | you closed the connection before the answer was computed |

A paid answer is never conditional. It has no `ETag`, and `If-None-Match` / `If-Modified-Since` are ignored, so you
always get the full body for your payment and never an empty 304.

**Check the market first, for free.** `GET /health` returns `market.open`, `market.why` (`WEEKEND`, `HOLIDAY`,
`BEFORE_OPEN`, `AFTER_CLOSE`, `EARLY_CLOSE`, `CALENDAR_UNKNOWN`; `OPEN` when open) and the New York time. That hint comes from the server clock. The paid verdict uses the block
time, and it is still sold, and charged, when the market is closed.

## One payment, one answer

An EIP-3009 authorization (payer, nonce) buys one answer.

- **Retrying with the same authorization never charges twice.**
  - The answer is stored the moment your payment settles, before it is sent. If your connection drops during
    settlement, retry with the same authorization: you get that answer and its `PAYMENT-RESPONSE` receipt.
  - It is kept for 10 minutes. The server writes it to disk, so a restart does not lose it.
  - "The same request" means the same token and the same amount: `usd=0.50` is `usd=0.5`.
  - The same authorization used for a different request gets a 402.
- **While a request with that authorization is running** (settlement included), a second one gets
  `409 PAYMENT_IN_FLIGHT`. Its `Retry-After` is how long the first request can still take.
- **If settlement fails, times out or its result is lost,** the server checks the chain. It looks for
  `AuthorizationUsed` plus `Transfer(payer → vault, price)` in the same transaction.
  - Paid: you get the answer and that transaction as the receipt.
  - Your nonce was spent on another transfer: `402 authorization_used_elsewhere`.
  - Not on chain, but the authorization can still be used (a transfer may be on its way): `502 SETTLEMENT_PENDING`, or
    `502 SETTLEMENT_UNKNOWN` when the chain cannot be read. Retry with the same authorization. Do not sign a new payment.
  - A 402 that tells you to pay again comes only once the authorization can never be used:
    - `authorization_expired`: its `validBefore` has passed with the nonce unused.
    - `settle_failed`: the settle transaction was mined and reverted. It is named in `PAYMENT-RESPONSE`, and the
      authorization still works on a retry.
- **The nonce must be 32 bytes of lowercase hex.** Only the v2 `PAYMENT-SIGNATURE` header counts. `X-PAYMENT` is ignored.

## Limits

All 429 responses carry `Retry-After`.

| Limit | Value |
|---|---|
| requests without a payment, per IP | 60 a minute |
| requests with a payment, per IP | 10 a minute |
| paid requests in flight, per IP | 4 |
| paid requests in flight, whole server | 20 (a slot lasts until the request has closed and its settlement ended) |
| failed settlements before a payer or IP is paused | 3 in 10 minutes, then paused for 10 minutes |

Only on-chain failures count toward a pause: a settle transaction that reverted, or a nonce spent on another
transfer. A facilitator error or timeout counts against no one.

Behind Caddy, the IP is the client's own address. It comes from `X-Forwarded-For`, which is trusted only when the
connection comes from loopback. The Caddy build on this VPS has no rate-limit module, so these limits live in the
server (a decision, not a gap).

Time bounds:

| Step | Bound |
|---|---|
| facilitator verify | 5 s; abandoned at once when you disconnect |
| chain read | 15 s |
| settlement | 15 s; after that, the chain decides |
| settlement check on chain | 5 s |

Connections to the Node process:

| Setting | Value |
|---|---|
| headers timeout | 5 s |
| request timeout | 10 s |
| keep-alive timeout | 5 s |
| max connections | 1,024 |

Behind Caddy these bound Caddy's connections to the process, not a client's connection to Caddy. The unit sets
`LimitNOFILE=4096`.

## Run

```
npm run server:check      # read-only: config, port, RPC, vault from deployments/, facilitator /supported
npm start                 # config/server.base.json; the VPS runs deploy/stocksmaxxing-preflight.service
npm run test:sim          # vault (simulation, Base mainnet state)
npm run test:chain        # lib/chain.mjs
npm run test:server       # server.mjs end to end against a simulated facilitator
npm run test:mutants      # every suite must catch every deliberate bug
```

Nothing in the tests sends a transaction. Keys are read from the environment or an env file inside the process and
are never printed. Logs are one JSON line per request with parsed values only, and every URL in them is cut to `[url]`.

### Roles on Base mainnet

| Role | Address | Key |
|---|---|---|
| owner (deployer) | `0xE6FeDE5E6f126029086aa1C040b281AE91Ac66cE` | P4 wallet |
| agent (may call `allocate` and `buy`) | `0x66e2311EB58a1C12189DF9fD2EFb5b3452F80AEd` | generated on the VPS, only in `/etc/stocksmaxxing/server.env` (root, 600) |
| opexWallet (receives opex) | `0x1E965fBd9bC21d93ef24D0C25a1069f45E506FEc` | none on the VPS, receive-only |

Both the agent and the opexWallet are immutable in the vault.

- **Deploy check.** `node deploy.mjs check config/vault.base.json` proves:
  - the agent key derives the configured agent;
  - opexWallet is neither the agent nor the deployer;
  - the agent's gas for 10 × (allocate + buy).
- **Server.** With an `agent` block in its config, the server loads the key at start. The key must derive that address
  and equal `vault.agent()`, otherwise the server does not start.
  - It then deletes `AGENT_PRIVATE_KEY` from its environment, and does so even without an `agent` block.
  - Only the address is printed.
  - The server holds the key but signs nothing with it yet.
