// server.mjs (T6, hardened after the Hermes server audit of 9 Dec 2026): paid GET /preflight over x402. The verdict
// comes from lib/chain.mjs; payment goes to the vault.
//
//   node server.mjs [config]            start (default config/server.base.json)
//   node server.mjs check [config]      READ ONLY: config, port, vault, USDC, facilitator /supported; starts nothing
//
// Payment: x402 v2 "exact" on the configured network, asset = native USDC (pinned per chain below), settled by
// EIP-3009 transferWithAuthorization (assetTransferMethod pinned to "eip3009": the Permit2 path emits no
// AuthorizationUsed, and the vault's refs need it; design doc flag 6). payTo = the vault address from the deploy
// record that deploy.mjs wrote. The price is in the config. Only the v2 PAYMENT-SIGNATURE header counts; a v1
// X-PAYMENT header is ignored (the request is treated as unpaid and gets the standard 402).
//
// Charging rule (x402 "authorization" flow): the facilitator verifies first, the handler runs, and settlement happens
// only when the response status is below 400. Free, before any payment is asked for: bad input, an amount under the
// vault's minimum, a token off the allowlist (400), a method other than GET (405), a GET with a body (413), rate
// limits (429). A chain read failure answers 503 (never GO) and is not settled. NO_GO is a paid answer, including
// MARKET_CLOSED; /health shows the market state for free (README).
//
// The verdict (lib/chain.mjs): GO only when the market checks pass AND vault.buy(token, usd) simulated from the
// vault's agent at the same block succeeds with the right balance changes. Time is the block's, never the request's.
// Responses carry stable codes only; the redacted detail of a failed read goes to the log, never to the buyer.
//
// One EIP-3009 authorization (payer, nonce) buys one answer:
//   - nonce must be 32 bytes of lowercase hex, else the standard 402 (PAYMENT-REQUIRED) before the facilitator.
//   - while a request carries it, the authorization is held until min(validBefore, now + maxTimeoutSeconds + 30),
//     at most limits.maxHeld holds (else 429). A second request with it gets 409 + Retry-After. The hold goes when
//     the response closes, however it ends.
//   - a settled answer is cached for limits.doneTtlSec under (payer, nonce), bound to the same signature and the same
//     request: a retry with that authorization gets the same body and receipt, with no new verify or settle. The same
//     authorization for another request gets the standard 402.
//   - the buyer leaving before the answer is sent (socket closed) -> 499, nothing settled.
//   - settle error or timeout -> the chain is asked: authorizationState(payer, nonce), then the AuthorizationUsed log
//     and a Transfer(payer -> payTo, price) in the same transaction. Paid -> the answer + receipt. Nothing on chain
//     after a timeout -> 502 SETTLEMENT_PENDING; chain unreadable -> 502 SETTLEMENT_UNKNOWN; both mean "retry with the
//     same authorization, do not pay again", and both are logged as settle_unknown for reconciliation. A settle that
//     failed with nothing moved counts against the payer and the IP.
// Limits, before any payment work: per IP limits.unpaidPerMin requests a minute without payment and
// limits.paidPerMin with one, at most limits.verifyInFlight paid requests in flight, and a payer or IP with
// limits.failedSettle failed settles in limits.failedSettleWindowSec gets 429. Every 429 and 409 has Retry-After.
//
// Keys: the CDP API key id and secret come from the environment (systemd EnvironmentFile) or else the env file
// (lib/chain.mjs readSecret), inside this process, and go only into the facilitator's auth headers. Nothing here
// prints or logs them; the request log is one JSON line of parsed values, never headers or the raw query.
// Ports 4199 and 20128 belong to other services on this machine and are refused.
//
// IPv4 only: the CDP key's IP allowlist holds this VPS's IPv4 address alone. Node 22 resolves "verbatim" and reached
// api.cdp.coinbase.com over IPv6, which CDP answered with 401. Every lookup in this process prefers IPv4, and the
// 250 ms happy-eyeballs fallback to IPv6 is off, since an IPv6 connection would only be refused. The npm scripts
// and the systemd unit also pass NODE_OPTIONS=--dns-result-order=ipv4first.
import { readFileSync, existsSync } from 'node:fs';
import http from 'node:http';
import dns from 'node:dns';
import net from 'node:net';
import express from 'express';
import { ExpressAdapter, paymentMiddlewareFromHTTPServer, x402ResourceServer } from '@x402/express';
import { FacilitatorResponseError, HTTPFacilitatorClient, prepareHttpServer, x402HTTPResourceServer } from '@x402/core/server';
import {
  decodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader,
} from '@x402/core/http';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { declareDiscoveryExtension } from '@x402/extensions/bazaar';
import { createFacilitatorConfig } from '@coinbase/x402';
import { getAddress, isAddress, parseAbi, parseEventLogs } from 'viem';
import * as chain from './lib/chain.mjs';

dns.setDefaultResultOrder('ipv4first');
net.setDefaultAutoSelectFamily(false);

