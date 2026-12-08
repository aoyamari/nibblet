// Read-only probes: Base mainnet (eth_call only) + Base Sepolia.
import { createPublicClient, http, parseAbi, formatUnits } from 'viem';
import { base, baseSepolia } from 'viem/chains';

const mainnet = createPublicClient({ chain: base, transport: http('https://mainnet.base.org') });
const sepolia = createPublicClient({ chain: baseSepolia, transport: http('https://sepolia.base.org') });

const b20 = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
  'function totalSupplyUI() view returns (uint256)',
  'function multiplier() view returns (uint256)',
  'function uiMultiplier() view returns (uint256)',
  'function newUIMultiplier() view returns (uint256)',
  'function effectiveAt() view returns (uint256)',
  'function pausedFeatures() view returns (uint8[])',
  'function contractURI() view returns (string)',
]);
const factoryAbi = parseAbi([
  'function isB20(address token) view returns (bool)',
  'function isB20Initialized(address token) view returns (bool)',
]);
const feedAbi = parseAbi([
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
  'function decimals() view returns (uint8)',
  'function description() view returns (string)',
]);
const FACTORY = '0xB20f000000000000000000000000000000000000';

async function tryRead(client, address, abi, functionName, args = []) {
  try { return await client.readContract({ address, abi, functionName, args }); }
  catch (e) { return `ERR(${(e.shortMessage || e.message).split('\n')[0].slice(0, 90)})`; }
}

const tokens = process.argv.slice(2);
const navFeeds = JSON.parse(await (await fetch('https://api.coinbase.com/v1/tokenized-stocks/nav-feeds')).text()).nav_feeds;
const api = JSON.parse(await (await fetch('https://api.coinbase.com/v1/tokenized-stocks?page_size=500')).text()).tokens;
const now = Math.floor(Date.now() / 1000);
const block = await mainnet.getBlock();
console.log('mainnet block', block.number, 'ts', block.timestamp, new Date(Number(block.timestamp) * 1000).toISOString());

for (const t of tokens) {
  const r = {};
  for (const fn of ['name', 'symbol', 'decimals', 'totalSupply', 'totalSupplyUI', 'multiplier', 'uiMultiplier', 'newUIMultiplier', 'effectiveAt', 'pausedFeatures', 'contractURI'])
    r[fn] = await tryRead(mainnet, t, b20, fn);
  r.isB20 = await tryRead(mainnet, FACTORY, factoryAbi, 'isB20', [t]);
  r.code = (await mainnet.getCode({ address: t })) ?? '0x';
  const a = api.find((x) => x.contract_address.toLowerCase() === t.toLowerCase());
  r.api_multiplier = a?.multiplier; r.api_nav = a?.nav_price; r.api_nav_at = a?.nav_price_updated_at; r.api_total_supply = a?.total_supply;
  const nf = navFeeds.find((x) => x.contract_address.toLowerCase() === t.toLowerCase());
  if (nf) {
    const d = await tryRead(mainnet, nf.nav_feed_address, feedAbi, 'decimals');
    const lr = await tryRead(mainnet, nf.nav_feed_address, feedAbi, 'latestRoundData');
    r.feed = nf.nav_feed_address;
    r.feed_desc = await tryRead(mainnet, nf.nav_feed_address, feedAbi, 'description');
    if (Array.isArray(lr)) {
      r.feed_answer = formatUnits(lr[1], d); r.feed_updatedAt = new Date(Number(lr[3]) * 1000).toISOString();
      r.feed_age_min = ((now - Number(lr[3])) / 60).toFixed(1);
    } else r.feed_answer = lr;
  }
  console.log(JSON.stringify(r, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 0));
}

// Base Sepolia: does the B20 surface exist at all?
const sb = await sepolia.getBlock();
console.log('sepolia block', sb.number);
console.log('sepolia factory code', ((await sepolia.getCode({ address: FACTORY })) ?? '0x').slice(0, 20));
for (const t of tokens.slice(0, 2)) {
  console.log('sepolia', t, 'symbol=', await tryRead(sepolia, t, b20, 'symbol'), 'isB20=', await tryRead(sepolia, FACTORY, factoryAbi, 'isB20', [t]));
}
