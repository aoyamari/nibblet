// agent.mjs against Base mainnet state through eth_simulateV1, plus read-only runs on live Base Sepolia. NOTHING IS
// BROADCAST: the test chain below lives inside eth_simulateV1 calls on the pinned fixture block; agent send mode signs
// with a throwaway key generated here and the signed transaction is landed inside that simulation. No key of this
// project signs anything; the real keys are read only to check that no output contains them.
//
//   node test/agent.sim.mjs            (RPC=<url> to change the Base endpoint)
//
// Groups: A pure rules | B one vault through dry-run and send cycles (allocate, buys, budget, cap) | C market closed
// and closing | D preflight NO_GO per token | E allocate, key and journal fail-closed | F send faults (nonce gap, gas
// cap, ETH, rejected, pending, lost answer, revert, foreign nonce, foreign journal, fee and nonce change before
// signing, another hash, a landed event with other refs) | G RPC failures | I lock (in process, and two agent
// processes on one lock) | J second RPC disagrees | K guards of the autonomous runs (T11 timer: gate, kill switch,
// daily cap, ETH floor, nothing to do, run log, unit files) | H CLI and live Sepolia (read only) | L leaks over
// everything printed and written.
//   node test/agent.sim.mjs --lock-child <json>   one agent process for group I (started by this suite)
//
// Exit codes: 0 all pass | 1 an agent.mjs assertion failed | 2 harness failure (RPC, a prelude that did not run).
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  decodeEventLog, encodeAbiParameters, encodeDeployData, encodeFunctionData, getAbiItem, getContractAddress, getAddress, keccak256, parseAbi,
  parseEther, parseEventLogs, parseGwei, parseSignature, parseTransaction, recoverTransactionAddress, toEventSelector, toHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { compileWithMocks } from '../lib/build.mjs';
import * as chain from '../lib/chain.mjs';
import * as S from './sim-vault.mjs';
import {
  runCycle, runAgent, acquireLock, modeFrom, loadAgentConfig, errorName, liveIo, vaultAgentAbi, MAINNET, CLOSE_MARGIN_DEFAULT, DRY_RUN_LABEL,
  gate, killSwitchOn, txsToday, allocatesToday, revertedToday, summaryOf, pickRefs, KILL_SWITCH, MAX_REFS, ALLOCATE_GAS_CAP, REF_FLOOR,
  buyVerdict,
} from '../agent.mjs';
import { vaultFromDeployment } from '../server.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const RPC = process.env.RPC ?? 'https://base-rpc.publicnode.com';
const RPC_HOST = new URL(RPC).host;
const SEPOLIA_HOST = new URL(JSON.parse(readFileSync(new URL('../config/server.base-sepolia.json', import.meta.url), 'utf8')).rpc).host;
const FAKE_RPC = 'http://127.0.0.1:9/v2/FAKEKEY'; // must never reach an output
const { USDC, FACTORY, FIXTURE_BLOCK: FIX } = S;
const USD = 500_000n; // $0.50 = the vault minimum = maxBuy here
const DAY = 86_400n;
const SEPOLIA_CFG = 'config/agent.base-sepolia.json';
const MAINNET_CFG = 'config/agent.base.json';
const SEPOLIA_PAID_TX = '0x083bf9e20ca8b4e776e0d35b25ae311688587b1de312a3d7910aff0cb4b4ea03'; // T10 test payment
// deployments/base-sepolia.json, pinned: the mutation runner's copy has no deployments/ (checked against it when present).
const SEPOLIA_VAULT = '0xb9aB01bAcEd42E7f03233cCf2279Bff8b6350d52';
const USDC_PAUSE_SLOT = '0x0000000000000000000000000000000000000000000000000000000000000001';
const configOf = (f) => JSON.parse(readFileSync(`${ROOT}${f}`, 'utf8'));
// Second RPCs come from the configs (no RPC host is written in this file); they must never reach an output either.
const CROSS_HOSTS = [MAINNET_CFG, SEPOLIA_CFG].map((f) => new URL(configOf(f).crossRpc).host);
const providerOf = (url) => new URL(url).hostname.toLowerCase().split('.').slice(-2).join('.');
const ALLOCATED = getAbiItem({ abi: vaultAgentAbi, name: 'Allocated' });
const ALLOCATED_TOPIC = toEventSelector(ALLOCATED);

const usdcAbi = parseAbi([
  'function name() view returns (string)', 'function version() view returns (string)',
  'function transfer(address to, uint256 value) returns (bool)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
]);
const TWA = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
  ],
};
const show = (v) => chain.toJson(v);
const same = (a, b) => getAddress(a) === getAddress(b);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms, what) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}
const modeOf = (file) => (existsSync(file) ? statSync(file).mode & 0o777 : null);
const readOr = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null);

// ------------------------------------------------------------------ results

const printed = [];
const say = (line) => { printed.push(line); console.log(line); };
const results = [];
const info = {};
const record = (group, name, pass, detail = '') => {
  results.push({ group, case: name, pass, detail });
  say(`${pass ? 'PASS' : 'FAIL [AGENT]'} ${group} | ${name}${detail ? ` | ${detail}` : ''}`);
};
const eq = (group, name, got, want) => record(group, name, show(got) === show(want), `got ${show(got)}${show(got) === show(want) ? '' : `, want ${show(want)}`}`);
const TMP = mkdtempSync(join(tmpdir(), 'agent-sim-'));
const CFG_DIR = mkdtempSync(join(tmpdir(), 'agent-cfg-')); // configs name RPC URLs: kept apart from the leak scan of TMP
const EV_DIR = join(TMP, 'evidence');
const secrets = []; // [label, hex body] of every key that must never be written
const throwaway = (label) => { const k = generatePrivateKey(); secrets.push([label, k.slice(2).toLowerCase()]); return k; };
function finish(code, note) {
  const evidence = () => chain.toJson({ at: new Date().toISOString(), passed: results.filter((r) => r.pass).length, failed: results.filter((r) => !r.pass).length, note, info, results }, 1);
  writeFileSync(`${ROOT}evidence/t10_agent_result.json`, evidence());
  const failed = results.filter((r) => !r.pass).length;
  say(`\n${results.length - failed}/${results.length} pass${note ? ` | ${note}` : ''} | written to evidence/t10_agent_result.json`);
  rmSync(TMP, { recursive: true, force: true });
  rmSync(CFG_DIR, { recursive: true, force: true });
  process.exit(code);
}
const harness = (msg) => {
  say(`FAIL [HARNESS] ${chain.redact(String(msg))}`);
  finish(2, `harness: ${chain.redact(String(msg)).slice(0, 300)}`);
};

// ------------------------------------------------------------------ the vault inside a simulation

let C; let pub; let T; let TOKENS; let CAL; let usdcDomain; let FIX_HASH;
const RELAYER = S.fresh();

/** Prelude at `time`: one MockFeed per token (8 decimals) and a vault on the real routes of the first three tokens. */
function prelude({ owner, agent, opex, time, answers = CAL, updatedAts = [] }) {
  let nonce = 0n;
  const calls = [];
  const deploy = (art, args) => {
    const address = getContractAddress({ from: owner, nonce });
    nonce += 1n;
    calls.push({ from: owner, data: encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args }) });
    return address;
  };
  const feeds = TOKENS.map((t, i) => deploy(C.MockFeed, [8, answers[i], updatedAts[i] ?? time]));
  const vault = deploy(C.Vault, [USDC, FACTORY, agent, opex, TOKENS.map((t) => t.token), feeds, TOKENS.map((t) => t.router), TOKENS.map((t) => t.pool), TOKENS.map((t) => t.tickSpacing)]);
  return { blocks: [{ blockOverrides: { time: toHex(time) }, calls }], vault, feeds };
}

/** One block of payments to `to`: { acct, value } via transferWithAuthorization (x402), { acct, value, direct } via transfer. */
async function payBlock(to, pays) {
  const calls = [];
  const diff = {};
  for (const p of pays) {
    diff[S.slotOf(p.acct.address)] = toHex(10n ** 9n, { size: 32 });
    if (p.direct) {
      calls.push({ from: p.acct.address, to: USDC, data: encodeFunctionData({ abi: usdcAbi, functionName: 'transfer', args: [to, p.value] }) });
      continue;
    }
    const msg = { from: p.acct.address, to, value: p.value, validAfter: 0n, validBefore: 2n ** 40n, nonce: keccak256(toHex(`${p.acct.address} ${p.value} ${Math.random()}`)) };
    const sig = await p.acct.signTypedData({ domain: usdcDomain, types: TWA, primaryType: 'TransferWithAuthorization', message: msg });
    const { r, s, v, yParity } = parseSignature(sig);
    calls.push({
      from: RELAYER, to: USDC,
      data: encodeFunctionData({ abi: usdcAbi, functionName: 'transferWithAuthorization', args: [msg.from, to, msg.value, 0n, msg.validBefore, msg.nonce, Number(v ?? BigInt(yParity + 27)), r, s] }),
    });
  }
  return { stateOverrides: { [USDC]: { stateDiff: diff } }, calls };
}

const fail = (b) => b.calls.findIndex((c) => c.status !== '0x1');
async function runBlocks(blocks) {
  return pub.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: blocks, validation: false }, toHex(FIX)] });
}

/** An Allocated log with the nonce of its first ref changed (a vault, or an RPC, that reports other refs). */
function tamperAllocated(l) {
  const { args } = decodeEventLog({ abi: vaultAgentAbi, data: l.data, topics: l.topics });
  const refs = args.refs.map((r, i) => (i === 0 ? { ...r, nonce: keccak256(r.nonce) } : r));
  return { ...l, data: encodeAbiParameters(ALLOCATED.inputs.filter((x) => !x.indexed), [refs, args.inflow, args.opex, args.reserve, args.investFrom, args.investTo]) };
}
const isAllocated = (l, vault) => same(l.address, vault) && l.topics?.[0] === ALLOCATED_TOPIC;

/**
 * The test chain: base blocks (prelude, payments) plus a history of landed blocks, all re-run inside eth_simulateV1
 * on every read. Implements agent.mjs's io. f = faults: queue of broadcast modes ('ok' | 'reject' = the node refuses,
 * nothing lands | 'pending' = in the mempool, not mined | 'lost' = lands, the answer is lost | 'blackout' = the owner
 * blacks the token out first, then it lands | 'otherhash' = lands, but the node answers another hash and knows the tx
 * only by that one | 'tamper' = lands, its receipt's Allocated names other refs), pendingExtra (a foreign pending tx),
 * fees, balance, l1, ctxThrows, ctxDownFrom (the n-th ctx and later read through a dead RPC), onBroadcast (called with
 * the hash before landing), feeSpikeAt / spike (the n-th fees() answers spike), foreignAt (from the n-th nonce read on,
 * a foreign tx is pending), tamperAllocated (every simulation reports other refs in Allocated), and for the second
 * RPC: crossExtra (blocks only it has), crossHash (the hash it reports for the pinned block).
 */
