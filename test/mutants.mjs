// Mutation check for all five suites. Each mutant is one source file with one deliberate bug, run through its
// unchanged suite in a throwaway copy of the project. SIMULATION / READ ONLY, like the suites themselves.
//
//   node test/mutants.mjs [vault|chain|server|agent|deploy|verify|dashboard|export ...] [--only name,...] [--jobs N] [--out file] [--dry]   (--dry: only check that every patch applies)
//     writes evidence/t3_mutation_result.txt (or --out, e.g. for a partial run); exit 0 only if every mutant run is caught
//
// Caught = the suite exits 1 with at least one failure tagged for its target ([VAULT], [CHAIN], [SERVER], [AGENT], [DEPLOY]) and no
// [HARNESS] failure. A mutant that does not compile, or a harness failure, counts as INVALID (not caught), so a
// broken patch can never pass for a kill. Every patch text must occur exactly once in the current source.
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { redact } from '../lib/chain.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const TARGETS = {
  vault: { file: 'contracts/Vault.sol', suite: 'test/vault.sim.mjs', tag: 'VAULT' },
  chain: { file: 'lib/chain.mjs', suite: 'test/chain.sim.mjs', tag: 'CHAIN' },
  server: { file: 'server.mjs', suite: 'test/server.sim.mjs', tag: 'SERVER' },
  agent: { file: 'agent.mjs', suite: 'test/agent.sim.mjs', tag: 'AGENT' },
  deploy: { file: 'deploy.mjs', suite: 'test/deploy.sim.mjs', tag: 'DEPLOY' },
  verify: { file: 'lib/verify.mjs', suite: 'test/verify.sim.mjs', tag: 'VERIFY' },
  dashboard: { file: 'lib/dashboard.mjs', suite: 'test/dashboard.sim.mjs', tag: 'DASHBOARD' },
  export: { file: 'dashboard-export.mjs', suite: 'test/dashboard.sim.mjs', tag: 'DASHBOARD' },
};

const STALE = `        (, int256 answer,, uint256 updatedAt,) = IFeed(r.feed).latestRoundData();
        if (answer <= 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > MAX_FEED_AGE) {
            return (StalePrice.selector, 0);
        }
`;
const MIN_BUY_LINE = '        if (usdIn < MIN_BUY) return (BelowMinimum.selector, 0);\n';
const EFFECTS = `        // Effects before the swap (CEI): a callback during the swap already sees this buy as spent.
        uint256 spentFrom = spentTotal;
        spentTotal = spentFrom + usdIn;
        spent[token] += usdIn;
        recordedBalance -= usdIn;

`;
const OUTFLOW_LINE = '        _checkOutflow(usdcBefore, usdIn);\n';

