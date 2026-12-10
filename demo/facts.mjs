// Step 1: the facts the narration states, read from the live service (free GETs only: /health, /verify.json) and the
// agent's send-run evidence, then checked. Any claim that no longer holds stops the build. Writes build/facts.json for
// the cards. READ ONLY: no payment, no transaction.
import { readFileSync, writeFileSync } from 'node:fs';
import { BUILD, ROOT, SEND_RUN, SERVICE, VAULT, dir, parseScript } from './lib.mjs';

const get = async (path) => {
  const r = await fetch(`${SERVICE}${path}`, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
};
const problems = [];
const check = (ok, what) => { if (!ok) problems.push(what); };

const script = readFileSync(new URL('./script.md', import.meta.url), 'utf8');
// Kept out of the script by request: one word (spelled in parts so this file does not carry it) and the em dash.
const BANNED_WORD = ['tra', 'ction'].join('');
check(!script.toLowerCase().includes(BANNED_WORD), 'script.md uses a word kept out of every label and text');
check(!script.includes(String.fromCharCode(0x2014)), 'script.md has an em dash');
const scenes = parseScript(script);

// Vault and holdings scenes: the contract's constants, read from the source (never changed here).
const sol = readFileSync(`${ROOT}contracts/Vault.sol`, 'utf8');
const constant = (name) => sol.match(new RegExp(`constant ${name} = ([0-9_]+(?: hours)?);`))?.[1];
const want = { RESERVE_BPS: '3_000', OPEX_BPS: '1_000', OPEX_PER_DAY: '200_000', CAP_BPS: '4_000', MIN_BUY: '500_000', MAX_FEED_AGE: '4 hours', DEVIATION_BPS: '200' };
for (const [k, v] of Object.entries(want)) check(constant(k) === v, `Vault.sol ${k} = ${constant(k)}, the script says ${v}`);
check(!/function\s+withdraw/i.test(sol), 'Vault.sol has a withdraw function');

const [health, report] = await Promise.all([get('/health'), get('/verify.json')]);
const run = JSON.parse(readFileSync(`${ROOT}${SEND_RUN}`, 'utf8'));
const symbolOf = Object.fromEntries((report.tokens ?? []).map((t) => [t.address?.toLowerCase(), t.symbol]));

// Preflight scene: price $0.01 in USDC (6 decimals), paid to the vault, on Base mainnet.
check(health.price === '10000' && health.payTo === VAULT && health.network === 'eip155:8453', `/health price ${health.price} payTo ${health.payTo}`);
// Verify and honest scenes.
const t = report.totals ?? {};
check(report.status === 'OK', `/verify.json status ${report.status}`);
check(report.version >= 4, `/verify.json version ${report.version} (no customerRevenue)`);
check(t.customerRevenue?.usd === '0.00' && t.customerRevenue?.payments === 0, `customer revenue ${t.customerRevenue?.usd}`);
check(t.selfPayment?.usd === '0.01' && t.selfPayment?.payments === 1, `self-payment ${t.selfPayment?.usd} x${t.selfPayment?.payments}`);
check(t.revenueX402?.payments === 1, `x402 payments ${t.revenueX402?.payments} (the script says the only one)`);
check(t.seed?.usd === '2.10', `seed ${t.seed?.usd}`);
// Txs scene: one allocate of $2.11, two buys.
const alloc = report.allocations ?? [];
check(alloc.length >= 1 && alloc[0].inflow?.usd === '2.11', `allocation 1 inflow ${alloc[0]?.inflow?.usd}`);
check(run.allocate?.decision === 'sent' && run.allocate?.inflow === '2110000' && run.allocate?.tx?.hash === alloc[0]?.tx, 'send run allocate differs from the report');
// Agent scene: the decisions of the first send run.
const buys = (run.buys ?? []).map((b) => ({
  symbol: symbolOf[b.token.toLowerCase()] ?? b.token, usd: (Number(b.usdIn) / 1e6).toFixed(2), decision: b.decision, why: b.why ?? null,
  verdict: b.verdict?.verdict ?? null, reasons: b.verdict?.reasons ?? [], feedAgeSec: b.verdict?.feedAge ?? null, tx: b.tx?.hash ?? null,
}));
const by = Object.fromEntries(buys.map((b) => [b.symbol, b]));
check(by.NVDAc?.verdict === 'GO' && by.NVDAc?.decision === 'sent' && by.NVDAc?.usd === '0.50', 'NVDAc not GO/sent $0.50');
check(by.GOOGLc?.verdict === 'GO' && by.GOOGLc?.decision === 'sent' && by.GOOGLc?.usd === '0.50', 'GOOGLc not GO/sent $0.50');
check(by.AAPLc?.verdict === 'NO_GO' && by.AAPLc?.reasons.includes('FEED_STALE') && (Number(by.AAPLc?.feedAgeSec) / 3600).toFixed(1) === '15.9', 'AAPLc not NO_GO FEED_STALE 15.9 h');
check(by.TSLAc?.decision === 'skip' && by.TSLAc?.why === 'BUDGET_LEFT_UNDER_MINIMUM', 'TSLAc not skipped for the minimum');
const purchases = (report.purchases ?? []).map((p) => ({ symbol: p.symbol, usd: p.amountIn?.usd, tx: p.tx }));
check(purchases.length === 2 && purchases.every((p, i) => p.tx === [by.NVDAc?.tx, by.GOOGLc?.tx][i]), 'purchases differ from the send run');
// Holdings scene: the vault holds the two bought tokens.
const held = (report.tokens ?? []).filter((x) => BigInt(x.balance ?? 0) > 0n).map((x) => x.symbol);
check(held.join() === 'NVDAc,GOOGLc', `holdings ${held.join()}`);

if (problems.length) {
  console.error(`facts: ${problems.length} claim(s) no longer hold, nothing recorded:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
const facts = {
  checkedAt: new Date().toISOString(), service: SERVICE, vault: VAULT, block: report.block, status: report.status,
  priceUsd: '0.01', customerRevenue: t.customerRevenue.usd, selfPayment: t.selfPayment.usd, seed: t.seed.usd,
  invested: t.invested?.usd, budgetLeft: t.budgetLeft?.usd,
  allocation: { tx: alloc[0].tx, inflow: alloc[0].inflow.usd, reserve: alloc[0].reserve.usd, opex: alloc[0].opex.usd, invest: alloc[0].invest.usd },
  run: { at: run.at, buys }, purchases, held, scenes: scenes.map((s) => s.id),
};
writeFileSync(`${dir(BUILD)}facts.json`, `${JSON.stringify(facts, null, 1)}\n`);
console.log(`facts OK at block ${report.block}: customer ${facts.customerRevenue}, self ${facts.selfPayment}, seed ${facts.seed}, held ${held.join(', ')}, ${scenes.length} scenes`);
