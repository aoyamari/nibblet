// P4: manual $0.50 USDC -> NVDAc swap on Aerodrome, BASE MAINNET (chainId 8453 asserted).
//
//   node p4.mjs wallet          create the dedicated P4 wallet once (key -> ../.env.p4, mode 600); prints the address only
//   node p4.mjs check           READ ONLY: market hours, feed age, policies, simulated approve+swap, deviation, funding needs
//   node p4.mjs exec            dry run of exec: same checks on real balances, no transaction
//   node p4.mjs exec --send     SENDS up to 2 mainnet transactions (exact approve if needed, then the swap)
//
// Guards: amount fixed at 0.50 USDC; only USDC -> NVDAc through Aerodrome pool 0x853F...7ab9 and its router;
// aborts if the US market is closed, the Chainlink feed is stale, any policy check fails, |deviation vs feed| > 2%,
// or estimated gas > MAX_GAS_ETH. amountOutMinimum keeps the fill within 2% of BOTH the quote and the feed.
// The private key is read inside this process and never printed.
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import {
  createPublicClient, createWalletClient, http, parseAbi, parseEventLogs, encodeAbiParameters, keccak256, toBytes, toHex,
  formatUnits, formatEther, getContractAddress, maxUint256,
} from 'viem';
import { base } from 'viem/chains';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';

const ROOT = '/root/stocksmaxxing';
const KEYFILE = `${ROOT}/.env.p4`;
const RPC = process.env.RPC ?? 'https://base-rpc.publicnode.com';
const CHAIN_ID = 8453;

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const NVDAC = '0xb20000000000000000000078ee7ce2fE4908108C';
const FEED = '0x04689a41629776563E6822F76f2e57D148d28513'; // Coinbase NVDA NAV feed (value per raw NVDAc token)
const POLICY_REGISTRY = '0x8453000000000000000000000000000000000002';
// Aerodrome, verified on chain: Voter 0x1661..80A5 (ve token = AERO) -> FactoryRegistry 0x5C3F..37C0 approves
// CL factory 0xf8f2..61Ef; the pool's gauge reports that Voter; the router's factory() is that factory.
const AERO = {
  voter: '0x16613524e02ad97eDfeF371bC883F2F5d6C480A5',
  factoryRegistry: '0x5C3F18F06CC09CA1910767A34a20F771039E37C0',
  factory: '0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef',
  pool: '0x853F5f1B92b16714Fe6CDA67CAad0856B83C7ab9',
  router: '0x698Cb2b6dd822994581fEa6eA4Fc755d1363A92F',
  tickSpacing: 10,
};
// Bigger NVDAc/USDC pool whose factory is NOT approved by Aerodrome's FactoryRegistry. Spot price shown for comparison only.
const OTHER_POOL = '0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC';

const AMOUNT_IN = 500_000n; // 0.50 USDC, fixed
const MAX_DEV_PCT = 2;
const SLIPPAGE_BPS = 200n; // 2%
const MAX_FEED_AGE_MIN = Number(process.env.MAX_FEED_AGE_MIN ?? 240);
const MAX_GAS_ETH = Number(process.env.MAX_GAS_ETH ?? 0.0003);
const USDC_BALANCE_SLOT = 9n; // FiatToken v2.2 balanceAndBlacklistStates; verified against balanceOf below