function simChain({ base, agent, owner, vault }) {
  const history = [];
  const receipts = new Map();
  const mempool = new Map();
  const f = {
    queue: [], pendingExtra: 0, balance: 10n ** 16n, l1: 30_000_000_000n, ctxThrows: false, ctxDownFrom: 0, onBroadcast: null,
    fees: { baseFeePerGas: 5_000_000n, maxFeePerGas: 11_000_000n, maxPriorityFeePerGas: 1_000_000n },
    feeSpikeAt: 0, spike: 0n, foreignAt: 0, tamperAllocated: false, allocateGasTimes: 1n, crossExtra: [], crossHash: null,
  };
  const stats = { minBlocks: [], sendRaw: 0, landed: 0, ctx: 0, crossCtx: 0, nonces: [], nonceCalls: 0, feesCalls: 0, lookups: 0, signed: 0 };
  let mined = 0;
  const all = () => [...base, ...history];
  const downPub = {
    chain: pub.chain, getChainId: () => pub.getChainId(), getBlockNumber: () => pub.getBlockNumber(),
    request: async () => { throw new Error(`HTTP request failed.\n\nURL: ${FAKE_RPC}\nRequest body: {"method":"eth_simulateV1"}\nDetails: down`); },
  };
  const simPub = {
    chain: pub.chain, getChainId: () => pub.getChainId(), getBlockNumber: () => pub.getBlockNumber(),
    async request(args) {
      const out = await pub.request(args);
      if (f.tamperAllocated && args.method === 'eth_simulateV1') {
        for (const b of out) for (const c of b.calls) c.logs = (c.logs ?? []).map((l) => (isAllocated(l, vault) ? tamperAllocated(l) : l));
      }
      if (f.allocateGasTimes !== 1n && args.method === 'eth_simulateV1') {
        for (const b of out) for (const c of b.calls) if ((c.logs ?? []).some((l) => isAllocated(l, vault))) c.gasUsed = toHex(BigInt(c.gasUsed) * f.allocateGasTimes);
      }
      return out;
    },
  };
  async function landCalls(calls) {
    history.push({ calls });
    const out = await runBlocks(all());
    return out.at(-1);
  }
  async function landTx(hash, from, tx) {
    const blk = await landCalls([{ from, to: tx.to, data: tx.data, gas: toHex(tx.gas) }]);
    const c = blk.calls[0];
    mined += 1;
    stats.landed += 1;
    receipts.set(hash, {
      status: c.status === '0x1' ? 'success' : 'reverted', blockNumber: BigInt(blk.number), gasUsed: BigInt(c.gasUsed),
      logs: c.logs ?? [], revert: c.status === '0x1' ? null : (c.returnData && c.returnData !== '0x' ? c.returnData : c.error?.data ?? null),
    });
  }
  const io = {
    chainId: MAINNET, pollMs: 20,
    async ctx({ prelude: extra, minBlock = 0n } = {}) {
      stats.ctx += 1;
      stats.minBlocks.push(minBlock);
      if (f.ctxThrows) throw new Error(`HTTP request failed.\n\nURL: ${FAKE_RPC}\nDetails: fetch failed`);
      const p = f.ctxDownFrom && stats.ctx >= f.ctxDownFrom ? downPub : simPub;
      return chain.context(p, { block: FIX, prelude: [...all(), ...(extra ?? [])], tip: FIX + BigInt(all().length) });
    },
    blockHash: async () => FIX_HASH,
    cross: {
      async ctx({ prelude: extra } = {}) {
        stats.crossCtx += 1;
        return chain.context(simPub, { block: FIX, prelude: [...all(), ...f.crossExtra, ...(extra ?? [])], tip: FIX + BigInt(all().length) });
      },
      blockHash: async () => f.crossHash ?? FIX_HASH,
    },
    async logs({ address, abi, eventName, args = {}, fromBlock, toBlock }) {
      const out = await runBlocks(all());
      const raw = out.flatMap((b) => b.calls.flatMap((c) => c.logs ?? [])).map((l) => ({ ...l, blockNumber: BigInt(l.blockNumber), logIndex: Number(l.logIndex) }));
      return parseEventLogs({ abi, logs: raw, eventName, strict: true }).filter((l) => same(l.address, address) && l.blockNumber >= fromBlock && l.blockNumber <= toBlock
        && Object.entries(args).every(([k, v]) => [v].flat().some((x) => same(x, l.args[k]))));
    },
    receipt: async (hash) => { stats.lookups += 1; return receipts.get(hash) ?? null; },
    tx: async (hash) => { stats.lookups += 1; return mempool.has(hash) ? { hash } : null; },
    async nonce(address, tag) {
      stats.nonceCalls += 1;
      if (f.foreignAt && stats.nonceCalls >= f.foreignAt) {
        f.foreignAt = 0;
        f.pendingExtra = 1;
      }
      if (!same(address, agent)) return 0;
      return tag === 'pending' ? mined + mempool.size + f.pendingExtra : mined;
    },
    balance: async () => f.balance,
    async fees() {
      stats.feesCalls += 1;
      if (f.feeSpikeAt && stats.feesCalls === f.feeSpikeAt) return { ...f.fees, maxFeePerGas: f.spike };
      return { ...f.fees };
    },
    l1Fee: async () => f.l1,
    async sendRaw(signed) {
      stats.sendRaw += 1;
      const hash = keccak256(signed);
      const tx = parseTransaction(signed);
      const from = await recoverTransactionAddress({ serializedTransaction: signed });
      if (!same(from, agent)) throw new Error('signed by someone else');
      if (tx.chainId !== MAINNET) throw new Error('wrong chainId');
      if (tx.nonce !== mined) throw new Error(`nonce too ${tx.nonce < mined ? 'low' : 'high'}`);
      stats.nonces.push(tx.nonce);
      f.onBroadcast?.(hash);
      const mode = f.queue.shift() ?? 'ok';
      if (mode === 'reject') throw new Error('replacement transaction underpriced (test)');
      if (mode === 'pending') { mempool.set(hash, { from, tx }); return hash; }
      if (mode === 'blackout') {
        const [token] = tx.data ? [`0x${tx.data.slice(34, 74)}`] : [];
        await landCalls([{ from: owner, to: vault, data: encodeFunctionData({ abi: C.Vault.abi, functionName: 'setBlackout', args: [getAddress(token), T.open + DAY] }) }]);
      }
      if (mode === 'ownerfirst') await landCalls([{ from: owner, to: vault, data: tx.data }]); // the owner's same allocate lands first
      if (mode === 'otherhash') {
        const other = keccak256(toHex(`another hash for ${hash}`));
        await landTx(other, from, tx);
        return other;
      }
      await landTx(hash, from, tx);
      if (mode === 'tamper') {
        const r = receipts.get(hash);
        r.logs = r.logs.map((l) => (isAllocated(l, vault) ? tamperAllocated(l) : l));
      }
      if (mode === 'lost') throw new Error(`HTTP request failed.\n\nURL: ${FAKE_RPC}\nDetails: socket hang up`);
      return hash;
    },
    async revertData(call, receipt) { return receipt.revert ?? null; },
  };
  return {
    io, f, stats, history, receipts,
    async mine() { for (const [hash, { from, tx }] of [...mempool]) { mempool.delete(hash); await landTx(hash, from, tx); } },
    async pay(pays) { history.push(await payBlock(vault, pays)); },
    async events(eventName) {
      const out = await runBlocks(all());
      const raw = out.flatMap((b) => b.calls.flatMap((c) => c.logs ?? [])).filter((l) => same(l.address, vault));
      return parseEventLogs({ abi: vaultAgentAbi, logs: raw, eventName, strict: true });
    },
    async read(functionName, args = []) {
      const ctx = chain.context(pub, { block: FIX, prelude: all() });
      const { values } = await chain.readMany(ctx, [{ address: vault, abi: vaultAgentAbi, functionName, args, type: 'uint' }]);
      return values[0];
    },
  };
}

/** A fresh vault (fresh roles, fresh agent key) with base = prelude + one payment block. sim.stats.signed counts signatures. */
async function scenario({ time = T.open, answers, updatedAts, pays, extraBase = () => [] }) {
  const signer = privateKeyToAccount(throwaway('a throwaway agent key of this run'));
  const roles = { owner: S.fresh(), agent: signer.address, opex: S.fresh() };
  const p = prelude({ ...roles, time, answers, updatedAts });
  const base = [...p.blocks];
  if (pays) base.push(await payBlock(p.vault, pays));
  base.push(...extraBase(p));
  const out = await runBlocks(base);
  out.forEach((b, i) => { if (fail(b) >= 0) harness(`scenario prelude block ${i} call ${fail(b)} failed`); });
  const sim = simChain({ base, agent: signer.address, owner: roles.owner, vault: p.vault });
  const agentAcct = { address: signer.address, async signTransaction(tx) { sim.stats.signed += 1; return signer.signTransaction(tx); } };
  return { ...p, ...roles, agentAcct, sim };
}

let cfgSeq = 0;
function simCfg(over = {}) {
  cfgSeq += 1;
  return {
    path: '(test)', server: { network: 'base', chainId: MAINNET }, agent: null, maxBuy: USD, maxFeeWei: parseGwei('0.05'),
    crossRpc: '(test: the simulated second RPC)', closeMargin: BigInt(CLOSE_MARGIN_DEFAULT), receiptTimeoutSec: 1, dropAfterSec: 600, logChunk: 10_000n, evidenceDir: EV_DIR, journal: join(TMP, `journal-${cfgSeq}.json`),
    maxTxPerDay: 6, minAgentEthWei: parseEther('0.0002'), minAllocate: 100_000n, maxAllocatePerDay: 2, killSwitch: join(TMP, `agent.disabled-${cfgSeq}`), runLog: join(TMP, `runs-${cfgSeq}.jsonl`), ...over,
  };
}
const SEND = { send: true, every: 0 };
const DRY = { send: false, every: 0 };
const cycle = (sc, cfg, mode, extra = {}) => runCycle({ cfg, mode, io: sc.sim.io, account: sc.agentAcct, vault: sc.vault, ...extra });
const decisions = (ev) => ev.buys.map((b) => [b.token, b.usdIn, b.decision, b.why ?? null]);
const reasonsOf = (b) => b?.verdict?.reasons ?? [];
const journalOf = (cfg) => (existsSync(cfg.journal) ? JSON.parse(readFileSync(cfg.journal, 'utf8')) : { pending: [], done: [], missing: true });

// ------------------------------------------------------------------ A pure

function pure() {
  const g = 'A pure';
  const throws = (fn, re) => { try { fn(); return 'no throw'; } catch (e) { return re.test(e.message) ? true : e.message; } };
  // Paket 3: the preflight's `verdict` is the market's only; a buy needs the vault's agentVerdict GO as well.
  const pv = (market, agent) => buyVerdict({ verdict: market, ...(agent === undefined ? {} : { agentVerdict: { verdict: agent, reasons: [], needsInflow: false } }) });
  eq(g, 'buyVerdict: GO only when the market AND the vault (agentVerdict) say GO; market GO + vault NO_GO, the reverse, or no agentVerdict -> NO_GO',
    [pv('GO', 'GO'), pv('GO', 'NO_GO'), pv('NO_GO', 'GO'), pv('NO_GO', 'NO_GO'), pv('GO', undefined)], ['GO', 'NO_GO', 'NO_GO', 'NO_GO', 'NO_GO']);
  eq(g, 'no flag -> dry-run on mainnet and on Sepolia', [modeFrom([], 8453).send, modeFrom(['--dry-run'], 84532).send], [false, false]);
  eq(g, '--send without --mainnet is refused on a mainnet config', throws(() => modeFrom(['--send'], 8453), /--send needs --mainnet/), true);
  eq(g, '--send --mainnet is refused on a Sepolia config (no testnet send path)', throws(() => modeFrom(['--send', '--mainnet'], 84532), /--mainnet with a chain 84532/), true);
  eq(g, '--send alone is refused on a Sepolia config', throws(() => modeFrom(['--send'], 84532), /--send needs --mainnet/), true);
  eq(g, '--mainnet with a Sepolia config is refused even in dry-run', throws(() => modeFrom(['--mainnet'], 84532), /--mainnet with a chain 84532/), true);
  eq(g, '--send --dry-run together is refused', throws(() => modeFrom(['--send', '--dry-run', '--mainnet'], 8453), /together/), true);
  eq(g, 'only --send --mainnet on chain 8453 gives send mode (pure check, nothing run)', modeFrom(['--send', '--mainnet'], 8453).send, true);
  eq(g, 'unknown flag and --every under 60 s are refused; --every 120 parses', [throws(() => modeFrom(['--yolo'], 8453), /unknown flag/), throws(() => modeFrom(['--every', '30'], 8453), /at least 60/), modeFrom(['--every', '120'], 8453).every], [true, true, 120]);
  const sel = (n) => keccak256(toHex(`${n}()`)).slice(0, 10);
  eq(g, 'errorName decodes every vault error, Error(string), Panic and empty data', [...chain.VAULT_ERRORS.map((n) => errorName(`${sel(n)}`)), errorName('0x08c379a0aa'), errorName('0x4e487b71aa'), errorName('0x'), errorName(null)],
    [...chain.VAULT_ERRORS, 'EXTERNAL_REVERT', 'PANIC', 'REVERT_NO_DATA', 'REVERT_NO_DATA']);
  const cross = configOf(SEPOLIA_CFG).crossRpc;
  const cfgFile = (o) => { const p = join(CFG_DIR, `cfg-${Math.random()}.json`); writeFileSync(p, JSON.stringify({ server: 'config/server.base-sepolia.json', crossRpc: cross, ...o })); return p; };
  const K = { keyVar: 'K', address: '0xfb2594F5B5514b862aBCE8E5FbCdC3774150584b' };
  eq(g, 'config: maxBuyUsd must be whole cents, agent address EIP-55, server path present', [
    throws(() => loadAgentConfig(cfgFile({ maxBuyUsd: '0.505', agent: K })), /whole cents/),
    throws(() => loadAgentConfig(cfgFile({ agent: { keyVar: 'K', address: '0xfb2594f5b5514b862abce8e5fbcdc3774150584b' } })), /EIP-55/),
    throws(() => loadAgentConfig(cfgFile({ server: undefined })), /server/),
    throws(() => loadAgentConfig(cfgFile({ maxFeeGwei: '0', agent: K })), /above 0/),
  ], [true, true, true, true]);
  // Another endpoint of the server RPC's own provider (built at run time: no RPC host is written in this file).
  const sameProvider = `https://another-endpoint.${providerOf(configOf('config/server.base-sepolia.json').rpc)}`;
  eq(g, 'config (Hermes #4): crossRpc missing, not https, or on the server RPC provider -> refused', [
    throws(() => loadAgentConfig(cfgFile({ agent: K, crossRpc: undefined })), /crossRpc must be a second https RPC/),
    throws(() => loadAgentConfig(cfgFile({ agent: K, crossRpc: cross.replace('https:', 'http:') })), /crossRpc must be a second https RPC/),
    throws(() => loadAgentConfig(cfgFile({ agent: K, crossRpc: sameProvider })), /same provider/),
  ], [true, true, true]);
  const d = loadAgentConfig(cfgFile({ agent: K }));
  eq(g, 'config (Hermes #6, #7): close margin 900 s by default, settable, never under 300 s; dropAfterSec never under 300 s', [
    d.closeMargin, d.dropAfterSec, loadAgentConfig(cfgFile({ agent: K, closeMarginSec: 300 })).closeMargin,
    throws(() => loadAgentConfig(cfgFile({ agent: K, closeMarginSec: 299 })), /closeMarginSec must be an integer 300\.\.3600/),
    throws(() => loadAgentConfig(cfgFile({ agent: K, dropAfterSec: 299 })), /dropAfterSec must be an integer 300\.\./),
    loadAgentConfig(cfgFile({ agent: K, dropAfterSec: 300 })).dropAfterSec,
  ], [900n, 600, 300n, true, true, 300]);
  const m = loadAgentConfig(MAINNET_CFG);
  eq(g, 'mainnet agent config: chain 8453, agent = the T10 agent from the server config, key from the root-only env file', [m.server.chainId, m.agent.address, m.agent.envFile, m.agent.keyVar],
    [8453, '0x66e2311EB58a1C12189DF9fD2EFb5b3452F80AEd', '/etc/stocksmaxxing/server.env', 'AGENT_PRIVATE_KEY']);
  eq(g, 'mainnet agent config (T11): 6 tx per UTC day, ETH floor 0.0002, kill switch /etc/stocksmaxxing/agent.disabled, run log state/agent-8453-runs.jsonl', [m.maxTxPerDay, m.minAgentEthWei, m.killSwitch, m.runLog],
    [6, 200_000_000_000_000n, '/etc/stocksmaxxing/agent.disabled', 'state/agent-8453-runs.jsonl']);
  eq(g, 'config (T11): maxTxPerDay 0 or 51 and minAgentEth 0 or not a number refused; a killSwitch in a config is ignored (the path is fixed)', [
    throws(() => loadAgentConfig(cfgFile({ agent: K, maxTxPerDay: 0 })), /maxTxPerDay must be an integer 1\.\.50/),
    throws(() => loadAgentConfig(cfgFile({ agent: K, maxTxPerDay: 51 })), /maxTxPerDay must be an integer 1\.\.50/),
    throws(() => loadAgentConfig(cfgFile({ agent: K, minAgentEth: '0' })), /minAgentEth must be above 0/),
    throws(() => loadAgentConfig(cfgFile({ agent: K, minAgentEth: 'lots' })), /minAgentEth must be a decimal/),
    loadAgentConfig(cfgFile({ agent: K, killSwitch: join(TMP, 'elsewhere') })).killSwitch,
  ], [true, true, true, true, KILL_SWITCH]);
  eq(g, 'config (Hermes timer A1): minAllocateUsd $0.10 and maxAllocatePerDay 2 by default and on mainnet; sub-cent or 0 minAllocateUsd and maxAllocatePerDay 0 refused', [
    d.minAllocate, d.maxAllocatePerDay, m.minAllocate, m.maxAllocatePerDay,
    throws(() => loadAgentConfig(cfgFile({ agent: K, minAllocateUsd: '0.105' })), /minAllocateUsd must be a positive USD amount in whole cents/),
    throws(() => loadAgentConfig(cfgFile({ agent: K, minAllocateUsd: '0' })), /minAllocateUsd must be a positive USD amount in whole cents/),
    throws(() => loadAgentConfig(cfgFile({ agent: K, maxAllocatePerDay: 0 })), /maxAllocatePerDay must be an integer 1\.\.20/),
  ], [100_000n, 2, 100_000n, 2, true, true, true]);
  const cheap = join(CFG_DIR, 'server-price-0.009.json');
  writeFileSync(cheap, JSON.stringify({ ...JSON.parse(readFileSync(`${ROOT}config/server.base-sepolia.json`, 'utf8')), priceUsd: '0.009' }));
  eq(g, 'config (ref floor): REF_FLOOR is $0.01; a server priceUsd under it ($0.009) is refused (every x402 payment would be dust); $0.01 is accepted', [
    REF_FLOOR, throws(() => loadAgentConfig(cfgFile({ agent: K, server: cheap })), /under the \$0\.01 ref floor/), d.server.priceUsd, m.server.priceUsd,
  ], [10_000n, true, '0.01', '0.01']);
  eq(g, 'mainnet and Sepolia agent configs: crossRpc on another provider than the server RPC, close margin 900 s', [MAINNET_CFG, SEPOLIA_CFG].map((f) => { const c = loadAgentConfig(f); return [providerOf(c.crossRpc) !== providerOf(c.server.rpc), c.closeMargin]; }),
    [[true, 900n], [true, 900n]]);
}

