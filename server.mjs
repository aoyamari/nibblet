// server.mjs (T6): paid GET /preflight over x402. The verdict comes from lib/chain.mjs; payment goes to the vault.
//
//   node server.mjs [config]            start (default config/server.base.json)
//   node server.mjs check [config]      READ ONLY: config, port, vault, USDC, facilitator /supported; starts nothing
//
// Payment: x402 v2 "exact" on the configured network, asset = native USDC (pinned per chain below), settled by
// EIP-3009 transferWithAuthorization (assetTransferMethod pinned to "eip3009": the Permit2 path emits no
// AuthorizationUsed, and the vault's refs need it; design doc flag 6). payTo = the vault address from the deploy
// record that deploy.mjs wrote. The price is in the config.
//
// Charging rule (x402 "authorization" flow): the facilitator verifies first, the handler runs, and settlement happens
// only when the response status is below 400. A request with bad input gets 400 before any payment is asked for. A
// chain read failure answers 503 (never GO) and is not settled, so the buyer is not charged. NO_GO is a paid answer.
//
// The verdict (lib/chain.mjs): GO only when the market checks pass AND vault.buy(token, usd) simulated from the
// vault's agent at the same block succeeds with the right balance changes. Time is the block's, never the request's.
// Responses carry stable codes only; the redacted detail of a failed read goes to the log, never to the buyer.
//
// Replay: one EIP-3009 authorization (payer, nonce) buys one answer. The server holds it from the moment a request
// carries it; a second request with it, sequential or concurrent, gets 402 without reaching the facilitator. If the
// request ends without settlement (status >= 400), the hold is released so the same authorization can be retried.
// The facilitator and USDC reject a settled nonce on their own; this guard also covers the window before settlement.
//
// Keys: the CDP API key id and secret come from the environment (systemd EnvironmentFile) or else the env file
// (lib/chain.mjs readSecret), inside this process, and go only into the facilitator's auth headers. Nothing here prints or logs them; the request log has no headers.
// Ports 4199 and 20128 belong to other services on this machine and are refused.
//
// IPv4 only: the CDP key's IP allowlist holds this VPS's IPv4 address alone. Node 22 resolves "verbatim" and reached
// api.cdp.coinbase.com over IPv6, which CDP answered with 401. Every lookup in this process prefers IPv4, and the
// 250 ms happy-eyeballs fallback to IPv6 is off, since an IPv6 connection would only be refused. The npm scripts
// also pass NODE_OPTIONS=--dns-result-order=ipv4first (and so must the systemd unit, T7).
import { readFileSync, existsSync } from 'node:fs';
import dns from 'node:dns';
import net from 'node:net';
import express from 'express';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { decodePaymentSignatureHeader } from '@x402/core/http';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { declareDiscoveryExtension } from '@x402/extensions/bazaar';
import { createFacilitatorConfig } from '@coinbase/x402';
import { getAddress, isAddress, parseAbi } from 'viem';
import * as chain from './lib/chain.mjs';

dns.setDefaultResultOrder('ipv4first');
net.setDefaultAutoSelectFamily(false);

