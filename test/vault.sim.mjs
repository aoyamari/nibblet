// T3: Vault suite against live Base mainnet state through eth_simulateV1 (R1). SIMULATION ONLY.
//
//   node test/vault.sim.mjs            (RPC=<url> to change the endpoint)
//
// Nothing is broadcast and no funded key is used. Every account here is generated in this process and thrown
// away; buyer keys only sign EIP-3009 authorizations whose USDC exists inside the simulation (state overrides).
// No key is printed.
//
// Exit codes: 0 all pass | 1 a vault assertion failed | 2 harness failure, or STOP because the real swap through
// pool 0x853F failed (report before touching the design).
import { writeFileSync } from 'node:fs';
import {
  createPublicClient, http, parseAbi, encodeFunctionData, decodeFunctionResult, decodeErrorResult, decodeEventLog,
  encodeDeployData, encodeAbiParameters, getContractAddress, keccak256, toHex, toBytes, toFunctionSelector, parseSignature,
} from 'viem';
import { base } from 'viem/chains';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { compileWithMocks } from '../lib/build.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const RPC = process.env.RPC ?? 'https://base-rpc.publicnode.com';

// Base mainnet, pinned.
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const NVDAC = '0xb20000000000000000000078ee7ce2fE4908108C';
const FEED = '0x04689a41629776563E6822F76f2e57D148d28513'; // NVDA NAV, USD per raw NVDAc token
const POOL = '0x853F5f1B92b16714Fe6CDA67CAad0856B83C7ab9'; // Aerodrome CL USDC/NVDAc, tickSpacing 10
const ROUTER = '0x698Cb2b6dd822994581fEa6eA4Fc755d1363A92F';
const TICK_SPACING = 10;
const POLICY_REGISTRY = '0x8453000000000000000000000000000000000002';
const USDC_BALANCE_SLOT = 9n;
const FOUR_HOURS = 14_400n;
const DAY = 86_400n;

// ------------------------------------------------------------------ compile (lib/build.mjs: same settings as deploy.mjs)

const C = compileWithMocks();
const vaultAbi = C.Vault.abi;
const usdcAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)',
  'function transfer(address,uint256) returns (bool)', 'function name() view returns (string)', 'function version() view returns (string)',
  'function authorizationState(address,bytes32) view returns (bool)',
  'function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)',
]);
const tokenAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)', 'function balanceOfUI(address) view returns (uint256)',
  'function uiMultiplier() view returns (uint256)', 'function policyId(bytes32) view returns (uint64)',
]);
const feedAbi = parseAbi(['function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)']);
const registryAbi = parseAbi(['function policyExists(uint64) view returns (bool)', 'function isAuthorized(uint64,address) view returns (bool)']);
const sel = (name) => toFunctionSelector(`${name}()`);
const OK = '0x00000000';

const pub = createPublicClient({ chain: base, transport: http(RPC) });
const randomBytes32 = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const freshAddress = () => privateKeyToAccount(generatePrivateKey()).address;
const slotOf = (a) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, USDC_BALANCE_SLOT]));
const fmt = (v) => (typeof v === 'bigint' ? v.toString() : JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x)));

// ------------------------------------------------------------------ results

