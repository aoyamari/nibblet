// agent.mjs (T10): the vault's agent. One cycle:
//   1. journal: every transaction this agent signed without a receipt yet is resolved first, from its receipt, the
//      mempool and the agent's nonce. Anything still unclear stops the cycle: nothing is ever resent blind.
//   2. allocate: when USDC came in since the last allocation (balance > recordedBalance), the payments behind it are
//      read from chain logs (a USDC Transfer to the vault with the payer's AuthorizationUsed right before it in the
//      same transaction, after the last Allocated event, not yet claimed) and passed as refs. allocate(refs) must
//      succeed in eth_simulateV1 from the agent, with Allocated showing that inflow and those refs, before it is sent.
//   3. buy: at most one buy per allowlisted token per cycle. usdIn = min(maxBuyUsd, investment budget left, the
//      token's cap room under the vault's 40% rule), floored to a cent; under the vault minimum -> skipped. A buy is
//      sent only on GO from lib/chain.mjs preflight(): market open (NYSE calendar, block time), feed age, blackout,
//      canonical route, B20 policy, quote deviation, and vault.buy simulated from this agent at the same block
//      (budget, cap, minimum, deviation as the vault itself checks them). NO_GO skips that token.
// Fail-closed: a read that fails, a block that lags, a nonce gap, gas over the cap, too little ETH, a simulation that
// reverts, a receipt that reverts, a transaction whose fate is unknown -> the cycle stops (exit 1), sends nothing more.
//
//   node agent.mjs <agent-config> [--dry-run]            default: plans and simulates, signs and sends nothing
//   node agent.mjs <agent-config> --send --mainnet       sends; only with --mainnet AND a Base mainnet config (8453)
//   add --every <seconds> (>= 60) to repeat cycles; a cycle that stops ends the loop
//
// Dry-run judges each planned buy after the allocate and buys it would have sent (ctx.prelude), so the plan is the one
// a send would follow at that block. Send mode signs locally with an explicit nonce (pending must equal latest),
// gas = simulated gas + 25%, maxFeePerGas under maxFeeGwei, and ETH for gas + 2x the L1 fee; the journal entry is
// written before the broadcast, and the cycle waits for the receipt before the next step.
//
// The key: the agent block of the agent config, else of its server config, loaded by server.mjs agentFrom() (the
// environment, else the root-only env file); never printed or logged, and it must be vault.agent(). Output, the
// evidence (one JSON file per cycle) and the journal carry addresses, hashes and numbers only. Errors go through
// lib/chain.mjs redact (RPC URLs cut to [url]).
//
// Exit: 0 cycle done (possibly nothing to do) | 1 stopped, fail-closed | 2 refused before any chain write
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  encodeFunctionData, getAddress, isAddress, keccak256, parseAbi, parseEventLogs, parseGwei, serializeTransaction, toFunctionSelector,
  formatGwei, getAbiItem, toHex,
} from 'viem';
import * as chain from './lib/chain.mjs';
import { agentFrom, agentMatchesVault, loadConfig, vaultFromDeployment, parseUsd, formatUsd } from './server.mjs';

const ROOT = new URL('.', import.meta.url).pathname;
export const MAINNET = 8453;
const CENT = 10_000n;
const JOURNAL_KEEP = 200;
export const MAX_REFS = 200; // payments per allocate; more -> stop and look (at $0.01 a call that is $2 of fees)
export const ALLOCATE_GAS_CAP = 3_000_000n; // simulated allocate gas x 1.25 must fit
export const CLOSE_MARGIN = 300n; // no buy when the market is closed 5 minutes after the pinned block
let evidenceSeq = 0;
const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F'; // OP Stack predeploy (Base, Base Sepolia)

