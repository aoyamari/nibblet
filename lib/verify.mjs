// lib/verify.mjs (T8): the public verifier. READ ONLY: it signs and sends nothing.
//
// From the vault's deploy block to one pinned block (the lower head of two providers, 3 back), it rebuilds where the
// vault's money came from and where it went, and checks that against the vault's own getters:
//   - every native USDC Transfer INTO the vault, classed by the agent's rule (agent.mjs:316-318):
//       x402   the sender's USDC AuthorizationUsed is the log right before the Transfer in the same tx (EIP-3009, as
//              x402 settles). From a vault role (owner, agent, opexWallet): "self-payment, test not traction".
//       seed   a plain transfer from a builder address (default: vault.owner()): "builder seed, not revenue".
//       other  anything else (a plain transfer from someone else): "unattributed inflow, not revenue".
//   - every USDC Transfer OUT of the vault: opex (to opexWallet, in an Allocated tx, = its opex) or a buy (in a
//     Purchased tx, = its usdIn). Anything else is a problem.
//   - every vault event: Allocated (with the inflows it took: the ones logged after the previous Allocated), Purchased
//     (token, amount in and out, the allocations its spent range [spentFrom, spentTo) falls in, and fundedBy), BlackoutSet.
// fundedBy: the overlap of a purchase's spent range with each allocation's invest range [investFrom, investTo) is exact
// (the vault keeps both ranges). Within one allocation the invest budget is a share of the whole inflow, so the split
// of that overlap over the allocation's inflows is pro rata: "approx" unless the allocation had a single inflow.
//
// Two providers: the primary scans logs (eth_getLogs). The cross provider (the public base.org endpoint refuses
// eth_getLogs) reads every transaction found again from its own receipt, and both read the vault state and balances
// at the pinned block. Any difference, or a primary log its own receipt does not have, makes the status MISMATCH.
// Otherwise a failed consistency check makes it PROBLEMS, else OK.
//
// The report holds addresses, hashes, amounts and labels only: no RPC URL, no key. Errors (an RPC down) are thrown
// for the caller, who must redact them (lib/chain.mjs redact) before they reach anyone.
import { parseAbi, parseEventLogs, getAddress } from 'viem';
import * as chain from './chain.mjs';

export const LABELS = Object.freeze({
  seed: 'builder seed, not revenue',
  selfPayment: 'self-payment, test not traction',
  x402: 'x402 payment',
  other: 'unattributed inflow, not revenue',
});
/** The registrable domain of an RPC URL ("https://a.rpc-one.example/v2/KEY" -> "rpc-one.example"): no path, no query, no key. */
export const providerLabel = (url) => new URL(url).hostname.toLowerCase().split('.').slice(-2).join('.');
export const SAFE_DEPTH = 64n; // logs and receipts this many blocks behind the pin are final enough to keep
export const LOG_CHUNK = 10_000n;
export const REPORT_VERSION = 1;

export const usdcAbi = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'function balanceOf(address) view returns (uint256)',
]);
export const vaultAbi = parseAbi([
  'struct Ref { address authorizer; bytes32 nonce; uint256 amount; }',
  'event Allocated(uint256 indexed id, Ref[] refs, uint256 inflow, uint256 opex, uint256 reserve, uint256 investFrom, uint256 investTo)',
  'event Purchased(address indexed token, uint256 multiplier, uint256 clPrice, uint256 usdIn, uint256 received, uint256 spentFrom, uint256 spentTo)',
  'event BlackoutSet(address indexed token, uint256 until)',
  'function usdc() view returns (address)', 'function owner() view returns (address)', 'function agent() view returns (address)',
  'function opexWallet() view returns (address)', 'function deployBlock() view returns (uint256)', 'function tokens() view returns (address[])',
  'function recordedBalance() view returns (uint256)', 'function reservedUSDC() view returns (uint256)', 'function investTotal() view returns (uint256)',
  'function spentTotal() view returns (uint256)', 'function allocationCount() view returns (uint256)',
]);
const tokenAbi = parseAbi(['function balanceOf(address) view returns (uint256)', 'function symbol() view returns (string)']);
const TRANSFER = usdcAbi.find((x) => x.name === 'Transfer');

