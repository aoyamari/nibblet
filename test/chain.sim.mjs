// T5: lib/chain.mjs against Base mainnet state. READ ONLY: live reads at one pinned block, and eth_simulateV1 with
// a prelude that deploys the vault inside the simulation (the same seam server.mjs never uses). Nothing is broadcast.
//
//   node test/chain.sim.mjs            (RPC=<url> to change the endpoint)
//
// Every account is generated in this process and thrown away. The loadAccount cases write a throwaway key to a temp
// file and only ever print booleans; no key is printed.
//
// Exit codes: 0 all pass | 1 a lib/chain.mjs assertion failed | 2 harness failure (RPC, a prelude that did not run).
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { createRequire } from 'node:module';
import {
  createPublicClient, http, custom, encodeDeployData, encodeFunctionData, decodeFunctionResult, encodeAbiParameters,
  getContractAddress, keccak256, toHex, parseAbi,
} from 'viem';
import { base } from 'viem/chains';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { compileWithMocks } from '../lib/build.mjs';
import * as chain from '../lib/chain.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const RPC = process.env.RPC ?? 'https://base-rpc.publicnode.com';

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const NVDAC = '0xb20000000000000000000078ee7ce2fE4908108C';
const FEED = '0x04689a41629776563E6822F76f2e57D148d28513';
const POOL = '0x853F5f1B92b16714Fe6CDA67CAad0856B83C7ab9';
const ROUTER = '0x698Cb2b6dd822994581fEa6eA4Fc755d1363A92F';
const FACTORY = '0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef';
const AAPLC = '0xb200000000000000000000C2e324d24d7eEcd1fb';
const AAPLC_POOL = '0xA3b1E3f9747065e2073722Ff4c9027d3eA4994F0';
const USD = 500_000n; // $0.50
const OPEN = new Date('2026-12-08T15:00:00Z'); // Tue 10:00 New York
const SATURDAY = new Date('2026-12-12T15:00:00Z');
const HOUR = 3600n;

const C = compileWithMocks();
const fresh = () => privateKeyToAccount(generatePrivateKey()).address;
const OWNER = fresh();
const AGENT = fresh();
const OPEX = fresh();
const slotOf = (a) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, 9n]));
const show = (v) => chain.toJson(v);
const feedAbi = parseAbi(['function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)']);

// ------------------------------------------------------------------ results

