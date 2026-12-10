// lib/dashboard.mjs (Paket 2): GET /dashboard (HTML) and /dashboard.json, the vault at a glance. READ ONLY and pure:
// no RPC, no clock of its own.
//
// Built from two inputs and nothing else:
//   - the /verify.json report (lib/verify.mjs) exactly as the server caches it: balances, purchases, inflows,
//     allocations, roles, and each token's NAV feed read at the report's pinned block (report version 3);
//   - the agent timeline: a public, checked export of the agent's own records (timelineOf), written next to the run log
//     by dashboard-export.mjs. The run log and the evidence files are root-only (mode 600) and the preflight service
//     runs as an unprivileged user: it reads the export only, never the agent's files.
// Three sections, no chart, no calculator:
//   1 the vault's position per token: amount, cost basis (sum of its Purchased usdIn), value with the Chainlink NAV
//     feed (NOT what a DEX would pay for it), and the USD difference; the vault's USDC buckets; customer revenue,
//     the builder's self-payments and the builder seed apart, each titled (version 2), and other inflows;
//   2 the agent's decisions: every allocate and buy step of a send run (verdict, reasons, tx), idle runs counted per UTC
//     day with their reason;
//   3 Basescan links for every transaction and address, and /verify.json.
// Every string that reaches the HTML goes through esc(). The timeline is checked field by field (cleanTimeline) when it
// is exported and again when it is read, so a field it does not know (a path, a receipt, a detail) never reaches a page.
import { readFileSync, statSync } from 'node:fs';
import { formatUnits } from 'viem';
import { usd } from './verify.mjs';

export const DASHBOARD_VERSION = 2; // 2: inflows titled customer revenue / self-payment / seed, no "x402 revenue" sum
export const NAV_LABEL = 'valued with the Chainlink NAV feed, not the DEX sell value';
export const TIMELINE_KIND = 'stocksmaxxing-agent-timeline';
export const TIMELINE_VERSION = 1;
export const MAX_TIMELINE_BYTES = 1_000_000;
export const EXPLORERS = Object.freeze({ 8453: 'https://basescan.org', 84532: 'https://sepolia.basescan.org' });
export const NETWORK_NAMES = Object.freeze({ 8453: 'Base mainnet', 84532: 'Base Sepolia' });
/** No script, no form, nothing loaded from anywhere: the page is text, tables and links. */
export const DASHBOARD_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const MAX_DECISIONS = 500;
const MAX_DAYS = 400;
const E18 = 10n ** 18n;

const HASH = /^0x[0-9a-fA-F]{64}$/;
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CODE = /^[A-Za-z0-9_]{1,64}$/;
const CODES = /^[A-Za-z0-9_]{1,64}( [A-Za-z0-9_]{1,64}){0,7}$/; // the run log joins several skip reasons with spaces
const WORD = /^[a-z][a-z-]{0,15}$/;
const UINT = /^\d{1,30}$/;
const USD = /^\d{1,12}\.\d{2,6}$/;
const STEPS = ['allocate', 'buy', 'stopped'];

const HTML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
/** Text for HTML, in an element or an attribute. */
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => HTML_ESC[c]);
const pick = (v, re) => (typeof v === 'string' && re.test(v) ? v : null);
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const big = (v) => {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  return typeof v === 'string' && /^-?\d{1,80}$/.test(v) ? BigInt(v) : null;
};
const usdOf = (raw) => { const v = big(raw); return v === null || v < 0n ? null : usd(v); };
const isoOf = (sec) => { const v = big(sec); return v === null || v <= 0n || v > 10n ** 11n ? null : new Date(Number(v) * 1000).toISOString(); };

/**
 * The timeline as the dashboard may show it, or null when `t` is not a timeline export. Only the fields below survive,
 * each checked against its pattern (a value that fails becomes null, an entry without a time or a step is dropped).
 */