const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const json = (v) => chain.toJson(v);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pos = (x) => [BigInt(x.block), Number(x.logIndex)];
const byPos = (a, b) => { const [ab, al] = pos(a); const [bb, bl] = pos(b); return ab < bb ? -1 : ab > bb ? 1 : al - bl; };

/** 2100000n -> "2.10", 10000n -> "0.01", 633000n -> "0.633": USDC with at least two decimals. */
export function usd(raw) {
  const v = BigInt(raw);
  const a = v < 0n ? -v : v;
  let frac = (a % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  if (frac.length < 2) frac = frac.padEnd(2, '0');
  return `${v < 0n ? '-' : ''}${a / 1_000_000n}.${frac}`;
}
const money = (raw) => ({ raw: BigInt(raw), usd: usd(raw) });

/** Logs as the RPC gives them, or as eth_simulateV1 does: block and index as numbers. */
function norm(l) {
  return { ...l, blockNumber: BigInt(l.blockNumber), logIndex: Number(l.logIndex) };
}

/**
 * The class of one USDC Transfer into the vault, from the logs of its own receipt (agent.mjs:316 rule). Pure.
 * t = { logIndex, from }; roles = vault owner, agent, opexWallet; builders = addresses whose plain transfers are seed.
 */
export function classifyInflow(receiptLogs, t, { usdc, roles, builders }) {
  const ev = parseEventLogs({ abi: usdcAbi, logs: receiptLogs.map(norm).filter((l) => same(l.address, usdc)), strict: false });
  const used = ev.find((e) => e.eventName === 'AuthorizationUsed' && e.logIndex === t.logIndex - 1 && same(e.args.authorizer, t.from));
  if (used) {
    const self = roles.some((r) => same(r, t.from));
    return { kind: 'x402', nonce: used.args.nonce, self, label: self ? LABELS.selfPayment : LABELS.x402 };
  }
  if (builders.some((b) => same(b, t.from))) return { kind: 'seed', nonce: null, self: false, label: LABELS.seed };
  return { kind: 'other', nonce: null, self: false, label: LABELS.other };
}

/** What one receipt says about the vault: USDC in (classed) and out, and the vault's own events. Pure. */
export function receiptFacts(rc, ctx) {
  const tx = rc.transactionHash;
  const block = BigInt(rc.blockNumber);
  const logs = (rc.logs ?? []).map(norm);
  const usdcEv = parseEventLogs({ abi: usdcAbi, logs: logs.filter((l) => same(l.address, ctx.usdc)), strict: false });
  const inflows = usdcEv.filter((e) => e.eventName === 'Transfer' && same(e.args.to, ctx.vault)).map((e) => ({
    tx, block, logIndex: e.logIndex, from: getAddress(e.args.from), amount: e.args.value,
    ...classifyInflow(logs, { logIndex: e.logIndex, from: e.args.from }, ctx),
  }));
  const outflows = usdcEv.filter((e) => e.eventName === 'Transfer' && same(e.args.from, ctx.vault))
    .map((e) => ({ tx, block, logIndex: e.logIndex, to: getAddress(e.args.to), amount: e.args.value }));
  const vaultLogs = logs.filter((l) => same(l.address, ctx.vault));
  const events = parseEventLogs({ abi: vaultAbi, logs: vaultLogs, strict: false }).filter((e) => e.eventName)
    .map((e) => ({ tx, block, logIndex: e.logIndex, name: e.eventName, args: e.args }));
  return { tx, block, status: rc.status === 'success' || rc.status === '0x1' ? 'success' : 'reverted', inflows, outflows, events, undecoded: vaultLogs.length - events.length };
}

/** The parts of a purchase's spent range that each allocation's invest range paid, and how that splits over inflows. Pure. */
export function fundedBy(purchase, allocations) {
  const out = { allocations: [], inflows: [] };
  for (const a of allocations) {
    const lo = purchase.spentFrom > a.investFrom ? purchase.spentFrom : a.investFrom;
    const hi = purchase.spentTo < a.investTo ? purchase.spentTo : a.investTo;
    if (hi <= lo) continue;
    const amount = hi - lo;
    out.allocations.push({ id: a.id, amount, basis: 'exact' });
    const total = a.inflows.reduce((s, i) => s + i.amount, 0n);
    if (!total) continue;
    const exact = a.inflows.length === 1;
    let given = 0n;
    a.inflows.forEach((i, n) => {
      const share = n === a.inflows.length - 1 ? amount - given : (amount * i.amount) / total; // the remainder to the last
      given += share;
      out.inflows.push({ allocationId: a.id, tx: i.tx, from: i.from, kind: i.kind, label: i.label, amount: share, basis: exact ? 'exact' : 'approx' });
    });
  }
  return out;
}

/**
 * The report from one provider's facts and state, plus the cross-provider mismatches found while reading. Pure.
 * facts: receiptFacts of every transaction found (any order); state: readState() at the pinned block.
 */
export function buildReport({ chainId, vault, usdc, block, state, facts, mismatches = [], builders, providers = null }) {
  const ok = [];
  const check = (name, pass, detail = '') => ok.push({ name, pass: !!pass, detail });
  const landed = facts.filter((f) => f.status === 'success');
  const inflows = landed.flatMap((f) => f.inflows).sort(byPos);
  const outflows = landed.flatMap((f) => f.outflows).sort(byPos);
  const events = landed.flatMap((f) => f.events).sort(byPos);
  const eventsOf = (tx) => events.filter((e) => e.tx === tx);

  // Allocations take the inflows logged since the previous Allocated.
  const allocations = [];
  let pending = [];
  for (const x of [...inflows.map((i) => ({ ...i, what: 'in' })), ...events.filter((e) => e.name === 'Allocated').map((e) => ({ ...e, what: 'alloc' }))].sort(byPos)) {
    if (x.what === 'in') { pending.push(x); continue; }
    const a = x.args;
    const taken = pending.map(({ what, ...i }) => i); // eslint-disable-line no-unused-vars
    pending = [];
    const refs = a.refs.map((r) => {
      const backing = taken.find((i) => i.kind === 'x402' && same(i.from, r.authorizer) && i.nonce === r.nonce && i.amount === r.amount);
      return { authorizer: getAddress(r.authorizer), nonce: r.nonce, amount: r.amount, backed: !!backing, tx: backing?.tx ?? null };
    });
    allocations.push({
      id: a.id, tx: x.tx, block: x.block, inflow: a.inflow, reserve: a.reserve, opex: a.opex, invest: a.investTo - a.investFrom,
      investFrom: a.investFrom, investTo: a.investTo, refs, inflows: taken.map((i) => ({ tx: i.tx, from: i.from, kind: i.kind, label: i.label, amount: i.amount })),
    });
  }
  const unallocatedInflows = pending.map(({ what, ...i }) => i); // eslint-disable-line no-unused-vars

  // Purchases, with their allocations and fundedBy.
  const purchases = events.filter((e) => e.name === 'Purchased').map((e) => {
    const p = { tx: e.tx, block: e.block, token: getAddress(e.args.token), usdIn: e.args.usdIn, received: e.args.received, spentFrom: e.args.spentFrom, spentTo: e.args.spentTo };
    const fb = fundedBy(p, allocations);
    const t = state.tokens.find((x) => same(x.address, p.token));
    return {
      tx: p.tx, block: p.block, token: p.token, symbol: t?.symbol ?? null, amountIn: money(p.usdIn), amountOut: p.received,
      clPrice: e.args.clPrice, multiplier: e.args.multiplier, spentFrom: p.spentFrom, spentTo: p.spentTo,
      allocations: fb.allocations.map((x) => x.id), fundedBy: fb.inflows, fundedByAllocation: fb.allocations,
    };
  });

  // Outflows: opex or a buy, nothing else.
  const out = outflows.map((o) => {
    const evs = eventsOf(o.tx);
    const al = evs.find((e) => e.name === 'Allocated');
    const pu = evs.find((e) => e.name === 'Purchased');
    const kind = al && same(o.to, state.opexWallet) && o.amount === al.args.opex ? 'opex' : pu && o.amount === pu.args.usdIn ? 'buy' : 'unexplained';
    return { ...o, kind };
  });

  const sum = (xs, f = (x) => x.amount) => xs.reduce((s, x) => s + f(x), 0n);
  const x402 = inflows.filter((i) => i.kind === 'x402');
  const self = x402.filter((i) => i.self);
  const seed = inflows.filter((i) => i.kind === 'seed');
  const other = inflows.filter((i) => i.kind === 'other');
  const totalIn = sum(inflows);
  const totalOut = sum(outflows);
  const reserve = sum(allocations, (a) => a.reserve);
  const opexOut = sum(out.filter((o) => o.kind === 'opex'));
  const invest = sum(allocations, (a) => a.invest);
  const spent = sum(purchases, (p) => p.amountIn.raw);

  // Consistency with the vault's own state at the pinned block.
  check('cross: every transaction and the state at the pinned block read the same on both providers', mismatches.length === 0, `${mismatches.length} difference(s)`);
  check('vault.usdc() is the USDC scanned', same(state.usdc, usdc), state.usdc);
  check('USDC balance = all USDC in - all USDC out since deploy (no transfer missed)', state.usdcBalance === totalIn - totalOut, `${usd(state.usdcBalance)} vs ${usd(totalIn)} - ${usd(totalOut)}`);
  check('allocationCount = Allocated events', state.allocationCount === BigInt(allocations.length), `${state.allocationCount} vs ${allocations.length}`);
  check('reservedUSDC = sum of Allocated.reserve', state.reservedUSDC === reserve, `${state.reservedUSDC} vs ${reserve}`);
  check('investTotal = sum of Allocated invest ranges, contiguous', state.investTotal === invest && allocations.every((a, i) => a.investFrom === (i ? allocations[i - 1].investTo : 0n)), `${state.investTotal} vs ${invest}`);
  check('spentTotal = sum of Purchased.usdIn, spent ranges contiguous', state.spentTotal === spent && purchases.every((p, i) => p.spentFrom === (i ? purchases[i - 1].spentTo : 0n)), `${state.spentTotal} vs ${spent}`);
  check('recordedBalance = reservedUSDC + investTotal - spentTotal', state.recordedBalance === state.reservedUSDC + state.investTotal - state.spentTotal);
  check('every allocation took exactly its inflow (the transfers logged since the previous Allocated)', allocations.every((a) => sum(a.inflows) === a.inflow),
    allocations.filter((a) => sum(a.inflows) !== a.inflow).map((a) => `#${a.id}: ${sum(a.inflows)} vs ${a.inflow}`).join('; '));
  check('every ref is an x402 payment of that amount inside its own allocation', allocations.every((a) => a.refs.every((r) => r.backed)),
    allocations.flatMap((a) => a.refs.filter((r) => !r.backed).map((r) => `#${a.id} ${r.authorizer} ${r.nonce}`)).join('; '));
  check('every USDC out is opex (to opexWallet, = Allocated.opex) or a buy (= Purchased.usdIn); opex out = sum of Allocated.opex',
    out.every((o) => o.kind !== 'unexplained') && opexOut === sum(allocations, (a) => a.opex), `${out.filter((o) => o.kind === 'unexplained').length} unexplained`);
  check('every vault log decodes (Allocated, Purchased, BlackoutSet)', facts.every((f) => !f.undecoded));

  const warnings = [];
  for (const t of state.tokens) {
    const bought = sum(purchases.filter((p) => same(p.token, t.address)), (p) => p.amountOut);
    if (t.balance !== bought) warnings.push({ code: 'TOKEN_BALANCE_DIFFERS', token: t.address, symbol: t.symbol, balance: t.balance, bought });
  }

  const status = mismatches.length ? 'MISMATCH' : ok.every((c) => c.pass) ? 'OK' : 'PROBLEMS';
  return {
    kind: 'stocksmaxxing-verify', version: REPORT_VERSION, status, network: `eip155:${chainId}`, vault: getAddress(vault), usdc: getAddress(usdc),
    deployBlock: state.deployBlock, block, labels: LABELS,
    providers: providers && { primary: providers.primary, cross: providers.cross, method: 'primary: eth_getLogs + receipts + state; cross: every receipt again + state, at the same block' },
    roles: { owner: state.owner, agent: state.agent, opexWallet: state.opexWallet }, builders: builders.map((b) => getAddress(b)),
    totals: {
      revenueX402: { ...money(sum(x402)), payments: x402.length, selfPayment: { ...money(sum(self)), payments: self.length, label: LABELS.selfPayment }, customers: { ...money(sum(x402) - sum(self)), payments: x402.length - self.length } },
      seed: { ...money(sum(seed)), transfers: seed.length, label: LABELS.seed },
      otherInflow: { ...money(sum(other)), transfers: other.length, label: LABELS.other },
      reserve: money(reserve), opexOut: money(opexOut), investBudget: money(invest), invested: money(spent), budgetLeft: money(invest - spent),
      unallocated: money(state.usdcBalance - state.recordedBalance), usdcBalance: money(state.usdcBalance), purchases: purchases.length,
    },
    tokens: state.tokens.map((t) => ({ ...t, bought: sum(purchases.filter((p) => same(p.token, t.address)), (p) => p.amountOut) })),
    inflows: inflows.map((i) => ({ tx: i.tx, block: i.block, logIndex: i.logIndex, from: i.from, amount: money(i.amount), kind: i.kind, label: i.label, nonce: i.nonce })),
    unallocatedInflows: unallocatedInflows.map((i) => ({ tx: i.tx, from: i.from, kind: i.kind, label: i.label, amount: money(i.amount) })),
    outflows: out.map((o) => ({ tx: o.tx, block: o.block, to: o.to, amount: money(o.amount), kind: o.kind })),
    allocations: allocations.map((a) => ({ ...a, inflow: money(a.inflow), reserve: money(a.reserve), opex: money(a.opex), invest: money(a.invest) })),
    purchases,
    otherEvents: events.filter((e) => e.name === 'BlackoutSet').map((e) => ({ tx: e.tx, block: e.block, name: e.name, token: getAddress(e.args.token), until: e.args.until })),
    checks: ok, warnings, mismatches,
  };
}

// ------------------------------------------------------------------ reading (two providers)

/** A viem public client as verify()'s io. */
export function clientIo(pub) {
  return {
    chainId: () => pub.getChainId(),
    head: () => pub.getBlockNumber(),
    logs: (filter) => pub.getLogs(filter),
    receipt: (hash) => pub.getTransactionReceipt({ hash }),
    read: (calls, blockNumber) => pub.multicall({ contracts: calls, blockNumber, allowFailure: false }), // one eth_call per batch
  };
}

async function retry(fn, tries) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw e;
      await sleep(1500); // a load-balanced node can trail the head by a block or two
    }
  }
}

