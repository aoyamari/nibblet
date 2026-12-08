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
| 503 | the chain could not be read, so there is no verdict; retry |
| 500 | an internal error |
| 499 | you closed the connection before the answer |

**Check the market first, for free.** `GET /health` returns `market.open`, `market.why` (`WEEKEND`, `HOLIDAY`,
`BEFORE_OPEN`, `AFTER_CLOSE`, `EARLY_CLOSE`, `CALENDAR_UNKNOWN`; `OPEN` when open) and the New York time. That hint comes from the server clock. The paid verdict uses the block
time, and it is still sold, and charged, when the market is closed.

## One payment, one answer

An EIP-3009 authorization (payer, nonce) buys one answer.

- **Retrying with the same authorization never charges twice.**
  - If it was settled, you get the same body and the same `PAYMENT-RESPONSE` receipt back, for 10 minutes.
  - The same authorization used for a different request gets a 402.
- **While a request with that authorization is running,** a second one gets `409 PAYMENT_IN_FLIGHT` with `Retry-After`.
- **If settlement times out or its result is lost,** the server checks the chain. It looks for `AuthorizationUsed` plus
  `Transfer(payer → vault, price)` in the same transaction.
  - Paid: you get the answer and that transaction as the receipt.
  - Not yet known: you get `502 SETTLEMENT_PENDING` or `502 SETTLEMENT_UNKNOWN`. Retry with the same authorization.
    Do not sign a new payment.
- **The nonce must be 32 bytes of lowercase hex.** Only the v2 `PAYMENT-SIGNATURE` header counts. `X-PAYMENT` is ignored.

## Limits

All 429 responses carry `Retry-After`.

| Limit | Value |
|---|---|
| requests without a payment, per IP | 60 a minute |
| requests with a payment, per IP | 10 a minute |
| paid requests in flight, whole server | 20 |
| authorizations held at once, whole server | 10,000 |
| failed settlements before a payer or IP is paused | 3 in 10 minutes, then paused for 10 minutes |

Behind Caddy, the IP is the client's own address (from `X-Forwarded-For`, trusted from loopback only). The Caddy build
on this VPS has no rate-limit module, so these limits live in the server.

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