const results = [];
const info = {};
const record = (group, name, pass, detail = '') => {
  results.push({ group, case: name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL [CHAIN]'} ${group} | ${name}${detail ? ` | ${detail}` : ''}`);
};
const eq = (group, name, got, want) => record(group, name, show(got) === show(want), `got ${show(got)}${show(got) === show(want) ? '' : `, want ${show(want)}`}`);
function finish(code, note) {
  const failed = results.filter((r) => !r.pass).length;
  writeFileSync(`${ROOT}evidence/t5_chain_result.json`, chain.toJson({ at: new Date().toISOString(), rpc: RPC, passed: results.length - failed, failed, note, info, results }, 1));
  console.log(`\n${results.length - failed}/${results.length} pass${note ? ` | ${note}` : ''} | written to evidence/t5_chain_result.json`);
  process.exit(code);
}
const harness = (msg) => {
  console.log(`FAIL [HARNESS] ${msg}`);
  finish(2, `harness: ${msg}`);
};

// ------------------------------------------------------------------ A. pure rules (no RPC)

function pure() {
  const g = 'A pure';
  const at = (iso) => chain.marketStatus(new Date(iso)).open;
  eq(g, 'market: Tue 09:29 ET closed, 09:30 open, 15:59 open, 16:00 closed',
    [at('2026-12-08T14:29:00Z'), at('2026-12-08T14:30:00Z'), at('2026-12-08T20:59:00Z'), at('2026-12-08T21:00:00Z')], [false, true, true, false]);
  eq(g, 'market: Saturday closed, Christmas closed, 24 Dec closes 13:00 ET',
    [at('2026-12-12T15:00:00Z'), at('2026-12-25T15:00:00Z'), at('2026-12-24T17:59:00Z'), at('2026-12-24T18:00:00Z')], [false, false, true, false]);

  const max = 14_400n;
  const fv = (answer, updatedAt) => chain.feedVerdict(answer, updatedAt, 1_000_000n, max).ok;
  eq(g, 'feed: age == MAX_FEED_AGE ok, +1s stale (vault: block.timestamp - updatedAt > MAX_FEED_AGE)',
    [fv(1n, 1_000_000n - max), fv(1n, 1_000_000n - max - 1n)], [true, false]);
  eq(g, 'feed: updatedAt == now ok, now+1 stale, answer 0 and -1 stale (audit #7)',
    [fv(1n, 1_000_000n), fv(1n, 1_000_001n), fv(0n, 1_000_000n), fv(-1n, 1_000_000n)], [true, false, false, false]);

  eq(g, 'expectedOut: $0.50 at $100/raw token (8+8 dec) = 500000 raw, the vault suite S5 basis (minOut 490000 = 98%)',
    chain.expectedOut(USD, 10_000_000_000n, 8, 8), 500_000n);
  const dv = (r) => chain.deviationVerdict(r, 500_000n, 200n).ok;
  eq(g, 'deviation: 490000 ok, 489999 not, 510000 ok, 510001 not (vault buy bounds, inclusive)',
    [dv(490_000n), dv(489_999n), dv(510_000n), dv(510_001n)], [true, false, true, false]);

  // Every vault function lib/chain.mjs reads exists in the compiled Vault with the same inputs and outputs.
  const sig = (f) => `${f.name}(${f.inputs.map((i) => i.type).join(',')})->(${f.outputs.map((o) => o.type).join(',')})`;
  const compiled = new Set(C.Vault.abi.filter((f) => f.type === 'function').map(sig));
  const missing = chain.vaultAbi.filter((f) => !compiled.has(sig(f))).map(sig);
  record(g, `lib vaultAbi (${chain.vaultAbi.length} functions) matches the compiled Vault`, missing.length === 0, missing.join(' ') || 'all present');

  // loadAccount: a throwaway key in a temp file. Only booleans are printed.
  const dir = mkdtempSync(join(tmpdir(), 'chain-key-'));
  try {
    const key = generatePrivateKey();
    const addr = privateKeyToAccount(key).address;
    const file = join(dir, '.env.test');
    writeFileSync(file, `OTHER=1\nTEST_KEY=${key}\nBAD_KEY=not-a-key-${key.slice(2, 20)}\n`, { mode: 0o600 });
    const acct = chain.loadAccount({ envFile: file, keyVar: 'TEST_KEY', address: addr });
    const leaks = (s) => s.toLowerCase().includes(key.slice(2).toLowerCase());
    record(g, 'loadAccount: right key for the configured address', acct.address === addr);
    record(g, 'loadAccount: the returned account does not expose the key (inspect + JSON)',
      !leaks(inspect(acct, { depth: 10, showHidden: true })) && !leaks(JSON.stringify(acct) ?? ''));
    const err = (args) => { try { chain.loadAccount(args); return null; } catch (e) { return `${e.message}\n${e.stack}`; } };
    const cases = [
      ['wrong address', { envFile: file, keyVar: 'TEST_KEY', address: fresh() }],
      ['invalid key value', { envFile: file, keyVar: 'BAD_KEY' }],
      ['missing variable', { envFile: file, keyVar: 'NOPE' }],
      ['missing file', { envFile: join(dir, 'nope'), keyVar: 'TEST_KEY' }],
    ];
    for (const [label, args] of cases) {
      const m = err(args);
      record(g, `loadAccount: ${label} throws, message has no key material`, m !== null && !leaks(m) && !m.includes(`not-a-key-${key.slice(2, 20)}`));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ simulation helpers

const realPub = chain.client(RPC, 8453);
let head;
let T0; // time of the prelude block

/** A client that counts requests and can fail the n-th one (fault injection). No retries, so n is exact. */
function counting(failAt) {
  let n = 0;
  const pub = createPublicClient({
    chain: base,
    transport: custom({
      async request({ method, params }) {
        n += 1;
        if (n === failAt) throw new Error(`injected failure of request ${n} (${method})`);
        return realPub.request({ method, params });
      },
    }, { retryCount: 0 }),
  });
  return { pub, count: () => n };
}

const ctxOf = (pub, p, extra = {}) => chain.context(pub, { block: head, ...(p ? { prelude: p.blocks } : {}), ...extra });

/**
 * One prelude block at T0 deploying (as OWNER) a MockFeed and a vault on the real NVDAc route, or on a MockRouter
 * route; optionally funds + allocates it, sets a blackout, or deploys another vault build.
 */
function prelude({ answer, updatedAt, route = 'real', blackout, fund, vaultArt = C.Vault }) {
  let nonce = 0n;
  const calls = [];
  const deploy = (art, args) => {
    const address = getContractAddress({ from: OWNER, nonce });
    nonce += 1n;
    calls.push({ from: OWNER, data: encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args }) });
    return address;
  };
  const feed = deploy(C.MockFeed, [8, answer, updatedAt]);
  let token = NVDAC; let router = ROUTER; let pool = POOL; let factory = FACTORY;
  if (route === 'mock') {
    token = deploy(C.MockToken, [10n ** 18n]);
    router = deploy(C.MockRouter, [USDC, token, answer]);
    pool = router; factory = router;
  }
  const vault = deploy(vaultArt, [USDC, factory, AGENT, OPEX, [token], [feed], [router], [pool], [10]]);
  const call = (from, functionName, args) => calls.push({ from, to: vault, data: encodeFunctionData({ abi: C.Vault.abi, functionName, args }) });
  if (blackout) call(OWNER, 'setBlackout', [token, blackout]);
  if (fund) call(AGENT, 'allocate', [[]]);
  const block = { blockOverrides: { time: toHex(T0) }, calls };
  if (fund) block.stateOverrides = { [USDC]: { stateDiff: { [slotOf(vault)]: toHex(fund, { size: 32 }) } } };
  return { blocks: [block], vault, feed, token };
}

/** A prelude must run completely, or a NO_GO later could come from a broken setup instead of the library. */
async function checkPrelude(p, label) {
  const [blk] = await realPub.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: p.blocks, validation: false }, toHex(head)] });
  const bad = blk.calls.findIndex((c) => c.status !== '0x1');
  if (bad >= 0) harness(`prelude "${label}": call ${bad} failed (${blk.calls[bad].error?.message ?? 'no reason'})`);
}

