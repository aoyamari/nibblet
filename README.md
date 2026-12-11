# Nibblet: a paid preflight for tokenized stocks, and an agent that buys only on its own GO

Built for Base Stocks Maxxing Season, Agentic track. In the code and on the server the project is called
`stocksmaxxing`.

Nibblet sells one answer: `GET /preflight` costs $0.01 USDC over x402 and says `GO` or `NO_GO` for buying a B20
tokenized stock (NVDAc, AAPLc, GOOGLc, TSLAc) with USDC on Aerodrome right now. It checks US market hours, the age of
the Chainlink NAV feed, the canonical Aerodrome pool, the B20 transfer policy and a simulated `vault.buy`. Every
payment goes to a vault contract on Base mainnet that has no withdraw function. The vault splits each inflow: 30% to
a reserve that is never spent, 10% to opex (capped at $0.20 per UTC day and paid to a fixed opex wallet), and the
rest (60%) to an invest budget. The vault's agent spends that budget on B20 stocks through Aerodrome, and only when
the same preflight it sells answers `GO` for that buy. The vault then checks the allowlist, the budget, a per-token
cap (40% of all invest budget allocated so far, not of the vault's value), the feed age and a ±2% price deviation
again on chain.

## Live

| What | URL |
|---|---|
| Demo video, 2:46: the 402 terms, the vault, the agent's first run, `/verify.json` and the dashboard | https://github.com/aoyamari/nibblet/releases/tag/demo-v1 |
| Dashboard, free: the vault's position at the NAV feed, the agent's decisions, Basescan links | https://nibblet.netlify.app/dashboard |
| Verifier, free: the vault's money rebuilt from the chain and read on two providers | https://nibblet.netlify.app/verify.json |
| Preflight, $0.01: without a payment it answers 402 with the x402 payment terms | https://preflight.147-135-78-16.sslip.io/preflight?token=NVDAc&usd=0.50 |
| Health, free: payTo, price, tokens, minimum, market-hours hint | https://nibblet.netlify.app/health |

nibblet.netlify.app is a plain proxy to the same server; the paid endpoint is listed on its origin URL because the x402 terms name that URL.

Checked on 10 Dec 2026 at 05:25 UTC: `/health` 200, `/verify.json` 200 with status `OK` at block 68449619,
`/preflight` 402 without a payment.

| Role on Base mainnet | Address |
|---|---|
| Vault: the x402 `payTo`; Sourcify exact match | [0x66e05A882AB4C08E404c59E56399b74EE9A5626B](https://basescan.org/address/0x66e05A882AB4C08E404c59E56399b74EE9A5626B) |
| Agent: with the owner, the only caller of `allocate` and `buy`; immutable in the vault | [0x66e2311EB58a1C12189DF9fD2EFb5b3452F80AEd](https://basescan.org/address/0x66e2311EB58a1C12189DF9fD2EFb5b3452F80AEd) |
| Opex wallet: receives the opex; immutable in the vault; receive-only, no key on the server | [0x9599063056DF994490b919afC26b396879c8C38d](https://basescan.org/address/0x9599063056DF994490b919afC26b396879c8C38d) |
| Owner and deployer: besides `allocate` and `buy`, can only set a buy blackout | [0xE6FeDE5E6f126029086aa1C040b281AE91Ac66cE](https://basescan.org/address/0xE6FeDE5E6f126029086aa1C040b281AE91Ac66cE) |

Vault deploy: [0xcea3780d3a28104f42cf9c4e1ed31e37240f0ce2b5b2fe184ad61026c9bb06b3](https://basescan.org/tx/0xcea3780d3a28104f42cf9c4e1ed31e37240f0ce2b5b2fe184ad61026c9bb06b3),
block 68131665.

## On chain: the first vault buys (9 Dec 2026)

One agent cycle, `agent.mjs config/agent.base.json --send --mainnet`, started by hand by the builder on 9 Dec 2026 at
15:12 UTC (10:12 in New York, market open), before the timer below existed. Evidence:
`evidence/agent/agent-8453-2026-12-09T15-12-20-466Z-3186012-1-send.json`.

| Step | What happened | Tx |
|---|---|---|
| `allocate` | inflow $2.11 with the $0.01 payment as its one ref; reserve $0.633, opex $0.20 to the opex wallet, invest budget $1.277 | [0x9d4c9694039b6b07667e2880fb960cbe30db51d3e9dbceabdcf02400dc7dc7db](https://basescan.org/tx/0x9d4c9694039b6b07667e2880fb960cbe30db51d3e9dbceabdcf02400dc7dc7db) |
| buy NVDAc $0.50 | `GO`: feed 1,114 s old, quote deviation -0.33%. Received 0.0037713 NVDAc (raw 377130, 8 decimals) | [0xa893a1688095249bf87a525bb03b5b917c21a80a1c85d9be0fa53ad16fe2f3cf](https://basescan.org/tx/0xa893a1688095249bf87a525bb03b5b917c21a80a1c85d9be0fa53ad16fe2f3cf) |
| AAPLc $0.50 | `NO_GO` with `FEED_STALE` and `StalePrice`: the NAV feed was 57,392 s old (about 15.9 h), over the vault's 4 h limit (`MAX_FEED_AGE`). The vault would have reverted, so nothing was sent | none |
| buy GOOGLc $0.50 | `GO`: feed 5,003 s old, quote deviation +0.08%. Received 0.00175428 GOOGLc (raw 175428, 8 decimals) | [0x7cb5c02820ab6e80b9298f68d763d7c8861b498034dc162876cc006b069afe59](https://basescan.org/tx/0x7cb5c02820ab6e80b9298f68d763d7c8861b498034dc162876cc006b069afe59) |
| TSLAc | skipped `BUDGET_LEFT_UNDER_MINIMUM`: $0.277 budget left, under the vault's $0.50 minimum (`MIN_BUY`, a constant). Nothing was sent | none |

Where the $2.11 came from:

- $0.01: one paid `/preflight` call, made by the builder's own wallet (the owner) to test the payment path, settled by
  the CDP facilitator: [0x7ee1490b1d0229fa3d3fda08057a04b5b0982d30c26a83ea5969d20b315a8c0e](https://basescan.org/tx/0x7ee1490b1d0229fa3d3fda08057a04b5b0982d30c26a83ea5969d20b315a8c0e).
- $2.10: a builder seed, a plain USDC transfer, labelled "builder seed, not revenue" by the verifier:
  [0x6d4919d8c426f856d7c7c28f5c2b574d74bfce1062faaea1194a0c5368ee613a](https://basescan.org/tx/0x6d4919d8c426f856d7c7c28f5c2b574d74bfce1062faaea1194a0c5368ee613a).
  Without it no buy is possible: a first $0.50 buy needs an invest budget of $1.25 (see "Why a seed exists" below).

## The agent runs on its own

`deploy/stocksmaxxing-agent.timer` starts one agent cycle every 15 minutes (`agent.mjs config/agent.base.json --send
--mainnet`, a oneshot service). The builder enabled it on the server on 10 Dec 2026 at 05:06 UTC. `agent.mjs` decides
on every run whether to act. Its guards, in the order a run meets them:

1. Kill switch: while `/etc/stocksmaxxing/agent.disabled` exists, every run stops before any chain read. It is checked
   again right before every transaction.
2. NYSE hours on the wall clock (weekends, holidays, early closes). No buy within 15 minutes of the close.
3. One lock per agent key, so a manual run and a timer run never both sign.
4. At most 6 transactions per UTC day, counted from the agent's journal.
5. Agent ETH floor of 0.0002 ETH: under it the run stops until a human tops it up.
6. `minAllocateUsd` $0.10: a smaller inflow waits on the vault.
7. At most 2 allocates per UTC day.
8. A call (same kind, target and calldata) that reverted on chain today is not sent again today.
9. Dust floor of $0.01: a transfer under the x402 price is not a ref and does not count toward the $0.10.
10. At most 200 refs in one allocate (the 200 largest), so an allocate stays under its 14M gas cap.

On top of these, every buy needs `GO` from `lib/chain.mjs` `preflight()`, and the allocate and every buy are
simulated and read again on a second RPC provider at the same block. Any difference stops the run. Details are in the
"Agent" reference below.

A real line from the run log, `state/agent-8453-runs.jsonl` (not in git):

```json
{"at":"2026-12-10T05:15:02.869Z","mode":"send","code":0,"decision":"skip","why":"MARKET_CLOSED","detail":"BEFORE_OPEN, New York 2026-12-10 Thu 00:15","block":null,"tx":[]}
```

That is the timer's first run. Every run so far fell before the NYSE open and stopped there without reading the chain.
The timer has not sent a transaction yet.

## What the contract enforces vs what the agent enforces

Read from `contracts/Vault.sol`, the source of the deployed vault: Sourcify exact match, and the file has not changed
since the deploy on 9 Dec 2026.

**Every external or public function of the vault.**

| Function | Who may call it | What it does |
|---|---|---|
| `allocate(refs)` | agent or owner, anyone else reverts `NotOwner` (`:201-202`, `:360-362`) | splits the USDC that came in since the last allocate into reserve, opex and invest budget, and pays the opex out |
| `buy(token, usdIn)` | agent or owner (`:243-244`) | swaps `usdIn` of the invest budget for `token` on that token's route |
| `setBlackout(token, until)` | owner (`:288-292`) | blocks buys of `token` until `until`; moves no money |
| `check(token, usdIn)` | anyone, view (`:278`) | the reason `buy` would revert with |
| `tokens()`, `claimOf(authorizer, nonce)` | anyone, view (`:296`, `:300`) | the allowlist; whether a payment was claimed, and by which allocate |
| getters of the public state: `routes`, `spent`, `blackoutUntil`, `recordedBalance`, `reservedUSDC`, `investTotal`, `spentTotal`, `allocationCount`, `opexDay`, `opexUsedToday`, the 7 constants and the 6 immutables | anyone, view | read only |

**No other setter.** The allowlist and each token's route (feed, router, pool) are set in the constructor only
(`_addRoute` is private, called at `:195`). `owner`, `agent` and `opexWallet` are `immutable` (`:144-146`), and there is
no owner transfer. The contract has no proxy, no `delegatecall`, no `selfdestruct` and no `payable` function: it cannot
be upgraded. `setBlackout` is the only setter, and it can only stop buys.

**Where money can leave the vault.** Two calls, and nothing else:
1. USDC to the opex wallet, in `allocate` (`:234`). Opex is 10% of each inflow, capped at $0.20 per UTC day
   (`OPEX_PER_DAY`) so that no inflow, however large, sends more than $0.20 a day out to a wallet, and whatever the
   cap cuts off stays in the invest budget (`:224-229`: opex is cut to the room left today before
   `investTotal += inflow - reserve - opex`). That is why the first allocate gave $1.277 to invest, not 60% of $2.11
   ($1.266).
2. USDC to the token's pool, in `buy` (`:348-351`). The vault approves exactly `usdIn` to that token's fixed router
   and swaps with itself as the recipient. Its USDC must fall by exactly `usdIn` (`:264`, `:366-369`).

Shares never leave: the vault has no call that transfers or approves a stock token, it only reads balances. The
reserve is never spent, since `buy` spends only `investTotal - spentTotal` (`:335`). What a token's own contract lets
its issuer do is outside the vault.

**Which rule is checked where.** The contract checks every `buy`, whoever sends it. The agent's rules bind only
`agent.mjs`.

| Rule | Contract, on chain | `agent.mjs`, off chain |
|---|---|---|
| Caller is the agent or the owner | yes, `NotOwner` | |
| Token on the allowlist (fixed at deploy) | yes, `NotAllowed` | |
| Owner blackout | yes, `Blackout` | |
| Feed answer > 0, not in the future, at most 4 h old (`MAX_FEED_AGE`) | yes, `StalePrice` | the preflight also wants it 60 s younger |
| Budget: `usdIn` at most `investTotal - spentTotal` | yes, `ExceedsBudget` | |
| Per-token cap, 40% of `investTotal` (below) | yes, `CapExceeded` | |
| At least $0.50 (`MIN_BUY`) | yes, `BelowMinimum` | |
| Fill within ±2% of `usdIn` / feed (`amountOutMinimum` 98%), more than 0 | yes, `Deviation`, `ZeroAmount` | the preflight also checks a probe swap before sending |
| Vault USDC falls by exactly `usdIn` | yes, `Deviation` | |
| Each payment ref claimed once, refs within the inflow (`allocate`) | yes, `AlreadyClaimed`, `UnusedAuthorization`, `ClaimExceedsInflow` | |
| Split 30/10/60, opex at most $0.20 per UTC day (`allocate`) | yes | |
| **Buy only on a preflight `GO`, the market's and the vault's (`buyVerdict`)** | **no** | yes (`agent.mjs:579-581`, `:802-809`) |
| **US market hours** (NYSE calendar), and no buy in the last 15 min | **no** | yes (`:364-367` wall clock, `:811-815` block time) |
| **Canonical Aerodrome route and B20 transfer policy at buy time** | **no**, the route is checked once, at deploy | yes, in the preflight |
| **Kill switch file** | **no** | yes (`:90`, checked again before every transaction) |
| **At most 6 transactions per UTC day** | **no** | yes (`:91`, `:632`, `:665-666`) |
| **At most $0.50 per buy, one buy per token per cycle** | **no**, any `usdIn` within budget and cap | yes (`maxBuyUsd`, `:787-788`) |
| **A second RPC provider agrees** on state and simulations | **no** | yes (`:817-823`) |
| **ETH floor, fee cap, allocate gas cap, $0.10 minimum allocate, 2 allocates a day** | **no** | yes |

Every rule in **bold** is in `agent.mjs` only. The owner can call `allocate` and `buy` directly, and so can anyone
holding the agent key outside `agent.mjs`: such a call meets only the contract's checks. No preflight, no market hours,
no kill switch, no daily cap.

**The 40% cap: its basis.** From `Vault.sol:336`:

```
buy reverts CapExceeded when  (spent[token] + usdIn) × 10_000 > investTotal × CAP_BPS      CAP_BPS = 4_000
so a buy fits when            spent[token] + usdIn <= 40% × investTotal
```

- `investTotal` is the sum of the invest part of every allocate so far (`:229`). It only grows, and spending does not
  lower it.
- `spent[token]` is the USDC spent on that token, at cost (`:260`). It only grows.
- The basis is not the vault's value: not its USDC balance, not the reserve, not the shares at any price. The vault
  never reads its own value, and a price move changes nothing in the check.

Read live on Base mainnet at block 68538014 (10 Dec 2026, 10:19 UTC), where `/verify.json` reported status `OK`
(`evidence/readme_cap_live.json`):

| Value | USD |
|---|---|
| `investTotal` (one allocate so far) | $1.277 |
| cap per token: 40% × $1.277 | $0.5108 |
| `spent[NVDAc]` | $0.50, so $0.0108 of room is left |
| `spent[GOOGLc]` | $0.50, so $0.0108 of room is left |
| `spent[AAPLc]`, `spent[TSLAc]` | $0, with $0.5108 of room, but only $0.277 of budget is left, under the $0.50 minimum |
| for contrast, the vault's value: $0.91 USDC plus shares worth $0.994402 at the NAV feed (block 68538507) | about $1.90; 40% of it ($0.76) is **not** the cap |

## Security: audits, tests, mutants

Hermes, a second reviewer, attacked each part of the code. Every finding was fixed, or skipped by the builder with a
reason in the decision log. The cross-audit (`evidence/audit_silang_hermes.md`) checked rounds 1 to 4 against their fix
commits: no finding without a fix or a reason. The Hermes reports are in Indonesian.

| Round | Target | Report | Fixed in | Skipped |
|---|---|---|---|---|
| 1 | `contracts/Vault.sol` | reconstructed in the cross-audit from the diff and the mutants (the original report was lost) | `f5a9ad6` | none |
| 2 | `lib/chain.mjs` | reconstructed the same way | `aa6d05c` | C13 |
| 3 | `server.mjs`, two rounds | round 2 (S1 to S12) in the cross-audit | `a131962`, `c4c4990` | rate limit in Caddy |
| 4 | `agent.mjs` | #1 to #10, in the cross-audit | `b1e3600` | none |
| T8 | `lib/verify.mjs` and `/verify.json` | `evidence/t8_audit_findings.md`, F1 to F23 | `5b54265` | F8, F9, F23 |
| Timer | the agent timer and its guards | `evidence/hermes_attack_timer.md`, A1 to A6 | `54103b2` (A1 and A2) | A3, A4b, A4d, A5a, A5c |

What was skipped, and why:

- C13 (INFO): the vault does not check market hours on chain; the agent and the preflight do. No on-chain market-hours
  oracle was added.
- Rate limit in Caddy: the Caddy build on the server has no rate-limit module, and a custom build would also change
  another site served by that Caddy. The limits live in `server.mjs`.
- F8 (MEDIUM): the verifier's log cache does not survive a reorg deeper than 64 blocks. Close to impossible on Base, and
  the balance check (balance = all in - all out) would still fail, so the report would not say `OK`.
- F9 (LOW): the verifier pins the lower head of the two providers minus 3 blocks. An operating assumption.
- F23 (INFO): `/verify.json` and `/preflight` share one RPC client. An operating note.
- A5a (MEDIUM): the agent unit runs as `User=root`. It is sandboxed (no new privileges, an empty capability set, a
  read-only system, only `state/` and `evidence/agent/` writable); a dedicated user would mean changing the ownership of
  the key file and the journal close to the deadline.
- A4b (LOW-MEDIUM): the NYSE calendar is written into the code (2026 and 2027), so it misses an unscheduled closure. The
  kill switch is the tool for that, and the preflight answers `NO_GO` when a feed goes stale.
- A3 (LOW): the kill switch does not recall a transaction already broadcast. It stops the next step.
- A4d (LOW): the 15-minute close margin is counted from the block time, so a buy may be skipped about a minute early.
- A5c (LOW): `evidence/agent/` must exist before the unit starts. It is tracked in git.

Hermes marked the rest of A1 to A6 (A4a, A4c, A5b, A5d to A5f, A6a to A6c) safe or informational, and F3 to F7, F12 to
F14, F16 and F18 to F22 of T8 the same.

Tests and mutants per suite. Nothing in them sends a transaction: they run against simulated Base mainnet state
(`eth_simulateV1`) or read only. A mutant is one source file with one deliberate bug, often an audit fix undone; it is
caught when its suite fails on a test for that file.

| Suite | Code under test | Tests | Mutants caught | Mutant evidence |
|---|---|---|---|---|
| vault | `contracts/Vault.sol` | 182/182 | 9/9 | `evidence/t3_mutation_result.txt` |
| chain | `lib/chain.mjs` | 116/116 | 51/51 | `evidence/p3_mutation_chain.txt`, `evidence/p3_mutation_chain_rerun.txt` |
| server | `server.mjs` | 139/139 | 62/62 | `evidence/server_mutation_5b54265.txt`, `evidence/p2_server_mutation.txt`, `evidence/p3_mutation_server.txt` |
| agent | `agent.mjs` | 136/136 | 115/115 | `evidence/t11_floor_mutation.txt`, `evidence/p3_mutation_agent.txt` |
| deploy | `deploy.mjs` | 22/22 | 10/10 | `evidence/t3_mutation_result.txt` |
| verify | `lib/verify.mjs` | 66/66 | 38/38 | `evidence/p3_mutation_verify_dashboard_full.txt` |
| dashboard | `lib/dashboard.mjs`, `dashboard-export.mjs` | 50/50 | 22/22 | `evidence/p3_mutation_verify_dashboard_full.txt` |

The tests were last run on 10 Dec 2026 (`evidence/t3_sim_result.json`, `t5_chain_result.json`, `t6_server_result.json`,
`t10_agent_result.json`, `t4_deploy_roles_result.json`, `t8_verify_result.json`, `p2_dashboard_result.json`). Not every
mutant ran on the current version of its file:
- chain, 51: all ran on the current `lib/chain.mjs` (Paket 3). `retry-stale-price-null` survived the first run: since
  Paket 3 the hints cover the market reasons only, so the vault's `StalePrice` no longer reached a preflight test. A
  pure `retryAdvice(['StalePrice'])` test was added and the rerun caught it.
- verify, 38, and dashboard, 22 (20 on `lib/dashboard.mjs`, 2 on `dashboard-export.mjs`): all ran on the current files.
- server, 62: 4 ran on the current `server.mjs` (`body-no-agentVerdict`, `503-to-200` and the 2 `Retry-After` ones).
  Its Paket 3 change is comments and the discovery text only. The 14 dashboard and `/verify.json` cache mutants ran
  on the version just before it. The other 44 ran before both the dashboard routes and the `Retry-After` header of a
  503.
- agent, 115: 8 ran on the current `agent.mjs` (the 4 Paket 3 ones, `go-skipped`, `exec-only`, `unavailable-skip`,
  `no-close-margin`). The other 107 ran before Paket 3, which changed only how the buy gate reads and records the
  preflight.

A full run of every suite is due once more before the submission. `chain/exec-ignored` (the verdict is the market's
alone) is retired: since Paket 3 that is the design. Its opposite, `chain/verdict-includes-vault-budget`, is the bug
now, and `agent/agent-ignores-agentVerdict` keeps the agent bound to the vault's verdict.

## How Nibblet differs

In the public showcase as we read it on 7 Dec 2026 (111 projects, method and sources in `market-map.md`), 55 projects
were marked Demo, many of them on Base Sepolia, and 3 mentioned x402. We did not read other projects' contracts, so we
make no claim about who can withdraw from them. What Nibblet does, all of it checkable on chain:

- It runs on Base mainnet: real USDC, real B20 stocks, real Aerodrome pools.
- The vault has no withdraw function. The owner's only setter is a buy blackout, which can only stop buys. The reserve
  and the shares stay in the vault for good, for the builder too.
- The agent buys only on a `GO` from its own preflight, simulated on two RPC providers, and the vault checks again on
  chain.

## Limitations

- **Locked by design.** Money in the vault stays there for good: no withdraw, no upgrade, not even to fix a bug.
- **No outside revenue yet.** x402 revenue from anyone but the builder is $0.00; the $2.11 in is a seed and a self-test.
- **The GO gate is the agent's, not the contract's.** The vault does not check a preflight `GO` or market hours.
- **Four tokens.** NVDAc, AAPLc, GOOGLc and TSLAc, fixed at deploy; the vault cannot add another.
- **A test crashes instead of failing.** If the vault simulation gets NO_GO, `test/chain.sim.mjs` stops with a TypeError instead of failing cleanly (seen once under load in `evidence/p3_mutants_full.txt`).

---

# Reference

## The preflight

`GET /preflight?token=<symbol>&usd=<amount>` answers whether **the vault** could buy that much of that tokenized stock
right now, as an x402 paid call ($0.01 in USDC). The money goes to the vault contract (`payTo`), whose own `buy()`
enforces the same checks on chain. `server.mjs` serves it; `lib/chain.mjs` computes the verdict.

**Whose budget.** The only inputs are `token` and `usd`. There is no budget, wallet or address parameter, and the
caller's own USDC is never read. A buyer pays to know the market, not the state of the vault's wallet, so the answer
keeps the two apart:
- `verdict` and `reasons`: the market only. US market hours, the block's age, the NAV feed age (60 s inside the vault's
  4 h), the vault's blackout for the token, the canonical Aerodrome route, the B20 transfer policy and a probe swap of
  `usd` against the feed (deviation, premium). `marketVerdict` is the same value, kept so older clients do not break.
- `agentVerdict` `{ verdict, reasons, needsInflow }`: the vault's own buy, `vault.buy(token, usd)` simulated from the
  vault's agent at the same block. `server.mjs:825` passes no caller, so `lib/chain.mjs:674` uses the agent.
  `ExceedsBudget` and `CapExceeded` come from that simulation: the vault's invest budget left and its 40% per-token cap.
  `executableVerdict` is the same value as `agentVerdict.verdict`, kept as an alias. An amount under the vault's $0.50
  minimum never gets that far: it is refused for free, with a 400 before any payment (`server.mjs:735-738`).

Until Paket 3 (10 Dec 2026) `verdict` was `GO` only when both sides were, so while the vault's budget left was under
$0.50 every buyer got `NO_GO` with `ExceedsBudget`, even in a healthy market. On the real vault at block 68208125
(9 Dec 2026, 11:00 New York), TSLAc, NVDAc and GOOGLc were `NO_GO` before and are `verdict: GO` with
`agentVerdict: NO_GO (ExceedsBudget)` now (`evidence/p3_preflight_example.txt`, read only). The agent still needs both:
`agent.mjs` buys only when `verdict` and `agentVerdict.verdict` are `GO` (`buyVerdict`, `agent.mjs:579-581`). The
top-level `needsInflow` of Paket 1 moved to `agentVerdict.needsInflow`.

Live on Base mainnet since 9 Dec 2026 (Base Sepolia before): `https://preflight.147-135-78-16.sslip.io`

## Endpoints

| Path | Price | What |
|---|---|---|
| `GET /health` | free | network, `payTo` (vault), asset, price, tokens on the allowlist, minimum amount, and a market-hours hint |
| `GET /preflight?token=&usd=` | $0.01 (x402 v2 `exact`, EIP-3009 USDC) | `verdict`, `GO` or `NO_GO` with stable reason codes, for the market (hours, feed, block, route, policy, probe swap); the vault's own budget, cap and simulated buy apart in `agentVerdict` (see "Whose budget") |
| `GET /verify.json` | free | where the vault's USDC came from and went, rebuilt from the chain and read on two providers (see "Verifier") |
| `GET /dashboard`, `GET /dashboard.json` | free | the same report as a page (and its data): position, agent decisions, links (see "Dashboard") |

### What a verdict carries besides GO / NO_GO

All of it comes from reads the preflight already makes: no extra RPC call.

- **`retryAfterSec` and `retryAdvice`**, on a market `NO_GO` only, over the market reasons. They are **advisory**: a
  hint for when a wait could change the verdict, in seconds from the block of the answer. Nothing retries for you, and
  the vault's agent does not use them (its timer stays at 15 minutes).
  - `MARKET_CLOSED`: until the next NYSE open, 09:30 New York time, from the block time and the NYSE calendar
    (weekends, holidays, early closes, DST). Friday 16:30 ET gives Monday 09:30 ET.
  - `FEED_STALE`: 300 (the vault's own `StalePrice` comes with it, in `agentVerdict`: the 60 s margin is stricter).
    `BLOCK_STALE`: 15, also sent as the `Retry-After` header of that 503.
  - `retryAfterSec` is the largest of these time-based hints. Other reasons do not change it; they show `null` in
    `retryAdvice.byReason`. With no time-based reason, or a market closed past the NYSE calendar, it is `null`.
  - A blackout, a route, a policy or a deviation has no known end and may outlast the wait.
- **`agentVerdict.needsInflow`**: `true` when `ExceedsBudget` or `CapExceeded` is among the vault's reasons: whatever
  the wait, the vault needs USDC coming in before its agent can buy. It does not touch `verdict` or `retryAfterSec`. A
  closed market with an empty vault is `verdict: NO_GO` (`MARKET_CLOSED`, `retryAfterSec` to the open) and
  `agentVerdict: NO_GO` (`ExceedsBudget`, `needsInflow: true`); an open, healthy market with an empty vault is
  `verdict: GO`, no retry fields, and the same `agentVerdict`.
  - `CapExceeded` needs inflow, not time. The per-token cap is `CAP_BPS = 4_000`, 40% of the cumulative invest budget,
    a constant in the contract (`contracts/Vault.sol:137`, `:336`): no one can raise it, the owner included. Waiting
    changes neither side of the check. `spent[token]` only grows, and `investTotal` grows only when new USDC is
    allocated (`:229`). So the room under the cap comes back only with inflow. A smaller amount fits sooner, if the
    room left is still at least the $0.50 minimum buy.
- **`premium`**: the probe swap of your amount against the Chainlink NAV feed, per UI share (`uiMultiplier` applied):
  `pricePerShareDex`, `pricePerShareFeed`, `premiumBps` (signed, + = the DEX is dearer), `premiumUsdPerShare` and
  `premiumUsdForOrder` (what you pay above the feed value of what the swap returns). USD values are strings rounded
  toward zero to 6 decimals. `null` when there is no fill (feed answer 0, swap reverts).

Real answers, read only on mainnet, before and after Paket 3, are in `evidence/p3_preflight_example.txt` (the Paket 1
shape is in `evidence/p1_preflight_live_example.txt`). Trimmed, an open market with the vault's budget under $0.50:

```json
{
  "request": { "token": "TSLAc", "usd": "0.5" },
  "verdict": "GO", "marketVerdict": "GO", "executableVerdict": "NO_GO",
  "agentVerdict": { "verdict": "NO_GO", "reasons": [{ "code": "ExceedsBudget" }], "needsInflow": true },
  "reasons": [],
  "source": { "chainId": 8453, "block": "68208125", "blockTime": "1796832000" },
  "premium": { "premiumBps": -29 }
}
```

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
| x402 payments | $0.01: one paid `/preflight` call, made by the vault owner to test the payment path (the gate) | **test**: a self-payment, not a customer | `evidence/mainnet_gate.json`, settle tx `0x7ee1490b1d0229fa3d3fda08057a04b5b0982d30c26a83ea5969d20b315a8c0e` |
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
allocates it as unattributed inflow. It accepts that from any sender (`agent.mjs:395-412`). The `Allocated` event lists
only the x402 payments as refs, so on chain the seed shows as inflow without a payment.

A seed sent through an EIP-3009 wallet would be read as a payment and claimed as one. It has to be a plain `transfer`.

`lab/seed_check.mjs` is read-only:
- it lists every USDC transfer to the vault since its deploy block, other than the gate tx, with sender, amount, tx and
  class (plain or payment);
- base.org reads each one from its own receipt;
- both providers' vault balance must equal all USDC in minus all USDC out;
- `--from <address>` counts only that sender as seed.

## Dashboard

`GET /dashboard` is a page and `GET /dashboard.json` its data. Both are free, after the same per-IP limit as any request
without a payment (60 a minute). They have exactly three sections, no chart and no calculator:

1. **Vault position.** Per token held or bought: shares (UI units, `uiMultiplier` applied), cost basis (the sum of its
   `Purchased.usdIn`), value, and the difference in USD. The value is **valued with the Chainlink NAV feed, not the DEX
   sell value**: what the feed says the tokens are worth, not what a swap would pay for them. Then the vault's USDC
   (reserve, opex paid out, invest budget, invested, left), and the inflows apart, each under its own title: customer
   revenue (x402 from anyone but the builder and the vault roles), self-payment (x402 from the builder: a test) and
   the builder seed, which is not revenue. No row sums them under "x402 revenue" (dashboard version 2).
2. **Agent decisions.** Every `allocate` and buy step of a send run, with its verdict, reasons and transaction. The
   idle runs of the timer are one row per UTC day, counted by reason, not 96 rows.
3. **Links.** Basescan for every transaction and for the vault, agent, opex wallet, owner, tokens and feeds, and
   `/verify.json`.

**Where the data comes from.**
- Position and links: the `/verify.json` report, from the same cache and the same single computation. A dashboard
  request reads nothing from the chain itself; the page is at most 60 s behind the chain, like the report.
- Decisions: `dashboard-export.mjs` exports them from the agent's run log and the evidence of its send runs, into
  `state/dashboard-8453.json` (mode 644, set on the open file before it is written, so the umask does not matter). The
  agent's own files stay root-only (mode 600). The preflight service runs as an unprivileged user and reads only the
  export, never them. Only known fields are exported, each checked against its pattern (times, steps, verdicts, reason
  codes, amounts, addresses, tx hashes). The agent unit runs the export after each cycle (`ExecStopPost`, without the
  agent key in its environment).
- Missing or unreadable export: the page shows sections 1 and 3 and says the timeline is not exported yet. The log
  names the error code only.

**Safety.** Every string on the page is HTML-escaped. The page has no script, and its `Content-Security-Policy` is
`default-src 'none'` (inline style only). It shows no server path, environment or state file content beyond the
fields above.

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

From the owner, agent, opexWallet, deployer or a builder, an EIP-3009 payment, x402 or direct, gets the self-payment
label (`labels.selfPayment` in the report): a test, not a customer.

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

**Totals.** Since report version 4 they open with the three inflows that matter, apart and each labelled:
`customerRevenue` (x402 from anyone but the builder and the vault roles), `selfPayment` (x402 from them: a test) and
`seed`. Then `revenueX402`, labelled as every x402 payment with self-payments included, other, reserve, opex out,
invest budget, invested, unallocated (`balance - recordedBalance`), and each B20 token's `balanceOf(vault)`.

**NAV feeds (report version 3).** Each token also carries, at the pinned block: its decimals and Chainlink NAV feed from
the vault's own route (`vault.routes`), the feed's answer and `updatedAt`, and the token's `uiMultiplier`. They are read
with the rest of the state, so the two providers must agree on them too. The dashboard values the position with them.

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
- customer revenue 0.00; self-payment 0.01 (the gate, sent by a CDP facilitator signer), the only x402 payment;
- eip3009-direct 0.00;
- seed 2.10;
- reserve 0.633, opex out 0.20, invested 1.00 in 2 purchases (NVDAc 377130, GOOGLc 175428), 0.277 budget left;
- 0 unallocated.

The same chain read with no `facilitatorSigners` turns the gate into eip3009-direct and the x402 total into 0.00.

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
start is one cycle of `agent.mjs config/agent.base.json --send --mainnet`; `agent.mjs` decides whether to act. The
builder installed both units in `/etc/systemd/system` and enabled the timer on 10 Dec 2026 at 05:06 UTC.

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

