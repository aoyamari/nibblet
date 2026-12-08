// P4, READ ONLY: identify the factory behind the main NVDAc/USDC pool and which router(s) call its swap().
import { createPublicClient, http, parseAbi, parseAbiItem, getAddress } from 'viem';
import { base } from 'viem/chains';

const c = createPublicClient({ chain: base, transport: http(process.env.RPC ?? 'https://base-rpc.publicnode.com') });
if ((await c.getChainId()) !== 8453) throw new Error('not Base mainnet');
const POOL = '0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC';
const FACTORIES = { newCL: '0x9CB220581b91b0C83223012FE69688b92aD07a76', oldCL: '0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A' };
const AERO_VOTER = '0x16613524e02ad97eDfeF371bC883F2F5d6C480A5'; // Aerodrome Voter (prior knowledge, checked below)
const abi = parseAbi([
  'function voter() view returns (address)', 'function poolImplementation() view returns (address)', 'function owner() view returns (address)',
  'function factory() view returns (address)', 'function WETH9() view returns (address)', 'function gauge() view returns (address)',
  'function isPool(address) view returns (bool)', 'function allPoolsLength() view returns (uint256)', 'function swapFeeModule() view returns (address)',
  'function getSwapFee(address) view returns (uint24)', 'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, bool unlocked)',
  'function name() view returns (string)', 'function symbol() view returns (string)',
]);
const tryR = async (address, functionName, args = []) => { try { return await c.readContract({ address, abi, functionName, args }); } catch { return undefined; } };

console.log('Aerodrome Voter code', ((await c.getCode({ address: AERO_VOTER })) ?? '0x').length > 2);
for (const [k, f] of Object.entries(FACTORIES)) {
  console.log(k, f, 'voter', await tryR(f, 'voter'), 'poolImpl', await tryR(f, 'poolImplementation'), 'isPool(POOL)', await tryR(f, 'isPool', [POOL]), 'pools', (await tryR(f, 'allPoolsLength'))?.toString(), 'swapFeeModule', await tryR(f, 'swapFeeModule'));
}
console.log('pool gauge', await tryR(POOL, 'gauge'), 'slot0', JSON.stringify(await tryR(POOL, 'slot0'), (k, v) => (typeof v === 'bigint' ? v.toString() : v)));

const swap = parseAbiItem('event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)');
const head = await c.getBlockNumber();
const logs = await c.getLogs({ address: POOL, event: swap, fromBlock: head - 49_999n, toBlock: head });
const senders = new Map();
for (const l of logs) senders.set(l.args.sender, (senders.get(l.args.sender) ?? 0) + 1);
console.log('Swap events in last 50k blocks:', logs.length);
for (const [s, n] of [...senders.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
  const code = await c.getCode({ address: s });
  console.log(' sender', getAddress(s), n, code && code !== '0x' ? `contract ${(code.length - 2) / 2}B factory()=${await tryR(s, 'factory')} WETH9()=${await tryR(s, 'WETH9')}` : 'EOA');
}
