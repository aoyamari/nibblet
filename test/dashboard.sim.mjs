// Paket 2: lib/dashboard.mjs and dashboard-export.mjs. PURE: no RPC, nothing sent. Groups:
//   P position: value with the NAV feed (balance x answer), cost basis from Purchased, difference, shares with the UI
//     multiplier, no feed -> no value, the USDC buckets, customer revenue, self-payment and seed apart (v2). Expected numbers were worked
//     out apart from the code (Python, integers).
//   T timeline: the send-run decisions in order (allocate, NVDAc GO, AAPLc NO_GO with a stale feed, GOOGLc GO, TSLAc
//     skip), dry runs and other chains left out, idle runs per UTC day and reason, cleanTimeline keeping known fields only.
//   H HTML: three sections, no script / chart / form, every string escaped, Basescan links, no server path.
//   X the export CLI: mode 644, written whole, the agent's files untouched, nothing of them but the known fields.
//
//   node test/dashboard.sim.mjs
//
// Exit codes: 0 all pass | 1 a dashboard assertion failed | 2 harness failure.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import * as chain from '../lib/chain.mjs';
import { LABELS } from '../lib/verify.mjs';
import {
  NAV_LABEL, DASHBOARD_CSP, buildDashboard, cleanTimeline, esc, readTimelineFile, renderHtml, timelineOf, TIMELINE_KIND, TIMELINE_VERSION,
} from '../lib/dashboard.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const show = (v) => chain.toJson(v);
const results = [];
const record = (group, name, pass, detail = '') => {
  results.push({ group, case: name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL [DASHBOARD]'} ${group} | ${name}${detail ? ` | ${detail}` : ''}`);
};
const eq = (group, name, got, want) => record(group, name, show(got) === show(want), `got ${show(got)}${show(got) === show(want) ? '' : `, want ${show(want)}`}`);
function finish(code, note) {
  const failed = results.filter((r) => !r.pass).length;
  writeFileSync(`${ROOT}evidence/p2_dashboard_result.json`, chain.toJson({ at: new Date().toISOString(), passed: results.length - failed, failed, note: note ?? null, results }));
  console.log(`\n${results.length - failed}/${results.length} pass${note ? ` | ${note}` : ''} | written to evidence/p2_dashboard_result.json`);
  process.exit(failed && code === 0 ? 1 : code);
}

// ------------------------------------------------------------------ fixtures (the live shapes, 10 Dec 2026)
const h = (n) => `0x${String(n).repeat(64).slice(0, 64)}`;
const VAULT = '0x66e05A882AB4C08E404c59E56399b74EE9A5626B';
const AGENT = '0x66e2311EB58a1C12189DF9fD2EFb5b3452F80AEd';
const OPEX = '0x9599063056DF994490b919afC26b396879c8C38d';
const OWNER = '0xE6FeDE5E6f126029086aa1C040b281AE91Ac66cE';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const NVDA = '0xb20000000000000000000078ee7ce2fE4908108C';
const AAPL = '0xb200000000000000000000C2e324d24d7eEcd1fb';
const GOOG = '0xb2000000000000000000002D0BA3164cc74f58B7';
const TSLA = '0xb2000000000000000000001e800a7f5189430cD0';
const FEEDS = ['0x' + '1'.repeat(40), '0x' + '2'.repeat(40), '0x' + '3'.repeat(40), '0x' + '4'.repeat(40)];
const TX = { gate: h(7), seed: h(6), alloc: h(9), buyN: h('a'), buyG: h('7c') };
const money = (raw, u) => ({ raw, usd: u });
const tok = (address, symbol, balance, answer, multiplier, updatedAt = '1796829000', feed = FEEDS[0]) => ({
  address, symbol, balance, decimals: 8, uiMultiplier: multiplier, feed: { address: feed, decimals: 8, answer, updatedAt }, bought: balance,
});
function reportFixture(over = {}) {
  return {
    kind: 'stocksmaxxing-verify', version: 4, status: 'OK', network: 'eip155:8453', vault: VAULT, usdc: USDC, deployBlock: '68131665', block: '68499279',
    labels: LABELS, roles: { owner: OWNER, agent: AGENT, opexWallet: OPEX }, builders: [OWNER],
    totals: {
      customerRevenue: { raw: '0', usd: '0.00', payments: 0, label: LABELS.customerRevenue },
      selfPayment: { raw: '10000', usd: '0.01', payments: 1, label: LABELS.selfPayment },
      revenueX402: { raw: '10000', usd: '0.01', payments: 1, label: LABELS.x402All, selfPayment: { raw: '10000', usd: '0.01', payments: 1, label: LABELS.selfPayment }, customers: { raw: '0', usd: '0.00', payments: 0 } },
      eip3009Direct: { raw: '0', usd: '0.00', transfers: 0, label: LABELS.direct },
      seed: { raw: '2100000', usd: '2.10', transfers: 1, label: LABELS.seed },
      otherInflow: { raw: '0', usd: '0.00', transfers: 0, label: LABELS.other },
      reserve: money('633000', '0.633'), opexOut: money('200000', '0.20'), investBudget: money('1277000', '1.277'), invested: money('1000000', '1.00'),
      budgetLeft: money('277000', '0.277'), unallocated: money('0', '0.00'), usdcBalance: money('910000', '0.91'), purchases: 2,
    },
    tokens: [
      tok(NVDA, 'NVDAc', '377130', '13212983965', '1000537939576369481', '1796829000', FEEDS[0]),
      tok(AAPL, 'AAPLc', '0', '34893574000', '1000000000000000000', '1796829000', FEEDS[1]),
      tok(GOOG, 'GOOGLc', '175428', '28700000000', '1000377118676784179', '1796829000', FEEDS[2]),
      tok(TSLA, 'TSLAc', '0', '44000000000', '1000000000000000000', '1796829000', FEEDS[3]),
    ],
    inflows: [
      { tx: TX.gate, block: '68139446', logIndex: 36, from: OWNER, amount: money('10000', '0.01'), kind: 'x402', via: 'facilitator', label: LABELS.selfPayment, nonce: h(5) },
      { tx: TX.seed, block: '68190000', logIndex: 3, from: OWNER, amount: money('2100000', '2.10'), kind: 'seed', via: null, label: LABELS.seed, nonce: null },
    ],
    unallocatedInflows: [],
    outflows: [
      { tx: TX.alloc, block: '68193833', to: OPEX, amount: money('200000', '0.20'), kind: 'opex' },
      { tx: TX.buyN, block: '68193848', to: '0x' + 'e'.repeat(40), amount: money('500000', '0.50'), kind: 'buy' },
      { tx: TX.buyG, block: '68193866', to: '0x' + 'e'.repeat(40), amount: money('500000', '0.50'), kind: 'buy' },
    ],
    allocations: [{ id: '1', tx: TX.alloc, block: '68193833', inflow: money('2110000', '2.11'), reserve: money('633000', '0.633'), opex: money('200000', '0.20'), invest: money('1277000', '1.277') }],
    purchases: [
      { tx: TX.buyN, block: '68193848', token: NVDA, symbol: 'NVDAc', amountIn: money('500000', '0.50'), amountOut: '377130', clPrice: '13212983965', multiplier: '1000537939576369481' },
      { tx: TX.buyG, block: '68193866', token: GOOG, symbol: 'GOOGLc', amountIn: money('500000', '0.50'), amountOut: '175428', clPrice: '28524753161', multiplier: '1000377118676784179' },
    ],
    otherEvents: [], checks: [], warnings: [], mismatches: [], unverified: [],
    ...over,
  };
}
// The send-run evidence as agent.mjs writes it (trimmed), with fields the export must never carry.
const RECEIPT = { status: 'success', logsBloom: '0x' + '0'.repeat(512), from: AGENT.toLowerCase(), logs: [{ data: '0x00' }] };
function sendFixture(over = {}) {
  return {
    label: 'send', at: '2026-12-09T15:12:20.466Z', mode: 'send', network: 'base', chainId: 8453, vault: VAULT, agent: AGENT, journal: [],
    state: { block: '68193822', balance: '2110000' }, cross: [{ step: 'state', ok: true }],
    allocate: { inflow: '2110000', refs: [{ authorizer: OWNER, nonce: h(5), amount: '10000' }], decision: 'sent', tx: { ok: true, hash: TX.alloc, receipt: RECEIPT }, landed: { id: '1' } },
    buys: [
      { token: NVDA, budgetLeft: '1277000', usdIn: '500000', verdict: { verdict: 'GO', reasons: [], feedAge: '1114', deviationBps: -33 }, tx: { ok: true, hash: TX.buyN, receipt: RECEIPT }, decision: 'sent' },
      { token: AAPL, budgetLeft: '777000', usdIn: '500000', verdict: { verdict: 'NO_GO', reasons: ['FEED_STALE', 'StalePrice'], feedAge: '57392', deviationBps: -6 }, decision: 'skip', why: 'NO_GO', detail: 'secret detail text' },
      { token: GOOG, budgetLeft: '777000', usdIn: '500000', verdict: { verdict: 'GO', reasons: [], feedAge: '5003', deviationBps: 8 }, tx: { ok: true, hash: TX.buyG, receipt: RECEIPT }, decision: 'sent' },
      { token: TSLA, budgetLeft: '277000', usdIn: '270000', decision: 'skip', why: 'BUDGET_LEFT_UNDER_MINIMUM' },
    ],
    stopped: null, sent: [TX.alloc, TX.buyN, TX.buyG], code: 0, file: '/root/stocksmaxxing/evidence/agent/agent-8453-x-send.json',
    ...over,
  };
}
const skip = (at, why = 'MARKET_CLOSED') => ({ at, mode: 'send', code: 0, decision: 'skip', why, detail: `BEFORE_OPEN, New York ${at}`, block: null, tx: [] });
const RUNS = [
  skip('2026-12-10T05:15:02.869Z'), skip('2026-12-10T05:30:03.360Z'), skip('2026-12-10T23:45:00.000Z'),
  { at: '2026-12-11T14:45:00.000Z', mode: 'send', code: 0, decision: 'sent', why: null, block: '1', tx: [h('b')] },
  skip('2026-12-11T15:00:00.000Z', 'NOTHING_TO_DO'), skip('2026-12-11T15:15:00.000Z', 'NOTHING_TO_DO'), skip('2026-12-11T13:00:00.000Z'),
  { at: '2026-12-11T15:30:00.000Z', mode: 'send', code: 1, decision: 'stopped', why: 'RPC_MISMATCH', block: null, tx: [] },
];

// ------------------------------------------------------------------ P position
function position() {
  const g = 'P position';
  const d = buildDashboard({ report: reportFixture(), timeline: null, builtAt: '2026-12-10T08:00:00.000Z' });
  const p = d.position;
  const nv = p.tokens.find((t) => t.symbol === 'NVDAc');
  const go = p.tokens.find((t) => t.symbol === 'GOOGLc');
  eq(g, 'NVDAc: value = balance x feed answer (0.00377130 raw x $132.12983965) = $0.498301, cost $0.50 from Purchased, difference -$0.001699',
    [nv.navValueUsd, nv.costBasisUsd, nv.purchases, nv.diffUsd], ['0.498301', '0.50', 1, '-0.001699']);
  eq(g, 'NVDAc shares and NAV per share use the UI multiplier: 0.00377332 shares at $132.058799', [nv.shares, nv.navPricePerShareUsd], ['0.00377332', '132.058799']);
  eq(g, 'GOOGLc feed above the buy -> positive difference: $0.503478 value, +$0.003478, 0.00175494 shares at $286.891807',
    [go.navValueUsd, go.diffUsd, go.shares, go.navPricePerShareUsd], ['0.503478', '0.003478', '0.00175494', '286.891807']);
  eq(g, 'only tokens held or bought are rows; the others are listed as not held', [p.tokens.map((t) => t.symbol), p.notHeld], [['NVDAc', 'GOOGLc'], ['AAPLc', 'TSLAc']]);
  eq(g, 'total: cost $1.00, value $1.001779, +$0.001779', p.total, { costBasisUsd: '1.00', navValueUsd: '1.001779', diffUsd: '0.001779' });
  eq(g, 'the valuation says it is the NAV feed, not the DEX sell value', [p.valuation, NAV_LABEL], ['valued with the Chainlink NAV feed, not the DEX sell value', p.valuation]);
  record(g, 'feed updatedAt shown as UTC ISO', nv.feedUpdatedAt === '2026-12-09T15:10:00.000Z', nv.feedUpdatedAt);

  const r0 = reportFixture();
  r0.tokens[0].feed.answer = '0';
  const zero = buildDashboard({ report: r0 }).position;
  eq(g, 'feed answer 0 -> no NAV value, no difference, no total value (never $0)', [zero.tokens[0].navValueUsd, zero.tokens[0].diffUsd, zero.total.navValueUsd, zero.total.costBasisUsd], [null, null, null, '1.00']);
  const r2 = reportFixture();
  delete r2.tokens[2].feed;
  eq(g, 'a version 2 token without feed -> no value for it', buildDashboard({ report: r2 }).position.tokens[1].navValueUsd, null);
  const r3 = reportFixture();
  r3.tokens[0].uiMultiplier = null;
  const nm = buildDashboard({ report: r3 }).position.tokens[0];
  eq(g, 'no uiMultiplier -> no shares, no per-share price; the value (raw x answer) stays', [nm.shares, nm.navPricePerShareUsd, nm.navValueUsd], [null, null, '0.498301']);

  eq(g, 'the vault USDC buckets from the report', p.balances,
    { usdcInVault: '0.91', reserve: '0.633', opexPaidOut: '0.20', investBudget: '1.277', invested: '1.00', budgetLeft: '0.277', unallocated: '0.00' });
  eq(g, 'v2 inflows: customer revenue $0.00, self-payment $0.01 (1 payment) and builder seed $2.10 apart, each labelled; no x402 sum that reads as revenue',
    [Object.keys(p.inflows), [p.inflows.customerRevenue.usd, p.inflows.customerRevenue.payments, p.inflows.customerRevenue.label],
      [p.inflows.selfPayment.usd, p.inflows.selfPayment.payments, p.inflows.selfPayment.label], [p.inflows.seed.usd, p.inflows.seed.label]],
    [['customerRevenue', 'selfPayment', 'seed', 'eip3009Direct', 'other'], ['0.00', 0, LABELS.customerRevenue], ['0.01', 1, LABELS.selfPayment], ['2.10', LABELS.seed]]);

  const l = d.links;
  eq(g, 'every transaction once, in block order, with a Basescan URL and what it did (allocate and its opex together)',
    l.transactions.map((t) => [t.tx, t.block, t.url, t.what.length]),
    [[TX.gate, '68139446', `https://basescan.org/tx/${TX.gate}`, 1], [TX.seed, '68190000', `https://basescan.org/tx/${TX.seed}`, 1],
      [TX.alloc, '68193833', `https://basescan.org/tx/${TX.alloc}`, 2], [TX.buyN, '68193848', `https://basescan.org/tx/${TX.buyN}`, 1], [TX.buyG, '68193866', `https://basescan.org/tx/${TX.buyG}`, 1]]);
  eq(g, 'vault, agent, opex wallet, owner with Basescan address links; /verify.json linked',
    [l.addresses.slice(0, 4).map((x) => [x.role, x.address, x.url]), l.verify],
    [[['vault', VAULT, `https://basescan.org/address/${VAULT}`], ['agent', AGENT, `https://basescan.org/address/${AGENT}`], ['opex wallet', OPEX, `https://basescan.org/address/${OPEX}`], ['owner', OWNER, `https://basescan.org/address/${OWNER}`]], '/verify.json']);
  const sep = buildDashboard({ report: reportFixture({ network: 'eip155:84532' }) }).links;
  const other = buildDashboard({ report: reportFixture({ network: 'eip155:1' }) }).links;
  eq(g, 'Base Sepolia -> sepolia.basescan.org; a chain without an explorer -> no link', [sep.transactions[0].url.startsWith('https://sepolia.basescan.org/tx/'), other.transactions[0].url, other.addresses[0].url], [true, null, null]);
}

// ------------------------------------------------------------------ T timeline
function timeline() {
  const g = 'T timeline';
  const dry = { ...sendFixture(), label: 'dry-run', mode: 'dry-run', at: '2026-12-09T15:07:35.568Z' };
  const sepolia = { ...sendFixture(), chainId: 84532, at: '2026-12-09T07:06:25.851Z' };
  const t = timelineOf({ runs: RUNS, sends: [sendFixture(), dry, sepolia], chainId: 8453, exportedAt: '2026-12-11T16:00:00.000Z' });
  eq(g, 'decisions of the send run in order: allocate $2.11 sent, NVDAc GO sent, AAPLc NO_GO (FEED_STALE, StalePrice) skipped, GOOGLc GO sent, TSLAc skip (budget under the minimum); the dry run and Sepolia left out',
    t.decisions.map((d) => [d.step, d.token, d.usd, d.verdict, d.reasons, d.decision, d.why, d.tx]),
    [['allocate', null, '2.11', null, [], 'sent', null, TX.alloc], ['buy', NVDA, '0.50', 'GO', [], 'sent', null, TX.buyN],
      ['buy', AAPL, '0.50', 'NO_GO', ['FEED_STALE', 'StalePrice'], 'skip', 'NO_GO', null], ['buy', GOOG, '0.50', 'GO', [], 'sent', null, TX.buyG],
      ['buy', TSLA, '0.27', null, [], 'skip', 'BUDGET_LEFT_UNDER_MINIMUM', null]]);
  eq(g, 'the stale feed age is kept (57392 s) for the AAPLc row', t.decisions[2].feedAgeSec, '57392');
  eq(g, 'idle runs per UTC day with reasons, most first; the run with a tx is not idle (its evidence file is the decision)',
    [t.idle, t.activeRuns],
    [[{ day: '2026-12-10', runs: 3, first: '2026-12-10T05:15:02.869Z', last: '2026-12-10T23:45:00.000Z', reasons: [{ decision: 'skip', why: 'MARKET_CLOSED', runs: 3 }] },
      { day: '2026-12-11', runs: 4, first: '2026-12-11T13:00:00.000Z', last: '2026-12-11T15:30:00.000Z',
        reasons: [{ decision: 'skip', why: 'NOTHING_TO_DO', runs: 2 }, { decision: 'skip', why: 'MARKET_CLOSED', runs: 1 }, { decision: 'stopped', why: 'RPC_MISMATCH', runs: 1 }] }], 1]);
  eq(g, 'the last run, whatever it decided', t.lastRun, { at: '2026-12-11T15:30:00.000Z', decision: 'stopped', why: 'RPC_MISMATCH' });
  const text = JSON.stringify(t);
  const leaks = ['/root', 'receipt', 'logsBloom', 'secret detail', 'BEFORE_OPEN', h(5), 'budgetLeft', 'deviationBps', 'file'].filter((x) => text.includes(x));
  eq(g, 'the export keeps known fields only: no path, receipt, detail text, nonce, budget or deviation', leaks, []);
  eq(g, 'a decision has exactly the known keys', Object.keys(t.decisions[1]).sort(), ['at', 'decision', 'feedAgeSec', 'reasons', 'step', 'token', 'tx', 'txOk', 'usd', 'verdict', 'why'].sort());
  const stopped = timelineOf({ sends: [sendFixture({ buys: [], allocate: null, stopped: { why: 'JOURNAL_GAP', detail: 'x' } })], chainId: 8453 });
  eq(g, 'a stopped send run is a decision with its reason', stopped.decisions.map((d) => [d.step, d.why]), [['stopped', 'JOURNAL_GAP']]);

  const bad = cleanTimeline({
    kind: TIMELINE_KIND, version: TIMELINE_VERSION, chainId: 8453, exportedAt: 'yesterday',
    decisions: [
      { at: '2026-12-09T15:12:20.466Z', step: 'buy', token: 'javascript:alert(1)', usd: '<b>', decision: 'sent', verdict: 'MAYBE', reasons: ['FEED_STALE', '<script>', 7], why: '"><img src=x>', tx: 'javascript:alert(1)', txOk: 'yes', feedAgeSec: '1e9', extra: '/root/x' },
      { at: 'not a time', step: 'buy' }, { at: '2026-12-09T15:12:20.466Z', step: 'withdraw' },
    ],
    idle: [{ day: '2026-12-10', runs: 2, reasons: [{ decision: 'skip', why: 'A B', runs: 2 }, { decision: '<x>', runs: 1 }] }, { day: 'x', runs: 1 }, { day: '2026-12-11', runs: 0 }],
    lastRun: { at: '2026-12-10T05:15:02.869Z', decision: 'skip', why: 'MARKET_CLOSED', detail: '/root/stocksmaxxing' },
  });
  eq(g, 'cleanTimeline: a value off its pattern becomes null or is dropped, an entry without a time or a known step is dropped, unknown fields vanish',
    [bad.exportedAt, bad.decisions, bad.idle, bad.lastRun],
    [null, [{ at: '2026-12-09T15:12:20.466Z', step: 'buy', token: null, usd: null, decision: 'sent', verdict: null, reasons: ['FEED_STALE'], why: null, tx: null, txOk: null, feedAgeSec: null }],
      [{ day: '2026-12-10', runs: 2, first: null, last: null, reasons: [{ decision: 'skip', why: 'A B', runs: 2 }] }], { at: '2026-12-10T05:15:02.869Z', decision: 'skip', why: 'MARKET_CLOSED' }]);
  eq(g, 'cleanTimeline: not a timeline export (kind, version, chainId) -> null', [cleanTimeline({ ...t, kind: 'x' }), cleanTimeline({ ...t, version: 2 }), cleanTimeline({ ...t, chainId: '8453' }), cleanTimeline(null)], [null, null, null, null]);

  const d = buildDashboard({ report: reportFixture(), timeline: t });
  eq(g, 'in the dashboard each decision names its token by the report\'s symbol and links its tx',
    d.timeline.decisions.map((x) => [x.symbol, x.txUrl]),
    [[null, `https://basescan.org/tx/${TX.alloc}`], ['NVDAc', `https://basescan.org/tx/${TX.buyN}`], ['AAPLc', null], ['GOOGLc', `https://basescan.org/tx/${TX.buyG}`], ['TSLAc', null]]);
  const off = buildDashboard({ report: reportFixture(), timeline: { ...t, chainId: 84532 } });
  eq(g, 'a timeline of another chain, or none -> section 2 says it is not exported yet', [off.timeline.available, buildDashboard({ report: reportFixture() }).timeline.available], [false, false]);
  return t;
}

// ------------------------------------------------------------------ H HTML
function html(t) {
  const g = 'H html';
  const model = buildDashboard({ report: reportFixture(), timeline: t, builtAt: '2026-12-10T08:00:00.000Z' });
  const page = renderHtml(model);
  const json = show(model);
  eq(g, 'exactly three sections (h2): position, agent decisions, links', [...page.matchAll(/<h2>([^<]*)<\/h2>/g)].map((x) => x[1]), ['1. Vault position', '2. Agent decisions', '3. Links']);
  eq(g, 'no script, chart, form or frame: text, tables and links only', ['<script', '<svg', '<canvas', '<form', '<input', '<iframe', 'onerror', 'javascript:'].filter((x) => page.toLowerCase().includes(x)), []);
  record(g, 'the page says the value is the NAV feed, not the DEX sell value', page.includes(`Token values: ${NAV_LABEL}.`));
  record(g, 'the AAPLc row reads: NO_GO (FEED_STALE, StalePrice), feed 15.9 h old, skip', page.includes('NO_GO (FEED_STALE, StalePrice), feed 15.9 h old, skip</td>'), (page.match(/<td>NO_GO[^<]*<\/td>/) ?? [''])[0]);
  record(g, 'TSLAc: skip with its reason; NVDAc: GO, sent', page.includes('skip: BUDGET_LEFT_UNDER_MINIMUM') && page.includes('<td>GO, sent</td>'));
  record(g, 'idle runs one row per day with counted reasons', page.includes('<td>2026-12-11</td><td>4</td><td>skip NOTHING_TO_DO x2, skip MARKET_CLOSED x1, stopped RPC_MISMATCH x1</td>'));
  const links = [TX.gate, TX.seed, TX.alloc, TX.buyN, TX.buyG].every((x) => page.includes(`<a href="https://basescan.org/tx/${x}" rel="noopener noreferrer">`));
  record(g, 'every transaction and role is a Basescan link (rel noopener), /verify.json is linked', links && page.includes(`href="https://basescan.org/address/${OPEX}"`) && page.includes('<a href="/verify.json"'));
  const inflowRows = [...page.matchAll(/<tr><td>([^<]*)<\/td><td>(\$[0-9.]+)<\/td><td>(\d+) (?:payment|transfer)\(s\)/g)].map((x) => `${x[1]} ${x[2]} ${x[3]}`);
  eq(g, 'inflow titles: customer revenue $0.00 first, then self-payment $0.01 and builder seed $2.10, each its own row; no "x402 revenue" title anywhere',
    [inflowRows.slice(0, 3), page.toLowerCase().includes('x402 revenue')], [['customer revenue (x402) $0.00 0', 'self-payment (x402, the builder) $0.01 1', 'builder seed $2.10 1'], false]);
  record(g, 'signed differences: -$0.001699 and +$0.003478', page.includes('<td>-$0.001699</td>') && page.includes('<td>+$0.003478</td>'));
  eq(g, 'no server path, env or state file name in the page or the JSON', ['/root', '/srv', 'state/', 'evidence/', '.env', 'runs.jsonl'].filter((x) => page.includes(x) || json.includes(x)), []);

  eq(g, 'esc() escapes & < > " \'', esc(`&<>"'x`), '&amp;&lt;&gt;&quot;&#39;x');
  const evil = reportFixture({ status: '<b>MISMATCH</b>' });
  evil.tokens[0].symbol = '<img src=x onerror=alert(1)>';
  evil.totals.seed.label = '"><script>alert(1)</script>';
  evil.purchases[0].symbol = '</td><script>x</script>';
  const ep = renderHtml(buildDashboard({ report: evil, timeline: t }));
  eq(g, 'hostile strings in the report come out escaped (symbol, label, status, tx text)',
    [ep.includes('<img'), ep.includes('<script'), ep.includes('<b>MISMATCH'), ep.includes('&lt;img src=x onerror=alert(1)&gt;'), ep.includes('&quot;&gt;&lt;script&gt;')], [false, false, false, true, true]);
  record(g, 'a verifier status other than OK is flagged', ep.includes('<b class="warn">&lt;b&gt;MISMATCH&lt;/b&gt;</b>'));
  const none = renderHtml(buildDashboard({ report: reportFixture(), timeline: null }));
  record(g, 'no timeline -> section 2 says so, sections 1 and 3 stay', none.includes('the agent timeline has not been exported on this server yet') && (none.match(/<h2>/g) ?? []).length === 3);
  record(g, 'the CSP allows no script and no load from anywhere', /default-src 'none'/.test(DASHBOARD_CSP) && !/script-src/.test(DASHBOARD_CSP) && /frame-ancestors 'none'/.test(DASHBOARD_CSP), DASHBOARD_CSP);
}

// ------------------------------------------------------------------ X export CLI
function exporter() {
  const g = 'X export';
  const dir = mkdtempSync(join(tmpdir(), 'dash-export-'));
  try {
    mkdirSync(join(dir, 'state'), { mode: 0o700 });
    mkdirSync(join(dir, 'evidence', 'agent'), { recursive: true });
    const runLog = join(dir, 'state', 'agent-8453-runs.jsonl');
    writeFileSync(runLog, `${RUNS.map((r) => JSON.stringify(r)).join('\n')}\nnot json\n`, { mode: 0o600 });
    const sendFile = join(dir, 'evidence', 'agent', 'agent-8453-2026-12-09T15-12-20-466Z-1-1-send.json');
    writeFileSync(sendFile, JSON.stringify(sendFixture()), { mode: 0o600 });
    writeFileSync(join(dir, 'evidence', 'agent', 'agent-8453-2026-12-09T15-07-35-568Z-1-1-dry-run.json'), JSON.stringify({ ...sendFixture(), mode: 'dry-run' }), { mode: 0o600 });
    const before = [runLog, sendFile].map((f) => [readFileSync(f, 'utf8'), statSync(f).mode & 0o777]);
    const cli = (...args) => spawnSync(process.execPath, [join(ROOT, 'dashboard-export.mjs'), ...args], { encoding: 'utf8' });
    const r = cli('8453', '--dir', dir);
    const out = join(dir, 'state', 'dashboard-8453.json');
    const got = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null;
    const want = timelineOf({ runs: RUNS, sends: [sendFixture()], chainId: 8453, exportedAt: got?.exportedAt });
    eq(g, 'exit 0; state/dashboard-8453.json = timelineOf(run log, send evidence) (the unparsable line skipped and counted)',
      [r.status, show(got) === show(want), /1 unreadable run-log line/.test(r.stdout), /5 decision\(s\) from 1 send run/.test(r.stdout)], [0, true, true, true]);
    eq(g, 'the export is mode 644 (the server is not root); no temp file is left', [existsSync(out) ? (statSync(out).mode & 0o777).toString(8) : 'missing', readdirSync(join(dir, 'state')).filter((f) => f.includes('.tmp-'))], ['644', []]);
    // Under umask 077 a plain open gives 600 (the control file shows the umask applies here); the export is still 644,
    // its mode set on the fd before the write (Hermes Paket 2 D1). The child inherits the umask; ours is restored.
    const maskDir = mkdtempSync(join(tmpdir(), 'dash-umask-'));
    mkdirSync(join(maskDir, 'state'));
    const maskOut = join(maskDir, 'state', 'dashboard-8453.json');
    const oldMask = process.umask(0o077);
    let masked;
    try {
      writeFileSync(join(maskDir, 'control'), 'x', { mode: 0o644 });
      masked = cli('8453', '--dir', maskDir);
    } finally {
      process.umask(oldMask);
    }
    const modeOf = (f) => (existsSync(f) ? (statSync(f).mode & 0o777).toString(8) : 'missing');
    const maskModes = [masked.status, modeOf(join(maskDir, 'control')), modeOf(maskOut)];
    rmSync(maskDir, { recursive: true, force: true });
    eq(g, 'under umask 077 (a plain open gives 600) the export is still 0644', maskModes, [0, '600', '644']);
    // The rename fails (the output path is a directory that is not empty): exit 1 with the code only, no temp file.
    const occupied = join(dir, 'state', 'occupied');
    mkdirSync(occupied);
    writeFileSync(join(occupied, 'keep'), 'x');
    const failed = cli('8453', '--dir', dir, '--out', occupied);
    eq(g, 'a failed rename (output path is a non-empty directory) -> exit 1, the code only, no temp file left, the directory untouched',
      [failed.status, failed.stderr.trim(), readdirSync(join(dir, 'state')).filter((f) => f.includes('.tmp-')), readdirSync(occupied)],
      [1, 'dashboard export failed: EISDIR', [], ['keep']]);
    const after = [runLog, sendFile].map((f) => [readFileSync(f, 'utf8'), statSync(f).mode & 0o777]);
    record(g, 'the agent\'s files are untouched (content and mode 600)', show(after) === show(before) && after.every(([, mode]) => mode === 0o600), after.map(([, mode]) => mode.toString(8)).join(' ')); // no content in the evidence
    const emptyDir = mkdtempSync(join(tmpdir(), 'dash-empty-'));
    mkdirSync(join(emptyDir, 'state'));
    const e = cli('8453', '--dir', emptyDir);
    const emptyOut = join(emptyDir, 'state', 'dashboard-8453.json');
    const empty = existsSync(emptyOut) ? JSON.parse(readFileSync(emptyOut, 'utf8')) : {};
    rmSync(emptyDir, { recursive: true, force: true });
    eq(g, 'no run log and no evidence yet -> an empty timeline, exit 0', [e.status, empty.decisions, empty.idle, empty.lastRun], [0, [], [], null]);
    const bad = cli('--nope');
    const noDir = cli('8453', '--dir', join(dir, 'missing'), '--out', join(dir, 'missing', 'x.json'));
    eq(g, 'a bad argument or a missing output directory -> exit 1, and the message names no path', [bad.status, noDir.status, `${bad.stderr}${noDir.stderr}`.includes(dir)], [1, 1, false]);

    eq(g, 'readTimelineFile: missing -> null; the export -> parsed', [readTimelineFile(join(dir, 'none.json')), readTimelineFile(out)?.kind], [null, TIMELINE_KIND]);
    const big = join(dir, 'big.json');
    writeFileSync(big, 'x'.repeat(1_000_001));
    const junk = join(dir, 'junk.json');
    writeFileSync(junk, '{not json');
    const codeOf = (f) => { try { readTimelineFile(f); return 'read'; } catch (x) { return x.code ?? x.name; } };
    eq(g, 'readTimelineFile: over 1 MB or not JSON -> throws (the server shows no timeline)', [codeOf(big), codeOf(junk)], ['ETOOBIG', 'SyntaxError']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  position();
  const t = timeline();
  html(t);
  exporter();
  finish(0);
} catch (e) {
  console.log(`FAIL [HARNESS] ${e?.stack ?? e}`);
  finish(2, `harness: ${String(e?.message ?? e).slice(0, 200)}`);
}
