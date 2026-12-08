// Read-only: every multiplier / announcement event for the tokens whose multiplier ever moved, with timing.
// Input: ../evidence/multiplier_state.json (from multiplier_state.mjs). Output: ../evidence/multiplier_events.json
import { createPublicClient, http, parseAbiItem } from 'viem';
import { base } from 'viem/chains';
import { readFileSync, writeFileSync } from 'node:fs';

const START = BigInt(process.argv[2] ?? 40_000_000);
const W = 50_000n, CONC = 6;
const c = createPublicClient({ chain: base, transport: http('https://base-rpc.publicnode.com', { timeout: 45_000, retryCount: 4, retryDelay: 2000 }) });
const events = [
  parseAbiItem('event UIMultiplierUpdated(uint256 oldMultiplier, uint256 newMultiplier, uint256 effectiveAtTimestamp)'),
  parseAbiItem('event MultiplierUpdated(uint256 multiplier)'),
  parseAbiItem('event UIMultiplierUpdateCancelled(uint256 cancelledMultiplier, uint256 cancelledEffectiveAt)'),
  parseAbiItem('event Announcement(address indexed caller, string id, string description, string uri)'),
  parseAbiItem('event EndAnnouncement(string id)'),
];
const state = JSON.parse(readFileSync(new URL('../evidence/multiplier_state.json', import.meta.url)));
const watched = state.rows.filter((r) => r.changedFromOne || r.everScheduled || r.pending);
const sym = Object.fromEntries(watched.map((r) => [r.address.toLowerCase(), r.symbol]));
const chunks = [];
for (let i = 0; i < watched.length; i += 10) chunks.push(watched.slice(i, i + 10).map((r) => r.address));

const head = await c.getBlockNumber();
const jobs = [];
for (let from = START; from <= head; from += W) for (const addr of chunks) jobs.push({ from, to: from + W - 1n > head ? head : from + W - 1n, addr });
console.error(`tokens ${watched.length}, blocks ${START}..${head}, queries ${jobs.length}`);

const logs = [], failures = [];
let done = 0;
async function worker() {
  while (jobs.length) {
    const j = jobs.shift();
    try { logs.push(...(await c.getLogs({ address: j.addr, events, fromBlock: j.from, toBlock: j.to }))); }
    catch (e) { failures.push({ from: j.from.toString(), to: j.to.toString(), err: (e.details || e.shortMessage || '').toString().slice(0, 160) }); }
    if (++done % 100 === 0) console.error(`  ${done} done, ${logs.length} logs, ${failures.length} failures`);
  }
}
await Promise.all(Array.from({ length: CONC }, worker));

const blockTs = {};
for (const bn of [...new Set(logs.map((l) => l.blockNumber))]) blockTs[bn] = Number((await c.getBlock({ blockNumber: bn })).timestamp);

const big = (v) => (typeof v === 'bigint' ? v.toString() : v);
const rows = logs
  .sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex)
  .map((l) => ({
    symbol: sym[l.address.toLowerCase()], event: l.eventName, block: l.blockNumber.toString(),
    time: new Date(blockTs[l.blockNumber] * 1000).toISOString(), tx: l.transactionHash,
    args: JSON.parse(JSON.stringify(l.args, (k, v) => big(v))),
  }));

// Corporate-action API record for each announced UUID (first disclosure time, applied time, ratio).
const uuids = [...new Set(rows.filter((r) => r.event === 'Announcement').map((r) => (r.args.uri.match(/[0-9a-f-]{36}$/) || [])[0]).filter(Boolean))];
const actions = {};
for (const u of uuids) {
  const r = await fetch(`https://api.coinbase.com/v1/tokenized-stocks/corporate-actions/${u}`);
  actions[u] = r.ok ? await r.json() : { http: r.status };
}

writeFileSync(new URL('../evidence/multiplier_events.json', import.meta.url), JSON.stringify({ start: START.toString(), head: head.toString(), failures, rows, actions }, null, 1));
console.log(`events ${rows.length}, failures ${failures.length}, earliest ${rows[0]?.time ?? '-'} (block ${rows[0]?.block ?? '-'})`);
const count = {};
for (const r of rows) count[`${r.event}`] = (count[r.event] ?? 0) + 1;
console.log(JSON.stringify(count));
for (const r of rows.filter((r) => r.event !== 'Announcement' && r.event !== 'EndAnnouncement'))
  console.log(r.time, r.symbol, r.event, JSON.stringify(r.args));
for (const f of failures.slice(0, 5)) console.log('FAIL', JSON.stringify(f));
