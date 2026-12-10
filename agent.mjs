// agent.mjs (T10): the vault's agent. One cycle:
//   1. journal: every transaction this agent signed without a receipt yet is resolved first, from its receipt, the
//      mempool and the agent's nonce. Anything still unclear stops the cycle: nothing is ever resent blind.
//   2. allocate: when USDC came in since the last allocation (balance > recordedBalance), the payments behind it are
//      read from chain logs (a USDC Transfer to the vault with the payer's AuthorizationUsed right before it in the
//      same transaction, after the last Allocated event, not yet claimed) and passed as refs. allocate(refs) must
//      succeed in eth_simulateV1 from the agent, with Allocated showing that inflow and those refs, before it is sent.
//   3. buy: at most one buy per allowlisted token per cycle. usdIn = min(maxBuyUsd, investment budget left, the
//      token's cap room under the vault's 40% rule), floored to a cent; under the vault minimum -> skipped. A buy is
//      sent only when lib/chain.mjs preflight() says GO on both sides (buyVerdict): the market verdict (market open,
//      NYSE calendar at block time, feed age, blackout, canonical route, B20 policy, quote deviation) AND agentVerdict,
//      vault.buy simulated from this agent at the same block (budget, cap, minimum, deviation as the vault itself
//      checks them). NO_GO on either side skips that token.
// Fail-closed: a read that fails, a block that lags, a nonce gap, gas over the cap, too little ETH, a simulation that
// reverts, a receipt that reverts, a transaction whose fate is unknown -> the cycle stops (exit 1), sends nothing more.
// Except the allocate: whatever keeps it from going (a read, the logs, its simulation, its gas, its ETH, a revert) is
// recorded as failed and the buys go on from the budget already allocated; only an unknown fate, a nonce gap or change,
// a fee over the cap or a landed Allocated that differs still stop the cycle there.
// Second RPC (crossRpc, another provider): the block hash, the vault state (so the inflow), the allocate simulation and
// every buy simulation are read again from it at the same block; any difference stops the cycle (RPC_MISMATCH).
//
//   node agent.mjs <agent-config> [--dry-run]            default: plans and simulates, signs and sends nothing
//   node agent.mjs <agent-config> --send --mainnet       sends; only with --mainnet AND a Base mainnet config (8453)
//   add --every <seconds> (>= 60) to repeat cycles; a cycle that stops ends the loop
//
// Dry-run judges each planned buy after the allocate and buys it would have sent (ctx.prelude), so the plan is the one
// a send would follow at that block. It is read-only: no lock, no journal write, and a journal with open transactions
// stops it (JOURNAL_PENDING) instead of being resolved; its evidence says "dry-run, belum on-chain".
// Send mode holds an exclusive lock per agent and chain (state/agent-<chainId>-<address>.lock; a second instance exits
// 2 at once) and signs locally with an explicit nonce (pending must equal latest), gas = simulated gas + 25%,
// maxFeePerGas under maxFeeGwei, and ETH for gas + 2x the L1 fee. Right before signing, the fees and the nonce are
// read again. The journal entry is written before the broadcast, and the cycle waits for the receipt before the next
// step. A journal that cannot be read or trusted stops everything (JOURNAL_CORRUPT); it is never reset.
//
// The key: the agent block of the agent config, else of its server config, loaded by server.mjs agentFrom() (the
// environment, else the root-only env file); never printed or logged, and it must be vault.agent(). Output, the
// evidence (one JSON file per cycle, mode 600) and the journal (mode 600) carry addresses, hashes and numbers only.
// Errors go through lib/chain.mjs redact (RPC URLs cut to [url]).
//
// Autonomous runs (deploy/stocksmaxxing-agent.timer: one --send --mainnet run every 15 minutes). The guards, in order:
//   gate, before the lock and any chain read: the kill switch file KILL_SWITCH (there, or not checkable -> exit 0),
//     then NYSE hours on the wall clock (lib/chain.mjs marketStatus: weekend, holiday, before open, after close -> exit 0);
//   the lock (send mode, above);
//   in the cycle, after the journal is resolved: the daily cap (maxTxPerDay, default 6: transactions in the journal sent
//     this UTC day, open or settled; reached -> exit 0 with no chain read), the agent's ETH floor (minAgentEth, default
//     0.0002 -> stop, exit 1, a human tops it up), then nothing to do (no allocate and an investment budget left under
//     the vault minimum -> exit 0);
//   allocate gating (Hermes timer A1, dust): an inflow under minAllocateUsd (default $0.10) waits on the vault, and at
//     most maxAllocatePerDay (default 2) allocates are signed per UTC day, reverted ones included; no log scan, no
//     simulation, the buys go on from the budget already allocated (INFLOW_UNDER_MIN_ALLOCATE, ALLOCATE_DAILY_CAP);
//   a step whose exact call (kind, to, calldata) reverted on chain this UTC day is skipped, the others go on
//     (SKIP_REVERTED_TODAY, Hermes timer A2);
//   dust: a transfer to the vault under $0.01 (REF_FLOOR) is no ref and does not count toward minAllocateUsd; an
//     inflow over it only with its dust waits (INFLOW_UNDER_MIN_ALLOCATE, count and USD in DUST_IGNORED);
//   past MAX_REFS (200) payment refs, the 200 largest go into the allocate and the rest stays unattributed
//     (REFS_TRUNCATED, count and USD left out in the evidence and the run log);
//   right before each transaction (the allocate, every buy): the kill switch and the daily cap again (-> that step and
//     the rest of the cycle are skipped, exit 0). Dry-run applies every guard, its planned calls counting toward the cap.
// Every run prints one line. In send mode it also appends one JSON line (time, decision, reason, block, tx hashes) to
// the run log state/agent-<chainId>-runs.jsonl (mode 600). A run that ends at a guard (gate, cap, nothing to do)
// writes no evidence file: at 96 runs a day the run log is the record.
//
// Exit: 0 cycle done (possibly nothing to do) | 1 stopped, fail-closed | 2 refused before any chain write (also: lock held)
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, renameSync, linkSync, unlinkSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  encodeFunctionData, getAddress, isAddress, keccak256, parseAbi, parseEventLogs, parseGwei, serializeTransaction, toFunctionSelector,
  formatEther, formatGwei, getAbiItem, parseEther, toHex,
} from 'viem';
import * as chain from './lib/chain.mjs';
import { agentFrom, agentMatchesVault, loadConfig, vaultFromDeployment, parseUsd, formatUsd, priceUnits } from './server.mjs';

