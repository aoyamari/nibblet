// P4 discovery, READ ONLY (eth_call + getLogs on Base mainnet, no signing, no key loaded).
// Finds the Aerodrome pool(s) that actually trade NVDAc/USDC: asks the known Aerodrome factories,
// and cross-checks with the counterparties of recent NVDAc Transfer logs.
import { createPublicClient, http, parseAbi, parseAbiItem, getAddress } from 'viem';
import { base } from 'viem/chains';

const RPC = process.env.RPC ?? 'https://base-rpc.publicnode.com';
const c = createPublicClient({ chain: base, transport: http(RPC) });
if ((await c.getChainId()) !== 8453) throw new Error('not Base mainnet');

const NVDAC = '0xb20000000000000000000078ee7ce2fE4908108C';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
// Aerodrome addresses from Claude's prior knowledge (mid-2026); each one is checked for code below.
const AERO = {
  v2Factory: '0x420DD381b31aEf6683db6B902084cB0FFECe40Da',
  v2Router: '0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43',
  clFactory: '0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A',
  clSwapRouter: '0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5',
  clQuoterV2: '0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0',
};
const abi = parseAbi([
  'function getPool(address,address,bool) view returns (address)',
  'function getPool(address,address,int24) view returns (address)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function factory() view returns (address)',
  'function stable() view returns (bool)',
  'function tickSpacing() view returns (int24)',
  'function fee() view returns (uint24)',
  'function liquidity() view returns (uint128)',
  'function getReserves() view returns (uint256,uint256,uint256)',
  'function balanceOf(address) view returns (uint256)',
]);
const tryR = async (address, functionName, args = []) => {
  try { return await c.readContract({ address, abi, functionName, args }); } catch { return undefined; }
};

for (const [k, a] of Object.entries(AERO)) {
  const code = await c.getCode({ address: a });
  console.log('aerodrome', k, a, code && code !== '0x' ? `code ${(code.length - 2) / 2}B` : 'NO CODE');
}

const describe = async (p) => {
  const code = await c.getCode({ address: p });
  if (!code || code === '0x') return null;
  const [t0, t1, factory, stable, ts, fee, liq, nv, us] = await Promise.all([
    tryR(p, 'token0'), tryR(p, 'token1'), tryR(p, 'factory'), tryR(p, 'stable'), tryR(p, 'tickSpacing'), tryR(p, 'fee'), tryR(p, 'liquidity'),
    tryR(NVDAC, 'balanceOf', [p]), tryR(USDC, 'balanceOf', [p]),
  ]);
  if (!t0 || !t1) return null;
  return { pool: getAddress(p), token0: t0, token1: t1, factory, stable, tickSpacing: ts?.toString(), fee: fee?.toString(), liquidity: liq?.toString(), nvdacRaw: nv?.toString(), usdcRaw: us?.toString() };
};

const found = new Map();
for (const stable of [false, true]) {
  const p = await tryR(AERO.v2Factory, 'getPool', [NVDAC, USDC, stable]);
  console.log(`v2Factory.getPool(stable=${stable})`, p);
  if (p && p !== '0x0000000000000000000000000000000000000000') found.set(p.toLowerCase(), 'v2Factory');
}
for (const ts of [1, 10, 50, 100, 200, 2000]) {
  const p = await tryR(AERO.clFactory, 'getPool', [NVDAC, USDC, ts]);
  if (p && p !== '0x0000000000000000000000000000000000000000') { console.log(`clFactory.getPool(tickSpacing=${ts})`, p); found.set(p.toLowerCase(), `clFactory ts=${ts}`); }
}

// Cross-check: who moves NVDAc on chain recently?
const head = await c.getBlockNumber();
const transfer = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
const counts = new Map();
for (let to = head, i = 0; i < 4; i++, to -= 50_000n) {
  const logs = await c.getLogs({ address: NVDAC, event: transfer, fromBlock: to - 49_999n, toBlock: to });
  for (const l of logs) for (const a of [l.args.from, l.args.to]) counts.set(a.toLowerCase(), (counts.get(a.toLowerCase()) ?? 0) + 1);
}
const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
console.log('NVDAc Transfer counterparties, last 200k blocks (~11h):');
for (const [a, n] of top) {
  const d = await describe(a);
  if (d) found.set(a, found.get(a) ?? 'transfer-log');
  console.log(' ', a, n, d ? `POOL token0=${d.token0} token1=${d.token1} factory=${d.factory}` : '');
}
console.log('candidate pools:');
for (const [p, src] of found) console.log(JSON.stringify({ src, ...(await describe(p)) }));
