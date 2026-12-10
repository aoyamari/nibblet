// lib/chain.mjs against Base mainnet state. READ ONLY: reads at a pinned block, and eth_simulateV1 with a prelude that
// deploys the vault inside the simulation (the seam server.mjs never uses). Nothing is broadcast.
//
//   node test/chain.sim.mjs            (RPC=<url> to change the endpoint; it is printed and stored redacted)
//
// Groups: A pure rules | B regression at the pinned fixture block (exact values) | C live smoke at head - 3 (no block
// injected) | D the vault inside a simulation on the fixture block | E leak checks over everything this run printed
// and wrote. Every account is generated here and thrown away; the loadAccount cases write a throwaway key to a temp
// file and only print booleans.
//
// Exit codes: 0 all pass | 1 a lib/chain.mjs assertion failed | 2 harness failure (RPC, a prelude that did not run).
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { createRequire } from 'node:module';
import {
  createPublicClient, custom, encodeDeployData, getContractAddress, decodeFunctionResult, encodeFunctionResult, parseAbi, toHex,
} from 'viem';
import { base } from 'viem/chains';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { compileWithMocks } from '../lib/build.mjs';
import * as chain from '../lib/chain.mjs';
import * as S from './sim-vault.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const RPC = process.env.RPC ?? 'https://base-rpc.publicnode.com';
const RPC_LABEL = process.env.RPC ? 'RPC from the RPC env variable (URL not recorded)' : 'default public Base RPC (URL not recorded)'; // Hermes server #6
const RPC_HOST = new URL(RPC).host;
const FAKE_RPC = 'http://127.0.0.1:9/v2/FAKEKEY'; // Hermes #15: this key must never appear in any output
const { USDC, NVDAC, FEED, POOL, ROUTER, FACTORY, AAPLC, AAPLC_POOL, FIXTURE_BLOCK: FIX } = S;
const USD = 500_000n; // $0.50
const HOUR = 3600n;
// Regression values at the fixture block (Hermes #23), read once on 8 Dec and pinned.
const FIXTURE = { quoteOut: S.FIXTURE_QUOTE_OUT, policyId: 5n };

const feedAbi = parseAbi(['function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)']);
const show = (v) => chain.toJson(v);
const codes = (x) => (x?.reasons ?? []).map((r) => r.code);
// Paket 3: [verdict (market only), marketVerdict (its alias), the vault's agentVerdict, market reasons, vault reasons].
const view = (r) => [r.verdict, r.marketVerdict, r.agentVerdict?.verdict, codes(r), codes(r.agentVerdict)];

// ------------------------------------------------------------------ results (everything printed is also kept for E)

// Printed as is: only the harness redacts (stacks of unexpected errors), so a leak from the library shows up in E.
const printed = [];
const say = (line) => {
  printed.push(line);
  console.log(line);
};
const results = [];
const info = {};
const record = (group, name, pass, detail = '') => {
  results.push({ group, case: name, pass, detail });
  say(`${pass ? 'PASS' : 'FAIL [CHAIN]'} ${group} | ${name}${detail ? ` | ${detail}` : ''}`);
};
const eq = (group, name, got, want) => record(group, name, show(got) === show(want), `got ${show(got)}${show(got) === show(want) ? '' : `, want ${show(want)}`}`);
function finish(code, note) {
  const evidence = () => chain.toJson({ at: new Date().toISOString(), rpc: RPC_LABEL, passed: results.filter((r) => r.pass).length, failed: results.filter((r) => !r.pass).length, note, info, results }, 1);
  // E: the leak check runs over the final evidence text and every printed line, then is recorded in it.
  const leaked = [evidence(), ...printed].filter((t) => t.includes('FAKEKEY') || t.includes('/v2/FAKE') || /127\.0\.0\.1:9(?!\d)/.test(t) || t.includes(RPC_HOST));
  record('E leaks', 'neither the fake RPC key nor any RPC host (fake or real) appears in a printed line or the evidence file (Hermes #15, server #6)', leaked.length === 0, `${printed.length} lines checked`);
  if (leaked.length && code === 0) code = 1;
  writeFileSync(`${ROOT}evidence/t5_chain_result.json`, evidence());
  const failed = results.filter((r) => !r.pass).length;
  say(`\n${results.length - failed}/${results.length} pass${note ? ` | ${note}` : ''} | written to evidence/t5_chain_result.json`);
  process.exit(code);
}
const harness = (msg) => {
  say(`FAIL [HARNESS] ${chain.redact(msg)}`);
  finish(2, `harness: ${chain.redact(msg).slice(0, 300)}`);
};

let C;
let realPub;

// ------------------------------------------------------------------ A. pure rules (no RPC)

// NYSE 2026-2027 as published (NYSE Group press release, 2025; nyse.com/markets/hours-calendars). Independent of the
// library's table on purpose: the library must match this list exactly.
const NYSE_PUBLISHED = {
  2026: {
    holidays: ['2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25'],
    early: ['2026-11-27', '2026-12-24'],
  },
  2027: {
    holidays: ['2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24'],
    early: ['2027-11-26'],
  },
};