/** Vault state and balances at `block`. */
export async function readState(io, vault, usdc, block) {
  const names = ['usdc', 'owner', 'agent', 'opexWallet', 'deployBlock', 'tokens', 'recordedBalance', 'reservedUSDC', 'investTotal', 'spentTotal', 'allocationCount'];
  const v = await io.read([...names.map((functionName) => ({ address: vault, abi: vaultAbi, functionName })),
    { address: usdc, abi: usdcAbi, functionName: 'balanceOf', args: [vault] }], block);
  const s = Object.fromEntries(names.map((n, i) => [n, v[i]]));
  const tv = await io.read(s.tokens.flatMap((t) => [{ address: t, abi: tokenAbi, functionName: 'symbol' }, { address: t, abi: tokenAbi, functionName: 'balanceOf', args: [vault] }]), block);
  return {
    usdc: getAddress(s.usdc), owner: getAddress(s.owner), agent: getAddress(s.agent), opexWallet: getAddress(s.opexWallet), deployBlock: s.deployBlock,
    recordedBalance: s.recordedBalance, reservedUSDC: s.reservedUSDC, investTotal: s.investTotal, spentTotal: s.spentTotal, allocationCount: s.allocationCount,
    usdcBalance: v[names.length], tokens: s.tokens.map((t, i) => ({ address: getAddress(t), symbol: tv[2 * i], balance: tv[2 * i + 1] })),
  };
}