// [target, name, what it undoes, [[old, new], ...]]
const MUTANTS = [
  ['vault', 'order', 'StalePrice checked after BelowMinimum again (old R6 order; undoes Hermes #2)', [[STALE, ''], [MIN_BUY_LINE, MIN_BUY_LINE + STALE]]],
  ['vault', 'open', 'allocate without _onlyAgentOrOwner (permissionless again; undoes Hermes #1)',
    [['    function allocate(Ref[] calldata refs) external nonReentrant returns (uint256 id) {\n        _onlyAgentOrOwner();\n', '    function allocate(Ref[] calldata refs) external nonReentrant returns (uint256 id) {\n']]],
  ['vault', 'mult', 'expected amount times uiMultiplier (UI units instead of raw; undoes Hermes #4)',
    [['/ (price * 1e6);', '* IERC8056(token).uiMultiplier() / 1e18 / (price * 1e6);']]],
  ['vault', 'minout', 'amountOutMinimum back to 0 (undoes audit #1)',
    [['_swap(r, token, usdIn, expected * (10_000 - DEVIATION_BPS) / 10_000);', '_swap(r, token, usdIn, 0);']]],
  ['vault', 'guard', 'nonReentrant does nothing, CEI kept (undoes the lock of audit #3)',
    [['    modifier nonReentrant() {\n        if (_locked) revert Reentrancy();\n        _locked = true;\n        _;\n        _locked = false;\n    }', '    modifier nonReentrant() {\n        _;\n    }']]],
  ['vault', 'cei', 'buy effects moved after the swap, lock kept (undoes the CEI of audit #3)',
    [[EFFECTS, ''], [OUTFLOW_LINE, OUTFLOW_LINE + EFFECTS.split('\n').slice(1).join('\n')]]],
  ['vault', 'blackoutinv', 'setBlackout asserts the money invariants again (undoes audit #9)',
    [['        emit BlackoutSet(token, until);\n', '        emit BlackoutSet(token, until);\n        _checkInvariants();\n']]],
  ['vault', 'zero-expected', 'buy swaps although the feed-implied amount is 0 (undoes Hermes chain #3)',
    [['        if (expected == 0) revert ZeroAmount(); // a feed this high buys nothing for usdIn; never swap for zero\n', '']]],
  ['vault', 'zero-received', 'buy accepts receiving 0 tokens (undoes Hermes chain #3)', [['        if (received == 0) revert ZeroAmount();\n', '']]],

  ['chain', 'default-go', 'a failed read answers GO', [['    return finish(out, true);', "    out.marketVerdict = 'GO';\n    out.executableVerdict = 'GO';\n    return finish(out);"]]],
  ['chain', 'dev-const', 'deviation limit hard-coded 200 instead of the vault getter', [['deviationVerdict(q.amountOut, expected, params.limits.deviationBps)', 'deviationVerdict(q.amountOut, expected, 200n)']]],
  ['chain', 'age-const', 'feed age hard-coded 4h instead of the vault getter', [['feedVerdict(answer, updatedAt, timestamp, params.limits.maxFeedAge - FEED_MARGIN)', 'feedVerdict(answer, updatedAt, timestamp, 14_400n - FEED_MARGIN)']]],
  ['chain', 'no-chain', 'no chainId check', [['if (id !== ctx.chainId) throw', 'if (false) throw']]],
  // Paket 3: `verdict` is the market's on purpose (the old exec-ignored mutant is now the design). Hermes #1 lives on in
  // agent.mjs buyVerdict (agent/agent-ignores-agentVerdict below); its opposite is the bug here.
  ['chain', 'verdict-includes-vault-budget', 'PAKET 3: the buyer\'s verdict includes the vault\'s own buy again (budget, cap, minimum)', [["out.verdict = !failed && out.marketVerdict === 'GO' ? 'GO' : 'NO_GO';", "out.verdict = !failed && out.marketVerdict === 'GO' && out.executableVerdict === 'GO' ? 'GO' : 'NO_GO';"]]],
  ['chain', 'reasons-include-vault', 'PAKET 3: the top-level reasons list the vault\'s codes too (ExceedsBudget next to market codes)', [["out.reasons = [...out.market.reasons];", "out.reasons = [...out.market.reasons, ...out.executable.reasons];"]]],
  ['chain', 'agent-verdict-market-reasons', 'PAKET 3: agentVerdict carries the market reasons, not the vault\'s', [["reasons: [...out.executable.reasons], needsInflow", "reasons: [...out.market.reasons], needsInflow"]]],
  ['chain', 'retry-over-vault-reasons', 'PAKET 3: retry hints over the vault reasons too (ExceedsBudget back in byReason)', [["const advice = retryAdvice(out.reasons.map((r) => r.code), out.source?.blockTime);", "const advice = retryAdvice([...out.reasons, ...out.executable.reasons].map((r) => r.code), out.source?.blockTime);"]]],
  ['chain', 'all-reasons-dup', 'PAKET 3: allReasons (the agent\'s record) lists a code twice when both sides carry it', [["...(v.agentVerdict?.reasons ?? []).filter((r) => !market.some((m) => m.code === r.code && Object.keys(r).length === 1))]", "...(v.agentVerdict?.reasons ?? [])]"]]],
  ['chain', 'no-delta', 'a successful buy() is trusted without the USDC delta (undoes Hermes #1)', [["  if (usdcAfter > usdcBefore || usdcBefore - usdcAfter !== usdIn) problems.push('BUY_USDC_DELTA');\n", '']]],
  ['chain', 'no-event', 'a successful buy() is trusted without Purchased (undoes Hermes #1)', [["ev.args.received !== received) problems.push('BUY_NO_EVENT');", "ev.args.received !== received) problems.length;"]]],
  ['chain', 'zero-dev', 'deviationVerdict accepts zero amounts (undoes Hermes #3)', [['const ok = expected > 0n && received > 0n\n', 'const ok = true\n']]],
  ['chain', 'no-expected-zero', 'a zero expected amount is reported as plain DEVIATION (undoes Hermes #3)', [["mReason('EXPECTED_ZERO');", "mReason('DEVIATION');"]]],
  ['chain', 'cal-jul5', '2027-07-05 (Independence Day observed) missing (undoes Hermes #4)', [["'2027-06-18', '2027-07-05', ", "'2027-06-18', "]]],
  ['chain', 'cal-fail-open', 'a year outside the calendar trades as normal (undoes Hermes #4)',
    [["  const cal = NYSE[Number(p.year)];\n  if (!cal) return { open: false, why: 'CALENDAR_UNKNOWN', ...at };\n", '  const cal = NYSE[Number(p.year)] ?? { holidays: [], early: [] };\n']]],
  ['chain', 'no-early', 'early closes ignored (undoes Hermes #4)', [['const close = cal.early.includes(ymd) ? 13 * 60 : 16 * 60;', 'const close = 16 * 60;']]],
  ['chain', 'no-dst', 'New York fixed at UTC-5, no DST (undoes Hermes #4)', [["timeZone: 'America/New_York'", "timeZone: 'Etc/GMT+5'"]]],
  ['chain', 'no-lag', 'a stale block is used (undoes Hermes #5)', [['    if (lag > MAX_BLOCK_LAG) throw', '    if (false) throw']]],
  ['chain', 'no-caller', 'any caller is simulated (undoes Hermes #10)', [['const callerOk = same(who, params.agent) || same(who, params.owner);', 'const callerOk = true;']]],
  ['chain', 'no-redact', 'redact returns the text unchanged, URL and key included (undoes Hermes #15)', [["  let s = String(text ?? '').replace(URL_RE, '[url]');", "  let s = String(text ?? '');\n  return s;"]]],
  ['chain', 'redact-host-kept', 'URLs cut to scheme://host:port again, host kept (undoes Hermes server #6)',
    [["  let s = String(text ?? '').replace(URL_RE, '[url]');", "  let s = String(text ?? '').replace(URL_RE, (u) => { try { const x = new URL(u); return `${x.protocol}//${x.host}`; } catch { return '[url]'; } });"]]],

  ["chain", "next-open-no-holiday", "PREMIUM/RETRY: next open ignores NYSE holidays", [["if (d.getUTCDay() === 0 || d.getUTCDay() === 6 || cal.holidays.includes(ymd)) continue;", "if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;"]]],
  ["chain", "next-open-no-weekend", "PREMIUM/RETRY: next open ignores weekends", [["if (d.getUTCDay() === 0 || d.getUTCDay() === 6 || cal.holidays.includes(ymd)) continue;", "if (cal.holidays.includes(ymd)) continue;"]]],
  ["chain", "next-open-est-only", "PREMIUM/RETRY: next open always 14:30Z (EST): DST ignored", [["[13, 14].map((h) => Date.UTC(y, m - 1, day, h, 30) / 1000).find((t) => { const p = nyParts(t); return p.hour === '09' && p.minute === '30'; })", "Date.UTC(y, m - 1, day, 14, 30) / 1000"]]],
  ["chain", "next-open-early-close", "PREMIUM/RETRY: a day before its 16:00 ET close still opens today (early closes forgotten)", [["if (open >= now) return BigInt(open);", "if (open + 23_400 >= now) return BigInt(open);"]]],
  ["chain", "next-open-0930-boundary", "PREMIUM/RETRY: the next open strictly after the block time, so MARKET_CLOSED at 09:30:00 ET waits a day, not 0 (Hermes P1 P2)", [["if (open >= now) return BigInt(open);", "if (open > now) return BigInt(open);"]]],
  ["chain", "next-open-unknown-year", "PREMIUM/RETRY: a day outside the NYSE calendar counts as an open at 14:30Z (fail-open)", [["    if (!cal) return null;\n    const ymd", "    if (!cal) return BigInt(Date.UTC(y, m - 1, day, 14, 30) / 1000);\n    const ymd"]]],
  ["chain", "retry-market-fixed", "PREMIUM/RETRY: MARKET_CLOSED -> a fixed hour, not the next open", [["byReason[code] = next === null ? null : Number(next - BigInt(blockTime));", "byReason[code] = 3600;"]]],
  ["chain", "retry-wall-clock", "PREMIUM/RETRY: MARKET_CLOSED counted from the wall clock, not the block time", [["Number(next - BigInt(blockTime))", "Number(next - BigInt(Math.floor(Date.now() / 1000)))"]]],
  ["chain", "retry-feed-null", "PREMIUM/RETRY: FEED_STALE gets no hint (null)", [["export const RETRY_AFTER = Object.freeze({ FEED_STALE: 300, StalePrice: 300, BLOCK_STALE: 15 });", "export const RETRY_AFTER = Object.freeze({ StalePrice: 300, BLOCK_STALE: 15 });"]]],
  ["chain", "retry-stale-price-null", "PREMIUM/RETRY: the vault StalePrice gets no hint, so FEED_STALE + StalePrice -> null", [["export const RETRY_AFTER = Object.freeze({ FEED_STALE: 300, StalePrice: 300, BLOCK_STALE: 15 });", "export const RETRY_AFTER = Object.freeze({ FEED_STALE: 300, BLOCK_STALE: 15 });"]]],
  ["chain", "retry-block-stale-null", "PREMIUM/RETRY: BLOCK_STALE gets no hint (null)", [["export const RETRY_AFTER = Object.freeze({ FEED_STALE: 300, StalePrice: 300, BLOCK_STALE: 15 });", "export const RETRY_AFTER = Object.freeze({ FEED_STALE: 300, StalePrice: 300 });"]]],
  ["chain", "retry-any-null", "PREMIUM/RETRY: every reason counts in the max, so a budget or cap reason nulls the wait (the rule before this revision)", [["const timed = Object.keys(byReason).filter((c) => c === 'MARKET_CLOSED' || c in RETRY_AFTER).map((c) => byReason[c]);", "const timed = Object.values(byReason);"]]],
  ["chain", "retry-min", "PREMIUM/RETRY: the smallest hint wins instead of the largest", [["const retryAfterSec = timed.length === 0 || timed.includes(null) ? null : Math.max(...timed);", "const retryAfterSec = timed.length === 0 || timed.includes(null) ? null : Math.min(...timed);"]]],
  ["chain", "retry-on-go", "PREMIUM/RETRY: retry fields on a GO too", [["  if (out.verdict === 'NO_GO') {\n    const advice", "  if (true) {\n    const advice"]]],
  ["chain", "retry-not-advisory", "PREMIUM/RETRY: the hint is not marked advisory (no flag, no note)", [["out.retryAdvice = { advisory: true, byReason: advice.byReason, note: RETRY_NOTE };", "out.retryAdvice = { byReason: advice.byReason };"]]],
  ["chain", "premium-sign", "PREMIUM/RETRY: premium sign flipped (+ = DEX cheaper)", [["const D = usdIn * td * fd - amountOut * answer * ud;", "const D = amountOut * answer * ud - usdIn * td * fd;"]]],
  ["chain", "premium-bps-usdin", "PREMIUM/RETRY: premiumBps over the order amount, not over the feed value of the fill", [["premiumBps: Number((D * 10_000n) / (amountOut * answer * ud)),", "premiumBps: Number((D * 10_000n) / (usdIn * td * fd)),"]]],
  ["chain", "premium-dex-raw", "PREMIUM/RETRY: DEX price per raw token, uiMultiplier not applied", [["pricePerShareDex: M ? usd6((usdIn * td * E18 * M6) / (ud * amountOut * M)) : null,", "pricePerShareDex: M ? usd6((usdIn * td * M6) / (ud * amountOut)) : null,"]]],
  ["chain", "premium-feed-raw", "PREMIUM/RETRY: feed price per raw token, uiMultiplier not applied", [["pricePerShareFeed: M ? usd6((answer * E18 * M6) / (fd * M)) : null,", "pricePerShareFeed: M ? usd6((answer * M6) / fd) : null,"]]],
  ["chain", "premium-per-share-raw", "PREMIUM/RETRY: premium per raw token instead of per UI share", [["premiumUsdPerShare: M ? usd6((D * E18 * M6) / (M * ud * amountOut * fd)) : null,", "premiumUsdPerShare: M ? usd6((D * M6) / (ud * amountOut * fd)) : null,"]]],
  ["chain", "premium-order-scale", "PREMIUM/RETRY: order premium left in USDC units (x 1e6), not USD", [["premiumUsdForOrder: usd6((D * M6) / (ud * td * fd)),", "premiumUsdForOrder: usd6((D * M6) / (td * fd)),"]]],
  ["chain", "premium-go-only", "PREMIUM/RETRY: premium only when the quote is inside the deviation limit", [["out.premium = q.ok ? premiumOf({", "out.premium = q.ok && out.checks.quote.ok ? premiumOf({"]]],
  ["chain", "premium-decimals-swapped", "PREMIUM/RETRY: token and feed decimals swapped (invisible when both are 8; Hermes P1 P3)", [["const [ud, td, fd] = [usdcDecimals, tokenDecimals, feedDecimals]", "const [ud, td, fd] = [usdcDecimals, feedDecimals, tokenDecimals]"]]],
  ["chain", "premium-token-decimals-8", "PREMIUM/RETRY: token decimals taken as 8 (invisible on 8-decimal tokens; Hermes P1 P3)", [["const [ud, td, fd] = [usdcDecimals, tokenDecimals, feedDecimals]", "const [ud, td, fd] = [usdcDecimals, 8, feedDecimals]"]]],
  ["chain", "premium-invented-multiplier", "PREMIUM/RETRY: no uiMultiplier read -> per-share values as if it were 1.0", [["const M = uiMultiplier > 0n ? uiMultiplier : null;", "const M = uiMultiplier > 0n ? uiMultiplier : 10n ** 18n;"]]],
  ["chain", "retry-unknown-open-ignored", "PREMIUM/RETRY: a market closed past the calendar is skipped, so FEED_STALE 300 wins", [["const retryAfterSec = timed.length === 0 || timed.includes(null) ? null : Math.max(...timed);", "const retryAfterSec = timed.every((t) => t === null) ? null : Math.max(...timed.filter((t) => t !== null));"]]],
  ["chain", "needs-inflow-no-cap", "PREMIUM/RETRY: CapExceeded is not flagged as needing inflow", [["export const NEEDS_INFLOW = Object.freeze(['ExceedsBudget', 'CapExceeded']);", "export const NEEDS_INFLOW = Object.freeze(['ExceedsBudget']);"]]],
  ["chain", "needs-inflow-never", "PREMIUM/RETRY: needsInflow always false", [["const needsInflow = Object.keys(byReason).some((c) => NEEDS_INFLOW.includes(c));", "const needsInflow = false;"]]],
  ["chain", "needs-inflow-any-blocker", "PREMIUM/RETRY: any reason time does not fix counts as needing inflow (DEVIATION, BLACKOUT)", [["const needsInflow = Object.keys(byReason).some((c) => NEEDS_INFLOW.includes(c));", "const needsInflow = Object.keys(byReason).some((c) => !(c === 'MARKET_CLOSED' || c in RETRY_AFTER));"]]],
  ["chain", "needs-inflow-dropped", "PREMIUM/RETRY: the answer does not carry needsInflow (Paket 3: in agentVerdict)", [["reasons: [...out.executable.reasons], needsInflow: vaultSide.needsInflow };", "reasons: [...out.executable.reasons] };"]]],
  ['server', '503-to-200', 'a failed chain read answers 200 (and gets settled)', [["res.status(503).type('json')", "res.status(200).type('json')"]]],
  ['server', 'no-eip3009', 'assetTransferMethod not pinned', [[", assetTransferMethod: 'eip3009' } },", ' } },']]],
  ['server', 'no-validate', 'bad input reaches the payment middleware', [['    if (!token || usdIn === null) {', '    if (false) {']]],
  ['server', 'payto-usdc', 'payTo is not the vault', [['    payTo: vault,\n', '    payTo: usdc,\n']]],
  ['server', 'check-no-redact', '`check` prints library errors with the RPC URL whole (undoes Hermes #15)', [['${detail ? ` | ${chain.redact(detail)', '${detail ? ` | ${(detail)']]],
  ['server', 'no-inflight-409', 'a second request with a held authorization goes on to verify (undoes Hermes #1/#4, T2)', [["    if (live) return refuse(res, 409, 'PAYMENT_IN_FLIGHT', holdRetryAfter(live));\n", '']]],
  ['server', 'nonce-any', 'any nonce string is accepted (undoes Hermes #1)', [["if (typeof a.nonce !== 'string' || !NONCE_RE.test(a.nonce)) return", "if (typeof a.nonce !== 'string') return"]]],
  ['server', 'hold-no-close', 'the hold is not released when the response closes (undoes Hermes #1)',
    [['      entry.ac.abort(); // Hermes r2 #4: a verify still running is abandoned\n      if (held.get(key) === entry) held.delete(key);\n', '      entry.ac.abort(); // Hermes r2 #4: a verify still running is abandoned\n']]],
  ['server', 'hold-ttl-validbefore', 'a hold lasts until validBefore, however far (undoes Hermes #1)', [['return Number.isFinite(vb) ? Math.min(vb, cap) : cap;', 'return Number.isFinite(vb) ? vb : cap;']]],
  ['server', 'no-cache', 'no answer cache: a retry with the same authorization goes to the facilitator again (undoes Hermes #2)', [['    const d = getDone(key);\n    if (d) {', '    const d = undefined;\n    if (d) {']]],
  ['server', 'settle-on-abort', 'the answer is sent (and settled) after the buyer left (undoes Hermes #5)', [['    if (res.destroyed || req.socket?.destroyed) {', '    if (false) {']]],
  ['server', 'no-probe', 'a settle error is never checked against the chain (undoes Hermes #9)', [["      if (probe.status === 'paid') {\n        stats.settleRecovered += 1;", "      if (false) {\n        stats.settleRecovered += 1;"]]],
  ['server', 'no-ratelimit', 'no per-IP request limit (undoes Hermes #3)', [["    if (w[field] >= (paid ? limits.paidPerMin : limits.unpaidPerMin)) return refuse(res, 429, 'RATE_LIMITED', (w.start + 60_000 - t) / 1000);\n", '']]],
  ['server', 'no-inflight-cap', 'no global cap on paid requests in flight (undoes Hermes #3)', [['mine >= limits.verifyInFlightPerIp || inFlight >= limits.verifyInFlight', 'mine >= limits.verifyInFlightPerIp']]],
  ['server', 'inflight-per-ip', 'no per-IP cap on paid requests in flight (undoes Hermes r2 #5)', [['mine >= limits.verifyInFlightPerIp || inFlight >= limits.verifyInFlight', 'inFlight >= limits.verifyInFlight']]],
  ['server', 'inFlight-decrement', 'an in-flight slot is never given back (Hermes r2 #5)', [['      inFlight -= 1;\n', '']]],
  ['server', 'no-settle-throttle', 'failed settles never throttle a payer (undoes Hermes #13)', [["    if (throttled(`payer:${payer}`)) return refuse(res, 429, 'SETTLE_FAILURES', limits.failedSettleWindowSec);\n", '']]],
  ['server', 'ip-throttle', 'failed settles never throttle an IP (undoes Hermes #13)', [["    if (throttled(`ip:${req.ip}`)) return refuse(res, 429, 'SETTLE_FAILURES', limits.failedSettleWindowSec);\n", '']]],
  ['server', 'fac-error-counted', 'a facilitator error or timeout counts against the payer and IP (undoes Hermes r2 #7)',
    [["      if (!out.value) unhealthy('settle', timedOut ? 'timeout' : 'error', out.error); // r2 #7: never the payer's doing", "      if (!out.value) { unhealthy('settle', timedOut ? 'timeout' : 'error', out.error); countFailure(payer, entry?.ip); }"]]],
  ['server', 'timeout-any', 'maxTimeoutSeconds not validated (undoes Hermes #8)', [['  if (!Number.isInteger(v) || v < 1 || v > 600) throw', '  if (false) throw']]],
  ['server', 'no-minbuy', 'an amount under the vault minimum is sold (undoes Hermes #12)', [['    if (usdIn < minBuy) {', '    if (false) {']]],
  ['server', 'log-raw-query', 'the request log takes the raw query instead of the parsed token (undoes Hermes #7)', [['token: input?.token?.symbol ?? null,', 'token: req.query.token ?? null,']]],
  ['server', 'head-sold', 'HEAD /preflight goes on to payment (undoes Hermes T8)', [["    if (req.method !== 'GET') {", "    if (req.method !== 'GET' && req.method !== 'HEAD') {"]]],
  ['server', 'remember-on-settle', 'the answer is not cached when settlement succeeds (undoes Hermes r2 #1)', [['        await rememberSettled(key, entry, encodePaymentResponseHeader(out.value)); // Hermes r2 #1: cached before it is sent\n', '']]],
  ['server', 'hold-release-on-close', 'the hold goes when the socket closes, even while its settlement runs (undoes Hermes r2 #2)', [['      if (entry.settling) return; // Hermes r2 #2: the settlement releases it\n', '']]],
  ['server', 'unused-402', 'a failed settle with the nonce still unused answers 402 at once (undoes Hermes r2 #3)', [["      if (probe.status === 'unused' && probe.final) {", "      if (probe.status === 'unused' && (probe.final || !timedOut)) {"]]],
  ['server', 'probe-transfer-check', 'the probe takes a used nonce as paid, no Transfer checked (undoes Hermes #9, T1)', [['      if (transfers.some((e) => same(e.args.from, payer) && same(e.args.to, payTo) && e.args.value === BigInt(amount))) {', '      if (true) {']]],
  ['server', 'probe-amount', 'the probe ignores the Transfer amount (T1)', [['&& same(e.args.to, payTo) && e.args.value === BigInt(amount))) {', '&& same(e.args.to, payTo))) {']]],
  ['server', 'probe-payto', 'the probe ignores the Transfer recipient (T1)', [['same(e.args.from, payer) && same(e.args.to, payTo) && e.args.value', 'same(e.args.from, payer) && e.args.value']]],
  ['server', 'verify-no-timeout', 'verify unbounded and not abandoned when the buyer goes (undoes Hermes r2 #4)', [['facilitator.verify(payload, requirements)), limits.verifyTimeoutMs, entry?.ac.signal);', 'facilitator.verify(payload, requirements)), 2_147_483_647);']]],
  ['server', 'chain-read-unbounded', 'the chain read has no time bound (undoes Hermes r2 #4)', [['usdIn })), limits.handlerTimeoutMs);', 'usdIn })), 2_147_483_647);']]],
  ['server', 'trust-proxy', 'X-Forwarded-For trusted from any peer (Hermes r2 #6)', [["  app.set('trust proxy', 'loopback');", "  app.set('trust proxy', true);"]]],
  ['server', 'windows-unbounded', 'per-IP rate windows grow without bound (undoes Hermes r2 #6)', [['    bump(windows, ip, fresh, limits.maxWindows);', '    windows.set(ip, fresh);']]],
  ['server', 'no-persist', 'the answer cache is never written to the state file (undoes Hermes r2 #8)', [['    if (!statePath) return Promise.resolve();\n    if (queued) return queued;', '    return Promise.resolve();\n    if (queued) return queued;']]],
  ['server', 'maxDone', 'the answer cache has no size cap', [['    bump(done, key, d, limits.maxDone);', '    bump(done, key, d, Infinity);']]],
  ['server', 'etag', 'paid answers carry an ETag again (undoes Hermes r2 #10)', [["  app.set('etag', false); // Hermes r2 #10\n", '']]],
  ['server', 'conditional-304', 'conditional headers kept: If-None-Match: * gets an empty, settled 304 (Hermes r2 #10)', [["    delete req.headers['if-none-match'];\n    delete req.headers['if-modified-since'];\n", '']]],
  ['server', 'usd-raw', 'the cache binds the raw usd text, "0.50" is not "0.5" (undoes Hermes r2 #11)', [['res.locals.input = { token, usdIn, usd: formatUsd(usdIn) };', 'res.locals.input = { token, usdIn, usd: req.query.usd };']]],
  ['server', 'agent-env-kept', 'the agent key stays in process.env after it is loaded (T10)', [['    delete env[AGENT_KEY_VAR];\n    if (a) delete env[a.keyVar];\n', '']]],
  ['server', 'agent-key-in-error', 'an invalid agent key is quoted in the error, and so in the journal (T10)', [['throw new Error(`${a.keyVar} is not a valid private key`); // never the library message: it could quote the value', 'throw new Error(`${a.keyVar} is not a valid private key: ${key}`);']]],
  ['server', 'agent-address-unchecked', 'any agent key is accepted, whatever address the config names (T10)', [['    if (account.address !== getAddress(a.address)) throw new Error(`${a.keyVar} is not the key of agent ${a.address}`);\n', '']]],
  ['server', 'agent-vault-unchecked', 'the server starts holding a key that is not vault.agent() (T10)', [['  agentMatchesVault(agent, setup.agent);\n', '']]],
  ['server', 'agent-checksum', 'an unchecksummed agent address is accepted in the config (T10)', [['\n      && getAddress(a.address) === a.address && (a.envFile', '\n      && (a.envFile']]],
  ['server', 'retry-after-fixed', '409 Retry-After is a fixed 5 s, not the time left (undoes Hermes r2 #12)', [["if (live) return refuse(res, 409, 'PAYMENT_IN_FLIGHT', holdRetryAfter(live));", "if (live) return refuse(res, 409, 'PAYMENT_IN_FLIGHT', 5);"]]],
  // T8: GET /verify.json.
  ['server', 'verify-no-cache', '/verify.json computes the report on every request (no 60 s cache)', [['if (!verified.text || Date.now() - verified.at >= limits.verifyCacheMs) {', 'if (true) {']]],
  ['server', 'verify-no-single-flight', 'concurrent /verify.json requests each start a computation', [['verified.running ??= Promise.resolve()', 'verified.running = Promise.resolve()']]],
  ['server', 'verify-unbounded', '/verify.json waits on the chain without a time bound', [['ran = await race(verified.running, limits.reportTimeoutMs);', 'ran = { value: await verified.running };']]],
  ['server', 'verify-error-text', 'the 503 quotes the read error (URL and key included) instead of a fixed message', [["(e) => { emit({ event: 'verify_unavailable', cause: 'error', detail: chain.redact(e?.message ?? String(e)) }); return false; },", "(e) => { emit({ event: 'verify_unavailable', cause: 'error', detail: chain.redact(e?.message ?? String(e)) }); return e?.message ?? false; },"], ["if (ran.value !== true) { unavailable(res, 15, 'chain data unavailable, retry shortly'); return false; }", "if (ran.value !== true) { unavailable(res, 15, ran.value || 'chain data unavailable, retry shortly'); return false; }"]]],
  ['server', 'verify-waiting-unbounded', 'any number of requests wait on /verify.json (undoes Hermes T8 F17)', [['if (verified.waiting >= limits.verifyMaxWaiting) {', 'if (false) {']]],
  ['server', 'verify-waiting-leak', 'the /verify.json waiting count never goes down (the route stays busy for good)', [['        verified.waiting -= 1;\n', '']]],
  ['server', 'verify-unverified-503', 'an UNVERIFIED report answers 503 as if the primary had failed (undoes Hermes T8 F10)', [["(report) => { Object.assign(verified, { text: chain.toJson(report), at: Date.now() }); return true; },", "(report) => { Object.assign(verified, { text: chain.toJson(report), at: Date.now() }); return report.status !== 'UNVERIFIED'; },"]]],
  ['server', 'verify-no-settle-record', 'the verifier never gets the server\'s settle record (undoes Hermes T8 F2)', [['verifyReport({ settled: settledTxs(done) })', 'verifyReport({ settled: [] })']]],
  ['server', 'verify-same-provider', 'crossRpc may be the same provider as rpc (the cross check proves nothing)', [["ok = x.protocol === 'https:' && providerLabel(cfg.crossRpc) !== providerLabel(cfg.rpc);", "ok = x.protocol === 'https:';"]]],
  // lib/verify.mjs (T8): classification, labels, fundedBy, the cross-provider check.
  ['verify', 'x402-any-earlier', 'any earlier AuthorizationUsed in the tx makes a transfer x402, not only the log right before it', [['e.logIndex === t.logIndex - 1 && same(e.args.authorizer, t.from)', 'e.logIndex < t.logIndex && same(e.args.authorizer, t.from)']]],
  ['verify', 'x402-any-authorizer', 'an AuthorizationUsed by someone else than the sender makes the transfer x402', [['e.logIndex === t.logIndex - 1 && same(e.args.authorizer, t.from)', 'e.logIndex === t.logIndex - 1']]],
  ['verify', 'x402-any-contract', 'an AuthorizationUsed from any contract counts, not only USDC\'s', [['logs: receiptLogs.map(norm).filter((l) => same(l.address, usdc)), strict: false });', 'logs: receiptLogs.map(norm), strict: false });']]],
  ['verify', 'self-unlabelled', 'a payment from the owner, agent, opex wallet or deployer is not labelled self-payment', [['label: self ? LABELS.selfPayment : via ? LABELS.x402 : LABELS.direct };', 'label: via ? LABELS.x402 : LABELS.direct };']]],
  ['verify', 'seed-label', 'the seed label loses "not revenue"', [["seed: 'builder seed, not revenue',", "seed: 'builder seed',"]]],
  ['verify', 'seed-any-sender', 'a plain transfer from anyone counts as builder seed', [['if (builders.some((b) => same(b, t.from))) return', 'if (true) return']]],
  ['verify', 'fundedby-all-exact', 'fundedBy calls a pro-rata split of several inflows exact', [["const exact = a.inflows.length === 1;", "const exact = true;"]]],
  ['verify', 'fundedby-whole-range', 'fundedBy charges a purchase from the start of an allocation, not from where it started spending', [['const lo = purchase.spentFrom > a.investFrom ? purchase.spentFrom : a.investFrom;', 'const lo = a.investFrom;']]],
  ['verify', 'fundedby-no-remainder', 'the pro-rata shares are floored and no longer add up to the purchase', [['const share = n === a.inflows.length - 1 ? amount - given : (amount * i.amount) / total;', 'const share = (amount * i.amount) / total;']]],
  ['verify', 'alloc-keeps-inflows', 'an allocation also takes the inflows the previous one already took', [['    pending = [];\n    const refs', '    const refs']]],
  ['verify', 'ref-any-amount', 'an Allocated ref is backed by an x402 payment of any amount', [['i.nonce === r.nonce && i.amount === r.amount);', 'i.nonce === r.nonce);']]],
  ['verify', 'balance-unchecked', 'the vault balance is not checked against all USDC in minus out (a missed transfer passes)', [['state.usdcBalance === totalIn - totalOut,', 'true,']]],
  ['verify', 'outflow-unexplained-ok', 'USDC out that is neither opex nor a buy is counted as a buy', [[": 'unexplained';", ": 'buy';"]]],
  ['verify', 'mismatch-not-status', 'a provider difference gives PROBLEMS, not MISMATCH', [["const status = mismatches.length ? 'MISMATCH' : ok.slice(1).some", "const status = ok.some"]]],
  ['verify', 'receipts-not-compared', 'the second provider\'s receipts are read but not compared', [["      if (factKey(fp) !== factKey(receiptFacts(rc, ctx))) mismatches.push({ what: 'receipt', tx: hash, detail: 'the receipts differ' });\n", '']]],
  ['verify', 'missing-receipt-ok', 'a receipt the second provider does not have is skipped silently', [["if (!rc) { mismatches.push({ what: 'receipt', tx: hash, detail: 'the cross provider has no receipt' }); continue; }", 'if (!rc) continue;']]],
  ['verify', 'state-not-compared', 'the two providers\' state at the pinned block is not compared', [["    if (sc !== undefined && json(sp) !== json(sc)) mismatches.push({ what: 'state', detail: 'vault getters or balances differ at the pinned block' });\n", '']]],
  ['verify', 'log-not-in-receipt', 'a primary log missing from its own receipt goes unnoticed', [["      if ([...scanned].some((k) => !receiptKeys.has(k))) mismatches.push({ what: 'logs', tx: hash, detail: 'a primary log is not in its own receipt' });\n", '']]],
  ['verify', 'rpc-error-swallowed', 'an RPC error on the second provider\'s receipts reads as a missing receipt (MISMATCH) instead of UNVERIFIED', [["          if (e?.name !== 'TransactionReceiptNotFoundError') throw e; // an RPC error: the cross provider is down, not disagreeing\n", '']]],
  ['verify', 'pin-higher-head', 'the pin follows the higher head, past what the second provider has', [['const pin = (hc !== undefined && hc < hp ? hc : hp) - 3n;', 'const pin = (hc !== undefined && hc > hp ? hc : hp) - 3n;']]],
  ['verify', 'cache-young-receipts', 'receipts inside the safe depth are kept between runs (a reorg is never seen)', [['if (rc && BigInt(rc.blockNumber) + depth <= pin) memo', 'if (rc) memo']]],
  // Hermes T8 F1/F2: x402 revenue only through a facilitator signer or the server's settle record.
  ['verify', 'revenue-any-sender', 'any EIP-3009 transfer counts as x402 revenue, whoever submitted it (undoes Hermes T8 F1)', [["return { kind: via ? 'x402' : 'eip3009-direct', via,", "return { kind: 'x402', via,"]]],
  ['verify', 'facilitator-ignored', 'the facilitator signers are not consulted (only the settle record counts)', [["const via = facilitators.some((f) => same(f, t.txFrom)) ? 'facilitator' :", 'const via =']]],
  ['verify', 'settle-record-ignored', 'a transaction in the server settle record is not revenue unless a facilitator sent it (undoes Hermes T8 F2)', [[": settled?.has(String(t.tx).toLowerCase()) ? 'settle-record' : null;", ': null;']]],
  ['verify', 'direct-self-unlabelled', 'a direct EIP-3009 payment from the owner or deployer loses its self-payment label', [['label: self ? LABELS.selfPayment : via ? LABELS.x402 : LABELS.direct };', 'label: via ? (self ? LABELS.selfPayment : LABELS.x402) : LABELS.direct };']]],
  ['verify', 'direct-label', 'the eip3009-direct label loses "not revenue"', [["direct: 'eip3009-direct, not revenue',", "direct: 'eip3009-direct',"]]],
  ['verify', 'deployer-not-builder', 'the deployer is not a builder by default (only the owner)', [['const builders = opts.builders?.length ? opts.builders : [...new Set([sp.owner, ...(opts.deployer ? [getAddress(opts.deployer)] : [])])];', 'const builders = opts.builders?.length ? opts.builders : [sp.owner];']]],
  // Hermes T8 F10: the cross provider failing gives UNVERIFIED, never OK and never no report.
  ['verify', 'cross-error-throws', 'an error on the second provider throws (no report, the server answers 503) instead of UNVERIFIED (undoes Hermes T8 F10)', [['        crossUp = false; // one failure stops the cross reads: the report says where\n', '        throw e;\n']]],
  ['verify', 'unverified-ok', 'a report the second provider could not confirm says OK (undoes Hermes T8 F10)', [[": unverified.length ? 'UNVERIFIED' : 'OK';", ": 'OK';"]]],
  ['verify', 'unverified-before-problems', 'UNVERIFIED hides a failed consistency check', [["const status = mismatches.length ? 'MISMATCH' : ok.slice(1).some((c) => !c.pass) ? 'PROBLEMS' : unverified.length ? 'UNVERIFIED' : 'OK';", "const status = mismatches.length ? 'MISMATCH' : unverified.length ? 'UNVERIFIED' : ok.slice(1).some((c) => !c.pass) ? 'PROBLEMS' : 'OK';"]]],
  // Hermes T8 F11: every log about the vault's money in a receipt must be in the primary's log scan.
  ['verify', 'scan-gap-ignored', 'a receipt log the primary log scan did not return goes unnoticed (undoes Hermes T8 F11)', [["      if (inReceipt.some((l) => scannedLog(l, ctx) && !scanned.has(logKey(l)))) mismatches.push({ what: 'scan', tx: hash, detail: 'a vault log or USDC transfer to/from the vault in the receipt is missing from the primary log scan' });\n", '']]],
  ['verify', 'scan-vault-only', 'only vault logs are matched against the scan, not USDC transfers to/from the vault', [['return same(l.address, vault) || (same(l.address, usdc) &&', 'return same(l.address, vault) || (false &&']]],
  // agent.mjs (T10, agent loop): every check that stands between a cycle and a transaction.
  ["server", "unavailable-no-retry-after", "PREMIUM/RETRY: a 503 with an advisory hint (BLOCK_STALE) has no Retry-After header", [["      if (Number.isInteger(r.retryAfterSec)) res.set('Retry-After', String(r.retryAfterSec));\n", ""]]],
  ["server", "retry-after-on-200", "PREMIUM/RETRY: the advisory hint also as a Retry-After header on a paid 200 NO_GO", [["    if (r.unavailable) {\n      // >= 400", "    if (Number.isInteger(r.retryAfterSec)) res.set('Retry-After', String(r.retryAfterSec));\n    if (r.unavailable) {\n      // >= 400"]]],
  ["server", "dashboard-own-report", "PAKET 2: the dashboard computes its own report on every request (no /verify.json cache)", [["    if (!(await freshReport(res))) return;\n    let d;", "    Object.assign(verified, { text: chain.toJson(await verifyReport({ settled: [] })), at: Date.now() });\n    let d;"]]],
  ["server", "dashboard-no-csp", "PAKET 2: /dashboard is sent without its Content-Security-Policy", [["'Content-Security-Policy': DASHBOARD_CSP, ", ""]]],
  ["server", "dashboard-timeline-each-request", "PAKET 2: the dashboard is rebuilt (timeline read) on every request", [["if (dash.at === verified.at) return dash;", "if (false) return dash;"]]],
  ["server", "dashboard-never-rebuilt", "PAKET 2: the first dashboard is served forever, whatever the report", [["if (dash.at === verified.at) return dash;", "if (dash.at !== null) return dash;"]]],
  ["server", "timeline-log-path", "PAKET 2: a timeline read error is logged with its message (the server path)", [["emit({ event: 'timeline_unavailable', cause: typeof e?.code === 'string' ? e.code : (e?.name ?? 'Error') });", "emit({ event: 'timeline_unavailable', cause: e?.message });"]]],
  ["server", "dashboard-error-text", "PAKET 2: the dashboard 503 quotes the build error", [["message: 'dashboard could not be built, retry shortly' });", "message: e?.message ?? 'dashboard could not be built' });"]]],
  ["server", "body-no-agentVerdict", "PAKET 3: the paid answer drops agentVerdict (the buyer cannot see the vault's side)", [["const body = { ...r, request: { token: token.symbol, tokenAddress: token.address, usd } };", "const body = { ...r, agentVerdict: undefined, request: { token: token.symbol, tokenAddress: token.address, usd } };"]]],
  ["export", "export-no-fchmod", "PAKET 2: the export mode left to the umask (no fchmod on the fd; Hermes P2 D1)", [["      fchmodSync(fd, 0o644);\n", ""]]],
  ["export", "export-tmp-left", "PAKET 2: a failed export leaves its temp file behind", [["    try { unlinkSync(tmp); } catch { /* already gone */ } // any failure after the open: no temp file is left behind\n", ""]]],
  ["verify", "nav-answer-roundid", "PAKET 2: the NAV feed answer is taken from the round id", [["answer: rounds[i][1], updatedAt: rounds[i][3] }", "answer: rounds[i][0], updatedAt: rounds[i][3] }"]]],
  ["verify", "token-old-stride", "PAKET 2: token symbol and balance still read with the old two-call stride", [["symbol: tv[4 * i], balance: tv[4 * i + 1],", "symbol: tv[2 * i], balance: tv[2 * i + 1],"]]],
  ["verify", "nav-decimals-swapped", "PAKET 2: token decimals taken from the route's feed decimals", [["decimals: Number(route(i)[5]), uiMultiplier", "decimals: Number(route(i)[4]), uiMultiplier"]]],
  ["verify", "nav-updated-started", "PAKET 2: the feed's startedAt is reported as updatedAt", [["answer: rounds[i][1], updatedAt: rounds[i][3] }", "answer: rounds[i][1], updatedAt: rounds[i][2] }"]]],
  ["verify", "customer-revenue-includes-self", "PAKET 3: customerRevenue counts the builder's self-payments", [["customerRevenue: { ...money(sum(x402) - sum(self)), payments: x402.length - self.length,", "customerRevenue: { ...money(sum(x402)), payments: x402.length,"]]],
  ["verify", "revenue-x402-unlabelled", "PAKET 3: the all-x402 sum has no label again (\"x402 revenue $0.01\" with no word on whose)", [["revenueX402: { ...money(sum(x402)), payments: x402.length, label: LABELS.x402All,", "revenueX402: { ...money(sum(x402)), payments: x402.length,"]]],
  ["dashboard", "esc-noop", "PAKET 2: esc() returns the text unescaped", [["export const esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => HTML_ESC[c]);", "export const esc = (s) => String(s ?? '');"]]],
  ["dashboard", "esc-no-quote", "PAKET 2: esc() leaves quotes (an attribute can be broken out of)", [["replace(/[&<>\"']/g", "replace(/[&<>]/g"]]],
  ["dashboard", "html-symbol-raw", "PAKET 2: the token symbol reaches the page unescaped", [["esc(t.symbol), esc(t.shares ?? 'n/a')", "t.symbol, esc(t.shares ?? 'n/a')"]]],
  ["dashboard", "value-no-token-decimals", "PAKET 2: NAV value forgets the token decimals", [["valueRaw: (balance * answer * 10n ** 6n) / 10n ** BigInt(fd + td),", "valueRaw: (balance * answer * 10n ** 6n) / 10n ** BigInt(fd),"]]],
  ["dashboard", "value-ui-shares", "PAKET 2: NAV value times the UI multiplier (the feed is per raw token; cf. vault/mult)", [["valueRaw: (balance * answer * 10n ** 6n) / 10n ** BigInt(fd + td),", "valueRaw: M ? (((balance * M) / E18) * answer * 10n ** 6n) / 10n ** BigInt(fd + td) : 0n,"]]],
  ["dashboard", "price-no-multiplier", "PAKET 2: NAV per share is the raw price (multiplier ignored)", [["pricePerShare: M ? usd((answer * E18 * 10n ** 6n) / (M * 10n ** BigInt(fd))) : null,", "pricePerShare: M ? usd((answer * 10n ** 6n) / 10n ** BigInt(fd)) : null,"]]],
  ["dashboard", "diff-sign", "PAKET 2: difference = cost - value", [["diffUsd: nav ? usd(nav.valueRaw - cost) : null,", "diffUsd: nav ? usd(cost - nav.valueRaw) : null,"]]],
  ["dashboard", "cost-all-tokens", "PAKET 2: cost basis sums every purchase, whatever the token", [["const mine = purchases.filter((p) => same(p.token, t.address));", "const mine = purchases;"]]],
  ["dashboard", "feed-zero-valued", "PAKET 2: a feed answer of 0 values the token at $0 instead of no value", [["if (answer === null || answer <= 0n ||", "if (answer === null || answer < 0n ||"]]],
  ["dashboard", "seed-in-revenue", "PAKET 2: the builder seed is counted into customer revenue", [["usd: money(T.customerRevenue), payments:", "usd: usd((big(T.customerRevenue?.raw) ?? 0n) + (big(T.seed?.raw) ?? 0n)), payments:"]]],
  ["dashboard", "customer-from-x402-total", "PAKET 3: customer revenue shown as the all-x402 sum (the self-payment counted as revenue)", [["customerRevenue: { usd: money(T.customerRevenue), payments: T.customerRevenue?.payments ?? 0,", "customerRevenue: { usd: money(T.revenueX402), payments: T.revenueX402?.payments ?? 0,"]]],
  ["dashboard", "html-x402-revenue-title", "PAKET 3: the page titles the customer row \"x402 revenue\" again", [["row([esc('customer revenue (x402)'),", "row([esc('x402 revenue'),"]]],
  ["dashboard", "nav-label-dropped", "PAKET 2: the position no longer says it is the NAV feed, not the DEX sell value", [["valuation: NAV_LABEL,", "valuation: 'valued at the current price',"]]],
  ["dashboard", "timeline-dry-run", "PAKET 2: dry runs count as decisions", [["ev?.mode === 'send' && Number(ev.chainId) === chainId", "Number(ev.chainId) === chainId"]]],
  ["dashboard", "timeline-any-chain", "PAKET 2: send runs of another chain count as decisions", [["ev?.mode === 'send' && Number(ev.chainId) === chainId", "ev?.mode === 'send'"]]],
  ["dashboard", "idle-includes-active", "PAKET 2: a run with transactions is also counted idle", [["const idleRuns = mine.filter((r) => !(Array.isArray(r.tx) && r.tx.length > 0));", "const idleRuns = mine;"]]],
  ["dashboard", "idle-per-run", "PAKET 2: idle runs are one row each, not one per UTC day", [["const day = r.at.slice(0, 10);", "const day = r.at;"]]],
  ["dashboard", "clean-keeps-unknown", "PAKET 2: cleanTimeline passes unknown decision fields through", [["    return [{\n      at, step: d.step,", "    return [{\n      ...d, at, step: d.step,"]]],
  ["dashboard", "clean-tx-unchecked", "PAKET 2: a decision tx is not checked against the hash pattern", [["tx: pick(d.tx, HASH), txOk:", "tx: d.tx ?? null, txOk:"]]],
  ["dashboard", "tx-what-overwritten", "PAKET 2: a transaction with two roles (allocate and its opex) keeps only the last", [["const e = txs.get(h.toLowerCase()) ?? { tx: h,", "const e = { tx: h,"]]],
  ['agent', 'send-no-mainnet', '--send accepted without --mainnet on a mainnet config', [["  if (send && !(mainnetFlag && chainId === MAINNET)) throw", "  if (send && !(chainId === MAINNET)) throw"]]],
  ['agent', 'send-testnet', '--send --mainnet accepted on a testnet config', [["  if (mainnetFlag && chainId !== MAINNET) throw new Error(`--mainnet with a chain ${chainId} config`);\n", ''], ["  if (send && !(mainnetFlag && chainId === MAINNET)) throw", "  if (send && !mainnetFlag) throw"]]],
  ['agent', 'go-skipped', 'a buy is planned/sent whatever the preflight verdict', [["      if (step.verdict.verdict !== 'GO') {", '      if (false) {']]],
  ['agent', 'exec-only', 'only the executable verdict counts (market hours, feed margin, deviation probe ignored)', [["      if (step.verdict.verdict !== 'GO') {", "      if (v.agentVerdict?.verdict !== 'GO') {"]]],
  ['agent', 'agent-ignores-agentVerdict', 'PAKET 3: buyVerdict = the market verdict alone; the vault\'s budget, cap and simulated buy ignored (undoes Hermes #1)', [["return v.verdict === 'GO' && v.agentVerdict?.verdict === 'GO' ? 'GO' : 'NO_GO';", "return v.verdict === 'GO' ? 'GO' : 'NO_GO';"]]],
  ['agent', 'agent-gate-market-field', 'PAKET 3: the buy gate reads the preflight\'s market `verdict` instead of buyVerdict', [["      if (step.verdict.verdict !== 'GO') {", "      if (v.verdict !== 'GO') {"]]],
  ['agent', 'agent-verdict-missing-go', 'PAKET 3: a preflight result without agentVerdict counts as the vault saying GO (fail-open)', [["v.agentVerdict?.verdict === 'GO' ? 'GO' : 'NO_GO';", "(v.agentVerdict?.verdict ?? 'GO') === 'GO' ? 'GO' : 'NO_GO';"]]],
  ['agent', 'agent-records-market-reasons', 'PAKET 3: the evidence keeps only the market reasons (StalePrice, Deviation, ExceedsBudget lost)', [["reasons: chain.allReasons(v).map((r) => r.code),", "reasons: v.reasons.map((r) => r.code),"]]],
  ['agent', 'unavailable-skip', 'an unavailable preflight skips the token instead of stopping the cycle', [["      if (v.unavailable) return stop('UNAVAILABLE', { step: 'buy', token: r.token, reasons: step.verdict.reasons });\n", '']]],
  ['agent', 'no-close-margin', 'a GO minutes before the close is bought', [['      if (!chain.marketStatus(BigInt(v.source.blockTime) + cfg.closeMargin).open) {', '      if (false) {']]],
  ['agent', 'no-budget', 'usdIn ignores the investment budget left', [['      const usdIn = (min(cfg.maxBuy, budgetLeft, capRoom) / CENT) * CENT;', '      const usdIn = (min(cfg.maxBuy, capRoom) / CENT) * CENT;']]],
  ['agent', 'budget-kept', 'the budget is not reduced by a buy earlier in the cycle', [['      budgetLeft -= usdIn;\n', '']]],
  ['agent', 'no-cap', 'usdIn ignores the 40% cap room', [['      const usdIn = (min(cfg.maxBuy, budgetLeft, capRoom) / CENT) * CENT;', '      const usdIn = (min(cfg.maxBuy, budgetLeft) / CENT) * CENT;']]],
  ['agent', 'buy-twice', 'the token list is walked twice in one cycle (two buys per token)', [['    for (const r of params.routes) {\n      const capRoom', '    for (const r of [...params.routes, ...params.routes]) {\n      const capRoom']]],
  ['agent', 'dry-run-sends', 'dry-run sends its allocate and buys', [["      if (!mode.send) {\n        plan.push({ from: account.address, to: params.address, data });\n        ev.allocate.decision = 'planned';", "      if (false) {\n        plan.push({ from: account.address, to: params.address, data });\n        ev.allocate.decision = 'planned';"], ["      if (!mode.send) {\n        plan.push({ from: account.address, to: params.address, data });\n        step.decision = 'planned';", "      if (false) {\n        plan.push({ from: account.address, to: params.address, data });\n        step.decision = 'planned';"]]],
  ['agent', 'dry-run-resolves', 'dry-run resolves the journal instead of stopping JOURNAL_PENDING (undoes Hermes #5)', [['      if (!mode.send) {\n        ev.journal = journal.data.pending.map(', '      if (false) {\n        ev.journal = journal.data.pending.map(']]],
  ['agent', 'no-nonce-gap', 'sends although pending nonce != latest', [["  if (pending !== latest) return { ok: false, why: 'NONCE_GAP', latest, pending };\n", '']]],
  ['agent', 'no-gas-cap', 'sends at any maxFeePerGas', [["  if (fees.maxFeePerGas > cfg.maxFeeWei) return", '  if (false) return']]],
  ['agent', 'no-eth-check', 'sends without enough ETH for gas', [["  if (have < need) return { ok: false, why: 'AGENT_ETH_LOW', haveWei: have, needWei: need };\n", '']]],
  ['agent', 'journal-late', 'the journal entry is written only after the receipt, not before the broadcast', [['  saveJournal(journal); // before the broadcast: a crash or a lost answer still leaves the hash to look up\n', '']]],
  ['agent', 'no-journal-resolve', 'pending journal entries are ignored at the start of a cycle', [['    if (journal.data.pending.length) {', '    if (false) {']]],
  ['agent', 'pending-ignored', 'a hash still in the mempool is not waited for', [["    for (const h of hashes) if (await io.tx(h)) return { stop: 'TX_PENDING', hash: h, out };\n", '']]],
  ['agent', 'nonce-elsewhere-ignored', 'a journal nonce used by another tx is not a stop', [["    if (latest > BigInt(e.nonce)) return { stop: 'NONCE_USED_ELSEWHERE', hash: e.hash, nonce: e.nonce, out };\n", '']]],
  ['agent', 'drop-unknown-now', 'an unknown hash is dropped (and its step re-signed) at once, not after dropAfterSec', [["    if (nowSec() - e.sentAt < cfg.dropAfterSec) return { stop: 'TX_UNKNOWN_RECENT', hash: e.hash, out };\n", '']]],
  ['agent', 'revert-ignored', 'a reverted receipt is treated as success', [["  if (receipt.status !== 'success') {", '  if (false) {']]],
  ['agent', 'inflow-unexplained', 'inflow the logs do not explain is allocated anyway', [["        if (found.transfersTotal !== inflow) { failed('INFLOW_UNEXPLAINED', { transfersIn: found.transfersTotal }); break allocate; }\n", '']]],
  ['agent', 'allocate-unsimulated', 'allocate is sent whatever eth_simulateV1 said', [["        if (c.status !== '0x1') { failed('ALLOCATE_SIM_REVERTS', { code: errorName(revertData(c)) }); break allocate; }\n", ''], ["        if (!al || al.args.inflow !== inflow || !sameRefs(al.args.refs, refs)) { failed(", "        if (false) { failed("]]],
  ['agent', 'key-vault-unchecked', 'a key that is not vault.agent() runs the cycle', [['      agentMatchesVault(account, params.agent);\n', '']]],
  ['agent', 'block-stale-ignored', 'a lagging pinned block is used', [["    if (lag > chain.MAX_BLOCK_LAG) return stop('BLOCK_STALE', { lagSec: lag });\n", '']]],
  ['agent', 'no-redact', 'cycle errors go to the evidence unredacted (RPC URL included)', [['{ detail: chain.redact(e?.shortMessage ?? e?.message ?? String(e)).slice(0, 300) }', '{ detail: String(e?.shortMessage ?? e?.message ?? String(e)).slice(0, 300) }']]],
  // Hermes agent.mjs fixes (9 Dec 2026)
  ['agent', 'no-lock', '#1: send mode runs without the agent lock (two instances both sign)', [['        if (mode.send && !lock) {\n          lock = acquireLock(', '        if (false) {\n          lock = acquireLock(']]],
  ['agent', 'lock-holder-dead', '#1: every lock holder counts as gone, so a live lock is broken', [['function holderAlive(h) {\n', 'function holderAlive(h) {\n  return false;\n']]],
  ['agent', 'no-nonce-recheck', '#1: the nonce is not read again right before signing', [["  if (latestNow !== latest || pendingNow !== latest) return { ok: false, why: 'NONCE_CHANGED', latest, latestNow, pendingNow };\n", '']]],
  ['agent', 'no-fee-recheck', '#8: the fee cap is not checked again right before signing', [['  if (feesNow.maxFeePerGas > cfg.maxFeeWei || tx.maxFeePerGas > cfg.maxFeeWei) {', '  if (false) {']]],
  ['agent', 'other-hash-dropped', '#3: the hash the node answered is not kept in the journal', [["      if (typeof got === 'string' && HASH_RE.test(got.toLowerCase())) entry.otherHash", '      if (false) entry.otherHash']]],
  ['agent', 'resolve-signed-hash-only', '#3: the journal looks up only the signed hash', [['    const hashes = [e.hash, ...(e.otherHash ? [e.otherHash] : [])];', '    const hashes = [e.hash];']]],
  ['agent', 'no-cross-block', '#4: the block hash is not compared with the second RPC', [["  if (typeof h1 !== 'string' || typeof h2 !== 'string' || h1.toLowerCase() !== h2.toLowerCase()) return", '  if (false) return']]],
  ['agent', 'no-cross-state', '#4: the vault state (balance, so the inflow) is not compared with the second RPC', [["  for (const k of ['blockTime', 'balance', 'recorded', 'investTotal', 'spentTotal', 'allocationCount']) {", '  for (const k of []) {']]],
  ['agent', 'no-cross-allocate', '#4: the allocate simulation is not compared with the second RPC', [['        if (callFacts(c2) !== callFacts(c)) {', '        if (false) {']]],
  ['agent', 'no-cross-buy', '#4: the buy simulation is not repeated on the second RPC', [['      if (!b2 || b2.ok !== true || b2.received !== v.checks.buy.received) {', '      if (false) {']]],
  ['agent', 'cross-same-provider', '#4: a crossRpc on the server RPC provider is accepted', [["  if (providerOf(a.crossRpc) === providerOf(server.rpc)) bad(", '  if (false) bad(']]],
  ['agent', 'dry-run-unlabelled', '#4: dry-run evidence is not labelled as not on chain', [["    label: mode.send ? 'send' : DRY_RUN_LABEL,", "    label: mode.send ? 'send' : 'dry-run',"]]],
  ['agent', 'refs-count-only', '#9: the simulated Allocated is checked on ref count and inflow only', [['if (!al || al.args.inflow !== inflow || !sameRefs(al.args.refs, refs)) {', 'if (!al || al.args.inflow !== inflow || al.args.refs.length !== refs.length) {']]],
  ['agent', 'landed-refs-unchecked', '#9: the landed Allocated refs are not compared with the refs sent', [['        if (!sameRefs(got.args.refs, refs) || got.args.inflow < inflow) return', '        if (got.args.inflow < inflow) return']]],
  // T11 autonomous runs (timer): the guards between a 15-minute start and a transaction.
  ['agent', 'gate-no-kill-switch', 'T11: the kill switch file does not stop a run at the gate', [["  if (killSwitchOn(cfg.killSwitch)) return { why: 'KILL_SWITCH',", "  if (false) return { why: 'KILL_SWITCH',"]]],
  ['agent', 'kill-switch-fail-open', 'T11: a kill switch that cannot be checked counts as off', [["    return e.code !== 'ENOENT';", '    return false;']]],
  ['agent', 'kill-switch-configurable', 'T11: a config can move the kill switch path', [['    killSwitch: KILL_SWITCH, runLog:', '    killSwitch: a.killSwitch ?? KILL_SWITCH, runLog:']]],
  ['agent', 'gate-no-market', 'T11: runs outside NYSE hours go on to the chain', [["  return m.open ? null : { why: 'MARKET_CLOSED'", "  return true ? null : { why: 'MARKET_CLOSED'"]]],
  ['agent', 'kill-switch-once', 'T11: the kill switch is not checked again right before each transaction', [["    const held = () => (killSwitchOn(cfg.killSwitch) ? 'KILL_SWITCH'", "    const held = () => (false ? 'KILL_SWITCH'"]]],
  ['agent', 'cap-start-ignored', 'T11: a reached daily cap does not end the cycle before the chain is read', [['    if (sentToday >= cfg.maxTxPerDay) {', '    if (false) {']]],
  ['agent', 'cap-send-ignored', 'T11: the daily cap is not checked before each transaction', [["      : txsToday(journal.data, nowSec()) + (mode.send ? 0 : plan.length) >= cfg.maxTxPerDay ? 'DAILY_TX_CAP' : null);", "      : false ? 'DAILY_TX_CAP' : null);"]]],
  ['agent', 'cap-plan-ignored', 'T11: dry-run does not count its planned calls toward the cap', [['txsToday(journal.data, nowSec()) + (mode.send ? 0 : plan.length) >= cfg.maxTxPerDay', 'txsToday(journal.data, nowSec()) >= cfg.maxTxPerDay']]],
  ['agent', 'cap-done-only', 'T11: open (pending) journal entries do not count toward the cap', [['  return [...data.pending, ...data.done].filter(', '  return data.done.filter(']]],
  ['agent', 'cap-rolling-day', 'T11: the cap counts the last 24 hours, not the UTC day', [['  const day = nowSec - (nowSec % DAY_SEC);', '  const day = nowSec - DAY_SEC;']]],
  ['agent', 'sentat-wall-clock', 'T11: the journal sentAt comes from another clock than the cycle (the cap miscounts)', [['maxFeePerGas: fees.maxFeePerGas, sentAt: nowSec() };', 'maxFeePerGas: fees.maxFeePerGas, sentAt: Math.floor(Date.now() / 1000) };']]],
  ['agent', 'no-eth-floor', 'T11: an agent under the ETH floor goes on', [["    if (eth < cfg.minAgentEthWei) return stop('AGENT_ETH_UNDER_FLOOR',", "    if (false) return stop('AGENT_ETH_UNDER_FLOOR',"]]],
  ['agent', 'eth-floor-inclusive', 'T11: an agent exactly at the ETH floor stops', [["    if (eth < cfg.minAgentEthWei) return stop(", "    if (eth <= cfg.minAgentEthWei) return stop("]]],
  ['agent', 'no-idle', 'T11: no allocate and a budget under the minimum still walks the buys', [['    if (noAllocate && budget < params.limits.minBuy) {', '    if (false) {']]],
  ['agent', 'idle-ignores-inflow', 'T11: new inflow is left unallocated when the budget is under the minimum', [['    if (noAllocate && budget < params.limits.minBuy) {', '    if (budget < params.limits.minBuy) {']]],
  ['agent', 'idle-ignores-budget', 'T11: a budget left for buys is not used when there is no allocate', [['    if (noAllocate && budget < params.limits.minBuy) {', '    if (noAllocate) {']]],
  ['agent', 'idle-evidence', 'T11: a run that ended at a guard still writes an evidence file', [['  if (ev.idle && !ev.journal.length) return { code, ev };\n', '']]],
  // Dust floods (REFS_TRUNCATED) and allocate failures that leave the buys to go on.
  ['agent', 'refs-not-truncated', 'REFS: more than MAX_REFS refs all go into the allocate', [['  if (refs.length <= max) return { refs, leftOut: null };', '  return { refs, leftOut: null };']]],
  ['agent', 'refs-truncate-off-by-one', 'REFS: exactly MAX_REFS refs count as too many', [['  if (refs.length <= max) return { refs, leftOut: null };', '  if (refs.length < max) return { refs, leftOut: null };']]],
  ['agent', 'refs-keep-smallest', 'REFS: the smallest refs are kept, the largest left out', [["a[0] > b[0] ? -1 : 1));", "a[0] > b[0] ? 1 : -1));"]]],
  ['agent', 'refs-keep-first', 'REFS: the first refs in chain order are kept, whatever their amount', [['  const keep = new Set(byAmount.slice(0, max).map(([, i]) => i));', '  const keep = new Set(refs.slice(0, max).map((_, i) => i));']]],
  ['agent', 'refs-tie-later', 'REFS: a tie keeps the later payment', [['(a[0] === b[0] ? a[1] - b[1] :', '(a[0] === b[0] ? b[1] - a[1] :']]],
  ['agent', 'refs-amount-order', 'REFS: the kept refs go out in amount order, not chain order', [['  return { refs: refs.filter((_, i) => keep.has(i)), leftOut:', '  return { refs: byAmount.slice(0, max).map(([, i]) => refs[i]), leftOut:']]],
  ['agent', 'refs-leftout-uncounted', 'REFS: the USDC left unattributed is reported as 0', [['units: out.reduce((a, r) => a + r.amount, 0n) } };', 'units: 0n } };']]],
  ['agent', 'refs-truncation-unrecorded', 'REFS: a truncation leaves no trace in the evidence or the run log', [['        if (pick.leftOut) {', '        if (false) {']]],
  ['agent', 'refs-runlog-no-why', 'REFS: the run log why does not name REFS_TRUNCATED', [['  const skips = [a?.why, a?.truncated?.why, ', '  const skips = [a?.why, ']]],
  ['agent', 'refs-runlog-no-counts', 'REFS: the run log does not carry the refs and USD left out', [['    ...(a.truncated ? { refsLeftOut: a.truncated.refsLeftOut, usdLeftOut: a.truncated.usdLeftOut } : {}),\n', '']]],
  ['agent', 'gas-cap-old', 'REFS: the allocate gas cap is back at 3M (a 200-ref allocate never fits)', [['export const ALLOCATE_GAS_CAP = 14_000_000n;', 'export const ALLOCATE_GAS_CAP = 3_000_000n;']]],
  ['agent', 'gas-cap-ignored', 'an allocate over the gas cap is sent anyway', [["        if (gas > ALLOCATE_GAS_CAP) {", "        if (false) {"]]],
  ['agent', 'fail-unexplained-stops', 'NOBLOCK: inflow the logs do not explain stops the cycle (no buys)', [["{ failed('INFLOW_UNEXPLAINED', { transfersIn: found.transfersTotal }); break allocate; }", "return stop('INFLOW_UNEXPLAINED', { transfersIn: found.transfersTotal });"]]],
  ['agent', 'fail-sim-revert-stops', 'NOBLOCK: an allocate that reverts in simulation stops the cycle', [["{ failed('ALLOCATE_SIM_REVERTS', { code: errorName(revertData(c)) }); break allocate; }", "return stop('ALLOCATE_SIM_REVERTS', { code: errorName(revertData(c)) });"]]],
  ['agent', 'fail-sim-mismatch-stops', 'NOBLOCK: a simulated Allocated that does not match stops the cycle', [["{ failed('ALLOCATE_SIM_MISMATCH', {", "{ return stop('ALLOCATE_SIM_MISMATCH', {"]]],
  ['agent', 'fail-rpc-mismatch-stops', 'NOBLOCK: the second RPC disagreeing on the allocate stops the cycle', [["          failed('RPC_MISMATCH', { step: 'allocate', block: ctx.block, primary: c.status, cross: c2.status });\n          break allocate;", "          return stop('RPC_MISMATCH', { step: 'allocate', block: ctx.block, primary: c.status, cross: c2.status });"]]],
  ['agent', 'fail-gas-high-stops', 'NOBLOCK: an allocate over the gas cap stops the cycle', [["{ failed('ALLOCATE_GAS_HIGH', { cap: ALLOCATE_GAS_CAP }); break allocate; }", "return stop('ALLOCATE_GAS_HIGH', { cap: ALLOCATE_GAS_CAP });"]]],
  ['agent', 'fail-unavailable-throws', 'NOBLOCK: a failed read in the allocate (log scan, simulation) ends the cycle', [["        failed('ALLOCATE_UNAVAILABLE', {", "        throw e; failed('ALLOCATE_UNAVAILABLE', {"]]],
  ['agent', 'fail-revert-stops', 'NOBLOCK: an allocate reverted on chain stops the cycle', [["          if (SEND_STOPS.has(res.why)) return", "          if (true) return"]]],
  ['agent', 'fail-eth-low-stops', 'NOBLOCK: an allocate short of ETH for its own gas stops the cycle', [["const SEND_STOPS = new Set(['TX_UNKNOWN',", "const SEND_STOPS = new Set(['AGENT_ETH_LOW', 'TX_UNKNOWN',"]]],
  ['agent', 'send-stops-ignored', 'NOBLOCK: a nonce gap, a fee over the cap or an unknown fate at the allocate goes on to the buys', [["          if (SEND_STOPS.has(res.why)) return", "          if (false) return"]]],
  ['agent', 'revert-no-minblock', 'NOBLOCK: after a reverted allocate the buys may read a block before it', [['          if (res.block) minBlock = res.block;', '          if (false) minBlock = res.block;']]],
  // Ref floor ($0.01): dust is no ref, is not looked up, and does not count toward minAllocateUsd.
  ['agent', 'floor-inclusive', 'FLOOR: a payment of exactly $0.01 counts as dust', [['  const dustIn = transfers.filter((t) => t.args.value < REF_FLOOR);\n  const real = transfers.filter((t) => t.args.value >= REF_FLOOR);', '  const dustIn = transfers.filter((t) => t.args.value <= REF_FLOOR);\n  const real = transfers.filter((t) => t.args.value > REF_FLOOR);']]],
  ['agent', 'floor-off', 'FLOOR: no floor, every transfer with an authorization is a ref', [['export const REF_FLOOR = 10_000n;', 'export const REF_FLOOR = 1n;']]],
  ['agent', 'floor-payers-asked', 'FLOOR: the dust payers are still asked about (AuthorizationUsed topic filter)', [['  const payers = [...new Set(real.map((t) => getAddress(t.args.from)))];', '  const payers = [...new Set(transfers.map((t) => getAddress(t.args.from)))];']]],
  ['agent', 'floor-dust-counted', 'FLOOR: dust counts toward minAllocateUsd', [['        const counted = inflow - found.dust.units;', '        const counted = inflow;']]],
  ['agent', 'floor-min-unchecked', 'FLOOR: no minAllocateUsd check after the log scan', [['        if (counted < cfg.minAllocate) {', '        if (false) {']]],
  ['agent', 'floor-dust-units-zero', 'FLOOR: the dust total is reported (and subtracted) as 0', [['dust: { transfers: dustIn.length, units: dustIn.reduce((x, t) => x + t.args.value, 0n) },', 'dust: { transfers: dustIn.length, units: 0n },']]],
  ['agent', 'floor-under-min-not-idle', 'FLOOR: under minAllocateUsd without dust and no budget still walks the buys (evidence every run)', [['          if (budget < params.limits.minBuy) {\n            ev.idle =', '          if (false) {\n            ev.idle =']]],
  ['agent', 'floor-under-min-ends-cycle', 'FLOOR: under minAllocateUsd without dust ends the cycle, the budget left unused', [['          break allocate;\n        }\n        refs = pick.refs', '          return 0;\n        }\n        refs = pick.refs']]],
  ['agent', 'floor-dust-unrecorded', 'FLOOR: the dust ignored leaves no trace in the evidence or the run log', [['        if (found.dust.transfers) {', '        if (false) {']]],
  ['agent', 'floor-runlog-no-counts', 'FLOOR: the run log does not carry the dust count and USD', [['    ...(a.dust ? { dustIgnored: a.dust.transfers, dustUsd: a.dust.usd } : {}),\n', '']]],
  ['agent', 'floor-runlog-no-why', 'FLOOR: the run log why does not name DUST_IGNORED', [['a?.truncated?.why, a?.dust?.why, ', 'a?.truncated?.why, ']]],
  ['agent', 'floor-price-unchecked', 'FLOOR: a server priceUsd under $0.01 is accepted (every x402 payment would be dust)', [['  if (priceUnits(server.priceUsd) < REF_FLOOR) bad(', '  if (false) bad(']]],
  ['agent', 'no-run-log', 'T11: send runs leave no run log line', [['  appendFileSync(file, `${chain.toJson(entry)}\\n`, { mode: 0o600 });\n', '']]],
  ['agent', 'run-log-dry-run', 'T11: dry-run writes run log lines too', [['  if (!mode.send) return;\n  const file = cfg.runLog', '  const file = cfg.runLog']]],
  // Hermes timer A1 (dust griefing): minAllocateUsd and maxAllocatePerDay.
  ['agent', 'min-allocate-ignored', 'timer A1: dust under minAllocateUsd is allocated (one tx slot per dust payment)', [["      : inflow < cfg.minAllocate ? 'INFLOW_UNDER_MIN_ALLOCATE'\n", '']]],
  ['agent', 'min-allocate-inclusive', 'timer A1: an inflow of exactly minAllocateUsd is not allocated', [["inflow < cfg.minAllocate ? 'INFLOW_UNDER_MIN_ALLOCATE'", "inflow <= cfg.minAllocate ? 'INFLOW_UNDER_MIN_ALLOCATE'"]]],
  ['agent', 'allocate-cap-ignored', 'timer A1: no limit on allocates per UTC day', [["        : allocatesToday(journal.data, nowSec()) >= cfg.maxAllocatePerDay ? 'ALLOCATE_DAILY_CAP'\n", '']]],
  ['agent', 'allocate-cap-off-by-one', 'timer A1: one allocate more than maxAllocatePerDay', [["allocatesToday(journal.data, nowSec()) >= cfg.maxAllocatePerDay ?", "allocatesToday(journal.data, nowSec()) > cfg.maxAllocatePerDay ?"]]],
  ['agent', 'allocate-count-success-only', 'timer A1: reverted, dropped and open allocates do not count toward the allocate cap', [[".filter((e) => e.kind === 'allocate').length;", ".filter((e) => e.kind === 'allocate' && e.status === 'success').length;"]]],
  ['agent', 'allocate-count-any-kind', 'timer A1: buys count toward the allocate cap', [[".filter((e) => e.kind === 'allocate').length;", '.filter(() => true).length;']]],
  ['agent', 'skipped-allocate-ends-cycle', 'timer A1: a skipped allocate (dust, cap) also stops the buys from the allocated budget', [['    if (noAllocate && budget < params.limits.minBuy) {', "    if (noAllocate && (noAllocate !== 'NO_INFLOW' || budget < params.limits.minBuy)) {"]]],
  ['agent', 'skipped-allocate-not-idle', 'timer A1: dust with a budget under the minimum walks the buys and writes evidence every run', [['    if (noAllocate && budget < params.limits.minBuy) {', "    if (noAllocate === 'NO_INFLOW' && budget < params.limits.minBuy) {"]]],
  // Hermes timer A2 (revert loop): a call that reverted this UTC day is not sent again that day.
  ['agent', 'revert-skip-buy-ignored', 'timer A2: a buy that reverted today is sent again', [["      if (revertedToday(journal.data, nowSec(), 'buy', params.address, data)) {", '      if (false) {']]],
  ['agent', 'revert-skip-allocate-ignored', 'timer A2: an allocate that reverted today is simulated and sent again', [["      if (revertedToday(journal.data, nowSec(), 'allocate', params.address, data)) {", '      if (false) {']]],
  ['agent', 'revert-skip-any-status', 'timer A2: a successful call of today also blocks the same call', [["e.status === 'reverted' && e.kind === kind", 'e.kind === kind']]],
  ['agent', 'revert-skip-ignores-data', 'timer A2: any reverted buy blocks every buy (calldata not compared)', [[' && e.dataHash === h);', ');']]],
  ['agent', 'revert-skip-ignores-to', 'timer A2: the target address is not compared', [[' && same(e.to, to) &&', ' &&']]],
  ['agent', 'revert-skip-ignores-kind', 'timer A2: the step kind is not compared', [['e.kind === kind && same(e.to, to)', 'same(e.to, to)']]],
  ['agent', 'revert-skip-any-day', 'timer A2: a revert of an earlier UTC day still blocks the call', [['  return todaysEntries(data, nowSec).some((e) =>', '  return [...data.pending, ...data.done].some((e) =>']]],
  ['agent', 'revert-no-datahash', 'timer A2: the journal entry does not record the calldata hash', [['kind, to, dataHash: keccak256(data), ...meta,', 'kind, to, ...meta,']]],
  ['agent', 'revert-skip-ends-cycle', 'timer A2: a skipped buy ends the cycle instead of going on to the next token', [["        Object.assign(step, { decision: 'skip', why: 'SKIP_REVERTED_TODAY' });\n        continue;", "        Object.assign(step, { decision: 'skip', why: 'SKIP_REVERTED_TODAY' });\n        return 0;"]]],
  ['agent', 'revert-allocate-ends-cycle', 'timer A2: a skipped allocate ends the cycle instead of going on to the buys', [['        break allocate; // on to the buys', '        return 0; // on to the buys']]],
  // deploy.mjs: the mainnet opexWallet rules (9 Dec 2026, receive-only wallet replaced).
  ['deploy', 'retired-allowed', 'a retired role address (the old opexWallet) is accepted in a config', [["  for (const r of ['agent', 'opexWallet']) if (retired(cfg[r])) bad.push", "  for (const r of []) if (retired(cfg[r])) bad.push"]]],
  ['deploy', 'opex-checksum', 'an opexWallet without EIP-55 checksum is accepted', [["for (const r of ['agent', 'opexWallet']) if (cfg[r] !== null && (typeof cfg[r] !== 'string' || !isAddress(cfg[r], { strict: false }) || getAddress(cfg[r]) !== cfg[r]))", "for (const r of ['agent']) if (cfg[r] !== null && (typeof cfg[r] !== 'string' || !isAddress(cfg[r], { strict: false }) || getAddress(cfg[r]) !== cfg[r]))"]]],
  ['deploy', 'clash-no-agent', 'opexWallet = agent is not a clash', [["  return [['agent', cfg.agent], ['deployer', deployer], ['owner', deployer]]", "  return [['deployer', deployer], ['owner', deployer]]"]]],
  ['deploy', 'clash-no-deployer', 'opexWallet = deployer/owner is not a clash', [["  return [['agent', cfg.agent], ['deployer', deployer], ['owner', deployer]]", "  return [['agent', cfg.agent]]"]]],
  ['deploy', 'nonce-ignored', 'an opexWallet that sent a tx (nonce > 0) passes', [["[nonce === 0 && pending === 0 ? 'PASS' : 'FAIL'", "[pending === 0 ? 'PASS' : 'FAIL'"]]],
  ['deploy', 'pending-ignored', 'an opexWallet with a pending tx passes', [["[nonce === 0 && pending === 0 ? 'PASS' : 'FAIL'", "[nonce === 0 ? 'PASS' : 'FAIL'"]]],
  ['deploy', 'code-ignored', 'an opexWallet with code (contract or EIP-7702 delegation) passes', [["[hasCode ? 'FAIL' : 'PASS'", "['PASS'"]]],
  ['deploy', 'balance-ignored', 'an opexWallet holding ETH or USDC is reported clean', [["[eth === 0n && usdc === 0n ? 'PASS' : 'WARN'", "['PASS'"]]],
  ['deploy', 'clean-rows-skipped', 'check never reads the opexWallet chain state', [['    for (const r of opexCleanRows(await opexState(pub, cfg, bn))) row(...r);\n', '']]],
  ['deploy', 'roles-skipped', 'check skips every mainnet opexWallet row', [['  if (cfg.chainId === 8453 && cfg.opexWallet) {', '  if (false) {']]],
];