// ------------------------------------------------------------------ B one vault, dry-run then send

async function mainFlow() {
  const g = 'B cycles';
  const payerA = privateKeyToAccount(generatePrivateKey());
  const payerB = privateKeyToAccount(generatePrivateKey());
  const payerC = privateKeyToAccount(generatePrivateKey());
  // $2.20 in: 2 x $1 by x402 authorization + $0.20 plain transfer. Split: reserve 0.66, opex 0.20 (daily cap), invest 1.34.
  const sc = await scenario({ pays: [{ acct: payerA, value: 1_000_000n }, { acct: payerB, value: 1_000_000n }, { acct: payerC, value: 200_000n, direct: true }] });
  const cfg = simCfg();
  const [t1, t2, t3] = TOKENS.map((t) => t.token);

  const dry = await cycle(sc, cfg, DRY);
  const a = dry.ev.allocate;
  eq(g, 'dry-run: allocate planned with the whole inflow, 2 refs (the x402 payers), the plain transfer unattributed', [dry.code, a?.decision, a?.inflow, a?.refs.map((r) => [r.authorizer, r.amount]), a?.unattributed, a?.transfersIn],
    [0, 'planned', 2_200_000n, [[payerA.address, 1_000_000n], [payerB.address, 1_000_000n]], 200_000n, 2_200_000n]);
  eq(g, 'dry-run: buys judged after the planned allocate: $0.50 of token 1 and 2 on GO, token 3 skipped (budget $0.34 left < $0.50)', decisions(dry.ev),
    [[t1, USD, 'planned', null], [t2, USD, 'planned', null], [t3, 340_000n, 'skip', 'BUDGET_LEFT_UNDER_MINIMUM']]);
  eq(g, 'dry-run: every planned buy had verdict GO with market and executable GO, no reasons', dry.ev.buys.slice(0, 2).map((b) => [b.verdict?.verdict, b.verdict?.marketVerdict, b.verdict?.executableVerdict, b.verdict?.reasons]),
    [['GO', 'GO', 'GO', []], ['GO', 'GO', 'GO', []]]);
  eq(g, 'dry-run: nothing signed or broadcast, chain unchanged, no journal file', [sc.sim.stats.sendRaw, sc.sim.history.length, existsSync(cfg.journal), dry.ev.sent], [0, 0, false, []]);
  eq(g, 'dry-run: the evidence file is the cycle record', (readOr(dry.ev.file) ?? '').trim() === chain.toJson(dry.ev, 2), true);
  eq(g, 'dry-run evidence (Hermes #2, #4): labelled "dry-run, belum on-chain" as its first field, file mode 600', [Object.keys(JSON.parse(readOr(dry.ev.file) ?? '{}'))[0] ?? null, dry.ev.label, modeOf(dry.ev.file)],
    ['label', DRY_RUN_LABEL, 0o600]);
  eq(g, 'dry-run (Hermes #4): block hash and vault state, the allocate simulation, the state for the buys and each planned buy agree on the second RPC', dry.ev.cross.map((x) => [x.step, x.ok]),
    [['state', true], ['allocate', true], ['buys', true], [`buy ${t1}`, true], [`buy ${t2}`, true]]);

  const before = [];
  sc.sim.f.onBroadcast = (hash) => { before.push(existsSync(cfg.journal) && journalOf(cfg).pending.some((e) => e.hash === hash)); };
  const s1 = await cycle(sc, cfg, SEND);
  eq(g, 'send: allocate sent and landed with that inflow and 2 refs; buys follow the dry-run plan exactly', [s1.code, s1.ev.allocate?.decision, s1.ev.allocate?.landed?.inflow, s1.ev.allocate?.landed?.refs, decisions(s1.ev).map((d) => [d[0], d[1], d[2] === 'sent' ? 'planned' : d[2], d[3]])],
    [0, 'sent', 2_200_000n, 2, decisions(dry.ev)]);
  eq(g, 'send: 3 transactions, nonces 0,1,2 in order, each in the journal file before its broadcast', [sc.sim.stats.sendRaw, sc.sim.stats.nonces, before], [3, [0, 1, 2], [true, true, true]]);
  const j = journalOf(cfg);
  eq(g, 'send: journal has no pending entry and 3 successful ones (allocate, buy, buy)', [j.pending.length, j.done.map((e) => [e.kind, e.status, e.nonce])],
    [0, [['allocate', 'success', 0], ['buy', 'success', 1], ['buy', 'success', 2]]]);
  eq(g, 'send: vault state = investTotal $1.34, spent $1.00, $0.50 per bought token', [await sc.sim.read('investTotal'), await sc.sim.read('spentTotal'), await sc.sim.read('spent', [t1]), await sc.sim.read('spent', [t3])],
    [1_340_000n, 1_000_000n, USD, 0n]);
  eq(g, 'send: label "send", evidence and journal files mode 600, no temp file left (Hermes #2)', [s1.ev.label, modeOf(s1.ev.file), modeOf(cfg.journal), readdirSync(TMP, { recursive: true }).filter((n) => /\.tmp$/.test(n)).length, sc.sim.stats.signed],
    ['send', 0o600, 0o600, 0, 3]);
  eq(g, 'send: tx gas = simulated gas x 1.25 (buy gas from preflight, under the 600k cap)', j.done.every((e) => BigInt(e.gas) > 0n && BigInt(e.gas) <= chain.GAS.limit * 5n) && s1.ev.buys.slice(0, 2).every((b) => b.verdict?.gas != null && BigInt(b.verdict.gas) <= chain.GAS.limit), true);

  const s2 = await cycle(sc, cfg, SEND);
  eq(g, 'next cycle, nothing new (T11 guard): no inflow and $0.34 left < $0.50 -> skip NO_INFLOW_BUDGET_UNDER_MINIMUM, no buy judged, nothing sent, no evidence file', [s2.code, s2.ev.allocate, s2.ev.idle?.why, s2.ev.idle?.budgetLeft, s2.ev.buys.length, s2.ev.file ?? null, sc.sim.stats.sendRaw],
    [0, null, 'NO_INFLOW_BUDGET_UNDER_MINIMUM', 340_000n, 0, null, 3]);

  // $0.50 more (x402): opex already at the daily cap -> invest + 0.35 = $1.69, cap 40% = $0.676 per token.
  await sc.sim.pay([{ acct: payerA, value: USD }]);
  const s3 = await cycle(sc, cfg, SEND);
  eq(g, 'second payment: allocate with 1 ref; tokens 1-2 skipped on the 40% cap ($0.176 room), token 3 bought', [s3.code, s3.ev.allocate?.refs.length, s3.ev.allocate?.landed?.inflow, s3.ev.allocate?.landed?.investTo, decisions(s3.ev)],
    [0, 1, USD, 1_690_000n, [[t1, 170_000n, 'skip', 'CAP_ROOM_UNDER_MINIMUM'], [t2, 170_000n, 'skip', 'CAP_ROOM_UNDER_MINIMUM'], [t3, USD, 'sent', null]]]);
  eq(g, 'cap room = investTotal x 40% - spent, and every buy kept spent within it', [s3.ev.buys[0]?.capRoom ?? null, (await sc.sim.events('Purchased')).length, await sc.sim.read('spentTotal')], [176_000n, 3, 1_500_000n]);
  eq(g, 'one Allocated per inflow, refs claimed once each', [(await sc.sim.events('Allocated')).map((e) => e.args.refs.length)], [[2, 1]]);
  info.mainFlow = { vault: sc.vault, txs: sc.sim.stats.sendRaw };
}

// ------------------------------------------------------------------ C market closed / closing

async function marketHours() {
  const g = 'C market';
  const pays = [{ acct: privateKeyToAccount(generatePrivateKey()), value: 10_000_000n }];
  const sat = await scenario({ time: T.saturday, pays });
  const r = await cycle(sat, simCfg(), DRY);
  eq(g, 'Saturday: allocate still planned, every buy NO_GO MARKET_CLOSED, nothing planned', [r.code, r.ev.allocate?.decision, decisions(r.ev).map((d) => d[2] + (d[3] ? ` ${d[3]}` : '')), r.ev.buys.map((b) => reasonsOf(b).includes('MARKET_CLOSED'))],
    [0, 'planned', ['skip NO_GO', 'skip NO_GO', 'skip NO_GO'], [true, true, true]]);
  eq(g, 'Saturday: the vault itself would have bought (executable GO), so the market rule alone stopped it', r.ev.buys.map((b) => b.verdict?.executableVerdict), ['GO', 'GO', 'GO']);
  // 10 minutes before the 16:00 ET close on the same trading day.
  const close = T.open + 5n * 3600n;
  const soon = close - 600n;
  if (!chain.marketStatus(soon + 300n).open || chain.marketStatus(soon + BigInt(CLOSE_MARGIN_DEFAULT)).open) harness(`close-soon time ${soon} is not 10 min before a close`);
  const cs = await scenario({ time: soon, pays });
  const c = await cycle(cs, simCfg(), DRY);
  eq(g, '10 min before the close, default margin 15 min (Hermes #6): preflight GO, but no buy', [c.code, c.ev.buys.map((b) => [b.verdict?.verdict, b.decision, b.why])],
    [0, [['GO', 'skip', 'MARKET_CLOSING'], ['GO', 'skip', 'MARKET_CLOSING'], ['GO', 'skip', 'MARKET_CLOSING']]]);
  const c5 = await cycle(cs, simCfg({ closeMargin: 300n }), DRY);
  eq(g, 'same block with closeMarginSec 300: the buys are planned', [c5.code, c5.ev.buys.map((b) => [b.decision, b.why ?? null])],
    [0, [['planned', null], ['planned', null], ['planned', null]]]);
}

// ------------------------------------------------------------------ D preflight NO_GO per token

async function noGo() {
  const g = 'D preflight';
  const pays = [{ acct: privateKeyToAccount(generatePrivateKey()), value: 10_000_000n }];
  // Simulated blocks after the prelude keep its timestamp, so feed ages are exact. token 1: 4 h - 30 s old (inside the
  // vault's 4 h, over preflight's 4 h - 60 s); token 2: feed 5% off the pool; token 3: 4 h + 60 s old.
  const H4 = 4n * 3600n;
  const sc = await scenario({ pays, answers: [CAL[0], (CAL[1] * 105n) / 100n, CAL[2]], updatedAts: [T.open - H4 + 30n, undefined, T.open - H4 - 60n] });
  const r = await cycle(sc, simCfg(), DRY);
  const v = r.ev.buys.map((b) => b.verdict);
  eq(g, 'feed 4 h - 30 s old: the vault would buy (executable GO) but preflight says FEED_STALE -> no buy (the 60 s margin alone)', [v[0]?.feedAge, v[0]?.executableVerdict, v[0]?.verdict, reasonsOf(r.ev.buys[0]), r.ev.buys[0]?.decision],
    [H4 - 30n, 'GO', 'NO_GO', ['FEED_STALE'], 'skip']);
  eq(g, 'feed 5% off the pool -> DEVIATION in the probe and Deviation in the simulated buy -> no buy', [v[1]?.verdict, reasonsOf(r.ev.buys[1]).includes('DEVIATION'), reasonsOf(r.ev.buys[1]).includes('Deviation'), r.ev.buys[1]?.decision], ['NO_GO', true, true, 'skip']);
  eq(g, 'feed 4 h + 60 s old -> FEED_STALE and StalePrice from the vault -> no buy; cycle ends normally with nothing planned', [v[2]?.verdict, reasonsOf(r.ev.buys[2]).includes('FEED_STALE'), reasonsOf(r.ev.buys[2]).includes('StalePrice'), r.code, r.ev.buys.filter((b) => b.decision === 'planned').length],
    ['NO_GO', true, true, 0, 0]);
}

// Paket 3: the market is fine but the vault is not. The owner buys tokens 2 and 3 for $0.50 each between the agent's
// state read and its preflights (a real race: the owner may call buy() too), so the agent sized $0.50 from a budget of
// $1.34 that is now $0.34. Every preflight is market GO with agentVerdict NO_GO (ExceedsBudget): the agent must skip,
// as before Paket 3, and never reach the second RPC or the plan.
async function vaultSaysNo() {
  const g = 'D preflight';
  const sc = await scenario({ pays: [{ acct: privateKeyToAccount(generatePrivateKey()), value: 2_200_000n }] });
  const [, t2, t3] = TOKENS.map((t) => t.token);
  const ownerBuys = { calls: [t2, t3].map((t) => ({ from: sc.owner, to: sc.vault, data: encodeFunctionData({ abi: C.Vault.abi, functionName: 'buy', args: [t, USD] }) })) };
  const ctx0 = sc.sim.io.ctx;
  // io.cross.ctx so far: 'state' (the allocate check reuses it) and 'buys', right after the state the agent sizes from.
  // Every primary read after that sees the owner's buys. Too early, and token 1 would be skipped before any preflight
  // (BUDGET_LEFT_UNDER_MINIMUM); too late, and token 1 would be planned: either way the checks below fail.
  sc.sim.io.ctx = (o = {}) => (sc.sim.stats.crossCtx >= 2 ? ctx0({ ...o, prelude: [...(o.prelude ?? []), ownerBuys] }) : ctx0(o));
  const r = await cycle(sc, simCfg(), DRY);
  sc.sim.io.ctx = ctx0;
  const v = r.ev.buys.map((b) => b.verdict);
  eq(g, 'market GO, vault NO_GO (owner spent the budget first): token 1 skipped NO_GO with ExceedsBudget, recorded as before (verdict NO_GO, market GO, executable NO_GO)',
    [v[0]?.verdict, v[0]?.marketVerdict, v[0]?.executableVerdict, reasonsOf(r.ev.buys[0]), r.ev.buys[0]?.usdIn, r.ev.buys[0]?.decision, r.ev.buys[0]?.why],
    ['NO_GO', 'GO', 'NO_GO', ['ExceedsBudget'], USD, 'skip', 'NO_GO']);
  eq(g, 'market GO, vault NO_GO: the cycle ends normally, every token skipped NO_GO, nothing planned or signed, no buy reached the second RPC',
    [r.code, r.ev.buys.map((b) => `${b.decision} ${b.why}`), r.ev.buys.every((b) => b.verdict?.executableVerdict === 'NO_GO'), sc.sim.stats.signed, r.ev.cross.map((x) => x.step)],
    [0, ['skip NO_GO', 'skip NO_GO', 'skip NO_GO'], true, 0, ['state', 'allocate', 'buys']]);
}