const erc20 = parseAbi([
  'function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)', 'event Transfer(address indexed from, address indexed to, uint256 value)',
]);
const b20 = parseAbi([
  'function decimals() view returns (uint8)', 'function uiMultiplier() view returns (uint256)', 'function newUIMultiplier() view returns (uint256)',
  'function effectiveAt() view returns (uint256)', 'function balanceOfUI(address) view returns (uint256)', 'function policyId(bytes32) view returns (uint64)',
]);
const feedAbi = parseAbi(['function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)', 'function decimals() view returns (uint8)', 'function description() view returns (string)']);
const registryAbi = parseAbi(['function policyExists(uint64) view returns (bool)', 'function isAuthorized(uint64,address) view returns (bool)']);
const aeroAbi = parseAbi([
  'function isPoolFactoryApproved(address) view returns (bool)', 'function factory() view returns (address)', 'function gauge() view returns (address)',
  'function voter() view returns (address)', 'function token0() view returns (address)', 'function token1() view returns (address)',
  'function tickSpacing() view returns (int24)', 'function slot0() view returns (uint160,int24,uint16,uint16,uint16,bool)',
]);
const routerAbi = parseAbi([
  'struct ExactInputSingleParams { address tokenIn; address tokenOut; int24 tickSpacing; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)',
]);
const oracleAbi = parseAbi(['function getL1FeeUpperBound(uint256) view returns (uint256)']);
const GAS_ORACLE = '0x420000000000000000000000000000000000000F';
const SCOPES = ['TRANSFER_SENDER_POLICY', 'TRANSFER_RECEIVER_POLICY', 'TRANSFER_EXECUTOR_POLICY', 'MINT_RECEIVER_POLICY'];
const POLICY_TYPES = ['BLOCKLIST', 'ALLOWLIST', 'UNION', 'INTERSECT'];

const pub = createPublicClient({ chain: base, transport: http(RPC) });
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const json = (o) => JSON.stringify(o, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 1);
const cmd = process.argv[2];
const SEND = process.argv.includes('--send');

if ((await pub.getChainId()) !== CHAIN_ID) throw new Error('RPC is not Base mainnet; refusing to continue');

if (cmd === 'wallet') {
  if (existsSync(KEYFILE)) {
    console.log('P4 wallet already exists:', privateKeyToAccount(readKey()).address);
  } else {
    const pk = generatePrivateKey();
    writeFileSync(KEYFILE, `P4_PRIVATE_KEY=${pk}\n`, { mode: 0o600, flag: 'wx' });
    console.log('P4 wallet created:', privateKeyToAccount(pk).address, `(key saved in ${KEYFILE}, mode 600, not printed)`);
  }
  process.exit(0);
}

function readKey() {
  const line = readFileSync(KEYFILE, 'utf8').split('\n').find((l) => l.startsWith('P4_PRIVATE_KEY='));
  if (!line) throw new Error(`P4_PRIVATE_KEY missing in ${KEYFILE}`);
  return line.slice('P4_PRIVATE_KEY='.length).trim();
}
if (!existsSync(KEYFILE)) { console.log('no P4 wallet yet: run `node p4.mjs wallet` first'); process.exit(2); }
const account = privateKeyToAccount(readKey());
const ME = account.address;

// US regular session, America/New_York, with the NYSE closures left in 2026.
function marketStatus(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(now).map((x) => [x.type, x.value]));
  const ymd = `${p.year}-${p.month}-${p.day}`;
  const min = Number(p.hour) * 60 + Number(p.minute);
  const holidays = new Set(['2026-11-26', '2026-12-25']);
  const earlyClose = new Set(['2026-11-27', '2026-12-24']);
  const close = earlyClose.has(ymd) ? 13 * 60 : 16 * 60;
  const open = !['Sat', 'Sun'].includes(p.weekday) && !holidays.has(ymd) && min >= 9 * 60 + 30 && min < close;
  return { open, newYork: `${ymd} ${p.weekday} ${p.hour}:${p.minute}`, session: `09:30-${close === 780 ? '13:00' : '16:00'} ET` };
}