const args = process.argv.slice(2);
const jobsAt = args.indexOf('--jobs');
const JOBS = jobsAt >= 0 ? Number(args[jobsAt + 1]) : 3;
const onlyAt = args.indexOf('--only'); // --only name,name: just these mutants (a rerun after a harness fix)
const names = onlyAt >= 0 ? args[onlyAt + 1].split(',') : null;
const only = args.filter((a, i) => a in TARGETS && (jobsAt < 0 || i !== jobsAt + 1) && args[i - 1] !== '--out');
const selected = MUTANTS.filter(([t, n]) => (!only.length || only.includes(t)) && (!names || names.includes(n)));

// Patch everything first: a stale patch is a harness error before any suite runs.
const sources = Object.fromEntries(Object.entries(TARGETS).map(([t, x]) => [t, readFileSync(`${ROOT}${x.file}`, 'utf8')]));
const jobs = selected.map(([target, name, what, edits]) => {
  let code = sources[target];
  for (const [from, to] of edits) {
    const n = code.split(from).length - 1;
    if (n !== 1) throw new Error(`mutant ${target}/${name}: patch text found ${n} times; update the patch to the current ${TARGETS[target].file}`);
    code = code.replace(from, to);
  }
  return { target, name, what, code };
});

if (args.includes('--dry')) {
  console.log(`${jobs.length} mutants patch cleanly: ${jobs.map((j) => `${j.target}/${j.name}`).join(' ')}`);
  process.exit(0);
}