// ------------------------------------------------------------------ E allocate and key fail-closed

async function allocateChecks() {
  const g = 'E fail-closed';
  // USDC on the vault without a Transfer (balance override): the logs do not explain it.
  const un = await scenario({ extraBase: (p) => [{ stateOverrides: { [USDC]: { stateDiff: { [S.slotOf(p.vault)]: toHex(3_000_000n, { size: 32 }) } } }, calls: [] }] });
  const u = await cycle(un, simCfg(), DRY);
  eq(g, 'inflow the logs do not explain -> allocate failed INFLOW_UNEXPLAINED, not simulated; the cycle goes on to the buys (budget $0: skipped), exit 0', [u.code, u.ev.stopped, u.ev.allocate?.decision, u.ev.allocate?.why, u.ev.allocate?.simulated ?? null, decisions(u.ev).map((d) => d[3])],
    [0, null, 'failed', 'INFLOW_UNEXPLAINED', null, ['BUDGET_LEFT_UNDER_MINIMUM', 'BUDGET_LEFT_UNDER_MINIMUM', 'BUDGET_LEFT_UNDER_MINIMUM']]);

  // A real x402 payment, then USDC paused: allocate (opex transfer) would revert.
  const pays = [{ acct: privateKeyToAccount(generatePrivateKey()), value: 5_000_000n }];
  const pz = await scenario({ pays, extraBase: () => [{ stateOverrides: { [USDC]: { stateDiff: { [USDC_PAUSE_SLOT]: toHex(1n << 160n, { size: 32 }) } } }, calls: [] }] });
  const pcfg = simCfg();
  const p = await cycle(pz, pcfg, SEND);
  eq(g, 'allocate reverts in eth_simulateV1 -> allocate failed ALLOCATE_SIM_REVERTS, nothing signed (send mode), exit 0', [p.code, p.ev.allocate?.decision, p.ev.allocate?.why, p.ev.allocate?.code, pz.sim.stats.sendRaw, existsSync(pcfg.journal)], [0, 'failed', 'ALLOCATE_SIM_REVERTS', 'EXTERNAL_REVERT', 0, false]);

  const ok = await scenario({ pays });
  const other = privateKeyToAccount(throwaway('a non-agent key'));
  const k = await runCycle({ cfg: simCfg(), mode: SEND, io: ok.sim.io, account: other, vault: ok.vault });
  eq(g, 'a key that is not vault.agent() -> refused (exit 2) before any allocate or buy', [k.code, k.ev.stopped?.why, k.ev.allocate, k.ev.buys.length, ok.sim.stats.sendRaw], [2, 'KEY_NOT_VAULT_AGENT', null, 0, 0]);

  const st = await cycle(ok, simCfg(), DRY, { now: () => new Date(Number(T.open + 600n) * 1000) });
  eq(g, 'pinned block 10 min behind the clock -> stop BLOCK_STALE', [st.code, st.ev.stopped?.why, st.ev.allocate], [1, 'BLOCK_STALE', null]);

  // Hermes #9: the simulated Allocated (on both RPCs alike) names the same count and inflow but another nonce.
  const two = [{ acct: privateKeyToAccount(generatePrivateKey()), value: 1_000_000n }, { acct: privateKeyToAccount(generatePrivateKey()), value: 1_000_000n }];
  const tz = await scenario({ pays: two });
  tz.sim.f.tamperAllocated = true;
  const tcfg = simCfg();
  const t = await cycle(tz, tcfg, SEND);
  eq(g, 'simulated Allocated with the right count and inflow but one ref changed -> allocate failed ALLOCATE_SIM_MISMATCH, nothing signed (Hermes #9)',
    [t.code, t.ev.allocate?.decision ?? null, t.ev.allocate?.why, tz.sim.stats.signed, tz.sim.stats.sendRaw], [0, 'failed', 'ALLOCATE_SIM_MISMATCH', 0, 0]);

  // Hermes #10: a journal that cannot be trusted stops the cycle and is left exactly as it is.
  const ccfg = simCfg();
  const broken = '{"version":1,"agent":"0x';
  writeFileSync(ccfg.journal, broken);
  const ctx0 = ok.sim.stats.ctx;
  const cj = [];
  for (const m of [SEND, DRY]) {
    const r = await cycle(ok, ccfg, m);
    cj.push([r.code, r.ev.stopped?.why, (r.ev.stopped?.detail ?? '').includes(ccfg.journal), /left as it is/.test(r.ev.stopped?.detail ?? '')]);
  }
  eq(g, 'journal file that is not JSON -> stop JOURNAL_CORRUPT in send and dry-run, the message names the file; file unchanged, no chain read, nothing sent (Hermes #10)',
    [cj, readFileSync(ccfg.journal, 'utf8') === broken, ok.sim.stats.ctx - ctx0, ok.sim.stats.sendRaw], [[[1, 'JOURNAL_CORRUPT', true, true], [1, 'JOURNAL_CORRUPT', true, true]], true, 0, 0]);
  const noHash = chain.toJson({ version: 1, agent: ok.agentAcct.address, chainId: MAINNET, pending: [{ nonce: 0, kind: 'buy', sentAt: 1 }], done: [] });
  writeFileSync(ccfg.journal, noHash);
  const nh = await cycle(ok, ccfg, SEND);
  eq(g, 'journal with a pending entry that has no hash -> stop JOURNAL_CORRUPT, file unchanged, nothing sent', [nh.code, nh.ev.stopped?.why, readFileSync(ccfg.journal, 'utf8') === noHash, ok.sim.stats.sendRaw],
    [1, 'JOURNAL_CORRUPT', true, 0]);
}

// ------------------------------------------------------------------ F send faults

async function sendFaults() {
  const g = 'F send faults';
  const sc = await scenario({ pays: [{ acct: privateKeyToAccount(generatePrivateKey()), value: 10_000_000n }] }); // invest $6.80, cap $2.72
  const cfg = simCfg();
  const { f, stats } = sc.sim;
  const [t1, t2, t3] = TOKENS.map((t) => t.token);

  f.pendingExtra = 1;
  let r = await cycle(sc, cfg, SEND);
  eq(g, 'pending nonce != latest (a foreign tx in flight) -> stop NONCE_GAP, nothing signed', [r.code, r.ev.stopped?.why, stats.sendRaw, existsSync(cfg.journal)], [1, 'NONCE_GAP', 0, false]);
  f.pendingExtra = 0;

  f.fees.maxFeePerGas = cfg.maxFeeWei + 1n;
  r = await cycle(sc, cfg, SEND);
  eq(g, 'maxFeePerGas over the cap -> stop GAS_PRICE_OVER_CAP at the first fee read (before the L1 fee and balance reads), nothing signed', [r.code, r.ev.stopped?.why, r.ev.allocate?.tx?.at ?? null, stats.sendRaw], [1, 'GAS_PRICE_OVER_CAP', null, 0]);
  f.fees.maxFeePerGas = 11_000_000n;

  const bal = f.balance;
  f.balance = 1_000n;
  r = await cycle(sc, { ...cfg, minAgentEthWei: 1n }, SEND); // floor at 1 wei: the per-transaction check alone
  eq(g, 'agent ETH < gas x maxFee + 2 x L1 fee for the allocate -> allocate failed AGENT_ETH_LOW, nothing signed, the buys judged on (no budget: skipped)', [r.code, r.ev.allocate?.decision, r.ev.allocate?.why, stats.sendRaw, r.ev.buys.length], [0, 'failed', 'AGENT_ETH_LOW', 0, 3]);
  f.balance = bal;

  f.queue.push('reject');
  r = await cycle(sc, cfg, SEND);
  const h1 = r.ev.stopped?.hash;
  eq(g, 'node refuses the broadcast -> stop TX_UNKNOWN, the hash stays pending in the journal', [r.code, r.ev.stopped?.why, stats.sendRaw, stats.landed, journalOf(cfg).pending.map((e) => e.hash)], [1, 'TX_UNKNOWN', 1, 0, [h1]]);

  const ctxBefore = stats.ctx;
  r = await cycle(sc, cfg, SEND);
  eq(g, 'next cycle: no receipt, not in the mempool, nonce unused, sent < dropAfterSec ago -> stop TX_UNKNOWN_RECENT, no read, no send', [r.code, r.ev.stopped?.why, stats.sendRaw, stats.ctx - ctxBefore], [1, 'TX_UNKNOWN_RECENT', 1, 0]);

  f.fees.maxPriorityFeePerGas += 1n; // so the new signature differs from the dropped one
  f.queue.push('pending');
  const aged = journalOf(cfg);
  if (aged.pending[0]) aged.pending[0].sentAt -= cfg.dropAfterSec + 1; // sent longer ago than dropAfterSec (the minimum is 300 s)
  writeFileSync(cfg.journal, chain.toJson(aged, 2));
  r = await cycle(sc, cfg, SEND);
  const h2 = r.ev.stopped?.hash;
  eq(g, 'after dropAfterSec: the dropped hash is recorded, allocate signed again (same nonce 0), still no receipt -> TX_UNKNOWN', [r.code, r.ev.journal.map((e) => e.status), r.ev.stopped?.why, stats.sendRaw, h2 !== h1, stats.nonces],
    [1, ['dropped'], 'TX_UNKNOWN', 2, true, [0, 0]]);

  r = await cycle(sc, cfg, SEND);
  eq(g, 'tx in the mempool -> stop TX_PENDING, nothing resent', [r.code, r.ev.stopped?.why, r.ev.stopped?.hash === h2, stats.sendRaw], [1, 'TX_PENDING', true, 2]);

  await sc.sim.mine();
  const jText = readFileSync(cfg.journal, 'utf8');
  const look0 = stats.lookups;
  const d = await cycle(sc, cfg, DRY);
  eq(g, 'dry-run with an open journal entry (mined meanwhile): not resolved (no receipt or mempool lookup), journal untouched, stop JOURNAL_PENDING (Hermes #5)',
    [d.code, d.ev.stopped?.why, d.ev.journal.map((e) => [e.hash === h2, e.status]), stats.lookups - look0, readFileSync(cfg.journal, 'utf8') === jText, stats.sendRaw], [1, 'JOURNAL_PENDING', [[true, 'pending']], 0, true, 2]);
  f.queue.push('lost');
  r = await cycle(sc, cfg, SEND);
  eq(g, 'mined later: the journal resolves it from the receipt (no second allocate); the first buy lands but its answer is lost -> stop TX_UNKNOWN, tokens 2-3 untouched', [r.code, r.ev.journal.map((e) => [e.kind, e.status]), r.ev.allocate, r.ev.stopped?.why, r.ev.buys.length, (await sc.sim.events('Allocated')).length, stats.sendRaw],
    [1, [['allocate', 'success']], null, 'TX_UNKNOWN', 1, 1, 3]);

  f.queue.push('blackout');
  r = await cycle(sc, cfg, SEND);
  eq(g, 'lost buy resolved as success from its receipt; the next buy reverts on chain (blackout set in between) -> stop TX_REVERTED, reason Blackout decoded', [r.code, r.ev.journal.map((e) => [e.kind, e.status]), r.ev.stopped?.why, r.ev.stopped?.reason, r.ev.buys.length, stats.sendRaw],
    [1, [['buy', 'success']], 'TX_REVERTED', 'Blackout', 1, 4]);
  const t1Buy = encodeFunctionData({ abi: vaultAgentAbi, functionName: 'buy', args: [t1, USD] });
  eq(g, 'the reverted tx is in the journal as reverted with its reason and the hash of its calldata (buy token 1 $0.50); nothing pending', [journalOf(cfg).done.at(-1)?.status, journalOf(cfg).done.at(-1)?.reason, journalOf(cfg).done.at(-1)?.dataHash === keccak256(t1Buy), journalOf(cfg).pending.length], ['reverted', 'Blackout', true, 0]);

  r = await cycle(sc, cfg, SEND);
  eq(g, 'next cycle (Hermes timer A2): token 1, whose identical buy reverted today, skipped SKIP_REVERTED_TODAY before any preflight; tokens 2 and 3 bought', [r.code, decisions(r.ev).map((d) => [d[2], d[3]]), r.ev.buys[0]?.verdict ?? null, stats.sendRaw],
    [0, [['skip', 'SKIP_REVERTED_TODAY'], ['sent', null], ['sent', null]], null, 6]);
  eq(g, 'on chain: 1 allocate, token 1 bought once (the lost-answer buy), tokens 2-3 once each', (await sc.sim.events('Purchased')).map((e) => e.args.token).sort(), [t1, t2, t3].sort());

  const jf = journalOf(cfg);
  jf.pending.push({ hash: keccak256(toHex('foreign')), nonce: 0, kind: 'buy', sentAt: Math.floor(Date.now() / 1000) });
  writeFileSync(cfg.journal, chain.toJson(jf, 2));
  r = await cycle(sc, cfg, SEND);
  eq(g, 'a journal hash with no receipt whose nonce is already used -> stop NONCE_USED_ELSEWHERE, nothing sent', [r.code, r.ev.stopped?.why, stats.sendRaw], [1, 'NONCE_USED_ELSEWHERE', 6]);

  const other = privateKeyToAccount(throwaway('a non-agent key'));
  r = await runCycle({ cfg, mode: SEND, io: sc.sim.io, account: other, vault: sc.vault });
  eq(g, "another agent's journal file -> stop JOURNAL_FOREIGN naming the file, nothing read or sent", [r.code, r.ev.stopped?.why, (r.ev.stopped?.detail ?? '').includes(cfg.journal), stats.sendRaw], [1, 'JOURNAL_FOREIGN', true, 6]);
}