const ROOT = new URL('.', import.meta.url).pathname;
export const NATIVE_USDC = { 8453: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 84532: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' };
export const FORBIDDEN_PORTS = [4199, 20128];
export const NONCE_RE = /^0x[0-9a-f]{64}$/;
export const DEFAULT_LIMITS = Object.freeze({
  unpaidPerMin: 60, paidPerMin: 10, verifyInFlight: 20, maxHeld: 10_000, maxDone: 10_000, doneTtlSec: 600,
  failedSettle: 3, failedSettleWindowSec: 600, settleTimeoutMs: 30_000,
});
export const SERVER_LIMITS = Object.freeze({ requestTimeout: 10_000, headersTimeout: 10_000, keepAliveTimeout: 5_000, maxConnections: 256 });
const MAX_USD = 1_000_000n * 1_000_000n; // $1M: a sanity bound on the simulated swap, not a product limit
const USD_RE = /^\d{1,7}(\.\d{1,6})?$/;
const KNOWN_PATHS = new Set(['/preflight', '/health']);
const erc20Meta = parseAbi(['function name() view returns (string)', 'function version() view returns (string)', 'function symbol() view returns (string)']);
const usdcAbi = parseAbi([
  'function authorizationState(address,bytes32) view returns (bool)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const nowSec = () => Math.floor(Date.now() / 1000);

/** "0.5" -> 500000n (USDC units), or null when the text is not a positive amount with at most 6 decimals. */
export function parseUsd(text) {
  if (typeof text !== 'string' || !USD_RE.test(text)) return null;
  const [whole, frac = ''] = text.split('.');
  const v = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
  return v > 0n && v <= MAX_USD ? v : null;
}

/** 500000n -> "0.5" */
export const formatUsd = (units) => `${units / 1_000_000n}.${(units % 1_000_000n).toString().padStart(6, '0')}`.replace(/\.?0+$/, '');

/** "0.01" -> 10000n; the price must be a whole number of USDC units. */
export function priceUnits(priceUsd) {
  const v = parseUsd(String(priceUsd));
  if (v === null) throw new Error(`priceUsd ${priceUsd} is not a positive amount with at most 6 decimals`);
  return v;
}

/** Hermes #8: an integer number of seconds, 1..600. A string ("120") is refused, not coerced. */
export function checkMaxTimeout(v) {
  if (!Number.isInteger(v) || v < 1 || v > 600) throw new Error(`maxTimeoutSeconds ${JSON.stringify(v)} must be an integer from 1 to 600`);
  return v;
}

/** Hermes #1: a hold lasts until the authorization expires or the request could no longer be running, whichever is first. */
export function holdUntil(validBefore, now, maxTimeoutSeconds) {
  const cap = now + maxTimeoutSeconds + 30;
  const vb = Number(validBefore);
  return Number.isFinite(vb) ? Math.min(vb, cap) : cap;
}

/** One log line: JSON, control characters (\r \n \x00-\x1f, U+2028/9) replaced, strings cut to 300 characters. */
const clean = (v) => (typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f\u2028\u2029]/g, '?').slice(0, 300) : v);
export const logLine = (obj) => JSON.stringify({ at: new Date().toISOString(), ...obj }, (k, v) => (typeof v === 'bigint' ? v.toString() : clean(v)));
const defaultLog = (text) => process.stdout.write(`${text}\n`);

/**
 * After a settle error or timeout: was this authorization paid to payTo? Reads at the latest block:
 * authorizationState, then the AuthorizationUsed(payer, nonce) log in the last lookbackBlocks, then that
 * transaction's receipt must hold Transfer(payer -> payTo, amount) from USDC. A used nonce alone is not proof of
 * payment (the payer can spend the same nonce on another transfer). -> { status: paid|unused|used_elsewhere|unknown }
 */
export function chainSettlementProbe(pub, usdc, lookbackBlocks = 3_000n) {
  const authUsed = usdcAbi.find((x) => x.name === 'AuthorizationUsed');
  return async ({ payer, nonce, payTo, amount }) => {
    const used = await pub.readContract({ address: usdc, abi: usdcAbi, functionName: 'authorizationState', args: [payer, nonce] });
    if (!used) return { status: 'unused' };
    const head = await pub.getBlockNumber();
    const logs = await pub.getLogs({ address: usdc, event: authUsed, args: { authorizer: payer, nonce }, fromBlock: head > lookbackBlocks ? head - lookbackBlocks : 0n, toBlock: head });
    if (!logs.length) return { status: 'unknown', why: 'nonce used, AuthorizationUsed log not found (yet)' };
    for (const l of logs) {
      const rc = await pub.getTransactionReceipt({ hash: l.transactionHash });
      if (rc.status !== 'success') continue;
      const transfers = parseEventLogs({ abi: usdcAbi, eventName: 'Transfer', logs: rc.logs.filter((x) => same(x.address, usdc)) });
      if (transfers.some((e) => same(e.args.from, payer) && same(e.args.to, payTo) && e.args.value === BigInt(amount))) {
        return { status: 'paid', transaction: l.transactionHash };
      }
    }
    return { status: 'used_elsewhere' };
  };
}

const settleWithin = (p, ms) => new Promise((resolve) => {
  const t = setTimeout(() => resolve({ timedOut: true }), ms);
  p.then((value) => { clearTimeout(t); resolve({ value }); }, (error) => { clearTimeout(t); resolve({ error }); });
});

/** The request as the core server sees it, minus any payment header: used to build the standard 402. */
class UnpaidAdapter extends ExpressAdapter {
  getHeader(name) { return /^(payment-signature|x-payment)$/i.test(name) ? undefined : super.getHeader(name); }
  getAcceptHeader() { return 'application/json'; }
}

/** Per app instance (tests make several): holds, cached answers, failures, counters. */
export const heldSize = (app) => app.locals.payments.held.size;
export const paymentStats = (app) => ({ ...app.locals.payments.stats, held: app.locals.payments.held.size, cached: app.locals.payments.done.size });

/**
 * The express app. Everything chain- or payment-specific comes in through the arguments, so the tests can point it
 * at a vault inside a simulation (chainCtx), at a local facilitator (facilitator) and at a settlement probe that reads
 * the local facilitator's history (settlementProbe).
 */
export function createApp({
  network, vault, usdc, usdcDomain, price, maxTimeoutSeconds = 120, minBuy = 1n, tokens, facilitator, chainCtx,
  settlementProbe = async () => ({ status: 'unknown', why: 'no probe configured' }), limits: limitsIn = {}, log = defaultLog,
}) {
  checkMaxTimeout(maxTimeoutSeconds);
  const limits = { ...DEFAULT_LIMITS, ...limitsIn };
  const emit = (obj) => log(logLine(obj));
  const bySymbol = new Map(tokens.map((t) => [t.symbol.toLowerCase(), t]));
  const byAddress = new Map(tokens.map((t) => [getAddress(t.address), t]));
  const resolveToken = (q) => (typeof q !== 'string' ? undefined : isAddress(q) ? byAddress.get(getAddress(q)) : bySymbol.get(q.toLowerCase()));

  const accepts = [{
    scheme: 'exact',
    network,
    payTo: vault,
    price: { amount: price.toString(), asset: usdc, extra: { name: usdcDomain.name, version: usdcDomain.version, assetTransferMethod: 'eip3009' } },
    maxTimeoutSeconds,
  }];
  const symbols = tokens.map((t) => t.symbol);
  const routes = {
    'GET /preflight': {
      accepts,
      description: 'Pre-trade check before buying a tokenized stock on Base with USDC: GO only if US market hours, the Chainlink '
        + 'NAV feed age, the Aerodrome route, the B20 transfer policy and a probe swap pass AND the vault\'s own buy() simulates '
        + 'successfully from its agent at the same block (budget, cap, minimum, deviation are the vault\'s).',
      mimeType: 'application/json',
      extensions: declareDiscoveryExtension({
        input: { token: symbols[0], usd: '0.5' },
        inputSchema: {
          properties: {
            token: { type: 'string', enum: symbols, description: 'token symbol on the vault allowlist' },
            usd: { type: 'string', pattern: USD_RE.source, description: `USDC amount to buy, at least ${formatUsd(minBuy)}, at most 6 decimals` },
          },
          required: ['token', 'usd'],
        },
        output: {
          example: {
            verdict: 'NO_GO', marketVerdict: 'NO_GO', executableVerdict: 'GO',
            reasons: [{ code: 'MARKET_CLOSED', why: 'WEEKEND', newYork: '2026-12-12 Sat 11:00' }], warnings: [], flags: [],
          },
        },
      }),
    },
  };

  // ---------------------------------------------------------------- payment state
  const held = new Map(); // `${payer}:${nonce}` -> { until, ip, sig, token, usdIn, body?, verdict? }
  const done = new Map(); // same key -> { state: settled|unknown, receipt?, sig, token, usdIn, body, verdict, expires }
  const failures = new Map(); // `payer:0x..` | `ip:..` -> failed-settle times (ms)
  const windows = new Map(); // ip -> { start, unpaid, paid }
  const stats = { failedSettle: 0, settleUnknown: 0, settleRecovered: 0, settledLate: 0, replayed: 0, rateLimited: 0 };
  let inFlight = 0;

  const recentFailures = (id) => {
    const t = Date.now();
    const xs = (failures.get(id) ?? []).filter((x) => t - x < limits.failedSettleWindowSec * 1000);
    if (xs.length) failures.set(id, xs); else failures.delete(id);
    return xs;
  };
  const countFailure = (payer, ip) => {
    stats.failedSettle += 1;
    if (failures.size > 50_000) failures.clear();
    for (const id of [payer && `payer:${payer}`, ip && `ip:${ip}`].filter(Boolean)) failures.set(id, [...recentFailures(id), Date.now()]);
  };
  const throttled = (id) => recentFailures(id).length >= limits.failedSettle;

  const remember = (key, entry, state, receipt) => {
    if (!key || !entry?.body) return;
    if (!done.has(key) && done.size >= limits.maxDone) done.delete(done.keys().next().value);
    done.set(key, { state, receipt, sig: entry.sig, token: entry.token, usdIn: entry.usdIn, body: entry.body, verdict: entry.verdict, expires: nowSec() + limits.doneTtlSec });
  };

  // Hermes #2/#9: settlement through the facilitator, checked against the chain when the facilitator fails us.
  const guardedFacilitator = {
    getSupported: () => facilitator.getSupported(),
    verify: (payload, requirements) => facilitator.verify(payload, requirements),
    async settle(payload, requirements) {
      const a = payload?.payload?.authorization ?? {};
      const payer = isAddress(a.from ?? '') ? getAddress(a.from) : undefined;
      const key = payer ? `${payer}:${a.nonce}` : undefined;
      const entry = key ? held.get(key) : undefined;
      const call = Promise.resolve().then(() => facilitator.settle(payload, requirements));
      const out = await settleWithin(call, limits.settleTimeoutMs);
      if (out.value?.success) return out.value;
      let probe;
      try {
        probe = payer ? await settlementProbe({ payer, nonce: a.nonce, payTo: requirements.payTo, amount: requirements.amount }) : { status: 'unknown', why: 'no payer' };
      } catch (e) {
        probe = { status: 'unknown', why: chain.redact(e?.message ?? e) };
      }
      const note = {
        event: 'settle_unknown', payer, nonce: a.nonce, payTo: requirements.payTo, amount: requirements.amount, network: requirements.network,
        cause: out.timedOut ? 'timeout' : out.error ? 'error' : 'failed', facilitator: chain.redact(out.value?.errorReason ?? out.error?.message ?? ''),
        probe: probe.status, probeWhy: probe.why, transaction: probe.transaction,
      };
      if (probe.status === 'paid') {
        stats.settleRecovered += 1;
        emit({ ...note, resolved: 'paid: answer and receipt sent' });
        return { success: true, transaction: probe.transaction, network: requirements.network, payer };
      }
      if (probe.status === 'unused' && !out.timedOut) {
        countFailure(payer, entry?.ip); // settle failed and nothing moved: not charged
        emit({ ...note, event: 'settle_failed' });
        // A code for the buyer (standard 402); the facilitator's own text stays in the log.
        return { success: false, errorReason: 'settle_failed', transaction: '', network: requirements.network, payer };
      }
      stats.settleUnknown += 1;
      if (probe.status === 'used_elsewhere') {
        countFailure(payer, entry?.ip);
        emit({ ...note, resolved: 'nonce spent on another transfer: not paid to us' });
        return { success: false, errorReason: 'authorization_used_elsewhere', transaction: '', network: requirements.network, payer };
      }
      remember(key, entry, 'unknown'); // a retry with the same authorization asks the chain again
      if (out.timedOut) {
        call.then((v) => {
          const d = done.get(key);
          if (v?.success && d?.state === 'unknown') {
            Object.assign(d, { state: 'settled', receipt: encodePaymentResponseHeader(v) });
            stats.settledLate += 1;
            emit({ event: 'settle_late', payer, nonce: a.nonce, transaction: v.transaction });
          }
        }, () => {});
      }
      emit({ ...note, resolved: out.timedOut ? 'pending: retry with the same authorization' : 'unknown: retry with the same authorization' });
      throw new FacilitatorResponseError(out.timedOut
        ? 'SETTLEMENT_PENDING: retry with the same payment, do not pay again'
        : 'SETTLEMENT_UNKNOWN: retry with the same payment, do not pay again');
    },
  };
  const resourceServer = new x402ResourceServer(guardedFacilitator).register(network, new ExactEvmScheme());
  const httpServer = new x402HTTPResourceServer(resourceServer, routes);
  const { init } = prepareHttpServer(httpServer, undefined, true);
  const payment = paymentMiddlewareFromHTTPServer(httpServer, undefined, undefined, false); // initialized below, once

  /** Hermes #4: a guard refusal is the standard x402 402 (PAYMENT-REQUIRED header, no-store), with our error code. */
  async function standard402(req, res, error) {
    const r = await httpServer.processHTTPRequest({ adapter: new UnpaidAdapter(req), path: req.path, decodedPath: req.path, method: 'GET' });
    if (r.type !== 'payment-error') throw new Error(`guard 402: core server answered ${r.type}`);
    const required = decodePaymentRequiredHeader(r.response.headers['PAYMENT-REQUIRED']);
    res.locals.code = error;
    res.status(402).set({ ...r.response.headers, 'PAYMENT-REQUIRED': encodePaymentRequiredHeader({ ...required, error }), 'Cache-Control': 'no-store' }).json({ error });
  }
  const refuse = (res, status, code, retryAfter) => {
    res.locals.code = code;
    if (status === 429) stats.rateLimited += 1;
    if (retryAfter !== undefined) res.set('Retry-After', String(Math.max(1, Math.ceil(retryAfter))));
    res.status(status).set('Cache-Control', 'no-store').json({ error: code });
  };
  const replay = (res, d) => {
    stats.replayed += 1;
    Object.assign(res.locals, { verdict: d.verdict, replayed: true });
    res.status(200).set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store, private', 'PAYMENT-RESPONSE': d.receipt }).send(d.body);
  };

  // ---------------------------------------------------------------- middleware, in order
  const app = express();
  app.locals.payments = { held, done, stats };
  app.disable('x-powered-by');
  app.set('query parser', 'simple');
  // Behind Caddy on loopback: take the scheme from X-Forwarded-Proto (the 402's resource URL and the Bazaar listing
  // say https) and the client IP from X-Forwarded-For (rate limits). Only loopback is trusted; the server binds 127.0.0.1.
  app.set('trust proxy', 'loopback');

  // Hermes #7: one JSON line per request when it closes, parsed values only (never the raw query or any header).
  app.use((req, res, next) => {
    const t0 = Date.now();
    // This runs in a 'close' listener, outside Express's error handling: a throw here would end the process, so every
    // field is read defensively.
    res.on('close', () => {
      const input = res.locals.input;
      emit({
        event: 'request', method: req.method, path: KNOWN_PATHS.has(req.path) ? req.path : 'other', status: res.statusCode,
        ms: Date.now() - t0, aborted: res.writableFinished ? undefined : true, token: input?.token?.symbol ?? null,
        usd: typeof input?.usdIn === 'bigint' ? formatUsd(input.usdIn) : null, verdict: res.locals.verdict, replayed: res.locals.replayed, code: res.locals.code,
      });
    });
    next();
  });

  // Hermes #3/#13: limits before any payment work.
  app.use((req, res, next) => {
    const paid = !!req.get('payment-signature');
    const t = Date.now();
    let w = windows.get(req.ip);
    if (!w || t - w.start >= 60_000) {
      if (windows.size > 50_000) for (const [ip, x] of windows) if (t - x.start >= 60_000) windows.delete(ip);
      w = { start: t, unpaid: 0, paid: 0 };
      windows.set(req.ip, w);
    }
    const field = paid ? 'paid' : 'unpaid';
    if (w[field] >= (paid ? limits.paidPerMin : limits.unpaidPerMin)) return refuse(res, 429, 'RATE_LIMITED', (w.start + 60_000 - t) / 1000);
    w[field] += 1;
    if (paid) {
      if (throttled(`ip:${req.ip}`)) return refuse(res, 429, 'SETTLE_FAILURES', limits.failedSettleWindowSec);
      if (inFlight >= limits.verifyInFlight) return refuse(res, 429, 'BUSY', 2);
      inFlight += 1;
      res.on('close', () => { inFlight -= 1; });
    }
    return next();
  });

  // Hermes #15: a GET carries no body.
  app.use((req, res, next) => {
    if (['GET', 'HEAD'].includes(req.method) && (Number(req.get('content-length') ?? 0) > 0 || req.get('transfer-encoding'))) {
      res.set('Connection', 'close');
      return refuse(res, 413, 'BODY_NOT_ALLOWED');
    }
    return next();
  });

  app.get('/health', (req, res) => {
    const m = chain.marketStatus(nowSec());
    res.set('Cache-Control', 'no-store').json({
      ok: true, network, payTo: vault, asset: usdc, price: price.toString(), assetTransferMethod: 'eip3009', tokens: symbols, minUsd: formatUsd(minBuy),
      market: { open: m.open, why: m.why ?? null, newYork: m.newYork, note: 'free hint from the server clock; the paid verdict uses the block time and is charged when the market is closed too (NO_GO MARKET_CLOSED)' },
    });
  });

  // Only GET is sold. HEAD would be verified and settled with no body to show for it (Hermes T8), so it is refused too.
  app.all('/preflight', (req, res, next) => {
    res.set('Cache-Control', 'no-store'); // Hermes #14: no cache keeps a verdict
    if (req.method !== 'GET') {
      res.set('Allow', 'GET');
      return refuse(res, 405, 'METHOD_NOT_ALLOWED');
    }
    return next();
  });

  // Free input check before the payment middleware: a bad request is never asked to pay (Hermes #12: nor is an amount
  // the vault would refuse as below its minimum).
  app.get('/preflight', (req, res, next) => {
    const token = resolveToken(req.query.token);
    const usdIn = parseUsd(req.query.usd);
    if (!token || usdIn === null) {
      res.locals.code = 'BAD_INPUT';
      return res.status(400).json({ error: 'bad input', want: { token: symbols, usd: `USDC amount like 0.5 (at least ${formatUsd(minBuy)}, max 6 decimals)` } });
    }
    if (usdIn < minBuy) {
      res.locals.code = 'BELOW_MINIMUM';
      return res.status(400).json({ error: 'BELOW_MINIMUM', minUsd: formatUsd(minBuy) });
    }
    res.locals.input = { token, usdIn, usd: req.query.usd };
    return next();
  });

  app.get('/preflight', async (req, res, next) => {
    try {
      await init();
    } catch (e) {
      emit({ event: 'facilitator_unavailable', detail: chain.redact(e?.message ?? e) });
      return refuse(res, 502, 'FACILITATOR_UNAVAILABLE');
    }
    return next();
  });

  // Hermes #1/#2/#4: the authorization guard.
  app.get('/preflight', async (req, res, next) => {
    const header = req.get('payment-signature');
    if (!header) return next();
    let p;
    try {
      p = decodePaymentSignatureHeader(header);
    } catch {
      return next(); // malformed: the middleware answers the standard 402
    }
    const a = p?.payload?.authorization;
    if (!isAddress(a?.from ?? '')) return next(); // not an EIP-3009 payload: the middleware rejects it
    if (typeof a.nonce !== 'string' || !NONCE_RE.test(a.nonce)) return standard402(req, res, 'invalid_nonce');
    const payer = getAddress(a.from);
    const key = `${payer}:${a.nonce}`;
    const sig = String(p.payload.signature ?? '');
    const { token, usdIn } = res.locals.input;

    const d = done.get(key);
    if (d && d.expires <= nowSec()) done.delete(key);
    else if (d) {
      if (d.sig !== sig || d.token !== token.address || d.usdIn !== usdIn) return standard402(req, res, 'authorization_already_used');
      if (d.state === 'settled') return replay(res, d);
      let probe;
      try {
        probe = await settlementProbe({ payer, nonce: a.nonce, payTo: vault, amount: price.toString() });
      } catch (e) {
        probe = { status: 'unknown', why: chain.redact(e?.message ?? e) };
      }
      emit({ event: 'settle_unknown', payer, nonce: a.nonce, cause: 'retry', probe: probe.status, probeWhy: probe.why, transaction: probe.transaction });
      if (probe.status === 'paid') {
        Object.assign(d, { state: 'settled', receipt: encodePaymentResponseHeader({ success: true, transaction: probe.transaction, network, payer }) });
        return replay(res, d);
      }
      if (probe.status === 'unknown') return refuse(res, 503, 'SETTLEMENT_UNKNOWN', 15);
      if (probe.status === 'used_elsewhere') return standard402(req, res, 'authorization_used_elsewhere');
      done.delete(key); // unused: nothing was paid, so this authorization may pay now
    }

    if (held.has(key)) return refuse(res, 409, 'PAYMENT_IN_FLIGHT', 5);
    const t = nowSec();
    for (const [k, v] of held) if (!(v.until > t)) held.delete(k);
    if (held.size >= limits.maxHeld) return refuse(res, 429, 'HOLDS_FULL', 5);
    if (throttled(`payer:${payer}`)) return refuse(res, 429, 'SETTLE_FAILURES', limits.failedSettleWindowSec);
    const entry = { until: holdUntil(a.validBefore, t, maxTimeoutSeconds), ip: req.ip, sig, token: token.address, usdIn };
    held.set(key, entry);
    res.locals.hold = entry;
    res.on('finish', () => {
      if (res.statusCode === 200 && entry.body) remember(key, entry, 'settled', String(res.getHeader('payment-response') ?? ''));
    });
    res.on('close', () => { if (held.get(key) === entry) held.delete(key); });
    return next();
  });

  app.use(payment);

  app.get('/preflight', async (req, res) => {
    const { token, usdIn, usd } = res.locals.input;
    const r = await chain.preflight(chainCtx(), { vault, token: token.address, usdIn });
    res.locals.verdict = r.verdict;
    const body = { ...r, request: { token: token.symbol, tokenAddress: token.address, usd } };
    if (r.unavailable) {
      // >= 400: the middleware cancels settlement, so the buyer is not charged for a failed read.
      emit({ event: 'preflight_unavailable', code: r.reasons[0]?.code, detail: chain.redact(r.internal) });
      res.status(503).type('json').send(chain.toJson({ error: 'chain data unavailable, not charged; retry', ...body }));
      return;
    }
    // Hermes #5: the buyer left while the chain was read. Answer >= 400, so the middleware settles nothing.
    if (res.destroyed || req.socket?.destroyed) {
      res.locals.code = 'CLIENT_CLOSED';
      emit({ event: 'client_closed', token: token.symbol, usd: formatUsd(usdIn), verdict: r.verdict, settled: false });
      res.status(499).end();
      return;
    }
    const text = chain.toJson(body);
    if (res.locals.hold) Object.assign(res.locals.hold, { body: text, verdict: r.verdict });
    res.status(200).type('json').send(text);
  });

  // Anything thrown past the handlers: a code for the client, the redacted message for the log (Hermes #15, #16).
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    emit({ event: 'error', method: req.method, path: KNOWN_PATHS.has(req.path) ? req.path : 'other', detail: chain.redact(err?.message ?? err) });
    if (!res.headersSent) res.status(500).set('Cache-Control', 'no-store').json({ error: 'INTERNAL_ERROR' });
  });

  return app;
}