async function policyReport(addrs) {
  const out = { scopes: {}, accounts: {} };
  const ids = {};
  for (const s of SCOPES) {
    const id = await read(NVDAC, b20, 'policyId', [keccak256(toBytes(s))]);
    const exists = await read(POLICY_REGISTRY, registryAbi, 'policyExists', [id]);
    const type = POLICY_TYPES[Number((id >> 56n) & 0x7fn)] ?? 'MALFORMED';
    ids[s] = { id, exists };
    out.scopes[s] = { policyId: id.toString(), policyExists: exists, type, inverted: Boolean(id >> 63n) };
  }
  for (const [label, a] of Object.entries(addrs)) {
    out.accounts[label] = { address: a };
    // isAuthorized never reverts and answers for unknown IDs too, so it only counts when policyExists is true.
    for (const s of SCOPES) out.accounts[label][s] = ids[s].exists ? await read(POLICY_REGISTRY, registryAbi, 'isAuthorized', [ids[s].id, a]) : 'POLICY_MISSING';
  }
  return out;
}

async function verifyAerodrome() {
  const [approved, rFactory, pFactory, gauge, t0, t1, ts] = await Promise.all([
    read(AERO.factoryRegistry, aeroAbi, 'isPoolFactoryApproved', [AERO.factory]), read(AERO.router, aeroAbi, 'factory'), read(AERO.pool, aeroAbi, 'factory'),
    read(AERO.pool, aeroAbi, 'gauge'), read(AERO.pool, aeroAbi, 'token0'), read(AERO.pool, aeroAbi, 'token1'), read(AERO.pool, aeroAbi, 'tickSpacing'),
  ]);
  const gaugeVoter = await read(gauge, aeroAbi, 'voter');
  const ok = approved && rFactory.toLowerCase() === AERO.factory.toLowerCase() && pFactory.toLowerCase() === AERO.factory.toLowerCase() &&
    gaugeVoter.toLowerCase() === AERO.voter.toLowerCase() && t0.toLowerCase() === USDC.toLowerCase() && t1.toLowerCase() === NVDAC.toLowerCase() && ts === AERO.tickSpacing;
  return { ok, factoryApprovedByAerodromeRegistry: approved, routerFactory: rFactory, poolFactory: pFactory, gauge, gaugeVoter, token0: t0, token1: t1, tickSpacing: ts };
}

// Spot price of a USDC(token0, 6 dec)/NVDAc(token1, 8 dec) CL pool, in USD per raw NVDAc token.
async function spotUsdPerToken(pool) {
  const [sqrtP] = await read(pool, aeroAbi, 'slot0');
  const p = (Number(sqrtP) / 2 ** 96) ** 2; // raw NVDAc units per raw USDC unit
  return 1 / (p * 1e6 / 1e8);
}

async function marketData() {
  const [round, fdec, desc, dec, uiMult, newMult, effAt, block] = await Promise.all([
    read(FEED, feedAbi, 'latestRoundData'), read(FEED, feedAbi, 'decimals'), read(FEED, feedAbi, 'description'),
    read(NVDAC, b20, 'decimals'), read(NVDAC, b20, 'uiMultiplier'), read(NVDAC, b20, 'newUIMultiplier'), read(NVDAC, b20, 'effectiveAt'), pub.getBlock(),
  ]);
  const feed = Number(formatUnits(round[1], fdec));
  const ageMin = (Number(block.timestamp) - Number(round[3])) / 60;
  return { block: block.number, blockTime: new Date(Number(block.timestamp) * 1000).toISOString(), feedDesc: desc, feed, feedRaw: round[1], feedDecimals: fdec, feedUpdatedAt: new Date(Number(round[3]) * 1000).toISOString(), feedAgeMin: Number(ageMin.toFixed(1)), tokenDecimals: dec, uiMultiplier: uiMult, newUIMultiplier: newMult, effectiveAt: effAt };
}

const swapParams = (minOut, deadline) => ({ tokenIn: USDC, tokenOut: NVDAC, tickSpacing: AERO.tickSpacing, recipient: ME, deadline, amountIn: AMOUNT_IN, amountOutMinimum: minOut, sqrtPriceLimitX96: 0n });