export function cleanTimeline(t) {
  if (!t || typeof t !== 'object' || t.kind !== TIMELINE_KIND || t.version !== TIMELINE_VERSION || !Number.isSafeInteger(t.chainId)) return null;
  const decisions = (Array.isArray(t.decisions) ? t.decisions : []).slice(-MAX_DECISIONS).flatMap((d) => {
    const at = pick(d?.at, ISO);
    if (!at || !STEPS.includes(d.step)) return [];
    return [{
      at, step: d.step, token: pick(d.token, ADDR), usd: pick(d.usd, USD), decision: pick(d.decision, WORD),
      verdict: ['GO', 'NO_GO'].includes(d.verdict) ? d.verdict : null,
      reasons: (Array.isArray(d.reasons) ? d.reasons : []).map((r) => pick(r, CODE)).filter(Boolean).slice(0, 8),
      why: pick(d.why, CODES), tx: pick(d.tx, HASH), txOk: typeof d.txOk === 'boolean' ? d.txOk : null,
      feedAgeSec: pick(typeof d.feedAgeSec === 'number' ? String(d.feedAgeSec) : d.feedAgeSec, UINT),
    }];
  });
  const idle = (Array.isArray(t.idle) ? t.idle : []).slice(-MAX_DAYS).flatMap((d) => {
    const day = pick(d?.day, DAY);
    if (!day || !Number.isSafeInteger(d.runs) || d.runs < 1) return [];
    const reasons = (Array.isArray(d.reasons) ? d.reasons : []).flatMap((r) => (pick(r?.decision, WORD) && Number.isSafeInteger(r.runs) && r.runs > 0
      ? [{ decision: r.decision, why: pick(r.why, CODES), runs: r.runs }] : [])).slice(0, 20);
    return [{ day, runs: d.runs, first: pick(d.first, ISO), last: pick(d.last, ISO), reasons }];
  });
  const lastAt = pick(t.lastRun?.at, ISO);
  return {
    kind: TIMELINE_KIND, version: TIMELINE_VERSION, chainId: t.chainId, exportedAt: pick(t.exportedAt, ISO), decisions, idle,
    activeRuns: Number.isSafeInteger(t.activeRuns) && t.activeRuns >= 0 ? t.activeRuns : 0,
    lastRun: lastAt ? { at: lastAt, decision: pick(t.lastRun.decision, WORD), why: pick(t.lastRun.why, CODES) } : null,
  };
}

/**
 * The timeline export from the agent's own records. runs: the parsed lines of state/agent-<chainId>-runs.jsonl.
 * sends: the parsed evidence files of send runs (evidence/agent/agent-<chainId>-*-send.json); dry runs and other chains
 * are left out. Every allocate and buy step of a send run is a decision; a run-log line without a transaction is an
 * idle run, counted per UTC day and reason (a run with transactions has its evidence file, so it is not counted twice).
 */
export function timelineOf({ runs = [], sends = [], chainId, exportedAt }) {
  const decisions = [];
  const sent = sends.filter((ev) => ev?.mode === 'send' && Number(ev.chainId) === chainId).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  for (const ev of sent) {
    const a = ev.allocate;
    if (a?.decision) {
      decisions.push({ at: ev.at, step: 'allocate', token: null, usd: usdOf(a.inflow), decision: a.decision, verdict: null, reasons: [], why: a.why ?? null,
        tx: a.tx?.hash ?? null, txOk: a.tx ? a.tx.ok === true : null, feedAgeSec: null });
    }
    for (const b of Array.isArray(ev.buys) ? ev.buys : []) {
      decisions.push({ at: ev.at, step: 'buy', token: b.token, usd: usdOf(b.usdIn), decision: b.decision, verdict: b.verdict?.verdict ?? null,
        reasons: b.verdict?.reasons ?? [], why: b.why ?? null, tx: b.tx?.hash ?? null, txOk: b.tx ? b.tx.ok === true : null, feedAgeSec: b.verdict?.feedAge ?? null });
    }
    if (ev.stopped) decisions.push({ at: ev.at, step: 'stopped', decision: 'stopped', why: ev.stopped.why ?? null, reasons: [] });
  }
  const mine = runs.filter((r) => r?.mode === 'send' && pick(r.at, ISO));
  const idleRuns = mine.filter((r) => !(Array.isArray(r.tx) && r.tx.length > 0));
  const days = new Map();
  for (const r of idleRuns) {
    const day = r.at.slice(0, 10);
    const d = days.get(day) ?? { day, runs: 0, first: r.at, last: r.at, reasons: new Map() };
    d.runs += 1;
    if (r.at < d.first) d.first = r.at;
    if (r.at > d.last) d.last = r.at;
    const key = JSON.stringify([r.decision ?? null, r.why ?? null]);
    d.reasons.set(key, (d.reasons.get(key) ?? 0) + 1);
    days.set(day, d);
  }
  const idle = [...days.values()].sort((x, y) => x.day.localeCompare(y.day)).map((d) => ({
    day: d.day, runs: d.runs, first: d.first, last: d.last,
    reasons: [...d.reasons].map(([k, n]) => { const [decision, why] = JSON.parse(k); return { decision, why, runs: n }; }).sort((x, y) => y.runs - x.runs),
  }));
  const last = mine.reduce((acc, r) => (!acc || r.at > acc.at ? r : acc), null);
  return cleanTimeline({
    kind: TIMELINE_KIND, version: TIMELINE_VERSION, chainId, exportedAt, decisions, idle, activeRuns: mine.length - idleRuns.length,
    lastRun: last ? { at: last.at, decision: last.decision, why: last.why ?? null } : null,
  });
}