/** Hermes #15: the HTTP server with its timeouts and connection cap. */
export function serve(app, port, host) {
  const server = http.createServer(app);
  server.requestTimeout = SERVER_LIMITS.requestTimeout;
  server.headersTimeout = SERVER_LIMITS.headersTimeout;
  server.keepAliveTimeout = SERVER_LIMITS.keepAliveTimeout;
  server.maxConnections = SERVER_LIMITS.maxConnections;
  server.listen(port, host);
  return server;
}

// ------------------------------------------------------------------ config and startup

export function loadConfig(path) {
  const cfg = JSON.parse(readFileSync(path.startsWith('/') ? path : `${ROOT}${path}`, 'utf8'));
  for (const k of ['network', 'chainId', 'rpc', 'deployment', 'host', 'port', 'priceUsd', 'facilitator']) {
    if (cfg[k] === undefined) throw new Error(`config ${path}: ${k} missing`);
  }
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) throw new Error(`config ${path}: port ${cfg.port} invalid`);
  if (FORBIDDEN_PORTS.includes(cfg.port)) throw new Error(`config ${path}: port ${cfg.port} is reserved for another service (never ${FORBIDDEN_PORTS.join(' or ')})`);
  if (!NATIVE_USDC[cfg.chainId]) throw new Error(`config ${path}: no native USDC pinned for chain ${cfg.chainId}`);
  priceUnits(cfg.priceUsd);
  try {
    cfg.maxTimeoutSeconds = checkMaxTimeout(cfg.maxTimeoutSeconds ?? 120);
  } catch (e) {
    throw new Error(`config ${path}: ${e.message}`);
  }
  return cfg;
}

