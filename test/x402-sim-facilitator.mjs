// TEST ONLY. An x402 facilitator over HTTP that runs the real @x402/evm "exact" verify and settle code against Base
// mainnet state through eth_simulateV1. Nothing is broadcast.
//
// Settlement is simulated: the transferWithAuthorization call runs in a simulated block, its receipt (status + real
// USDC logs) is kept, and the call is appended to a history that every later read and settle runs after. So the
// real USDC contract sees a settled nonce as used, and a replay fails the same way it would on chain.
//
// The facilitator's relayer is a fresh address; it signs nothing. Buyer funding comes from the caller's blocks
// (state overrides on the USDC balance slot).
import express from 'express';
import { x402Facilitator } from '@x402/core/facilitator';
import { ExactEvmScheme } from '@x402/evm/exact/facilitator';
import { encodeFunctionData, decodeFunctionResult, decodeErrorResult, verifyTypedData, keccak256, toHex, concat } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

/**
 * pub: viem client on Base mainnet; block: base block number; baseBlocks: eth_simulateV1 blocks every call runs
 * after (funding, vault deploy). Returns { url, stats, history, receipts, faults, simulate(calls), close() }.
 *
 * faults.settle (test only, for the server's settle error handling): null = normal | 'fail' = answer 500, settle
 * nothing | 'error-after' = settle, then answer 500 (the answer is lost) | 'hang-after' = settle, then never answer |
 * 'delay-before' = wait faults.delayMs, then settle and answer normally | 'fail-after-broadcast' = answer 500 at once,
 * then settle faults.delayMs later (broadcast, mined after the answer) | 'revert' = answer success:false with the hash
 * of a mined transaction that reverted, nothing settled.
 * submit({ to, data }) lands any call from the relayer (test only: e.g. the payer spending a nonce elsewhere).
 */
export async function startSimFacilitator({ pub, block, baseBlocks, network = 'eip155:8453' }) {
  const relayer = privateKeyToAccount(generatePrivateKey()).address;
  const history = []; // one block per settled transferWithAuthorization
  const receipts = new Map();
  const stats = { verify: 0, settle: 0, settled: 0, failedSettle: 0, submitted: 0 };
  const faults = { settle: null, delayMs: 0 };

  async function simulate(calls) {
    const out = await pub.request({
      method: 'eth_simulateV1',
      params: [{ blockStateCalls: [...baseBlocks, ...history, { calls }], validation: false }, toHex(block)],
    });
    return out.at(-1);
  }
  const reason = (c) => {
    try {
      const e = decodeErrorResult({ data: c.returnData });
      return e.args?.[0] ?? e.errorName;
    } catch {
      return c.error?.message ?? 'no reason';
    }
  };

  const signer = {
    getAddresses: () => [relayer],
    async readContract({ address, abi, functionName, args, account }) {
      const data = encodeFunctionData({ abi, functionName, args });
      const [c] = (await simulate([{ from: account ?? relayer, to: address, data }])).calls;
      if (c.status !== '0x1') throw new Error(`execution reverted: ${reason(c)}`);
      return decodeFunctionResult({ abi, functionName, data: c.returnData });
    },
    verifyTypedData: (args) => verifyTypedData(args),
    async writeContract({ address, abi, functionName, args, dataSuffix }) {
      let data = encodeFunctionData({ abi, functionName, args });
      if (dataSuffix) data = concat([data, dataSuffix]);
      const call = { from: relayer, to: address, data };
      const [c] = (await simulate([call])).calls;
      const hash = keccak256(concat([data, toHex(receipts.size, { size: 32 })]));
      if (c.status === '0x1') {
        history.push({ calls: [call] });
        stats.settled += 1;
        receipts.set(hash, { status: 'success', logs: c.logs ?? [] });
      } else {
        stats.failedSettle += 1;
        receipts.set(hash, { status: 'reverted', logs: [], reason: reason(c) });
      }
      return hash;
    },
    async sendTransaction() {
      throw new Error('sim facilitator: sendTransaction is not supported (no smart-wallet deploys here)');
    },
    async waitForTransactionReceipt({ hash }) {
      const r = receipts.get(hash);
      if (!r) throw new Error(`sim facilitator: unknown tx ${hash}`);
      return r;
    },
    getCode: ({ address }) => pub.getCode({ address, blockNumber: block }),
  };

  const facilitator = new x402Facilitator().register(network, new ExactEvmScheme(signer));
  const app = express();
  app.use(express.json());
  const handle = (fn) => async (req, res) => {
    try {
      res.json(await fn(req.body));
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  };
  app.get('/supported', (req, res) => res.json(facilitator.getSupported()));
  app.post('/verify', handle((b) => { stats.verify += 1; return facilitator.verify(b.paymentPayload, b.paymentRequirements); }));
  app.post('/settle', async (req, res) => {
    stats.settle += 1;
    const mode = faults.settle;
    try {
      if (mode === 'fail') return res.status(500).json({ error: 'sim fault: settle failed, nothing sent' });
      if (mode === 'fail-after-broadcast') {
        const { paymentPayload, paymentRequirements } = req.body;
        setTimeout(() => facilitator.settle(paymentPayload, paymentRequirements).catch(() => {}), faults.delayMs);
        return res.status(500).json({ error: 'sim fault: broadcast, then the facilitator failed' });
      }
      if (mode === 'revert') {
        const hash = keccak256(toHex(`sim revert ${receipts.size} ${Date.now()}`));
        receipts.set(hash, { status: 'reverted', logs: [], reason: 'sim fault: reverted' });
        stats.failedSettle += 1;
        return res.json({ success: false, errorReason: 'transaction_reverted', transaction: hash, network, payer: req.body.paymentPayload?.payload?.authorization?.from });
      }
      if (mode === 'delay-before') await new Promise((r) => setTimeout(r, faults.delayMs));
      const out = await facilitator.settle(req.body.paymentPayload, req.body.paymentRequirements);
      if (mode === 'error-after') return res.status(500).json({ error: 'sim fault: settled, then the answer was lost' });
      if (mode === 'hang-after') return undefined; // never answers; close() cuts the connection
      return res.json(out);
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  async function submit({ to, data }) {
    const call = { from: relayer, to, data };
    const [c] = (await simulate([call])).calls;
    const hash = keccak256(concat([data, toHex(receipts.size, { size: 32 })]));
    if (c.status !== '0x1') throw new Error(`sim facilitator: submitted call reverted: ${reason(c)}`);
    history.push({ calls: [call] });
    stats.submitted += 1;
    receipts.set(hash, { status: 'success', logs: c.logs ?? [] });
    return hash;
  }
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    stats, history, receipts, simulate, relayer, faults, submit,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}
