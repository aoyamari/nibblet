// Base Sepolia ONLY. Prints the testnet address and its ETH/USDC balances. Never prints the private key.
import { readFileSync } from 'node:fs';
import { createPublicClient, http, parseAbi, formatEther, formatUnits } from 'viem';
import { baseSepolia } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';

const env = Object.fromEntries(readFileSync('/root/stocksmaxxing/.env', 'utf8').trim().split('\n').map((l) => l.split('=')));
const account = privateKeyToAccount(env.TESTNET_PRIVATE_KEY);
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'; // Base Sepolia USDC (evidence/sepolia_usdc_check.txt)
const c = createPublicClient({ chain: baseSepolia, transport: http('https://sepolia.base.org') });
if ((await c.getChainId()) !== 84532) throw new Error('not Base Sepolia');
const usdc = parseAbi(['function balanceOf(address) view returns (uint256)']);
const addrs = [account.address, ...process.argv.slice(2)];
console.log('key matches TESTNET_ADDRESS:', account.address.toLowerCase() === (env.TESTNET_ADDRESS ?? '').toLowerCase());
for (const a of addrs) {
  const [eth, u, code] = await Promise.all([
    c.getBalance({ address: a }),
    c.readContract({ address: USDC, abi: usdc, functionName: 'balanceOf', args: [a] }),
    c.getCode({ address: a }),
  ]);
  console.log(a, `ETH=${formatEther(eth)}`, `USDC=${formatUnits(u, 6)}`, code && code !== '0x' ? `contract(${(code.length - 2) / 2}B)` : 'EOA');
}
