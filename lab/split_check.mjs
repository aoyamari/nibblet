// Read-only: find SNDKc multiplier/announcement events around its effectiveAt, and Chainlink NAV continuity.
import { createPublicClient, http, parseAbi, parseAbiItem, formatUnits } from 'viem';
import { base } from 'viem/chains';
const c = createPublicClient({ chain: base, transport: http('https://mainnet.base.org') });
const TOKEN = process.argv[2] ?? '0xb200000000000000000000397293Cb8cda9a10c5';
const FEED = process.argv[3] ?? '0x388b0dC46C0Fb05A74BeE0994fa5b02c6Fcca2eA';
const TS = BigInt(process.argv[4] ?? 1795150800);

async function blockAt(ts) { // binary search first block with timestamp >= ts
  let hi = await c.getBlockNumber(); let lo = hi - 3_000_000n * 10n;
  if (lo < 0n) lo = 0n;
  while (lo < hi) { const mid = (lo + hi) / 2n; const b = await c.getBlock({ blockNumber: mid }); if (b.timestamp < ts) lo = mid + 1n; else hi = mid; }
  return lo;
}
const effBlock = await blockAt(TS);
console.log('effectiveAt', TS.toString(), new Date(Number(TS) * 1000).toISOString(), 'first block >= it:', effBlock.toString());

const evs = [
  parseAbiItem('event UIMultiplierUpdated(uint256 oldMultiplier, uint256 newMultiplier, uint256 effectiveAtTimestamp)'),
  parseAbiItem('event Announcement(address indexed caller, string id, string description, string uri)'),
  parseAbiItem('event EndAnnouncement(string id)'),
];
// scan backwards in windows for the scheduling tx (it happens before effectiveAt)
const WINDOW = 9_999n; let found = [];
for (let end = effBlock + 50_000n, i = 0; i < 120 && found.length < 6; i++, end -= WINDOW + 1n) {
  const start = end - WINDOW;
  try {
    const logs = await c.getLogs({ address: TOKEN, events: evs, fromBlock: start, toBlock: end });
    if (logs.length) { found.push(...logs); }
  } catch (e) { console.log('getLogs err', start, end, (e.shortMessage || e.message).slice(0, 120)); break; }
}
found.sort((a, b) => Number(a.blockNumber - b.blockNumber));
for (const l of found) console.log(l.blockNumber.toString(), l.eventName, l.transactionHash, JSON.stringify(l.args, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));

// Chainlink round continuity around effectiveAt
const feed = parseAbi(['function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)', 'function decimals() view returns (uint8)']);
const d = await c.readContract({ address: FEED, abi: feed, functionName: 'decimals' });
const tok = parseAbi(['function uiMultiplier() view returns (uint256)']);
for (const off of [-86400n * 3n, -86400n, -3600n, -60n, 60n, 3600n, 86400n, 86400n * 3n]) {
  const bn = await blockAt(TS + off);
  const [r, mult] = await Promise.all([
    c.readContract({ address: FEED, abi: feed, functionName: 'latestRoundData', blockNumber: bn }).catch((e) => e.shortMessage),
    c.readContract({ address: TOKEN, abi: tok, functionName: 'uiMultiplier', blockNumber: bn }).catch((e) => e.shortMessage),
  ]);
  const p = Array.isArray(r) ? `nav=${formatUnits(r[1], d)} updatedAt=${new Date(Number(r[3]) * 1000).toISOString()} round=${r[0]}` : r;
  console.log(`T${off >= 0n ? '+' : ''}${off}s block=${bn} uiMultiplier=${typeof mult === 'bigint' ? formatUnits(mult, 18) : mult} ${p}`);
}
