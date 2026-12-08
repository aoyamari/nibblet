// Buyer using the spend-policy hook copied from docs.base.org "Call a Paid Service" (only key loading changed).
import { readFileSync } from 'node:fs';
import { wrapFetchWithPayment, x402Client } from '@x402/fetch';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { privateKeyToAccount } from 'viem/accounts';
const env = Object.fromEntries(readFileSync('/root/stocksmaxxing/.env', 'utf8').trim().split('\n').map((l) => l.split('=')));
const account = privateKeyToAccount(env.TESTNET_PRIVATE_KEY);
const client = new x402Client().register('eip155:*', new ExactEvmScheme(account));
const baseSepoliaUsdc = process.env.USDC ?? '0x036CbD53842c5426634e7929541eC2318f3dCF7c'; // value from docs
let authorizedThisSession = 0n;
client.onBeforePaymentCreation(async ({ selectedRequirements }) => {
  if (selectedRequirements.network !== 'eip155:84532') return { abort: true, reason: 'Wrong network' };
  if (selectedRequirements.asset.toLowerCase() !== baseSepoliaUsdc.toLowerCase()) return { abort: true, reason: 'Wrong asset' };
  const amount = BigInt(selectedRequirements.amount);
  if (amount > 100_000n || authorizedThisSession + amount > 1_000_000n) return { abort: true, reason: 'Spend limit exceeded' };
  authorizedThisSession += amount;
});
const f = wrapFetchWithPayment(fetch, client);
try { const r = await f('http://127.0.0.1:4021/price/NVDAc'); console.log('status', r.status, (await r.text()).slice(0, 200)); }
catch (e) { console.log('CLIENT THREW:', e.message.slice(0, 300)); }