const ROOT = new URL('.', import.meta.url).pathname;
export const NATIVE_USDC = { 8453: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 84532: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' };
export const FORBIDDEN_PORTS = [4199, 20128];
const MAX_USD = 1_000_000n * 1_000_000n; // $1M: a sanity bound on the simulated swap, not a product limit
const USD_RE = /^\d{1,7}(\.\d{1,6})?$/;
const erc20Meta = parseAbi(['function name() view returns (string)', 'function version() view returns (string)', 'function symbol() view returns (string)']);

/** "0.5" -> 500000n (USDC units), or null when the text is not a positive amount with at most 6 decimals. */
export function parseUsd(text) {
  if (typeof text !== 'string' || !USD_RE.test(text)) return null;
  const [whole, frac = ''] = text.split('.');
  const v = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
  return v > 0n && v <= MAX_USD ? v : null;
}

/** "0.01" -> 10000n; the price must be a whole number of USDC units. */
export function priceUnits(priceUsd) {
  const v = parseUsd(String(priceUsd));
  if (v === null) throw new Error(`priceUsd ${priceUsd} is not a positive amount with at most 6 decimals`);
  return v;
}

const defaultLog = (line) => process.stdout.write(`${line}\n`);

/**
 * The express app. Everything chain- or payment-specific comes in through the arguments, so the tests can point it
 * at a vault inside a simulation (chainCtx) and at a local facilitator (facilitator).
 */
export function createApp({
  network, vault, usdc, usdcDomain, price, maxTimeoutSeconds = 120, tokens, facilitator, chainCtx, log = defaultLog,
}) {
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
            usd: { type: 'string', pattern: USD_RE.source, description: 'USDC amount to buy, at most 6 decimals' },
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
  const resourceServer = new x402ResourceServer(facilitator).register(network, new ExactEvmScheme());

  // (payer, nonce) -> validBefore (unix seconds). An authorization cannot settle after validBefore, so expired holds go.
  const held = new Map();
  const holdPayment = (req, res, next) => {
    const header = req.get('payment-signature') ?? req.get('x-payment');
    if (!header) return next();
    let key; let until;
    try {
      const a = decodePaymentSignatureHeader(header).payload?.authorization;
      if (!isAddress(a?.from ?? '') || typeof a?.nonce !== 'string') return next(); // malformed: the middleware rejects it
      key = `${getAddress(a.from)}:${a.nonce.toLowerCase()}`;
      until = Number(a.validBefore);
    } catch {
      return next();
    }
    const nowSec = Math.floor(Date.now() / 1000);
    for (const [k, v] of held) if (!(v > nowSec)) held.delete(k);
    if (held.has(key)) {
      res.status(402).json({ error: 'payment already used: one authorization buys one answer' });
      return;
    }
    held.set(key, Number.isFinite(until) ? until : nowSec + 3600);
    res.on('finish', () => { if (res.statusCode >= 400) held.delete(key); });
    next();
  };

  const app = express();
  app.disable('x-powered-by');
  app.set('query parser', 'simple');
  // Behind Caddy on loopback: take the scheme from X-Forwarded-Proto, so the 402's resource URL (and the Bazaar
  // listing built from it) says https. Only loopback is trusted; the server itself binds 127.0.0.1.
  app.set('trust proxy', 'loopback');
  app.use((req, res, next) => {
    const t0 = Date.now();
    res.on('finish', () => {
      const q = req.path === '/preflight' ? ` token=${String(req.query.token ?? '').slice(0, 42)} usd=${String(req.query.usd ?? '').slice(0, 20)}` : '';
      log(`${new Date().toISOString()} ${req.method} ${req.path}${q} -> ${res.statusCode}${res.locals.verdict ? ` ${res.locals.verdict}` : ''} ${Date.now() - t0}ms`);
    });
    next();
  });

  app.get('/health', (req, res) => {
    res.json({ ok: true, network, payTo: vault, asset: usdc, price: price.toString(), assetTransferMethod: 'eip3009', tokens: symbols });
  });

  // Free input check before the payment middleware: a bad request is never asked to pay.
  app.get('/preflight', (req, res, next) => {
    const token = resolveToken(req.query.token);
    const usdIn = parseUsd(req.query.usd);
    if (!token || usdIn === null) {
      res.status(400).json({ error: 'bad input', want: { token: symbols, usd: 'USDC amount like 0.5 (max 6 decimals)' } });
      return;
    }
    res.locals.input = { token, usdIn, usd: req.query.usd };
    next();
  });

  app.get('/preflight', holdPayment);
  app.use(paymentMiddleware(routes, resourceServer));

  app.get('/preflight', async (req, res) => {
    const { token, usdIn, usd } = res.locals.input;
    const r = await chain.preflight(chainCtx(), { vault, token: token.address, usdIn });
    res.locals.verdict = r.verdict;
    const body = { ...r, request: { token: token.symbol, tokenAddress: token.address, usd } };
    if (r.unavailable) {
      // >= 400: the middleware cancels settlement, so the buyer is not charged for a failed read.
      log(`preflight unavailable ${r.reasons[0]?.code}: ${chain.redact(r.internal).replace(/\s+/g, ' ').slice(0, 300)}`);
      res.status(503).type('json').send(chain.toJson({ error: 'chain data unavailable, not charged; retry', ...body }));
      return;
    }
    res.status(200).type('json').send(chain.toJson(body));
  });

  // Anything thrown past the handlers: a code for the client, the redacted message for the log (Hermes #15, #16).
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    log(`error ${req.method} ${req.path}: ${chain.redact(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 300)}`);
    if (!res.headersSent) res.status(500).json({ error: 'INTERNAL_ERROR' });
  });

  return app;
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
  return { pub, usdc, usdcDomain: { name, version }, tokens };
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
    network, vault, usdc: setup.usdc, usdcDomain: setup.usdcDomain, price: priceUnits(cfg.priceUsd),
    maxTimeoutSeconds: cfg.maxTimeoutSeconds ?? 120, tokens: setup.tokens, facilitator,
    chainCtx: () => chain.context(setup.pub),
  });
  const server = app.listen(cfg.port, cfg.host);
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `port ${cfg.port} on ${cfg.host} is already in use; nothing started` : `listen failed: ${chain.redact(e.message)}`);
    process.exit(1);
  });
  server.on('listening', () => {
    console.log(`preflight on http://${cfg.host}:${cfg.port} | ${network} | payTo vault ${vault} | price ${cfg.priceUsd} USDC (eip3009) | tokens ${setup.tokens.map((t) => t.symbol).join(' ')} | facilitator ${cfg.facilitator.kind}`);
  });
}

async function check(configPath) {
  const rows = [];
  // Every detail goes through redact: library errors name the RPC URL, whose path or query can hold a key.
  const row = (status, what, detail = '') => { rows.push(status); console.log(`${status} ${what}${detail ? ` | ${chain.redact(detail).replace(/\s+/g, ' ').slice(0, 300)}` : ''}`); };
  let cfg;
  try {
    cfg = loadConfig(configPath);
    row('PASS', 'config', `${configPath}: port ${cfg.port} (not ${FORBIDDEN_PORTS.join('/')}), price ${cfg.priceUsd} USDC`);
  } catch (e) {
    row('FAIL', 'config', e.message);
    return 1;
  }
  const network = `eip155:${cfg.chainId}`;
  row((await portFree(cfg.host, cfg.port)) ? 'PASS' : 'FAIL', `port ${cfg.port} on ${cfg.host} free`);
  const pub = chain.client(cfg.rpc, cfg.chainId);
  try {
    const id = await pub.getChainId();
    row(id === cfg.chainId ? 'PASS' : 'FAIL', 'RPC chainId', String(id));
    const usdc = NATIVE_USDC[cfg.chainId];
    const [name, version] = await Promise.all(['name', 'version'].map((f) => pub.readContract({ address: usdc, abi: erc20Meta, functionName: f })));
    row('PASS', 'native USDC EIP-712 domain (read on chain)', `${usdc} "${name}" v${version}`);
  } catch (e) {
    row('FAIL', 'RPC', e.message);
  }
  try {
    const vault = vaultFromDeployment(cfg);
    const setup = await chainSetup(cfg, vault);
    row('PASS', 'payTo = vault from the deploy record', `${vault}, usdc() native, tokens ${setup.tokens.map((t) => t.symbol).join(' ')}`);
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