const results = [];
const record = (scenario, name, pass, detail, kind = 'VAULT') => {
  results.push({ scenario, case: name, pass, kind, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${pass ? '' : `[${kind}] `}${scenario} | ${name}${detail ? ` | ${detail}` : ''}`);
};
function finish(code, note) {
  const failed = results.filter((r) => !r.pass);
  const summary = { at: new Date().toISOString(), rpc: RPC, baseBlock: ctx.baseBlock?.toString(), solc: C.solc, vaultInitcodeHash: C.initcodeHash, passed: results.length - failed.length, failed: failed.length, note, ctx: ctx.info, results };
  writeFileSync(`${ROOT}evidence/t3_sim_result.json`, fmt(summary));
  console.log(`\n${results.length - failed.length}/${results.length} pass${note ? ` | ${note}` : ''} | written to evidence/t3_sim_result.json`);
  process.exit(code);
}

// ------------------------------------------------------------------ scenario builder

const OWNER = freshAddress();
const AGENT = freshAddress();
const OPEX = freshAddress();
const STRANGER = freshAddress();
const RELAYER = freshAddress();
const DONOR = freshAddress();
const ctx = { info: {} };

function scenario(name) {
  const blocks = [];
  const steps = [];
  let ownerNonce = 0n;
  const push = (from, to, data) => {
    blocks.at(-1).calls.push(to ? { from, to, data } : { from, data });
    if (from === OWNER) ownerNonce += 1n;
    return { bi: blocks.length - 1, ci: blocks.at(-1).calls.length - 1 };
  };
  const sc = {
    name, blocks, steps, captured: {},
    block(time, overrides) {
      blocks.push({ blockOverrides: { time: toHex(time) }, ...(overrides ? { stateOverrides: overrides } : {}), calls: [] });
      return sc;
    },
    deploy(label, art, args) {
      const address = getContractAddress({ from: OWNER, nonce: ownerNonce });
      steps.push({ label, expect: 'ok', ...push(OWNER, null, encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args })) });
      return address;
    },
    // expect: 'ok' | { revert: 'Name' } | { panic: 1n }; after(call, events) returns [pass, detail] or undefined
    tx(label, from, to, abi, functionName, args, expect = 'ok', after) {
      steps.push({ label, expect, after, abi, ...push(from, to, encodeFunctionData({ abi, functionName, args })) });
    },
    // read inside the simulation; check(value) returns [pass, detail]
    view(label, to, abi, functionName, args, check) {
      steps.push({ label, view: { abi, functionName }, check, ...push(STRANGER, to, encodeFunctionData({ abi, functionName, args })) });
    },
  };
  return sc;
}

// x402 settlement as the CDP relayer does it: EIP-3009 transferWithAuthorization signed by the buyer.
async function pay(sc, buyer, to, value, nonce = randomBytes32()) {
  const message = { from: buyer.address, to, value, validAfter: 0n, validBefore: 2n ** 48n, nonce };
  const signature = await buyer.signTypedData({
    domain: ctx.usdcDomain, primaryType: 'TransferWithAuthorization', message,
    types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
  });
  const { r, s, v, yParity } = parseSignature(signature);
  sc.tx(`settle ${value} USDC via transferWithAuthorization`, RELAYER, USDC, usdcAbi, 'transferWithAuthorization',
    [message.from, to, value, 0n, message.validBefore, nonce, Number(v ?? BigInt(yParity) + 27n), r, s]);
  return { authorizer: buyer.address, nonce, amount: value };
}

const fund = (balances) => ({ [USDC]: { stateDiff: Object.fromEntries(Object.entries(balances).map(([a, v]) => [slotOf(a), toHex(v, { size: 32 })])) } });
const buyer = () => privateKeyToAccount(generatePrivateKey());
const eq = (want) => (got) => [got === want, `got ${fmt(got)}${got === want ? '' : `, want ${fmt(want)}`}`];

function decodeRevert(data) {
  if (!data || data === '0x') return { name: 'EmptyRevert' };
  try {
    const d = decodeErrorResult({ abi: vaultAbi, data });
    return { name: d.errorName, args: d.args };
  } catch {
    return { name: `Unknown(${data.slice(0, 10)})`, data };
  }
}

function allocated(want) {
  return (call, events) => {
    const e = events.find((x) => x.eventName === 'Allocated');
    if (!e) return [false, 'no Allocated event'];
    const got = { inflow: e.args.inflow, opex: e.args.opex, reserve: e.args.reserve, investFrom: e.args.investFrom, investTo: e.args.investTo };
    const pass = Object.entries(want).every(([k, v]) => got[k] === v);
    return [pass, `id ${e.args.id} ${fmt(got)}${pass ? '' : ` want ${fmt(want)}`}`];
  };
}

async function run(sc, vaults) {
  let out;
  try {
    out = await pub.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: sc.blocks, validation: false }, toHex(ctx.baseBlock)] });
  } catch (e) {
    record(sc.name, 'eth_simulateV1 request', false, e.shortMessage ?? e.message, 'HARNESS');
    return false;
  }
  const lower = vaults.map((v) => v.toLowerCase());
  let ok = true;
  for (const st of sc.steps) {
    const call = out[st.bi]?.calls?.[st.ci];
    if (!call) { record(sc.name, st.label, false, 'missing call result', 'HARNESS'); ok = false; continue; }
    const success = call.status === '0x1';
    const events = (call.logs ?? []).filter((l) => lower.includes(l.address.toLowerCase())).map((l) => {
      try { return decodeEventLog({ abi: vaultAbi, data: l.data, topics: l.topics }); } catch { return null; }
    }).filter(Boolean);
    st.call = call;
    st.events = events;
    if (st.view) {
      if (!success) { record(sc.name, st.label, false, `view reverted ${decodeRevert(call.returnData).name}`); ok = false; continue; }
      const value = decodeFunctionResult({ abi: st.view.abi, functionName: st.view.functionName, data: call.returnData });
      const [pass, detail] = st.check(value);
      record(sc.name, st.label, pass, detail);
      ok &&= pass;
      continue;
    }
    if (st.expect === 'ok') {
      if (!success) {
        const why = decodeRevert(call.error?.data ?? call.returnData);
        record(sc.name, st.label, false, `reverted ${why.name}${why.args ? fmt(why.args) : ''} ${call.error?.message ?? ''}`.trim());
        ok = false;
        continue;
      }
      const [pass, detail] = st.after ? st.after(call, events) : [true, ''];
      if (st.after || !st.label.startsWith('settle') && !st.label.startsWith('mock')) record(sc.name, st.label, pass, detail);
      else if (!pass) record(sc.name, st.label, false, detail);
      ok &&= pass;
      continue;
    }
    const why = success ? { name: 'success' } : decodeRevert(call.error?.data ?? call.returnData);
    const want = st.expect.revert ?? `Panic(${st.expect.panic})`;
    const got = why.name === 'Panic' ? `Panic(${why.args?.[0]})` : why.name;
    const pass = got === want;
    record(sc.name, st.label, pass, `reverts ${got}${pass ? '' : `, want ${want}`}`);
    ok &&= pass;
  }
  return ok;
}

// ------------------------------------------------------------------ preflight (harness checks, real reads)

async function preflight() {
  const P = 'preflight';
  const chainId = await pub.getChainId();
  if (chainId !== 8453) { record(P, 'RPC is Base mainnet', false, `chainId ${chainId}`, 'HARNESS'); finish(2, 'wrong chain'); }
  // Public RPC nodes are load balanced and can lag a block or two; pin a base block a few blocks back.
  ctx.baseBlock = (await pub.getBlockNumber()) - 3n;
  const b = await pub.getBlock({ blockNumber: ctx.baseBlock });
  ctx.T0 = b.timestamp + 30n;
  const at = { blockNumber: ctx.baseBlock };
  const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args, ...at });

  const [stored, poolBal] = await Promise.all([pub.getStorageAt({ address: USDC, slot: slotOf(POOL), ...at }), read(USDC, usdcAbi, 'balanceOf', [POOL])]);
  const slotOk = BigInt(stored) === poolBal;
  record(P, 'USDC balance slot 9 matches balanceOf', slotOk, `pool balance ${poolBal}`, 'HARNESS');
  ctx.usdcDomain = { name: await read(USDC, usdcAbi, 'name'), version: await read(USDC, usdcAbi, 'version'), chainId: 8453, verifyingContract: USDC };
  const [, answer, , updatedAt] = await read(FEED, feedAbi, 'latestRoundData');
  ctx.answer = answer;
  ctx.feedAgeAtT0 = ctx.T0 - updatedAt;
  ctx.realFeedFresh = answer > 0n && ctx.feedAgeAtT0 <= FOUR_HOURS;
  ctx.uiMultiplier = await read(NVDAC, tokenAbi, 'uiMultiplier');
  ctx.info = { baseBlockTime: new Date(Number(b.timestamp) * 1000).toISOString(), feedAnswer: answer, feedAgeMinAtT0: Number(ctx.feedAgeAtT0) / 60, realFeedFresh: ctx.realFeedFresh, nvdacUiMultiplier: ctx.uiMultiplier, usdcDomain: ctx.usdcDomain };
  record(P, 'real NVDA feed', true, `answer ${answer} (8 dec, per raw token), age ${(Number(ctx.feedAgeAtT0) / 60).toFixed(1)} min at T0 -> ${ctx.realFeedFresh ? 'fresh, real feed used' : 'STALE, swap cases use MockFeed with the real answer'}`, 'HARNESS');

  // Hermes #5: the B20 policy must accept the simulated vault addresses before any swap is attempted.
  // policyExists first: isAuthorized answers true even for unknown IDs.
  const scopes = ['TRANSFER_SENDER_POLICY', 'TRANSFER_RECEIVER_POLICY', 'TRANSFER_EXECUTOR_POLICY'];
  const vaultAddrs = [0n, 1n].map((n) => getContractAddress({ from: OWNER, nonce: n }));
  let policyOk = true;
  for (const s of scopes) {
    const id = await read(NVDAC, tokenAbi, 'policyId', [keccak256(toBytes(s))]);
    const exists = await read(POLICY_REGISTRY, registryAbi, 'policyExists', [id]);
    const who = { ...Object.fromEntries(vaultAddrs.map((a, i) => [`vault@nonce${i}`, a])), pool: POOL, router: ROUTER };
    const auth = {};
    for (const [k, a] of Object.entries(who)) auth[k] = exists ? await read(POLICY_REGISTRY, registryAbi, 'isAuthorized', [id, a]) : 'POLICY_MISSING';
    const pass = exists && Object.values(auth).every((x) => x === true);
    policyOk &&= pass;
    record(P, `B20 policy ${s} (id ${id})`, pass, `exists ${exists} ${fmt(auth)}`, 'HARNESS');
  }
  if (!slotOk || !policyOk) finish(2, 'harness preflight failed: not a vault bug; fix the harness (slot layout or simulated address policy) first');
}

// A feed for scenarios that swap NVDAc: the real feed when fresh, else a MockFeed holding the real answer.
function nvdaFeed(sc, t) {
  return ctx.realFeedFresh ? FEED : sc.deploy('deploy MockFeed (real answer; real feed stale)', C.MockFeed, [8, ctx.answer, t]);
}
const vaultArgs = (feed, token = NVDAC, router = ROUTER, pool = POOL) => [USDC, AGENT, OPEX, [token], [feed], [router], [pool], [TICK_SPACING]];
const expectedRaw = (usdIn, price) => (usdIn * 10n ** 16n) / (price * 10n ** 6n);

// ------------------------------------------------------------------ S1: the real swap (STOP case)

async function s1() {
  const sc = scenario('S1 swap asli lewat pool 0x853F');
  const b1 = buyer();
  sc.block(ctx.T0, fund({ [b1.address]: 5_000_000n }));
  const feed = nvdaFeed(sc, ctx.T0);
  const V = sc.deploy('deploy Vault (route NVDAc -> pool 0x853F, router 0x698C)', C.Vault, vaultArgs(feed));
  const ref = await pay(sc, b1, V, 5_000_000n);
  sc.tx('allocate $5.00', AGENT, V, vaultAbi, 'allocate', [[ref]], 'ok', allocated({ inflow: 5_000_000n, opex: 200_000n, reserve: 1_500_000n, investFrom: 0n, investTo: 3_300_000n }));
  sc.view('check(NVDAc, $0.50) == 0x00000000', V, vaultAbi, 'check', [NVDAC, 500_000n], eq(OK));
  sc.tx('buy(NVDAc, $0.50) through the real pool + real B20', AGENT, V, vaultAbi, 'buy', [NVDAC, 500_000n], 'ok', (call, events) => {
    const e = events.find((x) => x.eventName === 'Purchased');
    if (!e) return [false, 'no Purchased event'];
    const exp = expectedRaw(500_000n, e.args.clPrice);
    const devPct = (Number(e.args.received) / Number(exp) - 1) * 100;
    sc.captured.received = e.args.received;
    sc.captured.devPct = devPct;
    const pass = e.args.usdIn === 500_000n && e.args.spentFrom === 0n && e.args.spentTo === 500_000n && e.args.multiplier === ctx.uiMultiplier && Math.abs(devPct) <= 2;
    return [pass, `received ${e.args.received} raw vs feed-implied ${exp} (${devPct >= 0 ? '+' : ''}${devPct.toFixed(3)}%), multiplier ${e.args.multiplier}, spent [${e.args.spentFrom}, ${e.args.spentTo}), gas ${BigInt(call.gasUsed)}`];
  });
  sc.view('USDC.balanceOf(vault) fell by exactly usdIn: 4.30', USDC, usdcAbi, 'balanceOf', [V], eq(4_300_000n));
  sc.view('NVDAc.balanceOf(vault) == received', NVDAC, tokenAbi, 'balanceOf', [V], (got) => [got === sc.captured.received && got > 0n, `got ${got}`]);
  sc.view('USDC allowance vault -> router back to 0', USDC, usdcAbi, 'allowance', [V, ROUTER], eq(0n));
  sc.view('recordedBalance 4.30', V, vaultAbi, 'recordedBalance', [], eq(4_300_000n));
  sc.view('reservedUSDC 1.50', V, vaultAbi, 'reservedUSDC', [], eq(1_500_000n));
  sc.view('spent[NVDAc] 0.50', V, vaultAbi, 'spent', [NVDAC], eq(500_000n));

  // Hermes #3: the invariant assert is wired into every state-changing function. Corrupt reservedUSDC above
  // the balance with a storage override and each function must Panic(0x01).
  const slot = C.Vault.layout.storage.find((s) => s.label === 'reservedUSDC').slot;
  sc.block(ctx.T0 + 60n, { [V]: { stateDiff: { [toHex(BigInt(slot), { size: 32 })]: toHex(10n ** 12n, { size: 32 }) } } });
  sc.tx('invariant: buy with reservedUSDC > balance', AGENT, V, vaultAbi, 'buy', [NVDAC, 500_000n], { panic: 1n });
  sc.tx('invariant: allocate with reservedUSDC > balance', AGENT, V, vaultAbi, 'allocate', [[]], { panic: 1n });
  sc.tx('invariant: setBlackout with reservedUSDC > balance', OWNER, V, vaultAbi, 'setBlackout', [NVDAC, 0n], { panic: 1n });

  const ok = await run(sc, [V]);
  const swap = sc.steps.find((s) => s.label.startsWith('buy(NVDAc, $0.50) through'));
  ctx.info.s1 = { vault: V, received: sc.captured.received, deviationPct: sc.captured.devPct, swapStatus: swap?.call?.status };
  if (!swap?.call || swap.call.status !== '0x1') {
    const why = swap?.call ? decodeRevert(swap.call.error?.data ?? swap.call.returnData) : { name: 'no result' };
    const known = vaultAbi.some((x) => x.type === 'error' && x.name === why.name);
    finish(2, `STOP: the real swap through pool 0x853F failed in simulation (${why.name}${why.data ? ` ${why.data}` : ''}; ${known ? 'vault check' : 'not a vault error: B20/router/simulation'}). Report before changing the design.`);
  }
  return ok;
}

// ------------------------------------------------------------------ S2: allocate table + claims + auth

async function s2() {
  const sc = scenario('S2 allocate + klaim');
  const [A, B, Cb, D, E, F] = [buyer(), buyer(), buyer(), buyer(), buyer(), buyer()];
  sc.block(ctx.T0, fund({ [A.address]: 1_990_000n, [B.address]: 100_000n, [Cb.address]: 50_000n, [D.address]: 10_000n, [E.address]: 100_000n, [F.address]: 500_000n }));
  const V = sc.deploy('deploy Vault', C.Vault, vaultArgs(FEED));
  sc.tx('third party calls allocate -> NotOwner (Hermes #1)', STRANGER, V, vaultAbi, 'allocate', [[]], { revert: 'NotOwner' });
  const shared = randomBytes32();
  const refA = await pay(sc, A, V, 1_990_000n, shared);
  sc.tx('allocate $1.99: reserve 30%, opex 10%, invest 60%', AGENT, V, vaultAbi, 'allocate', [[refA]], 'ok', allocated({ inflow: 1_990_000n, opex: 199_000n, reserve: 597_000n, investFrom: 0n, investTo: 1_194_000n }));
  sc.view('claim stores amount + allocation id', V, vaultAbi, 'claimOf', [A.address, shared], (got) => [got[0] === 1_990_000n && got[1] === 1n, `got ${fmt(got)}`]);
  sc.tx('same (authorizer, nonce) again', AGENT, V, vaultAbi, 'allocate', [[refA]], { revert: 'AlreadyClaimed' });
  const refB = await pay(sc, B, V, 100_000n, shared);
  sc.tx('same nonce, other authorizer, owner calls: ok; opex hits the $0.20 day cap', OWNER, V, vaultAbi, 'allocate', [[refB]], 'ok', allocated({ inflow: 100_000n, opex: 1_000n, reserve: 30_000n, investFrom: 1_194_000n, investTo: 1_263_000n }));
  sc.tx('authorization never used', AGENT, V, vaultAbi, 'allocate', [[{ authorizer: Cb.address, nonce: randomBytes32(), amount: 1n }]], { revert: 'UnusedAuthorization' });
  const refC = await pay(sc, Cb, STRANGER, 50_000n); // a real payment to someone else: valid ref, no inflow
  sc.tx('valid ref with no new USDC: inflow 0, nothing split', AGENT, V, vaultAbi, 'allocate', [[refC]], 'ok', allocated({ inflow: 0n, opex: 0n, reserve: 0n, investFrom: 1_263_000n, investTo: 1_263_000n }));
  const refD = await pay(sc, D, V, 10_000n);
  sc.tx('same ref twice in one call', AGENT, V, vaultAbi, 'allocate', [[refD, refD]], { revert: 'AlreadyClaimed' });
  sc.tx('allocate $0.01, opex cap used: reserve 30%, rest invest', AGENT, V, vaultAbi, 'allocate', [[refD]], 'ok', allocated({ inflow: 10_000n, opex: 0n, reserve: 3_000n, investFrom: 1_263_000n, investTo: 1_270_000n }));
  sc.view('opexWallet capped at 0.20 on day 1', USDC, usdcAbi, 'balanceOf', [OPEX], eq(200_000n));

  sc.block(ctx.T0 + DAY);
  const refE = await pay(sc, E, V, 100_000n);
  sc.tx('next day, $0.10 still splits 30/10/60 (small money becomes invest)', AGENT, V, vaultAbi, 'allocate', [[refE]], 'ok', allocated({ inflow: 100_000n, opex: 10_000n, reserve: 30_000n, investFrom: 1_270_000n, investTo: 1_330_000n }));
  const refF = await pay(sc, F, V, 500_000n);
  sc.tx('next day, $0.50: 30/10/60', AGENT, V, vaultAbi, 'allocate', [[refF]], 'ok', allocated({ inflow: 500_000n, opex: 50_000n, reserve: 150_000n, investFrom: 1_330_000n, investTo: 1_630_000n }));
  sc.tx('empty allocate, no new USDC', AGENT, V, vaultAbi, 'allocate', [[]], 'ok', allocated({ inflow: 0n }));
  sc.view('opexWallet total 0.26', USDC, usdcAbi, 'balanceOf', [OPEX], eq(260_000n));
  sc.view('reservedUSDC 0.81', V, vaultAbi, 'reservedUSDC', [], eq(810_000n));
  sc.view('investTotal 1.63', V, vaultAbi, 'investTotal', [], eq(1_630_000n));
  sc.view('recordedBalance 2.44 == USDC balance', V, vaultAbi, 'recordedBalance', [], eq(2_440_000n));
  sc.view('USDC.balanceOf(vault) 2.44', USDC, usdcAbi, 'balanceOf', [V], eq(2_440_000n));
  sc.view('allocationCount 7 (reverts do not count)', V, vaultAbi, 'allocationCount', [], eq(7n));
  return run(sc, [V]);
}

// ------------------------------------------------------------------ S3: buy revert table (MockFeed)

async function s3() {
  const sc = scenario('S3 revert buy');
  const g = buyer();
  const T0 = ctx.T0;
  const T1 = T0 + 3_601n;
  const real = ctx.answer;
  sc.block(T0, fund({ [g.address]: 2_100_000n }));
  const mock = sc.deploy('deploy MockFeed (real answer)', C.MockFeed, [8, real, T0]);
  const V = sc.deploy('deploy Vault (NVDAc via MockFeed, real pool)', C.Vault, vaultArgs(mock));
  const setFeed = (label, answer, updatedAt) => sc.tx(`mock: ${label}`, RELAYER, mock, C.MockFeed.abi, 'set', [answer, updatedAt]);
  const both = (label, token, usdIn, err, from = AGENT) => {
    sc.view(`check ${label} -> ${err}`, V, vaultAbi, 'check', [token, usdIn], eq(sel(err)));
    sc.tx(`buy ${label}`, from, V, vaultAbi, 'buy', [token, usdIn], { revert: err });
  };
  const refG = await pay(sc, g, V, 2_100_000n);
  sc.tx('allocate $2.10 (invest 1.27, cap 0.508)', AGENT, V, vaultAbi, 'allocate', [[refG]], 'ok', allocated({ investTo: 1_270_000n }));

  setFeed('stale by 4h + 1s', real, T0 - FOUR_HOURS - 1n);
  sc.tx('stranger buys with a stale feed -> NotOwner first (R6)', STRANGER, V, vaultAbi, 'buy', [NVDAC, 500_000n], { revert: 'NotOwner' });
  sc.tx('stranger setBlackout', STRANGER, V, vaultAbi, 'setBlackout', [NVDAC, T0 + 3_600n], { revert: 'NotOwner' });
  sc.tx('agent setBlackout (owner only)', AGENT, V, vaultAbi, 'setBlackout', [NVDAC, T0 + 3_600n], { revert: 'NotOwner' });
  both('feed 4h + 1s old', NVDAC, 500_000n, 'StalePrice');
  setFeed('exactly 4h old', real, T0 - FOUR_HOURS);
  sc.view('check feed exactly 4h old -> passes', V, vaultAbi, 'check', [NVDAC, 500_000n], eq(OK));
  setFeed('answer 0', 0n, T0);
  both('answer 0', NVDAC, 500_000n, 'StalePrice');
  setFeed('answer -1', -1n, T0);
  both('answer -1', NVDAC, 500_000n, 'StalePrice');
  setFeed('fresh', real, T0);
  both('token not on the allowlist', freshAddress(), 500_000n, 'NotAllowed');
  sc.tx('owner setBlackout(NVDAc, +1h)', OWNER, V, vaultAbi, 'setBlackout', [NVDAC, T0 + 3_600n], 'ok', (call, events) => {
    const e = events.find((x) => x.eventName === 'BlackoutSet');
    return [Boolean(e) && e.args.until === T0 + 3_600n, e ? `BlackoutSet until ${e.args.until}` : 'no BlackoutSet'];
  });
  both('during blackout', NVDAC, 500_000n, 'Blackout');
  setFeed('stale during blackout', real, T0 - FOUR_HOURS - 1n);
  both('blackout + stale feed -> Blackout first', NVDAC, 500_000n, 'Blackout');

  sc.block(T1);
  setFeed('fresh at T1', real, T1);
  sc.view('blackout over -> passes', V, vaultAbi, 'check', [NVDAC, 500_000n], eq(OK));
  both('$1.30 > budget 1.27', NVDAC, 1_300_000n, 'ExceedsBudget');
  both('$0.60 > cap 0.508, < budget', NVDAC, 600_000n, 'CapExceeded');
  both('$0.49 < minimum', NVDAC, 490_000n, 'BelowMinimum');
  setFeed('budget + stale -> StalePrice first (Hermes #2)', real, T1 - FOUR_HOURS - 1n);
  both('$1.30 with stale feed', NVDAC, 1_300_000n, 'StalePrice');
  setFeed('feed +3% vs pool', (real * 103n) / 100n, T1);
  sc.tx('buy $0.50 with feed +3% -> Deviation, swap rolled back', AGENT, V, vaultAbi, 'buy', [NVDAC, 500_000n], { revert: 'Deviation' });
  setFeed('feed -3% vs pool', (real * 97n) / 100n, T1);
  sc.tx('buy $0.50 with feed -3% -> Deviation, swap rolled back', AGENT, V, vaultAbi, 'buy', [NVDAC, 500_000n], { revert: 'Deviation' });
  sc.view('after Deviation: USDC balance unchanged 1.90', USDC, usdcAbi, 'balanceOf', [V], eq(1_900_000n));
  sc.view('after Deviation: no NVDAc', NVDAC, tokenAbi, 'balanceOf', [V], eq(0n));
  sc.view('after Deviation: recordedBalance unchanged', V, vaultAbi, 'recordedBalance', [], eq(1_900_000n));
  sc.view('after Deviation: spentTotal 0', V, vaultAbi, 'spentTotal', [], eq(0n));
  setFeed('real again', real, T1);
  sc.tx('buy $0.50 at the real price', AGENT, V, vaultAbi, 'buy', [NVDAC, 500_000n]);
  setFeed('stale with spent[NVDAc] > 0', real, T1 - FOUR_HOURS - 1n);
  both('spent > 0, cap would block, feed stale -> StalePrice not CapExceeded (Hermes #2)', NVDAC, 500_000n, 'StalePrice');
  setFeed('fresh', real, T1);
  both('same buy with a fresh feed -> CapExceeded', NVDAC, 500_000n, 'CapExceeded');
  return run(sc, [V]);
}

// ------------------------------------------------------------------ S4: provenance ranges, R3, invariant + donation

async function s4() {
  const sc = scenario('S4 rentang + invariant');
  const [h, i] = [buyer(), buyer()];
  sc.block(ctx.T0, fund({ [h.address]: 2_100_000n, [i.address]: 3_000_000n, [DONOR]: 250_000n }));
  const feed = nvdaFeed(sc, ctx.T0);
  const V = sc.deploy('deploy Vault', C.Vault, vaultArgs(feed));
  const reserved = [];
  const trackReserved = (want) => sc.view(`reservedUSDC ${want} (only goes up)`, V, vaultAbi, 'reservedUSDC', [], (got) => { reserved.push(got); return [got === want, `got ${got}`]; });
  const invariant = (label, balance) => sc.view(`USDC.balanceOf(vault) ${balance} >= reservedUSDC (${label})`, USDC, usdcAbi, 'balanceOf', [V], eq(balance));

  const refH = await pay(sc, h, V, 2_100_000n);
  sc.tx('A1 allocate $2.10 (opex paid, capped 0.20)', AGENT, V, vaultAbi, 'allocate', [[refH]], 'ok', allocated({ opex: 200_000n, reserve: 630_000n, investFrom: 0n, investTo: 1_270_000n }));
  trackReserved(630_000n);
  invariant('after allocate + opex', 1_900_000n);
  sc.tx('P1 buy $0.50', AGENT, V, vaultAbi, 'buy', [NVDAC, 500_000n], 'ok', (c, ev) => range(ev, 0n, 500_000n));
  invariant('after buy', 1_400_000n);
  sc.tx('A2 allocate with no new USDC -> inflow 0 (R3)', AGENT, V, vaultAbi, 'allocate', [[]], 'ok', allocated({ inflow: 0n, investFrom: 1_270_000n, investTo: 1_270_000n }));
  const refI = await pay(sc, i, V, 3_000_000n);
  sc.tx('A3 allocate $3.00 (opex room used)', AGENT, V, vaultAbi, 'allocate', [[refI]], 'ok', allocated({ opex: 0n, reserve: 900_000n, investFrom: 1_270_000n, investTo: 3_370_000n }));
  trackReserved(1_530_000n);
  sc.tx('P2 buy $0.80 crossing the A1/A3 boundary', AGENT, V, vaultAbi, 'buy', [NVDAC, 800_000n], 'ok', (c, ev) => range(ev, 500_000n, 1_300_000n));
  sc.tx('donation: plain USDC transfer to the vault', DONOR, USDC, usdcAbi, 'transfer', [V, 250_000n]);
  invariant('after donation, before allocate', 3_850_000n);
  sc.view('recordedBalance ignores the donation until allocate', V, vaultAbi, 'recordedBalance', [], eq(3_600_000n));
  sc.tx('A4 allocate picks the donation up as inflow', AGENT, V, vaultAbi, 'allocate', [[]], 'ok', allocated({ inflow: 250_000n, opex: 0n, reserve: 75_000n, investFrom: 3_370_000n, investTo: 3_545_000n }));
  trackReserved(1_605_000n);
  invariant('end', 3_850_000n);
  sc.view('recordedBalance == reserved + invest - spent == balance', V, vaultAbi, 'recordedBalance', [], eq(3_850_000n));

  const ok = await run(sc, [V]);
  // Offchain: fundedBy from overlapping ranges (what the verifier does, R14).
  const allocs = sc.steps.filter((s) => s.events?.some((e) => e.eventName === 'Allocated')).map((s) => s.events.find((e) => e.eventName === 'Allocated').args);
  const buys = sc.steps.filter((s) => s.events?.some((e) => e.eventName === 'Purchased')).map((s) => s.events.find((e) => e.eventName === 'Purchased').args);
  const fundedBy = buys.map((p) => allocs.map((a) => [a.id, (p.spentTo < a.investTo ? p.spentTo : a.investTo) - (p.spentFrom > a.investFrom ? p.spentFrom : a.investFrom)]).filter(([, v]) => v > 0n));
  const want = [[[1n, 500_000n]], [[1n, 770_000n], [3n, 30_000n]]];
  const pass = fmt(fundedBy) === fmt(want);
  record(sc.name, 'fundedBy from ranges: P1 -> A1 0.50; P2 -> A1 0.77 + A3 0.03', pass, `got ${fmt(fundedBy)}`);
  const mono = reserved.every((v, k) => k === 0 || v >= reserved[k - 1]);
  record(sc.name, 'reservedUSDC never decreased', mono, fmt(reserved));
  return ok && pass && mono;
}
function range(events, from, to) {
  const e = events.find((x) => x.eventName === 'Purchased');
  if (!e) return [false, 'no Purchased'];
  return [e.args.spentFrom === from && e.args.spentTo === to, `spent [${e.args.spentFrom}, ${e.args.spentTo}), received ${e.args.received}`];
}

// ------------------------------------------------------------------ S5: B20-shaped token with multiplier 8 (Hermes #4)

async function s5() {
  const sc = scenario('S5 MockToken multiplier 8');
  const j = buyer();
  const PRICE = 10_000_000_000n; // $100 per raw token, 8 decimals
  sc.block(ctx.T0, fund({ [j.address]: 5_000_000n }));
  const token = sc.deploy('deploy MockToken (uiMultiplier 8)', C.MockToken, [8n * 10n ** 18n]);
  const feed = sc.deploy('deploy MockFeed ($100 per RAW token)', C.MockFeed, [8, PRICE, ctx.T0]);
  const router = sc.deploy('deploy MockRouter (pays at the feed price, raw units)', C.MockRouter, [USDC, token, PRICE]);
  const V = sc.deploy('deploy Vault (MockToken route)', C.Vault, vaultArgs(feed, token, router, router));
  const ref = await pay(sc, j, V, 5_000_000n);
  sc.tx('allocate $5.00', AGENT, V, vaultAbi, 'allocate', [[ref]]);
  sc.tx('buy $0.50: received is raw, expected = usdIn / feed, no multiplier', AGENT, V, vaultAbi, 'buy', [token, 500_000n], 'ok', (c, ev) => {
    const e = ev.find((x) => x.eventName === 'Purchased');
    return [Boolean(e) && e.args.received === 500_000n && e.args.multiplier === 8n * 10n ** 18n, e ? `received ${e.args.received} raw, multiplier ${e.args.multiplier}` : 'no Purchased'];
  });
  sc.view('token.balanceOf(vault) raw 0.005', token, tokenAbi, 'balanceOf', [V], eq(500_000n));
  sc.view('token.balanceOfUI(vault) = raw x 8', token, tokenAbi, 'balanceOfUI', [V], eq(4_000_000n));
  const setOut = (bps) => sc.tx(`mock: router pays ${bps / 100}% of the feed amount`, RELAYER, router, C.MockRouter.abi, 'setOutBps', [BigInt(bps)]);
  setOut(80_000);
  sc.tx('router pays 8x (UI units) -> Deviation', AGENT, V, vaultAbi, 'buy', [token, 500_000n], { revert: 'Deviation' });
  setOut(1_250);
  sc.tx('router pays 1/8 -> Deviation', AGENT, V, vaultAbi, 'buy', [token, 500_000n], { revert: 'Deviation' });
  setOut(10_150);
  sc.tx('router pays +1.5% -> inside ±2%', AGENT, V, vaultAbi, 'buy', [token, 500_000n]);
  return run(sc, [V]);
}

// ------------------------------------------------------------------ S6: first-buy thresholds (R7 + split 30/10/60, D22)

async function s6() {
  const sc = scenario('S6 ambang beli pertama');
  const [k, l, m] = [buyer(), buyer(), buyer()];
  sc.block(ctx.T0, fund({ [k.address]: 800_000n, [l.address]: 1_270_000n, [m.address]: 10_000n }));
  const feed = nvdaFeed(sc, ctx.T0);
  const V = sc.deploy('deploy Vault', C.Vault, vaultArgs(feed));
  sc.tx('inflow $0.80 -> invest 0.48', AGENT, V, vaultAbi, 'allocate', [[await pay(sc, k, V, 800_000n)]], 'ok', allocated({ opex: 80_000n, reserve: 240_000n, investTo: 480_000n }));
  sc.view('cumulative $0.80: $0.50 buy -> ExceedsBudget', V, vaultAbi, 'check', [NVDAC, 500_000n], eq(sel('ExceedsBudget')));
  sc.tx('inflow +$1.27 (opex capped) -> invest 1.249', AGENT, V, vaultAbi, 'allocate', [[await pay(sc, l, V, 1_270_000n)]], 'ok', allocated({ opex: 120_000n, investTo: 1_249_000n }));
  sc.view('cumulative $2.07: cap 0.4996 -> CapExceeded', V, vaultAbi, 'check', [NVDAC, 500_000n], eq(sel('CapExceeded')));
  sc.tx('inflow +$0.01 -> invest 1.256', AGENT, V, vaultAbi, 'allocate', [[await pay(sc, m, V, 10_000n)]], 'ok', allocated({ investTo: 1_256_000n }));
  sc.view('cumulative $2.08: cap 0.5024 -> passes', V, vaultAbi, 'check', [NVDAC, 500_000n], eq(OK));
  return run(sc, [V]);
}

// ------------------------------------------------------------------ main

await preflight();
await s1(); // exits 2 (STOP) if the real swap fails
const rest = [await s2(), await s3(), await s4(), await s5(), await s6()];
const harnessFail = results.some((r) => !r.pass && r.kind === 'HARNESS');
finish(harnessFail ? 2 : results.every((r) => r.pass) && rest.every(Boolean) ? 0 : 1, harnessFail ? 'harness failure (not a vault verdict)' : '');