async function run(label, opts, args) {
  const p = prelude(opts);
  await checkPrelude(p, label);
  const extra = typeof args === 'function' ? args(p) : args;
  return { p, r: await chain.preflight(ctxOf(realPub, p), { vault: p.vault, token: NVDAC, usdIn: USD, now: OPEN, ...extra }) };
}
const codes = (r) => r.reasons.map((x) => x.code);

// ------------------------------------------------------------------ B. live reads at the pinned block (Multicall3)

async function live() {
  const g = 'B live';
  const ctx = ctxOf(realPub);
  const params = { usdc: USDC, clFactory: FACTORY };
  const route = { token: NVDAC, feed: FEED, router: ROUTER, pool: POOL, tickSpacing: 10, feedDecimals: 8, tokenDecimals: 8 };

  const rt = await chain.routeCheck(ctx, params, route);
  record(g, 'routeCheck NVDAc: pool from the Aerodrome factory, router on it, registry-approved, gauge -> Voter', rt.ok, rt.problems.join('; ') || 'no problems');
  const wrong = await chain.routeCheck(ctx, params, { ...route, pool: AAPLC_POOL });
  record(g, 'routeCheck NVDAc with the AAPLc pool -> not ok', !wrong.ok, wrong.problems.join('; '));

  const pol = await chain.policyCheck(ctx, NVDAC, { pool: POOL, recipient: fresh() });
  record(g, 'policyCheck NVDAc: B20, 3 transfer scopes exist, pool may send + execute, a fresh address may receive',
    pol.ok && pol.b20 && Object.values(pol.scopes).every((s) => s.exists === true), pol.problems.join('; ') || Object.values(pol.scopes).map((s) => s.type).join('/'));
  const notB20 = await chain.policyCheck(ctx, USDC, { pool: POOL, recipient: fresh() });
  record(g, 'policyCheck USDC: not a B20 -> no transfer policy', notB20.ok && notB20.b20 === false);

  const q = await chain.quote(ctx, params, route, USD);
  const round = await realPub.readContract({ address: FEED, abi: feedAbi, functionName: 'latestRoundData', blockNumber: head });
  const expected = chain.expectedOut(USD, round[1], 8, 8);
  const dev = q.ok ? chain.deviationVerdict(q.amountOut, expected, 200n).deviationBps : null;
  info.liveQuote = { block: head, amountOut: q.amountOut, feedAnswer: round[1], feedExpected: expected, deviationBps: dev };
  record(g, 'quote $0.50 NVDAc through the real pool (USDC override proven in-block) within ±5% of the real feed (units sanity)',
    q.ok && Math.abs(dev) <= 500, q.ok ? `out ${q.amountOut} raw vs feed ${expected} (${dev} bps), gas ${q.gasUsed}` : q.detail);

  const notVault = await chain.preflight(ctxOf(realPub), { vault: USDC, token: NVDAC, usdIn: USD, now: OPEN });
  record(g, 'preflight with a non-vault address -> NO_GO + unavailable (getters revert)',
    notVault.verdict === 'NO_GO' && notVault.unavailable === true && codes(notVault).join() === 'DATA_UNAVAILABLE', notVault.reasons[0]?.detail);

  const down = await chain.preflight(chain.context(chain.client('http://127.0.0.1:9', 8453)), { vault: USDC, token: NVDAC, usdIn: USD, now: OPEN });
  record(g, 'RPC down -> NO_GO + unavailable, never GO', down.verdict === 'NO_GO' && down.unavailable === true, down.reasons[0]?.detail.slice(0, 90));

  const wrongChain = await chain.preflight(chain.context(chain.client(RPC, 84532)), { vault: USDC, token: NVDAC, usdIn: USD, now: OPEN });
  record(g, 'RPC serving another chain -> NO_GO + unavailable', wrongChain.unavailable === true && /serves chain 8453/.test(wrongChain.reasons[0]?.detail), wrongChain.reasons[0]?.detail);
  return q;
}

