# Stocks Maxxing: paid preflight for tokenized stocks on Base

`GET /preflight?token=<symbol>&usd=<amount>` answers whether buying that tokenized stock with that much USDC would go
through right now, as an x402 paid call ($0.01 in USDC). The money goes to the vault contract (`payTo`), whose own
`buy()` enforces the same checks on chain. `server.mjs` serves it; `lib/chain.mjs` computes the verdict.

Live on Base mainnet since 9 Dec 2026 (Base Sepolia before): `https://preflight.147-135-78-16.sslip.io`

## Endpoints

| Path | Price | What |
|---|---|---|
| `GET /health` | free | network, `payTo` (vault), asset, price, tokens on the allowlist, minimum amount, and a market-hours hint |
| `GET /preflight?token=&usd=` | $0.01 (x402 v2 `exact`, EIP-3009 USDC) | the verdict: `GO` or `NO_GO` with stable reason codes |
| `GET /verify.json` | free | where the vault's USDC came from and went, rebuilt from the chain and read on two providers (see "Verifier") |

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
npm run test:agent        # agent.mjs: dry-run and send cycles inside eth_simulateV1, read-only Base Sepolia
npm run test:deploy       # deploy.mjs mainnet role rules: opexWallet distinct, never sent a tx, no code (read only)
npm run test:mutants      # every suite must catch every deliberate bug
npm run agent:dry-run     # one agent cycle on Base mainnet, planned and simulated only
```

Nothing in the tests sends a transaction. Keys are read from the environment or an env file inside the process and
are never printed. Logs are one JSON line per request with parsed values only, and every URL in them is cut to `[url]`.

### Roles on Base mainnet

| Role | Address | Key |
|---|---|---|
| owner (deployer) | `0xE6FeDE5E6f126029086aa1C040b281AE91Ac66cE` | P4 wallet |
| agent (may call `allocate` and `buy`) | `0x66e2311EB58a1C12189DF9fD2EFb5b3452F80AEd` | generated on the VPS, only in `/etc/stocksmaxxing/server.env` (root, 600) |
| opexWallet (receives opex) | `0x9599063056DF994490b919afC26b396879c8C38d` | none on the VPS, receive-only |

Both the agent and the opexWallet are immutable in the vault. The opexWallet was replaced on 9 Dec 2026, before the
mainnet deploy. The previous one is retired, and `deploy.mjs` refuses it in any config (`RETIRED_ROLE_ADDRESSES`).

- **Deploy check.** `node deploy.mjs check config/vault.base.json` proves:
  - the agent key derives the configured agent;
  - opexWallet is neither the agent, the deployer nor the owner;
  - opexWallet has never sent a transaction (nonce 0, nothing pending) and has no code (no contract, no EIP-7702
    delegation); a balance is a WARN, since the vault pays opex there after deploy;
  - the agent's gas for 10 × (allocate + buy).
- **Server.** With an `agent` block in its config, the server loads the key at start. The key must derive that address
  and equal `vault.agent()`, otherwise the server does not start.
  - It then deletes `AGENT_PRIVATE_KEY` from its environment, and does so even without an `agent` block.
  - Only the address is printed.
  - The server holds the key but signs nothing with it yet.

## Mainnet money: revenue, seed, evidence

The vault is `0x66e05A882AB4C08E404c59E56399b74EE9A5626B` on Base mainnet:
- deploy tx `0xcea3780d3a28104f42cf9c4e1ed31e37240f0ce2b5b2fe184ad61026c9bb06b3`, block 68131665;
- Sourcify exact match;
- evidence in `evidence/mainnet_deploy.json`.

Two kinds of money go into the vault, and they are kept apart.

| Money in | Amount | Revenue? | Evidence |
|---|---|---|---|
| x402 payments | $0.01: one paid `/preflight` call, made by the vault owner to test the payment path (the gate) | **test, not traction**: a self-payment | `evidence/mainnet_gate.json`, settle tx `0x7ee1490b1d0229fa3d3fda08057a04b5b0982d30c26a83ea5969d20b315a8c0e` |
| Builder seed | 2.10 USDC, one plain USDC transfer, separate from x402 (decided 9 Dec 2026) | **builder seed, not revenue** | `evidence/seed.json`, written by `node lab/seed_check.mjs` once the transfer has landed |

**Why a seed exists.** The vault cannot make a first purchase from $0.01.
- `MIN_BUY = 500_000` ($0.50) is a constant in the contract (`contracts/Vault.sol:138`). No one can lower it, the owner
  included.
- The per-token cap is 40% of the cumulative invest budget (`contracts/Vault.sol:137`, `:336`). A first $0.50 buy
  therefore needs an invest budget of at least $1.25.
- $0.01 allocates to $0.003 reserve, $0.001 opex and $0.006 invest. Reaching $1.25 that way would take about 207 more
  paid calls.
- The seed plus the $0.01 is 2.11 USDC of inflow. It allocates to:
  - reserve $0.633;
  - opex $0.20, the daily cap;
  - invest $1.277, enough for $0.50 buys of two tokens.

**What stays locked.** About $1.91 of the 2.11 stays in the vault for good: the 30% reserve, the shares bought and any
unspent budget. The vault has no withdraw path. Only the opex ($0.20) leaves, to the opexWallet.

**How the agent sees the seed.** A plain transfer has no `AuthorizationUsed` before its `Transfer`, so `agent.mjs`
allocates it as unattributed inflow. It accepts that from any sender (`agent.mjs:306-318`). The `Allocated` event lists
only the x402 payments as refs, so on chain the seed shows as inflow without a payment.

A seed sent through an EIP-3009 wallet would be read as a payment and claimed as one. It has to be a plain `transfer`.

`lab/seed_check.mjs` is read-only:
- it lists every USDC transfer to the vault since its deploy block, other than the gate tx, with sender, amount, tx and
  class (plain or payment);
- base.org reads each one from its own receipt;
- both providers' vault balance must equal all USDC in minus all USDC out;
- `--from <address>` counts only that sender as seed.

## Verifier

`lib/verify.mjs` rebuilds the vault's money from the chain, read only. `GET /verify.json` serves it for free and
`node lab/verify.mjs` writes it to `evidence/verify.json`. The scan runs from `vault.deployBlock()` to one pinned
block: the lower head of the two providers, minus 3.

**Money in.** Every native USDC `Transfer` into the vault is put in one class. An EIP-3009 transfer is one where the
sender's `AuthorizationUsed` is the log right before the `Transfer`, in the same tx (the agent's own rule). Anyone
holding a signed authorization can submit it, so an EIP-3009 transfer counts as x402 revenue only through a
facilitator:

| Class | How it is told apart | Label |
|---|---|---|
| x402 | EIP-3009, and the tx was sent by a signer in the config's `facilitatorSigners`, or its hash is in the server's settle record | `x402 payment` |
| eip3009-direct | EIP-3009, submitted by anyone else | **eip3009-direct, not revenue** |
| seed | a plain transfer from a builder (default: `vault.owner()` and the deployer) | **builder seed, not revenue** |
| other | a plain transfer from anyone else | unattributed inflow, not revenue |

From the owner, agent, opexWallet, deployer or a builder, an EIP-3009 payment is labelled **self-payment, test not
traction**, x402 or direct.

- `facilitatorSigners` holds the 20 EVM signers that CDP's facilitator lists at `GET /supported`
  (`evidence/cdp_signers.json`, read 9 Dec 2026). The gate tx was sent by one of them.
- The settle record is the server's answer cache. It keeps a settlement for `doneTtlSec` (600 s) only, so it covers
  recent payments. The facilitator list is the lasting basis.

**Money out.** Every USDC transfer out is either opex (to the opexWallet, equal to that `Allocated.opex`) or a buy
(equal to that `Purchased.usdIn`). Anything else fails a check.

**Allocations and purchases.**
- Each `Allocated` takes the inflows logged since the previous one.
- Each `Purchased` lists its token, `amountIn`, `amountOut`, tx and the allocations its spent range falls in, plus
  `fundedBy`.
- `fundedBy` is exact per allocation: the vault keeps both the invest ranges and the spent ranges.
- Inside an allocation with several inflows, the split is pro rata and labelled `approx`.

**Totals.** x402 revenue (self-payment and customers apart), seed, other, reserve, opex out, invest budget, invested,
unallocated (`balance - recordedBalance`), and each B20 token's `balanceOf(vault)`.

**Two providers.**
- publicnode scans the logs.
- base.org reads every transaction found again from its own receipt. Its public endpoint refuses `eth_getLogs`.
- Both read the vault's getters and balances at the pinned block.

**Status**, the first that applies:
- `MISMATCH`: the two providers differ in any way. Also when a primary log is not in its own receipt, or a receipt
  holds a vault log or a USDC transfer to or from the vault that the primary's `eth_getLogs` did not return.
- `PROBLEMS`: a consistency check fails, for example balance ≠ in − out, the getters disagree with the events, an
  unbacked ref or an unexplained outflow.
- `UNVERIFIED`: the second provider could not be read (down, or another chain). The report comes from the primary
  alone, with the step and the error name in `unverified`. Never `OK`.
- `OK` otherwise.

**The server route.**
- `/verify.json` is free and sits under the same per-IP limits.
- One report is computed at a time and cached for 60 s, for the whole server. A new client IP neither starts a scan
  nor skips the cache.
- At most 100 requests wait for a computation. Beyond that the answer is `503 {"error":"VERIFY_BUSY"}` at once.
- A slow or failed read of the primary answers `503 {"error":"VERIFY_UNAVAILABLE"}` with a fixed message. The redacted
  detail goes to the log only. An `UNVERIFIED` report is still a 200.
- The report names providers by domain only: no URL, no key.

At block 68212308 (9 Dec 2026, after the first allocate and buys) `evidence/verify.json` says:
- status OK;
- x402 revenue 0.01, all of it the gate self-payment, sent by a CDP facilitator signer;
- eip3009-direct 0.00;
- seed 2.10;
- reserve 0.633, opex out 0.20, invested 1.00 in 2 purchases (NVDAc 377130, GOOGLc 175428), 0.277 budget left;
- 0 unallocated.

The same chain read with no `facilitatorSigners` turns the gate into eip3009-direct and x402 revenue into 0.00.

## Agent

`agent.mjs` is the vault's agent: it calls `allocate` when USDC came in and `buy` for the allowlisted tokens.

```
node agent.mjs config/agent.base.json                    # dry-run (default): plans and simulates, signs nothing
node agent.mjs config/agent.base.json --send --mainnet   # sends; refused without both flags and a chain 8453 config
node agent.mjs <config> ... --every 300                  # one cycle every 5 minutes; a cycle that stops ends the loop
```

`--send` has no testnet path: on any config other than Base mainnet it is refused (exit 2). Testnets and the tests use
dry-run, or the simulated chain in `test/agent.sim.mjs`.

**One instance.** Send mode takes a lock per agent key and chain, `state/agent-<chainId>-<address>.lock`, before it
reads the chain. A second send instance exits 2 at once. The lock file names its holder (pid, process start time,
boot id). When that process no longer runs (crash, `kill -9`, reboot), the next start removes the lock and takes it.
An unreadable lock counts as held. Dry-run takes no lock: it never signs.

**Config** (`config/agent.base.json`):

- `crossRpc`: a second https RPC from another provider than the server's. Required.
- `closeMarginSec`: 900 by default; 300 at least.
- `dropAfterSec`: 600 by default; 300 at least.
- `maxTxPerDay`: 6 by default, 1 to 50 (see below).
- `minAgentEth`: `"0.0002"` by default.
- `minAllocateUsd`: `"0.10"` by default, whole cents; `maxAllocatePerDay`: 2 by default, 1 to 20 (see below).

**One cycle.**

1. **Journal.** Every transaction this agent signed earlier without a known outcome is resolved first, from its
   receipt, the mempool and the agent's nonce. A hash that is still unclear stops the cycle: nothing is resent blind.
   - When the node answered another hash than the signed one, both are kept, and both are looked up.
   - A journal file that cannot be read or trusted stops the cycle (`JOURNAL_CORRUPT`), with the file's path. It is
     never reset: an empty journal forgets transactions in flight. It has to be checked against the chain and repaired
     or moved by hand.
2. **Allocate.** When the vault's USDC balance is above `recordedBalance`:
   - the payments behind it are read from chain logs: a USDC `Transfer` to the vault with the payer's
     `AuthorizationUsed` right before it in the same transaction, after the last `Allocated`;
   - the `Transfer` logs must add up to the whole inflow, or the allocate is not sent (`INFLOW_UNEXPLAINED`);
   - a transfer under $0.01 (`REF_FLOOR`, the x402 price) is dust: it is no ref, its payer is not looked up, and it
     does not count toward `minAllocateUsd`. An inflow over $0.10 only with its dust waits like any small inflow
     (`INFLOW_UNDER_MIN_ALLOCATE`). The count and USD of the dust go to the evidence and the run log (`DUST_IGNORED`);
     an allocate still takes it, as unattributed inflow. The agent refuses a server config whose `priceUsd` is under
     $0.01, so a real x402 payment is never dust;
   - at most 200 refs (`MAX_REFS`) go into one allocate: the largest payments, kept in chain order. The rest stays
     unattributed (`REFS_TRUNCATED`, with the count and USD left out in the evidence and the run log); the allocate
     still takes the whole inflow. A 200-ref allocate simulates at 10.51M gas (13.14M with the 25% margin), under
     `ALLOCATE_GAS_CAP` 14M;
   - `allocate(refs)` must succeed in `eth_simulateV1` from the agent before it is sent. The simulated `Allocated` must
     show that inflow and exactly those refs (authorizer, nonce and amount of each, in order). The landed event is
     checked the same way (`ALLOCATE_EVENT_MISMATCH`);
   - an allocate that cannot go (a read or log scan that fails, logs that do not explain the inflow, a simulation that
     reverts, disagrees with the second RPC or needs more than the gas cap, ETH short for its gas, a revert on chain)
     is recorded as `failed` with its reason, and the buys go on from the budget already allocated, exit 0. It still
     stops the cycle when its fate is unknown (`TX_UNKNOWN`), on a nonce gap or change (a foreign tx on the agent
     key), a fee over the cap, or a landed `Allocated` that is not the one sent.
3. **Buys.** At most one buy per token per cycle:
   - `usdIn = min(maxBuyUsd, budget left, the token's room under the 40% cap)`, in whole cents; under the vault minimum
     the token is skipped;
   - a buy is sent only on GO from `lib/chain.mjs` `preflight()`: market open (NYSE calendar, block time), feed age,
     blackout, canonical route, B20 policy, quote deviation, and `vault.buy` simulated from the agent;
   - no buy when the market closes within `closeMarginSec` (15 minutes by default) of the pinned block; the vault does
     not know market hours.

**Second RPC.** The same facts are read again from `crossRpc`, at the same block:

- the block hash;
- the vault state: USDC balance, so the inflow, `recordedBalance`, budget and spent per token;
- the `allocate` simulation: status, return data and every log;
- each buy that would be sent: `vault.buy` succeeds with the same amount received.

Any difference stops the cycle (`RPC_MISMATCH`).

**Fail-closed.** These stop the cycle (exit 1) and nothing more is sent: a failed read, a lagging block, a nonce gap
(pending ≠ latest), `maxFeePerGas` over `maxFeeGwei`, too little ETH (gas × maxFee + 2 × L1 fee), a simulation that
reverts, a reverted receipt, or no receipt. Also: the two RPCs disagree, or the journal is corrupt.

**Sending.**

- Each transaction is signed locally with an explicit nonce and gas = simulated gas × 1.25.
- Right before signing, the fees are read again and checked against `maxFeeGwei`, then the nonce is read again
  (latest and pending must still be the planned nonce, else `NONCE_CHANGED`).
- Its journal entry (`state/agent-<chainId>.json`, mode 600, not in git) is written after signing and before the
  broadcast, and the cycle waits for the receipt before the next step.

**Dry-run** is read-only:

- each planned buy is judged after the allocate and buys planned before it, so the plan is the one a send would
  follow at that block;
- it neither resolves nor writes the journal: with open transactions in it, it stops `JOURNAL_PENDING`;
- its evidence and its output line say `dry-run, belum on-chain`.

**Output.** One evidence file per cycle (`evidence/agent/`, mode 600, written atomically like the journal) holds
addresses, hashes, verdicts and amounts only. A run that ends at a guard (below) writes none. The
key comes from the config's `agent` block (the environment, else `/etc/stocksmaxxing/server.env`), must be
`vault.agent()`, and is never printed.

### Autonomous runs (timer)

`deploy/stocksmaxxing-agent.timer` starts `deploy/stocksmaxxing-agent.service` every 15 minutes, around the clock. Each
start is one cycle of `agent.mjs config/agent.base.json --send --mainnet`; `agent.mjs` decides whether to act. Both
units live in the repo only; the builder installs them.

The unit runs as root in `/root/stocksmaxxing`, not as a DynamicUser like the preflight. The journal, the lock and
the evidence of manual `--send` runs are root-owned (mode 600) there, and the timer must use the same files: one lock
and one journal, so a manual run and a timer run never both sign. Only `state/` and `evidence/agent/` are writable.
The CDP credentials from the shared env file are unset for the agent.

Guards, in the order a run meets them:

| Guard | Where | Outcome |
|---|---|---|
| Kill switch: `/etc/stocksmaxxing/agent.disabled` exists, or cannot be checked | before the lock and any chain read | skip `KILL_SWITCH`, exit 0 |
| NYSE closed on the wall clock (weekend, holiday, before 09:30 or after the close ET) | before the lock and any chain read | skip `MARKET_CLOSED`, exit 0 |
| Lock held by another instance (a manual run, a slow timer run) | before any chain read | refused `LOCK_HELD`, exit 2 |
| `maxTxPerDay` transactions already sent this UTC day (journal: open and settled, landed, reverted or dropped) | after the journal is resolved, no chain read | skip `DAILY_TX_CAP`, exit 0 |
| Agent ETH under `minAgentEth` | before the vault is read | stop `AGENT_ETH_UNDER_FLOOR`, exit 1 (top up by hand) |
| Inflow under `minAllocateUsd` (dust, Hermes timer A1) | after the vault state, before any log scan | no allocate: the dust waits on the vault; buys go on from the allocated budget |
| `maxAllocatePerDay` allocates already sent this UTC day (reverted and dropped count) | same | no allocate; buys go on from the allocated budget |
| No allocate (none of the above, or no inflow) and budget left under the vault minimum ($0.50) | same | skip `NO_INFLOW_BUDGET_UNDER_MINIMUM`, `INFLOW_UNDER_MIN_ALLOCATE` or `ALLOCATE_DAILY_CAP`, exit 0 |
| The same call (kind, target, calldata) reverted on chain this UTC day (Hermes timer A2) | before that step's simulation | that step skipped `SKIP_REVERTED_TODAY`, the others go on |
| Transfers under $0.01 (dust) | after the log scan | no ref, not counted toward `minAllocateUsd` (`DUST_IGNORED`); under it without the dust: no allocate, idle when the budget is under the minimum |
| More than 200 payment refs of $0.01 or more since the last allocate | after the log scan | the 200 largest go into the allocate, the rest stays unattributed (`REFS_TRUNCATED`) |
| The allocate fails before or on chain (see Allocate above) | before signing, or at its receipt | allocate `failed`, the buys go on, exit 0 |
| Kill switch, then the daily cap, again | right before each transaction (allocate, every buy) | that step and the rest of the cycle skipped, exit 0 |

The fixed path of the kill switch is not a config key, so no config can move it. Dry-run passes the same guards,
and its planned calls count toward the cap, but it writes no run log.

**Run log.** Every send run prints one line (`journalctl -u stocksmaxxing-agent`) and appends one JSON line to
`state/agent-8453-runs.jsonl` (mode 600, not in git): `at`, `mode`, `code`, `decision`, `why`, `block`, `tx`, and
`allocate` (`decision`, `why`, `refs`, plus `refsLeftOut` and `usdLeftOut` after a truncation, `dustIgnored` and
`dustUsd` when dust came in) when an allocate was tried. The `decision` is `skip`, `sent`, `no-tx`, `stopped` or `refused`.

**A stop is not the end.** With `--every`, a cycle that stops ends the loop. Under the timer, the next run 15 minutes
later tries again, and the unit shows `failed` meanwhile. A reverted call is not sent again the same UTC day (each
journal entry keeps the keccak256 of its calldata); the daily cap bounds everything else at 6 transactions a day.

**Dust and x402 revenue.** With `minAllocateUsd` $0.10, a $0.01 preflight payment is not allocated on its own: it waits
on the vault until $0.10 has come in, then one allocate takes all of it with every payment as a ref (the 200 largest,
past 200). Each ref costs about 52.5k gas (two fresh storage slots); with the $0.01 floor, 200 refs mean at least $2
paid into the vault, so dust sent on purpose costs the agent no ref gas and cannot start an allocate. A stop that needs a human (corrupt journal, a nonce used elsewhere) repeats on every run without
sending anything.

At the first mainnet dry-run with these guards (9 Dec 2026, block 68227774), the run skipped
`NO_INFLOW_BUDGET_UNDER_MINIMUM`: no inflow, and $0.277 budget left after the first two buys.