/** The vault address from deploy.mjs's record. payTo is never typed in by hand. */
export function vaultFromDeployment(cfg) {
  const path = cfg.deployment.startsWith('/') ? cfg.deployment : `${ROOT}${cfg.deployment}`;
  if (!existsSync(path)) throw new Error(`${cfg.deployment} nggak ada: vault belum dideploy di ${cfg.network}`);
  const rec = JSON.parse(readFileSync(path, 'utf8'));
  if (rec.chainId !== cfg.chainId || !isAddress(rec.address ?? '')) throw new Error(`${cfg.deployment}: chainId or address does not match the server config`);
  return getAddress(rec.address);
}

/**
 * A CDP credential: from the process environment when set (the systemd unit loads a root-only EnvironmentFile, so the
 * unprivileged service user never reads the project's env files), else from the config's env file.
 */
function credential(f, name) {
  const v = process.env[name];
  if (typeof v === 'string' && v.trim()) return v.includes('-----BEGIN') ? v.trim().replaceAll('\\n', '\n') : v.trim();
  return chain.readSecret({ envFile: f.envFile, name });
}

export function facilitatorFrom(f) {
  if (f.kind === 'cdp') {
    // Read here, handed to the CDP helper only; it signs short-lived JWTs per request.
    const id = credential(f, f.keyIdVar);
    const secret = credential(f, f.secretVar);
    return new HTTPFacilitatorClient(createFacilitatorConfig(id, secret));
  }
  if (f.kind === 'url') return new HTTPFacilitatorClient({ url: f.url });
  throw new Error(`facilitator kind ${f.kind} unknown (cdp | url)`);
}