// eth_simulateV1: approve then swap, as ME. With fakeBalance, USDC balance is overridden so it works before funding.
async function simulate({ fakeBalance }) {
  const stateOverrides = [];
  if (fakeBalance) {
    const slotOf = (a) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, USDC_BALANCE_SLOT]));
    const probe = AERO.pool; // sanity: the slot must hold balanceOf for a known holder
    const [stored, bal] = await Promise.all([pub.getStorageAt({ address: USDC, slot: slotOf(probe) }), read(USDC, erc20, 'balanceOf', [probe])]);
    if (BigInt(stored) !== bal) throw new Error('USDC balance slot layout changed; cannot override');
    stateOverrides.push({ address: USDC, stateDiff: [{ slot: slotOf(ME), value: toHex(AMOUNT_IN, { size: 32 }) }] });
  }
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  const { results } = await pub.simulateCalls({
    account: ME,
    stateOverrides,
    calls: [
      { to: USDC, abi: erc20, functionName: 'approve', args: [AERO.router, AMOUNT_IN] },
      { to: AERO.router, abi: routerAbi, functionName: 'exactInputSingle', args: [swapParams(0n, deadline)] },
    ],
  });
  const [ap, sw] = results;
  if (ap.status !== 'success' || sw.status !== 'success') throw new Error(`simulation failed: approve=${ap.status} swap=${sw.status} ${sw.error?.shortMessage ?? ''}`);
  return { approveGas: ap.gasUsed, swapGas: sw.gasUsed, amountOut: sw.result };
}

function quoteMath(m, amountOut) {
  const raw = Number(amountOut) / 10 ** m.tokenDecimals; // raw tokens (not UI)
  const ui = raw * Number(m.uiMultiplier) / 1e18;
  const usd = Number(AMOUNT_IN) / 1e6;
  const pricePerRaw = usd / raw;
  const deviationPct = (pricePerRaw / m.feed - 1) * 100; // + = paying above the feed
  const feedOut = BigInt(Math.floor((usd / m.feed) * 10 ** m.tokenDecimals)); // fair raw amount at the feed price
  const ref = amountOut > feedOut ? amountOut : feedOut;
  const minOut = (ref * (10_000n - SLIPPAGE_BPS)) / 10_000n; // within 2% of both quote and feed
  return { amountOutRaw: amountOut, nvdacRaw: raw, nvdacUI: ui, pricePerRawToken: pricePerRaw, pricePerShare: pricePerRaw * 1e18 / Number(m.uiMultiplier), feedPerRawToken: m.feed, deviationPct: Number(deviationPct.toFixed(4)), feedOutRaw: feedOut, minOutRaw: minOut };
}

async function gasCost(gasUnits) {
  const fees = await pub.estimateFeesPerGas();
  const l1 = await read(GAS_ORACLE, oracleAbi, 'getL1FeeUpperBound', [400n]);
  const l2 = (gasUnits * 13n / 10n) * fees.maxFeePerGas;
  const total = l2 + 2n * l1;
  return { maxFeePerGasWei: fees.maxFeePerGas, l2CostWei: l2, l1UpperBoundPerTxWei: l1, totalWei: total, totalEth: Number(formatEther(total)) };
}

async function balances() {
  const [eth, usdc, nv, nvUI, allowance] = await Promise.all([
    pub.getBalance({ address: ME }), read(USDC, erc20, 'balanceOf', [ME]), read(NVDAC, erc20, 'balanceOf', [ME]), read(NVDAC, b20, 'balanceOfUI', [ME]), read(USDC, erc20, 'allowance', [ME, AERO.router]),
  ]);
  return { eth: formatEther(eth), ethWei: eth, usdc: formatUnits(usdc, 6), usdcRaw: usdc, nvdacRaw: nv, nvdac: formatUnits(nv, 8), nvdacUI: formatUnits(nvUI, 8), usdcAllowanceToRouter: allowance };
}