/** A token's NAV numbers, or null without a usable feed answer (version 2 report, answer <= 0, bad decimals). */
function navOf(t, balance) {
  const answer = big(t.feed?.answer);
  const [fd, td] = [t.feed?.decimals, t.decimals];
  if (answer === null || answer <= 0n || !Number.isInteger(fd) || !Number.isInteger(td) || fd < 0 || td < 0 || fd > 36 || td > 36) return null;
  const m = big(t.uiMultiplier);
  const M = m !== null && m > 0n ? m : null;
  return {
    // balance raw units x answer USD per whole raw token, in USDC units (6 decimals), rounded down.
    valueRaw: (balance * answer * 10n ** 6n) / 10n ** BigInt(fd + td),
    // A UI share is raw x uiMultiplier / 1e18: the price of one share is the raw price / multiplier.
    pricePerShare: M ? usd((answer * E18 * 10n ** 6n) / (M * 10n ** BigInt(fd))) : null,
    shares: M ? formatUnits((balance * M) / E18, td) : null,
    feedUpdatedAt: isoOf(t.feed?.updatedAt),
  };
}

/**
 * The dashboard model (served as /dashboard.json and rendered by renderHtml) from a /verify.json report (strings or
 * bigints) and a timeline export (or null). builtAt: when the report was computed (ISO), shown as is.
 */