/** Hermes #8, #1, #3, #9: the last look before signing, a node that answers another hash, a landed event with other refs. */
async function sendGuards() {
  const g = 'F send faults';
  const pays = () => [{ acct: privateKeyToAccount(generatePrivateKey()), value: 10_000_000n }];
  const sc = await scenario({ pays: pays() });
  const { f, stats } = sc.sim;
  const cfg = simCfg();
  f.spike = cfg.maxFeeWei + 1n;
  f.feeSpikeAt = stats.feesCalls + 2; // the first read passes the cap, the read right before signing is over it
  let r = await cycle(sc, cfg, SEND);
  eq(g, 'fees over the cap at the last read before signing -> stop GAS_PRICE_OVER_CAP (at sign), nothing signed or sent, no journal (Hermes #8)',
    [r.code, r.ev.stopped?.why, r.ev.allocate?.tx?.at, stats.signed, stats.sendRaw, existsSync(cfg.journal)], [1, 'GAS_PRICE_OVER_CAP', 'sign', 0, 0, false]);
  f.foreignAt = stats.nonceCalls + 3; // the first nonce pair is clean; a foreign tx is pending at the re-read
  r = await cycle(sc, cfg, SEND);
  eq(g, 'a foreign tx appears between the first nonce read and the re-read right before signing -> stop NONCE_CHANGED, nothing signed or sent (Hermes #1)',
    [r.code, r.ev.stopped?.why, r.ev.allocate?.tx?.pendingNow, stats.signed, stats.sendRaw], [1, 'NONCE_CHANGED', 1, 0, 0]);
  f.pendingExtra = 0;

  const oh = await scenario({ pays: pays() });
  const ocfg = simCfg();
  oh.sim.f.queue.push('otherhash');
  r = await cycle(oh, ocfg, SEND);
  const j = journalOf(ocfg).pending[0];
  eq(g, 'node answers another hash -> stop TX_UNKNOWN; the journal keeps both hashes (Hermes #3)', [r.code, r.ev.stopped?.why, r.ev.allocate?.tx?.otherHash === j?.otherHash, /^0x[0-9a-f]{64}$/.test(j?.hash) && /^0x[0-9a-f]{64}$/.test(j?.otherHash) && j?.hash !== j?.otherHash],
    [1, 'TX_UNKNOWN', true, true]);
  r = await cycle(oh, ocfg, SEND);
  eq(g, 'next cycle: the tx is known only by the other hash -> resolved as success from its receipt, no second allocate, the buys go on (Hermes #3)',
    [r.code, r.ev.journal.map((e) => [e.kind, e.status, e.hash === j?.otherHash]), journalOf(ocfg).done[0]?.landedHash === j?.otherHash, (await oh.sim.events('Allocated')).length, decisions(r.ev).map((x) => x[2])],
    [0, [['allocate', 'success', true]], true, 1, ['sent', 'sent', 'sent']]);

  const tl = await scenario({ pays: pays() });
  tl.sim.f.queue.push('tamper');
  r = await cycle(tl, simCfg(), SEND);
  eq(g, 'landed Allocated names a ref other than the one sent -> stop ALLOCATE_EVENT_MISMATCH, no buy (Hermes #9)', [r.code, r.ev.stopped?.why, r.ev.buys.length, tl.sim.stats.sendRaw], [1, 'ALLOCATE_EVENT_MISMATCH', 0, 1]);
}

// ------------------------------------------------------------------ G RPC failures

async function rpcFailures() {
  const g = 'G RPC';
  const pays = [{ acct: privateKeyToAccount(generatePrivateKey()), value: 10_000_000n }];
  const sc = await scenario({ pays });
  sc.sim.f.ctxThrows = true;
  const r = await cycle(sc, simCfg(), SEND);
  const text = readOr(r.ev.file) ?? '';
  eq(g, 'RPC down at the start -> stop UNAVAILABLE (exit 1); evidence carries [url], never the RPC URL', [r.code, r.ev.stopped?.why, text.includes('FAKEKEY') || text.includes('127.0.0.1:9'), text.includes('[url]')], [1, 'UNAVAILABLE', false, true]);
  sc.sim.f.ctxThrows = false;

  sc.sim.f.ctxDownFrom = sc.sim.stats.ctx + 3; // cycle ctx, buys ctx, then the first preflight reads through a dead RPC
  const p = await cycle(sc, simCfg(), DRY);
  const ptext = readOr(p.ev.file) ?? '';
  eq(g, 'preflight unavailable for token 1 -> the cycle stops (no skip to the next token)', [p.code, p.ev.stopped?.why, p.ev.stopped?.step, p.ev.buys.length, p.ev.buys[0]?.verdict?.unavailable, ptext.includes('FAKEKEY')], [1, 'UNAVAILABLE', 'buy', 1, true, false]);
}

// ------------------------------------------------------------------ J second RPC (Hermes #4)

async function crossChecks() {
  const g = 'J cross';
  const sc = await scenario({ pays: [{ acct: privateKeyToAccount(generatePrivateKey()), value: 10_000_000n }] });
  const { f, stats } = sc.sim;
  const t1 = TOKENS[0].token;
  f.crossHash = keccak256(toHex('a block of another chain'));
  let r = await cycle(sc, simCfg(), DRY);
  eq(g, 'second RPC reports another hash for the pinned block -> stop RPC_MISMATCH (state, block) before any allocate or buy', [r.code, r.ev.stopped?.why, r.ev.stopped?.step, r.ev.stopped?.mismatch, r.ev.allocate, r.ev.buys.length],
    [1, 'RPC_MISMATCH', 'state', 'block', null, 0]);
  f.crossHash = null;

  f.crossExtra = [{ stateOverrides: { [USDC]: { stateDiff: { [S.slotOf(sc.vault)]: toHex(10_000_001n, { size: 32 }) } } }, calls: [] }];
  r = await cycle(sc, simCfg(), DRY);
  eq(g, 'second RPC sees one more USDC unit on the vault -> stop RPC_MISMATCH (state, balance): the inflow is not trusted', [r.code, r.ev.stopped?.why, r.ev.stopped?.step, r.ev.stopped?.mismatch, r.ev.allocate],
    [1, 'RPC_MISMATCH', 'state', 'balance', null]);

  f.crossExtra = [{ stateOverrides: { [USDC]: { stateDiff: { [USDC_PAUSE_SLOT]: toHex(1n << 160n, { size: 32 }) } } }, calls: [] }];
  r = await cycle(sc, simCfg(), SEND);
  eq(g, 'allocate succeeds in the primary simulation and reverts on the second RPC -> allocate failed RPC_MISMATCH (allocate), nothing signed or sent', [r.ev.allocate?.decision, r.ev.allocate?.why, r.ev.allocate?.step, r.ev.cross.find((x) => x.step === 'allocate')?.ok, stats.signed, stats.sendRaw],
    ['failed', 'RPC_MISMATCH', 'allocate', false, 0, 0]);

  f.crossExtra = [{ calls: [{ from: sc.owner, to: sc.vault, data: encodeFunctionData({ abi: C.Vault.abi, functionName: 'setBlackout', args: [t1, T.open + DAY] }) }] }];
  r = await cycle(sc, simCfg(), DRY);
  eq(g, 'token 1 buy GO on the primary but Blackout on the second RPC -> stop RPC_MISMATCH (buy, token 1), that buy not planned', [r.code, r.ev.stopped?.why, r.ev.stopped?.step, r.ev.stopped?.token, r.ev.allocate?.decision, r.ev.buys[0]?.decision ?? null],
    [1, 'RPC_MISMATCH', 'buy', t1, 'planned', null]);

  f.crossExtra = [];
  r = await cycle(sc, simCfg(), DRY);
  eq(g, 'both RPCs agree again -> the same vault runs, every cross step ok', [r.code, r.ev.cross.every((x) => x.ok), r.ev.cross.length, decisions(r.ev).map((x) => x[2])], [0, true, 6, ['planned', 'planned', 'planned']]);
}

// ------------------------------------------------------------------ I lock (Hermes #1)

const BOOT = () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const startOfPid = (pid) => { const t = readFileSync(`/proc/${pid}/stat`, 'utf8'); return t.slice(t.lastIndexOf(')') + 2).split(' ')[19]; };

async function lockTests() {
  const g = 'I lock';
  const dir = join(TMP, 'locks');
  mkdirSync(dir, { recursive: true });
  const L = (n) => join(dir, `agent-${n}.lock`);
  const a = acquireLock(L(1), { agent: 'test' });
  const b = acquireLock(L(1));
  eq(g, 'first acquire takes the lock (file mode 600, names this pid); a second acquire while it is held -> held by this pid', [typeof a.release, modeOf(L(1)), JSON.parse(readOr(L(1)) ?? '{}').pid, typeof b.release, b.held?.pid],
    ['function', 0o600, process.pid, 'undefined', process.pid]);
  a.release();
  const gone = !existsSync(L(1));
  const c = acquireLock(L(1));
  eq(g, 'release removes the lock file; it can then be taken again', [gone, typeof c.release], [true, 'function']);
  c.release();

  const boot = BOOT();
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const put = (n, h) => writeFileSync(L(n), typeof h === 'string' ? h : JSON.stringify({ at: 'planted', ...h }));
  put(2, { pid: deadPid, start: '1', boot });
  put(3, { pid: process.pid, start: '1', boot }); // this pid with another start time: the pid was reused
  put(4, { pid: process.pid, start: startOfPid(process.pid), boot: 'an-earlier-boot' });
  const stale = [2, 3, 4].map((n) => { const x = acquireLock(L(n)); const taken = JSON.parse(readOr(L(n)) ?? '{"at":"planted"}').at !== 'planted'; x.release?.(); return [typeof x.release, taken]; });
  eq(g, 'a lock whose holder no longer runs (dead pid, pid reused, earlier boot) is removed and taken: the lock goes when its process dies', stale,
    [['function', true], ['function', true], ['function', true]]);

  const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)']);
  const exited = new Promise((res) => live.on('exit', res));
  await waitFor(() => existsSync(`/proc/${live.pid}/stat`), 10_000, 'a live process');
  put(5, 'not json');
  put(6, { pid: live.pid, start: startOfPid(live.pid), boot });
  put(7, { pid: deadPid, start: '1', boot });
  writeFileSync(`${L(7)}.break`, '1'); // another starter is removing it right now
  const before = [5, 6, 7].map((n) => readOr(L(n)));
  const held = [5, 6, 7].map((n, i) => { const x = acquireLock(L(n)); const kept = readOr(L(n)) === before[i]; x.release?.(); return [typeof x.release, kept]; });
  eq(g, 'an unreadable lock, a holder that still runs (another process), a stale lock being removed by another starter -> held, file untouched', held,
    [['undefined', true], ['undefined', true], ['undefined', true]]);
  live.kill();
  await exited;
  const after = acquireLock(L(6));
  eq(g, 'once that process has exited, its lock is taken', typeof after.release, 'function');
  after.release?.();

  // Two agent processes, same lock, started together (each its own simulated vault, so a missing lock shows as two signers).
  const lock = join(dir, 'two.lock');
  const go = join(dir, 'go');
  const kids = [0, 1].map((i) => {
    const arg = {
      lock, go, ready: join(dir, `ready-${i}`), journal: join(TMP, `journal-kid-${i}.json`), evDir: EV_DIR,
      T: Object.fromEntries(Object.entries(T).map(([k, v]) => [k, String(v)])), cal: CAL.map(String), domain: usdcDomain, fixHash: FIX_HASH,
    };
    const child = spawn(process.execPath, [`${ROOT}test/agent.sim.mjs`, '--lock-child', JSON.stringify(arg)], { cwd: ROOT, env: { ...process.env, NODE_OPTIONS: '--dns-result-order=ipv4first' } });
    let out = '';
    child.stdout.on('data', (x) => { out += x; });
    child.stderr.on('data', (x) => { out += x; });
    return { ready: arg.ready, done: new Promise((res) => child.on('close', (code) => res({ code, out }))) };
  });
  try {
    await waitFor(() => kids.every((k) => existsSync(k.ready)), 600_000, 'both agent processes ready');
  } catch (e) {
    const res = await Promise.race([Promise.all(kids.map((k) => k.done)), sleep(1_000).then(() => [])]);
    harness(`${e.message}: ${res.map((x) => x.out.slice(-300)).join(' | ')}`);
  }
  writeFileSync(go, '1');
  const res = await Promise.all(kids.map((k) => k.done));
  printed.push(...res.map((x) => x.out));
  if (res.some((x) => x.code === 3)) harness(`lock child: ${res.map((x) => x.out.slice(-300)).join(' | ')}`);
  const got = res.map((x) => { const l = x.out.split('\n').find((y) => y.startsWith('LOCK-CHILD ')); return l ? JSON.parse(l.slice(11)) : { code: x.code, signed: null }; });
  const [w, l] = got[0].signed > 0 ? got : [got[1], got[0]];
  eq(g, 'two agent processes on one lock: exactly one signs and sends (exit 0); the other exits 2 at once, refused, nothing signed or sent, done first',
    [got.map((x) => x.code).sort(), got.filter((x) => x.signed > 0).length, w.sendRaw > 0, l.signed, l.sendRaw, l.refused, l.ms < w.ms], [[0, 2], 1, true, 0, 0, true, true]);
  eq(g, 'after both have exited the lock file is gone (released by its holder)', existsSync(lock), false);
  info.lockChildren = got;
}

/** One agent process for group I: its own simulated vault and one payment, then runAgent in send mode once `go` exists. */
async function lockChild(arg) {
  C = compileWithMocks();
  pub = chain.client(RPC, MAINNET);
  T = Object.fromEntries(Object.entries(arg.T).map(([k, v]) => [k, BigInt(v)]));
  TOKENS = JSON.parse(readFileSync(`${ROOT}config/vault.base.json`, 'utf8')).tokens.slice(0, 3);
  CAL = arg.cal.map(BigInt);
  usdcDomain = arg.domain;
  FIX_HASH = arg.fixHash;
  const sc = await scenario({ pays: [{ acct: privateKeyToAccount(generatePrivateKey()), value: 10_000_000n }] });
  writeFileSync(arg.ready, '1');
  await waitFor(() => existsSync(arg.go), 600_000, 'go');
  const lines = [];
  const t0 = Date.now();
  const code = await runAgent({ cfg: simCfg({ journal: arg.journal, evidenceDir: arg.evDir }), mode: SEND, io: sc.sim.io, account: sc.agentAcct, vault: sc.vault, lockPath: arg.lock, log: (x) => lines.push(x), now: () => new Date(Number(T.open) * 1000) });
  console.log(`LOCK-CHILD ${chain.toJson({ code, signed: sc.sim.stats.signed, sendRaw: sc.sim.stats.sendRaw, ms: Date.now() - t0, refused: lines.some((x) => /another agent instance holds/.test(x)) })}`);
}