async function checks({ fakeBalance }) {
  const nonce = await pub.getTransactionCount({ address: ME });
  // Prediction only: the vault's CREATE address if it is deployed from this wallet right after approve + swap.
  const vaultPredicted = getContractAddress({ from: ME, nonce: BigInt(nonce + 2) });
  const [market, m, aero, pol, bal] = await Promise.all([
    Promise.resolve(marketStatus()), marketData(), verifyAerodrome(),
    policyReport({ p4Wallet: ME, vaultPredicted, aerodromePool: AERO.pool, aerodromeRouter: AERO.router }), balances(),
  ]);
  const sim = await simulate({ fakeBalance });
  const q = quoteMath(m, sim.amountOut);
  const gas = await gasCost(sim.approveGas + sim.swapGas);
  const otherSpot = await spotUsdPerToken(OTHER_POOL);
  const aeroSpot = await spotUsdPerToken(AERO.pool);
  const blockers = [];
  if (!market.open) blockers.push(`MARKET_CLOSED (${market.newYork} New York, session ${market.session})`);
  if (m.feedAgeMin > MAX_FEED_AGE_MIN) blockers.push(`FEED_STALE (${m.feedAgeMin} min > ${MAX_FEED_AGE_MIN})`);
  if (m.newUIMultiplier !== m.uiMultiplier || m.effectiveAt > BigInt(Math.floor(Date.now() / 1000))) blockers.push('MULTIPLIER_SCHEDULED');
  if (!aero.ok) blockers.push('NOT_AERODROME (pool/router/factory/voter check failed)');
  for (const s of Object.values(pol.scopes)) if (!s.policyExists) blockers.push(`POLICY_MISSING ${s.policyId}`);
  if (pol.accounts.p4Wallet.TRANSFER_RECEIVER_POLICY !== true) blockers.push('POLICY wallet not authorized to receive NVDAc');
  if (pol.accounts.aerodromePool.TRANSFER_SENDER_POLICY !== true || pol.accounts.aerodromePool.TRANSFER_EXECUTOR_POLICY !== true) blockers.push('POLICY pool not authorized to send NVDAc');
  if (Math.abs(q.deviationPct) > MAX_DEV_PCT) blockers.push(`DEVIATION ${q.deviationPct}% (max ${MAX_DEV_PCT}%)`);
  if (gas.totalEth > MAX_GAS_ETH) blockers.push(`GAS ${gas.totalEth} ETH > ${MAX_GAS_ETH}`);
  return { market, m, aero, pol, bal, sim, q, gas, nonce, vaultPredicted, spot: { aerodromePool: aeroSpot, nonAerodromePool0xF668: otherSpot }, blockers };
}