/** Facilitator lists x402 v2 "exact" on the network. */
export async function facilitatorSupports(facilitator, network) {
  const s = await facilitator.getSupported();
  const kinds = (s.kinds ?? []).filter((k) => k.network === network);
  return { ok: kinds.some((k) => k.scheme === 'exact' && k.x402Version === 2), kinds: kinds.map((k) => `v${k.x402Version} ${k.scheme}`) };
}

/** Everything the app needs from chain, checked: vault readable, vault.usdc() == native USDC, USDC domain, symbols. */
export async function chainSetup(cfg, vault) {
  const pub = chain.client(cfg.rpc, cfg.chainId);
  const ctx = chain.context(pub);
  const params = await chain.vaultParams(ctx, vault);
  const usdc = NATIVE_USDC[cfg.chainId];
  if (getAddress(params.usdc) !== getAddress(usdc)) throw new Error(`vault.usdc() ${params.usdc} is not native USDC ${usdc}`);
  const read = (address, functionName) => pub.readContract({ address, abi: erc20Meta, functionName, blockNumber: ctx.block });
  const [name, version, ...syms] = await Promise.all([
    read(usdc, 'name'), read(usdc, 'version'), ...params.routes.map((r) => read(r.token, 'symbol').catch(() => r.token)),
  ]);
  const tokens = params.routes.map((r, i) => ({ symbol: syms[i], address: r.token }));
  return { pub, usdc, usdcDomain: { name, version }, tokens, minBuy: params.limits.minBuy };
}