export function buildDashboard({ report, timeline = null, builtAt = null }) {
  const chainId = Number(String(report.network ?? '').split(':')[1]);
  const explorer = EXPLORERS[chainId] ?? null;
  const T = report.totals;
  const purchases = Array.isArray(report.purchases) ? report.purchases : [];
  const tokenList = Array.isArray(report.tokens) ? report.tokens : [];
  const symbolOf = (a) => tokenList.find((t) => same(t.address, a))?.symbol ?? null;
  const addressUrl = (a) => (explorer && pick(a, ADDR) ? `${explorer}/address/${a}` : null);
  const txUrl = (h) => (explorer && pick(h, HASH) ? `${explorer}/tx/${h}` : null);

  const held = tokenList.map((t) => {
    const mine = purchases.filter((p) => same(p.token, t.address));
    const balance = big(t.balance) ?? 0n;
    const cost = mine.reduce((s, p) => s + (big(p.amountIn?.raw) ?? 0n), 0n);
    const nav = navOf(t, balance);
    return {
      symbol: t.symbol, address: t.address, balanceRaw: balance.toString(), decimals: Number.isInteger(t.decimals) ? t.decimals : null, shares: nav?.shares ?? null,
      purchases: mine.length, costBasisUsd: usd(cost), costRaw: cost, navPricePerShareUsd: nav?.pricePerShare ?? null,
      navValueUsd: nav ? usd(nav.valueRaw) : null, valueRaw: nav?.valueRaw ?? null, diffUsd: nav ? usd(nav.valueRaw - cost) : null,
      feedUpdatedAt: nav?.feedUpdatedAt ?? null,
    };
  }).filter((t) => t.balanceRaw !== '0' || t.purchases > 0);
  const valued = held.every((t) => t.valueRaw !== null);
  const costAll = held.reduce((s, t) => s + t.costRaw, 0n);
  const valueAll = valued ? held.reduce((s, t) => s + t.valueRaw, 0n) : null;
  const tokens = held.map(({ costRaw, valueRaw, ...t }) => t); // eslint-disable-line no-unused-vars

  const money = (x) => x?.usd ?? null;
  const position = {
    valuation: NAV_LABEL,
    tokens,
    total: { costBasisUsd: usd(costAll), navValueUsd: valueAll === null ? null : usd(valueAll), diffUsd: valueAll === null ? null : usd(valueAll - costAll) },
    notHeld: tokenList.filter((t) => !held.some((h) => same(h.address, t.address))).map((t) => t.symbol),
    balances: {
      usdcInVault: money(T.usdcBalance), reserve: money(T.reserve), opexPaidOut: money(T.opexOut), investBudget: money(T.investBudget),
      invested: money(T.invested), budgetLeft: money(T.budgetLeft), unallocated: money(T.unallocated),
    },
    // Version 2: customers, the builder's own test payments and the seed apart, each titled; no x402 sum that reads as revenue.
    inflows: {
      customerRevenue: { usd: money(T.customerRevenue), payments: T.customerRevenue?.payments ?? 0, label: T.customerRevenue?.label ?? null },
      selfPayment: { usd: money(T.selfPayment), payments: T.selfPayment?.payments ?? 0, label: T.selfPayment?.label ?? null },
      seed: { usd: money(T.seed), transfers: T.seed?.transfers ?? 0, label: T.seed?.label ?? null },
      eip3009Direct: { usd: money(T.eip3009Direct), transfers: T.eip3009Direct?.transfers ?? 0, label: T.eip3009Direct?.label ?? null },
      other: { usd: money(T.otherInflow), transfers: T.otherInflow?.transfers ?? 0, label: T.otherInflow?.label ?? null },
    },
  };

  const t = cleanTimeline(timeline);
  const agentTimeline = t && t.chainId === chainId ? {
    available: true, exportedAt: t.exportedAt, lastRun: t.lastRun, activeRuns: t.activeRuns, idle: t.idle,
    decisions: t.decisions.map((d) => ({ ...d, symbol: d.token ? symbolOf(d.token) : null, txUrl: txUrl(d.tx) })),
  } : { available: false, note: 'the agent timeline has not been exported on this server yet' };

  // Every transaction once, in chain order, with what it did.
  const txs = new Map();
  const addTx = (hash, block, what) => {
    const h = pick(hash, HASH);
    if (!h) return;
    const e = txs.get(h.toLowerCase()) ?? { tx: h, block: big(block)?.toString() ?? null, what: [], url: txUrl(h) };
    if (!e.what.includes(what)) e.what.push(what);
    txs.set(h.toLowerCase(), e);
  };
  for (const i of report.inflows ?? []) addTx(i.tx, i.block, `$${i.amount?.usd} in: ${i.label}`);
  for (const a of report.allocations ?? []) addTx(a.tx, a.block, `allocate #${a.id}: $${a.inflow?.usd} -> reserve $${a.reserve?.usd}, opex $${a.opex?.usd}, invest $${a.invest?.usd}`);
  for (const o of report.outflows ?? []) if (o.kind === 'opex') addTx(o.tx, o.block, `opex $${o.amount?.usd} to the opex wallet`);
  for (const p of purchases) addTx(p.tx, p.block, `buy ${p.symbol}: $${p.amountIn?.usd}`);
  for (const e of report.otherEvents ?? []) addTx(e.tx, e.block, `${e.name} ${symbolOf(e.token) ?? e.token}`);
  if (agentTimeline.available) {
    for (const d of agentTimeline.decisions) if (d.tx && !txs.has(d.tx.toLowerCase())) addTx(d.tx, null, `agent ${d.step}${d.symbol ? ` ${d.symbol}` : ''}${d.txOk === false ? ' (did not land)' : ''}`);
  }
  const blockOf = (e) => (e.block === null ? Infinity : Number(e.block));
  const transactions = [...txs.values()].sort((x, y) => (blockOf(x) === blockOf(y) ? 0 : blockOf(x) < blockOf(y) ? -1 : 1));

  const roles = report.roles ?? {};
  const addresses = [
    ['vault', report.vault], ['agent', roles.agent], ['opex wallet', roles.opexWallet], ['owner', roles.owner], ['USDC', report.usdc],
    ...tokenList.map((x) => [`token ${x.symbol}`, x.address]), ...tokenList.filter((x) => x.feed?.address).map((x) => [`NAV feed ${x.symbol}`, x.feed.address]),
  ].filter(([, a]) => pick(a, ADDR)).map(([role, address]) => ({ role, address, url: addressUrl(address) }));

  return {
    kind: 'stocksmaxxing-dashboard', version: DASHBOARD_VERSION, network: report.network, networkName: NETWORK_NAMES[chainId] ?? null,
    vault: report.vault, block: report.block, verifyStatus: report.status, verifyVersion: report.version, builtAt,
    source: 'the /verify.json report this server caches (no chain read of its own) and the agent timeline export',
    position, timeline: agentTimeline,
    links: { explorer, verify: '/verify.json', json: '/dashboard.json', addresses, transactions },
  };
}