function printSummary(r, mode) {
  console.log(`== P4 ${mode} @ block ${r.m.block} (${r.m.blockTime})`);
  console.log('wallet', ME, 'nonce', r.nonce, '| ETH', r.bal.eth, '| USDC', r.bal.usdc, '| NVDAc raw', r.bal.nvdac, 'UI', r.bal.nvdacUI);
  console.log('market', r.market.open ? 'OPEN' : 'CLOSED', `(New York ${r.market.newYork}, ${r.market.session})`);
  console.log('feed', r.m.feedDesc, r.m.feed, 'per raw token, updated', r.m.feedUpdatedAt, `(${r.m.feedAgeMin} min ago, max ${MAX_FEED_AGE_MIN})`, '| uiMultiplier', formatUnits(r.m.uiMultiplier, 18));
  console.log('aerodrome', r.aero.ok ? 'VERIFIED' : 'NOT VERIFIED', '| pool', AERO.pool, '| router', AERO.router);
  console.log('quote 0.50 USDC ->', r.q.nvdacRaw.toFixed(8), 'NVDAc raw =', r.q.nvdacUI.toFixed(8), 'UI | paid', r.q.pricePerRawToken.toFixed(4), 'per raw token vs feed', r.q.feedPerRawToken, `| deviation ${r.q.deviationPct >= 0 ? '+' : ''}${r.q.deviationPct}%`);
  console.log('minOut raw units', r.q.minOutRaw.toString(), '(2% under max(quote, feed))');
  console.log('spot per raw token: aerodrome pool', r.spot.aerodromePool.toFixed(4), '| non-aerodrome 0xF668 pool', r.spot.nonAerodromePool0xF668.toFixed(4));
  console.log('gas: approve', r.sim.approveGas.toString(), '+ swap', r.sim.swapGas.toString(), 'units | est. cost', r.gas.totalEth.toFixed(9), 'ETH (L2 x1.3 + 2x L1 upper bound)');
  console.log('policies:', Object.entries(r.pol.scopes).map(([k, v]) => `${k}=id ${v.policyId} ${v.type} exists=${v.policyExists}`).join(' | '));
  for (const [k, v] of Object.entries(r.pol.accounts)) console.log(`  ${k} ${v.address}: sender=${v.TRANSFER_SENDER_POLICY} receiver=${v.TRANSFER_RECEIVER_POLICY} executor=${v.TRANSFER_EXECUTOR_POLICY} mintReceiver=${v.MINT_RECEIVER_POLICY}`);
  console.log(r.blockers.length ? `VERDICT NO_GO: ${r.blockers.join('; ')}` : 'VERDICT GO');
}

