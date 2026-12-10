// lib/verify.mjs (T8): the public verifier. READ ONLY: it signs and sends nothing.
//
// From the vault's deploy block to one pinned block (the lower head of two providers, 3 back), it rebuilds where the
// vault's money came from and where it went, and checks that against the vault's own getters:
//   - every native USDC Transfer INTO the vault, classed from its own receipt:
//       EIP-3009  the sender's USDC AuthorizationUsed is the log right before the Transfer in the same tx (agent.mjs:316
//                 rule). It is x402 revenue only when the transaction was sent by a facilitator signer named in the
//                 config (CDP's /supported signers) or its hash is in the server's settle record (Hermes T8 F1/F2):
//         x402            "x402 payment"
//         eip3009-direct  anyone can submit a signed authorization themselves: "eip3009-direct, not revenue".
//                 Either way, from a vault role or a builder (owner, agent, opexWallet, deployer, builders): "self-payment
//                 by builder or vault roles, not customer revenue".
//       seed   a plain transfer from a builder address (default: vault.owner() and the deployer): "builder seed, not revenue".
//       other  anything else (a plain transfer from someone else): "unattributed inflow, not revenue".
//     The totals (version 4) open with the three that matter apart, each labelled: customerRevenue (x402 from anyone
//     but the builder and the vault roles), selfPayment (x402 from them: a test) and seed. revenueX402 is all x402.
//   - every USDC Transfer OUT of the vault: opex (to opexWallet, in an Allocated tx, = its opex) or a buy (in a
//     Purchased tx, = its usdIn). Anything else is a problem.
//   - every vault event: Allocated (with the inflows it took: the ones logged after the previous Allocated), Purchased
//     (token, amount in and out, the allocations its spent range [spentFrom, spentTo) falls in, and fundedBy), BlackoutSet.
//   - each allowlisted token at the pinned block (version 3, for GET /dashboard): the vault's balance, the token decimals
//     and Chainlink NAV feed of the vault's route (vault.routes), the feed's answer (USD per whole raw token) and
//     updatedAt, and the token's uiMultiplier. Read with the rest of the state, so both providers must agree on it.
// fundedBy: the overlap of a purchase's spent range with each allocation's invest range [investFrom, investTo) is exact
// (the vault keeps both ranges). Within one allocation the invest budget is a share of the whole inflow, so the split
// of that overlap over the allocation's inflows is pro rata: "approx" unless the allocation had a single inflow.
//
// Two providers: the primary scans logs (eth_getLogs). The cross provider (the public base.org endpoint refuses
// eth_getLogs) reads every transaction found again from its own receipt, and both read the vault state and balances
// at the pinned block. Status, first that applies:
//   MISMATCH    the providers differ; or a primary log is not in its own receipt; or a vault log or a USDC Transfer
//               to/from the vault in a receipt is missing from the primary's log scan (Hermes T8 F11)
//   PROBLEMS    a consistency check fails
//   UNVERIFIED  the cross provider could not be read (down, another chain): the report is from the primary alone,
//               with the reasons in `unverified` (Hermes T8 F10). Never OK.
//   OK
//
// The report holds addresses, hashes, amounts and labels only: no RPC URL, no key (a cross error is reported by its
// error name only). Errors of the primary (and a deploy record that does not match) are thrown for the caller, who
// must redact them (lib/chain.mjs redact) before they reach anyone.
import { parseAbi, parseEventLogs, getAddress, toEventSelector } from 'viem';
import * as chain from './chain.mjs';

