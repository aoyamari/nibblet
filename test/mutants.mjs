// Mutation check for all three suites. Each mutant is one source file with one deliberate bug, run through its
// unchanged suite in a throwaway copy of the project. SIMULATION / READ ONLY, like the suites themselves.
//
//   node test/mutants.mjs [vault|chain|server ...] [--jobs N] [--dry]   (--dry: only check that every patch applies)
//     writes evidence/t3_mutation_result.txt; exit 0 only if every mutant run is caught
//
// Caught = the suite exits 1 with at least one failure tagged for its target ([VAULT], [CHAIN], [SERVER]) and no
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
  ['chain', 'exec-ignored', 'verdict = market verdict only (undoes Hermes #1)', [["out.verdict = !failed && out.marketVerdict === 'GO' && out.executableVerdict === 'GO' ? 'GO' : 'NO_GO';", "out.verdict = !failed && out.marketVerdict === 'GO' ? 'GO' : 'NO_GO';"]]],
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

  ['server', '503-to-200', 'a failed chain read answers 200 (and gets settled)', [["res.status(503).type('json')", "res.status(200).type('json')"]]],
  ['server', 'no-eip3009', 'assetTransferMethod not pinned', [[", assetTransferMethod: 'eip3009' } },", ' } },']]],
  ['server', 'no-validate', 'bad input reaches the payment middleware', [['    if (!token || usdIn === null) {', '    if (false) {']]],
  ['server', 'payto-usdc', 'payTo is not the vault', [['    payTo: vault,\n', '    payTo: usdc,\n']]],
  ['server', 'check-no-redact', '`check` prints library errors with the RPC URL whole (undoes Hermes #15)', [['${detail ? ` | ${chain.redact(detail)', '${detail ? ` | ${(detail)']]],
  ['server', 'no-inflight-409', 'a second request with a held authorization goes on to verify (undoes Hermes #1/#4, T2)', [["    if (held.has(key)) return refuse(res, 409, 'PAYMENT_IN_FLIGHT', 5);\n", '']]],
  ['server', 'nonce-any', 'any nonce string is accepted (undoes Hermes #1)', [["if (typeof a.nonce !== 'string' || !NONCE_RE.test(a.nonce)) return", "if (typeof a.nonce !== 'string') return"]]],
  ['server', 'hold-no-close', 'the hold is not released when the response closes (undoes Hermes #1)', [["    res.on('close', () => { if (held.get(key) === entry) held.delete(key); });\n", '']]],
  ['server', 'hold-no-cap', 'no cap on held authorizations (undoes Hermes #1)', [["    if (held.size >= limits.maxHeld) return refuse(res, 429, 'HOLDS_FULL', 5);\n", '']]],
  ['server', 'hold-ttl-validbefore', 'a hold lasts until validBefore, however far (undoes Hermes #1)', [['return Number.isFinite(vb) ? Math.min(vb, cap) : cap;', 'return Number.isFinite(vb) ? vb : cap;']]],
  ['server', 'no-cache', 'no answer cache: a retry with the same authorization goes to the facilitator again (undoes Hermes #2)', [['    const d = done.get(key);\n    if (d && d.expires', '    const d = undefined;\n    if (d && d.expires']]],
  ['server', 'settle-on-abort', 'the answer is sent (and settled) after the buyer left (undoes Hermes #5)', [['    if (res.destroyed || req.socket?.destroyed) {', '    if (false) {']]],
  ['server', 'no-probe', 'a settle error is never checked against the chain (undoes Hermes #9)', [["      if (probe.status === 'paid') {\n        stats.settleRecovered += 1;", "      if (false) {\n        stats.settleRecovered += 1;"]]],
  ['server', 'no-ratelimit', 'no per-IP request limit (undoes Hermes #3)', [["    if (w[field] >= (paid ? limits.paidPerMin : limits.unpaidPerMin)) return refuse(res, 429, 'RATE_LIMITED', (w.start + 60_000 - t) / 1000);\n", '']]],
  ['server', 'no-inflight-cap', 'no cap on paid requests in flight (undoes Hermes #3)', [["      if (inFlight >= limits.verifyInFlight) return refuse(res, 429, 'BUSY', 2);\n", '']]],
  ['server', 'no-settle-throttle', 'failed settles never throttle a payer (undoes Hermes #13)', [["    if (throttled(`payer:${payer}`)) return refuse(res, 429, 'SETTLE_FAILURES', limits.failedSettleWindowSec);\n", '']]],
  ['server', 'timeout-any', 'maxTimeoutSeconds not validated (undoes Hermes #8)', [['  if (!Number.isInteger(v) || v < 1 || v > 600) throw', '  if (false) throw']]],
  ['server', 'no-minbuy', 'an amount under the vault minimum is sold (undoes Hermes #12)', [['    if (usdIn < minBuy) {', '    if (false) {']]],
  ['server', 'log-raw-query', 'the request log takes the raw query instead of the parsed token (undoes Hermes #7)', [['token: input?.token?.symbol ?? null,', 'token: req.query.token ?? null,']]],
  ['server', 'head-sold', 'HEAD /preflight goes on to payment (undoes Hermes T8)', [["    if (req.method !== 'GET') {", "    if (req.method !== 'GET' && req.method !== 'HEAD') {"]]],
];

const args = process.argv.slice(2);
const jobsAt = args.indexOf('--jobs');
const JOBS = jobsAt >= 0 ? Number(args[jobsAt + 1]) : 3;
const only = args.filter((a, i) => a in TARGETS && i !== jobsAt + 1);
const selected = MUTANTS.filter(([t]) => !only.length || only.includes(t));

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
  for (const p of ['contracts', 'lib', 'test', 'config', 'deploy', 'package.json', 'server.mjs']) cpSync(`${ROOT}${p}`, join(dir, p), { recursive: true });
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
writeFileSync(`${ROOT}evidence/t3_mutation_result.txt`, `${lines.join('\n')}\n`);
console.log(`\n${summary} | written to evidence/t3_mutation_result.txt`);
process.exit(allCaught ? 0 : 1);