if (cmd === 'check') {
  const r = await checks({ fakeBalance: true });
  printSummary(r, 'check (simulated with overridden USDC balance)');
  const ethNeeded = r.gas.totalWei;
  console.log(`FUNDING for ${ME} on Base mainnet: USDC ${formatUnits(AMOUNT_IN, 6)} (have ${r.bal.usdc}); ETH estimated ${formatEther(ethNeeded)} (have ${r.bal.eth})`);
  writeFileSync(`${ROOT}/evidence/p4_preflight.json`, json({ ...r, wallet: ME, amountInUsdc: formatUnits(AMOUNT_IN, 6), simulatedWithFakeUsdcBalance: true, label: 'TEST preflight for own-wallet swap, not traction' }));
} else if (cmd === 'exec') {
  const attempt = { at: new Date().toISOString(), send: SEND };
  const pre = await balances();
  if (pre.usdcRaw < AMOUNT_IN || pre.ethWei === 0n) {
    const why = `wallet not funded: USDC ${pre.usdc} (need 0.5), ETH ${pre.eth}`;
    console.log('ABORT, nothing sent:', why);
    appendFileSync(`${ROOT}/evidence/p4_attempts.jsonl`, JSON.stringify({ ...attempt, aborted: why }) + '\n');
    process.exit(1);
  }
  const r = await checks({ fakeBalance: false }).catch((e) => ({ error: e.shortMessage ?? e.message }));
  if (r.error) { console.log('ABORT: checks failed:', r.error); appendFileSync(`${ROOT}/evidence/p4_attempts.jsonl`, JSON.stringify({ ...attempt, aborted: r.error }) + '\n'); process.exit(1); }
  printSummary(r, SEND ? 'exec --send' : 'exec (dry run, nothing sent)');
  if (r.bal.usdcRaw < AMOUNT_IN) r.blockers.push(`USDC balance ${r.bal.usdc} < 0.50`);
  if (r.bal.ethWei < r.gas.totalWei) r.blockers.push(`ETH balance ${r.bal.eth} < estimated ${r.gas.totalEth}`);
  appendFileSync(`${ROOT}/evidence/p4_attempts.jsonl`, JSON.stringify({ ...attempt, block: r.m.block.toString(), deviationPct: r.q.deviationPct, feedAgeMin: r.m.feedAgeMin, blockers: r.blockers }) + '\n');
  if (r.blockers.length) { console.log('ABORT, nothing sent:', r.blockers.join('; ')); process.exit(1); }
  if (!SEND) { console.log('dry run OK. Add --send to broadcast.'); process.exit(0); }

  const wallet = createWalletClient({ account, chain: base, transport: http(RPC) });
  const before = r.bal;
  let approveTx = null;
  if (before.usdcAllowanceToRouter < AMOUNT_IN) {
    approveTx = await wallet.writeContract({ address: USDC, abi: erc20, functionName: 'approve', args: [AERO.router, AMOUNT_IN] });
    const arc = await pub.waitForTransactionReceipt({ hash: approveTx });
    console.log('approve', arc.status, approveTx);
    if (arc.status !== 'success') { writeFileSync(`${ROOT}/evidence/p4_result.json`, json({ status: 'APPROVE_FAILED', approveTx, before })); process.exit(1); }
  }
  // Fresh quote on real state right before the swap; re-apply the 2% rule.
  const m2 = await marketData();
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 120);
  const { result: fresh } = await pub.simulateContract({ account, address: AERO.router, abi: routerAbi, functionName: 'exactInputSingle', args: [swapParams(0n, deadline)] });
  const q2 = quoteMath(m2, fresh);
  if (Math.abs(q2.deviationPct) > MAX_DEV_PCT || m2.feedAgeMin > MAX_FEED_AGE_MIN || !marketStatus().open) {
    console.log('ABORT before swap (approve may already be done):', q2.deviationPct, '% deviation,', m2.feedAgeMin, 'min feed age');
    writeFileSync(`${ROOT}/evidence/p4_result.json`, json({ status: 'ABORTED_BEFORE_SWAP', approveTx, quote: q2, feedAgeMin: m2.feedAgeMin, before })); process.exit(1);
  }
  const swapTx = await wallet.writeContract({ address: AERO.router, abi: routerAbi, functionName: 'exactInputSingle', args: [swapParams(q2.minOutRaw, deadline)] });
  const rc = await pub.waitForTransactionReceipt({ hash: swapTx });
  const after = await balances();
  const got = parseEventLogs({ abi: erc20, logs: rc.logs.filter((l) => l.address.toLowerCase() === NVDAC.toLowerCase()) }).filter((x) => x.args.to.toLowerCase() === ME.toLowerCase()).reduce((s, x) => s + x.args.value, 0n);
  const mAt = await marketData();
  const filled = got > 0n ? quoteMath(mAt, got) : null;
  const result = {
    status: rc.status === 'success' ? 'SWAPPED' : 'SWAP_REVERTED', label: 'TEST swap from own wallet, not traction', network: 'eip155:8453',
    wallet: ME, approveTx, swapTx, block: rc.blockNumber, gasUsed: rc.gasUsed, effectiveGasPrice: rc.effectiveGasPrice,
    aerodrome: { pool: AERO.pool, router: AERO.router, factory: AERO.factory },
    amountInUsdc: formatUnits(AMOUNT_IN, 6), minOutRaw: q2.minOutRaw, quotedOutRaw: q2.amountOutRaw,
    received: filled && { nvdacRaw: filled.nvdacRaw, nvdacUI: filled.nvdacUI, pricePerRawToken: filled.pricePerRawToken },
    feedAtExecution: { answerPerRawToken: mAt.feed, updatedAt: mAt.feedUpdatedAt, ageMin: mAt.feedAgeMin, uiMultiplier: formatUnits(mAt.uiMultiplier, 18) },
    deviationPct: filled?.deviationPct ?? null, quoteDeviationPct: q2.deviationPct,
    balancesBefore: before, balancesAfter: after,
    explorer: `https://basescan.org/tx/${swapTx}`,
  };
  writeFileSync(`${ROOT}/evidence/p4_result.json`, json(result));
  console.log(json(result));
} else {
  console.log('usage: node p4.mjs wallet | check | exec [--send]');
}