function portFree(host, port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

async function start(configPath) {
  const cfg = loadConfig(configPath);
  if (!(await portFree(cfg.host, cfg.port))) throw new Error(`port ${cfg.port} on ${cfg.host} is already in use`);
  const network = `eip155:${cfg.chainId}`;
  const vault = vaultFromDeployment(cfg);
  const setup = await chainSetup(cfg, vault);
  const facilitator = facilitatorFrom(cfg.facilitator);
  const sup = await facilitatorSupports(facilitator, network);
  if (!sup.ok) throw new Error(`facilitator does not list x402 v2 exact on ${network} (has: ${sup.kinds.join(', ') || 'nothing'})`);
  const app = createApp({
    network, vault, usdc: setup.usdc, usdcDomain: setup.usdcDomain, price: priceUnits(cfg.priceUsd), maxTimeoutSeconds: cfg.maxTimeoutSeconds,
    minBuy: setup.minBuy, tokens: setup.tokens, facilitator, chainCtx: () => chain.context(setup.pub),
    settlementProbe: chainSettlementProbe(setup.pub, setup.usdc),
  });
  const server = serve(app, cfg.port, cfg.host);
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `port ${cfg.port} on ${cfg.host} is already in use; nothing started` : `listen failed: ${chain.redact(e.message)}`);
    process.exit(1);
  });
  server.on('listening', () => {
    console.log(`preflight on http://${cfg.host}:${cfg.port} | ${network} | payTo vault ${vault} | price ${cfg.priceUsd} USDC (eip3009) | min ${formatUsd(setup.minBuy)} | tokens ${setup.tokens.map((t) => t.symbol).join(' ')} | facilitator ${cfg.facilitator.kind}`);
  });
}