// ------------------------------------------------------------------ C. simulated vault

async function simulated(liveQuote) {
  const g = 'C vault in simulation';
  // Feed answer calibrated so the real pool's $0.50 fill is the feed amount (deviation ~0), then moved per case.
  const A = (USD * 10n ** 16n) / (liveQuote.amountOut * 10n ** 6n);
  info.calibratedAnswer = A;
  const freshFeed = { answer: A, updatedAt: T0 };

  const { p, r: go } = await run('GO', freshFeed);
  record(g, 'fresh feed, market open, real route -> GO with no reasons', go.verdict === 'GO' && go.reasons.length === 0 && !go.unavailable, `${go.verdict} ${show(go.reasons)}`);
  eq(g, 'limits come from the vault getters', go.vault?.limits, { maxFeedAge: 14_400n, deviationBps: 200n, minBuy: 500_000n, capBps: 4_000n });
  eq(g, 'every check ran and passed', Object.fromEntries(Object.entries(go.checks).map(([k, v]) => [k, v.ok])), { market: true, feed: true, blackout: true, route: true, policy: true, quote: true });
  eq(g, 'vault.check of an unfunded vault = ExceedsBudget (reported, not a market reason)', go.vault?.check, 'ExceedsBudget');
  record(g, 'source: pinned base block, and the vault-clock timestamp of the read block (not before the prelude)', go.source.block === head && go.source.blockTime >= T0, `block ${go.source.block}, time ${go.source.blockTime} >= ${T0}`);
  record(g, 'quote deviation vs the calibrated feed ~0', Math.abs(go.checks.quote.deviationBps) <= 1, `${go.checks.quote.deviationBps} bps`);

  const closed = await chain.preflight(ctxOf(realPub, p), { vault: p.vault, token: NVDAC, usdIn: USD, now: SATURDAY });
  eq(g, 'Saturday -> NO_GO, reasons exactly [MARKET_CLOSED]', [closed.verdict, codes(closed)], ['NO_GO', ['MARKET_CLOSED']]);

  for (const [label, opts, checkWant] of [
    ['feed 5h old', { answer: A, updatedAt: T0 - 5n * HOUR }, 'StalePrice'],
    ['feed updatedAt 1h in the future', { answer: A, updatedAt: T0 + HOUR }, 'StalePrice'],
    ['feed answer 0', { answer: 0n, updatedAt: T0 }, 'StalePrice'],
  ]) {
    const { r } = await run(label, opts);
    eq(g, `${label} -> FEED_STALE only, and vault.check says ${checkWant} in the same block`, [r.verdict, codes(r), r.vault?.check, !!r.unavailable], ['NO_GO', ['FEED_STALE'], checkWant, false]);
  }

  const { r: low } = await run('feed -3%', { answer: (A * 97n) / 100n, updatedAt: T0 });
  eq(g, 'feed -3% -> DEVIATION only (vault.check cannot see it: R8)', [low.verdict, codes(low), low.vault?.check], ['NO_GO', ['DEVIATION'], 'ExceedsBudget']);
  const { r: high } = await run('feed +1.5%', { answer: (A * 1015n) / 1000n, updatedAt: T0 });
  record(g, 'feed +1.5% -> GO (inside ±2%)', high.verdict === 'GO', `${high.verdict} ${high.checks.quote?.deviationBps} bps`);

  const { r: bo } = await run('blackout', { ...freshFeed, blackout: T0 + HOUR });
  eq(g, 'owner blackout -> BLACKOUT, vault.check Blackout', [bo.verdict, codes(bo), bo.vault?.check], ['NO_GO', ['BLACKOUT'], 'Blackout']);

  const na = await chain.preflight(ctxOf(realPub, p), { vault: p.vault, token: AAPLC, usdIn: USD, now: OPEN });
  eq(g, 'token not on the allowlist -> NOT_ALLOWED', [na.verdict, codes(na)], ['NO_GO', ['NOT_ALLOWED']]);
  const bad = await chain.preflight(ctxOf(realPub, p), { vault: p.vault, token: NVDAC, usdIn: 0n, now: OPEN });
  const bad2 = await chain.preflight(ctxOf(realPub, p), { vault: p.vault, token: 'NVDAc', usdIn: USD, now: OPEN });
  eq(g, 'usdIn 0 or a symbol instead of an address -> BAD_INPUT', [codes(bad), codes(bad2)], [['BAD_INPUT'], ['BAD_INPUT']]);

  const { r: mockRun } = await run('mock route', { ...freshFeed, answer: 10_000_000_000n, route: 'mock' }, (pm) => ({ token: pm.token }));
  record(g, 'vault on a MockRouter route (not Aerodrome) -> NO_GO ROUTE, swap itself fine, MockToken has no B20 policy',
    mockRun.verdict === 'NO_GO' && codes(mockRun).join() === 'ROUTE' && mockRun.checks.quote?.ok === true && mockRun.checks.policy?.b20 === false,
    `${codes(mockRun)} | ${mockRun.checks.route?.problems.join('; ')}`);

  // Funded vault: check OK, and the quote equals what the vault's own buy receives at the same point.
  const { p: pf, r: funded } = await run('funded', { ...freshFeed, fund: 10_000_000n });
  eq(g, 'funded vault ($10 allocated) -> vault.check OK and GO', [funded.vault?.check, funded.verdict], ['OK', 'GO']);
  const [, blk] = await realPub.request({ method: 'eth_simulateV1', params: [{ validation: false, blockStateCalls: [...pf.blocks, { calls: [{ from: AGENT, to: pf.vault, data: encodeFunctionData({ abi: C.Vault.abi, functionName: 'buy', args: [NVDAC, USD] }) }] }] }, toHex(head)] });
  const received = blk.calls[0].status === '0x1' ? decodeFunctionResult({ abi: C.Vault.abi, functionName: 'buy', data: blk.calls[0].returnData }) : null;
  eq(g, 'quote amountOut == tokens the vault buy() receives at the same block position', funded.checks.quote?.amountOut, received);

  // A vault build with tighter limits: the library must follow the vault, not its own constants.
  const tight = compileTight();
  const { r: t1 } = await run('tight +1.5%', { answer: (A * 1015n) / 1000n, updatedAt: T0, vaultArt: tight });
  eq(g, 'vault with DEVIATION_BPS 100: feed +1.5% -> DEVIATION (GO on the real vault above)', [codes(t1), t1.vault?.limits.deviationBps], [['DEVIATION'], 100n]);
  const { r: t2 } = await run('tight 2h', { answer: A, updatedAt: T0 - 2n * HOUR, vaultArt: tight });
  eq(g, 'vault with MAX_FEED_AGE 1h: feed 2h old -> FEED_STALE + vault StalePrice (fresh on the real vault)', [codes(t2), t2.vault?.check, t2.vault?.limits.maxFeedAge], [['FEED_STALE'], 'StalePrice', 3600n]);

  // Cache: vault parameters are immutable, so a second request reads them with zero RPC calls.
  const c = counting();
  const cctx = () => ctxOf(c.pub, p, { preludeId: `go-${p.vault}` });
  const params1 = await chain.vaultParams(cctx(), p.vault);
  const before = c.count();
  const params2 = await chain.vaultParams(cctx(), p.vault);
  record(g, 'vaultParams cached: second read makes 0 RPC calls and returns the same frozen object', c.count() === before && params1 === params2 && Object.isFrozen(params2), `${c.count() - before} calls`);

  // Default NO_GO: fail each RPC request of a full GO run in turn; no position may end in GO.
  const probe = counting();
  const goRun = await chain.preflight(ctxOf(probe.pub, p), { vault: p.vault, token: NVDAC, usdIn: USD, now: OPEN });
  const n = probe.count();
  const outcomes = [];
  for (let k = 1; k <= n; k += 1) {
    const f = counting(k);
    const r = await chain.preflight(ctxOf(f.pub, p), { vault: p.vault, token: NVDAC, usdIn: USD, now: OPEN });
    outcomes.push(`${k}:${r.verdict}${r.unavailable ? '/unavailable' : ''}`);
  }
  info.faultInjection = { requestsPerGoRun: n, outcomes };
  record(g, `fault injection: the GO run makes ${n} requests; failing any one of them -> NO_GO + unavailable`,
    goRun.verdict === 'GO' && n > 0 && outcomes.every((o) => o.endsWith(':NO_GO/unavailable')), outcomes.join(' '));
}