export const LABELS = Object.freeze({
  seed: 'builder seed, not revenue',
  selfPayment: 'self-payment by builder or vault roles, not customer revenue',
  x402: 'x402 payment',
  direct: 'eip3009-direct, not revenue',
  other: 'unattributed inflow, not revenue',
  // Version 4: the titles of the totals, so no x402 sum reads as revenue without saying whose it is.
  customerRevenue: 'customer revenue: x402 payments from anyone but the builder and the vault roles',
  x402All: 'every x402 payment, self-payments included; customer revenue is totals.customerRevenue',
});
/** The registrable domain of an RPC URL ("https://a.rpc-one.example/v2/KEY" -> "rpc-one.example"): no path, no query, no key. */
export const providerLabel = (url) => new URL(url).hostname.toLowerCase().split('.').slice(-2).join('.');
export const SAFE_DEPTH = 64n; // logs and receipts this many blocks behind the pin are final enough to keep
export const LOG_CHUNK = 10_000n;
export const REPORT_VERSION = 4; // 2: eip3009-direct, revenueRule, UNVERIFIED, unverified (Hermes T8); 3: tokens carry their NAV feed;
// 4: totals open with customerRevenue and selfPayment, each labelled, and revenueX402 is labelled as every x402 payment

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
  'function routes(address) view returns (address feed, address router, address pool, int24 tickSpacing, uint8 feedDecimals, uint8 tokenDecimals)',
]);
const tokenAbi = parseAbi(['function balanceOf(address) view returns (uint256)', 'function symbol() view returns (string)', 'function uiMultiplier() view returns (uint256)']);
const feedAbi = parseAbi(['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)']);
const TRANSFER = usdcAbi.find((x) => x.name === 'Transfer');
const TRANSFER_TOPIC = toEventSelector(TRANSFER);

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
 * The class of one USDC Transfer into the vault, from the logs of its own receipt. Pure.
 * t = { logIndex, from, tx, txFrom (the transaction's sender) }; roles = vault owner, agent, opexWallet; builders =
 * addresses whose plain transfers are seed (and whose payments are self-payments); facilitators = facilitator signer
 * addresses; settled = Set of lowercase tx hashes from the server's settle record.
 */
export function classifyInflow(receiptLogs, t, { usdc, roles, builders, facilitators = [], settled = null }) {
  const ev = parseEventLogs({ abi: usdcAbi, logs: receiptLogs.map(norm).filter((l) => same(l.address, usdc)), strict: false });
  const used = ev.find((e) => e.eventName === 'AuthorizationUsed' && e.logIndex === t.logIndex - 1 && same(e.args.authorizer, t.from));
  if (used) {
    const self = [...roles, ...builders].some((r) => same(r, t.from));
    // Hermes T8 F1/F2: revenue only through a known facilitator, or a settlement this server recorded.
    const via = facilitators.some((f) => same(f, t.txFrom)) ? 'facilitator' : settled?.has(String(t.tx).toLowerCase()) ? 'settle-record' : null;
    return { kind: via ? 'x402' : 'eip3009-direct', via, nonce: used.args.nonce, self, label: self ? LABELS.selfPayment : via ? LABELS.x402 : LABELS.direct };
  }
  if (builders.some((b) => same(b, t.from))) return { kind: 'seed', via: null, nonce: null, self: false, label: LABELS.seed };
  return { kind: 'other', via: null, nonce: null, self: false, label: LABELS.other };
}

/**
 * Settled transaction hashes (lowercase) in the server's payment cache: [key, entry] pairs, from server.mjs's `done`
 * map or its state file (answers.json entries). An entry is settled with its hash in `tx` or in its PAYMENT-RESPONSE
 * receipt (base64 JSON, `transaction`). The cache keeps an answer limits.doneTtlSec (600 s): a record of recent
 * settlements only. Pure.
 */
export function settledTxs(entries) {
  const out = new Set();
  for (const [, d] of entries ?? []) {
    if (d?.state !== 'settled') continue;
    let tx = typeof d.tx === 'string' ? d.tx : null;
    if (!tx && typeof d.receipt === 'string') {
      try { tx = JSON.parse(Buffer.from(d.receipt, 'base64').toString('utf8'))?.transaction; } catch { tx = null; }
    }
    if (typeof tx === 'string' && /^0x[0-9a-fA-F]{64}$/.test(tx)) out.add(tx.toLowerCase());
  }
  return out;
}

/** Would the primary's three log scans (USDC Transfer to / from the vault, every vault log) return this log? Pure. */
export function scannedLog(l, { usdc, vault }) {
  const topicIs = (t, a) => typeof t === 'string' && t.length === 66 && same(`0x${t.slice(26)}`, a);
  return same(l.address, vault) || (same(l.address, usdc) && String(l.topics?.[0]).toLowerCase() === TRANSFER_TOPIC && (topicIs(l.topics[1], vault) || topicIs(l.topics[2], vault)));
}
/** A log's identity in its transaction: index, emitter, topics, data. */
export const logKey = (l) => [Number(l.logIndex), String(l.address).toLowerCase(), ...(l.topics ?? []).map((t) => String(t).toLowerCase()), String(l.data).toLowerCase()].join('|');

/** What one receipt says about the vault: USDC in (classed) and out, and the vault's own events. Pure. */
export function receiptFacts(rc, ctx) {
  const tx = rc.transactionHash;
  const txFrom = typeof rc.from === 'string' ? getAddress(rc.from) : null;
  const block = BigInt(rc.blockNumber);
  const logs = (rc.logs ?? []).map(norm);
  const usdcEv = parseEventLogs({ abi: usdcAbi, logs: logs.filter((l) => same(l.address, ctx.usdc)), strict: false });
  const inflows = usdcEv.filter((e) => e.eventName === 'Transfer' && same(e.args.to, ctx.vault)).map((e) => ({
    tx, block, logIndex: e.logIndex, from: getAddress(e.args.from), amount: e.args.value,
    ...classifyInflow(logs, { logIndex: e.logIndex, from: e.args.from, tx, txFrom }, ctx),
  }));
  const outflows = usdcEv.filter((e) => e.eventName === 'Transfer' && same(e.args.from, ctx.vault))
    .map((e) => ({ tx, block, logIndex: e.logIndex, to: getAddress(e.args.to), amount: e.args.value }));
  const vaultLogs = logs.filter((l) => same(l.address, ctx.vault));
  const events = parseEventLogs({ abi: vaultAbi, logs: vaultLogs, strict: false }).filter((e) => e.eventName)
    .map((e) => ({ tx, block, logIndex: e.logIndex, name: e.eventName, args: e.args }));
  return { tx, txFrom, block, status: rc.status === 'success' || rc.status === '0x1' ? 'success' : 'reverted', inflows, outflows, events, undecoded: vaultLogs.length - events.length };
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
export function buildReport({ chainId, vault, usdc, block, state, facts, mismatches = [], unverified = [], builders, providers = null, revenueRule = null }) {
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
      // Backed by an EIP-3009 authorization the vault received (x402 or direct): what the vault's claim is about.
      const backing = taken.find((i) => (i.kind === 'x402' || i.kind === 'eip3009-direct') && same(i.from, r.authorizer) && i.nonce === r.nonce && i.amount === r.amount);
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
  const direct = inflows.filter((i) => i.kind === 'eip3009-direct');
  const directSelf = direct.filter((i) => i.self);
  const seed = inflows.filter((i) => i.kind === 'seed');
  const other = inflows.filter((i) => i.kind === 'other');
  const totalIn = sum(inflows);
  const totalOut = sum(outflows);
  const reserve = sum(allocations, (a) => a.reserve);
  const opexOut = sum(out.filter((o) => o.kind === 'opex'));
  const invest = sum(allocations, (a) => a.invest);
  const spent = sum(purchases, (p) => p.amountIn.raw);

  // Consistency with the vault's own state at the pinned block.
  check('cross: every transaction and the state at the pinned block read the same on both providers', mismatches.length === 0 && unverified.length === 0,
    unverified.length ? `the cross provider could not be read (${unverified.map((u) => `${u.step}: ${u.error}`).join('; ')}); ${mismatches.length} difference(s) before that` : `${mismatches.length} difference(s)`);
  check('vault.usdc() is the USDC scanned', same(state.usdc, usdc), state.usdc);
  check('USDC balance = all USDC in - all USDC out since deploy (no transfer missed)', state.usdcBalance === totalIn - totalOut, `${usd(state.usdcBalance)} vs ${usd(totalIn)} - ${usd(totalOut)}`);
  check('allocationCount = Allocated events', state.allocationCount === BigInt(allocations.length), `${state.allocationCount} vs ${allocations.length}`);
  check('reservedUSDC = sum of Allocated.reserve', state.reservedUSDC === reserve, `${state.reservedUSDC} vs ${reserve}`);
  check('investTotal = sum of Allocated invest ranges, contiguous', state.investTotal === invest && allocations.every((a, i) => a.investFrom === (i ? allocations[i - 1].investTo : 0n)), `${state.investTotal} vs ${invest}`);
  check('spentTotal = sum of Purchased.usdIn, spent ranges contiguous', state.spentTotal === spent && purchases.every((p, i) => p.spentFrom === (i ? purchases[i - 1].spentTo : 0n)), `${state.spentTotal} vs ${spent}`);
  check('recordedBalance = reservedUSDC + investTotal - spentTotal', state.recordedBalance === state.reservedUSDC + state.investTotal - state.spentTotal);
  check('every allocation took exactly its inflow (the transfers logged since the previous Allocated)', allocations.every((a) => sum(a.inflows) === a.inflow),
    allocations.filter((a) => sum(a.inflows) !== a.inflow).map((a) => `#${a.id}: ${sum(a.inflows)} vs ${a.inflow}`).join('; '));
  check('every ref is an EIP-3009 payment (x402 or direct) of that amount inside its own allocation', allocations.every((a) => a.refs.every((r) => r.backed)),
    allocations.flatMap((a) => a.refs.filter((r) => !r.backed).map((r) => `#${a.id} ${r.authorizer} ${r.nonce}`)).join('; '));
  check('every USDC out is opex (to opexWallet, = Allocated.opex) or a buy (= Purchased.usdIn); opex out = sum of Allocated.opex',
    out.every((o) => o.kind !== 'unexplained') && opexOut === sum(allocations, (a) => a.opex), `${out.filter((o) => o.kind === 'unexplained').length} unexplained`);
  check('every vault log decodes (Allocated, Purchased, BlackoutSet)', facts.every((f) => !f.undecoded));

  const warnings = [];
  for (const t of state.tokens) {
    const bought = sum(purchases.filter((p) => same(p.token, t.address)), (p) => p.amountOut);
    if (t.balance !== bought) warnings.push({ code: 'TOKEN_BALANCE_DIFFERS', token: t.address, symbol: t.symbol, balance: t.balance, bought });
  }

  // ok[0] is the cross check: it fails on a difference (MISMATCH) or an unread cross provider (UNVERIFIED, never OK).
  const status = mismatches.length ? 'MISMATCH' : ok.slice(1).some((c) => !c.pass) ? 'PROBLEMS' : unverified.length ? 'UNVERIFIED' : 'OK';
  return {
    kind: 'stocksmaxxing-verify', version: REPORT_VERSION, status, network: `eip155:${chainId}`, vault: getAddress(vault), usdc: getAddress(usdc),
    deployBlock: state.deployBlock, block, labels: LABELS,
    providers: providers && { primary: providers.primary, cross: providers.cross, method: 'primary: eth_getLogs + receipts + state; cross: every receipt again + state, at the same block' },
    roles: { owner: state.owner, agent: state.agent, opexWallet: state.opexWallet }, builders: builders.map((b) => getAddress(b)),
    revenueRule: {
      rule: 'an EIP-3009 transfer to the vault is x402 revenue only if its transaction was sent by a listed facilitator signer or its hash is in the server settle record; otherwise eip3009-direct, not revenue',
      facilitators: (revenueRule?.facilitators ?? []).map((f) => getAddress(f)), settleRecord: revenueRule?.settleRecord ?? 0,
    },
    totals: {
      // Version 4: the three kinds of money in, apart and first: customers, the builder's own test payments, the seed.
      customerRevenue: { ...money(sum(x402) - sum(self)), payments: x402.length - self.length, label: LABELS.customerRevenue },
      selfPayment: { ...money(sum(self)), payments: self.length, label: LABELS.selfPayment },
      seed: { ...money(sum(seed)), transfers: seed.length, label: LABELS.seed },
      revenueX402: { ...money(sum(x402)), payments: x402.length, label: LABELS.x402All, selfPayment: { ...money(sum(self)), payments: self.length, label: LABELS.selfPayment }, customers: { ...money(sum(x402) - sum(self)), payments: x402.length - self.length } },
      eip3009Direct: { ...money(sum(direct)), transfers: direct.length, label: LABELS.direct, selfPayment: { ...money(sum(directSelf)), transfers: directSelf.length, label: LABELS.selfPayment } },
      otherInflow: { ...money(sum(other)), transfers: other.length, label: LABELS.other },
      reserve: money(reserve), opexOut: money(opexOut), investBudget: money(invest), invested: money(spent), budgetLeft: money(invest - spent),
      unallocated: money(state.usdcBalance - state.recordedBalance), usdcBalance: money(state.usdcBalance), purchases: purchases.length,
    },
    tokens: state.tokens.map((t) => ({ ...t, bought: sum(purchases.filter((p) => same(p.token, t.address)), (p) => p.amountOut) })),
    inflows: inflows.map((i) => ({ tx: i.tx, block: i.block, logIndex: i.logIndex, from: i.from, amount: money(i.amount), kind: i.kind, via: i.via ?? null, label: i.label, nonce: i.nonce })),
    unallocatedInflows: unallocatedInflows.map((i) => ({ tx: i.tx, from: i.from, kind: i.kind, label: i.label, amount: money(i.amount) })),
    outflows: out.map((o) => ({ tx: o.tx, block: o.block, to: o.to, amount: money(o.amount), kind: o.kind })),
    allocations: allocations.map((a) => ({ ...a, inflow: money(a.inflow), reserve: money(a.reserve), opex: money(a.opex), invest: money(a.invest) })),
    purchases,
    otherEvents: events.filter((e) => e.name === 'BlackoutSet').map((e) => ({ tx: e.tx, block: e.block, name: e.name, token: getAddress(e.args.token), until: e.args.until })),
    checks: ok, warnings, mismatches, unverified,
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

/** Vault state and balances at `block`, and each token's NAV feed (the feed of the vault's route) at that block. */
export async function readState(io, vault, usdc, block) {
  const names = ['usdc', 'owner', 'agent', 'opexWallet', 'deployBlock', 'tokens', 'recordedBalance', 'reservedUSDC', 'investTotal', 'spentTotal', 'allocationCount'];
  const v = await io.read([...names.map((functionName) => ({ address: vault, abi: vaultAbi, functionName })),
    { address: usdc, abi: usdcAbi, functionName: 'balanceOf', args: [vault] }], block);
  const s = Object.fromEntries(names.map((n, i) => [n, v[i]]));
  const tv = await io.read(s.tokens.flatMap((t) => [{ address: t, abi: tokenAbi, functionName: 'symbol' }, { address: t, abi: tokenAbi, functionName: 'balanceOf', args: [vault] },
    { address: t, abi: tokenAbi, functionName: 'uiMultiplier' }, { address: vault, abi: vaultAbi, functionName: 'routes', args: [t] }]), block);
  const route = (i) => tv[4 * i + 3]; // [feed, router, pool, tickSpacing, feedDecimals, tokenDecimals]
  const rounds = await io.read(s.tokens.map((t, i) => ({ address: route(i)[0], abi: feedAbi, functionName: 'latestRoundData' })), block);
  return {
    usdc: getAddress(s.usdc), owner: getAddress(s.owner), agent: getAddress(s.agent), opexWallet: getAddress(s.opexWallet), deployBlock: s.deployBlock,
    recordedBalance: s.recordedBalance, reservedUSDC: s.reservedUSDC, investTotal: s.investTotal, spentTotal: s.spentTotal, allocationCount: s.allocationCount,
    usdcBalance: v[names.length],
    tokens: s.tokens.map((t, i) => ({
      address: getAddress(t), symbol: tv[4 * i], balance: tv[4 * i + 1], decimals: Number(route(i)[5]), uiMultiplier: tv[4 * i + 2],
      // latestRoundData: (roundId, answer, startedAt, updatedAt, answeredInRound); answer = USD per whole raw token.
      feed: { address: getAddress(route(i)[0]), decimals: Number(route(i)[4]), answer: rounds[i][1], updatedAt: rounds[i][3] },
    })),
  };
}

const factKey = (f) => json({ tx: f.tx, txFrom: f.txFrom, block: f.block, status: f.status, inflows: f.inflows, outflows: f.outflows, events: f.events, undecoded: f.undecoded });
/** An error as the report may show it: its class name only (a message can hold the RPC URL). */
const errorName = (e) => (typeof e?.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,60}$/.test(e.name) ? e.name : 'Error');

/**
 * A verifier bound to one vault. run() reads both providers and returns the report. Logs and receipts SAFE_DEPTH
 * blocks behind the pin are kept between runs (a server answering every minute does not rescan from the deploy block).
 * opts: { primary, cross (io from clientIo, or a test io), chainId, vault, usdc, deployBlock?, deployer?, builders?,
 *         facilitators?, providers?, chunk?, depth?, tries? }
 * builders: default vault.owner() and the deployer. facilitators: the facilitator's signer addresses (config).
 * providers: labels for the report, e.g. { primary: 'publicnode.com', cross: 'base.org' }: a domain only, never a URL.
 * run({ settled }): settled = tx hashes from the server's settle record (settledTxs), read at each run.
 * Throws when the primary cannot be read; a cross provider that cannot be read gives an UNVERIFIED report (F10).
 */
export function createVerifier(opts) {
  const { primary, cross, chainId, vault, usdc, chunk = LOG_CHUNK, depth = SAFE_DEPTH, tries = 3 } = opts;
  const facilitators = (opts.facilitators ?? []).map((f) => getAddress(f));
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

  async function run({ settled = [] } = {}) {
    const id = Number(await retry(() => primary.chainId(), tries));
    if (id !== chainId) throw new Error(`primary RPC serves chain ${id}, not ${chainId}`);
    // Hermes T8 F10: the cross provider failing is not a reason to answer nothing, nor to answer OK.
    const unverified = [];
    let crossUp = true;
    const viaCross = async (step, fn) => {
      if (!crossUp) return undefined;
      try {
        return await fn();
      } catch (e) {
        crossUp = false; // one failure stops the cross reads: the report says where
        unverified.push({ step, error: errorName(e) });
        return undefined;
      }
    };
    const cid = await viaCross('chainId', () => retry(() => cross.chainId(), tries));
    if (crossUp && Number(cid) !== chainId) {
      crossUp = false;
      unverified.push({ step: 'chainId', error: `the cross provider serves chain ${Number(cid)}, not ${chainId}` });
    }
    const hp = await retry(() => primary.head(), tries);
    const hc = await viaCross('head', () => retry(() => cross.head(), tries));
    const pin = (hc !== undefined && hc < hp ? hc : hp) - 3n;
    const mismatches = [];
    const sp = await retry(() => readState(primary, vault, usdc, pin), tries);
    const sc = await viaCross('state', () => retry(() => readState(cross, vault, usdc, pin), tries));
    if (sc !== undefined && json(sp) !== json(sc)) mismatches.push({ what: 'state', detail: 'vault getters or balances differ at the pinned block' });
    if (opts.deployBlock !== undefined && opts.deployBlock !== null && BigInt(opts.deployBlock) !== sp.deployBlock) {
      throw new Error(`deploy record block ${opts.deployBlock} is not vault.deployBlock() ${sp.deployBlock}`);
    }
    const builders = opts.builders?.length ? opts.builders : [...new Set([sp.owner, ...(opts.deployer ? [getAddress(opts.deployer)] : [])])];
    const settledSet = new Set([...settled].map((h) => String(h).toLowerCase()));
    const ctx = { usdc, vault, roles: [sp.owner, sp.agent, sp.opexWallet], builders, facilitators, settled: settledSet };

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
      const fp = receiptFacts(rp, ctx);
      facts.push(fp);
      // Both directions between the log scan and the receipt (F11): what the scan found is in the receipt, and what
      // the receipt says about the vault's money is in the scan.
      const scanned = new Set(found.filter((l) => same(l.transactionHash, hash)).map(logKey));
      const inReceipt = (rp.logs ?? []).map(norm);
      const receiptKeys = new Set(inReceipt.map(logKey));
      if ([...scanned].some((k) => !receiptKeys.has(k))) mismatches.push({ what: 'logs', tx: hash, detail: 'a primary log is not in its own receipt' });
      if (inReceipt.some((l) => scannedLog(l, ctx) && !scanned.has(logKey(l)))) mismatches.push({ what: 'scan', tx: hash, detail: 'a vault log or USDC transfer to/from the vault in the receipt is missing from the primary log scan' });
      let rc;
      const read = await viaCross('receipt', async () => {
        try {
          rc = await receipt('cross', cross, hash, pin);
        } catch (e) {
          if (e?.name !== 'TransactionReceiptNotFoundError') throw e; // an RPC error: the cross provider is down, not disagreeing
          rc = null;
        }
        return true;
      });
      if (!read) continue;
      if (!rc) { mismatches.push({ what: 'receipt', tx: hash, detail: 'the cross provider has no receipt' }); continue; }
      if (factKey(fp) !== factKey(receiptFacts(rc, ctx))) mismatches.push({ what: 'receipt', tx: hash, detail: 'the receipts differ' });
    }
    return buildReport({
      chainId, vault, usdc, block: pin, state: sp, facts, mismatches, unverified, builders, providers: opts.providers ?? null,
      revenueRule: { facilitators, settleRecord: settledSet.size },
    });
  }

  return { run };
}

/** One run (the CLI). */
export const verify = (opts, runOpts) => createVerifier(opts).run(runOpts);
