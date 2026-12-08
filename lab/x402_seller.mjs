// x402 seller on Base Sepolia, public x402.org facilitator. Port 4021 (not 4199/20128).
import express from 'express';
import { readFileSync } from 'node:fs';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { HTTPFacilitatorClient } from '@x402/core/server';
const env = Object.fromEntries(readFileSync('/root/stocksmaxxing/.env', 'utf8').trim().split('\n').map((l) => l.split('=')));
const payTo = process.env.PAYTO ?? env.TESTNET_ADDRESS;
const network = 'eip155:84532';
const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: 'https://x402.org/facilitator' })).register(network, new ExactEvmScheme());
const app = express();
app.use(paymentMiddleware({
  'GET /price/:ticker': { accepts: [{ scheme: 'exact', price: process.env.PRICE ?? '$0.001', network, payTo }], description: 'Tokenized stock NAV', mimeType: 'application/json' },
}, resourceServer));
app.get('/price/:ticker', async (req, res) => {
  const r = await fetch('https://api.coinbase.com/v1/tokenized-stocks/metadata/' + encodeURIComponent(req.params.ticker));
  res.status(r.status).type('json').send(await r.text());
});
app.listen(4021, '127.0.0.1', () => console.log('seller on 127.0.0.1:4021 payTo', payTo));