/** Vault.sol with DEVIATION_BPS 100 and MAX_FEED_AGE 1 hours, same compiler settings. Test only. */
function compileTight() {
  const solc = createRequire(import.meta.url)('solc');
  let src = readFileSync(`${ROOT}contracts/Vault.sol`, 'utf8');
  for (const [a, b] of [['MAX_FEED_AGE = 4 hours;', 'MAX_FEED_AGE = 1 hours;'], ['DEVIATION_BPS = 200;', 'DEVIATION_BPS = 100;']]) {
    if (src.split(a).length !== 2) harness(`tight vault patch "${a}" not found exactly once`);
    src = src.replace(a, b);
  }
  const out = JSON.parse(solc.compile(JSON.stringify({
    language: 'Solidity', sources: { 'Vault.sol': { content: src } },
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'cancun', outputSelection: { '*': { Vault: ['abi', 'evm.bytecode.object'] } } },
  })));
  if ((out.errors ?? []).some((e) => e.severity === 'error')) harness('tight vault does not compile');
  const v = out.contracts['Vault.sol'].Vault;
  return { abi: v.abi, bytecode: `0x${v.evm.bytecode.object}` };
}

// ------------------------------------------------------------------ main

try {
  pure();
  head = (await realPub.getBlockNumber()) - 3n;
  T0 = (await realPub.getBlock({ blockNumber: head })).timestamp + 60n;
  info.baseBlock = head;
  const q = await live();
  if (!q.ok) harness(`live quote failed (${q.detail}); cannot calibrate the simulated feed`);
  await simulated(q);
} catch (e) {
  harness(e.stack ?? e.message);
}
finish(results.some((r) => !r.pass) ? 1 : 0);