const ROOT = new URL('.', import.meta.url).pathname;
export const MAINNET = 8453;
const CENT = 10_000n;
const JOURNAL_KEEP = 200;
const SEND_STOPS = new Set(['TX_UNKNOWN', 'NONCE_GAP', 'NONCE_CHANGED', 'GAS_PRICE_OVER_CAP']);
// A transfer to the vault under $0.01 (the x402 price) is dust: no ref, no AuthorizationUsed lookup, and it does not
// count toward minAllocateUsd. It stays on the vault and an allocate takes it as unattributed inflow.
export const REF_FLOOR = 10_000n;
export const MAX_REFS = 200; // refs per allocate: the largest payments; the rest stays unattributed (pickRefs)
// Simulated allocate gas x 1.25 must fit. 200 refs (MAX_REFS) measured 10.51M gas used, 13.14M with the margin (about
// 52.5k per ref: two fresh Claim slots and an authorizationState call); 14M stays under EIP-7825's 2^24 per tx.
export const ALLOCATE_GAS_CAP = 14_000_000n;
export const CLOSE_MARGIN_DEFAULT = 900; // seconds: no buy when the market is closed this long after the pinned block
export const CLOSE_MARGIN_MIN = 300; // closeMarginSec may not go below 5 minutes
export const DROP_AFTER_MIN = 300; // dropAfterSec may not go below 5 minutes
export const DRY_RUN_LABEL = 'dry-run, belum on-chain';
export const KILL_SWITCH = '/etc/stocksmaxxing/agent.disabled'; // fixed, not in the config: no config can move it away
export const MAX_TX_PER_DAY_DEFAULT = 6;
export const MIN_AGENT_ETH_DEFAULT = '0.0002';
export const MIN_ALLOCATE_DEFAULT = '0.10'; // USD: smaller inflow waits on the vault (Hermes timer A1, dust)
export const MAX_ALLOCATE_PER_DAY_DEFAULT = 2;
const DAY_SEC = 86_400;
const HASH_RE = /^0x[0-9a-f]{64}$/;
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
/** The provider part of an RPC host (its last two labels): two endpoints of one provider share it. */
const providerOf = (url) => new URL(url).hostname.toLowerCase().split('.').slice(-2).join('.');

/** text -> file atomically (a fresh temp file, mode 600 from its creation, renamed over the file). */
function writePrivate(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* never created */ }
    throw e;
  }
}

// ------------------------------------------------------------------ config and mode

/**
 * An agent config: { server: <server config path>, crossRpc, agent?: { keyVar, address, envFile? }, maxBuyUsd,
 * maxFeeGwei, closeMarginSec, receiptTimeoutSec, dropAfterSec, evidenceDir, journal, logChunk, maxTxPerDay (1..50,
 * default 6), minAgentEth (default "0.0002"), minAllocateUsd (whole cents, default "0.10"), maxAllocatePerDay (1..20,
 * default 2) }. The kill switch path and the run log are not configurable. The server config
 * gives network, RPC and the deploy record (the vault); its agent block is used unless this config has its own.
 * crossRpc is a second https RPC from another provider than the server's.
 */