function runOne({ target, name, what, code }) {
  const T = TARGETS[target];
  const dir = mkdtempSync(join(tmpdir(), `mutant-${target}-${name}-`));
  for (const p of ['contracts', 'lib', 'test', 'config', 'deploy', 'package.json', 'server.mjs', 'agent.mjs', 'deploy.mjs', 'dashboard-export.mjs']) cpSync(`${ROOT}${p}`, join(dir, p), { recursive: true });
  cpSync(`${ROOT}evidence`, join(dir, 'evidence'), { recursive: true, filter: (s) => !s.includes('base-std') });
  symlinkSync(`${ROOT}node_modules`, join(dir, 'node_modules'));
  writeFileSync(join(dir, T.file), code);
  const t0 = Date.now();
  return new Promise((resolve) => {
    const child = spawn('node', [T.suite], { cwd: dir });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 1_200_000);
    child.on('close', (status) => {
      clearTimeout(timer);
      rmSync(dir, { recursive: true, force: true });
      const fails = out.split('\n').filter((l) => l.startsWith(`FAIL [${T.tag}]`));
      const harness = out.includes('FAIL [HARNESS]') || out.includes('compile failed') || status === 2 || status === null;
      const verdict = status === 1 && fails.length > 0 && !harness ? 'CAUGHT' : status === 0 ? 'SURVIVED' : 'INVALID';
      const tally = out.trim().split('\n').at(-1)?.split('|')[0].trim();
      const secs = Math.round((Date.now() - t0) / 1000);
      console.log(`${verdict.padEnd(8)} ${`${target}/${name}`.padEnd(24)} exit ${status} | ${tally} | ${fails.length} ${T.tag} failures | ${secs}s | ${what}`);
      resolve({ target, name, what, verdict, status, tally, fails, tail: verdict === 'INVALID' ? out.slice(-800) : '' });
    });
  });
}

