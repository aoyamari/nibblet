# Nibblet demo: script

Source of the narration for `demo/build.sh`, which reads this file. One `## scene:` block per scene:
`## scene: <id> | <visual>`, then the narration on lines that start with `> `. `{shown|spoken}` puts `shown` in the
subtitle and sends `spoken` to the TTS voice. Everything else in this file is notes, not narration.

Voice: edge-tts `en-US-AriaNeural`. One audio file per scene. Each scene lasts as long as its audio, plus 0.15 s before
and 0.2 s after. Subtitles are burned in.

Rules for the build:
- Read only. No transaction, no x402 payment, no agent run, no restart. The two `/preflight` calls in the terminal scene
  carry no payment and get the free 402 answer.
- `demo/facts.mjs` checks every number spoken below against the live endpoints and `evidence/agent/` before anything is
  recorded. The build stops if one no longer holds.

## scene: title | card

On screen: "Nibblet", one line on what it is, Base mainnet.

> This is Nibblet, a paid pre-trade check for agents that buy tokenized stocks on Base.

## scene: problem | card

On screen: three questions a plain swap never asks.

> An agent buying a tokenized stock with USDC usually just swaps. It never asks if the U.S. market is open, if the
> Chainlink price feed is hours old, or what premium the pool charges over the feed.

## scene: preflight | terminal

On screen (vhs, live): `curl /health | jq`; `curl -si /preflight` without a payment, showing `HTTP/2 402`; the decoded
`PAYMENT-REQUIRED` header (`scheme exact`, `network eip155:8453`, `amount 10000` = $0.01 USDC, `payTo` the vault).

Sources: price 10000 and payTo = vault, live `/health`; reason codes, README "The preflight".

> Nibblet sells that check as one call. Health is free. The preflight costs one cent, paid with {x402|x four oh two}.
> Without a payment, the server answers {402|four oh two}, with the price and the vault as the payee. A paid call
> returns {GO|go} or no-go, with reason codes for market hours, feed age, the route, the token's transfer policy, and a
> probe swap that shows the premium.

## scene: vault | card

On screen: inflow split 30 / 10 / 60, opex at most $0.20 per UTC day, 40% cap per token, no withdraw, vault address.

Sources: `contracts/Vault.sol:134-138` (RESERVE_BPS 3000, OPEX_BPS 1000, OPEX_PER_DAY 200000, CAP_BPS 4000,
MIN_BUY 500000); no withdraw, README "What stays locked".

> That cent goes to a vault contract on Base mainnet with no withdraw function. Each inflow is split: thirty percent
> reserve, ten percent operating costs, capped at twenty cents a day, and sixty percent invest budget. One token can
> take at most forty percent of all invest budget so far.

## scene: holdings | explorer-address

On screen: the vault's token holdings on Blockscout (base.blockscout.com). Basescan answers a headless browser with a
Cloudflare challenge (HTTP 403, "Just a moment..."), so the explorer is Blockscout, which reads the same chain.

Sources: `contracts/Vault.sol:139-140` (MAX_FEED_AGE 4 hours, DEVIATION_BPS 200), the checks in `check()`/`buy()`;
holdings, live `/verify.json` tokens (NVDAc 377130, GOOGLc 175428 raw).

> On every buy, the vault checks again: an allowlisted token, a feed under four hours old, the budget, the cap, and a
> fill within two percent of the feed. These are its holdings today.

## scene: agent | card

On screen: the decisions of the first send run, from
`evidence/agent/agent-8453-2026-12-09T15-12-20-466Z-3186012-1-send.json` (9 Dec 2026, 15:12 UTC): allocate $2.11 sent;
NVDAc GO, $0.50 sent; AAPLc NO_GO (FEED_STALE, StalePrice), feed 57392 s = 15.9 h old, skip; GOOGLc GO, $0.50 sent;
TSLAc skip BUDGET_LEFT_UNDER_MINIMUM.

The builder started that run by hand, before the timer existed (README "On chain: the first vault buys"). Since Paket
3 "GO" means the market verdict and the vault's agentVerdict are both GO.

> Nibblet's own agent spends that budget, and it only buys on a {GO|go}. Its first live run, started by the builder on
> December ninth: {Nvidia (NVDAc)|Nvidia}, {GO|go}, bought for fifty cents. {Apple (AAPLc)|Apple}, no-go: its feed was
> fifteen point nine hours old. {Google (GOOGLc)|Google}, {GO|go}, bought for fifty cents. {Tesla (TSLAc)|Tesla}, skipped:
> less than the fifty-cent minimum was left.

## scene: txs | explorer-tx

On screen: the three transactions of that run on Blockscout: allocate `0x9d4c9694…`, buy NVDAc `0xa893a168…`, buy
GOOGLc `0x7cb5c028…`.

Sources: the same evidence file (allocate inflow 2110000) and live `/verify.json` (allocation 1: inflow 2.11).

> Every step is a real transaction on Base mainnet: the allocate that split the two dollars eleven that came in, then
> both buys.

## scene: verify | terminal

On screen (vhs, live): `curl /verify.json | jq` with status, block, customer revenue, self-payment, builder seed,
invested and the two purchases. The provider names are left out.

Sources: live `/verify.json` (version 4).

> Don't take our word for the money. {verify.json|Verify dot json} rebuilds every dollar in and out of the vault from
> the chain, on two providers, and checks it against the vault's own numbers. Status: OK.

## scene: dashboard | dashboard

On screen: https://preflight.147-135-78-16.sslip.io/dashboard, scrolled slowly from the top.

Sources: README "Dashboard" (NAV feed value, not the DEX sell value; agent decisions with their reasons).

> The dashboard shows the same report for people: each position valued with the Chainlink {NAV|nav} feed, not a {DEX|dex}
> sell price, the vault's USDC, and the agent's decisions with their reasons.

## scene: honest | card

On screen: customer revenue $0.00; self-payment $0.01 (the builder, a test); builder seed $2.10 (not revenue); the GO
gate is the agent's, the contract does not check it.

Sources: live `/verify.json` totals (customerRevenue 0.00, selfPayment 0.01 with 1 payment, seed 2.10); README
"What the contract enforces vs what the agent enforces" and Limitations.

> Where it stands, plainly. Customer revenue: zero dollars. The only {x402|x four oh two} payment is a one-cent
> self-payment by the builder. The two dollars ten that funded the first buys is a builder seed, not revenue. And the
> {GO|go} rule is enforced by the agent, not by the contract.

## scene: close | card

On screen: the live URL, the vault address, `GET /preflight?token=NVDAc&usd=0.5` at $0.01 over x402.

> Nibblet. Check before you buy. Live on Base mainnet.