export const vaultAgentAbi = parseAbi([
  'struct Ref { address authorizer; bytes32 nonce; uint256 amount; }',
  'function allocate(Ref[] refs) returns (uint256 id)',
  'function buy(address token, uint256 usdIn) returns (uint256 received)',
  'function recordedBalance() view returns (uint256)', 'function investTotal() view returns (uint256)',
  'function spentTotal() view returns (uint256)', 'function spent(address) view returns (uint256)',
  'function allocationCount() view returns (uint256)',
  'function claimOf(address authorizer, bytes32 nonce) view returns (uint256 amount, uint256 allocationId)',
  'event Allocated(uint256 indexed id, Ref[] refs, uint256 inflow, uint256 opex, uint256 reserve, uint256 investFrom, uint256 investTo)',
  'event Purchased(address indexed token, uint256 multiplier, uint256 clPrice, uint256 usdIn, uint256 received, uint256 spentFrom, uint256 spentTo)',
]);
export const usdcAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
]);
const oracleAbi = parseAbi(['function getL1Fee(bytes) view returns (uint256)']);
const ERRORS = Object.fromEntries(chain.VAULT_ERRORS.map((n) => [toFunctionSelector(`${n}()`), n]));

/** The vault error name for revert data, or a generic code. */
export function errorName(data) {
  const s = typeof data === 'string' && /^0x[0-9a-fA-F]{8}/.test(data) ? data.slice(0, 10).toLowerCase() : '';
  if (ERRORS[s]) return ERRORS[s];
  if (s === '0x08c379a0') return 'EXTERNAL_REVERT';
  if (s === '0x4e487b71') return 'PANIC';
  return s ? `REVERT_${s}` : 'REVERT_NO_DATA';
}
const revertData = (call) => (call.returnData && call.returnData !== '0x' ? call.returnData : call.error?.data);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const min = (...xs) => xs.reduce((a, b) => (b < a ? b : a));
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && isAddress(a) && isAddress(b) && getAddress(a) === getAddress(b);

// ------------------------------------------------------------------ config and mode

/**
 * An agent config: { server: <server config path>, agent?: { keyVar, address, envFile? }, maxBuyUsd, maxFeeGwei,
 * receiptTimeoutSec, dropAfterSec, evidenceDir, journal, logChunk }. The server config gives network, RPC and the
 * deploy record (the vault); its agent block is used unless this config has its own.
 */
export function loadAgentConfig(path) {
  const file = path.startsWith('/') ? path : `${ROOT}${path}`;
  const a = JSON.parse(readFileSync(file, 'utf8'));
  const bad = (what) => { throw new Error(`agent config ${path}: ${what}`); };
  if (typeof a.server !== 'string') bad('server (the server config path) missing');
  const server = loadConfig(a.server);
  const agent = a.agent ?? server.agent;
  if (!agent || typeof agent.keyVar !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(agent.keyVar) || typeof agent.address !== 'string'
    || !isAddress(agent.address, { strict: false }) || getAddress(agent.address) !== agent.address || (agent.envFile !== undefined && typeof agent.envFile !== 'string')) {
    bad('agent must be { keyVar, address (EIP-55 checksummed), envFile? }, here or in the server config');
  }
  const maxBuy = parseUsd(String(a.maxBuyUsd ?? '0.5'));
  if (maxBuy === null || maxBuy <= 0n || maxBuy % CENT !== 0n) bad('maxBuyUsd must be a positive USD amount in whole cents');
  let maxFeeWei;
  try { maxFeeWei = parseGwei(String(a.maxFeeGwei ?? '0.05')); } catch { bad('maxFeeGwei must be a decimal'); }
  if (!(maxFeeWei > 0n)) bad('maxFeeGwei must be above 0');
  const int = (k, d, lo, hi) => { const v = a[k] ?? d; if (!Number.isInteger(v) || v < lo || v > hi) bad(`${k} must be an integer ${lo}..${hi}`); return v; };
  return {
    path, server, agent, maxBuy, maxFeeWei,
    receiptTimeoutSec: int('receiptTimeoutSec', 120, 1, 900),
    dropAfterSec: int('dropAfterSec', 600, 0, 86_400),
    logChunk: BigInt(int('logChunk', 10_000, 100, 100_000)),
    evidenceDir: a.evidenceDir ?? 'evidence/agent',
    journal: a.journal ?? `state/agent-${server.chainId}.json`,
  };
}

/**
 * Mode from the flags. Default dry-run. --send only together with --mainnet and a Base mainnet config: there is no
 * testnet send path (testnets and simulations use --dry-run or the test chain). Throws on anything else.
 */