const results = new Array(jobs.length);
let next = 0;
await Promise.all(Array.from({ length: Math.max(1, Math.min(JOBS, jobs.length)) }, async () => {
  while (next < jobs.length) {
    const i = next;
    next += 1;
    results[i] = await runOne(jobs[i]);
  }
}));

const caught = results.filter((r) => r.verdict === 'CAUGHT').length;
const allCaught = caught === results.length;
const lines = [`Mutation check, ${new Date().toISOString()}. Simulation only (eth_simulateV1 on Base mainnet state).`,
  'Each mutant = one source file with one deliberate bug, run through its unchanged suite:',
  ...Object.entries(TARGETS).map(([t, x]) => `  ${t}: ${x.file} -> ${x.suite} (caught = exit 1 with a [${x.tag}] failure, no harness failure)`), ''];
// A mutant that breaks redaction prints the suites' fake keys and test URLs; the evidence keeps neither (server #6).
const scrub = (t) => redact(t).replace(/FAKEKEY|PROBEKEY|SECRETPATH|k3y-secret|probe-secret/g, '[test-key]');
for (const r of results) {
  lines.push(`== ${r.target}/${r.name}: ${r.verdict} (exit ${r.status}, ${r.tally}) | ${r.what}`, ...r.fails.map((f) => scrub(f.slice(0, 300))), ...(r.tail ? [scrub(r.tail)] : []), '');
}
const summary = `${allCaught ? `all ${results.length} mutants caught` : `NOT all mutants caught (${caught}/${results.length})`}`;
lines.push(`Result: ${summary}.`);
const outAt = args.indexOf('--out');
const OUT = outAt >= 0 ? args[outAt + 1] : 'evidence/t3_mutation_result.txt';
writeFileSync(OUT.startsWith('/') ? OUT : `${ROOT}${OUT}`, `${lines.join('\n')}\n`);
console.log(`\n${summary} | written to ${OUT}`);
process.exit(allCaught ? 0 : 1);