export function loadAgentConfig(path) {
  const file = path.startsWith('/') ? path : `${ROOT}${path}`;
  const a = JSON.parse(readFileSync(file, 'utf8'));
  const bad = (what) => { throw new Error(`agent config ${path}: ${what}`); };
  if (typeof a.server !== 'string') bad('server (the server config path) missing');
  const server = loadConfig(a.server);
  if (priceUnits(server.priceUsd) < REF_FLOOR) bad(`the server priceUsd ${server.priceUsd} is under the $0.01 ref floor: every x402 payment would be dust`);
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
  let crossOk = false;
  try { crossOk = typeof a.crossRpc === 'string' && new URL(a.crossRpc).protocol === 'https:'; } catch { /* not a URL */ }
  if (!crossOk) bad('crossRpc must be a second https RPC (another provider than the server RPC)');
  if (providerOf(a.crossRpc) === providerOf(server.rpc)) bad('crossRpc is on the same provider as the server RPC; it must be another one');
  let minAgentEthWei;
  try { minAgentEthWei = parseEther(String(a.minAgentEth ?? MIN_AGENT_ETH_DEFAULT)); } catch { bad('minAgentEth must be a decimal ETH amount'); }
  if (!(minAgentEthWei > 0n) || minAgentEthWei > parseEther('0.1')) bad('minAgentEth must be above 0 and at most 0.1');
  const minAllocate = parseUsd(String(a.minAllocateUsd ?? MIN_ALLOCATE_DEFAULT));
  if (minAllocate === null || minAllocate <= 0n || minAllocate % CENT !== 0n) bad('minAllocateUsd must be a positive USD amount in whole cents');
  return {
    path, server, agent, maxBuy, maxFeeWei, crossRpc: a.crossRpc,
    maxTxPerDay: int('maxTxPerDay', MAX_TX_PER_DAY_DEFAULT, 1, 50), minAgentEthWei,
    minAllocate, maxAllocatePerDay: int('maxAllocatePerDay', MAX_ALLOCATE_PER_DAY_DEFAULT, 1, 20),
    killSwitch: KILL_SWITCH, runLog: `state/agent-${server.chainId}-runs.jsonl`,
    closeMargin: BigInt(int('closeMarginSec', CLOSE_MARGIN_DEFAULT, CLOSE_MARGIN_MIN, 3_600)),
    receiptTimeoutSec: int('receiptTimeoutSec', 120, 1, 900),
    dropAfterSec: int('dropAfterSec', 600, DROP_AFTER_MIN, 86_400),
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

/**
 * Everything a cycle needs from the chain. The tests give runCycle an object of the same shape on a simulated chain.
 * cross: the second RPC (another provider), read at the primary's pinned blocks.
 */
export function liveIo(pub, chainId, { pollMs = 2_000, cross } = {}) {
  const missing = (e) => /not be found|not found/i.test(e?.shortMessage ?? e?.message ?? '');
  const reach = async (p, block) => {
    for (let i = 0; i < 30; i += 1) {
      if (await p.getBlockNumber() >= block) return;
      await sleep(2_000);
    }
    throw new chain.ChainError('DATA_UNAVAILABLE', `the second RPC head did not reach block ${block}`);
  };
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
    blockHash: async (blockNumber) => (await pub.getBlock({ blockNumber })).hash,
    cross: cross ? {
      /** A context on the second RPC at the primary's block (waits up to a minute for it to get there). */
      async ctx({ block, prelude }) {
        await reach(cross, block);
        return chain.context(cross, { block, tip: block, ...(prelude?.length ? { prelude } : {}) });
      },
      blockHash: async (blockNumber) => (await cross.getBlock({ blockNumber })).hash,
    } : null,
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

const pendingOk = (e) => !!e && typeof e === 'object' && HASH_RE.test(e.hash) && (e.otherHash == null || HASH_RE.test(e.otherHash))
  && Number.isInteger(e.nonce) && e.nonce >= 0 && typeof e.kind === 'string' && Number.isInteger(e.sentAt);

/**
 * The journal file, or an empty one when there is none yet. A file that cannot be read or trusted is never replaced:
 * the cycle stops JOURNAL_CORRUPT naming the file, because an empty journal forgets transactions in flight and the
 * next cycle could sign the same step twice. persist false (dry-run): the file is never written.
 */
function loadJournal(path, account, chainId, persist) {
  const file = path.startsWith('/') ? path : `${ROOT}${path}`;
  const empty = { version: 1, agent: account.address, chainId, pending: [], done: [] };
  if (!existsSync(file)) return { file, persist, data: empty };
  const corrupt = (what) => new chain.ChainError('JOURNAL_CORRUPT', `journal ${file} ${what}. Nothing was read from the chain or sent, and the file is left as it is: an empty journal could sign a step twice. Check its transactions on chain, then repair or move the file by hand`);
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw corrupt(e instanceof SyntaxError ? 'is not valid JSON' : `cannot be read (${e.code ?? e.name})`);
  }
  if (!data || data.version !== 1 || !Array.isArray(data.pending) || !Array.isArray(data.done)) throw corrupt('is malformed (version, pending or done)');
  const bad = data.pending.findIndex((e) => !pendingOk(e));
  if (bad >= 0) throw corrupt(`has a malformed pending entry (#${bad}: hash, nonce, kind, sentAt)`);
  if (!same(data.agent, account.address) || data.chainId !== chainId) {
    throw new chain.ChainError('JOURNAL_FOREIGN', `journal ${file} belongs to agent ${data.agent} on chain ${data.chainId}, not ${account.address} on chain ${chainId}`);
  }
  return { file, persist, data };
}
function saveJournal(j) {
  if (!j.persist) return;
  j.data.done = j.data.done.slice(-JOURNAL_KEEP);
  writePrivate(j.file, `${chain.toJson(j.data, 2)}\n`);
}

// ------------------------------------------------------------------ guards of the autonomous runs

/** Journal entries this agent signed in the UTC day of nowSec: open and settled (landed, reverted, dropped). */
function todaysEntries(data, nowSec) {
  const day = nowSec - (nowSec % DAY_SEC);
  return [...data.pending, ...data.done].filter((e) => Number(e.sentAt) >= day);
}
/** Transactions signed this UTC day (the daily cap). */
export const txsToday = (data, nowSec) => todaysEntries(data, nowSec).length;
/** Allocates signed this UTC day, whatever became of them: a reverted or dropped one counts (Hermes timer A1). */
export const allocatesToday = (data, nowSec) => todaysEntries(data, nowSec).filter((e) => e.kind === 'allocate').length;
/**
 * The same call (kind, to, calldata) reverted on chain this UTC day (Hermes timer A2): sent again it would most likely
 * revert again and burn a slot of the daily cap. Entries carry keccak256 of their calldata (dataHash).
 */
export function revertedToday(data, nowSec, kind, to, calldata) {
  const h = keccak256(calldata);
  return todaysEntries(data, nowSec).some((e) => e.status === 'reverted' && e.kind === kind && same(e.to, to) && e.dataHash === h);
}

/** The kill switch is on when its file exists, or when that cannot be told (no permission, a file as a parent): fail-closed. */
export function killSwitchOn(path) {
  try {
    statSync(path);
    return true;
  } catch (e) {
    return e.code !== 'ENOENT';
  }
}

/**
 * Before the lock and any chain read: the kill switch, then NYSE hours on the wall clock (marketStatus, the calendar
 * lib/chain.mjs preflight uses). Returns null to go on, or { why, detail }: the run ends 0.
 */
export function gate(cfg, at) {
  if (killSwitchOn(cfg.killSwitch)) return { why: 'KILL_SWITCH', detail: `${cfg.killSwitch} exists (or cannot be checked)` };
  const m = chain.marketStatus(BigInt(Math.floor(at.getTime() / 1000)));
  return m.open ? null : { why: 'MARKET_CLOSED', detail: `${m.why}, New York ${m.newYork}` };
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
  // Dust first: its payers are never asked about (a flood of dust payers cannot make the topic filter fail).
  const dustIn = transfers.filter((t) => t.args.value < REF_FLOOR);
  const real = transfers.filter((t) => t.args.value >= REF_FLOOR);
  const payers = [...new Set(real.map((t) => getAddress(t.args.from)))];
  const used = payers.length
    ? await io.logs({ address: params.usdc, abi: usdcAbi, eventName: 'AuthorizationUsed', args: { authorizer: payers }, fromBlock: from, toBlock, chunk })
    : [];
  const refs = [];
  let unattributed = 0n;
  const transfersTotal = transfers.reduce((a, t) => a + t.args.value, 0n);
  for (const t of real) {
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
    dust: { transfers: dustIn.length, units: dustIn.reduce((x, t) => x + t.args.value, 0n) },
    lastAllocation: last ? { id: last.args.id, block: last.blockNumber } : null, scanned: { from, to: toBlock },
  };
}

/**
 * At most `max` refs for one allocate (dust floods): the largest amounts, a tie to the earlier payment, kept in chain
 * order. The rest stays unattributed: allocate takes the whole inflow either way, refs only attribute it.
 * Returns { refs, leftOut: null | { refs, units } }.
 */
export function pickRefs(refs, max = MAX_REFS) {
  if (refs.length <= max) return { refs, leftOut: null };
  const byAmount = refs.map((r, i) => [r.amount, i]).sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] > b[0] ? -1 : 1));
  const keep = new Set(byAmount.slice(0, max).map(([, i]) => i));
  const out = refs.filter((_, i) => !keep.has(i));
  return { refs: refs.filter((_, i) => keep.has(i)), leftOut: { refs: out.length, units: out.reduce((a, r) => a + r.amount, 0n) } };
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
async function sendTx(io, cfg, account, journal, { kind, to, data, gas, meta }, nowSec) {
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
  // Last look, right before signing (Hermes #8, #1): the fee cap on a fresh fee read and on the tx itself, then the
  // nonce again, since another signer of this key may have sent in the meantime.
  const feesNow = await io.fees();
  if (feesNow.maxFeePerGas > cfg.maxFeeWei || tx.maxFeePerGas > cfg.maxFeeWei) {
    return { ok: false, why: 'GAS_PRICE_OVER_CAP', at: 'sign', maxFeeGwei: formatGwei(feesNow.maxFeePerGas), capGwei: formatGwei(cfg.maxFeeWei) };
  }
  const [latestNow, pendingNow] = await Promise.all([io.nonce(from, 'latest'), io.nonce(from, 'pending')]);
  if (latestNow !== latest || pendingNow !== latest) return { ok: false, why: 'NONCE_CHANGED', latest, latestNow, pendingNow };
  const signed = await account.signTransaction(tx);
  const hash = keccak256(signed);
  const entry = { hash, nonce: Number(latest), kind, to, dataHash: keccak256(data), ...meta, gas, maxFeePerGas: fees.maxFeePerGas, sentAt: nowSec() };
  journal.data.pending.push(entry);
  saveJournal(journal); // before the broadcast: a crash or a lost answer still leaves the hash to look up
  try {
    const got = await io.sendRaw(signed);
    if (typeof got !== 'string' || got.toLowerCase() !== hash) {
      // Both are looked up from now on (Hermes #3): the tx may be known by either.
      if (typeof got === 'string' && HASH_RE.test(got.toLowerCase())) entry.otherHash = got.toLowerCase();
      else entry.otherAnswer = 'not a transaction hash';
      saveJournal(journal);
      return { ok: false, why: 'TX_UNKNOWN', hash, otherHash: entry.otherHash ?? null, detail: 'the node answered another hash; both stay in the journal' };
    }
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
async function resolveJournal(io, cfg, account, journal, nowSec) {
  const out = [];
  for (const e of [...journal.data.pending]) {
    const hashes = [e.hash, ...(e.otherHash ? [e.otherHash] : [])]; // the signed hash and the one the node answered
    let landed = null;
    for (const h of hashes) {
      const r = await io.receipt(h);
      if (r) { landed = { h, r }; break; }
    }
    if (landed) {
      e.landedHash = landed.h;
      settleEntry(journal, e, landed.r);
      out.push({ hash: landed.h, kind: e.kind, status: landed.r.status, block: landed.r.blockNumber });
      continue;
    }
    for (const h of hashes) if (await io.tx(h)) return { stop: 'TX_PENDING', hash: h, out };
    const latest = await io.nonce(account.address, 'latest');
    if (latest > BigInt(e.nonce)) return { stop: 'NONCE_USED_ELSEWHERE', hash: e.hash, nonce: e.nonce, out };
    if (nowSec() - e.sentAt < cfg.dropAfterSec) return { stop: 'TX_UNKNOWN_RECENT', hash: e.hash, out };
    settleEntry(journal, e, null, 'dropped'); // not mined, not in the mempool, its nonce still free
    out.push({ hash: e.hash, kind: e.kind, status: 'dropped' });
  }
  return { out };
}

// ------------------------------------------------------------------ second RPC (Hermes #4)

/** Allocated events of `logs` from the vault, decoded. */
const allocatedIn = (logs, vault) => parseEventLogs({ abi: vaultAgentAbi, logs: (logs ?? []).filter((l) => same(l.address, vault)), strict: false }).filter((x) => x.eventName === 'Allocated');
/** The refs of an Allocated event are exactly the refs sent: same order, authorizer, nonce and amount (Hermes #9). */
const sameRefs = (got, want) => Array.isArray(got) && got.length === want.length && got.every((g, i) => same(g.authorizer, want[i].authorizer)
  && typeof g.nonce === 'string' && g.nonce.toLowerCase() === want[i].nonce.toLowerCase() && g.amount === want[i].amount);
/** What two simulations of one call must share: status, return data, every log (address, topics, data). */
const callFacts = (c) => chain.toJson({
  status: c.status, returnData: c.returnData ?? null,
  logs: (c.logs ?? []).map((l) => [getAddress(l.address), l.topics.map((t) => t.toLowerCase()), l.data.toLowerCase()]),
});

/**
 * The second RPC at the same block: same block hash and same vault state, or { mismatch } naming the first
 * difference. Returns { cctx } (its context, for the simulations of this step) when they agree.
 */
async function crossState(io, ctx, params, st, prelude) {
  const cctx = await io.cross.ctx({ block: ctx.block, prelude });
  const [h1, h2] = await Promise.all([io.blockHash(ctx.block), io.cross.blockHash(ctx.block)]);
  if (typeof h1 !== 'string' || typeof h2 !== 'string' || h1.toLowerCase() !== h2.toLowerCase()) return { mismatch: 'block', block: ctx.block, primary: h1 ?? null, cross: h2 ?? null };
  const st2 = await vaultState(cctx, params);
  for (const k of ['blockTime', 'balance', 'recorded', 'investTotal', 'spentTotal', 'allocationCount']) {
    if (st2[k] !== st[k]) return { mismatch: k, block: ctx.block, primary: st[k], cross: st2[k] };
  }
  for (const r of params.routes) {
    if (st2.spent[r.token] !== st.spent[r.token]) return { mismatch: `spent ${r.token}`, block: ctx.block, primary: st.spent[r.token], cross: st2.spent[r.token] };
  }
  return { cctx };
}

// ------------------------------------------------------------------ one cycle

/**
 * Paket 3: a buy goes only when the preflight's market verdict (`verdict`) AND the vault's own verdict (agentVerdict:
 * budget, cap, minimum, the simulated vault.buy) are GO, which is what `verdict` alone meant before. Fail-closed: a
 * result without agentVerdict is NO_GO. The evidence keeps its old shape: this verdict and both sides' reasons.
 */
export function buyVerdict(v) {
  return v.verdict === 'GO' && v.agentVerdict?.verdict === 'GO' ? 'GO' : 'NO_GO';
}

const verdictOf = (v) => ({
  verdict: buyVerdict(v), marketVerdict: v.marketVerdict, executableVerdict: v.agentVerdict?.verdict ?? null, unavailable: !!v.unavailable,
  reasons: chain.allReasons(v).map((r) => r.code), block: v.source?.block ?? null, blockTime: v.source?.blockTime ?? null,
  feedAge: v.checks?.feed?.age ?? null, deviationBps: v.checks?.quote?.deviationBps ?? null, gas: v.checks?.buy?.gasWithBuffer ?? null,
});

/**
 * One cycle. io: liveIo() or the tests' chain. Returns { code, ev }: code 0 done, 1 stopped, 2 refused.
 * Writes the evidence file (cfg.evidenceDir; none when it ended at a guard, ev.idle) and, in send mode, the journal.
 */
export async function runCycle({ cfg, mode, io, account, vault, now = () => new Date() }) {
  const ev = {
    label: mode.send ? 'send' : DRY_RUN_LABEL,
    at: now().toISOString(), mode: mode.send ? 'send' : 'dry-run', network: cfg.server.network, chainId: cfg.server.chainId,
    vault, agent: account.address, journal: [], state: null, cross: [], allocate: null, buys: [], stopped: null, sent: [],
  };
  const stop = (why, extra = {}) => { ev.stopped = { why, ...extra }; return 1; };
  const nowSec = () => Math.floor(now().getTime() / 1000); // one clock per cycle: lag, journal sentAt, daily cap
  let code = 0;
  try {
    code = await cycle();
  } catch (e) {
    code = stop(e instanceof chain.ChainError ? e.code : 'UNAVAILABLE', { detail: chain.redact(e?.shortMessage ?? e?.message ?? String(e)).slice(0, 300) });
  }
  ev.code = code;
  // A cycle that ended at a guard with nothing resolved leaves no evidence file (the timer runs 96 times a day): the
  // run line and the run log say why.
  if (ev.idle && !ev.journal.length) return { code, ev };
  const dir = cfg.evidenceDir.startsWith('/') ? cfg.evidenceDir : `${ROOT}${cfg.evidenceDir}`;
  evidenceSeq += 1;
  ev.file = join(dir, `agent-${cfg.server.chainId}-${ev.at.replace(/[:.]/g, '-')}-${process.pid}-${evidenceSeq}-${ev.mode}.json`);
  writePrivate(ev.file, `${chain.toJson(ev, 2)}\n`); // mode 600, atomic, like the journal (Hermes #2)
  return { code, ev };

  async function cycle() {
    const journal = loadJournal(cfg.journal, account, cfg.server.chainId, mode.send);
    if (journal.data.pending.length) {
      // Dry-run is read-only (Hermes #5): it neither resolves nor rewrites the journal, and plans nothing on top of
      // transactions whose fate is open.
      if (!mode.send) {
        ev.journal = journal.data.pending.map((e) => ({ hash: e.hash, otherHash: e.otherHash ?? null, kind: e.kind, nonce: e.nonce, status: 'pending' }));
        return stop('JOURNAL_PENDING', { pending: journal.data.pending.length, detail: 'dry-run does not resolve the journal; the next send cycle does' });
      }
      const r = await resolveJournal(io, cfg, account, journal, nowSec);
      ev.journal = r.out;
      if (r.stop) return stop(r.stop, { hash: r.hash, nonce: r.nonce });
    }
    // Daily cap, from the journal alone (no chain read): every transaction signed this UTC day counts.
    const sentToday = txsToday(journal.data, nowSec());
    if (sentToday >= cfg.maxTxPerDay) {
      ev.idle = { why: 'DAILY_TX_CAP', sentToday, max: cfg.maxTxPerDay };
      return 0;
    }
    if (!io.cross) return stop('NO_CROSS_RPC');
    // ETH floor: below it the agent stops (exit 1) until a human tops it up, whatever there is to do.
    const eth = await io.balance(account.address);
    if (eth < cfg.minAgentEthWei) return stop('AGENT_ETH_UNDER_FLOOR', { haveEth: formatEther(eth), floorEth: formatEther(cfg.minAgentEthWei) });

    let ctx = await io.ctx();
    const params = await chain.vaultParams(ctx, vault);
    const crossCheck = async (step, c, st, prelude) => {
      const x = await crossState(io, c, params, st, prelude);
      ev.cross.push({ step, block: c.block, ok: !x.mismatch, ...(x.mismatch ? { mismatch: x.mismatch } : {}) });
      return x;
    };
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
    const x0 = await crossCheck('state', ctx, st);
    if (x0.mismatch) return stop('RPC_MISMATCH', { step: 'state', ...x0 });
    const plan = []; // dry-run: the calls it would have sent, so each later step is judged after them
    const planBlocks = () => (plan.length ? [{ calls: plan }] : undefined);
    let minBlock = 0n;
    // Right before each transaction (dry-run: each planned call, its plan counting toward the cap): the kill switch
    // again, then the daily cap. Either ends the cycle there, exit 0.
    const held = () => (killSwitchOn(cfg.killSwitch) ? 'KILL_SWITCH'
      : txsToday(journal.data, nowSec()) + (mode.send ? 0 : plan.length) >= cfg.maxTxPerDay ? 'DAILY_TX_CAP' : null);

    // ---------------- allocate
    if (st.balance < st.recorded) return stop('BALANCE_BELOW_RECORDED', { balance: st.balance, recorded: st.recorded });
    const inflow = st.balance - st.recorded;
    const budget = st.investTotal - st.spentTotal;
    // No allocate this cycle, decided before any log scan or simulation (Hermes timer A1): no inflow; dust under
    // minAllocateUsd (it stays on the vault until an inflow at or above it is allocated with it); or maxAllocatePerDay
    // allocates already signed this UTC day. Checked once: nothing signs between here and the allocate (one per cycle,
    // under the lock), so a second check right before signing could never differ.
    const noAllocate = inflow === 0n ? 'NO_INFLOW'
      : inflow < cfg.minAllocate ? 'INFLOW_UNDER_MIN_ALLOCATE'
        : allocatesToday(journal.data, nowSec()) >= cfg.maxAllocatePerDay ? 'ALLOCATE_DAILY_CAP'
          : null;
    // Nothing to do: no allocate and an investment budget left under the vault minimum -> no transaction at all.
    if (noAllocate && budget < params.limits.minBuy) {
      ev.idle = { why: noAllocate === 'NO_INFLOW' ? 'NO_INFLOW_BUDGET_UNDER_MINIMUM' : noAllocate, inflow, budgetLeft: budget, minBuy: params.limits.minBuy };
      return 0;
    }
    // A skipped allocate leaves the buys to the budget already allocated.
    if (noAllocate && noAllocate !== 'NO_INFLOW') ev.allocate = { inflow, refs: [], decision: 'skip', why: noAllocate };
    // A failed allocate never blocks the buys from the budget already allocated: whatever stops it before signing (a
    // read that fails, logs that do not explain the inflow, a simulation that reverts or disagrees between the RPCs,
    // gas over the cap) or a revert on chain is recorded (decision 'failed', why) and the cycle goes on. Fail-closed
    // stays where the chain is unclear: an allocate whose fate is unknown (TX_UNKNOWN), or one that landed with
    // another Allocated than the one sent.
    allocate: if (!noAllocate) {
      const failed = (why, extra = {}) => { Object.assign(ev.allocate ??= { inflow, refs: [] }, { decision: 'failed', why, ...extra }); };
      let refs; let data; let gas;
      try {
        const found = await paymentRefs(io, ctx, params, ctx.tip ?? ctx.block, cfg.logChunk);
        const pick = pickRefs(found.refs);
        const sum = pick.refs.reduce((a, r) => a + r.amount, 0n);
        const counted = inflow - found.dust.units; // what counts toward minAllocateUsd: the inflow without its dust
        ev.allocate = {
          inflow, counted, refs: pick.refs, refsTotal: sum, transfersIn: found.transfersTotal, unattributed: found.unattributed,
          claimedLeftOut: found.claimed, lastAllocation: found.lastAllocation, scanned: found.scanned,
        };
        if (found.dust.transfers) {
          ev.allocate.dust = { why: 'DUST_IGNORED', floorUsd: formatUsd(REF_FLOOR), transfers: found.dust.transfers, units: found.dust.units, usd: formatUsd(found.dust.units) };
        }
        if (pick.leftOut) {
          ev.allocate.truncated = { why: 'REFS_TRUNCATED', max: MAX_REFS, refsFound: found.refs.length, refsLeftOut: pick.leftOut.refs, unitsLeftOut: pick.leftOut.units, usdLeftOut: formatUsd(pick.leftOut.units) };
        }
        // The logs must explain the whole inflow: a lagging log node, or USDC that came in without a Transfer to the
        // vault (an override, a rebase), is a doubt, not something to allocate around.
        if (found.transfersTotal !== inflow) { failed('INFLOW_UNEXPLAINED', { transfersIn: found.transfersTotal }); break allocate; }
        if (sum > inflow) { failed('REFS_EXCEED_INFLOW', { refsTotal: sum }); break allocate; }
        if (counted < cfg.minAllocate) {
          // Over minAllocateUsd only with its dust: it waits like any small inflow (idle when there is nothing to buy).
          Object.assign(ev.allocate, { decision: 'skip', why: 'INFLOW_UNDER_MIN_ALLOCATE' });
          if (budget < params.limits.minBuy) {
            ev.idle = { why: 'INFLOW_UNDER_MIN_ALLOCATE', inflow, counted, budgetLeft: budget, minBuy: params.limits.minBuy };
            return 0;
          }
          break allocate;
        }
        refs = pick.refs.map(({ authorizer, nonce, amount }) => ({ authorizer, nonce, amount }));
        data = encodeFunctionData({ abi: vaultAgentAbi, functionName: 'allocate', args: [refs] });
        if (revertedToday(journal.data, nowSec(), 'allocate', params.address, data)) {
          Object.assign(ev.allocate, { decision: 'skip', why: 'SKIP_REVERTED_TODAY' });
          break allocate; // on to the buys, with the budget already allocated
        }
        const simOne = async (on) => (await chain.simulate(on, [{ calls: [{ from: account.address, to: params.address, data }] }]))[0].calls[0];
        const [c, c2] = await Promise.all([simOne(ctx), simOne(x0.cctx)]);
        if (c.status !== '0x1') { failed('ALLOCATE_SIM_REVERTS', { code: errorName(revertData(c)) }); break allocate; }
        const al = allocatedIn(c.logs, params.address)[0];
        if (!al || al.args.inflow !== inflow || !sameRefs(al.args.refs, refs)) { failed('ALLOCATE_SIM_MISMATCH', { simulatedInflow: al?.args.inflow ?? null, simulatedRefs: al?.args.refs?.length ?? null }); break allocate; }
        if (callFacts(c2) !== callFacts(c)) {
          ev.cross.push({ step: 'allocate', block: ctx.block, ok: false });
          failed('RPC_MISMATCH', { step: 'allocate', block: ctx.block, primary: c.status, cross: c2.status });
          break allocate;
        }
        ev.cross.push({ step: 'allocate', block: ctx.block, ok: true });
        gas = (BigInt(c.gasUsed) * 125n) / 100n;
        Object.assign(ev.allocate, { simulated: { ok: true, gasUsed: BigInt(c.gasUsed), investTo: al.args.investTo }, gas });
        if (gas > ALLOCATE_GAS_CAP) { failed('ALLOCATE_GAS_HIGH', { cap: ALLOCATE_GAS_CAP }); break allocate; }
      } catch (e) {
        failed('ALLOCATE_UNAVAILABLE', { detail: chain.redact(`${e instanceof chain.ChainError ? `${e.code}: ` : ''}${e?.shortMessage ?? e?.message ?? String(e)}`).slice(0, 300) });
        break allocate;
      }
      const heldBy = held();
      if (heldBy) {
        Object.assign(ev.allocate, { decision: 'skip', why: heldBy });
        return 0;
      }
      if (!mode.send) {
        plan.push({ from: account.address, to: params.address, data });
        ev.allocate.decision = 'planned';
      } else {
        const res = await sendTx(io, cfg, account, journal, { kind: 'allocate', to: params.address, data, gas, meta: { refs: refs.length, inflow } }, nowSec);
        ev.allocate.tx = res;
        if (res.hash) ev.sent.push(res.hash);
        if (!res.ok) {
          // What would stop any transaction stops here too: a fate unknown (the next cycle resolves it from the journal
          // first), a foreign tx on the agent key, a fee over the cap. What belongs to this allocate (ETH short for its
          // gas, a revert that used its nonce) leaves the buys to go on.
          if (SEND_STOPS.has(res.why)) return stop(res.why, { step: 'allocate', hash: res.hash ?? null, reason: res.reason ?? null });
          failed(res.why, { hash: res.hash ?? null, reason: res.reason ?? null });
          if (res.block) minBlock = res.block; // a revert used its nonce: the buys read at or after its block
          break allocate;
        }
        const got = allocatedIn(res.receipt.logs, params.address)[0];
        ev.allocate.decision = 'sent';
        ev.allocate.landed = got ? { id: got.args.id, inflow: got.args.inflow, refs: got.args.refs.length, investTo: got.args.investTo } : null;
        if (!got) return stop('ALLOCATE_NO_EVENT', { hash: res.hash });
        // The landed event must carry exactly the refs that were sent (Hermes #9); more inflow is possible (below).
        if (!sameRefs(got.args.refs, refs) || got.args.inflow < inflow) return stop('ALLOCATE_EVENT_MISMATCH', { hash: res.hash, landedRefs: got.args.refs.length, landedInflow: got.args.inflow });
        if (got.args.inflow > inflow) ev.allocate.warning = 'INFLOW_GREW: USDC arrived between the scan and the transaction; that part is unattributed';
        minBlock = res.receipt.blockNumber;
      }
    }

    // ---------------- buys: one per token at most, budget and cap room taken before each
    ctx = await io.ctx({ minBlock, prelude: planBlocks() });
    const s2 = await vaultState(ctx, params);
    const x2 = await crossCheck('buys', ctx, s2, planBlocks());
    if (x2.mismatch) return stop('RPC_MISMATCH', { step: 'buys', ...x2 });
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
      const data = encodeFunctionData({ abi: vaultAgentAbi, functionName: 'buy', args: [r.token, usdIn] });
      if (revertedToday(journal.data, nowSec(), 'buy', params.address, data)) {
        Object.assign(step, { decision: 'skip', why: 'SKIP_REVERTED_TODAY' });
        continue; // the next token goes on
      }
      const vctx = await io.ctx({ minBlock, prelude: planBlocks() });
      const v = await chain.preflight(vctx, { vault: params.address, token: r.token, usdIn, caller: account.address });
      step.verdict = verdictOf(v);
      if (v.unavailable) return stop('UNAVAILABLE', { step: 'buy', token: r.token, reasons: step.verdict.reasons });
      if (step.verdict.verdict !== 'GO') { // buyVerdict: market GO and the vault's agentVerdict GO
        step.decision = 'skip';
        step.why = 'NO_GO';
        continue;
      }
      // The vault does not know market hours: a GO a few minutes before the close could land after it.
      if (!chain.marketStatus(BigInt(v.source.blockTime) + cfg.closeMargin).open) {
        step.decision = 'skip';
        step.why = 'MARKET_CLOSING';
        continue;
      }
      // The same buy from the second RPC at the same block, after the same plan: it must succeed with the same result.
      const cb = await io.cross.ctx({ block: vctx.block, prelude: planBlocks() });
      const [hb1, hb2] = await Promise.all([io.blockHash(vctx.block), io.cross.blockHash(vctx.block)]);
      const b2 = hb1 && hb2 && hb1.toLowerCase() === hb2.toLowerCase() ? await chain.buyCheck(cb, params, r, usdIn, account.address) : null;
      if (!b2 || b2.ok !== true || b2.received !== v.checks.buy.received) {
        ev.cross.push({ step: `buy ${r.token}`, block: vctx.block, ok: false });
        return stop('RPC_MISMATCH', { step: 'buy', token: r.token, block: vctx.block, primary: v.checks.buy.received, cross: b2 ? (b2.code ?? b2.received) : 'block hash differs' });
      }
      ev.cross.push({ step: `buy ${r.token}`, block: vctx.block, ok: true });
      const heldBy = held();
      if (heldBy) {
        Object.assign(step, { decision: 'skip', why: heldBy });
        return 0;
      }
      if (!mode.send) {
        plan.push({ from: account.address, to: params.address, data });
        step.decision = 'planned';
      } else {
        const res = await sendTx(io, cfg, account, journal, { kind: 'buy', to: params.address, data, gas: v.checks.buy.gasWithBuffer, meta: { token: r.token, usdIn } }, nowSec);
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

// ------------------------------------------------------------------ one instance per agent (Hermes #1)

/** One lock per agent key and chain under the project's state/, whatever journal or evidence path a config names. */
export const lockPathFor = (chainId, address) => `${ROOT}state/agent-${chainId}-${getAddress(address)}.lock`;

const bootId = () => { try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { return null; } };
/** Start time of a process (field 22 of /proc/<pid>/stat), or null when unknown. */
function startOf(pid) {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return s.slice(s.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch {
    return null;
  }
}
/** The lock's holder: undefined when there is no lock file, null when it cannot be read (counts as running). */
function readHolder(path) {
  try {
    const h = JSON.parse(readFileSync(path, 'utf8'));
    return h && typeof h === 'object' ? h : null;
  } catch (e) {
    return e.code === 'ENOENT' ? undefined : null;
  }
}
const sameHolder = (a, b) => !!a && !!b && a.pid === b.pid && a.start === b.start && a.boot === b.boot && a.at === b.at;
/** Is the holder still running? Anything unclear says yes (the second instance exits rather than guess). */
function holderAlive(h) {
  if (!h || !Number.isInteger(h.pid) || h.pid <= 0) return true;
  const boot = bootId();
  if (h.boot && boot && h.boot !== boot) return false; // the machine restarted since
  try {
    process.kill(h.pid, 0);
  } catch (e) {
    if (e.code === 'ESRCH') return false; // no such process (EPERM: it exists)
  }
  const start = startOf(h.pid);
  return !(h.start && start && start !== h.start); // a different start time: the pid now belongs to another process
}
/** Remove a lock whose holder no longer runs, one remover at a time (the .break file); anything else is left alone. */
function breakStale(path, holder) {
  const breaker = `${path}.break`;
  try {
    writeFileSync(breaker, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if (e.code === 'EEXIST') return;
    throw e;
  }
  try {
    const now = readHolder(path);
    if (now && sameHolder(now, holder) && !holderAlive(now)) unlinkSync(path);
  } finally {
    unlinkSync(breaker);
  }
}

/**
 * Exclusive lock for one agent (send mode). The lock file appears whole or not at all (a hard link of a complete temp
 * file, which fails when the lock exists) and names its holder: pid, process start time, boot id. A holder that no
 * longer runs (crash, kill -9, reboot) leaves a stale lock that the next start removes. Returns { release } when
 * taken, { held } (the holder, or null when unreadable) when another instance has it.
 */
export function acquireLock(path, meta = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const me = { pid: process.pid, start: startOf(process.pid), boot: bootId(), at: new Date().toISOString(), ...meta };
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(me), { flag: 'wx', mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        linkSync(tmp, path);
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          process.removeListener('exit', release);
          if (sameHolder(readHolder(path), me)) unlinkSync(path);
        };
        process.once('exit', release);
        return { release, holder: me };
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      const holder = readHolder(path);
      if (holder === undefined) continue; // released in between: try again
      if (holderAlive(holder)) return { held: holder };
      breakStale(path, holder);
    }
    return { held: readHolder(path) ?? null };
  } finally {
    unlinkSync(tmp);
  }
}

/** One JSON line per run in send mode (the timer's runs), appended to cfg.runLog (mode 600). Dry-run writes none. */
function runLine(cfg, mode, entry) {
  if (!mode.send) return;
  const file = cfg.runLog.startsWith('/') ? cfg.runLog : `${ROOT}${cfg.runLog}`;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${chain.toJson(entry)}\n`, { mode: 0o600 });
}

/** The run log entry of a cycle: decision skip | sent | planned | no-tx | stopped, and why. */
export function summaryOf(ev) {
  const a = ev.allocate;
  const skips = [a?.why, a?.truncated?.why, a?.dust?.why, ...ev.buys.map((b) => b.why)].filter(Boolean);
  const planned = ev.allocate?.decision === 'planned' || ev.buys.some((b) => b.decision === 'planned');
  const decision = ev.stopped ? 'stopped' : ev.idle ? 'skip' : ev.sent.length ? 'sent' : planned ? 'planned' : 'no-tx';
  const why = ev.stopped?.why ?? ev.idle?.why ?? (skips.length ? [...new Set(skips)].join(' ') : null);
  const allocate = a ? {
    decision: a.decision ?? null, why: a.why ?? null, refs: a.refs.length,
    ...(a.truncated ? { refsLeftOut: a.truncated.refsLeftOut, usdLeftOut: a.truncated.usdLeftOut } : {}),
    ...(a.dust ? { dustIgnored: a.dust.transfers, dustUsd: a.dust.usd } : {}),
  } : null;
  return { at: ev.at, mode: ev.mode, code: ev.code, decision, why, block: ev.state?.block ?? null, tx: ev.sent, ...(allocate ? { allocate } : {}) };
}

/**
 * The agent: runs (one, or every mode.every seconds until a cycle does not end 0). Each run passes the gate first (kill
 * switch, market hours: nothing read, exit 0); then, in send mode, the agent's lock (a second send instance gets exit 2
 * at once, before reading the chain). Prints one line per run and, in send mode, appends it to the run log.
 * Returns the exit code.
 */
export async function runAgent({ cfg, mode, io, account, vault, lockPath = lockPathFor(cfg.server.chainId, account.address), log = console.log, now = () => new Date() }) {
  const head = `${mode.send ? 'send' : DRY_RUN_LABEL} | ${cfg.server.network} vault ${vault} agent ${account.address}`;
  const label = mode.send ? 'send' : 'dry-run';
  let lock = null;
  try {
    for (;;) {
      const at = now();
      const g = gate(cfg, at);
      if (g) {
        log(`${head} | skip ${g.why}: ${g.detail}`);
        runLine(cfg, mode, { at: at.toISOString(), mode: label, code: 0, decision: 'skip', why: g.why, detail: g.detail, block: null, tx: [] });
        if (!mode.every || g.why === 'KILL_SWITCH') return 0;
      } else {
        if (mode.send && !lock) {
          lock = acquireLock(lockPath, { agent: account.address, chainId: cfg.server.chainId });
          if (!lock.release) {
            const h = lock.held;
            log(`agent refused: another agent instance holds ${lockPath} (${h ? `pid ${h.pid}, since ${h.at}` : 'lock file unreadable'}${existsSync(`${lockPath}.break`) ? `; ${lockPath}.break exists` : ''}). Nothing read or sent. A lock whose process no longer runs is removed at the next start; remove it by hand only when no agent runs.`);
            runLine(cfg, mode, { at: at.toISOString(), mode: label, code: 2, decision: 'refused', why: 'LOCK_HELD', block: null, tx: [] });
            return 2;
          }
        }
        const { code, ev } = await runCycle({ cfg, mode, io, account, vault, now });
        log(line(ev));
        runLine(cfg, mode, summaryOf(ev));
        if (code !== 0 || !mode.every) return code;
      }
      await sleep(mode.every * 1000);
    }
  } finally {
    lock?.release?.();
  }
}

// ------------------------------------------------------------------ CLI

function line(ev) {
  const usd = (x) => `$${formatUsd(BigInt(x))}`;
  const a = ev.allocate;
  const parts = [`${ev.label} | ${ev.network} vault ${ev.vault} agent ${ev.agent}`];
  if (ev.journal.length) parts.push(`journal ${ev.journal.map((j) => `${j.kind} ${j.status}`).join(', ')}`);
  const i = ev.idle;
  if (i) {
    const inflow = { NO_INFLOW_BUDGET_UNDER_MINIMUM: 'no inflow', INFLOW_UNDER_MIN_ALLOCATE: `inflow ${usd(i.inflow ?? 0n)}${i.counted !== undefined ? ` (${usd(i.counted)} without dust)` : ''} under minAllocateUsd${a?.dust ? `, DUST_IGNORED ${a.dust.transfers} transfers $${a.dust.usd}` : ''}`, ALLOCATE_DAILY_CAP: `inflow ${usd(i.inflow ?? 0n)}, allocate cap of the UTC day reached` }[i.why];
    parts.push(`skip ${i.why} (${i.why === 'DAILY_TX_CAP' ? `${i.sentToday} of ${i.max} tx sent this UTC day` : `${inflow}, budget left ${usd(i.budgetLeft)} < vault minimum ${usd(i.minBuy)}, block ${ev.state?.block}`})`);
  } else if (a) parts.push(`allocate ${a.decision ?? 'not done'}${a.why ? ` ${a.why}` : ''} (inflow ${usd(a.inflow)}, ${a.refs.length} ref${a.refs.length === 1 ? '' : 's'}${a.dust ? `, DUST_IGNORED ${a.dust.transfers} transfers $${a.dust.usd}` : ''}${a.truncated ? `, REFS_TRUNCATED ${a.truncated.refsLeftOut} refs $${a.truncated.usdLeftOut} left unattributed` : ''}${a.tx?.hash ? `, tx ${a.tx.hash}` : ''})`);
  else if (ev.state) parts.push('allocate: no inflow');
  for (const b of ev.buys) parts.push(`buy ${b.token} ${usd(b.usdIn)}: ${b.decision}${b.why ? ` ${b.why}` : ''}${b.verdict?.reasons?.length ? ` [${b.verdict.reasons.join(' ')}]` : ''}${b.tx?.hash ? ` tx ${b.tx.hash}` : ''}`);
  if (ev.stopped) parts.push(`STOPPED ${ev.stopped.why}${/^(JOURNAL_|RPC_MISMATCH)/.test(ev.stopped.why) && ev.stopped.detail ? `: ${ev.stopped.detail}` : ''}${ev.stopped.why === 'RPC_MISMATCH' ? ` (${ev.stopped.step}${ev.stopped.mismatch ? ` ${ev.stopped.mismatch}` : ''})` : ''}`);
  return `${parts.join(' | ')}${ev.file ? `\nevidence ${ev.file.replace(ROOT, '')}` : ''}`;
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
  const io = liveIo(chain.client(cfg.server.rpc, cfg.server.chainId), cfg.server.chainId, { cross: chain.client(cfg.crossRpc, cfg.server.chainId) });
  return runAgent({ cfg, mode, io, account, vault });
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error(`agent stopped: ${chain.redact(e?.message ?? String(e))}`);
    process.exit(1);
  });
}
