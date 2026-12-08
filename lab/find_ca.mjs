import { createPublicClient, http, parseAbiItem } from 'viem';
import { base } from 'viem/chains';
const c = createPublicClient({ chain: base, transport: http('https://base-rpc.publicnode.com') });
const evs = [parseAbiItem('event UIMultiplierUpdated(uint256 oldMultiplier, uint256 newMultiplier, uint256 effectiveAtTimestamp)'),
  parseAbiItem('event Announcement(address indexed caller, string id, string description, string uri)')];
const TOKEN = process.argv[2]; let end = BigInt(process.argv[3]); const W = BigInt(process.argv[4] ?? 50000); const N = Number(process.argv[5] ?? 60);
let calls = 0, hits = [];
for (let i = 0; i < N; i++, end -= W) {
  try { const l = await c.getLogs({ address: TOKEN, events: evs, fromBlock: end - W + 1n, toBlock: end }); calls++; hits.push(...l); if (hits.length >= 4) break; }
  catch (e) { console.log('ERR at', end, (e.details || e.shortMessage || '').slice(0, 120)); if (W > 1000n) break; }
}
console.log('calls', calls, 'scanned down to', end.toString());
for (const l of hits.sort((a, b) => Number(a.blockNumber - b.blockNumber))) console.log(l.blockNumber.toString(), l.eventName, l.transactionHash, JSON.stringify(l.args, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
