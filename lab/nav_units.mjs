// Read-only: is the Chainlink NAV feed quoted per raw token or per UI share? Compare feed answer, API nav_price and multiplier.
import { createPublicClient, http, parseAbi, formatUnits } from 'viem';
import { base } from 'viem/chains';

const c = createPublicClient({ chain: base, transport: http('https://base-rpc.publicnode.com', { timeout: 30_000, retryCount: 3 }) });
const feedAbi = parseAbi([
  'function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)',
  'function decimals() view returns (uint8)',
  'function description() view returns (string)',
]);
const tokAbi = parseAbi(['function uiMultiplier() view returns (uint256)']);
const want = (process.argv[2] ?? 'PMc,SNDKc,NVDAc,INFYc,AAPLc').split(',');
const api = (await (await fetch('https://api.coinbase.com/v1/tokenized-stocks?page_size=500')).json()).tokens;
const feeds = (await (await fetch('https://api.coinbase.com/v1/tokenized-stocks/nav-feeds')).json()).nav_feeds;
for (const s of want) {
  const t = api.find((x) => x.symbol === s);
  const f = feeds.find((x) => x.contract_address.toLowerCase() === t.contract_address.toLowerCase());
  if (!f) { console.log(s, 'no feed'); continue; }
  const [d, r, desc, m] = await Promise.all([
    c.readContract({ address: f.nav_feed_address, abi: feedAbi, functionName: 'decimals' }),
    c.readContract({ address: f.nav_feed_address, abi: feedAbi, functionName: 'latestRoundData' }),
    c.readContract({ address: f.nav_feed_address, abi: feedAbi, functionName: 'description' }),
    c.readContract({ address: t.contract_address, abi: tokAbi, functionName: 'uiMultiplier' }),
  ]);
  const feed = Number(formatUnits(r[1], d)), mult = Number(formatUnits(m, 18));
  console.log(JSON.stringify({ s, desc, feed, feed_updated: new Date(Number(r[3]) * 1000).toISOString(), api_nav: t.nav_price, mult, feed_div_mult: +(feed / mult).toFixed(4) }));
}
