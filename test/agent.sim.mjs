// agent.mjs against Base mainnet state through eth_simulateV1, plus read-only runs on live Base Sepolia. NOTHING IS
// BROADCAST: the test chain below lives inside eth_simulateV1 calls on the pinned fixture block; agent send mode signs
// with a throwaway key generated here and the signed transaction is landed inside that simulation. No key of this
// project signs anything; the real keys are read only to check that no output contains them.
//
//   node test/agent.sim.mjs            (RPC=<url> to change the Base endpoint)
//
// Groups: A pure rules | B one vault through dry-run and send cycles (allocate, buys, budget, cap) | C market closed
// and closing | D preflight NO_GO per token | E allocate and key fail-closed | F send faults (nonce gap, gas cap, ETH,
// rejected, pending, lost answer, revert, foreign nonce, foreign journal) | G RPC failures | H CLI and live Sepolia
// (read only) | L leaks over everything printed and written.
//
// Exit codes: 0 all pass | 1 an agent.mjs assertion failed | 2 harness failure (RPC, a prelude that did not run).
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  encodeDeployData, encodeFunctionData, getContractAddress, getAddress, keccak256, parseAbi, parseEventLogs, parseGwei, parseSignature,
  parseTransaction, recoverTransactionAddress, toHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { compileWithMocks } from '../lib/build.mjs';
import * as chain from '../lib/chain.mjs';
import * as S from './sim-vault.mjs';
import { runCycle, modeFrom, loadAgentConfig, errorName, liveIo, vaultAgentAbi, MAINNET, CLOSE_MARGIN } from '../agent.mjs';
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
const EV_DIR = join(TMP, 'evidence');
const secrets = []; // [label, hex body] of every key that must never be written
const throwaway = (label) => { const k = generatePrivateKey(); secrets.push([label, k.slice(2).toLowerCase()]); return k; };
function finish(code, note) {
  const evidence = () => chain.toJson({ at: new Date().toISOString(), passed: results.filter((r) => r.pass).length, failed: results.filter((r) => !r.pass).length, note, info, results }, 1);
  writeFileSync(`${ROOT}evidence/t10_agent_result.json`, evidence());
  const failed = results.filter((r) => !r.pass).length;
  say(`\n${results.length - failed}/${results.length} pass${note ? ` | ${note}` : ''} | written to evidence/t10_agent_result.json`);
  rmSync(TMP, { recursive: true, force: true });
  process.exit(code);
}
const harness = (msg) => {
  say(`FAIL [HARNESS] ${chain.redact(String(msg))}`);
  finish(2, `harness: ${chain.redact(String(msg)).slice(0, 300)}`);
};

// ------------------------------------------------------------------ the vault inside a simulation

let C; let pub; let T; let TOKENS; let CAL; let usdcDomain;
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

/**
 * The test chain: base blocks (prelude, payments) plus a history of landed blocks, all re-run inside eth_simulateV1
 * on every read. Implements agent.mjs's io. f = faults: queue of broadcast modes ('ok' | 'reject' = the node refuses,
 * nothing lands | 'pending' = in the mempool, not mined | 'lost' = lands, the answer is lost | 'blackout' = the owner
 * blacks the token out first, then it lands), pendingExtra (a foreign pending tx), fees, balance, l1, ctxThrows,
 * ctxDownFrom (the n-th ctx and later read through a dead RPC), onBroadcast (called with the hash before landing).
 */