export function modeFrom(flags, chainId) {
  const known = new Set(['--dry-run', '--send', '--mainnet', '--every']);
  let every = 0;
  for (let i = 0; i < flags.length; i += 1) {
    if (!known.has(flags[i])) throw new Error(`unknown flag ${flags[i]}`);
    if (flags[i] === '--every') {
      every = Number(flags[i + 1]);
      if (!Number.isInteger(every) || every < 60) throw new Error('--every wants whole seconds, at least 60');
      i += 1;
    }
  }
  const send = flags.includes('--send');
  const mainnetFlag = flags.includes('--mainnet');
  if (send && flags.includes('--dry-run')) throw new Error('--send and --dry-run together');
  if (mainnetFlag && chainId !== MAINNET) throw new Error(`--mainnet with a chain ${chainId} config`);
  if (send && !(mainnetFlag && chainId === MAINNET)) throw new Error('--send needs --mainnet and a Base mainnet config (8453); anything else runs --dry-run');
  return { send, every };
}

// ------------------------------------------------------------------ chain access (live); the tests pass their own

/** Everything a cycle needs from the chain. The tests give runCycle an object of the same shape on a simulated chain. */
export function liveIo(pub, chainId, { pollMs = 2_000 } = {}) {
  const missing = (e) => /not be found|not found/i.test(e?.shortMessage ?? e?.message ?? '');
  return {
    chainId, pollMs,
    /** A context pinned at head - 3, at or after minBlock (waits up to a minute for the RPC to get there). */
    async ctx({ minBlock = 0n, prelude } = {}) {
      for (let i = 0; i < 30; i += 1) {
        const head = await pub.getBlockNumber();
        // tip: the last block whose logs belong to this state (the tests' chain has simulated blocks past ctx.block)
        if (head - 3n >= minBlock) return chain.context(pub, { block: head - 3n, tip: head - 3n, ...(prelude?.length ? { prelude } : {}) });
        await sleep(2_000);
      }
      throw new chain.ChainError('DATA_UNAVAILABLE', `the RPC head did not reach block ${minBlock} + 3`);
    },
    /** Decoded logs of one event, oldest first, read in chunks; any failed chunk throws (no partial answer). */
    async logs({ address, abi, eventName, args, fromBlock, toBlock, chunk = 10_000n }) {
      const event = getAbiItem({ abi, name: eventName });
      const out = [];
      for (let from = fromBlock; from <= toBlock; from += chunk) {
        const to = min(from + chunk - 1n, toBlock);
        out.push(...await pub.getLogs({ address, event, args, fromBlock: from, toBlock: to, strict: true }));
      }
      return out.sort((x, y) => (x.blockNumber === y.blockNumber ? x.logIndex - y.logIndex : (x.blockNumber < y.blockNumber ? -1 : 1)));
    },
    async receipt(hash) {
      try { return await pub.getTransactionReceipt({ hash }); } catch (e) { if (missing(e)) return null; throw e; }
    },
    async tx(hash) {
      try { return await pub.getTransaction({ hash }); } catch (e) { if (missing(e)) return null; throw e; }
    },
    nonce: (address, blockTag) => pub.getTransactionCount({ address, blockTag }),
    balance: (address) => pub.getBalance({ address }),
    async fees() {
      const [blk, f] = await Promise.all([pub.getBlock({ blockTag: 'latest' }), pub.estimateFeesPerGas()]);
      return { baseFeePerGas: blk.baseFeePerGas, maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas };
    },
    l1Fee: (unsigned) => pub.readContract({ address: GAS_PRICE_ORACLE, abi: oracleAbi, functionName: 'getL1Fee', args: [unsigned] }),
    sendRaw: (serializedTransaction) => pub.sendRawTransaction({ serializedTransaction }),
    /** Revert data of a mined, reverted tx: the same call replayed on the block before it (best effort, may be null). */
    async revertData({ from, to, data }, receipt) {
      try {
        await pub.request({ method: 'eth_call', params: [{ from, to, data }, toHex(receipt.blockNumber - 1n)] });
        return null;
      } catch (e) {
        let x = e;
        while (x) { if (typeof x.data === 'string' && x.data.startsWith('0x')) return x.data; x = x.cause; }
        return null;
      }
    },
  };
}

// ------------------------------------------------------------------ journal