// ---------------------------------------------------------------- HTML

const hours = (sec) => (sec === null ? null : `${(Number(sec) / 3600).toFixed(1)} h`);
const a = (href, text) => (href ? `<a href="${esc(href)}" rel="noopener noreferrer">${esc(text)}</a>` : esc(text));
const short = (h) => (typeof h === 'string' && h.length > 14 ? `${h.slice(0, 8)}…${h.slice(-6)}` : h);
const dollars = (v) => (v === null || v === undefined ? 'n/a' : `$${v}`);
const signed = (v) => (v === null || v === undefined ? 'n/a' : v.startsWith('-') ? `-$${v.slice(1)}` : `+$${v}`);
const row = (cells, head = false) => `<tr>${cells.map((c) => (head ? `<th>${c}</th>` : `<td>${c}</td>`)).join('')}</tr>`;
const table = (head, rows) => `<table><thead>${row(head.map(esc), true)}</thead><tbody>${rows.join('')}</tbody></table>`;

/** What a decision row says, in words. */
function said(d) {
  if (d.step === 'stopped') return `stopped: ${d.why ?? 'no reason recorded'}`;
  const parts = [];
  if (d.verdict) parts.push(`${d.verdict}${d.reasons.length ? ` (${d.reasons.join(', ')})` : ''}`);
  if (d.feedAgeSec !== null && d.verdict === 'NO_GO' && d.reasons.some((r) => r === 'FEED_STALE' || r === 'StalePrice')) parts.push(`feed ${hours(d.feedAgeSec)} old`);
  const why = d.why && d.why !== d.verdict ? `: ${d.why}` : ''; // a skip for a NO_GO says the verdict once
  parts.push(d.decision === 'sent' ? (d.txOk === false ? 'sent, did not land' : 'sent') : `${d.decision ?? '?'}${why}`);
  return parts.join(', ');
}