function simChain({ base, agent, owner, vault }) {
  const history = [];
  const receipts = new Map();
  const mempool = new Map();
  const f = {
    queue: [], pendingExtra: 0, balance: 10n ** 16n, l1: 30_000_000_000n, ctxThrows: false, ctxDownFrom: 0, onBroadcast: null,
    fees: { baseFeePerGas: 5_000_000n, maxFeePerGas: 11_000_000n, maxPriorityFeePerGas: 1_000_000n },
  };
  const stats = { sendRaw: 0, landed: 0, ctx: 0, nonces: [] };
  let mined = 0;
  const all = () => [...base, ...history];
  const downPub = {
    chain: pub.chain, getChainId: () => pub.getChainId(), getBlockNumber: () => pub.getBlockNumber(),
    request: async () => { throw new Error(`HTTP request failed.\n\nURL: ${FAKE_RPC}\nRequest body: {"method":"eth_simulateV1"}\nDetails: down`); },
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
    async ctx({ prelude: extra } = {}) {
      stats.ctx += 1;
      if (f.ctxThrows) throw new Error(`HTTP request failed.\n\nURL: ${FAKE_RPC}\nDetails: fetch failed`);
      const p = f.ctxDownFrom && stats.ctx >= f.ctxDownFrom ? downPub : pub;
      return chain.context(p, { block: FIX, prelude: [...all(), ...(extra ?? [])], tip: FIX + BigInt(all().length) });
    },
    async logs({ address, abi, eventName, args = {}, fromBlock, toBlock }) {
      const out = await runBlocks(all());
      const raw = out.flatMap((b) => b.calls.flatMap((c) => c.logs ?? [])).map((l) => ({ ...l, blockNumber: BigInt(l.blockNumber), logIndex: Number(l.logIndex) }));
      return parseEventLogs({ abi, logs: raw, eventName, strict: true }).filter((l) => same(l.address, address) && l.blockNumber >= fromBlock && l.blockNumber <= toBlock
        && Object.entries(args).every(([k, v]) => [v].flat().some((x) => same(x, l.args[k]))));
    },
    receipt: async (hash) => receipts.get(hash) ?? null,
    tx: async (hash) => (mempool.has(hash) ? { hash } : null),
    async nonce(address, tag) {
      if (!same(address, agent)) return 0;
      return tag === 'pending' ? mined + mempool.size + f.pendingExtra : mined;
    },
    balance: async () => f.balance,
    fees: async () => ({ ...f.fees }),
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
      await landTx(hash, from, tx);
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

/** A fresh vault (fresh roles, fresh agent key) with base = prelude + one payment block. */
async function scenario({ time = T.open, answers, updatedAts, pays, extraBase = () => [] }) {
  const agentAcct = privateKeyToAccount(throwaway('a throwaway agent key of this run'));
  const roles = { owner: S.fresh(), agent: agentAcct.address, opex: S.fresh() };
  const p = prelude({ ...roles, time, answers, updatedAts });
  const base = [...p.blocks];
  if (pays) base.push(await payBlock(p.vault, pays));
  base.push(...extraBase(p));
  const out = await runBlocks(base);
  out.forEach((b, i) => { if (fail(b) >= 0) harness(`scenario prelude block ${i} call ${fail(b)} failed`); });
  const sim = simChain({ base, agent: agentAcct.address, owner: roles.owner, vault: p.vault });
  return { ...p, ...roles, agentAcct, sim };
}

let cfgSeq = 0;
function simCfg(over = {}) {
  cfgSeq += 1;
  return {
    path: '(test)', server: { network: 'base', chainId: MAINNET }, agent: null, maxBuy: USD, maxFeeWei: parseGwei('0.05'),
    receiptTimeoutSec: 1, dropAfterSec: 600, logChunk: 10_000n, evidenceDir: EV_DIR, journal: join(TMP, `journal-${cfgSeq}.json`), ...over,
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
  const cfgFile = (o) => { const p = join(TMP, `cfg-${Math.random()}.json`); writeFileSync(p, JSON.stringify({ server: 'config/server.base-sepolia.json', ...o })); return p; };
  eq(g, 'config: maxBuyUsd must be whole cents, agent address EIP-55, server path present', [
    throws(() => loadAgentConfig(cfgFile({ maxBuyUsd: '0.505', agent: { keyVar: 'K', address: '0xfb2594F5B5514b862aBCE8E5FbCdC3774150584b' } })), /whole cents/),
    throws(() => loadAgentConfig(cfgFile({ agent: { keyVar: 'K', address: '0xfb2594f5b5514b862abce8e5fbcdc3774150584b' } })), /EIP-55/),
    throws(() => loadAgentConfig(cfgFile({ server: undefined })), /server/),
    throws(() => loadAgentConfig(cfgFile({ maxFeeGwei: '0', agent: { keyVar: 'K', address: '0xfb2594F5B5514b862aBCE8E5FbCdC3774150584b' } })), /above 0/),
  ], [true, true, true, true]);
  const m = loadAgentConfig(MAINNET_CFG);
  eq(g, 'mainnet agent config: chain 8453, agent = the T10 agent from the server config, key from the root-only env file', [m.server.chainId, m.agent.address, m.agent.envFile, m.agent.keyVar],
    [8453, '0x66e2311EB58a1C12189DF9fD2EFb5b3452F80AEd', '/etc/stocksmaxxing/server.env', 'AGENT_PRIVATE_KEY']);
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
  eq(g, 'dry-run: the evidence file is the cycle record', readFileSync(dry.ev.file, 'utf8').trim() === chain.toJson(dry.ev, 2), true);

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
  eq(g, 'send: tx gas = simulated gas x 1.25 (buy gas from preflight, under the 600k cap)', j.done.every((e) => BigInt(e.gas) > 0n && BigInt(e.gas) <= chain.GAS.limit * 5n) && s1.ev.buys.slice(0, 2).every((b) => b.verdict?.gas != null && BigInt(b.verdict.gas) <= chain.GAS.limit), true);

  const s2 = await cycle(sc, cfg, SEND);
  eq(g, 'next cycle, nothing new: no allocate, every buy skipped on budget ($0.34 left), nothing sent', [s2.code, s2.ev.allocate, decisions(s2.ev).map((d) => d[3]), sc.sim.stats.sendRaw],
    [0, null, ['BUDGET_LEFT_UNDER_MINIMUM', 'BUDGET_LEFT_UNDER_MINIMUM', 'BUDGET_LEFT_UNDER_MINIMUM'], 3]);

  // $0.50 more (x402): opex already at the daily cap -> invest + 0.35 = $1.69, cap 40% = $0.676 per token.
  await sc.sim.pay([{ acct: payerA, value: USD }]);
  const s3 = await cycle(sc, cfg, SEND);
  eq(g, 'second payment: allocate with 1 ref; tokens 1-2 skipped on the 40% cap ($0.176 room), token 3 bought', [s3.code, s3.ev.allocate?.refs.length, s3.ev.allocate?.landed?.inflow, s3.ev.allocate?.landed?.investTo, decisions(s3.ev)],
    [0, 1, USD, 1_690_000n, [[t1, 170_000n, 'skip', 'CAP_ROOM_UNDER_MINIMUM'], [t2, 170_000n, 'skip', 'CAP_ROOM_UNDER_MINIMUM'], [t3, USD, 'sent', null]]]);
  eq(g, 'cap room = investTotal x 40% - spent, and every buy kept spent within it', [s3.ev.buys[0].capRoom, (await sc.sim.events('Purchased')).length, await sc.sim.read('spentTotal')], [176_000n, 3, 1_500_000n]);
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
  // 2 minutes before the 16:00 ET close on the same trading day.
  const close = T.open + 5n * 3600n;
  const soon = close - 120n;
  if (!chain.marketStatus(soon).open || chain.marketStatus(soon + CLOSE_MARGIN).open) harness(`close-soon time ${soon} is not 2 min before a close`);
  const cs = await scenario({ time: soon, pays });
  const c = await cycle(cs, simCfg(), DRY);
  eq(g, '2 min before the close: preflight GO, but no buy (closed within the 5 min margin)', [c.code, c.ev.buys.map((b) => [b.verdict?.verdict, b.decision, b.why])],
    [0, [['GO', 'skip', 'MARKET_CLOSING'], ['GO', 'skip', 'MARKET_CLOSING'], ['GO', 'skip', 'MARKET_CLOSING']]]);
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

// ------------------------------------------------------------------ E allocate and key fail-closed

async function allocateChecks() {
  const g = 'E fail-closed';
  // USDC on the vault without a Transfer (balance override): the logs do not explain it.
  const un = await scenario({ extraBase: (p) => [{ stateOverrides: { [USDC]: { stateDiff: { [S.slotOf(p.vault)]: toHex(3_000_000n, { size: 32 }) } } }, calls: [] }] });
  const u = await cycle(un, simCfg(), DRY);
  eq(g, 'inflow the logs do not explain -> stop INFLOW_UNEXPLAINED, no allocate simulated, no buy judged', [u.code, u.ev.stopped?.why, u.ev.allocate?.simulated ?? null, u.ev.buys.length], [1, 'INFLOW_UNEXPLAINED', null, 0]);

  // A real x402 payment, then USDC paused: allocate (opex transfer) would revert.
  const pays = [{ acct: privateKeyToAccount(generatePrivateKey()), value: 5_000_000n }];
  const pz = await scenario({ pays, extraBase: () => [{ stateOverrides: { [USDC]: { stateDiff: { [USDC_PAUSE_SLOT]: toHex(1n << 160n, { size: 32 }) } } }, calls: [] }] });
  const pcfg = simCfg();
  const p = await cycle(pz, pcfg, SEND);
  eq(g, 'allocate reverts in eth_simulateV1 -> stop ALLOCATE_SIM_REVERTS before any signing (send mode)', [p.code, p.ev.stopped?.why, p.ev.stopped?.code, pz.sim.stats.sendRaw, existsSync(pcfg.journal)], [1, 'ALLOCATE_SIM_REVERTS', 'EXTERNAL_REVERT', 0, false]);

  const ok = await scenario({ pays });
  const other = privateKeyToAccount(throwaway('a non-agent key'));
  const k = await runCycle({ cfg: simCfg(), mode: SEND, io: ok.sim.io, account: other, vault: ok.vault });
  eq(g, 'a key that is not vault.agent() -> refused (exit 2) before any allocate or buy', [k.code, k.ev.stopped?.why, k.ev.allocate, k.ev.buys.length, ok.sim.stats.sendRaw], [2, 'KEY_NOT_VAULT_AGENT', null, 0, 0]);

  const st = await cycle(ok, simCfg(), DRY, { now: () => new Date(Number(T.open + 600n) * 1000) });
  eq(g, 'pinned block 10 min behind the clock -> stop BLOCK_STALE', [st.code, st.ev.stopped?.why, st.ev.allocate], [1, 'BLOCK_STALE', null]);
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
  eq(g, 'maxFeePerGas over the cap -> stop GAS_PRICE_OVER_CAP, nothing signed', [r.code, r.ev.stopped?.why, stats.sendRaw], [1, 'GAS_PRICE_OVER_CAP', 0]);
  f.fees.maxFeePerGas = 11_000_000n;

  const bal = f.balance;
  f.balance = 1_000n;
  r = await cycle(sc, cfg, SEND);
  eq(g, 'agent ETH < gas x maxFee + 2 x L1 fee -> stop AGENT_ETH_LOW, nothing signed', [r.code, r.ev.stopped?.why, stats.sendRaw], [1, 'AGENT_ETH_LOW', 0]);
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
  r = await cycle(sc, { ...cfg, dropAfterSec: 0 }, SEND);
  const h2 = r.ev.stopped?.hash;
  eq(g, 'after dropAfterSec: the dropped hash is recorded, allocate signed again (same nonce 0), still no receipt -> TX_UNKNOWN', [r.code, r.ev.journal.map((e) => e.status), r.ev.stopped?.why, stats.sendRaw, h2 !== h1, stats.nonces],
    [1, ['dropped'], 'TX_UNKNOWN', 2, true, [0, 0]]);

  r = await cycle(sc, cfg, SEND);
  eq(g, 'tx in the mempool -> stop TX_PENDING, nothing resent', [r.code, r.ev.stopped?.why, r.ev.stopped?.hash === h2, stats.sendRaw], [1, 'TX_PENDING', true, 2]);

  await sc.sim.mine();
  const jText = readFileSync(cfg.journal, 'utf8');
  const d = await cycle(sc, cfg, DRY);
  eq(g, 'dry-run after it was mined: resolves it from the receipt for its report, but leaves the journal file untouched and sends nothing', [d.ev.journal.map((e) => e.status), readFileSync(cfg.journal, 'utf8') === jText, stats.sendRaw],
    [['success'], true, 2]);
  f.queue.push('lost');
  r = await cycle(sc, cfg, SEND);
  eq(g, 'mined later: the journal resolves it from the receipt (no second allocate); the first buy lands but its answer is lost -> stop TX_UNKNOWN, tokens 2-3 untouched', [r.code, r.ev.journal.map((e) => [e.kind, e.status]), r.ev.allocate, r.ev.stopped?.why, r.ev.buys.length, (await sc.sim.events('Allocated')).length, stats.sendRaw],
    [1, [['allocate', 'success']], null, 'TX_UNKNOWN', 1, 1, 3]);

  f.queue.push('blackout');
  r = await cycle(sc, cfg, SEND);
  eq(g, 'lost buy resolved as success from its receipt; the next buy reverts on chain (blackout set in between) -> stop TX_REVERTED, reason Blackout decoded', [r.code, r.ev.journal.map((e) => [e.kind, e.status]), r.ev.stopped?.why, r.ev.stopped?.reason, r.ev.buys.length, stats.sendRaw],
    [1, [['buy', 'success']], 'TX_REVERTED', 'Blackout', 1, 4]);
  eq(g, 'the reverted tx is in the journal as reverted with its reason; nothing pending', [journalOf(cfg).done.at(-1)?.status, journalOf(cfg).done.at(-1)?.reason, journalOf(cfg).pending.length], ['reverted', 'Blackout', 0]);

  r = await cycle(sc, cfg, SEND);
  eq(g, 'next cycle: token 1 NO_GO (BLACKOUT), tokens 2 and 3 bought; one buy per token per cycle', [r.code, decisions(r.ev).map((d) => [d[2], d[3]]), reasonsOf(r.ev.buys[0]).includes('BLACKOUT'), stats.sendRaw],
    [0, [['skip', 'NO_GO'], ['sent', null], ['sent', null]], true, 6]);
  eq(g, 'on chain: 1 allocate, token 1 bought once (the lost-answer buy), tokens 2-3 once each', (await sc.sim.events('Purchased')).map((e) => e.args.token).sort(), [t1, t2, t3].sort());

  const jf = journalOf(cfg);
  jf.pending.push({ hash: keccak256(toHex('foreign')), nonce: 0, kind: 'buy', sentAt: Math.floor(Date.now() / 1000) });
  writeFileSync(cfg.journal, chain.toJson(jf, 2));
  r = await cycle(sc, cfg, SEND);
  eq(g, 'a journal hash with no receipt whose nonce is already used -> stop NONCE_USED_ELSEWHERE, nothing sent', [r.code, r.ev.stopped?.why, stats.sendRaw], [1, 'NONCE_USED_ELSEWHERE', 6]);

  const other = privateKeyToAccount(throwaway('a non-agent key'));
  r = await runCycle({ cfg, mode: SEND, io: sc.sim.io, account: other, vault: sc.vault });
  eq(g, "another agent's journal file -> stop, nothing read or sent", [r.code, r.ev.stopped?.why, /another agent/.test(r.ev.stopped?.detail ?? ''), stats.sendRaw], [1, 'UNAVAILABLE', true, 6]);
}

// ------------------------------------------------------------------ G RPC failures

async function rpcFailures() {
  const g = 'G RPC';
  const pays = [{ acct: privateKeyToAccount(generatePrivateKey()), value: 10_000_000n }];
  const sc = await scenario({ pays });
  sc.sim.f.ctxThrows = true;
  const r = await cycle(sc, simCfg(), SEND);
  const text = readFileSync(r.ev.file, 'utf8');
  eq(g, 'RPC down at the start -> stop UNAVAILABLE (exit 1); evidence carries [url], never the RPC URL', [r.code, r.ev.stopped?.why, text.includes('FAKEKEY') || text.includes('127.0.0.1:9'), text.includes('[url]')], [1, 'UNAVAILABLE', false, true]);
  sc.sim.f.ctxThrows = false;

  sc.sim.f.ctxDownFrom = sc.sim.stats.ctx + 3; // cycle ctx, buys ctx, then the first preflight reads through a dead RPC
  const p = await cycle(sc, simCfg(), DRY);
  const ptext = readFileSync(p.ev.file, 'utf8');
  eq(g, 'preflight unavailable for token 1 -> the cycle stops (no skip to the next token)', [p.code, p.ev.stopped?.why, p.ev.stopped?.step, p.ev.buys.length, p.ev.buys[0]?.verdict?.unavailable, ptext.includes('FAKEKEY')], [1, 'UNAVAILABLE', 'buy', 1, true, false]);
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
  r = cli([MAINNET_CFG]);
  eq(g, 'mainnet config, dry-run: the real agent key loads, then refused (exit 2): no deployments/base.json, no vault yet', [r.code, /belum dideploy/.test(r.out)], [2, true]);
  r = cli([MAINNET_CFG], { AGENT_PRIVATE_KEY: throwaway('a wrong agent key given to the CLI') });
  eq(g, 'mainnet config with a key that is not the agent in the environment -> refused, names the address only', [r.code, /not the key of agent 0x66e2311EB58a1C12189DF9fD2EFb5b3452F80AEd/.test(r.out)], [2, true]);

  // Live Base Sepolia, dry-run, in process: the real liveIo (log scan in chunks, head - 3) against the real vault.
  const scfg = loadAgentConfig(SEPOLIA_CFG);
  const vault = SEPOLIA_VAULT;
  if (existsSync(`${ROOT}${scfg.server.deployment}`)) eq('H Sepolia', 'the pinned Sepolia vault is the one in the deploy record', vaultFromDeployment(scfg.server), SEPOLIA_VAULT);
  const spub = chain.client(scfg.server.rpc, scfg.server.chainId);
  const agentAddr = scfg.agent.address;
  const n0 = await Promise.all([spub.getTransactionCount({ address: agentAddr }), spub.getTransactionCount({ address: agentAddr, blockTag: 'pending' })]);
  const cfg = { ...scfg, evidenceDir: EV_DIR, journal: join(TMP, 'journal-sepolia.json') };
  const live = await runCycle({ cfg, mode: DRY, io: liveIo(spub, scfg.server.chainId), account: { address: agentAddr }, vault });
  const n1 = await Promise.all([spub.getTransactionCount({ address: agentAddr }), spub.getTransactionCount({ address: agentAddr, blockTag: 'pending' })]);
  const a = live.ev.allocate;
  info.sepolia = { vault, block: live.ev.state?.block, inflow: a?.inflow ?? 0n, refs: a?.refs?.map((x) => x.tx), buys: decisions(live.ev), stopped: live.ev.stopped };
  record('H Sepolia', 'live Sepolia dry-run (read only): cycle completes, nothing sent, agent nonce unchanged (latest and pending), no journal written',
    live.code === 0 && live.ev.sent.length === 0 && show(n0) === show(n1) && !existsSync(cfg.journal), `code ${live.code}, nonce ${show(n0)} -> ${show(n1)}, stopped ${show(live.ev.stopped)}`);
  if (a) {
    record('H Sepolia', 'live Sepolia: every planned ref is a real AuthorizationUsed + Transfer to the vault; refs = inflow when no plain transfer', a.transfersIn === a.inflow && a.refs.every((x) => /^0x[0-9a-f]{64}$/.test(x.tx)) && a.simulated?.ok === true,
      `inflow ${a.inflow}, refs ${a.refs.length} (${a.refs.map((x) => x.tx.slice(0, 10)).join(', ')}), T10 payment ${a.refs.some((x) => x.tx === SEPOLIA_PAID_TX) ? 'found' : 'not in this window (already allocated?)'}`);
  } else {
    record('H Sepolia', 'live Sepolia: no inflow to allocate (already allocated)', live.ev.state?.balance === live.ev.state?.recorded, show(live.ev.state));
  }

  // The full CLI path with the testnet key file, dry-run. The mutation runner's copy has no .env: then it is skipped.
  if (existsSync(`${ROOT}.env`)) {
    const tcfg = join(TMP, 'agent.sepolia.json');
    writeFileSync(tcfg, JSON.stringify({ ...JSON.parse(readFileSync(`${ROOT}${SEPOLIA_CFG}`, 'utf8')), evidenceDir: EV_DIR, journal: join(TMP, 'journal-cli.json') }));
    const c0 = await Promise.all([spub.getTransactionCount({ address: agentAddr }), spub.getTransactionCount({ address: agentAddr, blockTag: 'pending' })]);
    r = cli([tcfg]);
    const c1 = await Promise.all([spub.getTransactionCount({ address: agentAddr }), spub.getTransactionCount({ address: agentAddr, blockTag: 'pending' })]);
    record(g, 'CLI dry-run on live Sepolia with the testnet key from .env: exit 0, one summary line, agent nonce unchanged, no journal', r.code === 0 && /^dry-run base-sepolia vault /m.test(r.out) && show(c0) === show(c1) && !existsSync(join(TMP, 'journal-cli.json')), `${r.out.split('\n')[0].slice(0, 140)} | nonce ${show(c0)} -> ${show(c1)}`);
  } else {
    record(g, 'CLI dry-run on live Sepolia with the testnet key: skipped (no .env in this copy)', true, 'skipped');
  }
}

// ------------------------------------------------------------------ L leaks

function leaks() {
  const files = readdirSync(TMP, { recursive: true }).map((p) => join(TMP, p)).filter((p) => /\.json$/.test(p));
  const texts = [...printed, ...files.map((p) => readFileSync(p, 'utf8'))].map((t) => t.toLowerCase());
  const found = secrets.filter(([, hex]) => hex && texts.some((t) => t.includes(hex)));
  record('L leaks', `no private key (${secrets.length}: throwaway agent keys, the real agent key, the testnet key) in ${printed.length} printed lines or ${files.length} evidence/journal files`, found.length === 0, found.map(([l]) => l).join(', '));
  const hosts = texts.filter((t) => t.includes('fakekey') || t.includes('127.0.0.1:9') || t.includes(RPC_HOST) || t.includes(SEPOLIA_HOST));
  record('L leaks', 'no RPC URL (fake or real) in any output or file', hosts.length === 0, `${hosts.length} hits`);
}

// ------------------------------------------------------------------ main

try {
  C = compileWithMocks();
  pub = chain.client(RPC, MAINNET);
  T = S.times();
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
  await allocateChecks();
  await sendFaults();
  await rpcFailures();
  await cliAndSepolia();
  leaks();
} catch (e) {
  harness(e.stack ?? e.message);
}
finish(results.some((r) => !r.pass) ? 1 : 0);