// ------------------------------------------------------------------ K guards of the autonomous runs (T11 timer)

/** io with every top-level call recorded, to show that a guard reads nothing from the chain. */
function counting(io) {
  const calls = [];
  const wrapped = new Proxy(io, { get(t, k) { const v = t[k]; return typeof v === 'function' ? (...a) => { calls.push(String(k)); return v.apply(t, a); } : v; } });
  return { io: wrapped, calls };
}

async function guards() {
  const g = 'K guards';
  const at = (t) => () => new Date(Number(t) * 1000);
  const OPEN = at(T.open);
  const pays = () => [{ acct: privateKeyToAccount(generatePrivateKey()), value: 10_000_000n }]; // invest $6.80, cap $2.72
  const steps = (ev) => decisions(ev).map((d) => [d[2], d[3]]);

  // Pure: the day count, the kill switch, the gate.
  const mid = Number(T.open) - (Number(T.open) % 86_400);
  const j = { pending: [{ sentAt: mid + 10 }], done: [{ sentAt: mid - 1 }, { sentAt: mid }, { sentAt: mid + 3600 }] };
  eq(g, 'txsToday: open and settled entries sent since 00:00 UTC count, 23:59:59 the day before does not; the next UTC day starts at 0', [txsToday(j, mid + 7200), txsToday(j, mid + 86_400)], [3, 0]);
  const ks = join(TMP, 'k-switch');
  const asFile = join(TMP, 'k-file');
  writeFileSync(asFile, '');
  const off = killSwitchOn(ks);
  writeFileSync(ks, '');
  eq(g, 'kill switch: off when the file is missing, on when it exists, on when it cannot be checked (a file as its parent: ENOTDIR)', [off, killSwitchOn(ks), killSwitchOn(join(asFile, 'agent.disabled'))], [false, true, true]);
  rmSync(ks);
  const cfg0 = simCfg();
  const xmas = BigInt(Date.UTC(2026, 11, 25, 16) / 1000); // Fri 25 Dec 2026, 11:00 ET: NYSE holiday
  eq(g, 'gate (wall clock, NYSE calendar of lib/chain.mjs): trading hours -> go on; Saturday, Christmas 2026, 16:00 ET -> MARKET_CLOSED; kill switch unreadable -> KILL_SWITCH even when open', [
    gate(cfg0, OPEN()), gate(cfg0, at(T.saturday)())?.detail.split(',')[0], gate(cfg0, at(xmas)())?.detail.split(',')[0], gate(cfg0, at(T.open + 5n * 3600n)())?.why,
    gate(simCfg({ killSwitch: join(asFile, 'agent.disabled') }), OPEN())?.why,
  ], [null, 'WEEKEND', 'HOLIDAY', 'MARKET_CLOSED', 'KILL_SWITCH']);

  // runAgent: the gate ends a run before the lock and any chain read; every send run leaves one run log line.
  const sc = await scenario({ pays: pays() });
  const c = counting(sc.sim.io);
  const kcfg = simCfg();
  const lockPath = join(TMP, 'k.lock');
  const lines = [];
  const runA = (cfg, mode, now) => runAgent({ cfg, mode, io: c.io, account: sc.agentAcct, vault: sc.vault, lockPath, log: (x) => lines.push(x), now });
  const runs = () => (existsSync(kcfg.runLog) ? readFileSync(kcfg.runLog, 'utf8').trim().split('\n').map((x) => JSON.parse(x)) : []);
  const evCount = () => (existsSync(EV_DIR) ? readdirSync(EV_DIR).length : 0);
  const ev0 = evCount();
  let code = await runA(kcfg, SEND, at(T.saturday));
  eq(g, 'send run on a Saturday: exit 0, no chain call, nothing signed, no evidence file; one run log line (mode 600) skip MARKET_CLOSED, printed too', [code, c.calls, sc.sim.stats.signed, evCount() - ev0, runs().map((x) => [x.decision, x.why, x.code]), modeOf(kcfg.runLog), /^send \| .* \| skip MARKET_CLOSED: WEEKEND/.test(lines.at(-1))],
    [0, [], 0, 0, [['skip', 'MARKET_CLOSED', 0]], 0o600, true]);
  writeFileSync(kcfg.killSwitch, '');
  code = await runA(kcfg, SEND, OPEN);
  eq(g, 'kill switch file there, market open: exit 0, no chain call, nothing signed; run log line skip KILL_SWITCH', [code, c.calls, sc.sim.stats.signed, runs().at(-1)?.why], [0, [], 0, 'KILL_SWITCH']);
  code = await runA(kcfg, DRY, OPEN);
  eq(g, 'dry-run with the kill switch on: the same gate (exit 0, no chain call), and dry-run adds no run log line', [code, c.calls, runs().length, lines.at(-1).startsWith(`${DRY_RUN_LABEL} | `)], [0, [], 2, true]);
  rmSync(kcfg.killSwitch);
  const hold = acquireLock(lockPath);
  code = await runA(kcfg, SEND, OPEN);
  hold.release();
  eq(g, 'lock held by another instance: exit 2, nothing read; run log line refused LOCK_HELD', [code, c.calls, runs().at(-1)?.decision, runs().at(-1)?.why], [2, [], 'refused', 'LOCK_HELD']);
  code = await runA(kcfg, SEND, OPEN);
  const last = runs().at(-1);
  eq(g, 'send run, market open: the cycle runs under the lock; run log line "sent" with the 4 hashes (allocate + 3 buys), lock released', [code, last?.decision, last?.tx?.length, last?.tx?.every((h) => /^0x[0-9a-f]{64}$/.test(h)), sc.sim.stats.sendRaw, existsSync(lockPath), runs().length],
    [0, 'sent', 4, true, 4, false, 4]);

  // Nothing to do.
  const empty = await scenario({});
  const e = counting(empty.sim.io);
  let r = await runCycle({ cfg: simCfg(), mode: SEND, io: e.io, account: empty.agentAcct, vault: empty.vault, now: OPEN });
  eq(g, 'nothing to do (no inflow, budget $0 < $0.50): exit 0, skip NO_INFLOW_BUDGET_UNDER_MINIMUM, no buy judged, nothing signed, no evidence file', [r.code, r.ev.idle?.why, r.ev.buys.length, empty.sim.stats.signed, r.ev.file ?? null, summaryOf(r.ev).decision],
    [0, 'NO_INFLOW_BUDGET_UNDER_MINIMUM', 0, 0, null, 'skip']);

  // Daily cap.
  const cs = await scenario({ pays: pays() });
  const ccfg = simCfg({ maxTxPerDay: 1 });
  r = await cycle(cs, ccfg, SEND, { now: OPEN });
  eq(g, 'daily cap 1: the allocate is sent, the first buy is skipped DAILY_TX_CAP and the cycle ends there (exit 0)', [r.code, r.ev.allocate?.decision, steps(r.ev), cs.sim.stats.sendRaw], [0, 'sent', [['skip', 'DAILY_TX_CAP']], 1]);
  const cc = counting(cs.sim.io);
  r = await runCycle({ cfg: ccfg, mode: SEND, io: cc.io, account: cs.agentAcct, vault: cs.vault, now: OPEN });
  eq(g, 'same UTC day, cap reached: exit 0, skip DAILY_TX_CAP from the journal alone (no chain call), no evidence file', [r.code, r.ev.idle?.why, r.ev.idle?.sentToday, cc.calls, r.ev.file ?? null], [0, 'DAILY_TX_CAP', 1, [], null]);
  r = await cycle(cs, simCfg({ journal: ccfg.journal, maxTxPerDay: 3 }), SEND, { now: OPEN });
  eq(g, 'cap 3 on that journal: no inflow but $6.80 budget left (not idle) -> 2 buys sent, the third skipped DAILY_TX_CAP', [r.code, r.ev.idle ?? null, r.ev.allocate, steps(r.ev), cs.sim.stats.sendRaw],
    [0, null, null, [['sent', null], ['sent', null], ['skip', 'DAILY_TX_CAP']], 3]);
  const ds = await scenario({ pays: pays() });
  r = await cycle(ds, simCfg({ maxTxPerDay: 2 }), DRY, { now: OPEN });
  eq(g, 'dry-run, cap 2: planned calls count toward the cap -> allocate and buy 1 planned, buy 2 skipped DAILY_TX_CAP', [r.code, r.ev.allocate?.decision, steps(r.ev)], [0, 'planned', [['planned', null], ['skip', 'DAILY_TX_CAP']]]);

  // ETH floor.
  const es = await scenario({ pays: pays() });
  const fcfg = simCfg();
  es.sim.f.balance = fcfg.minAgentEthWei - 1n;
  r = await cycle(es, fcfg, SEND, { now: OPEN });
  eq(g, 'agent ETH 1 wei under the 0.0002 floor: stop AGENT_ETH_UNDER_FLOOR (exit 1) before the vault is read, nothing signed', [r.code, r.ev.stopped?.why, r.ev.state, es.sim.stats.signed, summaryOf(r.ev).decision], [1, 'AGENT_ETH_UNDER_FLOOR', null, 0, 'stopped']);
  es.sim.f.balance = fcfg.minAgentEthWei;
  r = await cycle(es, fcfg, DRY, { now: OPEN });
  eq(g, 'agent ETH exactly at the floor: the cycle goes on (allocate planned)', [r.code, r.ev.stopped, r.ev.allocate?.decision], [0, null, 'planned']);

  // Kill switch checked again right before each transaction.
  const as = await scenario({ pays: pays() });
  const acfg = simCfg();
  writeFileSync(acfg.killSwitch, '');
  r = await cycle(as, acfg, SEND, { now: OPEN });
  eq(g, 'kill switch on when the allocate is ready to sign: allocate skipped KILL_SWITCH, nothing signed, exit 0', [r.code, r.ev.allocate?.decision, r.ev.allocate?.why, as.sim.stats.signed], [0, 'skip', 'KILL_SWITCH', 0]);
  const ms = await scenario({ pays: pays() });
  const mcfg = simCfg();
  ms.sim.f.onBroadcast = () => writeFileSync(mcfg.killSwitch, '');
  r = await cycle(ms, mcfg, SEND, { now: OPEN });
  eq(g, 'kill switch turned on while the allocate is in flight: the allocate lands, the first buy is skipped KILL_SWITCH, the cycle ends (exit 0)', [r.code, r.ev.allocate?.decision, steps(r.ev), ms.sim.stats.sendRaw], [0, 'sent', [['skip', 'KILL_SWITCH']], 1]);

  // Hermes timer A1: dust and the allocate cap.
  const ja = { pending: [{ kind: 'allocate', sentAt: mid + 5 }], done: [{ kind: 'allocate', status: 'reverted', sentAt: mid + 60 }, { kind: 'allocate', status: 'dropped', sentAt: mid + 80 }, { kind: 'allocate', status: 'success', sentAt: mid - 1 }, { kind: 'buy', status: 'success', sentAt: mid + 70 }] };
  eq(g, 'allocatesToday (A1): allocates of this UTC day, open, reverted and dropped included, buys not, 23:59:59 the day before not; the next UTC day starts at 0', [allocatesToday(ja, mid + 7200), allocatesToday(ja, mid + 86_400)], [3, 0]);
  const dust = await scenario({ pays: [{ acct: privateKeyToAccount(generatePrivateKey()), value: 1n }] });
  const dc = counting(dust.sim.io);
  const dcfg = simCfg();
  const dlines = [];
  const ev1 = evCount();
  code = await runAgent({ cfg: dcfg, mode: SEND, io: dc.io, account: dust.agentAcct, vault: dust.vault, lockPath: join(TMP, 'k-dust.lock'), log: (x) => dlines.push(x), now: OPEN });
  const dl = (readOr(dcfg.runLog) ?? '').split('\n').filter(Boolean).map((x) => JSON.parse(x));
  eq(g, 'A1 dust: 1 unit of USDC in by x402, budget $0 -> exit 0, skip INFLOW_UNDER_MIN_ALLOCATE, no log scan, nothing signed, no evidence file, one run log line', [code, dl.map((x) => [x.decision, x.why]), dc.calls.includes('logs'), dust.sim.stats.signed, evCount() - ev1, /\| skip INFLOW_UNDER_MIN_ALLOCATE \(inflow \$0\.000001 under minAllocateUsd/.test(dlines[0])],
    [0, [['skip', 'INFLOW_UNDER_MIN_ALLOCATE']], false, 0, 0, true]);
  const ten = await scenario({ pays: [{ acct: privateKeyToAccount(generatePrivateKey()), value: 100_000n }] });
  r = await cycle(ten, simCfg(), DRY, { now: OPEN });
  eq(g, 'A1: exactly $0.10 in -> allocate planned with that inflow and its one ref', [r.code, r.ev.allocate?.decision, r.ev.allocate?.inflow, r.ev.allocate?.refs.length], [0, 'planned', 100_000n, 1]);
  const db = await scenario({ pays: pays() });
  const dbcfg = simCfg({ maxTxPerDay: 1 });
  await cycle(db, dbcfg, SEND, { now: OPEN }); // the allocate only (cap 1): $6.80 budget
  await db.sim.pay([{ acct: privateKeyToAccount(generatePrivateKey()), value: 1n }]);
  r = await cycle(db, simCfg({ journal: dbcfg.journal }), SEND, { now: OPEN });
  eq(g, 'A1 dust with $6.80 budget allocated: no allocate (skip INFLOW_UNDER_MIN_ALLOCATE), the 3 buys sent from that budget; one Allocated on chain, the dust still unallocated', [r.code, r.ev.allocate?.decision, r.ev.allocate?.why, steps(r.ev), (await db.sim.events('Allocated')).length, r.ev.state?.balance - r.ev.state?.recorded],
    [0, 'skip', 'INFLOW_UNDER_MIN_ALLOCATE', [['sent', null], ['sent', null], ['sent', null]], 1, 1n]);
  const a3 = await scenario({ pays: pays() });
  const a3cfg = simCfg({ maxTxPerDay: 50 });
  const oneUsd = () => [{ acct: privateKeyToAccount(generatePrivateKey()), value: 1_000_000n }];
  await cycle(a3, a3cfg, SEND, { now: OPEN }); // allocate 1 and buys
  await a3.sim.pay(oneUsd());
  await cycle(a3, a3cfg, SEND, { now: OPEN }); // allocate 2 and buys
  await a3.sim.pay(oneUsd());
  const sent0 = a3.sim.stats.sendRaw;
  const a3c = counting(a3.sim.io);
  r = await runCycle({ cfg: a3cfg, mode: SEND, io: a3c.io, account: a3.agentAcct, vault: a3.vault, now: OPEN });
  eq(g, 'A1 allocate cap 2: the third inflow of the UTC day is not allocated (skip ALLOCATE_DAILY_CAP, no log scan), the buys go on from the allocated budget; 2 Allocated on chain', [r.code, r.ev.allocate?.decision, r.ev.allocate?.why, r.ev.allocate?.inflow, a3c.calls.includes('logs'), steps(r.ev).map((x) => x[0]), (await a3.sim.events('Allocated')).length, a3.sim.stats.sendRaw - sent0],
    [0, 'skip', 'ALLOCATE_DAILY_CAP', 1_000_000n, false, ['sent', 'sent', 'sent'], 2, 3]);

  // Hermes timer A2: a call that reverted today is not sent again today.
  const VA = TOKENS[2].token; // two addresses standing in for the vault
  const VB = TOKENS[1].token;
  const D1 = encodeFunctionData({ abi: vaultAgentAbi, functionName: 'buy', args: [TOKENS[0].token, USD] });
  const D2 = encodeFunctionData({ abi: vaultAgentAbi, functionName: 'buy', args: [TOKENS[1].token, USD] });
  const rev = (o = {}) => ({ pending: [], done: [{ kind: 'buy', to: VA, dataHash: keccak256(D1), status: 'reverted', sentAt: mid + 60, ...o }] });
  eq(g, 'revertedToday (A2): only a reverted entry of this UTC day with the same kind, to and calldata', [
    revertedToday(rev(), mid + 7200, 'buy', VA, D1), revertedToday(rev({ status: 'success' }), mid + 7200, 'buy', VA, D1),
    revertedToday(rev({ sentAt: mid - 1 }), mid + 7200, 'buy', VA, D1), revertedToday(rev(), mid + 7200, 'buy', VA, D2),
    revertedToday(rev(), mid + 7200, 'buy', VB, D1), revertedToday(rev({ kind: 'allocate' }), mid + 7200, 'buy', VA, D1),
  ], [true, false, false, false, false, false]);
  const ar = await scenario({ pays: pays() });
  const arcfg = simCfg();
  const planned = await cycle(ar, arcfg, DRY, { now: OPEN });
  const arData = encodeFunctionData({ abi: vaultAgentAbi, functionName: 'allocate', args: [(planned.ev.allocate?.refs ?? []).map(({ authorizer, nonce, amount }) => ({ authorizer, nonce, amount }))] });
  writeFileSync(arcfg.journal, chain.toJson({ version: 1, agent: ar.agentAcct.address, chainId: MAINNET, pending: [], done: [
    { hash: keccak256(toHex('a reverted allocate')), nonce: 0, kind: 'allocate', to: ar.vault, dataHash: keccak256(arData), sentAt: Number(T.open) - 60, status: 'reverted', reason: 'Deviation' }] }, 2));
  r = await cycle(ar, arcfg, SEND, { now: OPEN });
  eq(g, 'A2: the same allocate reverted earlier this UTC day -> skip SKIP_REVERTED_TODAY before its simulation, nothing signed, the cycle goes on to the buys (budget $0: skipped), exit 0', [r.code, r.ev.allocate?.decision, r.ev.allocate?.why, r.ev.allocate?.simulated ?? null, ar.sim.stats.signed, r.ev.buys.length],
    [0, 'skip', 'SKIP_REVERTED_TODAY', null, 0, 3]);

  // Dust floods: at most MAX_REFS refs per allocate, the largest; a failed allocate never blocks the buys.
  const R = (amount) => ({ amount });
  const p200 = pickRefs(Array.from({ length: 200 }, () => R(5n)));
  const mixed = Array.from({ length: 201 }, (_, i) => R(i === 50 ? 1n : 1_000n));
  const p201 = pickRefs(mixed);
  const tie = pickRefs(Array.from({ length: 202 }, (_, i) => ({ amount: 5n, i })));
  const big = pickRefs([...Array.from({ length: 250 }, (_, i) => ({ amount: 1n, i })), { amount: 1_000_000n, i: 250 }]);
  eq(g, 'pickRefs: 200 refs kept as they are; 201 -> the 200 largest in chain order, the smallest left out; ties keep the earlier payment; 250 dust + $1 -> the first 199 dust and the $1, in chain order ($1 last)', [
    p200.refs.length, p200.leftOut, p201.refs.length, p201.refs.includes(mixed[50]), p201.refs.every((r, i, a) => i === 0 || mixed.indexOf(a[i - 1]) < mixed.indexOf(r)), p201.leftOut,
    tie.refs.at(-1).i, tie.leftOut?.refs, big.refs.some((r) => r.amount === 1_000_000n), big.refs.map((r) => r.i).join() === [...Array(199).keys(), 250].join(), big.leftOut, MAX_REFS,
  ], [200, null, 200, false, true, { refs: 1, units: 1n }, 199, 2, true, true, { refs: 51, units: 51n }, 200]);
  const fill = (n, value) => Array.from({ length: n }, () => ({ acct: privateKeyToAccount(generatePrivateKey()), value }));
  const flood = await scenario({ pays: [...fill(250, 10_000n), ...fill(1, 1_000_000n)] });
  const fcfg2 = simCfg();
  const flines = [];
  code = await runAgent({ cfg: fcfg2, mode: SEND, io: flood.sim.io, account: flood.agentAcct, vault: flood.vault, lockPath: join(TMP, 'k-flood.lock'), log: (x) => flines.push(x), now: OPEN });
  const fl = (readOr(fcfg2.runLog) ?? '').split('\n').filter(Boolean).map((x) => JSON.parse(x)).at(-1);
  const fpath = flines[0]?.match(/\nevidence (\S+)/)?.[1] ?? null;
  const fev = JSON.parse((fpath && readOr(fpath.startsWith('/') ? fpath : `${ROOT}${fpath}`)) ?? 'null');
  const landedAl = await flood.sim.events('Allocated');
  eq(g, 'REFS_TRUNCATED: 250 x402 payments of $0.01 + one $1 payment -> allocate sent with the 200 largest refs ($1 included) and the whole inflow; 51 refs ($0.51) left unattributed, in the run log and the evidence', [
    code, landedAl.length, landedAl[0]?.args.refs.length, landedAl[0]?.args.refs.some((x) => x.amount === 1_000_000n), landedAl[0]?.args.inflow,
    fl?.why?.split(' ').includes('REFS_TRUNCATED'), fl?.allocate, fev?.allocate?.truncated?.refsLeftOut ?? null, fev?.allocate?.truncated?.usdLeftOut ?? null,
  ], [0, 1, 200, true, 3_500_000n, true, { decision: 'sent', why: null, refs: 200, refsLeftOut: 51, usdLeftOut: '0.51' }, 51, '0.51']);
  info.refsFlood = { gas: fev?.allocate?.gas ?? null, gasUsed: fev?.allocate?.simulated?.gasUsed ?? null, cap: ALLOCATE_GAS_CAP };
  const r201 = await scenario({ pays: [...fill(200, 20_000n), ...fill(1, 10_000n)] });
  r = await cycle(r201, simCfg(), DRY, { now: OPEN });
  eq(g, 'REFS_TRUNCATED at 201 refs exactly (200 x $0.02, 1 x $0.01): allocate simulated and planned with 200 refs, the $0.01 one left out', [r.code, r.ev.allocate?.decision, r.ev.allocate?.refs.length, r.ev.allocate?.simulated?.ok, r.ev.allocate?.truncated?.refsLeftOut, r.ev.allocate?.truncated?.unitsLeftOut],
    [0, 'planned', 200, true, 1, 10_000n]);
  info.refs201 = { gas: r.ev.allocate?.gas ?? null, gasUsed: r.ev.allocate?.simulated?.gasUsed ?? null, why: r.ev.allocate?.why ?? null };

  // Ref floor: a transfer under $0.01 is dust: no ref, no AuthorizationUsed lookup, not counted toward minAllocateUsd.
  const authorizersAsked = (io, into) => new Proxy(io, { get: (t, k) => (k === 'logs' ? async (q) => { if (q.eventName === 'AuthorizationUsed') into.push([q.args.authorizer].flat().length); return t.logs(q); } : t[k]) });
  const dz = await scenario({ pays: [...fill(300, 1n), ...fill(10, 10_000n)] });
  const dcfg2 = simCfg();
  const dzlines = [];
  const asked = [];
  code = await runAgent({ cfg: dcfg2, mode: SEND, io: authorizersAsked(dz.sim.io, asked), account: dz.agentAcct, vault: dz.vault, lockPath: join(TMP, 'k-dustfloor.lock'), log: (x) => dzlines.push(x), now: OPEN });
  const drun = (readOr(dcfg2.runLog) ?? '').split('\n').filter(Boolean).map((x) => JSON.parse(x)).at(-1);
  const dAl = await dz.sim.events('Allocated');
  eq(g, 'DUST_IGNORED: 300 transfers of 1 unit + 10 x402 payments of $0.01 -> allocate sent with the 10 refs of $0.01 and the whole inflow ($0.1003); the 300 dust payers never asked about; run log: 300 dust, $0.0003', [
    code, dAl.length, dAl[0]?.args.refs.map((x) => x.amount).join(), dAl[0]?.args.inflow, asked, drun?.why?.split(' ').includes('DUST_IGNORED'), drun?.allocate,
  ], [0, 1, Array(10).fill('10000').join(), 100_300n, [10], true, { decision: 'sent', why: null, refs: 10, dustIgnored: 300, dustUsd: '0.0003' }]);
  const edge = await scenario({ pays: [...fill(1, 100_000n), ...fill(1, 10_000n), ...fill(1, 9_900n)] });
  r = await cycle(edge, simCfg(), DRY, { now: OPEN });
  eq(g, 'ref floor edge: $0.10 + exactly $0.01 + $0.0099 -> allocate planned with the $0.10 and the $0.01 refs; the $0.0099 is dust (1 transfer, 9900 units), counted inflow $0.11', [
    r.code, r.ev.allocate?.decision, (r.ev.allocate?.refs ?? []).map((x) => x.amount), r.ev.allocate?.dust?.transfers ?? null, r.ev.allocate?.dust?.units ?? null, r.ev.allocate?.counted, r.ev.allocate?.inflow,
  ], [0, 'planned', [100_000n, 10_000n], 1, 9_900n, 110_000n, 119_900n]);
  const under = () => [...fill(9, 10_000n), ...fill(2, 9_900n)];
  const uz = await scenario({ pays: under() });
  const ucfg = simCfg();
  const ulines = [];
  code = await runAgent({ cfg: ucfg, mode: SEND, io: uz.sim.io, account: uz.agentAcct, vault: uz.vault, lockPath: join(TMP, 'k-under.lock'), log: (x) => ulines.push(x), now: OPEN });
  const urun = (readOr(ucfg.runLog) ?? '').split('\n').filter(Boolean).map((x) => JSON.parse(x)).at(-1);
  eq(g, 'dust does not count toward minAllocateUsd: 9 x $0.01 + 2 x $0.0099 = $0.1098 on the vault, $0.09 without dust -> no allocate; budget $0 -> idle INFLOW_UNDER_MIN_ALLOCATE, no evidence file, run log carries 2 dust / $0.0198', [
    code, (await uz.sim.events('Allocated')).length, uz.sim.stats.sendRaw, /\nevidence /.test(ulines[0] ?? ''), urun?.decision, urun?.why, urun?.allocate, /\$0\.1098 \(\$0\.09 without dust\) under minAllocateUsd, DUST_IGNORED 2 transfers \$0\.0198/.test(ulines[0] ?? ''),
  ], [0, 0, 0, false, 'skip', 'INFLOW_UNDER_MIN_ALLOCATE', { decision: 'skip', why: 'INFLOW_UNDER_MIN_ALLOCATE', refs: 9, dustIgnored: 2, dustUsd: '0.0198' }, true]);

  // An allocate that fails leaves the buys to the budget already allocated.
  const withBudget = async (more = oneUsd()) => {
    const sc2 = await scenario({ pays: pays() });
    const cfg2 = simCfg({ maxTxPerDay: 1 });
    await cycle(sc2, cfg2, SEND, { now: OPEN }); // the allocate only (cap 1): $6.80 budget
    await sc2.sim.pay(more);
    return { sc2, cfg2: simCfg({ journal: cfg2.journal }) };
  };
  const ub = await withBudget(under());
  r = await cycle(ub.sc2, ub.cfg2, SEND, { now: OPEN });
  eq(g, 'the same $0.09 + dust with $6.80 budget left -> allocate skipped INFLOW_UNDER_MIN_ALLOCATE, the 3 buys still sent, still 1 Allocated', [r.code, r.ev.idle ?? null, r.ev.allocate?.decision, r.ev.allocate?.why, steps(r.ev).map((x) => x[0]), (await ub.sc2.sim.events('Allocated')).length],
    [0, null, 'skip', 'INFLOW_UNDER_MIN_ALLOCATE', ['sent', 'sent', 'sent'], 1]);
  let wb = await withBudget();
  wb.sc2.sim.f.tamperAllocated = true;
  r = await cycle(wb.sc2, wb.cfg2, SEND, { now: OPEN });
  eq(g, 'allocate fails (simulated Allocated does not match) -> allocate failed, the 3 buys sent from the budget already allocated, exit 0', [r.code, r.ev.allocate?.decision, r.ev.allocate?.why, steps(r.ev), (await wb.sc2.sim.events('Allocated')).length],
    [0, 'failed', 'ALLOCATE_SIM_MISMATCH', [['sent', null], ['sent', null], ['sent', null]], 1]);
  wb = await withBudget();
  const downLogs = new Proxy(wb.sc2.sim.io, { get: (t, k) => (k === 'logs' ? async () => { throw new Error(`HTTP request failed.\n\nURL: ${FAKE_RPC}\nDetails: too many topics`); } : t[k]) });
  r = await runCycle({ cfg: wb.cfg2, mode: SEND, io: downLogs, account: wb.sc2.agentAcct, vault: wb.sc2.vault, now: OPEN });
  eq(g, 'the log scan of the allocate fails (RPC error) -> allocate failed ALLOCATE_UNAVAILABLE (detail redacted), the 3 buys still sent, exit 0', [r.code, r.ev.allocate?.decision, r.ev.allocate?.why, /FAKEKEY|127\.0\.0\.1:9/.test(r.ev.allocate?.detail ?? ''), (r.ev.allocate?.detail ?? '').includes('[url]'), steps(r.ev).map((x) => x[0])],
    [0, 'failed', 'ALLOCATE_UNAVAILABLE', false, true, ['sent', 'sent', 'sent']]);
  wb = await withBudget();
  wb.sc2.sim.f.allocateGasTimes = 1_000n;
  r = await cycle(wb.sc2, wb.cfg2, SEND, { now: OPEN });
  eq(g, 'the allocate simulates over ALLOCATE_GAS_CAP -> allocate failed ALLOCATE_GAS_HIGH, nothing signed for it, the 3 buys still sent, exit 0', [r.code, r.ev.allocate?.decision, r.ev.allocate?.why, (r.ev.allocate?.gas ?? 0n) > ALLOCATE_GAS_CAP, steps(r.ev).map((x) => x[0]), journalOf(wb.cfg2).done.filter((e) => e.kind === 'allocate').length],
    [0, 'failed', 'ALLOCATE_GAS_HIGH', true, ['sent', 'sent', 'sent'], 1]);
  const of = await scenario({ pays: pays() });
  of.sim.f.queue.push('ownerfirst');
  const ocfg2 = simCfg();
  r = await cycle(of, ocfg2, SEND, { now: OPEN });
  eq(g, 'the allocate reverts on chain (the owner allocated the same refs first: AlreadyClaimed) -> allocate failed TX_REVERTED, the buys go on from the budget the owner allocated, exit 0', [r.code, r.ev.allocate?.decision, r.ev.allocate?.why, r.ev.allocate?.reason, steps(r.ev).map((x) => x[0]), journalOf(ocfg2).done.map((e) => [e.kind, e.status])],
    [0, 'failed', 'TX_REVERTED', 'AlreadyClaimed', ['sent', 'sent', 'sent'], [['allocate', 'reverted'], ['buy', 'success'], ['buy', 'success'], ['buy', 'success']]]);
  eq(g, 'after the reverted allocate the buys read state at or after its block (minBlock), as after a landed one', [typeof r.ev.allocate?.tx?.block, of.sim.stats.minBlocks.at(1) === r.ev.allocate?.tx?.block && r.ev.allocate?.tx?.block > 0n], ['bigint', true]);

  // The unit files in deploy/ (installed by the builder).
  const unit = readFileSync(`${ROOT}deploy/stocksmaxxing-agent.service`, 'utf8').split('\n');
  const timer = readFileSync(`${ROOT}deploy/stocksmaxxing-agent.timer`, 'utf8').split('\n');
  eq(g, 'units: oneshot as root in the project (the journal and lock of manual runs), one --send --mainnet cycle, root-only env file with the CDP keys unset, IPv4 first, only state/ and evidence/agent/ writable; timer every 15 min, Persistent=false', [
    ...['Type=oneshot', 'User=root', 'WorkingDirectory=/root/stocksmaxxing', 'ExecStart=/usr/bin/node /root/stocksmaxxing/agent.mjs config/agent.base.json --send --mainnet',
      'EnvironmentFile=/etc/stocksmaxxing/server.env', 'UnsetEnvironment=CDP_API_KEY_ID CDP_API_KEY_SECRET', 'Environment=NODE_OPTIONS=--dns-result-order=ipv4first',
      'ProtectSystem=strict', 'ReadWritePaths=/root/stocksmaxxing/state /root/stocksmaxxing/evidence/agent'].map((l) => unit.includes(l)),
    ...['OnCalendar=*-*-* *:00/15:00', 'Persistent=false', 'Unit=stocksmaxxing-agent.service'].map((l) => timer.includes(l)),
  ], Array(12).fill(true));
}

// ------------------------------------------------------------------ H CLI and live Sepolia (read only)

function cli(args, env = {}) {
  const r = spawnSync(process.execPath, [`${ROOT}agent.mjs`, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 120_000, env: { ...process.env, NODE_OPTIONS: '--dns-result-order=ipv4first', ...env } });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  printed.push(out);
  return { code: r.status, out };
}

async function cliAndSepolia() {
  const g = 'H CLI';
  // The refusal runs get an invalid testnet key in their environment: even with a broken guard they could not sign.
  const NOKEY = { TESTNET_PRIVATE_KEY: 'not-a-key' };
  let r = cli([]);
  eq(g, 'no config -> refused, usage (exit 2)', [r.code, /usage/.test(r.out)], [2, true]);
  r = cli([SEPOLIA_CFG, '--send'], NOKEY);
  eq(g, 'Sepolia config --send -> refused (exit 2) before any key or RPC', [r.code, /--send needs --mainnet/.test(r.out)], [2, true]);
  r = cli([SEPOLIA_CFG, '--send', '--mainnet'], NOKEY);
  eq(g, 'Sepolia config --send --mainnet -> refused (exit 2)', [r.code, /--mainnet with a chain 84532/.test(r.out)], [2, true]);
  r = cli([SEPOLIA_CFG, '--every', '5'], NOKEY);
  eq(g, '--every 5 -> refused (exit 2)', [r.code, /at least 60/.test(r.out)], [2, true]);
  // The mainnet vault is live since 9 Dec 2026 (e139c18): the refusal runs use a copy of the mainnet configs whose
  // deploy record is missing, so this suite never runs the agent on mainnet, not even a dry-run.
  const serverCopy = join(CFG_DIR, 'server.base.no-deployment.json');
  writeFileSync(serverCopy, JSON.stringify({ ...configOf('config/server.base.json'), deployment: join(CFG_DIR, 'no-deployment.json') }));
  const mainnetCopy = join(CFG_DIR, 'agent.base.no-deployment.json');
  writeFileSync(mainnetCopy, JSON.stringify({ ...configOf(MAINNET_CFG), server: serverCopy, evidenceDir: EV_DIR, journal: join(TMP, 'journal-no-deployment.json') }));
  r = cli([mainnetCopy]);
  eq(g, 'mainnet config (a copy with no deploy record), dry-run: the real agent key loads, then refused (exit 2) before any cycle', [r.code, /belum dideploy/.test(r.out)], [2, true]);
  r = cli([mainnetCopy], { AGENT_PRIVATE_KEY: throwaway('a wrong agent key given to the CLI') });
  eq(g, 'mainnet config with a key that is not the agent in the environment -> refused, names the address only', [r.code, /not the key of agent 0x66e2311EB58a1C12189DF9fD2EFb5b3452F80AEd/.test(r.out)], [2, true]);

  // Live Base Sepolia, dry-run, in process: the real liveIo (log scan in chunks, head - 3) against the real vault.
  const scfg = loadAgentConfig(SEPOLIA_CFG);
  const vault = SEPOLIA_VAULT;
  if (existsSync(`${ROOT}${scfg.server.deployment}`)) eq('H Sepolia', 'the pinned Sepolia vault is the one in the deploy record', vaultFromDeployment(scfg.server), SEPOLIA_VAULT);
  const spub = chain.client(scfg.server.rpc, scfg.server.chainId);
  const agentAddr = scfg.agent.address;
  const n0 = await Promise.all([spub.getTransactionCount({ address: agentAddr }), spub.getTransactionCount({ address: agentAddr, blockTag: 'pending' })]);
  // minAllocate $0.01: the vault holds the $0.01 T10 payment, under the default $0.10 (Hermes timer A1); this run keeps the
  // live log scan and allocate simulation covered.
  const cfg = { ...scfg, evidenceDir: EV_DIR, journal: join(TMP, 'journal-sepolia.json'), minAllocate: 10_000n };
  const sio = liveIo(spub, scfg.server.chainId, { cross: chain.client(scfg.crossRpc, scfg.server.chainId) });
  const live = await runCycle({ cfg, mode: DRY, io: sio, account: { address: agentAddr }, vault });
  const n1 = await Promise.all([spub.getTransactionCount({ address: agentAddr }), spub.getTransactionCount({ address: agentAddr, blockTag: 'pending' })]);
  const a = live.ev.allocate;
  info.sepolia = { vault, block: live.ev.state?.block, inflow: a?.inflow ?? 0n, refs: a?.refs?.map((x) => x.tx), buys: decisions(live.ev), cross: live.ev.cross, stopped: live.ev.stopped };
  record('H Sepolia', 'live Sepolia dry-run (read only): cycle completes, nothing sent, agent nonce unchanged (latest and pending), no journal written',
    live.code === 0 && live.ev.sent.length === 0 && show(n0) === show(n1) && !existsSync(cfg.journal), `code ${live.code}, nonce ${show(n0)} -> ${show(n1)}, stopped ${show(live.ev.stopped)}`);
  record('H Sepolia', 'live Sepolia: the second RPC (another provider) agrees on the block hash and the vault state at the pinned block (Hermes #4)',
    live.ev.cross.length > 0 && live.ev.cross.every((x) => x.ok), show(live.ev.cross));
  if (a) {
    record('H Sepolia', 'live Sepolia: every planned ref is a real AuthorizationUsed + Transfer to the vault; refs = inflow when no plain transfer', a.transfersIn === a.inflow && a.refs.every((x) => /^0x[0-9a-f]{64}$/.test(x.tx)) && a.simulated?.ok === true,
      `inflow ${a.inflow}, refs ${a.refs.length} (${a.refs.map((x) => x.tx.slice(0, 10)).join(', ')}), T10 payment ${a.refs.some((x) => x.tx === SEPOLIA_PAID_TX) ? 'found' : 'not in this window (already allocated?)'}`);
  } else {
    record('H Sepolia', 'live Sepolia: no inflow to allocate (already allocated)', live.ev.state?.balance === live.ev.state?.recorded, show(live.ev.state));
  }

  // The full CLI path with the testnet key file, dry-run. The mutation runner's copy has no .env: then it is skipped.
  if (existsSync(`${ROOT}.env`)) {
    const tcfg = join(CFG_DIR, 'agent.sepolia.json');
    writeFileSync(tcfg, JSON.stringify({ ...configOf(SEPOLIA_CFG), evidenceDir: EV_DIR, journal: join(TMP, 'journal-cli.json') }));
    const c0 = await Promise.all([spub.getTransactionCount({ address: agentAddr }), spub.getTransactionCount({ address: agentAddr, blockTag: 'pending' })]);
    r = cli([tcfg]);
    const c1 = await Promise.all([spub.getTransactionCount({ address: agentAddr }), spub.getTransactionCount({ address: agentAddr, blockTag: 'pending' })]);
    record(g, 'CLI dry-run on live Sepolia with the testnet key from .env: exit 0, one summary line labelled "dry-run, belum on-chain", agent nonce unchanged, no journal, no lock', r.code === 0 && /^dry-run, belum on-chain \| base-sepolia vault /m.test(r.out) && show(c0) === show(c1) && !existsSync(join(TMP, 'journal-cli.json')) && !(existsSync(`${ROOT}state`) && readdirSync(`${ROOT}state`).some((x) => /\.lock$/.test(x))), `${r.out.split('\n')[0].slice(0, 140)} | nonce ${show(c0)} -> ${show(c1)}`);
  } else {
    record(g, 'CLI dry-run on live Sepolia with the testnet key: skipped (no .env in this copy)', true, 'skipped');
  }
}

// ------------------------------------------------------------------ L leaks

function leaks() {
  const files = readdirSync(TMP, { recursive: true }).map((p) => join(TMP, p)).filter((p) => /\.jsonl?$/.test(p));
  const texts = [...printed, ...files.map((p) => readFileSync(p, 'utf8'))].map((t) => t.toLowerCase());
  const found = secrets.filter(([, hex]) => hex && texts.some((t) => t.includes(hex)));
  record('L leaks', `no private key (${secrets.length}: throwaway agent keys, the real agent key, the testnet key) in ${printed.length} printed lines or ${files.length} evidence/journal/run log files`, found.length === 0, found.map(([l]) => l).join(', '));
  const hosts = texts.filter((t) => t.includes('fakekey') || t.includes('127.0.0.1:9') || [RPC_HOST, SEPOLIA_HOST, ...CROSS_HOSTS].some((h) => t.includes(h.toLowerCase())));
  record('L leaks', 'no RPC URL (fake, primary or second RPC) in any output or file', hosts.length === 0, `${hosts.length} hits`);
}

// ------------------------------------------------------------------ main

if (process.argv[2] === '--lock-child') {
  let code = 0;
  try {
    await lockChild(JSON.parse(process.argv[3]));
  } catch (e) {
    console.log(`LOCK-CHILD-HARNESS ${chain.redact(e?.stack ?? e?.message ?? String(e)).slice(0, 600)}`);
    code = 3;
  }
  rmSync(TMP, { recursive: true, force: true });
  rmSync(CFG_DIR, { recursive: true, force: true });
  process.exit(code);
}

try {
  C = compileWithMocks();
  pub = chain.client(RPC, MAINNET);
  T = S.times();
  FIX_HASH = (await pub.getBlock({ blockNumber: FIX })).hash;
  info.fixtureBlock = FIX;
  info.times = T;
  TOKENS = JSON.parse(readFileSync(`${ROOT}config/vault.base.json`, 'utf8')).tokens.slice(0, 3);
  info.tokens = TOKENS.map((t) => t.symbol);
  const [name, version] = await Promise.all(['name', 'version'].map((functionName) => pub.readContract({ address: USDC, abi: usdcAbi, functionName, blockNumber: FIX })));
  usdcDomain = { name, version, chainId: MAINNET, verifyingContract: USDC };

  // Keys that must never be written: throwaway agent keys (added per scenario), the real agent key, the testnet key.
  for (const [label, envFile, name] of [['the real agent key (T10)', '/etc/stocksmaxxing/server.env', 'AGENT_PRIVATE_KEY'], ['the testnet deployer key', `${ROOT}.env`, 'TESTNET_PRIVATE_KEY']]) {
    try {
      const v = chain.readSecret({ envFile, name });
      if (v) secrets.push([label, v.replace(/^0x/, '').toLowerCase()]);
    } catch { /* not present in this copy */ }
  }

  // Feeds calibrated to each pool's $0.50 fill at the fixture block, so a $0.50 buy is GO on a weekday.
  {
    const p = prelude({ owner: S.fresh(), agent: S.fresh(), opex: S.fresh(), time: T.open, answers: TOKENS.map(() => 10n ** 8n) });
    const ctx = chain.context(pub, { block: FIX, prelude: p.blocks });
    const params = await chain.vaultParams(ctx, p.vault);
    CAL = [];
    for (const r of params.routes) {
      const q = await chain.quote(ctx, params, r, USD);
      if (!q.ok || !(q.amountOut > 0n)) harness(`quote for ${r.token} failed at the fixture block`);
      CAL.push((USD * 10n ** BigInt(8 + r.tokenDecimals)) / (q.amountOut * 10n ** 6n));
    }
    info.calibratedAnswers = CAL;
  }

  pure();
  await mainFlow();
  await marketHours();
  await noGo();
  await vaultSaysNo();
  await allocateChecks();
  await sendFaults();
  await sendGuards();
  await rpcFailures();
  await crossChecks();
  await lockTests();
  await guards();
  await cliAndSepolia();
  leaks();
} catch (e) {
  harness(e.stack ?? e.message);
}
finish(results.some((r) => !r.pass) ? 1 : 0);