function pure() {
  const g = 'A pure';
  const ts = (iso) => BigInt(Date.parse(iso) / 1000);
  const at = (iso) => chain.marketStatus(ts(iso));
  const open = (isos) => isos.map((i) => at(i).open);
  eq(g, 'market EST: Tue 09:29 closed, 09:30 open, 15:59 open, 16:00 closed',
    open(['2026-12-08T14:29:00Z', '2026-12-08T14:30:00Z', '2026-12-08T20:59:00Z', '2026-12-08T21:00:00Z']), [false, true, true, false]);
  eq(g, 'market DST 2026: Fri 6 Mar EST opens 14:30Z; Mon 9 Mar EDT opens 13:30Z and closes 20:00Z; Mon 2 Nov EST again 14:30Z',
    open(['2026-03-06T14:29:00Z', '2026-03-06T14:30:00Z', '2026-03-09T13:29:00Z', '2026-03-09T13:30:00Z', '2026-03-09T19:59:00Z', '2026-03-09T20:00:00Z', '2026-11-02T14:29:00Z', '2026-11-02T14:30:00Z']),
    [false, true, false, true, true, false, false, true]);
  eq(g, 'NYSE table in lib/chain.mjs == the published 2026 + 2027 calendar, exactly', chain.NYSE, NYSE_PUBLISHED);
  const all = (y, k) => NYSE_PUBLISHED[y][k];
  const hol = [...all(2026, 'holidays'), ...all(2027, 'holidays')];
  eq(g, `every 2026/2027 holiday (${hol.length}) closed all day as HOLIDAY, incl. 2027-01-01, 07-05, 11-25, 12-24`,
    hol.map((d) => `${d}:${at(`${d}T16:00:00Z`).why}`), hol.map((d) => `${d}:HOLIDAY`));
  const early = [...all(2026, 'early'), ...all(2027, 'early')];
  eq(g, `every early close (${early.join(', ')}): 12:59 ET open, 13:00 ET EARLY_CLOSE`,
    early.map((d) => `${at(`${d}T17:59:00Z`).why}/${at(`${d}T18:00:00Z`).why}`), early.map(() => 'OPEN/EARLY_CLOSE'));
  eq(g, '2027 ordinary days open: Mon 4 Jan, Fri 2 Jul, Thu 23 Dec (11:00 ET)',
    open(['2027-01-04T16:00:00Z', '2027-07-02T15:00:00Z', '2027-12-23T16:00:00Z']), [true, true, true]);
  eq(g, 'years outside the calendar are closed (fail-closed): Wed 31 Dec 2025, Mon 3 Jan 2028',
    [at('2025-12-31T16:00:00Z').why, at('2028-01-03T16:00:00Z').why], ['CALENDAR_UNKNOWN', 'CALENDAR_UNKNOWN']);
  eq(g, 'weekend closed', [at('2026-12-12T16:00:00Z').why, at('2027-01-03T16:00:00Z').why], ['WEEKEND', 'WEEKEND']);

  // Advisory retry: the next NYSE open from the block time.
  const nx = (i) => { const n = chain.nextMarketOpen(ts(i)); return n === null ? null : new Date(Number(n) * 1000).toISOString(); };
  eq(g, 'next open: Fri 11 Dec 16:30 ET -> Mon 14 Dec 09:30 ET (14:30Z); Sat -> the same Monday; Thu 00:15 ET -> that day 09:30',
    [nx('2026-12-11T21:30:00Z'), nx('2026-12-12T16:00:00Z'), nx('2026-12-10T05:15:00Z')],
    ['2026-12-14T14:30:00.000Z', '2026-12-14T14:30:00.000Z', '2026-12-10T14:30:00.000Z']);
  eq(g, 'next open after an early close: Fri 27 Nov 13:30 ET -> Mon 30 Nov; Thu 24 Dec 14:00 ET -> Mon 28 Dec (25 Dec holiday)',
    [nx('2026-11-27T18:30:00Z'), nx('2026-12-24T19:00:00Z')], ['2026-11-30T14:30:00.000Z', '2026-12-28T14:30:00.000Z']);
  eq(g, 'next open across DST: Fri 6 Mar 17:00 EST -> Mon 9 Mar 09:30 EDT (13:30Z); Fri 30 Oct 17:00 EDT -> Mon 2 Nov 09:30 EST (14:30Z)',
    [nx('2026-03-06T22:00:00Z'), nx('2026-10-30T21:00:00Z')], ['2026-03-09T13:30:00.000Z', '2026-11-02T14:30:00.000Z']);
  eq(g, 'next open skips holidays: Thu 2 Jul (3 Jul closed) -> Mon 6 Jul; Thu 2 Apr (Good Friday) -> Mon 6 Apr',
    [nx('2026-07-02T21:00:00Z'), nx('2026-04-02T20:30:00Z')], ['2026-07-06T13:30:00.000Z', '2026-04-06T13:30:00.000Z']);
  eq(g, 'next open: 09:29 ET -> 60 s later; a next trading day outside the calendar -> null (Fri 31 Dec 2027 after the close, 2025)',
    [Number(chain.nextMarketOpen(ts('2026-12-08T14:29:00Z')) - ts('2026-12-08T14:29:00Z')), nx('2027-12-31T22:00:00Z'), nx('2025-12-31T16:00:00Z')], [60, null, null]);
  const ra = (codes, i) => chain.retryAdvice(codes, i === undefined ? undefined : ts(i));
  // 09:30:00 ET is the open itself: marketStatus says open at that second, so the next open at or after it is that
  // same second and a MARKET_CLOSED wait is 0 s, not a day (Hermes Paket 1 P2). One second earlier: closed, 1 s.
  eq(g, 'boundary 09:30:00 ET (EST 14:30:00Z, EDT 13:30:00Z): open at that second, next open = that second, MARKET_CLOSED retry 0; 09:29:59 closed, retry 1',
    [['2026-12-08T14:30:00Z', '2026-03-09T13:30:00Z'].map((i) => [at(i).open, nx(i) === new Date(i).toISOString(), ra(['MARKET_CLOSED'], i).retryAfterSec]),
      ['2026-12-08T14:29:59Z', '2026-03-09T13:29:59Z'].map((i) => [at(i).open, ra(['MARKET_CLOSED'], i).retryAfterSec])],
    [[[true, true, 0], [true, true, 0]], [[false, 1], [false, 1]]]);
  eq(g, 'retry: Fri 16:30 ET MARKET_CLOSED -> 234000 s (65 h, to Mon 09:30); FEED_STALE + StalePrice -> 300; BLOCK_STALE -> 15',
    [ra(['MARKET_CLOSED'], '2026-12-11T21:30:00Z').retryAfterSec, ra(['FEED_STALE', 'StalePrice'], '2026-12-11T21:30:00Z').retryAfterSec, ra(['BLOCK_STALE']).retryAfterSec],
    [234_000, 300, 15]);
  eq(g, 'retry FEED_STALE + MARKET_CLOSED takes the max: 60 s to the open + 300 -> 300; Saturday + FEED_STALE -> to Monday (167400); no inflow needed',
    [ra(['MARKET_CLOSED', 'FEED_STALE'], '2026-12-08T14:29:00Z'), ra(['MARKET_CLOSED', 'FEED_STALE'], '2026-12-12T16:00:00Z').retryAfterSec],
    [{ retryAfterSec: 300, needsInflow: false, byReason: { MARKET_CLOSED: 60, FEED_STALE: 300 } }, 167_400]);
  eq(g, 'retry MARKET_CLOSED + ExceedsBudget (Saturday): the budget does not null the wait -> 167400 s to Monday 09:30 AND needsInflow true',
    ra(['MARKET_CLOSED', 'ExceedsBudget'], '2026-12-12T16:00:00Z'), { retryAfterSec: 167_400, needsInflow: true, byReason: { MARKET_CLOSED: 167_400, ExceedsBudget: null } });
  eq(g, 'retry only ExceedsBudget -> retryAfterSec null + needsInflow true; only CapExceeded -> the same',
    [ra(['ExceedsBudget'], '2026-12-08T15:00:00Z'), ra(['CapExceeded'], '2026-12-08T15:00:00Z')],
    [{ retryAfterSec: null, needsInflow: true, byReason: { ExceedsBudget: null } }, { retryAfterSec: null, needsInflow: true, byReason: { CapExceeded: null } }]);
  eq(g, 'retry: a reason time does not fix is left out of the max and is not inflow: MARKET_CLOSED + DEVIATION -> 167400, needsInflow false; BLACKOUT alone -> null, false',
    [ra(['MARKET_CLOSED', 'DEVIATION'], '2026-12-12T16:00:00Z'), [ra(['BLACKOUT', 'Blackout'], '2026-12-08T15:00:00Z').retryAfterSec, ra(['BLACKOUT', 'Blackout'], '2026-12-08T15:00:00Z').needsInflow]],
    [{ retryAfterSec: 167_400, needsInflow: false, byReason: { MARKET_CLOSED: 167_400, DEVIATION: null } }, [null, false]]);
  eq(g, 'retry: MARKET_CLOSED with no next open in the calendar (also with FEED_STALE 300), or no block time -> null',
    [ra(['MARKET_CLOSED'], '2027-12-31T22:00:00Z').retryAfterSec, ra(['MARKET_CLOSED', 'FEED_STALE'], '2027-12-31T22:00:00Z').retryAfterSec, ra(['MARKET_CLOSED']).retryAfterSec], [null, null, null]);
  // Paket 3: preflight() hints over the market reasons only, so the vault's StalePrice never reaches them there; the
  // exported rule keeps it (StalePrice is the vault's FEED_STALE), for any caller that passes the vault's codes.
  eq(g, 'retry: the vault\'s StalePrice alone -> 300, as FEED_STALE (the rule kept from Paket 1)', ra(['StalePrice'], '2026-12-08T15:00:00Z'),
    { retryAfterSec: 300, needsInflow: false, byReason: { StalePrice: 300 } });
  record(g, 'retry note says advisory', /^advisory: /.test(chain.RETRY_NOTE), chain.RETRY_NOTE.slice(0, 40));

  // Premium of the probe fill over the NAV feed: $0.50 at a feed of $100 per raw token (8 decimals), USDC 6 decimals.
  const pm = (amountOut, uiMultiplier = 10n ** 18n, answer = 10_000_000_000n) => chain.premiumOf({ usdIn: USD, amountOut, answer, feedDecimals: 8, tokenDecimals: 8, usdcDecimals: 6, uiMultiplier });
  const fields = (p) => (p === null ? null : [p.pricePerShareDex, p.pricePerShareFeed, p.premiumBps, p.premiumUsdPerShare, p.premiumUsdForOrder]);
  eq(g, 'premium: fill = feed -> 0 bps; 495000 raw (DEX dearer) -> +101 bps, +$1.010101 a share, +$0.005 on the order',
    [fields(pm(500_000n)), fields(pm(495_000n))],
    [['100.000000', '100.000000', 0, '0.000000', '0.000000'], ['101.010101', '100.000000', 101, '1.010101', '0.005000']]);
  eq(g, 'premium negative: 505000 raw (DEX cheaper) -> -99 bps (toward zero), -$0.990099 a share, -$0.005 on the order',
    fields(pm(505_000n)), ['99.009900', '100.000000', -99, '-0.990099', '-0.005000']);
  eq(g, 'premium per UI share: uiMultiplier 8 (8-for-1 split) divides both prices by 8; bps and the order premium unchanged',
    fields(pm(495_000n, 8n * 10n ** 18n)), ['12.626262', '12.500000', 101, '0.126262', '0.005000']);
  eq(g, 'premium without uiMultiplier: per-share values null, bps and order premium kept; no fill or no price -> null',
    [fields(pm(495_000n, null)), pm(0n), pm(495_000n, 10n ** 18n, 0n)], [[null, null, 101, null, '0.005000'], null, null]);
  // tokenDecimals 18 with feedDecimals 8, like an ERC-20 next to a Chainlink USD feed. Every case above is 8/8, where
  // swapping the two or fixing either at 8 changes nothing (Hermes Paket 1 P3). Worked by hand:
  //   usdIn 500000 = $0.50 (USDC, 6 decimals); answer 25000000000 = $250.00 per whole token (8 decimals);
  //   uiMultiplier 2e18 = 2 UI shares per token; amountOut 1960000000000000 raw = 0.00196 token (18 decimals).
  //   feed value of the fill = 0.00196 x $250 = $0.49, so the order pays $0.50 - $0.49 = $0.01 above it:
  //     premiumUsdForOrder = "0.010000"
  //     premiumBps         = 0.01 / 0.49 x 10000 = 204.08 -> 204 (toward zero)
  //     pricePerShareFeed  = $250 / 2 shares = "125.000000"
  //     pricePerShareDex   = $0.50 / 0.00196 = $255.1020408 a token, / 2 = $127.5510204 -> "127.551020"
  //     premiumUsdPerShare = 127.5510204 - 125 = 2.5510204 -> "2.551020"
  //   In integers (ud 1e6, td 1e18, fd 1e8): D = 5e5 x 1e18 x 1e8 - 1.96e15 x 2.5e10 x 1e6 = 5e31 - 4.9e31 = 1e30;
  //     bps = 1e30 x 1e4 / 4.9e31 = 204; order = 1e30 x 1e6 / (1e6 x 1e18 x 1e8) = 10000 micro-USD = $0.010000.
  // The same prices on a $1,000,000 order: usdIn 1e12, amountOut 3.92e21 raw = 3920 tokens = $980,000 at the feed.
  //   D = 1e12 x 1e26 - 3.92e21 x 2.5e10 x 1e6 = 1e38 - 9.8e37 = 2e36 (far past 2^64; all BigInt until the result);
  //     bps = 2e36 x 1e4 / 9.8e37 = 204; order = 2e36 x 1e6 / 1e32 = 2e10 micro-USD = $20,000.000000; per share as above.
  const p18 = (usdIn, amountOut) => chain.premiumOf({ usdIn, amountOut, answer: 25_000_000_000n, feedDecimals: 8, tokenDecimals: 18, usdcDecimals: 6, uiMultiplier: 2n * 10n ** 18n });
  eq(g, 'premium with tokenDecimals 18 / feedDecimals 8 (worked by hand above): $0.50 -> +204 bps, $127.551020 DEX vs $125 feed a share, +$0.01 on the order; $1,000,000 -> the same bps and prices, +$20,000',
    [fields(p18(USD, 1_960_000_000_000_000n)), fields(p18(1_000_000_000_000n, 3_920_000_000_000_000_000_000n))],
    [['127.551020', '125.000000', 204, '2.551020', '0.010000'], ['127.551020', '125.000000', 204, '2.551020', '20000.000000']]);

  const max = 14_400n;
  const fv = (answer, updatedAt) => chain.feedVerdict(answer, updatedAt, 1_000_000n, max).ok;
  eq(g, 'feed: age == maxAge ok, +1s stale', [fv(1n, 1_000_000n - max), fv(1n, 1_000_000n - max - 1n)], [true, false]);
  eq(g, 'feed: updatedAt == now ok, now+1 stale, answer 0 and -1 stale', [fv(1n, 1_000_000n), fv(1n, 1_000_001n), fv(0n, 1_000_000n), fv(-1n, 1_000_000n)], [true, false, false, false]);

  eq(g, 'expectedOut: $0.50 at $100/raw token = 500000 raw with USDC 6 decimals, the same with an 18-decimal USDC (Hermes #14)',
    [chain.expectedOut(USD, 10_000_000_000n, 8, 8, 6), chain.expectedOut(5n * 10n ** 17n, 10_000_000_000n, 8, 8, 18)], [500_000n, 500_000n]);
  eq(g, 'expectedOut: a feed this high buys 0 raw; answer 0 gives 0', [chain.expectedOut(USD, 10n ** 30n, 8, 8, 6), chain.expectedOut(USD, 0n, 8, 8, 6)], [0n, 0n]);
  const dv = (r, e = 500_000n) => chain.deviationVerdict(r, e, 200n).ok;
  eq(g, 'deviation: 490000 ok, 489999 not, 510000 ok, 510001 not (vault buy bounds, inclusive)', [dv(490_000n), dv(489_999n), dv(510_000n), dv(510_001n)], [true, false, true, false]);
  eq(g, 'deviation needs expected > 0 and received > 0: (0,0) (1,0) (0,500000) all fail (Hermes #3)', [dv(0n, 0n), dv(1n, 0n), dv(0n)], [false, false, false]);

  const sig = (f) => (f.type === 'event' ? `event ${f.name}(${f.inputs.map((i) => `${i.type}${i.indexed ? ' indexed' : ''}`).join(',')})`
    : `${f.name}(${f.inputs.map((i) => i.type).join(',')})->(${f.outputs.map((o) => o.type).join(',')})`);
  const compiled = new Set(C.Vault.abi.filter((f) => f.type === 'function' || f.type === 'event').map(sig));
  const missing = chain.vaultAbi.map(sig).filter((s) => !compiled.has(s));
  record(g, `lib vaultAbi (${chain.vaultAbi.length} entries incl. buy + Purchased) matches the compiled Vault`, missing.length === 0, missing.join(' ') || 'all present');
  eq(g, 'every custom error of the compiled Vault is mapped to a reason code', C.Vault.abi.filter((f) => f.type === 'error').map((f) => f.name).sort(), [...chain.VAULT_ERRORS].sort());

  chain.client('https://k3y.example-rpc.org/', 8453); // registers its host: some providers put the key there
  try { chain.client('k4y.example-rpc.net/v2', 8453); } catch { /* only the host registration matters */ }
  eq(g, 'redact: whole URLs incl. host, scheme-less host/path and IP:port, registered RPC hosts anywhere; file names kept (Hermes #15, server #6)', [
    chain.redact(`HTTP request failed.\nURL: ${FAKE_RPC}\nVersion: viem@2.21.0`), chain.redact('wss://u:p@rpc.example.org:8546/ws?key=abc#x'), chain.redact('no url here'),
    chain.redact('fetch base-rpc.example.org/v2/abc failed'), chain.redact('at 127.0.0.1:9/v2/FAKEKEY'),
    chain.redact('getaddrinfo ENOTFOUND k3y.example-rpc.org, K4Y.EXAMPLE-RPC.NET'), chain.redact('server.mjs:301 lib/chain.mjs deployments/base.json 0.5 USDC'),
  ], ['HTTP request failed.\nURL: [url]\nVersion: viem@2.21.0', '[url]', 'no url here', 'fetch [url] failed', 'at [url]',
    'getaddrinfo ENOTFOUND [rpc-host], [rpc-host]', 'server.mjs:301 lib/chain.mjs deployments/base.json 0.5 USDC']);

  // loadAccount with a throwaway key. Leak = any 8-character window of the key's hex in the output (Hermes #22).
  const dir = mkdtempSync(join(tmpdir(), 'chain-key-'));
  try {
    const key = generatePrivateKey();
    const addr = privateKeyToAccount(key).address;
    const file = join(dir, '.env.test');
    writeFileSync(file, `OTHER=1\nTEST_KEY=${key}\nBAD_KEY=not-a-key-${key.slice(2, 20)}\n`, { mode: 0o600 });
    const hex = key.slice(2).toLowerCase();
    const windows = Array.from({ length: hex.length - 7 }, (_, i) => hex.slice(i, i + 8));
    const leaks = (s) => windows.some((w) => String(s).toLowerCase().includes(w));
    const acct = chain.loadAccount({ envFile: file, keyVar: 'TEST_KEY', address: addr });
    record(g, 'loadAccount: right key for the configured address', acct.address === addr);
    record(g, `loadAccount: the account leaks none of the key's ${windows.length} 8-char windows (inspect + JSON)`,
      !leaks(inspect(acct, { depth: 10, showHidden: true })) && !leaks(JSON.stringify(acct) ?? ''));
    const err = (args) => { try { chain.loadAccount(args); return null; } catch (e) { return `${e.message}\n${e.stack}`; } };
    for (const [label, args] of [
      ['wrong address', { envFile: file, keyVar: 'TEST_KEY', address: S.fresh() }],
      ['invalid key value', { envFile: file, keyVar: 'BAD_KEY' }],
      ['missing variable', { envFile: file, keyVar: 'NOPE' }],
      ['missing file', { envFile: join(dir, 'nope'), keyVar: 'TEST_KEY' }],
    ]) {
      const m = err(args);
      record(g, `loadAccount: ${label} throws; message + stack have no 8-char window of the key`, m !== null && !leaks(m));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ transports for fault injection and tampering

/** A client over realPub that counts requests and can fail the n-th one. No retries, so n is exact. */
function counting(failAt, tamper) {
  let n = 0;
  const pub = createPublicClient({
    chain: base,
    transport: custom({
      async request({ method, params }) {
        n += 1;
        if (n === failAt) throw new Error(`injected failure of request ${n} (${method})`);
        const out = await realPub.request({ method, params });
        return tamper ? tamper(method, params, out) : out;
      },
    }, { retryCount: 0 }),
  });
  return { pub, count: () => n };
}

const mc3 = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)']);
/** Multicall3 answers with its last result dropped: the library must notice the short answer. */
const shortMulticall = (method, params, out) => {
  if (method !== 'eth_call' || params[0]?.to?.toLowerCase() !== chain.MULTICALL3.toLowerCase()) return out;
  const res = decodeFunctionResult({ abi: mc3, functionName: 'aggregate3', data: out });
  return encodeFunctionResult({ abi: mc3, functionName: 'aggregate3', result: res.slice(0, -1) });
};
const shortSimulate = (method, params, out) => (method === 'eth_simulateV1' ? out.map((b, i) => (i === out.length - 1 ? { ...b, calls: b.calls.slice(0, -1) } : b)) : out);

// ------------------------------------------------------------------ B. regression at the pinned fixture block

const fixCtx = (pub = realPub, extra = {}) => chain.context(pub, { block: FIX, ...extra });
const ROUTE = { token: NVDAC, feed: FEED, router: ROUTER, pool: POOL, tickSpacing: 10, feedDecimals: 8, tokenDecimals: 8 };

async function fixture() {
  const g = 'B fixture';
  const params = { address: S.fresh(), usdc: USDC, clFactory: FACTORY };
  eq(g, `routeCheck NVDAc at ${FIX}: canonical router + factory, approved, pool listed, gauge -> Voter`, await chain.routeCheck(fixCtx(), params, ROUTE), { ok: true, problems: [], warnings: [] });
  const wrongPool = await chain.routeCheck(fixCtx(), params, { ...ROUTE, pool: AAPLC_POOL });
  eq(g, 'routeCheck NVDAc with the AAPLc pool -> POOL_NOT_LISTED + POOL_TOKENS_MISMATCH', wrongPool.problems, ['POOL_NOT_LISTED', 'POOL_TOKENS_MISMATCH']);
  const wrongRouter = await chain.routeCheck(fixCtx(), params, { ...ROUTE, router: POOL });
  eq(g, 'routeCheck with a router that is not the pinned Aerodrome router -> ROUTER_NOT_CANONICAL first (Hermes #9)', wrongRouter.problems[0], 'ROUTER_NOT_CANONICAL');

  const pol = await chain.policyCheck(fixCtx(), params, ROUTE);
  eq(g, 'policyCheck NVDAc: B20, the 3 transfer scopes = policy 5 (BLOCKLIST, exists), both transfers simulate, no problems',
    [pol.ok, pol.b20, Object.values(pol.scopes).map((s) => [s.policyId, s.exists, s.type]), pol.problems],
    [true, true, [[FIXTURE.policyId, true, 'BLOCKLIST'], [FIXTURE.policyId, true, 'BLOCKLIST'], [FIXTURE.policyId, true, 'BLOCKLIST']], []]);
  eq(g, 'policyCheck of an address without code -> TOKEN_NO_CODE (Hermes #7)', await chain.policyCheck(fixCtx(), params, { ...ROUTE, token: S.fresh() }), { ok: false, b20: false, problems: ['TOKEN_NO_CODE'] });
  const notB20 = await chain.policyCheck(fixCtx(), params, { ...ROUTE, token: USDC });
  eq(g, 'policyCheck with plain ERC-20 code (USDC) -> not B20, transfers simulate, ok', [notB20.ok, notB20.b20], [true, false]);
  const flagBlock = (diff) => [{ stateOverrides: { [USDC]: { stateDiff: diff } }, calls: [] }];
  const bl = await chain.policyCheck(fixCtx(realPub, { prelude: flagBlock({ [S.slotOf(params.address)]: toHex((1n << 255n) | 5n, { size: 32 }) }) }), params, ROUTE);
  eq(g, 'USDC blacklists the vault -> USDC_BLACKLISTED (read as it is, not hidden by the transfer probe override)', bl.problems, ['USDC_BLACKLISTED']);
  const pz = await chain.policyCheck(fixCtx(realPub, { prelude: flagBlock({ [toHex(1n, { size: 32 })]: toHex(1n << 160n, { size: 32 }) }) }), params, ROUTE);
  eq(g, 'USDC paused -> USDC_PAUSED + the USDC vault -> pool transfer fails', pz.problems, ['USDC_PAUSED', 'USDC_VAULT_TO_POOL_FAILS']);

  const q = await chain.quote(fixCtx(), params, ROUTE, USD);
  eq(g, `quote $0.50 NVDAc at the fixture block = exactly ${FIXTURE.quoteOut} raw`, q.amountOut, FIXTURE.quoteOut);
  info.fixtureQuote = q;

  // One Multicall3 sub-call reverts (Hermes #20): optional -> undefined, the rest still decode; required -> unavailable.
  const dec = { address: USDC, abi: parseAbi(['function decimals() view returns (uint8)']), functionName: 'decimals', type: 'small' };
  const reverting = { address: USDC, abi: chain.vaultAbi, functionName: 'MAX_FEED_AGE', type: 'uint' };
  const okRead = await chain.readMany(fixCtx(), [dec, { ...reverting, optional: true }, dec]);
  eq(g, 'readMany: one sub-call reverts, optional -> [6, undefined, 6]', okRead.values, [6, undefined, 6]);
  const thrown = async (ctx, reads) => chain.readMany(ctx, reads).then(() => 'no throw', (e) => `${e.name}:${e.code}`);
  eq(g, 'readMany: the same sub-call required -> ChainError DATA_UNAVAILABLE', await thrown(fixCtx(), [dec, reverting, dec]), 'ChainError:DATA_UNAVAILABLE');
  eq(g, 'readMany: a uint8 read declared bool (wrong shape) -> DATA_UNAVAILABLE (Hermes #6)', await thrown(fixCtx(), [{ ...dec, type: 'bool' }]), 'ChainError:DATA_UNAVAILABLE');
  eq(g, 'readMany: Multicall3 answers one result short -> DATA_UNAVAILABLE (Hermes #6)', await thrown(fixCtx(counting(0, shortMulticall).pub), [dec, dec]), 'ChainError:DATA_UNAVAILABLE');
  eq(g, 'eth_simulateV1 answers one call short -> DATA_UNAVAILABLE (Hermes #6)',
    await chain.quote(fixCtx(counting(0, shortSimulate).pub), params, ROUTE, USD).then(() => 'no throw', (e) => `${e.name}:${e.code}`), 'ChainError:DATA_UNAVAILABLE');
}

// ------------------------------------------------------------------ C. live smoke at head - 3, no block injected

async function liveSmoke() {
  const g = 'C live smoke';
  const ctx = chain.context(realPub); // no block: the library pins head - 3 itself (Hermes #17)
  const before = await realPub.getBlockNumber();
  const params = { address: S.fresh(), usdc: USDC, clFactory: FACTORY };
  const q = await chain.quote(ctx, params, ROUTE, USD);
  const after = await realPub.getBlockNumber();
  record(g, 'no block given: pinned to head - 3 of this moment', ctx.block >= before - 3n && ctx.block <= after - 3n, `pinned ${ctx.block}, head ${before}..${after}`);
  const round = await realPub.readContract({ address: FEED, abi: feedAbi, functionName: 'latestRoundData', blockNumber: ctx.block });
  const expected = chain.expectedOut(USD, round[1], 8, 8, 6);
  const dev = q.ok ? chain.deviationVerdict(q.amountOut, expected, 200n).deviationBps : null;
  info.liveQuote = { block: ctx.block, amountOut: q.amountOut, feedAnswer: round[1], feedExpected: expected, deviationBps: dev };
  record(g, 'live quote $0.50 NVDAc within ±5% of the live Chainlink feed (units sanity)', q.ok && Math.abs(dev) <= 500, `out ${q.amountOut} vs feed ${expected} (${dev} bps)`);
  const rt = await chain.routeCheck(ctx, params, ROUTE);
  const pol = await chain.policyCheck(ctx, params, ROUTE);
  record(g, 'live routeCheck + policyCheck NVDAc ok', rt.ok && pol.ok, [...rt.problems, ...pol.problems].join(' ') || 'no problems');

  // A full GO at the live block, the same ctx (block already pinned above), vault deployed in a prelude.
  const T = S.times();
  const A = (USD * 10n ** 16n) / (q.amountOut * 10n ** 6n);
  const p = S.vaultPrelude(C, { ...roles, time: T.open, answer: A, fund: 10_000_000n });
  if ((await S.preludeFails(realPub, ctx.block, p.blocks)) >= 0) harness('live prelude failed');
  ctx.prelude = p.blocks;
  const go = await chain.preflight(ctx, { vault: p.vault, token: NVDAC, usdIn: USD });
  eq(g, 'live block + funded vault in a prelude -> GO, market GO, executable GO; source.block = the pinned block', [...view(go), go.source.block === ctx.block], ['GO', 'GO', 'GO', [], [], true]);

  const un = (r) => [r.verdict, r.unavailable === true, codes(r)];
  eq(g, 'non-vault address (getters revert) -> NO_GO unavailable DATA_UNAVAILABLE', un(await chain.preflight(chain.context(realPub), { vault: USDC, token: NVDAC, usdIn: USD })), ['NO_GO', true, ['DATA_UNAVAILABLE']]);
  eq(g, 'RPC down -> NO_GO unavailable, never GO', un(await chain.preflight(chain.context(chain.client('http://127.0.0.1:9', 8453)), { vault: USDC, token: NVDAC, usdIn: USD })), ['NO_GO', true, ['DATA_UNAVAILABLE']]);
  eq(g, 'RPC serving another chain -> NO_GO unavailable WRONG_CHAIN', un(await chain.preflight(chain.context(chain.client(RPC, 84532)), { vault: USDC, token: NVDAC, usdIn: USD })), ['NO_GO', true, ['WRONG_CHAIN']]);

  // Hermes #15/#16: the raw library error names the full URL; nothing the preflight returns does.
  const fakePub = chain.client(FAKE_RPC, 8453);
  const raw = await fakePub.getBlockNumber().then(() => '', (e) => `${e.message}\n${e.stack}`);
  const fk = await chain.preflight(chain.context(fakePub), { vault: USDC, token: NVDAC, usdIn: USD });
  const out = `${chain.toJson(fk)}\n${fk.internal}\n${inspect(fk)}`;
  record(g, 'RPC with a key in its path: viem\'s own error has it; the preflight result (JSON, inspect, internal detail) does not',
    raw.includes('FAKEKEY') && fk.unavailable === true && codes(fk).join() === 'DATA_UNAVAILABLE' && !out.includes('FAKEKEY') && !/127\.0\.0\.1:9(?!\d)/.test(out) && fk.internal.includes('[url]'),
    `raw has key: ${raw.includes('FAKEKEY')}, result has key: ${out.includes('FAKEKEY')}, internal "${fk.internal.slice(0, 50)}..."`);
  record(g, 'public reasons carry only a stable code, never the raw message (Hermes #16)', fk.reasons.every((r) => Object.keys(r).join() === 'code') && !('detail' in (fk.reasons[0] ?? {})));
}

// ------------------------------------------------------------------ D. the vault inside a simulation (fixture block)

const OWNER = S.fresh();
const AGENT = S.fresh();
const roles = { owner: OWNER, agent: AGENT, opex: S.fresh() };

async function simulated() {
  const g = 'D vault in simulation';
  const T = S.times();
  info.times = { open: T.open, saturday: T.saturday, newYork: chain.marketStatus(T.open).newYork };
  // Feed calibrated so the real pool's $0.50 fill at the fixture block is the feed amount (deviation 0).
  const A = (USD * 10n ** 16n) / (FIXTURE.quoteOut * 10n ** 6n);
  info.calibratedAnswer = A;
  const FUND = 10_000_000n;
  const ctxFor = (p, pub = realPub, extra = {}) => fixCtx(pub, { prelude: p.blocks, ...extra });
  async function run(label, opts, args = {}) {
    const p = S.vaultPrelude(C, { ...roles, time: T.open, answer: A, ...opts });
    const bad = await S.preludeFails(realPub, FIX, p.blocks);
    if (bad >= 0) harness(`prelude "${label}": call ${bad} failed`);
    const extra = typeof args === 'function' ? args(p) : args;
    return { p, r: await chain.preflight(ctxFor(p), { vault: p.vault, token: NVDAC, usdIn: USD, ...extra }) };
  }

  const { p, r: go } = await run('GO', { fund: FUND });
  eq(g, 'funded vault, market open, fresh feed, real route -> GO = market GO + executable GO, no reasons', [...view(go), !!go.unavailable], ['GO', 'GO', 'GO', [], [], false]);
  eq(g, 'limits are bigints straight from the vault getters (Hermes #18)', Object.entries(go.vault.limits).map(([k, v]) => `${k}:${typeof v}:${v}`),
    ['maxFeedAge:bigint:14400', 'deviationBps:bigint:200', 'minBuy:bigint:500000', 'capBps:bigint:4000']);
  eq(g, 'every check ran and passed, including the simulated buy', Object.fromEntries(Object.entries(go.checks).map(([k, v]) => [k, v.ok])),
    { market: true, feed: true, blackout: true, route: true, policy: true, quote: true, buy: true });
  eq(g, 'inside a prelude the token is still seen as a B20 (code read by simulation) with its 3 policies checked',
    [go.checks.policy.b20, Object.keys(go.checks.policy.scopes ?? {}).length], [true, 3]);
  record(g, 'time is the block timestamp of the pinned block + prelude (Hermes #12)', go.source.block === FIX && go.source.blockTime === T.open, `block ${go.source.block}, time ${go.source.blockTime}`);
  const b = go.checks.buy;
  record(g, 'simulated buy as the agent: received == probe quote, gas x 1.25 recorded and under the 600k limit (Hermes #11)',
    b.received === go.checks.quote.amountOut && b.received > 0n && b.gasWithBuffer === (b.gasUsed * 125n) / 100n && b.gasWithBuffer <= 600_000n && b.gasLimit === 600_000n,
    `received ${b.received}, gas ${b.gasUsed} -> ${b.gasWithBuffer}`);
  info.buyGas = { gasUsed: b.gasUsed, gasWithBuffer: b.gasWithBuffer };
  const ignored = await chain.preflight(ctxFor(p), { vault: p.vault, token: NVDAC, usdIn: USD, now: new Date('2026-12-12T16:00:00Z') });
  eq(g, 'a `now` argument is ignored: still GO at the block time (Hermes #12)', [ignored.verdict, ignored.source.blockTime], ['GO', T.open]);
  eq(g, 'GO carries no retry fields and no top-level needsInflow; agentVerdict GO with no reasons, no inflow needed', ['retryAfterSec' in go, 'needsInflow' in go, 'retryAdvice' in go, go.agentVerdict],
    [false, false, false, { verdict: 'GO', reasons: [], needsInflow: false }]);
  const mine = chain.premiumOf({ usdIn: USD, amountOut: go.checks.quote.amountOut, answer: A, feedDecimals: 8, tokenDecimals: 8, usdcDecimals: 6, uiMultiplier: go.valuation.uiMultiplier });
  const vp = go.valuation.pricePerShare;
  eq(g, 'GO premium: from the probe fill and the feed already read (feed calibrated to the fill: |bps| <= 1); feed price per share = valuation.pricePerShare at 6 decimals',
    [show(go.premium) === show(mine), Math.abs(go.premium?.premiumBps ?? 99) <= 1, go.premium?.pricePerShareFeed, go.valuation.uiMultiplier > 10n ** 18n],
    [true, true, `${vp / 10n ** 8n}.${String((vp % 10n ** 8n) / 100n).padStart(6, '0')}`, true]);

  // The vault's own rules, through the simulated buy only (Hermes #1, #2, #19): nothing here recomputes them.
  const { r: unfunded } = await run('unfunded', {});
  // Paket 3: the buyer pays for the market. The vault's empty budget is the agent's problem, not the buyer's verdict.
  eq(g, 'unfunded vault, healthy market -> verdict GO (market), agentVerdict NO_GO ExceedsBudget; no vault code in the top-level reasons',
    view(unfunded), ['GO', 'GO', 'NO_GO', [], ['ExceedsBudget']]);
  eq(g, 'unfunded vault: agentVerdict.needsInflow true; a market GO carries no retry fields and no top-level needsInflow; aliases executableVerdict = agentVerdict.verdict',
    [unfunded.agentVerdict.needsInflow, 'retryAfterSec' in unfunded, 'retryAdvice' in unfunded, 'needsInflow' in unfunded, unfunded.executableVerdict],
    [true, false, false, false, 'NO_GO']);
  const { r: below } = await run('below min', { fund: FUND }, { usdIn: 499_999n });
  eq(g, '$0.499999 -> verdict GO (market), agentVerdict BelowMinimum (vault MIN_BUY $0.50, not an inflow problem)', [below.verdict, below.agentVerdict.verdict, codes(below.agentVerdict), below.agentVerdict.needsInflow],
    ['GO', 'NO_GO', ['BelowMinimum'], false]);
  const { r: capOver } = await run('cap +1', { fund: FUND }, { usdIn: 2_720_001n });
  const { r: capAt } = await run('cap', { fund: FUND }, { usdIn: 2_720_000n });
  eq(g, '$10 allocated: $2.720001 -> agentVerdict CapExceeded (needsInflow), verdict still GO; $2.72 (= 40% of invest) passes the cap',
    [capOver.verdict, codes(capOver.agentVerdict), capOver.agentVerdict.needsInflow, codes(capAt.agentVerdict).includes('CapExceeded')], ['GO', ['CapExceeded'], true, false]);
  info.capAt = codes(capAt.executable);

  const { r: sat } = await run('saturday', { fund: FUND, time: T.saturday });
  eq(g, 'Saturday -> market MARKET_CLOSED, executable GO (the vault does not check hours: advisory, Hermes #13), verdict NO_GO', view(sat), ['NO_GO', 'NO_GO', 'GO', ['MARKET_CLOSED'], []]);
  const satNext = chain.nextMarketOpen(T.saturday);
  eq(g, 'Saturday block -> retryAfterSec = seconds from the BLOCK time to the next NYSE open (a Monday or later, 09:30 ET), advisory',
    [sat.retryAfterSec, chain.marketStatus(satNext).open, chain.marketStatus(satNext - 1n).open, sat.retryAdvice?.advisory, /^advisory/.test(sat.retryAdvice?.note ?? ''), sat.agentVerdict.needsInflow],
    [Number(satNext - T.saturday), true, false, true, true, false]);
  const { r: satBroke } = await run('saturday unfunded', { time: T.saturday });
  eq(g, 'Saturday + unfunded vault (the live case) -> verdict NO_GO MARKET_CLOSED, retryAfterSec to the open over the market reasons; agentVerdict ExceedsBudget, needsInflow true',
    [view(satBroke), satBroke.retryAfterSec, satBroke.retryAdvice?.byReason, satBroke.agentVerdict.needsInflow],
    [['NO_GO', 'NO_GO', 'NO_GO', ['MARKET_CLOSED'], ['ExceedsBudget']], Number(satNext - T.saturday), { MARKET_CLOSED: Number(satNext - T.saturday) }, true]);
  eq(g, 'allReasons (what agent.mjs records): the market and the vault reasons in one list, as `reasons` read before Paket 3',
    [chain.allReasons(satBroke).map((x) => x.code), chain.allReasons(unfunded).map((x) => x.code)], [['MARKET_CLOSED', 'ExceedsBudget'], ['ExceedsBudget']]);

  const ageCase = async (label, age) => (await run(label, { fund: FUND, updatedAt: T.open - age })).r;
  const old5 = await ageCase('5h', 5n * HOUR);
  eq(g, 'feed 5h old -> FEED_STALE + vault StalePrice', view(old5), ['NO_GO', 'NO_GO', 'NO_GO', ['FEED_STALE'], ['StalePrice']]);
  eq(g, 'FEED_STALE (+ the vault\'s StalePrice in agentVerdict) -> retryAfterSec 300 (advisory), no inflow needed', [old5.retryAfterSec, old5.agentVerdict.needsInflow, old5.retryAdvice?.byReason], [300, false, { FEED_STALE: 300 }]);
  const marginIn = await ageCase('margin in', 4n * HOUR - 30n);
  eq(g, 'feed 4h - 30s old: vault would buy, preflight keeps a 60s margin -> FEED_STALE only (Hermes #5), retry 300',
    [...view(marginIn), marginIn.retryAfterSec], ['NO_GO', 'NO_GO', 'GO', ['FEED_STALE'], [], 300]);
  eq(g, 'feed 4h - 60s old -> GO (margin boundary, inclusive)', view(await ageCase('margin edge', 4n * HOUR - 60n)), ['GO', 'GO', 'GO', [], []]);
  eq(g, 'feed updatedAt 1h in the future -> FEED_STALE + StalePrice', view((await run('future', { fund: FUND, updatedAt: T.open + HOUR })).r), ['NO_GO', 'NO_GO', 'NO_GO', ['FEED_STALE'], ['StalePrice']]);
  const { r: zero } = await run('answer 0', { fund: FUND, answer: 0n });
  eq(g, 'feed answer 0 -> FEED_STALE + StalePrice, probe swap skipped, no premium', [...view(zero), zero.checks.quote.skipped, zero.premium], ['NO_GO', 'NO_GO', 'NO_GO', ['FEED_STALE'], ['StalePrice'], true, null]);

  const minus3 = (await run('-3%', { fund: FUND, answer: (A * 97n) / 100n })).r;
  eq(g, 'feed -3% -> market DEVIATION; the buy reverts in the router (amountOutMinimum) -> EXTERNAL_REVERT',
    view(minus3), ['NO_GO', 'NO_GO', 'NO_GO', ['DEVIATION'], ['EXTERNAL_REVERT']]);
  record(g, 'feed -3% (DEX dearer than the feed) -> premium on a NO_GO too: +305..+312 bps, order premium > 0, DEX price > feed price',
    minus3.premium?.premiumBps >= 305 && minus3.premium?.premiumBps <= 312 && !minus3.premium.premiumUsdForOrder.startsWith('-') && minus3.premium.premiumUsdForOrder !== '0.000000'
      && Number(minus3.premium.pricePerShareDex) > Number(minus3.premium.pricePerShareFeed) && minus3.retryAfterSec === null, show(minus3.premium));
  eq(g, 'feed +3% -> market DEVIATION + vault Deviation', view((await run('+3%', { fund: FUND, answer: (A * 103n) / 100n })).r), ['NO_GO', 'NO_GO', 'NO_GO', ['DEVIATION'], ['Deviation']]);
  const plus15 = (await run('+1.5%', { fund: FUND, answer: (A * 1015n) / 1000n })).r;
  eq(g, 'feed +1.5% -> GO (inside ±2% on both sides)', view(plus15), ['GO', 'GO', 'GO', [], []]);
  record(g, 'feed +1.5% (DEX cheaper than the feed) -> negative premium: -151..-144 bps, negative per share and for the order',
    plus15.premium?.premiumBps >= -151 && plus15.premium?.premiumBps <= -144 && plus15.premium.premiumUsdPerShare.startsWith('-') && plus15.premium.premiumUsdForOrder.startsWith('-'),
    show(plus15.premium));
  eq(g, 'feed so high that usdIn buys 0 raw -> market EXPECTED_ZERO + vault ZeroAmount (Hermes #3)', view((await run('expected 0', { fund: FUND, answer: 10n ** 30n })).r), ['NO_GO', 'NO_GO', 'NO_GO', ['EXPECTED_ZERO'], ['ZeroAmount']]);
  const black0 = (await run('blackout', { fund: FUND, blackout: T.open + HOUR })).r;
  eq(g, 'owner blackout -> BLACKOUT + vault Blackout, retry null', [...view(black0), black0.retryAfterSec], ['NO_GO', 'NO_GO', 'NO_GO', ['BLACKOUT'], ['Blackout'], null]);

  const pf = (extra) => chain.preflight(ctxFor(p), { vault: p.vault, token: NVDAC, usdIn: USD, ...extra });
  eq(g, 'token not on the allowlist -> NOT_ALLOWED', codes(await pf({ token: AAPLC })), ['NOT_ALLOWED']);
  const badInputs = await Promise.all([pf({ usdIn: 0n }), pf({ usdIn: 500_000 }), pf({ token: 'NVDAc' }), pf({ usdIn: undefined }), pf({ caller: 'agent' })]);
  eq(g, 'usdIn 0 / a number / undefined, a symbol for token, a bad caller -> BAD_INPUT (Hermes #6)', badInputs.map((r) => codes(r).join()), ['BAD_INPUT', 'BAD_INPUT', 'BAD_INPUT', 'BAD_INPUT', 'BAD_INPUT']);
  eq(g, 'no vault -> NO_GO unavailable VAULT_PARAMS_INVALID', [(await pf({ vault: undefined })).unavailable, codes(await pf({ vault: undefined }))], [true, ['VAULT_PARAMS_INVALID']]);

  const stranger = S.fresh();
  const notAgent = await pf({ caller: stranger });
  eq(g, 'caller neither agent nor owner -> agentVerdict CALLER_NOT_AGENT, buy not simulated (Hermes #10); the market verdict is GO', [view(notAgent), notAgent.checks.buy.skipped], [['GO', 'GO', 'NO_GO', [], ['CALLER_NOT_AGENT']], true]);
  eq(g, 'caller = owner -> GO; caller = agent given explicitly -> GO', [(await pf({ caller: OWNER })).verdict, (await pf({ caller: AGENT })).verdict], ['GO', 'GO']);
  const params = await chain.vaultParams(ctxFor(p), p.vault);
  const route = params.routes[0];
  eq(g, 'buyCheck as a stranger -> the vault\'s own NotOwner', (await chain.buyCheck(ctxFor(p), params, route, USD, stranger)).code, 'NotOwner');

  // A contract that reports success without moving anything: deltas and event are checked, not the return value.
  for (const [emitEvent, want] of [[false, ['BUY_USDC_DELTA', 'BUY_TOKEN_DELTA', 'BUY_NO_EVENT']], [true, ['BUY_USDC_DELTA', 'BUY_TOKEN_DELTA']]]) {
    const liar = getContractAddress({ from: OWNER, nonce: 0n });
    const blocks = [{ blockOverrides: { time: toHex(T.open) }, calls: [{ from: OWNER, data: encodeDeployData({ abi: C.MockLyingVault.abi, bytecode: C.MockLyingVault.bytecode, args: [emitEvent] }) }] }];
    const lb = await chain.buyCheck(fixCtx(realPub, { prelude: blocks }), { address: liar, usdc: USDC }, { token: NVDAC }, USD, AGENT);
    eq(g, `buy() that returns usdIn but moves nothing${emitEvent ? ' (and logs a matching Purchased)' : ''} -> not ok: ${want.join(' + ')} (Hermes #1)`, [lb.ok, lb.problems], [false, want]);
  }

  const { r: black } = await run('blacklisted', { fund: FUND, blacklist: true });
  eq(g, 'USDC blacklists the vault -> market POLICY (USDC_BLACKLISTED), executable EXTERNAL_REVERT (Hermes #7)',
    [view(black), black.checks.policy.problems], [['NO_GO', 'NO_GO', 'NO_GO', ['POLICY'], ['EXTERNAL_REVERT']], ['USDC_BLACKLISTED']]);
  const { r: paused } = await run('paused', { fund: FUND, paused: true });
  eq(g, 'USDC paused -> market POLICY + SWAP_REVERTS, executable EXTERNAL_REVERT',
    [view(paused), paused.checks.policy.problems], [['NO_GO', 'NO_GO', 'NO_GO', ['POLICY', 'SWAP_REVERTS'], ['EXTERNAL_REVERT']], ['USDC_PAUSED', 'USDC_VAULT_TO_POOL_FAILS']]);

  const { r: mock } = await run('mock route', { fund: FUND, answer: 10_000_000_000n, route: 'mock' }, (pm) => ({ token: pm.token }));
  eq(g, 'vault on a MockRouter route: the vault can buy (executable GO) but the route is not canonical Aerodrome -> NO_GO (Hermes #9)',
    [view(mock), mock.checks.route.problems.slice(0, 2), mock.checks.policy.problems],
    [['NO_GO', 'NO_GO', 'GO', ['ROUTE', 'POLICY'], []], ['ROUTER_NOT_CANONICAL', 'FACTORY_NOT_CANONICAL'], ['TOKEN_POOL_TO_VAULT_FAILS']]);

  const gauge = await realPub.readContract({ address: POOL, abi: parseAbi(['function gauge() view returns (address)']), functionName: 'gauge', blockNumber: FIX });
  const { r: gw } = await run('gauge', { fund: FUND, gauge: { address: gauge, voter: S.fresh() } });
  eq(g, 'gauge reports another Voter -> GO with warning GAUGE_VOTER_MISMATCH, not NO_GO', [gw.verdict, gw.warnings, gw.checks.route.ok], ['GO', ['GAUGE_VOTER_MISMATCH'], true]);
  eq(g, 'gas limit 300k (buy needs ~390k with buffer) -> agentVerdict GAS_TOO_HIGH (Hermes #11); the market verdict is GO', view(await pf({ gasLimit: 300_000n })), ['GO', 'GO', 'NO_GO', [], ['GAS_TOO_HIGH']]);

  // Vault builds with other constants: the library follows the vault, and refuses limits out of range.
  const tight = compileVariant({ 'MAX_FEED_AGE = 4 hours;': 'MAX_FEED_AGE = 1 hours;', 'DEVIATION_BPS = 200;': 'DEVIATION_BPS = 100;' });
  const { r: t1 } = await run('tight +1.5%', { fund: FUND, answer: (A * 1015n) / 1000n, vaultArt: tight });
  eq(g, 'vault with DEVIATION_BPS 100: feed +1.5% -> DEVIATION + vault Deviation (GO on the real vault)', [view(t1), t1.vault.limits.deviationBps], [['NO_GO', 'NO_GO', 'NO_GO', ['DEVIATION'], ['Deviation']], 100n]);
  const { r: t2 } = await run('tight 2h', { fund: FUND, updatedAt: T.open - 2n * HOUR, vaultArt: tight });
  eq(g, 'vault with MAX_FEED_AGE 1h: feed 2h old -> FEED_STALE + StalePrice', [view(t2), t2.vault.limits.maxFeedAge], [['NO_GO', 'NO_GO', 'NO_GO', ['FEED_STALE'], ['StalePrice']], 3600n]);
  const ranges = [
    ['DEVIATION_BPS 1001', { 'DEVIATION_BPS = 200;': 'DEVIATION_BPS = 1001;' }],
    ['MIN_BUY 0', { 'MIN_BUY = 500_000;': 'MIN_BUY = 0;' }],
    ['CAP_BPS 10001', { 'CAP_BPS = 4_000;': 'CAP_BPS = 10_001;' }],
    ['MAX_FEED_AGE 60s', { 'MAX_FEED_AGE = 4 hours;': 'MAX_FEED_AGE = 60;' }],
  ];
  const rangeOut = [];
  for (const [label, patch] of ranges) {
    const { r } = await run(label, { vaultArt: compileVariant(patch) });
    rangeOut.push(`${label}:${r.verdict}/${r.unavailable === true}/${codes(r).join()}`);
  }
  eq(g, 'vault limits out of range -> NO_GO unavailable VAULT_PARAMS_INVALID (Hermes #6)', rangeOut, ranges.map(([l]) => `${l}:NO_GO/true/VAULT_PARAMS_INVALID`));

  // Clock (Hermes #5): a block more than 60 s behind the wall clock is not used.
  const wall = BigInt(Math.floor(Date.now() / 1000));
  const { r: stale } = await run('stale block', { fund: FUND, time: wall - 120n, updatedAt: wall - 120n });
  const { r: recent } = await run('recent block', { fund: FUND, time: wall - 20n, updatedAt: wall - 20n });
  eq(g, 'block 120s behind the wall clock -> NO_GO unavailable BLOCK_STALE; 20s behind -> used', [stale.unavailable === true, codes(stale), !!recent.unavailable, codes(recent).includes('BLOCK_STALE')],
    [true, ['BLOCK_STALE'], false, false]);
  eq(g, 'BLOCK_STALE -> retryAfterSec 15 (advisory), agentVerdict NO_GO with the same code, needsInflow false; allReasons lists it once',
    [stale.retryAfterSec, stale.agentVerdict, stale.retryAdvice?.byReason, stale.retryAdvice?.advisory, chain.allReasons(stale).map((x) => x.code)],
    [15, { verdict: 'NO_GO', reasons: [{ code: 'BLOCK_STALE' }], needsInflow: false }, { BLOCK_STALE: 15 }, true, ['BLOCK_STALE']]);

  // Cache: vault parameters are immutable, so a second request reads them with zero RPC calls.
  const c = counting();
  const cctx = () => ctxFor(p, c.pub, { preludeId: `go-${p.vault}` });
  const params1 = await chain.vaultParams(cctx(), p.vault);
  const n0 = c.count();
  const params2 = await chain.vaultParams(cctx(), p.vault);
  record(g, 'vaultParams cached: second read makes 0 RPC calls and returns the same frozen object', c.count() === n0 && params1 === params2 && Object.isFrozen(params2), `${c.count() - n0} calls`);

  // Default NO_GO: fail each RPC request of a full GO run in turn; no position may end in GO.
  const probe = counting();
  const goRun = await chain.preflight(ctxFor(p, probe.pub), { vault: p.vault, token: NVDAC, usdIn: USD });
  const n = probe.count();
  const outcomes = [];
  for (let k = 1; k <= n; k += 1) {
    const f = counting(k);
    const r = await chain.preflight(ctxFor(p, f.pub), { vault: p.vault, token: NVDAC, usdIn: USD });
    outcomes.push(`${k}:${r.verdict}${r.unavailable ? '/unavailable' : ''}`);
  }
  info.faultInjection = { requestsPerGoRun: n, outcomes };
  record(g, `fault injection: the GO run makes ${n} requests; failing any one of them -> NO_GO + unavailable`,
    goRun.verdict === 'GO' && n > 0 && outcomes.every((o) => o.endsWith(':NO_GO/unavailable')), outcomes.join(' '));
}

/** Vault.sol with some constants replaced, same compiler settings. Test only. */
function compileVariant(patches) {
  const solc = createRequire(import.meta.url)('solc');
  let src = readFileSync(`${ROOT}contracts/Vault.sol`, 'utf8');
  for (const [a, b] of Object.entries(patches)) {
    if (src.split(a).length !== 2) harness(`vault variant patch "${a}" not found exactly once`);
    src = src.replace(a, b);
  }
  const out = JSON.parse(solc.compile(JSON.stringify({
    language: 'Solidity', sources: { 'Vault.sol': { content: src } },
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'cancun', outputSelection: { '*': { Vault: ['abi', 'evm.bytecode.object'] } } },
  })));
  if ((out.errors ?? []).some((e) => e.severity === 'error')) harness('vault variant does not compile');
  const v = out.contracts['Vault.sol'].Vault;
  return { abi: v.abi, bytecode: `0x${v.evm.bytecode.object}` };
}

// ------------------------------------------------------------------ main

try {
  C = compileWithMocks();
  realPub = chain.client(RPC, 8453);
  info.fixtureBlock = FIX;
  pure();
  await fixture();
  await liveSmoke();
  await simulated();
} catch (e) {
  harness(e.stack ?? e.message);
}
finish(results.some((r) => !r.pass) ? 1 : 0);