/** persist false (dry-run): entries are still resolved from the chain for the report, but the file is never written. */
function loadJournal(path, account, chainId, persist) {
  const file = path.startsWith('/') ? path : `${ROOT}${path}`;
  const empty = { version: 1, agent: account.address, chainId, pending: [], done: [] };
  if (!existsSync(file)) return { file, persist, data: empty };
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (data.version !== 1 || !same(data.agent, account.address) || data.chainId !== chainId || !Array.isArray(data.pending) || !Array.isArray(data.done)) {
    throw new Error(`journal ${path} belongs to another agent or chain, or is malformed`);
  }
  return { file, persist, data };
}
function saveJournal(j) {
  if (!j.persist) return;
  mkdirSync(dirname(j.file), { recursive: true });
  j.data.done = j.data.done.slice(-JOURNAL_KEEP);
  const tmp = `${j.file}.tmp`;
  writeFileSync(tmp, `${chain.toJson(j.data, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, j.file);
}

// ------------------------------------------------------------------ reads

async function vaultState(ctx, params) {
  const v = (functionName, args = []) => ({ address: params.address, abi: vaultAgentAbi, functionName, args, type: 'uint' });
  const { timestamp, values } = await chain.readMany(ctx, [
    { address: params.usdc, abi: usdcAbi, functionName: 'balanceOf', args: [params.address], type: 'uint' },
    v('recordedBalance'), v('investTotal'), v('spentTotal'), v('allocationCount'),
    ...params.routes.map((r) => v('spent', [r.token])),
  ]);
  const [balance, recorded, investTotal, spentTotal, allocationCount, ...spent] = values;
  return {
    blockTime: timestamp, balance, recorded, investTotal, spentTotal, allocationCount,
    spent: Object.fromEntries(params.routes.map((r, i) => [r.token, spent[i]])),
  };
}

/**
 * The payments behind the inflow: USDC Transfers to the vault after the last Allocated event, each with the payer's
 * AuthorizationUsed as the log right before it in the same transaction (FiatToken order), not yet claimed.
 */
async function paymentRefs(io, ctx, params, toBlock, chunk) {
  const range = { fromBlock: params.deployBlock, toBlock, chunk };
  const allocs = await io.logs({ address: params.address, abi: vaultAgentAbi, eventName: 'Allocated', ...range });
  const last = allocs.at(-1) ?? null;
  const after = (l) => !last || l.blockNumber > last.blockNumber || (l.blockNumber === last.blockNumber && l.logIndex > last.logIndex);
  const from = last ? last.blockNumber : params.deployBlock;
  const transfers = (await io.logs({ address: params.usdc, abi: usdcAbi, eventName: 'Transfer', args: { to: params.address }, fromBlock: from, toBlock, chunk }))
    .filter((l) => after(l) && same(l.args.to, params.address));
  const payers = [...new Set(transfers.map((t) => getAddress(t.args.from)))];
  const used = payers.length
    ? await io.logs({ address: params.usdc, abi: usdcAbi, eventName: 'AuthorizationUsed', args: { authorizer: payers }, fromBlock: from, toBlock, chunk })
    : [];
  const refs = [];
  let unattributed = 0n;
  const transfersTotal = transfers.reduce((a, t) => a + t.args.value, 0n);
  for (const t of transfers) {
    const u = used.find((x) => x.transactionHash === t.transactionHash && x.logIndex === t.logIndex - 1 && same(x.args.authorizer, t.args.from));
    if (u) refs.push({ authorizer: getAddress(u.args.authorizer), nonce: u.args.nonce, amount: t.args.value, tx: t.transactionHash, block: t.blockNumber });
    else unattributed += t.args.value;
  }
  // Already claimed (cannot happen after the last Allocated, but the vault is the authority): left out, reported.
  const claimed = [];
  if (refs.length) {
    const { values } = await chain.readMany(ctx, refs.map((r) => ({ address: params.address, abi: vaultAgentAbi, functionName: 'claimOf', args: [r.authorizer, r.nonce] })));
    values.forEach((v, i) => { if (!Array.isArray(v) || typeof v[1] !== 'bigint') throw new chain.ChainError('DATA_UNAVAILABLE', 'claimOf malformed'); if (v[1] !== 0n) claimed.push(i); });
  }
  return {
    refs: refs.filter((_, i) => !claimed.includes(i)), claimed: claimed.length, unattributed, transfersTotal, transfers: transfers.length,
    lastAllocation: last ? { id: last.args.id, block: last.blockNumber } : null, scanned: { from, to: toBlock },
  };
}

// ------------------------------------------------------------------ sending

async function waitReceipt(io, hash, timeoutSec) {
  const t0 = Date.now();
  do {
    try {
      const r = await io.receipt(hash);
      if (r) return r;
    } catch { /* a failed lookup is not an answer; keep asking until the timeout */ }
    await sleep(io.pollMs);
  } while (Date.now() - t0 < timeoutSec * 1000);
  return null;
}

/**
 * Sign and send one call from the agent; returns { ok, why?, hash?, receipt?, ... }. Never resends: an unclear
 * outcome is left pending in the journal for the next cycle to resolve.
 */
async function sendTx(io, cfg, account, journal, { kind, to, data, gas, meta }) {
  const from = account.address;
  const [latest, pending] = await Promise.all([io.nonce(from, 'latest'), io.nonce(from, 'pending')]);
  if (pending !== latest) return { ok: false, why: 'NONCE_GAP', latest, pending };
  const fees = await io.fees();
  if (fees.maxFeePerGas > cfg.maxFeeWei) return { ok: false, why: 'GAS_PRICE_OVER_CAP', maxFeeGwei: formatGwei(fees.maxFeePerGas), capGwei: formatGwei(cfg.maxFeeWei) };
  const tx = {
    chainId: io.chainId, type: 'eip1559', to, data, gas, nonce: Number(latest), value: 0n,
    maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
  };
  const l1 = await io.l1Fee(serializeTransaction(tx));
  const need = gas * fees.maxFeePerGas + 2n * l1;
  const have = await io.balance(from);
  if (have < need) return { ok: false, why: 'AGENT_ETH_LOW', haveWei: have, needWei: need };
  const signed = await account.signTransaction(tx);
  const hash = keccak256(signed);
  const entry = { hash, nonce: Number(latest), kind, to, ...meta, gas, maxFeePerGas: fees.maxFeePerGas, sentAt: Math.floor(Date.now() / 1000) };
  journal.data.pending.push(entry);
  saveJournal(journal); // before the broadcast: a crash or a lost answer still leaves the hash to look up
  try {
    const got = await io.sendRaw(signed);
    if (got !== hash) return { ok: false, why: 'TX_UNKNOWN', hash, detail: 'the node answered another hash' };
  } catch (e) {
    return { ok: false, why: 'TX_UNKNOWN', hash, detail: chain.redact(e?.shortMessage ?? e?.message ?? String(e)).slice(0, 200) };
  }
  const receipt = await waitReceipt(io, hash, cfg.receiptTimeoutSec);
  if (!receipt) return { ok: false, why: 'TX_UNKNOWN', hash, detail: `no receipt within ${cfg.receiptTimeoutSec}s` };
  settleEntry(journal, entry, receipt);
  if (receipt.status !== 'success') {
    const reason = errorName(await io.revertData({ from, to, data }, receipt));
    entry.reason = reason;
    saveJournal(journal);
    return { ok: false, why: 'TX_REVERTED', hash, reason, block: receipt.blockNumber };
  }
  return { ok: true, hash, receipt };
}

function settleEntry(journal, entry, receipt, status = receipt?.status) {
  journal.data.pending = journal.data.pending.filter((e) => e.hash !== entry.hash);
  Object.assign(entry, { status, block: receipt?.blockNumber ?? null, gasUsed: receipt?.gasUsed ?? null, resolvedAt: Math.floor(Date.now() / 1000) });
  journal.data.done.push(entry);
  saveJournal(journal);
}

/** Every pending entry gets an answer from the chain, or the cycle stops. */
async function resolveJournal(io, cfg, account, journal) {
  const out = [];
  for (const e of [...journal.data.pending]) {
    const r = await io.receipt(e.hash);
    if (r) {
      settleEntry(journal, e, r);
      out.push({ hash: e.hash, kind: e.kind, status: r.status, block: r.blockNumber });
      continue;
    }
    if (await io.tx(e.hash)) return { stop: 'TX_PENDING', hash: e.hash, out };
    const latest = await io.nonce(account.address, 'latest');
    if (latest > BigInt(e.nonce)) return { stop: 'NONCE_USED_ELSEWHERE', hash: e.hash, nonce: e.nonce, out };
    if (Math.floor(Date.now() / 1000) - e.sentAt < cfg.dropAfterSec) return { stop: 'TX_UNKNOWN_RECENT', hash: e.hash, out };
    settleEntry(journal, e, null, 'dropped'); // not mined, not in the mempool, its nonce still free
    out.push({ hash: e.hash, kind: e.kind, status: 'dropped' });
  }
  return { out };
}

// ------------------------------------------------------------------ one cycle

const verdictOf = (v) => ({
  verdict: v.verdict, marketVerdict: v.marketVerdict, executableVerdict: v.executableVerdict, unavailable: !!v.unavailable,
  reasons: v.reasons.map((r) => r.code), block: v.source?.block ?? null, blockTime: v.source?.blockTime ?? null,
  feedAge: v.checks?.feed?.age ?? null, deviationBps: v.checks?.quote?.deviationBps ?? null, gas: v.checks?.buy?.gasWithBuffer ?? null,
});

/**
 * One cycle. io: liveIo() or the tests' chain. Returns { code, ev }: code 0 done, 1 stopped, 2 refused.
 * Writes the evidence file (cfg.evidenceDir) and, in send mode, the journal (cfg.journal).
 */
export async function runCycle({ cfg, mode, io, account, vault, now = () => new Date() }) {
  const ev = {
    at: now().toISOString(), mode: mode.send ? 'send' : 'dry-run', network: cfg.server.network, chainId: cfg.server.chainId,
    vault, agent: account.address, journal: [], state: null, allocate: null, buys: [], stopped: null, sent: [],
  };
  const stop = (why, extra = {}) => { ev.stopped = { why, ...extra }; return 1; };
  let code = 0;
  try {
    code = await cycle();
  } catch (e) {
    code = stop(e instanceof chain.ChainError ? e.code : 'UNAVAILABLE', { detail: chain.redact(e?.shortMessage ?? e?.message ?? String(e)).slice(0, 300) });
  }
  ev.code = code;
  const dir = cfg.evidenceDir.startsWith('/') ? cfg.evidenceDir : `${ROOT}${cfg.evidenceDir}`;
  mkdirSync(dir, { recursive: true });
  evidenceSeq += 1;
  ev.file = join(dir, `agent-${cfg.server.chainId}-${ev.at.replace(/[:.]/g, '-')}-${process.pid}-${evidenceSeq}-${ev.mode}.json`);
  writeFileSync(ev.file, `${chain.toJson(ev, 2)}\n`);
  return { code, ev };

  async function cycle() {
    const journal = loadJournal(cfg.journal, account, cfg.server.chainId, mode.send);
    if (journal.data.pending.length) {
      const r = await resolveJournal(io, cfg, account, journal);
      ev.journal = r.out;
      if (r.stop) return stop(r.stop, { hash: r.hash, nonce: r.nonce });
    }

    let ctx = await io.ctx();
    const params = await chain.vaultParams(ctx, vault);
    try {
      agentMatchesVault(account, params.agent);
    } catch (e) {
      stop('KEY_NOT_VAULT_AGENT', { detail: e.message });
      return 2;
    }
    const st = await vaultState(ctx, params);
    const lag = BigInt(Math.floor(now().getTime() / 1000)) - st.blockTime;
    if (lag > chain.MAX_BLOCK_LAG) return stop('BLOCK_STALE', { lagSec: lag });
    ev.state = { block: ctx.block, ...st };
    const plan = []; // dry-run: the calls it would have sent, so each later step is judged after them
    const planBlocks = () => (plan.length ? [{ calls: plan }] : undefined);
    let minBlock = 0n;

    // ---------------- allocate
    if (st.balance < st.recorded) return stop('BALANCE_BELOW_RECORDED', { balance: st.balance, recorded: st.recorded });
    const inflow = st.balance - st.recorded;
    if (inflow > 0n) {
      const found = await paymentRefs(io, ctx, params, ctx.tip ?? ctx.block, cfg.logChunk);
      const sum = found.refs.reduce((a, r) => a + r.amount, 0n);
      ev.allocate = {
        inflow, refs: found.refs, refsTotal: sum, transfersIn: found.transfersTotal, unattributed: found.unattributed,
        claimedLeftOut: found.claimed, lastAllocation: found.lastAllocation, scanned: found.scanned,
      };
      // The logs must explain the whole inflow: a lagging log node, or USDC that came in without a Transfer to the
      // vault (an override, a rebase), is a doubt, not something to allocate around.
      if (found.transfersTotal !== inflow) return stop('INFLOW_UNEXPLAINED', { inflow, transfersIn: found.transfersTotal });
      if (sum > inflow) return stop('REFS_EXCEED_INFLOW', { inflow, refsTotal: sum });
      if (found.refs.length > MAX_REFS) return stop('TOO_MANY_REFS', { refs: found.refs.length, max: MAX_REFS });
      const refs = found.refs.map(({ authorizer, nonce, amount }) => ({ authorizer, nonce, amount }));
      const data = encodeFunctionData({ abi: vaultAgentAbi, functionName: 'allocate', args: [refs] });
      const [blk] = await chain.simulate(ctx, [{ calls: [{ from: account.address, to: params.address, data }] }]);
      const c = blk.calls[0];
      if (c.status !== '0x1') return stop('ALLOCATE_SIM_REVERTS', { code: errorName(revertData(c)) });
      const al = parseEventLogs({ abi: vaultAgentAbi, logs: (c.logs ?? []).filter((l) => same(l.address, params.address)), strict: false }).find((x) => x.eventName === 'Allocated');
      if (!al || al.args.inflow !== inflow || al.args.refs.length !== refs.length) return stop('ALLOCATE_SIM_MISMATCH', { simulatedInflow: al?.args.inflow ?? null });
      const gas = (BigInt(c.gasUsed) * 125n) / 100n;
      Object.assign(ev.allocate, { simulated: { ok: true, gasUsed: BigInt(c.gasUsed), investTo: al.args.investTo }, gas });
      if (gas > ALLOCATE_GAS_CAP) return stop('ALLOCATE_GAS_HIGH', { gas, cap: ALLOCATE_GAS_CAP });
      if (!mode.send) {
        plan.push({ from: account.address, to: params.address, data });
        ev.allocate.decision = 'planned';
      } else {
        const res = await sendTx(io, cfg, account, journal, { kind: 'allocate', to: params.address, data, gas, meta: { refs: refs.length, inflow } });
        ev.allocate.tx = res;
        if (res.hash) ev.sent.push(res.hash);
        if (!res.ok) return stop(res.why, { step: 'allocate', hash: res.hash ?? null, reason: res.reason ?? null });
        const got = parseEventLogs({ abi: vaultAgentAbi, logs: res.receipt.logs.filter((l) => same(l.address, params.address)), strict: false }).find((x) => x.eventName === 'Allocated');
        ev.allocate.decision = 'sent';
        ev.allocate.landed = got ? { id: got.args.id, inflow: got.args.inflow, refs: got.args.refs.length, investTo: got.args.investTo } : null;
        if (!got) return stop('ALLOCATE_NO_EVENT', { hash: res.hash });
        if (got.args.inflow > inflow) ev.allocate.warning = 'INFLOW_GREW: USDC arrived between the scan and the transaction; that part is unattributed';
        minBlock = res.receipt.blockNumber;
      }
    }

    // ---------------- buys: one per token at most, budget and cap room taken before each
    ctx = await io.ctx({ minBlock, prelude: planBlocks() });
    const s2 = await vaultState(ctx, params);
    let budgetLeft = s2.investTotal - s2.spentTotal;
    const spent = { ...s2.spent };
    for (const r of params.routes) {
      const capRoom = (s2.investTotal * params.limits.capBps) / 10_000n > spent[r.token] ? (s2.investTotal * params.limits.capBps) / 10_000n - spent[r.token] : 0n;
      const usdIn = (min(cfg.maxBuy, budgetLeft, capRoom) / CENT) * CENT;
      const step = { token: r.token, budgetLeft, capRoom, usdIn };
      ev.buys.push(step);
      if (usdIn < params.limits.minBuy) {
        step.decision = 'skip';
        step.why = budgetLeft < params.limits.minBuy ? 'BUDGET_LEFT_UNDER_MINIMUM' : capRoom < params.limits.minBuy ? 'CAP_ROOM_UNDER_MINIMUM' : 'UNDER_MINIMUM';
        continue;
      }
      const vctx = await io.ctx({ minBlock, prelude: planBlocks() });
      const v = await chain.preflight(vctx, { vault: params.address, token: r.token, usdIn, caller: account.address });
      step.verdict = verdictOf(v);
      if (v.unavailable) return stop('UNAVAILABLE', { step: 'buy', token: r.token, reasons: step.verdict.reasons });
      if (v.verdict !== 'GO') {
        step.decision = 'skip';
        step.why = 'NO_GO';
        continue;
      }
      // The vault does not know market hours: a GO a few minutes before the close could land after it.
      if (!chain.marketStatus(BigInt(v.source.blockTime) + CLOSE_MARGIN).open) {
        step.decision = 'skip';
        step.why = 'MARKET_CLOSING';
        continue;
      }
      const data = encodeFunctionData({ abi: vaultAgentAbi, functionName: 'buy', args: [r.token, usdIn] });
      if (!mode.send) {
        plan.push({ from: account.address, to: params.address, data });
        step.decision = 'planned';
      } else {
        const res = await sendTx(io, cfg, account, journal, { kind: 'buy', to: params.address, data, gas: v.checks.buy.gasWithBuffer, meta: { token: r.token, usdIn } });
        step.tx = res;
        if (res.hash) ev.sent.push(res.hash);
        if (!res.ok) return stop(res.why, { step: 'buy', token: r.token, hash: res.hash ?? null, reason: res.reason ?? null });
        const p = parseEventLogs({ abi: vaultAgentAbi, logs: res.receipt.logs.filter((l) => same(l.address, params.address)), strict: false }).find((x) => x.eventName === 'Purchased');
        if (!p || !same(p.args.token, r.token) || p.args.usdIn !== usdIn) return stop('BUY_NO_EVENT', { token: r.token, hash: res.hash });
        step.decision = 'sent';
        step.landed = { received: p.args.received, clPrice: p.args.clPrice, spentTo: p.args.spentTo };
        minBlock = res.receipt.blockNumber;
      }
      budgetLeft -= usdIn;
      spent[r.token] += usdIn;
    }
    return 0;
  }
}

// ------------------------------------------------------------------ CLI

function line(ev) {
  const usd = (x) => `$${formatUsd(BigInt(x))}`;
  const a = ev.allocate;
  const parts = [`${ev.mode} ${ev.network} vault ${ev.vault} agent ${ev.agent}`];
  if (ev.journal.length) parts.push(`journal ${ev.journal.map((j) => `${j.kind} ${j.status}`).join(', ')}`);
  if (a) parts.push(`allocate ${a.decision ?? 'not done'} (inflow ${usd(a.inflow)}, ${a.refs.length} ref${a.refs.length === 1 ? '' : 's'}${a.tx?.hash ? `, tx ${a.tx.hash}` : ''})`);
  else if (ev.state) parts.push('allocate: no inflow');
  for (const b of ev.buys) parts.push(`buy ${b.token} ${usd(b.usdIn)}: ${b.decision}${b.why ? ` ${b.why}` : ''}${b.verdict?.reasons?.length ? ` [${b.verdict.reasons.join(' ')}]` : ''}${b.tx?.hash ? ` tx ${b.tx.hash}` : ''}`);
  if (ev.stopped) parts.push(`STOPPED ${ev.stopped.why}`);
  return `${parts.join(' | ')}\nevidence ${ev.file.replace(ROOT, '')}`;
}

async function main(argv) {
  const [cfgPath, ...flags] = argv;
  const refuse = (msg) => { console.error(`agent refused: ${chain.redact(msg)}`); return 2; };
  if (!cfgPath || cfgPath.startsWith('--')) return refuse('usage: node agent.mjs <agent-config> [--dry-run | --send --mainnet] [--every <seconds>]');
  let cfg; let mode; let account; let vault;
  try {
    cfg = loadAgentConfig(cfgPath);
    mode = modeFrom(flags, cfg.server.chainId);
    account = agentFrom({ agent: cfg.agent }); // errors name the variable and address only
    vault = vaultFromDeployment(cfg.server);
  } catch (e) {
    return refuse(e.message);
  }
  const io = liveIo(chain.client(cfg.server.rpc, cfg.server.chainId), cfg.server.chainId);
  for (;;) {
    const { code, ev } = await runCycle({ cfg, mode, io, account, vault });
    console.log(line(ev));
    if (code !== 0 || !mode.every) return code;
    await sleep(mode.every * 1000);
  }
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error(`agent stopped: ${chain.redact(e?.message ?? String(e))}`);
    process.exit(1);
  });
}
