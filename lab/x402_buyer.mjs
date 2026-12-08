import { readFileSync } from 'node:fs';
import { wrapFetchWithPayment, x402Client } from '@x402/fetch';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { privateKeyToAccount } from 'viem/accounts';
const env = Object.fromEntries(readFileSync('/root/stocksmaxxing/.env', 'utf8').trim().split('\n').map((l) => l.split('=')));
const account = privateKeyToAccount(env.TESTNET_PRIVATE_KEY);
const client = new x402Client().register('eip155:*', new ExactEvmScheme(account));
const f = wrapFetchWithPayment(fetch, client);
try {
  const r = await f(process.argv[2] ?? 'http://127.0.0.1:4021/price/NVDAc');
  console.log('status', r.status);
  for (const [k, v] of r.headers) if (/payment/i.test(k)) console.log('hdr', k, v.slice(0, 300));
  console.log('body', (await r.text()).slice(0, 400));
} catch (e) { console.log('CLIENT THREW:', e.message.slice(0, 500)); }
