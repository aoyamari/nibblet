// Read-only: does the NAV feed jump when an instant dividend multiplier update lands? Samples feed + multiplier around the update block.
import { createPublicClient, http, parseAbi, formatUnits } from 'viem';
import { base } from 'viem/chains';
import { readFileSync } from 'node:fs';

const SYM = process.argv[2] ?? 'PFEc';
const c = createPublicClient({ chain: base, transport: http('https://base-rpc.publicnode.com', { timeout: 30_000, retryCount: 3 }) });
const ev = JSON.parse(readFileSync(new URL('../evidence/multiplier_events.json', import.meta.url)));
const hit = ev.rows.find((r) => r.symbol === SYM && r.event === 'MultiplierUpdated');
const api = (await (await fetch('https://api.coinbase.com/v1/tokenized-stocks?page_size=500')).json()).tokens;
const tok = api.find((t) => t.symbol === SYM).contract_address;
const feeds = (await (await fetch('https://api.coinbase.com/v1/tokenized-stocks/nav-feeds')).json()).nav_feeds;
const feed = feeds.find((f) => f.contract_address.toLowerCase() === tok.toLowerCase())?.nav_feed_address;
if (!hit || !feed) { console.log('missing', { hit: !!hit, feed }); process.exit(0); }
const fa = parseAbi(['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)', 'function decimals() view returns (uint8)']);
const ta = parseAbi(['function uiMultiplier() view returns (uint256)']);
const d = await c.readContract({ address: feed, abi: fa, functionName: 'decimals' });
const B = BigInt(hit.block);
console.log(SYM, 'update block', hit.block, hit.time, 'feed', feed);
let last = null;
for (const offMin of [-60, -30, -15, -5, -1, 0, 1, 5, 15, 30, 60, 120]) {
  const bn = B + BigInt(offMin * 300); // 0.2s blocks
  const [r, m] = await Promise.all([
    c.readContract({ address: feed, abi: fa, functionName: 'latestRoundData', blockNumber: bn }),
    c.readContract({ address: tok, abi: ta, functionName: 'uiMultiplier', blockNumber: bn }),
  ]);
  const nav = Number(formatUnits(r[1], d)), mult = Number(formatUnits(m, 18));
  const tag = last && last.round !== r[0] ? `Δnav ${(((nav / last.nav) - 1) * 100).toFixed(3)}%` : '';
  console.log(`${offMin >= 0 ? '+' : ''}${offMin}m nav=${nav} upd=${new Date(Number(r[3]) * 1000).toISOString()} mult=${mult} perShare=${(nav / mult).toFixed(4)} ${tag}`);
  last = { nav, round: r[0] };
}