/** The page: three sections, every value escaped, no script. */
export function renderHtml(m) {
  const p = m.position;
  const tokenRows = p.tokens.map((t) => row([
    esc(t.symbol), esc(t.shares ?? 'n/a'), esc(dollars(t.costBasisUsd)), esc(String(t.purchases)), esc(dollars(t.navPricePerShareUsd)),
    esc(dollars(t.navValueUsd)), esc(signed(t.diffUsd)), esc(t.feedUpdatedAt ?? 'n/a'),
  ]));
  const tot = p.total;
  tokenRows.push(row(['<b>total</b>', '', esc(dollars(tot.costBasisUsd)), '', '', esc(dollars(tot.navValueUsd)), esc(signed(tot.diffUsd)), '']));
  const b = p.balances;
  const bal = [
    ['USDC in the vault', b.usdcInVault], ['reserve (30% of each allocation; the vault has no withdraw)', b.reserve], ['opex paid out to the opex wallet', b.opexPaidOut],
    ['invest budget (all allocations)', b.investBudget], ['invested (all buys)', b.invested], ['invest budget left', b.budgetLeft], ['not allocated yet', b.unallocated],
  ].map(([k, v]) => row([esc(k), esc(dollars(v))]));
  const f = p.inflows;
  const inflowRows = [
    row([esc('customer revenue (x402)'), esc(dollars(f.customerRevenue.usd)), esc(`${f.customerRevenue.payments} payment(s): ${f.customerRevenue.label ?? ''}`)]),
    row([esc('self-payment (x402, the builder)'), esc(dollars(f.selfPayment.usd)), esc(`${f.selfPayment.payments} payment(s): ${f.selfPayment.label ?? ''}`)]),
    row([esc('builder seed'), esc(dollars(f.seed.usd)), esc(`${f.seed.transfers} transfer(s): ${f.seed.label ?? ''}`)]),
    row([esc('eip3009-direct'), esc(dollars(f.eip3009Direct.usd)), esc(`${f.eip3009Direct.transfers} transfer(s): ${f.eip3009Direct.label ?? ''}`)]),
    row([esc('other inflow'), esc(dollars(f.other.usd)), esc(`${f.other.transfers} transfer(s): ${f.other.label ?? ''}`)]),
  ];

  const tl = m.timeline;
  let agent;
  if (!tl.available) {
    agent = `<p>${esc(tl.note)}</p>`;
  } else {
    const dRows = tl.decisions.map((d) => row([
      esc(d.at.replace('T', ' ').replace(/\.\d+Z$/, 'Z')), esc(d.step), esc(d.symbol ?? (d.token ? short(d.token) : '')), esc(d.usd ? `$${d.usd}` : ''),
      esc(said(d)), d.tx ? a(d.txUrl, short(d.tx)) : '',
    ]));
    const iRows = tl.idle.map((d) => row([
      esc(d.day), esc(String(d.runs)), esc(d.reasons.map((r) => `${r.decision}${r.why ? ` ${r.why}` : ''} x${r.runs}`).join(', ')),
      esc(`${(d.first ?? '').slice(11, 16)}-${(d.last ?? '').slice(11, 16)}`),
    ]));
    agent = `<h3>Decisions (send runs)</h3>${dRows.length ? table(['time (UTC)', 'step', 'token', 'amount', 'decision', 'tx'], dRows) : '<p>none yet</p>'}`
      + `<h3>Idle runs per UTC day</h3>${iRows.length ? table(['day', 'runs', 'reason', 'first-last (UTC)'], iRows) : '<p>none yet</p>'}`
      + `<p class="note">${esc(`Logged runs with transactions: ${tl.activeRuns}. Last run: ${tl.lastRun ? `${tl.lastRun.at} (${tl.lastRun.decision ?? '?'}${tl.lastRun.why ? ` ${tl.lastRun.why}` : ''})` : 'none'}. Timeline exported at ${tl.exportedAt ?? 'unknown'}; the agent runs every 15 minutes.`)}</p>`;
  }

  const l = m.links;
  const addrRows = l.addresses.map((x) => row([esc(x.role), a(x.url, x.address)]));
  const txRows = l.transactions.map((x) => row([esc(x.block ?? ''), a(x.url, short(x.tx)), esc(x.what.join('; '))]));
  const status = m.verifyStatus === 'OK' ? esc(m.verifyStatus) : `<b class="warn">${esc(m.verifyStatus)}</b>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nibblet vault dashboard</title>
<style>
body{font:15px/1.45 system-ui,sans-serif;margin:0;padding:1rem;color:#1b1b1b;background:#fafafa}
main{max-width:64rem;margin:0 auto}
table{border-collapse:collapse;margin:.5rem 0 1rem;width:100%}
th,td{border-bottom:1px solid #ddd;padding:.3rem .5rem;text-align:left;vertical-align:top;font-variant-numeric:tabular-nums}
th{font-weight:600}
.note{color:#555}
.warn{color:#a40000}
a{color:#0645ad}
@media (prefers-color-scheme:dark){body{color:#e8e8e8;background:#151515}th,td{border-color:#333}.note{color:#aaa}a{color:#8ab4f8}.warn{color:#ff8a80}}
</style>
</head>
<body>
<main>
<h1>Nibblet vault</h1>
<p class="note">${esc(m.networkName ?? m.network)}, vault ${a(l.addresses.find((x) => x.role === 'vault')?.url, m.vault)}, block ${esc(m.block)}, verifier status ${status}. Built from ${a(l.verify, '/verify.json')} (the same cached report, at most 60 s old); the data is ${a(l.json, '/dashboard.json')}.</p>
<section>
<h2>1. Vault position</h2>
<p><b>${esc(`Token values: ${p.valuation}.`)}</b></p>
${table(['token', 'shares', 'cost basis (Purchased)', 'buys', 'NAV per share', 'NAV value', 'difference', 'feed updated (UTC)'], tokenRows)}
${p.notHeld.length ? `<p class="note">${esc(`Not held: ${p.notHeld.join(', ')}.`)}</p>` : ''}
${table(['vault USDC', 'USD'], bal)}
${table(['inflow', 'USD', 'what it is'], inflowRows)}
</section>
<section>
<h2>2. Agent decisions</h2>
${agent}
</section>
<section>
<h2>3. Links</h2>
<p>${a(l.verify, 'Full verifier report: /verify.json')}</p>
${table(['role', 'address'], addrRows)}
${table(['block', 'transaction', 'what'], txRows)}
</section>
</main>
</body>
</html>
`;
}

/**
 * The timeline export at `path` (parsed, not yet checked: buildDashboard does that), or null when it does not exist yet.
 * Throws on anything else (unreadable, too large, not JSON). Read at most once per report (60 s), so synchronously.
 */
export function readTimelineFile(path) {
  try {
    if (statSync(path).size > MAX_TIMELINE_BYTES) throw Object.assign(new Error('timeline export too large'), { code: 'ETOOBIG' });
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    if (e?.code === 'ENOENT') return null;
    throw e;
  }
}