const factKey = (f) => json({ tx: f.tx, block: f.block, status: f.status, inflows: f.inflows, outflows: f.outflows, events: f.events, undecoded: f.undecoded });

/**
 * A verifier bound to one vault. run() reads both providers and returns the report. Logs and receipts SAFE_DEPTH
 * blocks behind the pin are kept between runs (a server answering every minute does not rescan from the deploy block).
 * opts: { primary, cross (io from clientIo, or a test io), chainId, vault, usdc, deployBlock?, builders?, providers?, chunk?, depth?, tries? }
 * providers: labels for the report, e.g. { primary: 'publicnode.com', cross: 'base.org' }: a domain only, never a URL.
 */
export function createVerifier(opts) {
  const { primary, cross, chainId, vault, usdc, chunk = LOG_CHUNK, depth = SAFE_DEPTH, tries = 3 } = opts;
  const memo = { scans: new Map(), receipts: { primary: new Map(), cross: new Map() } };

  async function scan(key, filter, from, pin) {
    const m = memo.scans.get(key) ?? { upTo: from - 1n, logs: [] };
    const out = [...m.logs];
    for (let start = m.upTo + 1n; start <= pin; start += chunk) {
      const end = start + chunk - 1n < pin ? start + chunk - 1n : pin;
      out.push(...(await retry(() => primary.logs({ ...filter, fromBlock: start, toBlock: end }), tries)).map(norm));
    }
    const safe = pin - depth;
    if (safe >= from) memo.scans.set(key, { upTo: safe, logs: out.filter((l) => l.blockNumber <= safe) });
    return out.filter((l) => l.blockNumber >= from && l.blockNumber <= pin);
  }

  async function receipt(which, io, hash, pin) {
    const cached = memo.receipts[which].get(hash);
    if (cached) return cached;
    const rc = await retry(() => io.receipt(hash), tries);
    if (rc && BigInt(rc.blockNumber) + depth <= pin) memo.receipts[which].set(hash, rc);
    return rc;
  }

  async function run() {
    for (const [name, io] of [['primary', primary], ['cross', cross]]) {
      const id = Number(await retry(() => io.chainId(), tries));
      if (id !== chainId) throw new Error(`${name} RPC serves chain ${id}, not ${chainId}`);
    }
    const [hp, hc] = await Promise.all([retry(() => primary.head(), tries), retry(() => cross.head(), tries)]);
    const pin = (hp < hc ? hp : hc) - 3n;
    const mismatches = [];
    const [sp, sc] = await Promise.all([retry(() => readState(primary, vault, usdc, pin), tries), retry(() => readState(cross, vault, usdc, pin), tries)]);
    if (json(sp) !== json(sc)) mismatches.push({ what: 'state', detail: 'vault getters or balances differ at the pinned block' });
    if (opts.deployBlock !== undefined && opts.deployBlock !== null && BigInt(opts.deployBlock) !== sp.deployBlock) {
      throw new Error(`deploy record block ${opts.deployBlock} is not vault.deployBlock() ${sp.deployBlock}`);
    }
    const builders = opts.builders?.length ? opts.builders : [sp.owner];
    const ctx = { usdc, vault, roles: [sp.owner, sp.agent, sp.opexWallet], builders };

    const from = sp.deployBlock;
    const found = (await Promise.all([
      scan('in', { address: usdc, event: TRANSFER, args: { to: vault } }, from, pin),
      scan('out', { address: usdc, event: TRANSFER, args: { from: vault } }, from, pin),
      scan('vault', { address: vault }, from, pin),
    ])).flat();
    const txs = [...new Set(found.sort((a, b) => byPos({ block: a.blockNumber, logIndex: a.logIndex }, { block: b.blockNumber, logIndex: b.logIndex })).map((l) => l.transactionHash))];
    const facts = [];
    for (const hash of txs) {
      const rp = await receipt('primary', primary, hash, pin);
      let rc = null;
      try {
        rc = await receipt('cross', cross, hash, pin);
      } catch (e) {
        if (e?.name !== 'TransactionReceiptNotFoundError') throw e; // an RPC error is not a disagreement: no report
      }
      const fp = receiptFacts(rp, ctx);
      facts.push(fp);
      if (!rc) { mismatches.push({ what: 'receipt', tx: hash, detail: 'the cross provider has no receipt' }); continue; }
      if (factKey(fp) !== factKey(receiptFacts(rc, ctx))) mismatches.push({ what: 'receipt', tx: hash, detail: 'the receipts differ' });
      const inReceipt = new Set((rp.logs ?? []).map((l) => Number(l.logIndex)));
      if (found.some((l) => l.transactionHash === hash && !inReceipt.has(l.logIndex))) mismatches.push({ what: 'logs', tx: hash, detail: 'a primary log is not in its own receipt' });
    }
    return buildReport({ chainId, vault, usdc, block: pin, state: sp, facts, mismatches, builders, providers: opts.providers ?? null });
  }

  return { run };
}

/** One run (the CLI). */
export const verify = (opts) => createVerifier(opts).run();
