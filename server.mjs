// server.mjs (T6, hardened after the Hermes server audits of 9 Dec 2026, rounds 1 and 2): paid GET /preflight over
// x402. The verdict comes from lib/chain.mjs; payment goes to the vault.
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
// limits (429). A chain read that fails or takes too long answers 503 (never GO) and is not settled. NO_GO is a paid
// answer, including MARKET_CLOSED; /health shows the market state for free (README). A paid answer is never
// conditional: no ETag, and If-None-Match / If-Modified-Since are dropped, since a 304 has no body but would be settled.
//
// The verdict (lib/chain.mjs, Paket 3): `verdict` (alias `marketVerdict`) and `reasons` are the market's: hours, feed
// age, blackout, route, B20 policy, the probe swap. The vault's own buy, vault.buy(token, usd) simulated from its agent
// at the same block (its budget, cap and minimum), is a separate agentVerdict { verdict, reasons, needsInflow }: the
// buyer pays for the market, not for the vault's wallet. agent.mjs buys only when both are GO. Time is the block's,
// never the request's. Responses carry stable codes only; the redacted detail of a failed read goes to the log, never
// to the buyer. A market NO_GO also carries retryAfterSec + retryAdvice (advisory, from the block time, over the
// reasons a wait can fix), and every answer with a probe fill carries premium (DEX vs NAV feed per UI share). A 503
// with a hint sets the Retry-After header to it.
//
// One EIP-3009 authorization (payer, nonce) buys one answer:
//   - nonce must be 32 bytes of lowercase hex, else the standard 402 (PAYMENT-REQUIRED) before the facilitator.
//   - while a request carries it, the authorization is held until min(validBefore, now + maxTimeoutSeconds + 30). The
//     hold stays while its settlement runs, even if the buyer has gone; otherwise it goes when the response closes. A
//     second request with it gets 409 + Retry-After (the time its first request can still take).
//   - the answer is cached the moment settlement succeeds (before it is written to the buyer), for limits.doneTtlSec,
//     bound to the same signature, token and canonical amount ("0.50" = "0.5"): a retry gets the same body and
//     receipt with no new verify or settle; the same authorization for another request gets the standard 402. With a
//     state directory the cache is also a JSON file (atomic writes), so a restart keeps the paid answers.
//   - the buyer leaving before the answer is computed (socket closed) -> 499, nothing settled; leaving during
//     settlement -> the settlement finishes and the answer waits in the cache for the retry.
//   - settle error or timeout -> the chain is asked: authorizationState(payer, nonce) at the latest block, then the
//     AuthorizationUsed log and a Transfer(payer -> payTo, price) in the same transaction. Paid -> the answer + receipt.
//     Nonce spent on another transfer -> 402 authorization_used_elsewhere. Nonce unused -> 402 only once it can never
//     be used: validBefore has passed at the latest block (authorization_expired), or the settle transaction is mined
//     and reverted (settle_failed). Until then 502 SETTLEMENT_PENDING, and 502 SETTLEMENT_UNKNOWN when the chain is
//     unreadable: both mean "retry with the same authorization, do not pay again". All logged for reconciliation.
// Limits, before any payment work: per IP limits.unpaidPerMin requests a minute without payment and limits.paidPerMin
// with one; paid requests in flight: limits.verifyInFlightPerIp per IP and limits.verifyInFlight in all, a slot lasting
// until the request has closed and its settlement (if any) has ended; a payer or IP with limits.failedSettle failed
// settlements in limits.failedSettleWindowSec gets 429. Only on-chain failures count (settle transaction reverted,
// nonce spent elsewhere): facilitator errors and timeouts are logged as facilitator_unhealthy and count against no one.
// Every 429 and 409 has Retry-After. The per-IP maps are bounded and drop their oldest entries first.
//
// Time bounds: facilitator /verify and /supported 5 s (HTTP client timeout and our own), a verify is abandoned as soon
// as the buyer goes; the chain read limits.handlerTimeoutMs (then 503, not charged); settle limits.settleTimeoutMs on a
// client of its own (a settle cut short cannot tell paid from unpaid, so it is not cut at 5 s; the chain decides
// after it); the settlement probe limits.probeTimeoutMs. Connections: SERVER_LIMITS below; behind Caddy they bound
// Caddy's pool to this process, and the systemd unit raises LimitNOFILE above maxConnections.
//
// Keys: the CDP API key id and secret come from the environment (systemd EnvironmentFile) or else the env file
// (lib/chain.mjs readSecret), inside this process, and go only into the facilitator's auth headers. Nothing here
// prints or logs them; the request log is one JSON line of parsed values, never headers or the raw query. The answer
// cache keeps a hash of each payment signature, never the signature.
// The vault agent's key (T10, config "agent": { keyVar, address, envFile? }) comes the same way. It becomes a viem
// account at start (which never exposes the key), must derive the configured address and equal vault.agent(), and is
// then deleted from process.env: no child process, library or env dump here sees it again (/proc/<pid>/environ still
// holds the start-up copy, readable by root and the service's own user only). AGENT_PRIVATE_KEY is deleted even when
// the config has no agent. Only the address is ever printed. Nothing in this server signs with it yet.
// Ports 4199 and 20128 belong to other services on this machine and are refused.
//
// GET /verify.json (T8, lib/verify.mjs): the public verifier, free (no x402: it is not a payment route). Where the
// vault's USDC came from (x402 revenue, builder seed, other) and went (reserve, opex, buys, with fundedBy), read from
// cfg.rpc and checked against cfg.crossRpc (another provider). The per-IP limits apply. One report is computed at a
// time for all clients (not per IP: a new IP neither starts a scan nor skips the cache) and kept limits.verifyCacheMs
// (60 s); a failed or slow read of the primary (limits.reportTimeoutMs) answers 503 with a fixed message, logs the
// redacted detail and is not kept. A cross provider that cannot be read gives a 200 report with status UNVERIFIED.
// At most limits.verifyMaxWaiting (100) requests wait for a computation; more get 503 VERIFY_BUSY at once.
// x402 revenue in the report: EIP-3009 transfers sent by cfg.facilitatorSigners (CDP /supported signers) or whose
// hash this server settled (its answer cache: the last limits.doneTtlSec only). Without crossRpc the route answers 503.
//
// GET /dashboard (HTML) and /dashboard.json (Paket 2, lib/dashboard.mjs): free, after the same per-IP limits. Built from
// the cached /verify.json report (the same cache and single computation: no chain read of its own) and the agent
// timeline export state/dashboard-<chainId>.json (dashboard-export.mjs; the agent's own files are root-only and never
// read here). Rebuilt only when the report changes. The HTML has no script (Content-Security-Policy default-src 'none');
// a missing or unreadable timeline gives a dashboard without it, never a path or an error text.
//
// IPv4 only: the CDP key's IP allowlist holds this VPS's IPv4 address alone. Node 22 resolves "verbatim" and reached
// api.cdp.coinbase.com over IPv6, which CDP answered with 401. Every lookup in this process prefers IPv4, and the
// 250 ms happy-eyeballs fallback to IPv6 is off, since an IPv6 connection would only be refused. The npm scripts
// and the systemd unit also pass NODE_OPTIONS=--dns-result-order=ipv4first.
import { readFileSync, existsSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import http from 'node:http';
import dns from 'node:dns';
import net from 'node:net';
import express from 'express';
import { ExpressAdapter, paymentMiddlewareFromHTTPServer, x402ResourceServer } from '@x402/express';
import {
  FacilitatorResponseError, FacilitatorTimeoutError, HTTPFacilitatorClient, prepareHttpServer, x402HTTPResourceServer,
} from '@x402/core/server';
import {
  decodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader,
} from '@x402/core/http';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { declareDiscoveryExtension } from '@x402/extensions/bazaar';
import { createFacilitatorConfig } from '@coinbase/x402';
import { getAddress, isAddress, parseAbi, parseEventLogs } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import * as chain from './lib/chain.mjs';
import { createVerifier, clientIo, providerLabel, settledTxs } from './lib/verify.mjs';
import { buildDashboard, renderHtml, readTimelineFile, DASHBOARD_CSP } from './lib/dashboard.mjs';

dns.setDefaultResultOrder('ipv4first');
net.setDefaultAutoSelectFamily(false);

const ROOT = new URL('.', import.meta.url).pathname;
export const NATIVE_USDC = { 8453: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 84532: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' };
export const FORBIDDEN_PORTS = [4199, 20128];
export const NONCE_RE = /^0x[0-9a-f]{64}$/;
export const DEFAULT_LIMITS = Object.freeze({
  unpaidPerMin: 60, paidPerMin: 10, verifyInFlight: 20, verifyInFlightPerIp: 4, maxDone: 10_000, doneTtlSec: 600,
  maxWindows: 100_000, maxFailureIds: 100_000, failedSettle: 3, failedSettleWindowSec: 600,
  verifyTimeoutMs: 5_000, handlerTimeoutMs: 15_000, settleTimeoutMs: 15_000, probeTimeoutMs: 5_000,
  verifyCacheMs: 60_000, reportTimeoutMs: 30_000, verifyMaxWaiting: 100, // GET /verify.json (T8, Hermes T8 F17)
});
/** The facilitator HTTP client's own timeout for /verify and /supported (Hermes r2 #4). */
export const FACILITATOR_TIMEOUT_MS = 5_000;
export const SERVER_LIMITS = Object.freeze({ requestTimeout: 10_000, headersTimeout: 5_000, keepAliveTimeout: 5_000, maxConnections: 1_024 });
export const STATE_FILE = 'answers.json';
export const AGENT_KEY_VAR = 'AGENT_PRIVATE_KEY';
const STATE_VERSION = 1;
const PENDING = 'SETTLEMENT_PENDING: retry with the same payment, do not pay again';
const UNKNOWN = 'SETTLEMENT_UNKNOWN: retry with the same payment, do not pay again';
const MAX_USD = 1_000_000n * 1_000_000n; // $1M: a sanity bound on the simulated swap, not a product limit
const USD_RE = /^\d{1,7}(\.\d{1,6})?$/;
const KEY_RE = /^0x[0-9a-fA-F]{40}:0x[0-9a-f]{64}$/;
const KNOWN_PATHS = new Set(['/preflight', '/health', '/verify.json', '/dashboard', '/dashboard.json']);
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

/** p's outcome as { value } or { error }, or { timedOut } after ms, or { aborted } when signal fires first. Never rejects. */
function race(p, ms, signal) {
  return new Promise((resolve) => {
    let timer;
    const onAbort = () => finish({ aborted: true });
    const finish = (r) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(r); };
    timer = setTimeout(() => finish({ timedOut: true }), ms);
    if (signal?.aborted) { finish({ aborted: true }); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(p).then((value) => finish({ value }), (error) => finish({ error }));
  });
}

/** Map in age order: setting a key moves it to the end, and the oldest entries go first once over cap (Hermes r2 #6). */
function bump(map, key, value, cap) {
  map.delete(key);
  map.set(key, value);
  while (map.size > cap) map.delete(map.keys().next().value);
}

/**
 * After a settle error or timeout: was this authorization paid to payTo? Reads at the latest block:
 * authorizationState, then the AuthorizationUsed(payer, nonce) log in the last lookbackBlocks, then that transaction's
 * receipt must hold Transfer(payer -> payTo, amount) from USDC. A used nonce alone is not proof of payment (the payer
 * can spend the same nonce on another transfer). An unused nonce is final only when it can never be used: validBefore
 * reached at that block, or the given settle transaction mined and reverted.
 * -> { status: paid | unused (final?) | used_elsewhere | unknown }
 */
export function chainSettlementProbe(pub, usdc, lookbackBlocks = 3_000n) {
  const authUsed = usdcAbi.find((x) => x.name === 'AuthorizationUsed');
  return async ({ payer, nonce, payTo, amount, validBefore, transaction }) => {
    const blk = await pub.getBlock({ blockTag: 'latest' });
    const used = await pub.readContract({ address: usdc, abi: usdcAbi, functionName: 'authorizationState', args: [payer, nonce], blockNumber: blk.number });
    if (!used) {
      const vb = Number(validBefore);
      if (Number.isFinite(vb) && Number(blk.timestamp) >= vb) return { status: 'unused', final: true, why: 'expired' };
      if (transaction) {
        const rc = await pub.getTransactionReceipt({ hash: transaction }).catch(() => null);
        if (rc?.status === 'reverted') return { status: 'unused', final: true, why: 'reverted', transaction };
      }
      return { status: 'unused', final: false, why: 'not on chain (yet)' };
    }
    const head = blk.number;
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

/** The request as the core server sees it, minus any payment header: used to build the standard 402. */
class UnpaidAdapter extends ExpressAdapter {
  getHeader(name) { return /^(payment-signature|x-payment)$/i.test(name) ? undefined : super.getHeader(name); }
  getAcceptHeader() { return 'application/json'; }
}

/** Per app instance (tests make several): holds, cached answers, counters. */
export const heldSize = (app) => app.locals.payments.held.size;
export const paymentStats = (app) => {
  const p = app.locals.payments;
  return { ...p.stats, held: p.held.size, cached: p.done.size, inFlight: p.inFlight(), ipsInFlight: p.ipInFlight.size, windows: p.windows.size, failureIds: p.failures.size };
};

/**
 * The express app. Everything chain- or payment-specific comes in through the arguments, so the tests can point it
 * at a vault inside a simulation (chainCtx), at a local facilitator (facilitator, settleFacilitator), at a settlement
 * probe that reads the local facilitator's history (settlementProbe) and at a state file in a temp directory.
 */
export function createApp({
  network, vault, usdc, usdcDomain, price, maxTimeoutSeconds = 120, minBuy = 1n, tokens, facilitator, settleFacilitator = facilitator, chainCtx,
  settlementProbe = async () => ({ status: 'unknown', why: 'no probe configured' }), statePath = null, limits: limitsIn = {}, log = defaultLog,
  verifyReport = null, agentTimeline = () => null,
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
      description: 'Pre-trade check before buying a tokenized stock on Base with USDC: verdict GO only if US market hours, the '
        + 'Chainlink NAV feed age, the Aerodrome route, the B20 transfer policy and a probe swap of your amount pass. The vault\'s '
        + 'own buy() simulated from its agent (its budget, cap and minimum, not yours) is reported apart, in agentVerdict.',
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
            verdict: 'NO_GO', marketVerdict: 'NO_GO', executableVerdict: 'NO_GO',
            agentVerdict: { verdict: 'NO_GO', reasons: [{ code: 'ExceedsBudget' }], needsInflow: true },
            reasons: [{ code: 'MARKET_CLOSED', why: 'WEEKEND', newYork: '2026-12-12 Sat 11:00' }], warnings: [], flags: [],
            retryAfterSec: 167400, retryAdvice: { advisory: true, byReason: { MARKET_CLOSED: 167400 } },
            premium: { pricePerShareDex: '101.010101', pricePerShareFeed: '100.000000', premiumBps: 101, premiumUsdPerShare: '1.010101', premiumUsdForOrder: '0.005000' },
          },
        },
      }),
    },
  };

  // ---------------------------------------------------------------- payment state
  // held: `${payer}:${nonce}` -> { until, started, ip, sigHash, token, usd, validBefore, ac, release, closed, settling,
  //        settleStarted?, body?, verdict? }
  // done: same key -> { state: settled|pending|unknown, receipt?, sigHash, token, usd, body, verdict, expires, validBefore, tx? }
  const held = new Map();
  const done = new Map();
  const failures = new Map(); // `payer:0x..` | `ip:..` -> failed-settle times (ms), oldest id first
  const windows = new Map(); // ip -> { start, unpaid, paid }, oldest window first
  const ipInFlight = new Map(); // ip -> paid requests in flight
  const stats = {
    failedSettle: 0, facilitatorErrors: 0, settleUnknown: 0, settleRecovered: 0, settledLate: 0, replayed: 0, rateLimited: 0,
    verifyAbandoned: 0, stateLoaded: 0, stateWrites: 0,
  };
  let inFlight = 0;

  const recentFailures = (id) => {
    const t = Date.now();
    const xs = (failures.get(id) ?? []).filter((x) => t - x < limits.failedSettleWindowSec * 1000);
    if (!xs.length) failures.delete(id);
    return xs;
  };
  // Hermes r2 #7: only failures on chain that the payer caused (settle transaction reverted, nonce spent elsewhere).
  const countFailure = (payer, ip) => {
    stats.failedSettle += 1;
    for (const id of [payer && `payer:${payer}`, ip && `ip:${ip}`].filter(Boolean)) bump(failures, id, [...recentFailures(id), Date.now()], limits.maxFailureIds);
  };
  const throttled = (id) => recentFailures(id).length >= limits.failedSettle;

  // Hermes r2 #6: per-IP windows in start order; expired ones are at the front and go first, the oldest go over cap.
  const windowOf = (ip, t) => {
    const w = windows.get(ip);
    if (w && t - w.start < 60_000) return w;
    const fresh = { start: t, unpaid: 0, paid: 0 };
    bump(windows, ip, fresh, limits.maxWindows);
    for (const [k, x] of windows) {
      if (t - x.start < 60_000) break;
      windows.delete(k);
    }
    return fresh;
  };

  const getDone = (key) => {
    const d = done.get(key);
    if (d && d.expires <= nowSec()) {
      done.delete(key);
      return undefined;
    }
    return d;
  };
  const remember = (key, entry, state, extra = {}) => {
    if (!key || !entry?.body) return undefined;
    const d = {
      state, sigHash: entry.sigHash, token: entry.token, usd: entry.usd, body: entry.body, verdict: entry.verdict,
      expires: nowSec() + limits.doneTtlSec, validBefore: entry.validBefore, ...extra,
    };
    bump(done, key, d, limits.maxDone);
    return d;
  };

  // Hermes r2 #8: the answer cache survives a restart. One JSON file, written whole: temp file, fsync, rename.
  let writeChain = Promise.resolve();
  let queued = null;
  const writeState = async () => {
    const t = nowSec();
    const entries = [...done].filter(([, d]) => d.expires > t);
    const tmp = `${statePath}.tmp`;
    await unlink(tmp).catch(() => {});
    const fh = await open(tmp, 'w', 0o600);
    try {
      await fh.writeFile(JSON.stringify({ version: STATE_VERSION, entries }));
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, statePath);
    stats.stateWrites += 1;
  };
  /** One write at a time; calls while one is queued share it. Never throws: a failed write is logged. */
  const persist = () => {
    if (!statePath) return Promise.resolve();
    if (queued) return queued;
    queued = writeChain.then(() => { queued = null; return writeState(); })
      .catch((e) => emit({ event: 'state_write_failed', detail: chain.redact(e?.message ?? e) }));
    writeChain = queued;
    return queued;
  };
  if (statePath && existsSync(statePath)) {
    try {
      const j = JSON.parse(readFileSync(statePath, 'utf8'));
      if (j?.version !== STATE_VERSION || !Array.isArray(j.entries)) throw new Error('not a state file of this version');
      const t = nowSec();
      for (const [key, d] of j.entries) {
        if (typeof key !== 'string' || !KEY_RE.test(key) || !['settled', 'pending', 'unknown'].includes(d?.state) || typeof d.body !== 'string' || !(d.expires > t)) continue;
        bump(done, key, {
          state: d.state, receipt: typeof d.receipt === 'string' ? d.receipt : undefined, sigHash: String(d.sigHash), token: String(d.token),
          usd: String(d.usd), body: d.body, verdict: d.verdict ?? null, expires: d.expires, validBefore: d.validBefore ?? null, tx: d.tx || undefined,
        }, limits.maxDone);
        stats.stateLoaded += 1;
      }
    } catch (e) {
      emit({ event: 'state_load_failed', detail: chain.redact(e?.message ?? e) });
    }
  }
  if (statePath) persist(); // also shows at start that the directory is writable

  const keyOf = (payload) => {
    const a = payload?.payload?.authorization ?? {};
    const payer = isAddress(a.from ?? '') ? getAddress(a.from) : undefined;
    return { a, payer, key: payer ? `${payer}:${a.nonce}` : undefined };
  };
  const probeWithin = async (args) => {
    const r = await race(Promise.resolve().then(() => settlementProbe(args)), limits.probeTimeoutMs);
    if ('value' in r) return r.value;
    return { status: 'unknown', why: r.timedOut ? 'probe timed out' : chain.redact(r.error?.message ?? r.error) };
  };
  const isTimeout = (e) => e instanceof FacilitatorTimeoutError;
  const unhealthy = (op, cause, error) => {
    stats.facilitatorErrors += 1;
    emit({ event: 'facilitator_unhealthy', op, cause, detail: chain.redact(error?.message ?? error ?? '') });
  };
  const rememberSettled = async (key, entry, receipt) => {
    if (remember(key, entry, 'settled', { receipt })) await persist();
  };

  // Hermes #2/#9, r2 #1-#4, #7: the facilitator, bounded in time, with settlement checked against the chain when the
  // facilitator fails us.
  const guardedFacilitator = {
    getSupported: () => facilitator.getSupported(),
    async verify(payload, requirements) {
      const { payer, a, key } = keyOf(payload);
      const entry = key ? held.get(key) : undefined;
      const r = await race(Promise.resolve().then(() => facilitator.verify(payload, requirements)), limits.verifyTimeoutMs, entry?.ac.signal);
      if ('value' in r) return r.value;
      if (r.aborted) {
        stats.verifyAbandoned += 1;
        emit({ event: 'verify_abandoned', payer, nonce: a.nonce });
        throw new FacilitatorResponseError('CLIENT_CLOSED');
      }
      if (r.error?.name === 'VerifyError') throw r.error; // the facilitator says the payment is invalid: the core answers 402
      const timedOut = !!r.timedOut || isTimeout(r.error);
      unhealthy('verify', timedOut ? 'timeout' : 'error', r.error);
      throw new FacilitatorResponseError(timedOut ? 'FACILITATOR_TIMEOUT: not charged, retry' : 'FACILITATOR_UNAVAILABLE: not charged, retry');
    },
    async settle(payload, requirements) {
      const { a, payer, key } = keyOf(payload);
      const entry = key ? held.get(key) : undefined;
      const call = Promise.resolve().then(() => settleFacilitator.settle(payload, requirements));
      if (entry) {
        // Hermes r2 #2: the hold and the request's in-flight slot last while the facilitator call runs, even after the
        // buyer has gone, so a retry meanwhile gets 409, never a second verify. At most settleTimeoutMs + 5 s.
        Object.assign(entry, { settling: true, settleStarted: Date.now() });
        race(call, limits.settleTimeoutMs + 5_000).then(() => {
          entry.settling = false;
          if (held.get(key) === entry) held.delete(key);
          if (entry.closed) entry.release?.();
        });
      }
      const out = await race(call, limits.settleTimeoutMs);
      if (out.value?.success) {
        await rememberSettled(key, entry, encodePaymentResponseHeader(out.value)); // Hermes r2 #1: cached before it is sent
        return out.value;
      }
      const timedOut = !!out.timedOut || isTimeout(out.error);
      const tx = typeof out.value?.transaction === 'string' && out.value.transaction ? out.value.transaction : undefined;
      if (!out.value) unhealthy('settle', timedOut ? 'timeout' : 'error', out.error); // r2 #7: never the payer's doing
      const probe = payer
        ? await probeWithin({ payer, nonce: a.nonce, payTo: requirements.payTo, amount: requirements.amount, validBefore: a.validBefore, transaction: tx })
        : { status: 'unknown', why: 'no payer' };
      const note = {
        event: 'settle_unknown', payer, nonce: a.nonce, payTo: requirements.payTo, amount: requirements.amount, network: requirements.network,
        cause: timedOut ? 'timeout' : out.error ? 'error' : 'failed', facilitator: chain.redact(out.value?.errorReason ?? out.error?.message ?? ''),
        probe: probe.status, probeWhy: probe.why, transaction: probe.transaction ?? tx,
      };
      const fail = (errorReason, transaction = '') => ({ success: false, errorReason, transaction, network: requirements.network, payer });
      if (probe.status === 'paid') {
        stats.settleRecovered += 1;
        const value = { success: true, transaction: probe.transaction, network: requirements.network, payer };
        await rememberSettled(key, entry, encodePaymentResponseHeader(value));
        emit({ ...note, resolved: 'paid: answer and receipt sent' });
        return value;
      }
      if (probe.status === 'used_elsewhere') {
        countFailure(payer, entry?.ip);
        emit({ ...note, resolved: 'nonce spent on another transfer: not paid to us' });
        return fail('authorization_used_elsewhere');
      }
      if (probe.status === 'unused' && probe.final) {
        if (probe.why === 'reverted') countFailure(payer, entry?.ip);
        emit({ ...note, event: 'settle_failed', resolved: `not charged: ${probe.why}` });
        // A code for the buyer (standard 402); the facilitator's own text stays in the log.
        return fail(probe.why === 'expired' ? 'authorization_expired' : 'settle_failed', probe.transaction); // the reverted tx, when there is one
      }
      // Hermes r2 #3: not on chain as far as we can see, but the authorization can still be used (the facilitator may
      // have broadcast it). A 402 would make the buyer sign a second payment, so: pending, retry the same one.
      stats.settleUnknown += 1;
      const state = probe.status === 'unused' ? 'pending' : 'unknown';
      remember(key, entry, state, { tx });
      await persist();
      call.then((v) => {
        const d = done.get(key);
        if (!d || d.state === 'settled') return;
        if (v?.success) {
          Object.assign(d, { state: 'settled', receipt: encodePaymentResponseHeader(v) });
          stats.settledLate += 1;
          emit({ event: 'settle_late', payer, nonce: a.nonce, transaction: v.transaction });
          persist();
        } else if (typeof v?.transaction === 'string' && v.transaction) {
          d.tx = v.transaction; // lets the next probe see a reverted settle transaction
          persist();
        }
      }, () => {});
      emit({ ...note, resolved: `${state}: retry with the same authorization` });
      throw new FacilitatorResponseError(state === 'pending' ? PENDING : UNKNOWN);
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
  const refuse = (res, status, code, retryAfter, message) => {
    res.locals.code = code;
    if (status === 429) stats.rateLimited += 1;
    if (retryAfter !== undefined) res.set('Retry-After', String(Math.max(1, Math.ceil(retryAfter))));
    res.status(status).set('Cache-Control', 'no-store').json({ error: message ?? code });
  };
  const replay = (res, d) => {
    stats.replayed += 1;
    Object.assign(res.locals, { verdict: d.verdict, replayed: true });
    res.status(200).set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store, private', 'PAYMENT-RESPONSE': d.receipt }).send(d.body);
  };
  /** Hermes r2 #12: how long the request holding this authorization can still take, in seconds. */
  const holdRetryAfter = (entry) => {
    const t = Date.now();
    const end = entry.settling
      ? entry.settleStarted + limits.settleTimeoutMs
      : entry.started + limits.verifyTimeoutMs + limits.handlerTimeoutMs + limits.settleTimeoutMs;
    return Math.min(entry.until * 1000 - t, end - t) / 1000;
  };
  /** A pending settlement becomes final at validBefore at the latest; ask again by then, and at least every 15 s. */
  const pendingRetryAfter = (d) => {
    const left = Number(d.validBefore) - nowSec();
    return Number.isFinite(left) ? Math.min(15, Math.max(1, left)) : 15;
  };

  // ---------------------------------------------------------------- middleware, in order
  const app = express();
  app.locals.payments = { held, done, stats, windows, failures, ipInFlight, inFlight: () => inFlight };
  app.disable('x-powered-by');
  app.set('etag', false); // Hermes r2 #10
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
        usd: typeof input?.usd === 'string' ? input.usd : null, verdict: res.locals.verdict, replayed: res.locals.replayed, code: res.locals.code,
      });
    });
    next();
  });

  // Hermes #3/#13, r2 #5: limits before any payment work.
  app.use((req, res, next) => {
    const paid = !!req.get('payment-signature');
    const t = Date.now();
    const w = windowOf(req.ip, t);
    const field = paid ? 'paid' : 'unpaid';
    if (w[field] >= (paid ? limits.paidPerMin : limits.unpaidPerMin)) return refuse(res, 429, 'RATE_LIMITED', (w.start + 60_000 - t) / 1000);
    w[field] += 1;
    if (!paid) return next();
    if (throttled(`ip:${req.ip}`)) return refuse(res, 429, 'SETTLE_FAILURES', limits.failedSettleWindowSec);
    const mine = ipInFlight.get(req.ip) ?? 0;
    if (mine >= limits.verifyInFlightPerIp || inFlight >= limits.verifyInFlight) return refuse(res, 429, 'BUSY', 2);
    inFlight += 1;
    ipInFlight.set(req.ip, mine + 1);
    let released = false;
    res.locals.release = () => {
      if (released) return;
      released = true;
      inFlight -= 1;
      const n = (ipInFlight.get(req.ip) ?? 1) - 1;
      if (n > 0) ipInFlight.set(req.ip, n);
      else ipInFlight.delete(req.ip);
    };
    // While its settlement runs, the slot belongs to the settlement (released when it ends), not to the socket.
    res.on('close', () => { if (!res.locals.hold?.settling) res.locals.release(); });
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

  // T8: the public verifier. Free, after the per-IP limits above, before the payment middleware (which guards only
  // GET /preflight). One computation at a time (requests that time out do not start another), the report kept
  // limits.verifyCacheMs; a failure is logged redacted, answered with a fixed message, and not kept. The cache and the
  // computation are one per server, whatever the client IP (Hermes T8 F15). At most limits.verifyMaxWaiting requests
  // wait for a computation (F17).
  const verified = { text: null, at: 0, running: null, waiting: 0 };
  const unavailable = (res, retryAfter, message) => {
    res.locals.code = 'VERIFY_UNAVAILABLE';
    res.status(503).set({ 'Retry-After': String(retryAfter), 'Cache-Control': 'no-store' }).json({ error: 'VERIFY_UNAVAILABLE', message });
  };
  /** true when verified.text holds a report younger than limits.verifyCacheMs; otherwise the 503 has been sent. */
  async function freshReport(res) {
    if (!verifyReport) { unavailable(res, 3600, 'verifier not configured on this server'); return false; }
    if (!verified.text || Date.now() - verified.at >= limits.verifyCacheMs) {
      if (verified.waiting >= limits.verifyMaxWaiting) {
        res.locals.code = 'VERIFY_BUSY';
        res.status(503).set({ 'Retry-After': '5', 'Cache-Control': 'no-store' }).json({ error: 'VERIFY_BUSY', message: 'too many requests are waiting for the report, retry shortly' });
        return false;
      }
      verified.running ??= Promise.resolve().then(() => verifyReport({ settled: settledTxs(done) })).then(
        (report) => { Object.assign(verified, { text: chain.toJson(report), at: Date.now() }); return true; },
        (e) => { emit({ event: 'verify_unavailable', cause: 'error', detail: chain.redact(e?.message ?? String(e)) }); return false; },
      ).finally(() => { verified.running = null; });
      verified.waiting += 1;
      let ran;
      try {
        ran = await race(verified.running, limits.reportTimeoutMs);
      } finally {
        verified.waiting -= 1;
      }
      if (ran.timedOut) emit({ event: 'verify_unavailable', cause: 'timeout' });
      if (ran.value !== true) { unavailable(res, 15, 'chain data unavailable, retry shortly'); return false; }
    }
    return true;
  }
  /** Age and Cache-Control of an answer built from the cached report: public, for what is left of its 60 s. */
  const reportHeaders = () => {
    const age = Math.floor((Date.now() - verified.at) / 1000);
    return { Age: String(age), 'Cache-Control': `public, max-age=${Math.max(0, Math.floor(limits.verifyCacheMs / 1000) - age)}` };
  };
  app.get('/verify.json', async (req, res) => {
    if (!(await freshReport(res))) return;
    res.locals.code = 'VERIFY';
    res.status(200).set({ 'Content-Type': 'application/json; charset=utf-8', ...reportHeaders() }).send(verified.text);
  });

  // Paket 2: the dashboard, from the report above (freshReport: no computation of its own) and the agent timeline
  // export. Built once per report: the timeline is read then, so it is at most limits.verifyCacheMs behind its file.
  // A timeline that cannot be read is logged by its error code only (never a path) and the dashboard goes without it.
  const dash = { at: null, json: null, html: null };
  function dashboardNow() {
    if (dash.at === verified.at) return dash;
    let timeline = null;
    try {
      timeline = agentTimeline();
    } catch (e) {
      emit({ event: 'timeline_unavailable', cause: typeof e?.code === 'string' ? e.code : (e?.name ?? 'Error') });
    }
    const model = buildDashboard({ report: JSON.parse(verified.text), timeline, builtAt: new Date(verified.at).toISOString() });
    return Object.assign(dash, { at: verified.at, json: chain.toJson(model), html: renderHtml(model) });
  }
  const dashboardRoute = (html) => async (req, res) => {
    if (!(await freshReport(res))) return;
    let d;
    try {
      d = dashboardNow();
    } catch (e) {
      emit({ event: 'dashboard_unavailable', detail: chain.redact(e?.message ?? String(e)) });
      res.locals.code = 'DASHBOARD_UNAVAILABLE';
      return res.status(503).set({ 'Retry-After': '15', 'Cache-Control': 'no-store' }).json({ error: 'DASHBOARD_UNAVAILABLE', message: 'dashboard could not be built, retry shortly' });
    }
    res.locals.code = 'DASHBOARD';
    if (html) {
      return res.status(200).set({ 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': DASHBOARD_CSP, 'X-Content-Type-Options': 'nosniff', ...reportHeaders() }).send(d.html);
    }
    return res.status(200).set({ 'Content-Type': 'application/json; charset=utf-8', ...reportHeaders() }).send(d.json);
  };
  app.get('/dashboard.json', dashboardRoute(false));
  app.get('/dashboard', dashboardRoute(true));

  // Only GET is sold. HEAD would be verified and settled with no body to show for it (Hermes T8), so it is refused too.
  app.all('/preflight', (req, res, next) => {
    res.set('Cache-Control', 'no-store'); // Hermes #14: no cache keeps a verdict
    // Hermes r2 #10: Express answers a "fresh" conditional GET with 304 and no body (If-None-Match: * is always
    // fresh, ETag or not), and a 304 is below 400, so it would be settled. A paid answer is never conditional.
    delete req.headers['if-none-match'];
    delete req.headers['if-modified-since'];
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
    res.locals.input = { token, usdIn, usd: formatUsd(usdIn) }; // Hermes r2 #11: canonical, "0.50" is "0.5"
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

  // Hermes #1/#2/#4, r2 #1-#3, #11, #12: the authorization guard.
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
    const sigHash = createHash('sha256').update(String(p.payload.signature ?? '')).digest('hex');
    const { token, usd } = res.locals.input;

    const d = getDone(key);
    if (d) {
      if (d.sigHash !== sigHash || d.token !== token.address || d.usd !== usd) return standard402(req, res, 'authorization_already_used');
      if (d.state === 'settled') return replay(res, d);
      const probe = await probeWithin({ payer, nonce: a.nonce, payTo: vault, amount: price.toString(), validBefore: d.validBefore, transaction: d.tx });
      emit({ event: 'settle_unknown', payer, nonce: a.nonce, cause: 'retry', probe: probe.status, probeWhy: probe.why, transaction: probe.transaction });
      if (probe.status === 'paid') {
        Object.assign(d, { state: 'settled', receipt: encodePaymentResponseHeader({ success: true, transaction: probe.transaction, network, payer }) });
        persist();
        return replay(res, d);
      }
      if (probe.status === 'unknown') return refuse(res, 503, 'SETTLEMENT_UNKNOWN', 15, UNKNOWN);
      if (probe.status === 'unused' && !probe.final) return refuse(res, 502, 'SETTLEMENT_PENDING', pendingRetryAfter(d), PENDING);
      done.delete(key);
      persist();
      if (probe.status === 'used_elsewhere') return standard402(req, res, 'authorization_used_elsewhere');
      if (probe.why === 'expired') return standard402(req, res, 'authorization_expired');
      // The settle transaction reverted and the authorization is still valid: it may pay now.
    }

    const t = nowSec();
    for (const [k, v] of held) if (!(v.until > t)) held.delete(k);
    const live = held.get(key);
    if (live) return refuse(res, 409, 'PAYMENT_IN_FLIGHT', holdRetryAfter(live));
    if (throttled(`payer:${payer}`)) return refuse(res, 429, 'SETTLE_FAILURES', limits.failedSettleWindowSec);
    const entry = {
      until: holdUntil(a.validBefore, t, maxTimeoutSeconds), started: Date.now(), ip: req.ip, sigHash, token: token.address, usd,
      validBefore: String(a.validBefore), ac: new AbortController(), release: res.locals.release, closed: false, settling: false,
    };
    held.set(key, entry);
    res.locals.hold = entry;
    // The receipt the buyer actually got (the core may add extensions to the facilitator's answer) is the one replayed.
    res.on('finish', () => {
      const sent = res.getHeader('payment-response');
      const cached = done.get(key);
      if (res.statusCode === 200 && sent && cached?.state === 'settled' && cached.receipt !== String(sent)) {
        cached.receipt = String(sent);
        persist();
      }
    });
    res.on('close', () => {
      entry.closed = true;
      if (entry.settling) return; // Hermes r2 #2: the settlement releases it
      entry.ac.abort(); // Hermes r2 #4: a verify still running is abandoned
      if (held.get(key) === entry) held.delete(key);
    });
    return next();
  });

  app.use(payment);

  app.get('/preflight', async (req, res) => {
    const { token, usdIn, usd } = res.locals.input;
    // Hermes r2 #4: the chain read is bounded; past it, 503 (>= 400: nothing is settled).
    const ran = await race(Promise.resolve().then(() => chain.preflight(chainCtx(), { vault, token: token.address, usdIn })), limits.handlerTimeoutMs);
    if (ran.error) throw ran.error;
    if (ran.timedOut) {
      res.locals.code = 'CHAIN_TIMEOUT';
      emit({ event: 'preflight_timeout', ms: limits.handlerTimeoutMs, token: token.symbol, usd });
      res.status(503).json({ error: 'CHAIN_TIMEOUT', note: 'chain data took too long; not charged, retry' });
      return;
    }
    const r = ran.value;
    res.locals.verdict = r.verdict;
    const body = { ...r, request: { token: token.symbol, tokenAddress: token.address, usd } };
    if (r.unavailable) {
      // >= 400: the middleware cancels settlement, so the buyer is not charged for a failed read.
      emit({ event: 'preflight_unavailable', code: r.reasons[0]?.code, detail: chain.redact(r.internal) });
      // The advisory hint as the HTTP header too, when there is one (BLOCK_STALE: 15 s); a 200 NO_GO keeps it in the body.
      if (Number.isInteger(r.retryAfterSec)) res.set('Retry-After', String(r.retryAfterSec));
      res.status(503).type('json').send(chain.toJson({ error: 'chain data unavailable, not charged; retry', ...body }));
      return;
    }
    // Hermes #5: the buyer left while the chain was read. Answer >= 400, so the middleware settles nothing.
    if (res.destroyed || req.socket?.destroyed) {
      res.locals.code = 'CLIENT_CLOSED';
      emit({ event: 'client_closed', token: token.symbol, usd, verdict: r.verdict, settled: false });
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

/** Hermes #15, r2 #9: the HTTP server with its timeouts and connection cap. */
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
  if (cfg.crossRpc !== undefined) {
    // T8: /verify.json reads every transaction again from a second provider; the same provider would prove nothing.
    let ok = false;
    try {
      const x = new URL(cfg.crossRpc);
      ok = x.protocol === 'https:' && providerLabel(cfg.crossRpc) !== providerLabel(cfg.rpc);
    } catch { /* not a URL */ }
    if (!ok) throw new Error(`config ${path}: crossRpc must be an https URL on another provider than rpc`);
  }
  if (cfg.facilitatorSigners !== undefined) {
    // Hermes T8 F1: the addresses whose EIP-3009 transfers to the vault count as x402 revenue (CDP's /supported signers).
    const f = cfg.facilitatorSigners;
    const ok = Array.isArray(f) && f.length >= 1 && f.length <= 64 && f.every((a) => typeof a === 'string' && isAddress(a, { strict: false }) && getAddress(a) === a)
      && new Set(f).size === f.length;
    if (!ok) throw new Error(`config ${path}: facilitatorSigners must be 1 to 64 distinct EIP-55 checksummed addresses`);
  }
  if (cfg.agent !== undefined) {
    const a = cfg.agent;
    const ok = a && typeof a.keyVar === 'string' && /^[A-Z][A-Z0-9_]*$/.test(a.keyVar) && typeof a.address === 'string' && isAddress(a.address, { strict: false })
      && getAddress(a.address) === a.address && (a.envFile === undefined || typeof a.envFile === 'string');
    if (!ok) throw new Error(`config ${path}: agent must be { keyVar, address (EIP-55 checksummed), envFile? }`);
  }
  priceUnits(cfg.priceUsd);
  try {
    cfg.maxTimeoutSeconds = checkMaxTimeout(cfg.maxTimeoutSeconds ?? 120);
  } catch (e) {
    throw new Error(`config ${path}: ${e.message}`);
  }
  return cfg;
}

/**
 * T8: the verifier behind GET /verify.json, or null without cfg.crossRpc. Revenue: EIP-3009 transfers sent by
 * cfg.facilitatorSigners, or settled by this server (run({ settled })). deployer (from the deploy record) is a builder.
 */
export function verifierFor(cfg, setup, vault, deployer = null) {
  if (!cfg.crossRpc) return null;
  const v = createVerifier({
    primary: clientIo(setup.pub), cross: clientIo(chain.client(cfg.crossRpc, cfg.chainId)), chainId: cfg.chainId, vault, usdc: setup.usdc,
    providers: { primary: providerLabel(cfg.rpc), cross: providerLabel(cfg.crossRpc) }, facilitators: cfg.facilitatorSigners ?? [],
    deployer: deployer && isAddress(deployer) ? getAddress(deployer) : null,
  });
  return v.run;
}

/**
 * Where the answer cache lives: systemd's StateDirectory ($STATE_DIRECTORY, set by the unit), else the config's
 * stateDir, else nowhere (in memory only).
 */
export function statePathFor(cfg, env = process.env) {
  const dir = env.STATE_DIRECTORY?.split(':')[0] || cfg.stateDir;
  if (!dir) return null;
  return join(dir.startsWith('/') ? dir : `${ROOT}${dir}`, STATE_FILE);
}

/** The vault address from deploy.mjs's record. payTo is never typed in by hand. */
export function vaultFromDeployment(cfg) {
  return getAddress(deploymentOf(cfg).address);
}
/** deploy.mjs's record, checked against the config (chainId, vault address). */
export function deploymentOf(cfg) {
  const path = cfg.deployment.startsWith('/') ? cfg.deployment : `${ROOT}${cfg.deployment}`;
  if (!existsSync(path)) throw new Error(`${cfg.deployment} nggak ada: vault belum dideploy di ${cfg.network}`);
  const rec = JSON.parse(readFileSync(path, 'utf8'));
  if (rec.chainId !== cfg.chainId || !isAddress(rec.address ?? '')) throw new Error(`${cfg.deployment}: chainId or address does not match the server config`);
  return rec;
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

/** The facilitator HTTP client: FACILITATOR_TIMEOUT_MS per request unless told otherwise (the settle client is). */
export function facilitatorFrom(f, { timeoutMs = FACILITATOR_TIMEOUT_MS } = {}) {
  if (f.kind === 'cdp') {
    // Read here, handed to the CDP helper only; it signs short-lived JWTs per request.
    const id = credential(f, f.keyIdVar);
    const secret = credential(f, f.secretVar);
    return new HTTPFacilitatorClient({ ...createFacilitatorConfig(id, secret), timeoutMs });
  }
  if (f.kind === 'url') return new HTTPFacilitatorClient({ url: f.url, timeoutMs });
  throw new Error(`facilitator kind ${f.kind} unknown (cdp | url)`);
}

/**
 * The vault agent's account from cfg.agent, or null without one (T10). The key is read from the environment, else
 * from cfg.agent.envFile, and must derive cfg.agent.address. Whatever happens, the key variable (and AGENT_KEY_VAR)
 * is gone from env afterwards. Errors name the variable and the address, never the value.
 */
export function agentFrom(cfg, env = process.env) {
  const a = cfg.agent;
  try {
    if (!a) return null;
    const v = env[a.keyVar];
    const key = typeof v === 'string' && v.trim() ? v.trim() : a.envFile ? chain.readSecret({ envFile: a.envFile, name: a.keyVar }) : null;
    if (!key) throw new Error(`${a.keyVar} is not in the environment and the config names no envFile`);
    let account;
    try {
      account = privateKeyToAccount(key);
    } catch {
      throw new Error(`${a.keyVar} is not a valid private key`); // never the library message: it could quote the value
    }
    if (account.address !== getAddress(a.address)) throw new Error(`${a.keyVar} is not the key of agent ${a.address}`);
    return account;
  } finally {
    delete env[AGENT_KEY_VAR];
    if (a) delete env[a.keyVar];
  }
}

/** The agent key must belong to the vault's agent: a server holding any other key could never buy. */
export function agentMatchesVault(account, vaultAgent) {
  if (account && getAddress(vaultAgent) !== account.address) throw new Error(`agent key ${account.address} is not vault.agent() ${vaultAgent}`);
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
  return { pub, usdc, usdcDomain: { name, version }, tokens, minBuy: params.limits.minBuy, agent: params.agent };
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
  const agent = agentFrom(cfg); // first: the key leaves process.env before anything else runs
  if (!(await portFree(cfg.host, cfg.port))) throw new Error(`port ${cfg.port} on ${cfg.host} is already in use`);
  const network = `eip155:${cfg.chainId}`;
  const vault = vaultFromDeployment(cfg);
  const setup = await chainSetup(cfg, vault);
  agentMatchesVault(agent, setup.agent);
  const facilitator = facilitatorFrom(cfg.facilitator);
  const sup = await facilitatorSupports(facilitator, network);
  if (!sup.ok) throw new Error(`facilitator does not list x402 v2 exact on ${network} (has: ${sup.kinds.join(', ') || 'nothing'})`);
  const statePath = statePathFor(cfg);
  const app = createApp({
    network, vault, usdc: setup.usdc, usdcDomain: setup.usdcDomain, price: priceUnits(cfg.priceUsd), maxTimeoutSeconds: cfg.maxTimeoutSeconds,
    minBuy: setup.minBuy, tokens: setup.tokens, facilitator, settleFacilitator: facilitatorFrom(cfg.facilitator, { timeoutMs: DEFAULT_LIMITS.settleTimeoutMs }),
    chainCtx: () => chain.context(setup.pub), settlementProbe: chainSettlementProbe(setup.pub, setup.usdc), statePath,
    verifyReport: verifierFor(cfg, setup, vault, deploymentOf(cfg).deployer),
    agentTimeline: () => readTimelineFile(join(ROOT, 'state', `dashboard-${cfg.chainId}.json`)),
  });
  const server = serve(app, cfg.port, cfg.host);
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `port ${cfg.port} on ${cfg.host} is already in use; nothing started` : `listen failed: ${chain.redact(e.message)}`);
    process.exit(1);
  });
  server.on('listening', () => {
    const kept = paymentStats(app).stateLoaded;
    console.log(`preflight on http://${cfg.host}:${cfg.port} | ${network} | payTo vault ${vault} | price ${cfg.priceUsd} USDC (eip3009) | min ${formatUsd(setup.minBuy)} | tokens ${setup.tokens.map((t) => t.symbol).join(' ')} | facilitator ${cfg.facilitator.kind} | answers ${statePath ? `${statePath} (${kept} kept)` : 'in memory only'} | agent ${agent ? `${agent.address} (= vault.agent(), key loaded)` : 'key not loaded'} | /verify.json ${cfg.crossRpc ? `on (second RPC set, ${cfg.facilitatorSigners?.length ?? 0} facilitator signers)` : 'off (no crossRpc)'}`);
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
  let agent = null;
  try {
    agent = agentFrom(cfg);
    if (agent) row('PASS', `agent key ${cfg.agent.keyVar} loaded`, `${agent.address} (the key is never shown)`);
  } catch (e) {
    row('FAIL', `agent key ${cfg.agent.keyVar}`, e.message);
  }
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
  if (cfg.crossRpc) {
    try {
      const id = await chain.client(cfg.crossRpc, cfg.chainId).getChainId();
      row(id === cfg.chainId ? 'PASS' : 'FAIL', 'second RPC (crossRpc, for /verify.json) chainId', `${id} (config ${cfg.chainId})`);
    } catch (e) {
      row('FAIL', 'second RPC (crossRpc, for /verify.json)', e.message);
    }
  } else {
    row('INFO', '/verify.json off: no crossRpc in the config');
  }
  let vaultAgent = null;
  try {
    const vault = vaultFromDeployment(cfg);
    const setup = await chainSetup(cfg, vault);
    row('PASS', 'payTo = vault from the deploy record', `${vault}, usdc() native, min ${formatUsd(setup.minBuy)}, tokens ${setup.tokens.map((t) => t.symbol).join(' ')}`);
    vaultAgent = setup.agent;
  } catch (e) {
    row('FAIL', 'payTo = vault from the deploy record', e.message);
  }
  if (cfg.agent) {
    let ok = false;
    try { ok = !!agent && !!vaultAgent && (agentMatchesVault(agent, vaultAgent), true); } catch { /* reported below */ }
    row(ok ? 'PASS' : 'FAIL', 'agent key = vault.agent()', `key ${agent?.address ?? 'not loaded'}, vault.agent() ${vaultAgent ?? 'not read'}`);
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