async function check(configPath) {
  const rows = [];
  // Every detail goes through redact: library errors name the RPC URL, whose host, path or query can hold a key.
  const row = (status, what, detail = '') => { rows.push(status); console.log(`${status} ${what}${detail ? ` | ${chain.redact(detail).replace(/\s+/g, ' ').slice(0, 300)}` : ''}`); };
  let cfg;
  try {
    cfg = loadConfig(configPath);
    row('PASS', 'config', `${configPath}: port ${cfg.port} (not ${FORBIDDEN_PORTS.join('/')}), price ${cfg.priceUsd} USDC, maxTimeoutSeconds ${cfg.maxTimeoutSeconds}`);
  } catch (e) {
    row('FAIL', 'config', e.message);
    return 1;
  }
  const network = `eip155:${cfg.chainId}`;
  row((await portFree(cfg.host, cfg.port)) ? 'PASS' : 'FAIL', `port ${cfg.port} on ${cfg.host} free`);
  const pub = chain.client(cfg.rpc, cfg.chainId);
  try {
    const id = await pub.getChainId();
    row(id === cfg.chainId ? 'PASS' : 'FAIL', 'RPC chainId', `${id} (config ${cfg.chainId})`);
    const usdc = NATIVE_USDC[cfg.chainId];
    const [name, version] = await Promise.all(['name', 'version'].map((f) => pub.readContract({ address: usdc, abi: erc20Meta, functionName: f })));
    row('PASS', 'native USDC EIP-712 domain (read on chain)', `${usdc} "${name}" v${version}`);
  } catch (e) {
    row('FAIL', 'RPC', e.message);
  }
  try {
    const vault = vaultFromDeployment(cfg);
    const setup = await chainSetup(cfg, vault);
    row('PASS', 'payTo = vault from the deploy record', `${vault}, usdc() native, min ${formatUsd(setup.minBuy)}, tokens ${setup.tokens.map((t) => t.symbol).join(' ')}`);
  } catch (e) {
    row('FAIL', 'payTo = vault from the deploy record', e.message);
  }
  try {
    const sup = await facilitatorSupports(facilitatorFrom(cfg.facilitator), network);
    row(sup.ok ? 'PASS' : 'FAIL', `facilitator (${cfg.facilitator.kind}) /supported lists x402 v2 exact on ${network}`, sup.kinds.join(', ') || 'none');
  } catch (e) {
    row('FAIL', `facilitator (${cfg.facilitator.kind}) /supported`, (e.message ?? String(e)).slice(0, 200));
  }
  const fails = rows.filter((s) => s === 'FAIL').length;
  console.log(`\n${fails ? `NOT READY: ${fails} FAIL` : 'READY'} | nothing was started or sent`);
  return fails ? 1 : 0;
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const [cmd, arg] = process.argv.slice(2);
  const run = cmd === 'check' ? check(arg ?? 'config/server.base.json') : start(cmd ?? 'config/server.base.json').then(() => 0);
  run.then((code) => { if (code) process.exit(code); }).catch((e) => {
    console.error(`server not started: ${chain.redact(e.message)}`);
    process.exit(1);
  });
}
