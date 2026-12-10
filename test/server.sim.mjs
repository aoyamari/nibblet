// T6: server.mjs end to end against Base mainnet state, hardened with the Hermes server audit (9 Dec 2026).
// READ ONLY + SIMULATION: the vault exists only inside eth_simulateV1 (a prelude on the pinned fixture block, funded
// and allocated so its buy() can run), payments are signed by throwaway buyers whose USDC is a state override, and
// the facilitator is test/x402-sim-facilitator.mjs (real @x402/evm verify/settle code at head - 3, settlement
// simulated, nothing broadcast; settle faults on demand). No CDP call, no real key: the CDP auth path is checked with
// a throwaway Ed25519 key, offline, with fetch intercepted. Evidence names the RPC by a label, never its URL.
//
//   node test/server.sim.mjs            (RPC=<url> to change the endpoint)
//
// Group W (Paket 2): GET /dashboard and /dashboard.json: free, after the per-IP limits, built from the /verify.json
// cache (no computation of their own), the timeline read once per report, a timeline error logged by code only, no
// script (CSP), every string escaped.
//
// Exit codes: 0 all pass | 1 a server assertion failed | 2 harness failure.
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, verify as verifySig } from 'node:crypto';
import express from 'express';
import {
  encodeFunctionData, decodeFunctionResult, encodeAbiParameters, encodeEventTopics, keccak256, toHex, parseAbi,
  parseEventLogs, getAddress, parseSignature,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from '@x402/core/http';
import { ExactEvmScheme as ClientScheme } from '@x402/evm/exact/client';
import { wrapFetchWithPayment } from '@x402/fetch';
import { compileWithMocks } from '../lib/build.mjs';
import * as chain from '../lib/chain.mjs';
import { DASHBOARD_CSP, TIMELINE_KIND, TIMELINE_VERSION } from '../lib/dashboard.mjs';
import {
  createApp, facilitatorFrom, facilitatorSupports, parseUsd, serve, heldSize, paymentStats, holdUntil, loadConfig,
  chainSettlementProbe, SERVER_LIMITS, DEFAULT_LIMITS, FACILITATOR_TIMEOUT_MS, STATE_FILE, statePathFor,
  agentFrom, agentMatchesVault, AGENT_KEY_VAR, verifierFor,
} from '../server.mjs';
import { startSimFacilitator } from './x402-sim-facilitator.mjs';
import * as S from './sim-vault.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const RPC = process.env.RPC ?? 'https://base-rpc.publicnode.com';
const RPC_LABEL = process.env.RPC ? 'RPC from the RPC env variable (URL not recorded)' : 'default public Base RPC (URL not recorded)'; // Hermes server #6
const RPC_HOST = new URL(RPC).host;
const FAKE_RPC = 'http://127.0.0.1:9/v2/FAKEKEY'; // Hermes #15: this key must never appear in any output
// The simulated facilitator verifies through eth_simulateV1 on a public RPC: with the mutation runner's three suites at
// once that can pass the production 5 s, and a 502 FACILITATOR_TIMEOUT there would fail unrelated cases (and could
// pass for a kill). The suite's apps get this bound; the verify-timeout cases set their own, the default-limit cases
// use DEFAULT_LIMITS, and the 5 s production default is checked on its own in D.
const SIM_VERIFY_MS = 20_000;
const { USDC, NVDAC, POOL, FIXTURE_BLOCK: FIX } = S;
const NETWORK = 'eip155:8453';
const PRICE = 10_000n; // $0.01
const PATH = '/preflight?token=NVDAc&usd=0.5';
const PATH_OTHER = '/preflight?token=NVDAc&usd=0.6';

const usdcAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)', 'function authorizationState(address,bytes32) view returns (bool)',
  'function name() view returns (string)', 'function version() view returns (string)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)', 'event Transfer(address indexed from, address indexed to, uint256 value)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
]);
const fresh = () => privateKeyToAccount(generatePrivateKey());
const codesOf = (b) => (b?.reasons ?? []).map((x) => x.code);
const slotOf = (a) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, 9n]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const parse = (l) => { try { return JSON.parse(l); } catch { return null; } };
async function waitFor(cond, ms = 15_000, step = 50) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return true;
    await sleep(step);
  }
  return false;
}

// ------------------------------------------------------------------ results

const results = [];
const info = {};
const record = (group, name, pass, detail = '') => {
  results.push({ group, case: name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL [SERVER]'} ${group} | ${name}${detail ? ` | ${detail}` : ''}`);
};
const cleanup = [];
const logs = [];
const outputs = []; // every response body and process output, for the leak check
let cdpSecret = ''; // the throwaway CDP secret, for the leak check
const agentKeys = []; // T10: every agent key this run handles (test keys, and the real one when readable), for the leak check
try { agentKeys.push(chain.readSecret({ envFile: '/etc/stocksmaxxing/server.env', name: AGENT_KEY_VAR })); } catch { /* not on this machine, or not root */ }
const realAgentKey = agentKeys.length === 1;

// E (Hermes #15, server #6, T6): nothing this run produced, the evidence file included, may hold any of these.
const LEAKS = [
  ['fake RPC key', (t) => t.includes('FAKEKEY')],
  ['fake RPC host', (t) => /127\.0\.0\.1:9(?!\d)/.test(t)],
  ['real RPC host', (t) => t.includes(RPC_HOST)],
  ['a JWT', (t) => /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(t)],
  ['a URL from a handler error', (t) => t.includes('SECRETPATH') || t.includes('k3y-secret')],
  ['the probe RPC key', (t) => t.includes('PROBEKEY') || t.includes('probe-secret')],
  ['the CDP secret', (t) => !!cdpSecret && t.includes(cdpSecret)],
  ['an agent private key (T10)', (t) => agentKeys.some((k) => t.includes(k.replace(/^0x/, '')))],
];
async function finish(code, note) {
  for (const f of cleanup.reverse()) await f().catch(() => {});
  info.facilitator = fac?.stats;
  const evidence = () => {
    const failed = results.filter((r) => !r.pass).length;
    return chain.toJson({ at: new Date().toISOString(), rpc: RPC_LABEL, passed: results.length - failed, failed, note, info, results }, 1);
  };
  const texts = [...logs, ...outputs, ...results.map((r) => `${r.case} ${r.detail}`), evidence()].map(String);
  const found = LEAKS.filter(([, hit]) => texts.some(hit)).map(([what]) => what);
  record('E leaks', `no log line, response, process output, result or the evidence file holds an RPC key or host (fake or real), a JWT, a handler-error URL, the probe key, the CDP secret or an agent key (${agentKeys.length} checked${realAgentKey ? ', the real one from /etc/stocksmaxxing/server.env included' : ''}, with or without 0x)`,
    found.length === 0, found.join(', ') || `${texts.length} texts checked`);
  if (found.length && code === 0) code = 1;
  const failed = results.filter((r) => !r.pass).length;
  writeFileSync(`${ROOT}evidence/t6_server_result.json`, evidence());
  console.log(`\n${results.length - failed}/${results.length} pass${note ? ` | ${note}` : ''} | written to evidence/t6_server_result.json`);
  process.exit(code);
}
const harness = async (msg) => {
  console.log(`FAIL [HARNESS] ${chain.redact(msg)}`);
  await finish(2, `harness: ${chain.redact(msg).slice(0, 300)}`);
};

// ------------------------------------------------------------------ setup: vault in simulation, funded buyers

let C; let pub; let head; let fac; let base; let mainApp; let usdcName; let usdcVersion; let vault; let minBuy;
let buyerA; let buyerB; let buyerC; let poor; let open; let sat; let stale; let unfunded; let slowPub;
const mode = { rpcDown: false, saturday: false, stale: false, unfunded: false };
const probeMode = { down: false };
let appArgs;

/** A JSON-RPC proxy that waits delayMs before forwarding each request: a slow chain read, for abort and cap tests. */
async function startSlowRpc(target, delayMs) {
  const srv = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    await sleep(delayMs);
    try {
      const r = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(await r.text());
    } catch {
      res.writeHead(502);
      res.end();
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => { srv.close(r); srv.closeAllConnections(); }));
  return `http://127.0.0.1:${srv.address().port}`;
}

/**
 * The server's real settlement probe (chainSettlementProbe) over a client that reads the local facilitator's
 * simulated chain: authorizationState after every settlement, AuthorizationUsed logs and receipts of settled calls.
 */
function probeClient() {
  return {
    async readContract({ functionName, args }) {
      if (probeMode.down) throw new Error('probe read failed at https://probe-secret.example.org/v2/PROBEKEY');
      return readAfterSettlements(functionName, args);
    },
    getBlockNumber: async () => head,
    // The simulated chain is pinned at head; its "latest block" for the probe carries the wall clock, as Base would.
    getBlock: async () => ({ number: head, timestamp: BigInt(Math.floor(Date.now() / 1000)) }),
    async getLogs({ args }) {
      const want = encodeEventTopics({ abi: usdcAbi, eventName: 'AuthorizationUsed', args: { authorizer: args.authorizer, nonce: args.nonce } });
      return [...fac.receipts].flatMap(([hash, r]) => (r.logs ?? [])
        .filter((l) => getAddress(l.address) === USDC && want.every((t, i) => l.topics?.[i]?.toLowerCase() === t.toLowerCase()))
        .map((l) => ({ ...l, transactionHash: hash })));
    },
    async getTransactionReceipt({ hash }) {
      const r = fac.receipts.get(hash);
      if (!r) throw new Error(`receipt ${hash} not found`);
      return { status: r.status, logs: r.logs };
    },
  };
}

async function setup() {
  C = compileWithMocks();
  pub = chain.client(RPC, 8453);
  head = (await pub.getBlockNumber()) - 3n;
  info.baseBlock = head;
  info.fixtureBlock = FIX;

  // Vault inside a prelude on the fixture block, feed calibrated to the pool's $0.50 fill there, funded + allocated
  // so the simulated buy() passes: the paid answer is GO on a weekday, NO_GO MARKET_CLOSED on Saturday.
  const T = S.times();
  const answer = (500_000n * 10n ** 16n) / (S.FIXTURE_QUOTE_OUT * 10n ** 6n);
  const roles = { owner: S.fresh(), agent: S.fresh(), opex: S.fresh() };
  open = S.vaultPrelude(C, { ...roles, time: T.open, answer, fund: 10_000_000n });
  sat = S.vaultPrelude(C, { ...roles, time: T.saturday, answer, fund: 10_000_000n });
  // A block 120 s behind the wall clock (more by the time it is used): the preflight refuses it as BLOCK_STALE.
  const wall = BigInt(Math.floor(Date.now() / 1000));
  stale = S.vaultPrelude(C, { ...roles, time: wall - 120n, updatedAt: wall - 120n, answer, fund: 10_000_000n });
  // Paket 3: the same vault (same roles, same address) with no invest budget, in a healthy market.
  unfunded = S.vaultPrelude(C, { ...roles, time: T.open, answer });
  if (unfunded.vault !== open.vault) await harness('the unfunded vault is not at the same address');
  for (const [label, p] of [['open', open], ['saturday', sat], ['stale', stale], ['unfunded', unfunded]]) {
    if ((await S.preludeFails(pub, FIX, p.blocks)) >= 0) await harness(`prelude ${label} failed`);
  }
  vault = open.vault;
  info.times = { open: T.open, saturday: T.saturday };
  // The minimum the server enforces for free comes from the vault getter, as in chainSetup.
  minBuy = (await chain.vaultParams(chain.context(pub, { block: FIX, prelude: open.blocks }), vault)).limits.minBuy;

  // The facilitator works at head - 3 (EIP-3009 validity is checked against that block's time); the vault address
  // only receives USDC there, so it needs no code.
  [buyerA, buyerB, buyerC, poor] = [fresh(), fresh(), fresh(), fresh()];
  const funded = Object.fromEntries([buyerA, buyerB, buyerC].map((b) => [slotOf(b.address), toHex(1_000_000n, { size: 32 })]));
  fac = await startSimFacilitator({ pub, block: head, baseBlocks: [{ stateOverrides: { [USDC]: { stateDiff: funded } }, calls: [] }] });
  cleanup.push(fac.close);
  [usdcName, usdcVersion] = await Promise.all(['name', 'version'].map((f) => pub.readContract({ address: USDC, abi: usdcAbi, functionName: f })));

  const fakePub = chain.client(FAKE_RPC, 8453);
  slowPub = chain.client(await startSlowRpc(RPC, 700), 8453);
  appArgs = {
    network: NETWORK, vault, usdc: USDC, usdcDomain: { name: usdcName, version: usdcVersion }, price: PRICE, minBuy,
    tokens: [{ symbol: 'NVDAc', address: NVDAC }], facilitator: new HTTPFacilitatorClient({ url: fac.url, timeoutMs: SIM_VERIFY_MS }),
    settleFacilitator: new HTTPFacilitatorClient({ url: fac.url, timeoutMs: DEFAULT_LIMITS.settleTimeoutMs }),
    chainCtx: () => (mode.rpcDown ? chain.context(fakePub, { block: FIX }) : chain.context(pub, { block: FIX, prelude: (mode.saturday ? sat : mode.stale ? stale : mode.unfunded ? unfunded : open).blocks })),
    settlementProbe: chainSettlementProbe(probeClient(), USDC),
    limits: { unpaidPerMin: 100_000, paidPerMin: 100_000, verifyTimeoutMs: SIM_VERIFY_MS }, // the suite itself is one IP; limits get their own instance
    log: (l) => logs.push(l),
  };
  ({ app: mainApp, url: base } = await makeApp());
}

/** Served the way start() serves it (serve(): timeouts, connection cap). */
async function listen(app) {
  const s = serve(app, 0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  cleanup.push(() => new Promise((r) => { s.close(r); s.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${s.address().port}`, server: s };
}
async function makeApp(over = {}) {
  const app = createApp({ ...appArgs, ...over, limits: { ...appArgs.limits, ...(over.limits ?? {}) } });
  const { url, server } = await listen(app);
  return { app, url, server };
}
const slowCtx = () => chain.context(slowPub, { block: FIX, prelude: open.blocks });

// ------------------------------------------------------------------ helpers

const httpClient = (acct) => new x402HTTPClient(new x402Client().register('eip155:*', new ClientScheme(acct)));
/** A signed payment for PATH, built from the server's own 402. mutate(payload, required, client) may tamper. */
async function paymentFor(acct, mutate) {
  const r = await fetch(base + PATH);
  const body = await r.json().catch(() => undefined);
  const hc = httpClient(acct);
  const required = hc.getPaymentRequiredResponse((n) => r.headers.get(n), body);
  let payload = await hc.createPaymentPayload(required);
  if (mutate) payload = await mutate(structuredClone(payload), structuredClone(required), hc, acct);
  return { payload, headers: hc.encodePaymentSignatureHeader(payload) };
}
async function send(headers, url = base, path = PATH, init = {}) {
  let r;
  try {
    r = await fetch(url + path, { headers, ...init });
  } catch (e) {
    return { status: 0, body: {}, text: e.name, required: null, why: e.name, settle: null, settleRaw: null, cache: '', retryAfter: null, etag: null };
  }
  const text = await r.text();
  outputs.push(text);
  let body; try { body = JSON.parse(text); } catch { body = text; }
  const reqH = r.headers.get('payment-required');
  const settle = r.headers.get('payment-response');
  const required = reqH ? decodePaymentRequiredHeader(reqH) : null;
  return {
    status: r.status, body, text, required, why: required ? required.error : body?.error, settle: settle ? decodePaymentResponseHeader(settle) : null,
    settleRaw: settle, cache: r.headers.get('cache-control') ?? '', retryAfter: r.headers.get('retry-after'), etag: r.headers.get('etag'),
  };
}
/** An EIP-3009 TransferWithAuthorization signature on native USDC. */
function signAuth(acct, a) {
  return acct.signTypedData({
    domain: { name: usdcName, version: usdcVersion, chainId: 8453, verifyingContract: USDC },
    primaryType: 'TransferWithAuthorization',
    types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
    message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
  });
}
/** Re-sign an EIP-3009 authorization after changing it (a correctly signed but unacceptable payment). */
async function resign(payload, acct) {
  payload.payload.signature = await signAuth(acct, payload.payload.authorization);
  return payload;
}
/** The payer spends the nonce of auth on another transfer (to, value), landed in the simulated chain (T1). */
async function spendNonce(acct, auth, to, value) {
  const a = { ...auth, from: acct.address, to, value: value.toString() };
  const { r, s, v, yParity } = parseSignature(await signAuth(acct, a));
  const data = encodeFunctionData({
    abi: usdcAbi, functionName: 'transferWithAuthorization',
    args: [a.from, to, value, BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, Number(v ?? BigInt(yParity + 27)), r, s],
  });
  return fac.submit({ to: USDC, data });
}
async function readAfterSettlements(functionName, args) {
  const data = encodeFunctionData({ abi: usdcAbi, functionName, args });
  const [c] = (await fac.simulate([{ to: USDC, data }])).calls;
  return decodeFunctionResult({ abi: usdcAbi, functionName, data: c.returnData });
}
/** A raw HTTP request (fetch refuses a GET with a body, and adds Cache-Control: no-cache to a conditional GET). */
function rawRequest(url, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const req = http.request({ host: u.hostname, port: u.port, path, method, headers }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => { outputs.push(text); resolve({ status: res.statusCode, text, headers: res.headers }); });
    });
    req.on('error', (e) => resolve({ status: 0, text: e.message, headers: {} }));
    if (body) req.write(body);
    req.end();
  });
}
const events = (name) => logs.map(parse).filter((l) => l?.event === name);

// ------------------------------------------------------------------ A. free paths

async function freePaths() {
  const g = 'A free';
  const r = await fetch(base + PATH);
  const req = decodePaymentRequiredHeader(r.headers.get('payment-required'));
  const a = req.accepts?.[0] ?? {};
  info.paymentRequired = req;
  record(g, 'no payment -> 402 with Cache-Control no-store', r.status === 402 && (r.headers.get('cache-control') ?? '').includes('no-store'), `${r.status} ${r.headers.get('cache-control')}`);
  record(g, '402 asks for x402 v2 exact on eip155:8453, payTo = vault, asset = native USDC, 10000 units ($0.01), maxTimeoutSeconds 120 (T7)',
    req.x402Version === 2 && req.accepts.length === 1 && a.scheme === 'exact' && a.network === NETWORK && getAddress(a.payTo) === vault
      && getAddress(a.asset) === USDC && a.amount === '10000' && a.maxTimeoutSeconds === 120,
    `${a.scheme} ${a.network} payTo ${a.payTo} asset ${a.asset} amount ${a.amount} maxTimeoutSeconds ${a.maxTimeoutSeconds}`);
  record(g, '402 pins assetTransferMethod eip3009 and the on-chain USDC EIP-712 domain',
    a.extra?.assetTransferMethod === 'eip3009' && a.extra?.name === usdcName && a.extra?.version === usdcVersion, JSON.stringify(a.extra));
  record(g, '402 carries Bazaar discovery metadata (query params token, usd)',
    !!req.extensions?.bazaar?.info?.input?.queryParams?.token && !!req.extensions?.bazaar?.schema, Object.keys(req.extensions ?? {}).join(','));

  const proxied = await fetch(base + PATH, { headers: { 'X-Forwarded-Proto': 'https' } }); // fetch keeps its own Host
  const resUrl = decodePaymentRequiredHeader(proxied.headers.get('payment-required')).resource?.url ?? '';
  record(g, 'behind the loopback proxy (Caddy): the 402 resource URL takes the forwarded https scheme; direct stays http (T7)',
    resUrl.startsWith(`${base.replace('http://', 'https://')}/preflight?`) && (req.resource?.url ?? '').startsWith(`${base}/preflight?`), `${resUrl} | direct ${req.resource?.url}`);

  const hr = await fetch(`${base}/health`);
  const h = await hr.json();
  record(g, '/health is free: payTo, asset, minUsd from the vault, market state (open + New York time), no-store (Hermes #12)',
    getAddress(h.payTo) === vault && getAddress(h.asset) === USDC && h.assetTransferMethod === 'eip3009' && h.minUsd === '0.5'
      && typeof h.market?.open === 'boolean' && /^\d{4}-\d{2}-\d{2} \w{3} \d{2}:\d{2}$/.test(h.market?.newYork ?? '') && (hr.headers.get('cache-control') ?? '').includes('no-store'),
    `minUsd ${h.minUsd} market ${JSON.stringify(h.market)}`);

  const verifyBefore = fac.stats.verify;
  const bad = [];
  for (const qs of ['token=NVDAc&usd=abc', 'token=FOO&usd=0.5', 'token=NVDAc&usd=0', 'token=NVDAc&usd=0.0000001', 'token=NVDAc', 'usd=0.5', `token=${POOL}&usd=0.5`]) {
    bad.push(`${qs}:${(await fetch(`${base}/preflight?${qs}`)).status}`);
  }
  record(g, 'bad input -> 400 before any payment is asked (never 402, facilitator untouched)',
    bad.every((b) => b.endsWith(':400')) && fac.stats.verify === verifyBefore, bad.join(' '));
  const low = await send({}, base, '/preflight?token=NVDAc&usd=0.49');
  record(g, 'usd under the vault minimum ($0.49 < $0.50) -> 400 BELOW_MINIMUM for free, before payment (Hermes #12)',
    low.status === 400 && low.body.error === 'BELOW_MINIMUM' && low.body.minUsd === '0.5' && fac.stats.verify === verifyBefore, `${low.status} ${JSON.stringify(low.body)}`);
  record(g, 'parseUsd: 0.5, 1000000, 6 decimals ok; 7 decimals, 0, negative, exponent rejected',
    parseUsd('0.5') === 500_000n && parseUsd('1000000') === 1_000_000_000_000n && parseUsd('0.000001') === 1n
      && [parseUsd('0.0000001'), parseUsd('0'), parseUsd('-1'), parseUsd('1e3'), parseUsd('1000001')].every((v) => v === null));

  // T8: HEAD and other methods, a GET with a body, a v1 X-PAYMENT header.
  const pay = await paymentFor(buyerC);
  const v0 = fac.stats.verify; const st0 = fac.stats.settle;
  const head405 = await fetch(base + PATH, { method: 'HEAD', headers: pay.headers });
  const post405 = await send(pay.headers, base, PATH, { method: 'POST' });
  record(g, 'HEAD /preflight (even with a valid payment) and POST -> 405 Allow GET; nothing verified or settled (HEAD would pay for no body)',
    head405.status === 405 && head405.headers.get('allow') === 'GET' && post405.status === 405 && fac.stats.verify === v0 && fac.stats.settle === st0, `${head405.status} ${post405.status}`);
  const withBody = await rawRequest(base, PATH, { headers: { ...pay.headers, 'content-type': 'text/plain', 'content-length': '5' }, body: 'hello' });
  const chunked = await rawRequest(base, PATH, { headers: { 'transfer-encoding': 'chunked' }, body: 'hello' });
  record(g, 'GET with a body (Content-Length or chunked) -> 413, nothing verified (Hermes #15)',
    withBody.status === 413 && chunked.status === 413 && fac.stats.verify === v0, `${withBody.status} ${chunked.status} ${withBody.text}`);
  const v1 = await send({ 'X-PAYMENT': pay.headers['PAYMENT-SIGNATURE'] });
  record(g, 'a valid payment sent as v1 X-PAYMENT -> standard 402 "Payment required", never verified (v2 PAYMENT-SIGNATURE only; Hermes #10)',
    v1.status === 402 && v1.why === 'Payment required' && (v1.required?.accepts?.length ?? 0) === 1 && fac.stats.verify === v0 && fac.stats.settle === st0, `${v1.status} ${v1.why}`);

  // Hermes #7: the log is one JSON object per line, parsed values only; injected control characters cannot split it.
  await fetch(`${base}/preflight?token=NVDAc%0d%0aINJECT%22%7d&usd=0.5%0a`);
  await fetch(`${base}/preflight%0d%0aINJECT?token=NVDAc&usd=0.5`);
  const lines = logs.map((l) => [l, parse(l)]);
  const inj = lines.filter(([, o]) => o?.event === 'request' && o.status !== 402).slice(-2).map(([, o]) => o);
  record(g, 'request log: every line is one JSON object with no raw CR/LF; injected text never reaches it; token/usd are the parsed values (Hermes #7)',
    lines.every(([l, o]) => o && !/[\r\n]/.test(l)) && !logs.some((l) => l.includes('INJECT')) && inj.length === 2 && inj[0].token === null && inj[0].usd === null && inj[0].code === 'BAD_INPUT' && inj[1].path === 'other',
    JSON.stringify(inj));
}

// ------------------------------------------------------------------ B. paid paths

async function paidPaths() {
  const g = 'B paid';
  const s0 = fac.stats.settled;
  const pay = await paymentFor(buyerA);
  const ok = await send(pay.headers);
  record(g, 'valid payment -> 200 GO, settled once, Cache-Control no-store (Hermes #14)', ok.status === 200 && ok.body.verdict === 'GO' && ok.settle?.success === true && fac.stats.settled === s0 + 1 && ok.cache.includes('no-store'),
    `${ok.status} ${ok.body.verdict} ${chain.toJson(ok.body.reasons)} settled ${fac.stats.settled - s0} cache "${ok.cache}"`);
  const lim = ok.body.vault?.limits ?? {};
  record(g, 'GO = market GO + executable GO (vault.buy simulated from the agent); limits are JSON strings of the vault getters (Hermes #18)',
    ok.body.marketVerdict === 'GO' && ok.body.executableVerdict === 'GO' && ok.body.checks?.buy?.ok === true && typeof lim.deviationBps === 'string'
      && lim.deviationBps === '200' && lim.minBuy === '500000' && lim.capBps === '4000' && ok.body.request?.token === 'NVDAc' && ok.body.request?.usd === '0.5',
    `market ${ok.body.marketVerdict}, executable ${ok.body.executableVerdict}, buy gas ${ok.body.checks?.buy?.gasUsed}, deviationBps ${typeof lim.deviationBps} ${lim.deviationBps}`);
  record(g, 'source = the pinned block, time = its timestamp; the request has no clock (Hermes #12)', ok.body.source?.block === String(FIX) && ok.body.source?.blockTime === String(info.times.open));
  const pm = ok.body.premium ?? {};
  record(g, 'GO answer: premium of the probe fill over the NAV feed (USD strings, signed integer bps); no retryAfterSec, no Retry-After header',
    ['pricePerShareDex', 'pricePerShareFeed', 'premiumUsdPerShare', 'premiumUsdForOrder'].every((k) => /^-?\d+\.\d{6}$/.test(pm[k] ?? '')) && Number.isInteger(pm.premiumBps)
      && Math.abs(pm.premiumBps) <= 1 && !('retryAfterSec' in ok.body) && !('needsInflow' in ok.body) && !('retryAdvice' in ok.body) && ok.retryAfter === null,
    chain.toJson(pm));

  // Flag 6: the settlement is EIP-3009, so USDC emits AuthorizationUsed and Transfer(buyer -> vault, price).
  const auth = pay.payload.payload.authorization;
  const rc = fac.receipts.get(ok.settle?.transaction);
  const ev = parseEventLogs({ abi: usdcAbi, logs: (rc?.logs ?? []).filter((l) => getAddress(l.address) === USDC) });
  const used = ev.find((e) => e.eventName === 'AuthorizationUsed');
  const tr = ev.find((e) => e.eventName === 'Transfer');
  record(g, 'settlement emits AuthorizationUsed(buyer, nonce) + Transfer(buyer -> vault, 10000) from native USDC (flag 6)',
    used && getAddress(used.args.authorizer) === buyerA.address && used.args.nonce === auth.nonce
      && tr && getAddress(tr.args.from) === buyerA.address && getAddress(tr.args.to) === vault && tr.args.value === PRICE,
    ev.map((e) => e.eventName).join(','));
  record(g, 'after settlement: authorizationState(buyer, nonce) = true, vault holds the price',
    (await readAfterSettlements('authorizationState', [buyerA.address, auth.nonce])) === true && (await readAfterSettlements('balanceOf', [vault])) === PRICE);

  // Hermes #2: a retry with the same authorization gets the cached answer; it never pays twice.
  const v0 = fac.stats.verify; const st0 = fac.stats.settle;
  const again = await send(pay.headers);
  record(g, 'retry of the settled payment -> the same 200 body and PAYMENT-RESPONSE from the cache; no verify, no settle (Hermes #2)',
    again.status === 200 && again.text === ok.text && again.settleRaw === ok.settleRaw && fac.stats.verify === v0 && fac.stats.settle === st0 && fac.stats.settled === s0 + 1,
    `${again.status} same body ${again.text === ok.text} same receipt ${again.settleRaw === ok.settleRaw}`);
  const other = await send(pay.headers, base, PATH_OTHER);
  record(g, 'the same authorization for another request (usd 0.6) -> standard 402 (PAYMENT-REQUIRED, no-store) authorization_already_used, facilitator not asked (Hermes #4)',
    other.status === 402 && other.why === 'authorization_already_used' && other.required?.accepts?.[0]?.payTo && other.cache.includes('no-store') && fac.stats.verify === v0,
    `${other.status} ${other.why} cache "${other.cache}"`);
  const { url: base2 } = await makeApp(); // fresh guard and cache: proves the facilitator + USDC layer rejects it too
  const again2 = await send(pay.headers, base2);
  record(g, 'replay on a fresh server instance -> 402 from the facilitator (USDC nonce already used), not settled', again2.status === 402 && fac.stats.verify === v0 + 1 && fac.stats.settled === s0 + 1, `${again2.status} ${again2.why}`);

  // Hermes r2 #10: no ETag, and conditional headers never turn a paid answer into an empty 304. Through a raw client:
  // fetch adds Cache-Control: no-cache to any conditional request, and Express never answers 304 to that, so a fetch
  // here would pass even with the headers kept (that is how the conditional-304 mutant slipped through round 2).
  const cond = (headers) => rawRequest(base, PATH, { headers }).then((r) => ({ ...r, body: parse(r.text) ?? {}, etag: r.headers.etag ?? null }));
  const cond1 = await cond({ ...pay.headers, 'If-None-Match': '*' });
  const cond2 = await cond({ ...pay.headers, 'If-Modified-Since': new Date(Date.now() + 86_400_000).toUTCString() });
  const payCond = await paymentFor(buyerB);
  const condNew = await cond({ ...payCond.headers, 'If-None-Match': '*' });
  record(g, 'no ETag on paid answers; a retry with If-None-Match: * or If-Modified-Since, and a new payment with If-None-Match: * (raw HTTP, no Cache-Control, as curl sends them) -> 200 with the full body, never a 304 (which would be settled with no body) (Hermes r2 #10)',
    !ok.etag && !again.etag && cond1.status === 200 && cond1.text === ok.text && cond2.status === 200 && cond2.text === ok.text
      && condNew.status === 200 && condNew.body.verdict === 'GO' && !condNew.etag && fac.stats.settled === s0 + 2,
    `etag ${ok.etag} / retries ${cond1.status} ${cond2.status} / new ${condNew.status} ${condNew.body.verdict}`);
  // Hermes r2 #11: the cache is keyed on the canonical amount and token, not the raw query text.
  const v0b = fac.stats.verify;
  const canon = await send(pay.headers, base, '/preflight?token=NVDAc&usd=0.50');
  const canon2 = await send(pay.headers, base, '/preflight?token=nvdac&usd=00.500000');
  record(g, 'the same authorization with usd=0.50, or token=nvdac&usd=00.500000 -> the same cached 200 (one request: $0.50 of NVDAc); the answer says usd "0.5" (Hermes r2 #11)',
    canon.status === 200 && canon.text === ok.text && canon2.status === 200 && canon2.text === ok.text && ok.body.request?.usd === '0.5' && fac.stats.verify === v0b,
    `${canon.status} ${canon2.status} usd ${ok.body.request?.usd}`);
  // T2: two concurrent requests with one authorization: one is answered, the other gets 409 without reaching verify.
  const payB = await paymentFor(buyerB);
  const v1 = fac.stats.verify;
  const both = await Promise.all([send(payB.headers), send(payB.headers)]);
  const conflict = both.find((x) => x.status === 409);
  record(g, 'same payment twice concurrently -> one 200, one 409 PAYMENT_IN_FLIGHT + Retry-After within the time its first request can still take (verify + chain read + settle bounds); verify === v+1, one settlement (T2, Hermes #4, r2 #12)',
    both.map((x) => x.status).sort().join() === '200,409' && conflict?.body.error === 'PAYMENT_IN_FLIGHT' && Number(conflict?.retryAfter) >= 1
      && Number(conflict?.retryAfter) <= (SIM_VERIFY_MS + DEFAULT_LIMITS.handlerTimeoutMs + DEFAULT_LIMITS.settleTimeoutMs) / 1000 && fac.stats.verify === v1 + 1 && fac.stats.settled === s0 + 3,
    `${both.map((x) => `${x.status} ${x.why ?? x.body.verdict}`).join(' / ')} Retry-After ${conflict?.retryAfter} verify +${fac.stats.verify - v1}`);

  // Hermes #1: the nonce must be 32 bytes of lowercase hex; anything else is refused before the facilitator.
  const v2 = fac.stats.verify;
  const nonces = [
    ['66 hex digits', (n) => `${n}ab`], ['63 hex digits', (n) => n.slice(0, -1)], ['upper case', (n) => `0x${n.slice(2).toUpperCase()}`], ['not hex', (n) => `${n.slice(0, -2)}zz`],
  ];
  const nres = [];
  for (const [label, f] of nonces) {
    const { headers } = await paymentFor(buyerA, (p) => { p.payload.authorization.nonce = f(p.payload.authorization.nonce); return p; });
    const r = await send(headers);
    nres.push(`${label}: ${r.status} ${r.why}${r.required?.accepts?.length === 1 ? '' : ' (no accepts)'}`);
  }
  record(g, 'nonce too long, too short, upper case or not hex -> standard 402 invalid_nonce with accepts; never verified; no hold left (Hermes #1)',
    nres.every((x) => x.endsWith(': 402 invalid_nonce')) && fac.stats.verify === v2 && heldSize(mainApp) === 0, nres.join(' / '));

  // Broken or unacceptable payments: 402, nothing settled, the handler never runs (T3: settle and failedSettle too).
  const s1 = fac.stats.settled; const st1 = fac.stats.settle; const fs1 = fac.stats.failedSettle; // after A, the conditional one and the pair
  const attacker = fresh().address;
  const broken = [
    ['amount changed after signing', (p) => { p.payload.authorization.value = '1'; return p; }],
    ['recipient changed after signing', (p) => { p.payload.authorization.to = attacker; return p; }],
    ['signature byte flipped', (p) => { const s = p.payload.signature; p.payload.signature = `${s.slice(0, 10)}${s[10] === 'a' ? 'b' : 'a'}${s.slice(11)}`; return p; }],
    ['correctly signed for 1 unit instead of 10000', (p, r, hc, acct) => { p.payload.authorization.value = '1'; return resign(p, acct); }],
    ['correctly signed to another payTo', async (p, r, hc) => { r.accepts[0].payTo = attacker; return hc.createPaymentPayload(r); }],
    ['correctly signed, expires in 3 seconds', (p, r, hc, acct) => { p.payload.authorization.validBefore = String(Math.floor(Date.now() / 1000) + 3); return resign(p, acct); }],
    ['permit2 instead of eip3009 in accepted', (p) => { p.accepted.extra.assetTransferMethod = 'permit2'; return p; }],
  ];
  for (const [label, mutate] of broken) {
    const { headers } = await paymentFor(buyerA, mutate);
    const r = await send(headers);
    record(g, `${label} -> 402; settle never called, nothing settled or failed (T3)`, r.status === 402 && fac.stats.settled === s1 && fac.stats.settle === st1 && fac.stats.failedSettle === fs1,
      `${r.status} ${r.why} settle +${fac.stats.settle - st1} failedSettle +${fac.stats.failedSettle - fs1}`);
  }
  const p2 = await paymentFor(poor);
  const r2 = await send(p2.headers);
  record(g, 'buyer without USDC -> 402, settle never called', r2.status === 402 && fac.stats.settled === s1 && fac.stats.settle === st1, `${r2.status} ${r2.why}`);
  const r3 = await send({ 'PAYMENT-SIGNATURE': 'not-base64!' });
  record(g, 'garbage payment header -> 402', r3.status === 402 && fac.stats.settled === s1 && fac.stats.settle === st1, `${r3.status} ${r3.why}`);

  // RPC down: 503 (never GO), not charged; the same authorization works once the RPC is back.
  const payC = await paymentFor(buyerA);
  mode.rpcDown = true;
  const st2 = fac.stats.settle;
  const down = await send(payC.headers);
  mode.rpcDown = false;
  record(g, 'RPC down after a valid payment -> 503 NO_GO unavailable DATA_UNAVAILABLE, no-store, settle never called (not charged)',
    down.status === 503 && down.body.verdict === 'NO_GO' && down.body.unavailable === true && codesOf(down.body).join() === 'DATA_UNAVAILABLE'
      && fac.stats.settle === st2 && fac.stats.settled === s1 && !down.settle && down.cache.includes('no-store'),
    `${down.status} ${down.body.verdict} ${codesOf(down.body)}`);
  const downLog = events('preflight_unavailable').at(-1);
  record(g, 'RPC URL with a key: the 503 body has only the code; the JSON log has the detail with the whole URL cut, host too (Hermes #15, #16, server #6)',
    !down.text.includes('FAKEKEY') && !down.text.includes('URL') && !!downLog && downLog.detail.includes('[url]') && !/127\.0\.0\.1:9(?!\d)/.test(downLog.detail) && !downLog.detail.includes('FAKEKEY'),
    downLog?.detail?.slice(0, 120));
  const retry = await send(payC.headers);
  record(g, 'same payment retried after the RPC is back -> 200, settled once', retry.status === 200 && retry.body.verdict === 'GO' && fac.stats.settled === s1 + 1, `${retry.status} ${retry.body.verdict}`);

  // NO_GO is a paid answer. Saturday = a prelude block on a Saturday: the block's time decides, not the request.
  mode.saturday = true;
  const satR = await send((await paymentFor(buyerB)).headers);
  mode.saturday = false;
  record(g, 'Saturday block -> 200 NO_GO MARKET_CLOSED (executable GO: the vault ignores hours), settled (the verdict is what is sold)',
    satR.status === 200 && satR.body.verdict === 'NO_GO' && codesOf(satR.body).join() === 'MARKET_CLOSED' && satR.body.executableVerdict === 'GO' && fac.stats.settled === s1 + 2,
    `${satR.status} ${satR.body.verdict} ${codesOf(satR.body)} executable ${satR.body.executableVerdict}`);
  const satNext = chain.nextMarketOpen(info.times.saturday);
  record(g, 'Saturday NO_GO: retryAfterSec = seconds from the block time to the next NYSE open, advisory note, in the body only (no Retry-After on a 200)',
    satR.body.retryAfterSec === Number(satNext - info.times.saturday) && satR.body.retryAdvice?.advisory === true && /^advisory/.test(satR.body.retryAdvice?.note ?? '')
      && satR.body.retryAdvice?.byReason?.MARKET_CLOSED === satR.body.retryAfterSec && satR.body.agentVerdict?.needsInflow === false && !('needsInflow' in satR.body) && satR.retryAfter === null,
    `retryAfterSec ${satR.body.retryAfterSec} want ${satNext - info.times.saturday}, header ${satR.retryAfter}`);
  record(g, 'RPC down (DATA_UNAVAILABLE) -> retryAfterSec null, no Retry-After header (no known end)', down.body.retryAfterSec === null && down.retryAfter === null, `${down.body.retryAfterSec} ${down.retryAfter}`);

  // A block too far behind the wall clock: 503 BLOCK_STALE, not charged, the advisory 15 s also as Retry-After.
  mode.stale = true;
  const stSettle = fac.stats.settle;
  const blk = await send((await paymentFor(buyerB)).headers);
  mode.stale = false;
  record(g, 'stale block after a valid payment -> 503 BLOCK_STALE, retryAfterSec 15 and Retry-After: 15, settle never called (not charged)',
    blk.status === 503 && codesOf(blk.body).join() === 'BLOCK_STALE' && blk.body.retryAfterSec === 15 && blk.body.agentVerdict?.needsInflow === false && blk.retryAfter === '15' && fac.stats.settle === stSettle,
    `${blk.status} ${codesOf(blk.body)} retryAfterSec ${blk.body.retryAfterSec} header ${blk.retryAfter}`);
  record(g, 'every reason in every answer is a stable code with structured fields, no raw detail text (Hermes #16)',
    [ok, satR, down].every((x) => (x.body.reasons ?? []).every((r) => /^[A-Za-z_]+$/.test(r.code) && !('detail' in r))));

  // The standard x402 fetch client against this server.
  const pf = wrapFetchWithPayment(fetch, new x402Client().register('eip155:*', new ClientScheme(buyerB)));
  const std = await pf(base + PATH);
  const stdBody = await std.json();
  record(g, '@x402/fetch client pays and gets 200 GO', std.status === 200 && stdBody.verdict === 'GO' && fac.stats.settled === s1 + 3, `${std.status} ${stdBody.verdict}`);
  record(g, 'exactly 6 settlements so far: A, the conditional request, the concurrent pair once, the retry after the RPC, Saturday, the fetch client (T7)', fac.stats.settled === 6, `settled ${fac.stats.settled}`);
  record(g, `vault balance after all settlements = ${fac.stats.settled} x price`, (await readAfterSettlements('balanceOf', [vault])) === BigInt(fac.stats.settled) * PRICE);

  const reqLines = events('request');
  record(g, 'request log: one JSON line per request, no payment header content; no hold left behind',
    reqLines.length > 20 && !logs.some((l) => l.includes(pay.headers['PAYMENT-SIGNATURE'].slice(0, 40)) || /signature/i.test(l)) && heldSize(mainApp) === 0,
    `${reqLines.length} request lines, e.g. ${JSON.stringify(reqLines.find((l) => l.verdict === 'GO'))}`);

  // Paket 3: the buyer pays for the market, not for the vault's wallet. Same market, the vault without an invest budget.
  const sU = fac.stats.settled;
  mode.unfunded = true;
  const unf = await send((await paymentFor(buyerB)).headers);
  mode.unfunded = false;
  const agentCodes = (unf.body.agentVerdict?.reasons ?? []).map((r) => r.code);
  record(g, 'healthy market, vault with no budget -> 200 verdict GO (market, alias marketVerdict), no reasons; the vault\'s ExceedsBudget only in agentVerdict (needsInflow true); settled',
    unf.status === 200 && unf.body.verdict === 'GO' && unf.body.marketVerdict === 'GO' && codesOf(unf.body).length === 0
      && unf.body.agentVerdict?.verdict === 'NO_GO' && agentCodes.join() === 'ExceedsBudget' && unf.body.agentVerdict?.needsInflow === true
      && unf.body.executableVerdict === 'NO_GO' && fac.stats.settled === sU + 1,
    `${unf.status} verdict ${unf.body.verdict} reasons ${codesOf(unf.body)} agent ${unf.body.agentVerdict?.verdict} ${agentCodes} needsInflow ${unf.body.agentVerdict?.needsInflow}`);
  record(g, 'a market GO carries no retry fields and no top-level needsInflow, whatever the vault says',
    !('retryAfterSec' in unf.body) && !('retryAdvice' in unf.body) && !('needsInflow' in unf.body) && unf.retryAfter === null);
}

// ------------------------------------------------------------------ C. faults, limits (each on its own instance)

async function faultPaths() {
  const g = 'C faults';
  const fast = { paidPerMin: 1000, unpaidPerMin: 1000 };
  const xff = (ip) => ({ 'X-Forwarded-For': ip });
  const nonceOf = (pay) => pay.payload.payload.authorization.nonce;
  const reasonOf = (x) => JSON.stringify([x.why, x.body, x.settle]);
  const attacker = fresh().address;

  // 500 from the handler: a code for the buyer, redacted detail in the log, nothing settled, hold released.
  const boom = await makeApp({ chainCtx: () => { throw new Error('boom near https://k3y-secret.example.org/v2/SECRETPATH'); } });
  const payE = await paymentFor(buyerC);
  const st0 = fac.stats.settle;
  const e500 = await send(payE.headers, boom.url);
  const errLog = events('error').at(-1);
  record(g, 'handler throws -> 500 INTERNAL_ERROR, no-store, settle never called, hold released, log redacted (T8)',
    e500.status === 500 && e500.body.error === 'INTERNAL_ERROR' && e500.cache.includes('no-store') && fac.stats.settle === st0 && heldSize(boom.app) === 0
      && !!errLog && errLog.detail.includes('[url]') && !e500.text.includes('boom'),
    `${e500.status} ${JSON.stringify(e500.body)} log ${errLog?.detail}`);

  // Hermes #5 + #1: the buyer leaves while the chain is read -> 499, not settled, hold gone as soon as the socket closes.
  const slow = await makeApp({ chainCtx: slowCtx, limits: fast });
  const payAb = await paymentFor(buyerC);
  const ac = new AbortController();
  const s1 = fac.stats.settle; const sd1 = fac.stats.settled;
  const pending = fetch(slow.url + PATH, { headers: payAb.headers, signal: ac.signal }).then(() => 'answered', (e) => e.name);
  const heldNow = await waitFor(() => heldSize(slow.app) === 1, 5000, 10);
  await sleep(400);
  ac.abort();
  const how = await pending;
  const released = await waitFor(() => heldSize(slow.app) === 0 && paymentStats(slow.app).inFlight === 0, 2000, 10);
  const closed = await waitFor(() => events('client_closed').length > 0, 30_000);
  await sleep(500);
  record(g, 'buyer aborts mid-read -> hold and in-flight slot released on close at once, handler answers 499 (client_closed), settle never called (Hermes #1, #5)',
    heldNow && how === 'AbortError' && released && closed && fac.stats.settle === s1 && fac.stats.settled === sd1,
    `held ${heldNow} ${how} released ${released} client_closed ${closed} settle +${fac.stats.settle - s1}`);
  const afterAbort = await send(payAb.headers);
  record(g, 'the same authorization after the abort -> 200 on the next try, settled once (the abort charged nothing)',
    afterAbort.status === 200 && fac.stats.settled === sd1 + 1, `${afterAbort.status} ${afterAbort.body.verdict}`);

  // Hermes r2 #1, #2, #12: the buyer leaves while the facilitator settles. The hold and the slot stay until the
  // settlement ends (a retry meanwhile -> 409, Retry-After = the settle time left); the answer is cached the moment it
  // settles, so the retry after it gets 200 with that body. Settled once, verified once.
  const fs8 = await makeApp({ limits: { ...fast, settleTimeoutMs: 8000 } });
  const payS = await paymentFor(buyerC);
  const vS = fac.stats.verify; const stS = fac.stats.settle; const sdS = fac.stats.settled;
  fac.faults.settle = 'delay-before';
  fac.faults.delayMs = 3000;
  const acS = new AbortController();
  const gone = fetch(fs8.url + PATH, { headers: payS.headers, signal: acS.signal }).then(() => 'answered', (e) => e.name);
  const settling = await waitFor(() => fac.stats.settle === stS + 1, 30_000, 10);
  acS.abort();
  const goneHow = await gone;
  await sleep(100);
  const during = await send(payS.headers, fs8.url);
  const oneSlot = await waitFor(() => paymentStats(fs8.app).inFlight === 1, 1000, 5);
  const heldDuring = heldSize(fs8.app);
  const landedS = await waitFor(() => fac.stats.settled === sdS + 1, 15_000, 20);
  const freed = await waitFor(() => heldSize(fs8.app) === 0 && paymentStats(fs8.app).inFlight === 0, 5000, 20);
  fac.faults.settle = null;
  record(g, 'buyer aborts during settlement -> the hold stays: a retry meanwhile gets 409 PAYMENT_IN_FLIGHT, Retry-After = settle time left (7..8 s of 8), no second verify; hold and slot released once it settles (Hermes r2 #2, #12)',
    settling && goneHow === 'AbortError' && during.status === 409 && during.body.error === 'PAYMENT_IN_FLIGHT' && Number(during.retryAfter) >= 7 && Number(during.retryAfter) <= 8
      && oneSlot && heldDuring === 1 && landedS && freed && fac.stats.verify === vS + 1,
    `${goneHow} / ${during.status} ${during.body.error} Retry-After ${during.retryAfter} slot ${oneSlot} held ${heldDuring} landed ${landedS} freed ${freed}`);
  const afterS = await send(payS.headers, fs8.url);
  const afterS2 = await send(payS.headers, fs8.url);
  record(g, 'the retry after that settlement -> 200 GO from the answer cached when it settled (not lost with the socket), PAYMENT-RESPONSE = its tx, same body twice; settled once, verified once (Hermes r2 #1)',
    afterS.status === 200 && afterS.body.verdict === 'GO' && afterS.body.request?.usd === '0.5' && afterS2.text === afterS.text && fac.receipts.get(afterS.settle?.transaction)?.status === 'success'
      && fac.stats.settle === stS + 1 && fac.stats.settled === sdS + 1 && fac.stats.verify === vS + 1,
    `${afterS.status} ${afterS.body.verdict} same ${afterS2.text === afterS.text} settle +${fac.stats.settle - stS} verify +${fac.stats.verify - vS}`);

  // Hermes #9: the facilitator settles but its answer is lost -> the chain says paid -> answer + the real receipt.
  const fx = await makeApp({ limits: { ...fast, settleTimeoutMs: 8000 } });
  const payL = await paymentFor(buyerA);
  const v0 = fac.stats.verify; const s2 = fac.stats.settle; const sd2 = fac.stats.settled;
  fac.faults.settle = 'error-after';
  const lost = await send(payL.headers, fx.url);
  fac.faults.settle = null;
  const lostRc = fac.receipts.get(lost.settle?.transaction);
  const lostLog = events('settle_unknown').find((l) => l.nonce === nonceOf(payL));
  record(g, 'settle answer lost after settling -> chain says paid -> 200 + PAYMENT-RESPONSE with the real tx; settle_unknown logged (Hermes #9)',
    lost.status === 200 && lost.body.verdict === 'GO' && lost.settle?.success === true && lostRc?.status === 'success' && fac.stats.settled === sd2 + 1
      && lostLog?.probe === 'paid' && lostLog?.cause === 'error' && paymentStats(fx.app).settleRecovered === 1,
    `${lost.status} tx ${lost.settle?.transaction?.slice(0, 12)} log ${lostLog?.cause}/${lostLog?.probe}`);
  const lostAgain = await send(payL.headers, fx.url);
  record(g, 'retry with that authorization -> same body + receipt from the cache; verify and settle not called again (Hermes #2)',
    lostAgain.status === 200 && lostAgain.text === lost.text && lostAgain.settle?.transaction === lost.settle?.transaction && fac.stats.verify === v0 + 1 && fac.stats.settle === s2 + 1,
    `${lostAgain.status} verify +${fac.stats.verify - v0} settle +${fac.stats.settle - s2}`);

  // Settle hangs after settling: our timeout fires, the chain says paid.
  const fh = await makeApp({ limits: { ...fast, settleTimeoutMs: 8000 } });
  const payH = await paymentFor(buyerB);
  const sd3 = fac.stats.settled;
  fac.faults.settle = 'hang-after';
  const hung = await send(payH.headers, fh.url);
  fac.faults.settle = null;
  const hungLog = events('settle_unknown').find((l) => l.nonce === nonceOf(payH));
  record(g, 'settle times out after settling -> chain says paid -> 200 + receipt; settle_unknown cause timeout (Hermes #9)',
    hung.status === 200 && hung.settle?.success === true && fac.receipts.get(hung.settle?.transaction)?.status === 'success' && fac.stats.settled === sd3 + 1 && hungLog?.cause === 'timeout' && hungLog?.probe === 'paid',
    `${hung.status} log ${hungLog?.cause}/${hungLog?.probe}`);

  // Settle still running when our timeout fires, nothing on chain yet -> 502 PENDING; it lands later; a retry gets it.
  const fp = await makeApp({ limits: { ...fast, settleTimeoutMs: 1000 } });
  const payP = await paymentFor(buyerC);
  const v3 = fac.stats.verify; const s3 = fac.stats.settle; const sd4 = fac.stats.settled;
  fac.faults.settle = 'delay-before';
  fac.faults.delayMs = 2500;
  const pend = await send(payP.headers, fp.url);
  const landed = await waitFor(() => paymentStats(fp.app).settledLate === 1, 30_000, 100);
  fac.faults.settle = null;
  record(g, 'settle slower than our timeout, nothing on chain yet -> 502 SETTLEMENT_PENDING ("retry the same payment"), then it lands (settledLate)',
    pend.status === 502 && /^SETTLEMENT_PENDING/.test(pend.body.error ?? '') && landed && fac.stats.settled === sd4 + 1, `${pend.status} ${pend.body.error} landed ${landed}`);
  const pendAgain = await send(payP.headers, fp.url);
  record(g, 'retry after it landed -> 200 with the late receipt, from the cache: no new verify or settle (Hermes #2, #9)',
    pendAgain.status === 200 && pendAgain.body.verdict === 'GO' && fac.receipts.get(pendAgain.settle?.transaction)?.status === 'success' && fac.stats.verify === v3 + 1 && fac.stats.settle === s3 + 1,
    `${pendAgain.status} verify +${fac.stats.verify - v3} settle +${fac.stats.settle - s3}`);

  // Hermes r2 #3: the facilitator broadcasts, then fails. Nothing is on chain yet, so the nonce reads unused; a 402
  // would have the buyer sign a second payment while the first transfer is still coming.
  const fb = await makeApp({ limits: fast });
  const payB = await paymentFor(buyerA);
  const vB = fac.stats.verify; const stB = fac.stats.settle; const sdB = fac.stats.settled;
  fac.faults.settle = 'fail-after-broadcast';
  fac.faults.delayMs = 4000;
  const fab = await send(payB.headers, fb.url);
  const early = await send(payB.headers, fb.url);
  const fabLog = events('settle_unknown').find((l) => l.nonce === nonceOf(payB) && l.cause !== 'retry');
  const landedB = await waitFor(() => fac.stats.settled === sdB + 1, 30_000, 50);
  fac.faults.settle = null;
  record(g, 'fail after broadcast (nonce still unused when asked) -> 502 SETTLEMENT_PENDING, not 402; a retry before it lands -> 502 PENDING + Retry-After, no new verify or settle; failedSettle 0 (Hermes r2 #3, #7)',
    fab.status === 502 && /^SETTLEMENT_PENDING/.test(fab.body.error ?? '') && early.status === 502 && /^SETTLEMENT_PENDING/.test(early.body.error ?? '') && Number(early.retryAfter) >= 1
      && fabLog?.probe === 'unused' && paymentStats(fb.app).failedSettle === 0 && fac.stats.verify === vB + 1 && fac.stats.settle === stB + 1 && landedB,
    `${fab.status} ${fab.body.error} / early ${early.status} Retry-After ${early.retryAfter} probe ${fabLog?.probe} landed ${landedB}`);
  const fabRetry = await send(payB.headers, fb.url);
  record(g, 'once that transfer lands, the retry -> 200 + the receipt of that one transaction; settled once, no second payment asked',
    fabRetry.status === 200 && fabRetry.settle?.success === true && fac.receipts.get(fabRetry.settle?.transaction)?.status === 'success' && fac.stats.settled === sdB + 1
      && fac.stats.settle === stB + 1 && fac.stats.verify === vB + 1,
    `${fabRetry.status} tx ${fabRetry.settle?.transaction?.slice(0, 12)} settled +${fac.stats.settled - sdB}`);

  // Hermes r2 #3, #7: the facilitator answers 5xx and sends nothing. Pending until the authorization can never be used,
  // then 402 authorization_expired (not charged; a new payment is safe). A facilitator error counts against no one.
  const ff = await makeApp({ limits: fast });
  const payF = await paymentFor(buyerA, (p, r, hc, acct) => { p.payload.authorization.validBefore = String(Math.floor(Date.now() / 1000) + 12); return resign(p, acct); });
  const vF = fac.stats.verify; const stF = fac.stats.settle; const sdF = fac.stats.settled;
  fac.faults.settle = 'fail';
  const f5 = await send(payF.headers, ff.url);
  fac.faults.settle = null;
  const f5again = await send(payF.headers, ff.url);
  const unhealthyLog = events('facilitator_unhealthy').at(-1);
  record(g, 'facilitator 5xx on settle, nothing sent -> 502 SETTLEMENT_PENDING (no facilitator text), facilitator_unhealthy logged, failedSettle 0; retry while still valid -> 502 PENDING + Retry-After, no new verify or settle (Hermes r2 #3, #7)',
    f5.status === 502 && /^SETTLEMENT_PENDING/.test(f5.body.error ?? '') && !f5.text.includes('sim fault') && unhealthyLog?.op === 'settle' && paymentStats(ff.app).failedSettle === 0
      && paymentStats(ff.app).facilitatorErrors === 1 && f5again.status === 502 && Number(f5again.retryAfter) >= 1 && fac.stats.verify === vF + 1 && fac.stats.settle === stF + 1,
    `${f5.status} ${f5.body.error} / ${f5again.status} Retry-After ${f5again.retryAfter} unhealthy ${unhealthyLog?.op}/${unhealthyLog?.cause}`);
  const vbF = Number(payF.payload.payload.authorization.validBefore);
  await waitFor(() => Math.floor(Date.now() / 1000) > vbF, 30_000, 200);
  const expired = await send(payF.headers, ff.url);
  record(g, 'once validBefore has passed at the latest block with the nonce unused -> 402 authorization_expired (it can never be used: paying again is safe); nothing settled (Hermes r2 #3)',
    expired.status === 402 && expired.why === 'authorization_expired' && fac.stats.settled === sdF && fac.stats.settle === stF + 1 && paymentStats(ff.app).cached === 0,
    `${expired.status} ${expired.why} settled +${fac.stats.settled - sdF}`);

  // A settle transaction mined and reverted is final: 402 settle_failed, counted. The authorization is still valid,
  // so it pays on the next try.
  const fr = await makeApp({ limits: fast });
  const payR = await paymentFor(buyerA);
  const sdR = fac.stats.settled;
  fac.faults.settle = 'revert';
  const rv = await send(payR.headers, fr.url);
  fac.faults.settle = null;
  record(g, 'settle transaction mined and reverted, nonce unused -> 402 settle_failed with that tx in PAYMENT-RESPONSE (no facilitator text), failedSettle counted, settle_failed logged (Hermes #13, r2 #7)',
    rv.status === 402 && reasonOf(rv).includes('settle_failed') && fac.receipts.get(rv.settle?.transaction)?.status === 'reverted' && paymentStats(fr.app).failedSettle === 1 && !rv.text.includes('sim fault') && events('settle_failed').some((l) => l.nonce === nonceOf(payR)),
    `${rv.status} ${reasonOf(rv).slice(0, 160)} failedSettle ${paymentStats(fr.app).failedSettle}`);
  const rvRetry = await send(payR.headers, fr.url);
  record(g, 'the same authorization after the reverted settle -> 200, settled once (nonce still unused)', rvRetry.status === 200 && fac.stats.settled === sdR + 1, `${rvRetry.status}`);

  // Chain unreadable when the settle answer is lost -> 502 UNKNOWN, retry 503 while still unknown, then the receipt.
  const fu = await makeApp({ limits: { ...fast, settleTimeoutMs: 8000 } });
  const payU = await paymentFor(buyerB);
  const v4 = fac.stats.verify; const sd6 = fac.stats.settled;
  fac.faults.settle = 'error-after';
  probeMode.down = true;
  const unk = await send(payU.headers, fu.url);
  fac.faults.settle = null;
  const unk2 = await send(payU.headers, fu.url);
  probeMode.down = false;
  const unk3 = await send(payU.headers, fu.url);
  const unkLog = events('settle_unknown').filter((l) => l.nonce === nonceOf(payU));
  record(g, 'settle answer lost + chain unreadable -> 502 SETTLEMENT_UNKNOWN; retry while unknown -> 503 + Retry-After; chain back -> 200 + receipt; settled once (Hermes #9)',
    unk.status === 502 && /^SETTLEMENT_UNKNOWN/.test(unk.body.error ?? '') && unk2.status === 503 && Number(unk2.retryAfter) > 0 && unk3.status === 200 && unk3.settle?.success === true
      && fac.stats.settled === sd6 + 1 && fac.stats.verify === v4 + 1 && unkLog.length >= 3 && unkLog.every((l) => !JSON.stringify(l).includes('PROBEKEY')),
    `${unk.status} / ${unk2.status} / ${unk3.status} settled +${fac.stats.settled - sd6} logs ${unkLog.map((l) => l.probe).join(',')}`);

  // T1: the payer spends the same nonce on a transfer to someone else between our verify and our settle. The nonce
  // reads used, but there is no Transfer to the vault -> 402 authorization_used_elsewhere, counted, never 200.
  const ue = await makeApp({ chainCtx: slowCtx, limits: fast });
  const payUE = await paymentFor(buyerB);
  const authUE = payUE.payload.payload.authorization;
  const vU = fac.stats.verify; const sdU = fac.stats.settled;
  const ueP = send(payUE.headers, ue.url);
  const verified = await waitFor(() => fac.stats.verify === vU + 1, 15_000, 10);
  await spendNonce(buyerB, authUE, attacker, BigInt(authUE.value));
  const ueR = await ueP;
  record(g, 'payer spends the same nonce on a transfer to another address between verify and settle -> 402 authorization_used_elsewhere (never 200), failedSettle counted (T1)',
    verified && ueR.status === 402 && reasonOf(ueR).includes('authorization_used_elsewhere') && fac.stats.settled === sdU && paymentStats(ue.app).failedSettle === 1
      && events('settle_unknown').some((l) => l.nonce === authUE.nonce && l.probe === 'used_elsewhere'),
    `${ueR.status} ${reasonOf(ueR).slice(0, 160)} failedSettle ${paymentStats(ue.app).failedSettle}`);
  const payAmt = await paymentFor(buyerC);
  const authAmt = payAmt.payload.payload.authorization;
  await spendNonce(buyerC, authAmt, vault, 1n);
  const probe = chainSettlementProbe(probeClient(), USDC);
  const at = Math.floor(Date.now() / 1000);
  const [pTo, pAmt, pPaid, pExp, pRev, pOpen] = await Promise.all([
    probe({ payer: buyerB.address, nonce: authUE.nonce, payTo: vault, amount: '10000', validBefore: authUE.validBefore }),
    probe({ payer: buyerC.address, nonce: authAmt.nonce, payTo: vault, amount: '10000', validBefore: authAmt.validBefore }),
    probe({ payer: buyerA.address, nonce: nonceOf(payL), payTo: vault, amount: '10000', validBefore: String(at + 100) }),
    probe({ payer: attacker, nonce: keccak256(toHex('never used 1')), payTo: vault, amount: '10000', validBefore: String(at - 1) }),
    probe({ payer: attacker, nonce: keccak256(toHex('never used 2')), payTo: vault, amount: '10000', validBefore: String(at + 100), transaction: rv.settle?.transaction }),
    probe({ payer: attacker, nonce: keccak256(toHex('never used 3')), payTo: vault, amount: '10000', validBefore: String(at + 100) }),
  ]);
  record(g, 'settlement probe: nonce spent to another address or for 1 unit to the vault -> used_elsewhere; the real settlement -> paid; unused + expired or + reverted tx -> final; unused, valid, no tx -> not final (T1, Hermes r2 #3)',
    pTo.status === 'used_elsewhere' && pAmt.status === 'used_elsewhere' && pPaid.status === 'paid' && pExp.status === 'unused' && pExp.final === true && pExp.why === 'expired'
      && pRev.final === true && pRev.why === 'reverted' && pOpen.status === 'unused' && pOpen.final === false,
    [pTo, pAmt, pPaid, pExp, pRev, pOpen].map((x) => `${x.status}${x.final === undefined ? '' : `/${x.final ? 'final' : 'open'}`}`).join(' '));

  // Hermes #13, r2 #7: a payer or an IP with failedSettle on-chain failures in the window -> 429 before verify.
  const ft = await makeApp({ limits: { ...fast, failedSettle: 2 } });
  fac.faults.settle = 'revert';
  const f1 = await send({ ...(await paymentFor(buyerA)).headers, ...xff('10.0.0.1') }, ft.url);
  const f2 = await send({ ...(await paymentFor(buyerA)).headers, ...xff('10.0.0.2') }, ft.url);
  const v5 = fac.stats.verify;
  const f3 = await send({ ...(await paymentFor(buyerA)).headers, ...xff('10.0.0.3') }, ft.url);
  record(g, 'payer with 2 reverted settles (from 2 IPs) -> 429 SETTLE_FAILURES + Retry-After from a third IP, not verified (Hermes #13)',
    f1.status === 402 && f2.status === 402 && f3.status === 429 && f3.body.error === 'SETTLE_FAILURES' && Number(f3.retryAfter) > 0 && fac.stats.verify === v5,
    `${f1.status} ${f2.status} ${f3.status} ${f3.body.error}`);
  const i1 = await send({ ...(await paymentFor(buyerB)).headers, ...xff('10.0.0.9') }, ft.url);
  const i2 = await send({ ...(await paymentFor(buyerC)).headers, ...xff('10.0.0.9') }, ft.url);
  const v6 = fac.stats.verify;
  const i3 = await send({ ...(await paymentFor(buyerC)).headers, ...xff('10.0.0.9') }, ft.url);
  fac.faults.settle = null;
  record(g, 'IP with 2 reverted settles (2 payers) -> 429 SETTLE_FAILURES for its next paid request, not verified (Hermes #13)',
    i1.status === 402 && i2.status === 402 && i3.status === 429 && i3.body.error === 'SETTLE_FAILURES' && fac.stats.verify === v6, `${i1.status} ${i2.status} ${i3.status}`);
  const fq = await makeApp({ limits: { ...fast, failedSettle: 2 } });
  fac.faults.settle = 'fail';
  const q = [];
  for (let i = 0; i < 3; i += 1) q.push((await send({ ...(await paymentFor(buyerC)).headers, ...xff('10.0.0.20') }, fq.url)).status);
  fac.faults.settle = null;
  const qOk = await send({ ...(await paymentFor(buyerC)).headers, ...xff('10.0.0.20') }, fq.url);
  record(g, 'facilitator 5xx three times for one payer from one IP -> 502 each, never 429 (facilitator errors count against no one); the next payment -> 200 (Hermes r2 #7)',
    q.join() === '502,502,502' && qOk.status === 200 && paymentStats(fq.app).failedSettle === 0 && paymentStats(fq.app).facilitatorErrors === 3,
    `${q.join(',')} then ${qOk.status}, failedSettle ${paymentStats(fq.app).failedSettle}`);

  // Hermes #3: per-IP limits with the defaults (X-Forwarded-For from loopback = Caddy's client IP).
  const L = DEFAULT_LIMITS;
  const rl = await makeApp({ limits: { ...L } });
  const statuses = [];
  for (let i = 0; i < L.unpaidPerMin; i += 1) statuses.push((await fetch(`${rl.url}/health`, { headers: xff('10.1.1.1') })).status);
  const over = await send(xff('10.1.1.1'), rl.url, '/health');
  const otherIp = (await fetch(`${rl.url}/health`, { headers: xff('10.1.1.2') })).status;
  record(g, `${L.unpaidPerMin} unpaid requests a minute per IP, the next -> 429 RATE_LIMITED + Retry-After (1..60 s); another IP unaffected (Hermes #3)`,
    statuses.every((s) => s === 200) && over.status === 429 && over.body.error === 'RATE_LIMITED' && Number(over.retryAfter) >= 1 && Number(over.retryAfter) <= 60 && otherIp === 200,
    `${statuses.length} x 200, then ${over.status} Retry-After ${over.retryAfter}, other IP ${otherIp}`);
  const paidSt = [];
  for (let i = 0; i < L.paidPerMin; i += 1) paidSt.push((await send({ 'PAYMENT-SIGNATURE': 'garbage', ...xff('10.1.1.3') }, rl.url)).status);
  const paidOver = await send({ 'PAYMENT-SIGNATURE': 'garbage', ...xff('10.1.1.3') }, rl.url);
  record(g, `${L.paidPerMin} requests with a payment a minute per IP, the next -> 429 RATE_LIMITED before the payment is looked at (Hermes #3)`,
    paidSt.every((s) => s === 402) && paidOver.status === 429 && paidOver.body.error === 'RATE_LIMITED' && Number(paidOver.retryAfter) > 0, `${paidSt.join(',')} then ${paidOver.status}`);

  // Hermes r2 #5, with the default limits: paid requests in flight per IP and in all. A facilitator whose verify waits
  // on a gate keeps them in flight; the gate then answers "invalid", so nothing is settled.
  let openGate = () => {};
  const gate = new Promise((r) => { openGate = r; });
  let gatedVerifies = 0;
  const gated = {
    getSupported: () => appArgs.facilitator.getSupported(),
    verify: async () => { gatedVerifies += 1; await gate; return { isValid: false, invalidReason: 'gated_test' }; },
    settle: async () => { throw new Error('never settled here'); },
  };
  const lim = await makeApp({ facilitator: gated, settleFacilitator: gated, limits: { ...L } });
  const pays = [];
  for (let i = 0; i < L.verifyInFlight + 2; i += 1) pays.push(await paymentFor([buyerA, buyerB, buyerC][i % 3]));
  const flying = [];
  for (let i = 0; i < L.verifyInFlightPerIp; i += 1) flying.push(send({ ...pays[i].headers, ...xff('10.3.0.1') }, lim.url));
  await waitFor(() => gatedVerifies === L.verifyInFlightPerIp, 5000, 5);
  const perIp = await send({ ...pays[L.verifyInFlightPerIp].headers, ...xff('10.3.0.1') }, lim.url);
  for (let i = L.verifyInFlightPerIp + 1; i <= L.verifyInFlight; i += 1) {
    flying.push(send({ ...pays[i].headers, ...xff(`10.3.1.${Math.floor(i / L.verifyInFlightPerIp)}`) }, lim.url));
  }
  await waitFor(() => gatedVerifies === L.verifyInFlight, 5000, 5);
  const full = paymentStats(lim.app);
  const globalR = await send({ ...pays[L.verifyInFlight + 1].headers, ...xff('10.3.9.9') }, lim.url);
  openGate();
  const answers = await Promise.all(flying);
  const drained = await waitFor(() => { const x = paymentStats(lim.app); return x.inFlight === 0 && x.held === 0 && x.ipsInFlight === 0; }, 3000, 5);
  const afterGate = await send({ ...(await paymentFor(buyerC)).headers, ...xff('10.3.0.1') }, lim.url);
  record(g, `defaults: ${L.verifyInFlightPerIp} paid requests in flight per IP (the next from it -> 429 BUSY), ${L.verifyInFlight} in all (the next, from a new IP -> 429 BUSY); holds = slots; all released after, the IP can pay again (Hermes r2 #5)`,
    perIp.status === 429 && perIp.body.error === 'BUSY' && Number(perIp.retryAfter) > 0 && globalR.status === 429 && globalR.body.error === 'BUSY'
      && full.inFlight === L.verifyInFlight && full.held === L.verifyInFlight && answers.every((x) => x.status === 402) && drained && afterGate.status === 402 && gatedVerifies === L.verifyInFlight + 1,
    `per IP ${perIp.status} ${perIp.body.error}, global ${globalR.status} ${globalR.body.error}, at full ${full.inFlight} in flight / ${full.held} held, then ${answers.length} x ${[...new Set(answers.map((x) => x.status))]}, drained ${drained}, after ${afterGate.status}`);

  // Hermes r2 #4: verify is bounded and abandoned when the buyer goes; the chain read is bounded.
  let hangingVerifies = 0;
  const hang = {
    getSupported: () => appArgs.facilitator.getSupported(),
    verify: () => { hangingVerifies += 1; return new Promise(() => {}); },
    settle: async () => { throw new Error('never settled here'); },
  };
  const vt = await makeApp({ facilitator: hang, settleFacilitator: hang, limits: { ...fast, verifyTimeoutMs: 600 } });
  const payVT = await paymentFor(buyerA);
  const tVT = Date.now();
  const vtR = await send(payVT.headers, vt.url, PATH, { signal: AbortSignal.timeout(10_000) });
  const msVT = Date.now() - tVT;
  const vtFreed = await waitFor(() => heldSize(vt.app) === 0 && paymentStats(vt.app).inFlight === 0, 2000, 10);
  record(g, 'verify that never answers -> 502 FACILITATOR_TIMEOUT after verifyTimeoutMs (0.6 s here), not charged; facilitator_unhealthy, failedSettle 0; hold and slot released (Hermes r2 #4, #7)',
    vtR.status === 502 && /^FACILITATOR_TIMEOUT/.test(vtR.body.error ?? '') && msVT < 3000 && paymentStats(vt.app).failedSettle === 0
      && events('facilitator_unhealthy').some((l) => l.op === 'verify' && l.cause === 'timeout') && vtFreed,
    `${vtR.status} ${vtR.body.error} in ${msVT} ms, freed ${vtFreed}`);
  let chainReads = 0;
  const va = await makeApp({ facilitator: hang, settleFacilitator: hang, chainCtx: () => { chainReads += 1; return appArgs.chainCtx(); }, limits: fast });
  const payVA = await paymentFor(buyerA);
  const acV = new AbortController();
  const hv0 = hangingVerifies;
  const vaP = fetch(va.url + PATH, { headers: payVA.headers, signal: acV.signal }).then(() => 'answered', (e) => e.name);
  const inVerify = await waitFor(() => hangingVerifies === hv0 + 1, 5000, 5);
  const tVA = Date.now();
  acV.abort();
  const vaHow = await vaP;
  const vaFreed = await waitFor(() => heldSize(va.app) === 0 && paymentStats(va.app).inFlight === 0 && paymentStats(va.app).verifyAbandoned === 1, 2000, 5);
  const msVA = Date.now() - tVA;
  await sleep(300);
  record(g, `buyer leaves during verify -> the verify is abandoned at once (not after its ${L.verifyTimeoutMs / 1000} s timeout), hold and slot released, the chain never read, nothing settled (Hermes r2 #4)`,
    inVerify && vaHow === 'AbortError' && vaFreed && msVA < 1000 && chainReads === 0 && events('verify_abandoned').length >= 1,
    `${vaHow} freed ${vaFreed} in ${msVA} ms, chain reads ${chainReads}`);
  const ht = await makeApp({ chainCtx: slowCtx, limits: { ...fast, handlerTimeoutMs: 1000 } });
  const payHT = await paymentFor(buyerB);
  const stHT = fac.stats.settle;
  const htR = await send(payHT.headers, ht.url);
  record(g, 'chain read slower than handlerTimeoutMs (1 s here) -> 503 CHAIN_TIMEOUT, not charged (settle never called), hold released (Hermes r2 #4)',
    htR.status === 503 && htR.body.error === 'CHAIN_TIMEOUT' && fac.stats.settle === stHT && events('preflight_timeout').length >= 1 && heldSize(ht.app) === 0,
    `${htR.status} ${htR.body.error}`);

  // Hermes r2 #6: rate windows are bounded (oldest dropped first), and X-Forwarded-For counts only from the loopback
  // proxy (Caddy). From any other peer it is ignored and the peer's own address is the IP.
  const wc = await makeApp({ limits: { ...fast, maxWindows: 50 } });
  for (let i = 0; i < 120; i += 1) await fetch(`${wc.url}/health`, { headers: xff(`10.4.0.${i}`) });
  record(g, 'rate windows bounded: 120 client IPs with maxWindows 50 -> 50 windows kept (Hermes r2 #6)', paymentStats(wc.app).windows === 50, `${paymentStats(wc.app).windows} windows`);
  const peerApp = createApp({ ...appArgs, limits: { ...appArgs.limits, unpaidPerMin: 3 } });
  const outside = http.createServer((req, res) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: '203.0.113.7', configurable: true });
    peerApp(req, res);
  });
  await new Promise((r) => outside.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => { outside.close(r); outside.closeAllConnections(); }));
  const outUrl = `http://127.0.0.1:${outside.address().port}`;
  const outSt = [];
  for (let i = 0; i < 4; i += 1) outSt.push((await fetch(`${outUrl}/health`, { headers: xff(`198.51.100.${i}`) })).status);
  const inLoop = await makeApp({ limits: { ...appArgs.limits, unpaidPerMin: 3 } });
  const inSt = [];
  for (let i = 0; i < 4; i += 1) inSt.push((await fetch(`${inLoop.url}/health`, { headers: xff(`198.51.100.${i}`) })).status);
  record(g, 'X-Forwarded-For from a non-loopback peer is ignored: 4 requests with 4 forged client IPs -> the 4th is 429 (all one IP); through loopback (Caddy) they are 4 IPs (Hermes r2 #6)',
    outSt.join() === '200,200,200,429' && inSt.join() === '200,200,200,200', `outside ${outSt.join(',')} / loopback ${inSt.join(',')}`);

  // Hermes r2 #8: the answer cache is a file in the state directory; a restart keeps the paid answers.
  const sdir = mkdtempSync(join(tmpdir(), 'server-state-'));
  cleanup.push(async () => rmSync(sdir, { recursive: true, force: true }));
  const sp = join(sdir, STATE_FILE);
  const p1 = await makeApp({ statePath: sp, limits: fast });
  const payP1 = await paymentFor(buyerB);
  const first1 = await send(payP1.headers, p1.url);
  const fileText = existsSync(sp) ? readFileSync(sp, 'utf8') : '';
  outputs.push(fileText);
  const fileMode = existsSync(sp) ? statSync(sp).mode & 0o777 : 0;
  const leftovers = readdirSync(sdir).filter((f) => f !== STATE_FILE);
  const vP = fac.stats.verify; const stP = fac.stats.settle;
  const p2 = await makeApp({ statePath: sp, limits: fast }); // what a restarted process does: load the same file
  const again1 = await send(payP1.headers, p2.url);
  record(g, 'answer cache persisted: after settling, the state file (mode 600, written by rename, no temp file left) holds the answer and a hash of the signature, never the signature; a restarted server replays it: same body + receipt, no verify or settle (Hermes r2 #8)',
    first1.status === 200 && fileText.includes(nonceOf(payP1)) && !fileText.includes(payP1.payload.payload.signature.slice(2)) && fileMode === 0o600 && leftovers.length === 0
      && paymentStats(p2.app).stateLoaded === 1 && again1.status === 200 && again1.text === first1.text && again1.settleRaw === first1.settleRaw && fac.stats.verify === vP && fac.stats.settle === stP,
    `${first1.status} file ${fileText.length} bytes mode ${fileMode.toString(8)} leftovers ${leftovers.length} loaded ${paymentStats(p2.app).stateLoaded} replay ${again1.status} same ${again1.text === first1.text}`);
  writeFileSync(sp, '{"version":1,"entries":[["broken');
  const p3 = await makeApp({ statePath: sp, limits: fast });
  const p3r = await send((await paymentFor(buyerC)).headers, p3.url);
  let fixed = {};
  try { fixed = JSON.parse(readFileSync(sp, 'utf8')); } catch { /* kept */ }
  record(g, 'a corrupt state file -> state_load_failed logged, the server starts empty and serves; the next write replaces the file (Hermes r2 #8)',
    events('state_load_failed').length >= 1 && p3r.status === 200 && fixed.version === 1 && fixed.entries?.length === 1, `${p3r.status} entries ${fixed.entries?.length}`);
  const mdPath = join(sdir, 'maxdone.json');
  const md = await makeApp({ statePath: mdPath, limits: { ...fast, maxDone: 2 } });
  const mdPays = [await paymentFor(buyerA), await paymentFor(buyerB), await paymentFor(buyerC)];
  const mdR = [];
  for (const x of mdPays) mdR.push((await send(x.headers, md.url)).status);
  let mdFile = {};
  try { mdFile = JSON.parse(readFileSync(mdPath, 'utf8')); } catch { /* kept */ }
  const firstAgain = await send(mdPays[0].headers, md.url);
  record(g, 'maxDone 2: three paid answers -> 2 kept, in memory and in the file, the oldest dropped first (its retry goes back to the facilitator: 402, nonce used) (Hermes r2 #8)',
    mdR.join() === '200,200,200' && paymentStats(md.app).cached === 2 && mdFile.entries?.length === 2 && !mdFile.entries.some(([k]) => k.endsWith(nonceOf(mdPays[0]))) && firstAgain.status === 402,
    `${mdR.join(',')} cached ${paymentStats(md.app).cached} file ${mdFile.entries?.length} oldest again ${firstAgain.status}`);

  // Hermes #1: hold expiry = min(validBefore, now + maxTimeoutSeconds + 30).
  const t = 1_800_000_000;
  record(g, 'holdUntil = min(validBefore, now + maxTimeoutSeconds + 30); a far or unreadable validBefore is capped (Hermes #1)',
    holdUntil(String(t + 10 ** 9), t, 120) === t + 150 && holdUntil(String(t + 40), t, 120) === t + 40 && holdUntil('not a number', t, 120) === t + 150 && holdUntil(String(t + 10), t, 600) === t + 10,
    `${holdUntil(String(t + 10 ** 9), t, 120) - t} ${holdUntil(String(t + 40), t, 120) - t}`);

  // Hermes #15, r2 #9: the server start() uses.
  const sl = (await listen(createApp(appArgs))).server;
  record(g, `serve(): requestTimeout ${SERVER_LIMITS.requestTimeout}, headersTimeout ${SERVER_LIMITS.headersTimeout}, keepAliveTimeout ${SERVER_LIMITS.keepAliveTimeout}, maxConnections ${SERVER_LIMITS.maxConnections} (Hermes #15, r2 #9)`,
    sl.requestTimeout === 10_000 && sl.headersTimeout === 5_000 && sl.keepAliveTimeout === 5_000 && sl.maxConnections === 1_024,
    `${sl.requestTimeout} ${sl.headersTimeout} ${sl.keepAliveTimeout} ${sl.maxConnections}`);
}

// ------------------------------------------------------------------ V. GET /verify.json (T8)

async function verifyPaths() {
  const g = 'V verify';
  const report = { kind: 'stocksmaxxing-verify', status: 'OK', totals: { revenueX402: { raw: 10_000n, usd: '0.01' } } };
  const counted = (fn) => { const f = async () => { f.calls += 1; return fn(); }; f.calls = 0; return f; };
  const get = async (url, init) => {
    const r = await fetch(`${url}/verify.json`, init);
    const text = await r.text();
    outputs.push(text);
    let body; try { body = JSON.parse(text); } catch { body = text; }
    return { status: r.status, body, text, cache: r.headers.get('cache-control') ?? '', age: r.headers.get('age'), retryAfter: r.headers.get('retry-after'), required: r.headers.get('payment-required') };
  };
  const v0 = fac.stats.verify;

  const none = await get((await makeApp()).url);
  record(g, 'no verifier configured (no crossRpc) -> 503 VERIFY_UNAVAILABLE, no-store, never a 402',
    none.status === 503 && none.body.error === 'VERIFY_UNAVAILABLE' && none.cache.includes('no-store') && !none.required, `${none.status} ${none.text}`);

  const ok = counted(() => report);
  const { url } = await makeApp({ verifyReport: ok });
  const first = await get(url);
  const second = await get(url);
  const maxAge = Number(/max-age=(\d+)/.exec(first.cache)?.[1]);
  record(g, 'free: 200 with the report (bigints as strings), no PAYMENT-REQUIRED, the facilitator untouched; Cache-Control public, max-age <= 60',
    first.status === 200 && first.body.status === 'OK' && first.body.totals?.revenueX402?.raw === '10000' && !first.required && fac.stats.verify === v0
      && first.cache.startsWith('public') && maxAge > 0 && maxAge <= 60, `${first.status} ${first.cache}`);
  record(g, 'a second request inside 60 s is served from the cache (one computation), with an Age header',
    second.status === 200 && second.text === first.text && ok.calls === 1 && second.age !== null, `computations ${ok.calls}, age ${second.age}`);
  const reqLog = events('request').filter((l) => l.path === '/verify.json');
  record(g, 'request log names the path /verify.json: code VERIFY on each 200, VERIFY_UNAVAILABLE on the 503',
    reqLog.filter((l) => l.status === 200).length >= 1 && reqLog.some((l) => l.status === 503)
      && reqLog.every((l) => (l.status === 200 ? l.code === 'VERIFY' : l.status === 503 && l.code === 'VERIFY_UNAVAILABLE')), reqLog.map((l) => `${l.status} ${l.code}`).join(', '));

  const slow = counted(async () => { await sleep(150); return report; });
  const { url: u2 } = await makeApp({ verifyReport: slow });
  const many = await Promise.all([1, 2, 3, 4, 5].map(() => get(u2)));
  record(g, 'five requests at once while nothing is cached -> one computation, five 200s', many.every((r) => r.status === 200) && slow.calls === 1, `computations ${slow.calls}`);

  const short = counted(() => report);
  const { url: u3 } = await makeApp({ verifyReport: short, limits: { verifyCacheMs: 50 } });
  await get(u3);
  await sleep(80);
  const again = await get(u3);
  record(g, 'after the cache time the report is computed again', again.status === 200 && short.calls === 2, `computations ${short.calls}`);

  let broken = true;
  const flaky = counted(() => {
    if (broken) throw new Error('HTTP request failed.\n\nURL: https://rpc.example/v2/k3y-secret\nDetails: fetch failed');
    return report;
  });
  const { url: u4 } = await makeApp({ verifyReport: flaky });
  const bad = await get(u4);
  const logged = events('verify_unavailable').at(-1);
  record(g, 'a failed read -> 503 VERIFY_UNAVAILABLE with a fixed message and Retry-After; the URL and key are in no answer, the log keeps a redacted detail',
    bad.status === 503 && bad.body.error === 'VERIFY_UNAVAILABLE' && bad.body.message === 'chain data unavailable, retry shortly' && bad.retryAfter === '15'
      && bad.cache.includes('no-store') && !bad.text.includes('rpc.example') && logged?.cause === 'error' && !String(logged?.detail).includes('k3y-secret'),
    `${bad.status} ${bad.text} | log ${logged?.cause}`);
  broken = false;
  const healed = await get(u4);
  record(g, 'a failure is not cached: the next request computes again and gets the report', healed.status === 200 && flaky.calls === 2, `${healed.status} computations ${flaky.calls}`);

  const hung = counted(() => sleep(1_000).then(() => report));
  const { url: u5 } = await makeApp({ verifyReport: hung, limits: { reportTimeoutMs: 100 } });
  const t0 = Date.now();
  const late = await get(u5);
  const late2 = await get(u5);
  record(g, 'a read slower than reportTimeoutMs -> 503 in time; a request during that read waits on it instead of starting another',
    late.status === 503 && late2.status === 503 && Date.now() - t0 < 900 && hung.calls === 1 && events('verify_unavailable').some((l) => l.cause === 'timeout'),
    `${late.status} ${late2.status} in ${Date.now() - t0} ms, computations ${hung.calls}`);

  const limited = counted(() => report);
  const { url: u6 } = await makeApp({ verifyReport: limited, limits: { unpaidPerMin: 3 } });
  const burst = [];
  for (let i = 0; i < 4; i++) burst.push(await get(u6));
  record(g, 'the per-IP limit applies: unpaidPerMin 3 -> the 4th request is 429 RATE_LIMITED',
    burst.slice(0, 3).every((r) => r.status === 200) && burst[3].status === 429 && burst[3].body.error === 'RATE_LIMITED', burst.map((r) => r.status).join(' '));

  const dir = mkdtempSync(join(tmpdir(), 'server-verify-'));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  const cfgErr = (crossRpc) => {
    const file = join(dir, `cfg-${Math.random().toString(16).slice(2)}.json`);
    writeFileSync(file, JSON.stringify({
      network: 'base', chainId: 8453, rpc: 'https://a.rpc-one.example', crossRpc, deployment: join(dir, 'missing.json'), host: '127.0.0.1', port: 8402,
      priceUsd: '0.01', maxTimeoutSeconds: 120, facilitator: { kind: 'url', url: fac.url },
    }));
    try { loadConfig(file); return 'accepted'; } catch (e) { return /crossRpc must be/.test(e.message) ? 'refused' : 'other'; }
  };
  const verdicts = ['https://b.rpc-two.example', 'https://c.rpc-one.example', 'http://b.rpc-two.example', 'not a url'].map(cfgErr);
  record(g, 'config crossRpc: https on another provider accepted; the same provider, http, or not a URL refused',
    verdicts.join(' ') === 'accepted refused refused refused', verdicts.join(' '));
  const setup = { pub: chain.client(FAKE_RPC, 8453), usdc: USDC };
  record(g, 'verifierFor: no crossRpc -> null (route answers 503); with crossRpc -> a report function (nothing read yet)',
    verifierFor({ chainId: 8453, rpc: FAKE_RPC }, setup, vault) === null && typeof verifierFor({ chainId: 8453, rpc: FAKE_RPC, crossRpc: 'https://b.rpc-two.example' }, setup, vault) === 'function');
  const sigErr = (facilitatorSigners) => {
    const file = join(dir, `cfg-${Math.random().toString(16).slice(2)}.json`);
    writeFileSync(file, JSON.stringify({
      network: 'base', chainId: 8453, rpc: 'https://a.rpc-one.example', crossRpc: 'https://b.rpc-two.example', facilitatorSigners, deployment: join(dir, 'missing.json'),
      host: '127.0.0.1', port: 8402, priceUsd: '0.01', maxTimeoutSeconds: 120, facilitator: { kind: 'url', url: fac.url },
    }));
    try { loadConfig(file); return 'accepted'; } catch (e) { return /facilitatorSigners must be/.test(e.message) ? 'refused' : 'other'; }
  };
  const A1 = getAddress('0x42dd53906b49c202e8e934b059dc019e04634b00');
  const sigVerdicts = [[A1], [], [A1.toLowerCase()], [A1, A1], 'not a list'].map(sigErr);
  record(g, 'config facilitatorSigners (Hermes T8 F1): checksummed distinct addresses accepted; empty, not checksummed, duplicate, not a list refused',
    sigVerdicts.join(' ') === 'accepted refused refused refused refused', sigVerdicts.join(' '));

  // Hermes T8 F15: one cache and one computation for the server, whatever the client IP (rotating IPs starts no scan).
  const xffIp = (i) => ({ headers: { 'X-Forwarded-For': `198.51.100.${i}` } });
  const glob = counted(async () => { await sleep(150); return report; });
  const { url: u7 } = await makeApp({ verifyReport: glob });
  const tenIps = await Promise.all([...Array(10).keys()].map((i) => get(u7, xffIp(i + 1))));
  const moreIps = await Promise.all([...Array(20).keys()].map((i) => get(u7, xffIp(i + 50))));
  record(g, 'F15: 10 requests from 10 client IPs at once -> one computation; 20 more from 20 new IPs inside 60 s -> served from the same cache, still one',
    tenIps.every((r) => r.status === 200) && moreIps.every((r) => r.status === 200 && r.text === tenIps[0].text) && glob.calls === 1, `computations ${glob.calls}`);

  // Hermes T8 F17: at most limits.verifyMaxWaiting (100) requests wait for a computation; more get 503 at once.
  let open8;
  const gate8 = new Promise((r) => { open8 = r; });
  const held8 = counted(() => gate8.then(() => report));
  const { url: u8 } = await makeApp({ verifyReport: held8, limits: { verifyCacheMs: 100 } });
  const waiting = [...Array(100).keys()].map((i) => get(u8, xffIp(i + 100)));
  await sleep(500);
  const t8 = Date.now();
  const over = await get(u8, xffIp(250));
  const overMs = Date.now() - t8;
  open8();
  const hundred = await Promise.all(waiting);
  record(g, 'F17: 100 requests waiting on one computation, the 101st -> 503 VERIFY_BUSY at once (Retry-After, no-store); the 100 then get the report, one computation',
    over.status === 503 && over.body.error === 'VERIFY_BUSY' && over.retryAfter === '5' && over.cache.includes('no-store') && overMs < 300
      && hundred.every((r) => r.status === 200) && held8.calls === 1, `101st ${over.status} ${over.body.error} in ${overMs} ms, 100 -> ${[...new Set(hundred.map((r) => r.status))]}, computations ${held8.calls}`);
  await sleep(150);
  const afterBurst = await get(u8, xffIp(251));
  record(g, 'F17: the waiting count goes back down: after the cache time a new request computes and gets 200', afterBurst.status === 200 && held8.calls === 2, `${afterBurst.status} computations ${held8.calls}`);
  record(g, 'F17: the 503 VERIFY_BUSY is logged with its code', events('request').some((l) => l.path === '/verify.json' && l.status === 503 && l.code === 'VERIFY_BUSY'));

  // Hermes T8 F10: a report the cross provider could not confirm is still an answer (200, UNVERIFIED); 503 is for the primary.
  const unv = counted(() => ({ ...report, status: 'UNVERIFIED', unverified: [{ step: 'receipt', error: 'HttpRequestError' }] }));
  const { url: u9 } = await makeApp({ verifyReport: unv });
  const r9 = await get(u9);
  record(g, 'F10: an UNVERIFIED report -> 200 with status UNVERIFIED and its reason, not 503', r9.status === 200 && r9.body.status === 'UNVERIFIED' && r9.body.unverified?.[0]?.step === 'receipt', `${r9.status} ${r9.body.status}`);

  // Hermes T8 F2: the verifier gets this server's settle record (the transactions it settled) on each computation.
  const seen = [];
  const spy = counted(() => report);
  const spyArgs = async (a) => { seen.push(a); return spy(); };
  const pv = await makeApp({ verifyReport: spyArgs, limits: { paidPerMin: 1000, unpaidPerMin: 1000 } });
  const payV = await paymentFor(buyerC);
  const paidV = await send(payV.headers, pv.url);
  const rv = await get(pv.url);
  const tx = paidV.settle?.transaction;
  record(g, 'F2: after a paid request settles, /verify.json computes with { settled } holding that settle tx (lowercase)',
    paidV.status === 200 && rv.status === 200 && !!tx && seen.length === 1 && [...(seen[0]?.settled ?? [])].includes(tx.toLowerCase()), `paid ${paidV.status}, settled ${[...(seen[0]?.settled ?? [])].length}`);
}

// ------------------------------------------------------------------ W. GET /dashboard, /dashboard.json (Paket 2)

async function dashboardPaths() {
  const g = 'W dashboard';
  const TXB = `0x${'ab'.repeat(32)}`;
  const report = (block = 123n) => ({
    kind: 'stocksmaxxing-verify', version: 3, status: 'OK', network: 'eip155:8453', vault, usdc: USDC, block,
    roles: { owner: vault, agent: vault, opexWallet: vault }, labels: {},
    totals: { revenueX402: { raw: 10_000n, usd: '0.01', payments: 1 }, seed: { raw: 0n, usd: '0.00', transfers: 0 }, usdcBalance: { raw: 910_000n, usd: '0.91' } },
    tokens: [{ address: NVDAC, symbol: '<NVDAc>', balance: 377_130n, decimals: 8, uiMultiplier: 10n ** 18n, feed: { address: POOL, decimals: 8, answer: 13_212_983_965n, updatedAt: 1_796_829_000n } }],
    purchases: [{ tx: TXB, block: 120n, token: NVDAC, symbol: '<NVDAc>', amountIn: { raw: 500_000n, usd: '0.50' } }],
    inflows: [], allocations: [], outflows: [], otherEvents: [],
  });
  const timeline = {
    kind: TIMELINE_KIND, version: TIMELINE_VERSION, chainId: 8453, exportedAt: '2026-12-10T08:00:00.000Z', activeRuns: 1,
    decisions: [{ at: '2026-12-09T15:12:20.466Z', step: 'buy', token: NVDAC, usd: '0.50', decision: 'sent', verdict: 'GO', reasons: [], why: null, tx: TXB, txOk: true, feedAgeSec: '1114' }],
    idle: [{ day: '2026-12-10', runs: 12, first: '2026-12-10T05:15:02.869Z', last: '2026-12-10T08:00:11.994Z', reasons: [{ decision: 'skip', why: 'MARKET_CLOSED', runs: 12 }] }],
    lastRun: { at: '2026-12-10T08:00:11.994Z', decision: 'skip', why: 'MARKET_CLOSED' },
  };
  const counted = (fn) => { const f = async (...a) => { f.calls += 1; return fn(...a); }; f.calls = 0; return f; };
  const countedSync = (fn) => { const f = () => { f.calls += 1; return fn(); }; f.calls = 0; return f; };
  const get = async (url, path, init) => {
    const r = await fetch(`${url}${path}`, init);
    const text = await r.text();
    outputs.push(text);
    let body; try { body = JSON.parse(text); } catch { body = text; }
    return { status: r.status, body, text, type: r.headers.get('content-type') ?? '', csp: r.headers.get('content-security-policy'), cache: r.headers.get('cache-control') ?? '', required: r.headers.get('payment-required'), age: r.headers.get('age') };
  };
  const v0 = fac.stats.verify;

  const rep1 = counted(() => report());
  const tl1 = countedSync(() => timeline);
  const { url } = await makeApp({ verifyReport: rep1, agentTimeline: tl1 });
  const vj = await get(url, '/verify.json');
  const dj = await get(url, '/dashboard.json');
  const dh = await get(url, '/dashboard');
  const dj2 = await get(url, '/dashboard.json');
  const maxAge = Number(/max-age=(\d+)/.exec(dj.cache)?.[1]);
  record(g, 'free: /dashboard.json 200 JSON from the report (NVDAc NAV value $0.498301), no PAYMENT-REQUIRED, the facilitator untouched, Cache-Control public max-age <= 60',
    vj.status === 200 && dj.status === 200 && dj.type.startsWith('application/json') && dj.body.kind === 'stocksmaxxing-dashboard'
      && dj.body.position?.tokens?.[0]?.navValueUsd === '0.498301' && !dj.required && !dh.required && fac.stats.verify === v0 && dj.cache.startsWith('public') && maxAge > 0 && maxAge <= 60,
    `${dj.status} ${dj.type} ${dj.cache} value ${dj.body.position?.tokens?.[0]?.navValueUsd}`);
  record(g, 'the dashboard uses the /verify.json cache: /verify.json, /dashboard.json, /dashboard, /dashboard.json -> one report computation, the timeline read once',
    rep1.calls === 1 && tl1.calls === 1 && dj2.text === dj.text && dj.age !== null, `report computations ${rep1.calls}, timeline reads ${tl1.calls}`);
  record(g, '/dashboard: text/html, CSP default-src \'none\' (no script), three sections, the hostile symbol escaped, the decision and its Basescan link shown',
    dh.status === 200 && dh.type.startsWith('text/html') && dh.csp === DASHBOARD_CSP && (dh.text.match(/<h2>/g) ?? []).length === 3
      && dh.text.includes('&lt;NVDAc&gt;') && !dh.text.includes('<NVDAc>') && !/<script/i.test(dh.text) && dh.text.includes(`https://basescan.org/tx/${TXB}`) && dh.text.includes('GO, sent'),
    `${dh.status} ${dh.type} csp ${dh.csp}`);
  const reqLog = events('request').filter((l) => l.path === '/dashboard' || l.path === '/dashboard.json');
  record(g, 'request log names /dashboard and /dashboard.json with code DASHBOARD', reqLog.length === 3 && reqLog.every((l) => l.status === 200 && l.code === 'DASHBOARD'), reqLog.map((l) => `${l.path} ${l.code}`).join(', '));

  const rep2 = counted(() => report(rep2.calls === 1 ? 123n : 456n));
  const tl2 = countedSync(() => timeline);
  const { url: u2 } = await makeApp({ verifyReport: rep2, agentTimeline: tl2, limits: { verifyCacheMs: 50 } });
  const first = await get(u2, '/dashboard.json');
  await sleep(80);
  const later = await get(u2, '/dashboard.json');
  record(g, 'after the cache time the dashboard is built again from the new report, and the timeline read again',
    first.body.block === '123' && later.body.block === '456' && rep2.calls === 2 && tl2.calls === 2, `blocks ${first.body.block} -> ${later.body.block}, report ${rep2.calls}, timeline ${tl2.calls}`);

  const denied = () => { throw Object.assign(new Error("EACCES: permission denied, open '/srv/stocksmaxxing/state/dashboard-8453.json'"), { code: 'EACCES' }); };
  const { url: u3 } = await makeApp({ verifyReport: counted(() => report()), agentTimeline: denied });
  const nd = await get(u3, '/dashboard.json');
  const nh = await get(u3, '/dashboard');
  const tlog = events('timeline_unavailable').at(-1);
  record(g, 'an unreadable timeline -> 200 without it (section 2 says so); the log names the error code only, never the path',
    nd.status === 200 && nd.body.timeline?.available === false && nh.status === 200 && nh.text.includes('not been exported')
      && !nd.text.includes('/srv') && !nh.text.includes('/srv') && tlog?.cause === 'EACCES' && !logs.some((l) => String(l).includes('/srv/stocksmaxxing/state')),
    `${nd.status} available ${nd.body.timeline?.available}, log ${JSON.stringify(tlog)}`);

  const none = await makeApp();
  const n1 = await get(none.url, '/dashboard');
  const n2 = await get(none.url, '/dashboard.json');
  record(g, 'no verifier configured -> 503 VERIFY_UNAVAILABLE on both, no-store, never a 402',
    [n1, n2].every((r) => r.status === 503 && r.body.error === 'VERIFY_UNAVAILABLE' && r.cache.includes('no-store') && !r.required), `${n1.status} ${n2.status}`);
  const failing = counted(() => { throw new Error('HTTP request failed. URL: https://rpc.example/v2/k3y-secret'); });
  const f1 = await get((await makeApp({ verifyReport: failing })).url, '/dashboard');
  record(g, 'a failed report -> 503 with the fixed message, no URL or key', f1.status === 503 && f1.body.message === 'chain data unavailable, retry shortly' && !f1.text.includes('k3y-secret'), `${f1.status} ${f1.text}`);
  const broken = counted(() => ({ kind: 'stocksmaxxing-verify', network: 'eip155:8453' })); // no totals: the dashboard cannot be built
  const b1 = await get((await makeApp({ verifyReport: broken })).url, '/dashboard.json');
  record(g, 'a report the dashboard cannot use -> 503 DASHBOARD_UNAVAILABLE with a fixed message (no error text), no-store',
    b1.status === 503 && b1.body.error === 'DASHBOARD_UNAVAILABLE' && b1.body.message === 'dashboard could not be built, retry shortly' && b1.cache.includes('no-store'), `${b1.status} ${b1.text}`);

  const { url: u6 } = await makeApp({ verifyReport: counted(() => report()), limits: { unpaidPerMin: 3 } });
  const burst = [];
  for (const path of ['/dashboard', '/dashboard.json', '/verify.json', '/dashboard']) burst.push(await get(u6, path));
  record(g, 'the unpaid per-IP limit applies across /dashboard, /dashboard.json and /verify.json: the 4th request in a minute is 429',
    burst.slice(0, 3).every((r) => r.status === 200) && burst[3].status === 429 && burst[3].body.error === 'RATE_LIMITED', burst.map((r) => r.status).join(' '));
}

// ------------------------------------------------------------------ D. process: ports, deploy record, check, keys

async function processPaths() {
  const g = 'D process';
  const dir = mkdtempSync(join(tmpdir(), 'server-test-'));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  const cfg = (over) => {
    const file = join(dir, `cfg-${Math.random().toString(16).slice(2)}.json`);
    writeFileSync(file, JSON.stringify({
      network: 'base', chainId: 8453, rpc: RPC, deployment: join(dir, 'missing.json'), host: '127.0.0.1', port: 8402, priceUsd: '0.01',
      maxTimeoutSeconds: 120, facilitator: { kind: 'url', url: fac.url }, ...over,
    }));
    return file;
  };
  // Async on purpose: the local facilitator runs in this process and must keep answering while the child runs.
  const run = (args, env = process.env, until = null) => new Promise((resolve) => {
    const child = spawn('node', ['server.mjs', ...args], { cwd: ROOT, env });
    let out = '';
    const seen = () => { if (until && until.test(out)) child.kill('SIGTERM'); };
    child.stdout.on('data', (d) => { out += d; seen(); });
    child.stderr.on('data', (d) => { out += d; seen(); });
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.on('close', (code) => { clearTimeout(timer); outputs.push(out); resolve({ code, out }); });
  });
  const rowsOf = (r) => r.out.split('\n').filter((l) => /^(PASS|FAIL)/.test(l));
  const has = (r, re) => rowsOf(r).some((l) => re.test(l));

  for (const port of [4199, 20128]) {
    const r = await run([cfg({ port })]);
    record(g, `port ${port} refused before anything starts`, r.code === 1 && /reserved for another service/.test(r.out), r.out.trim().split('\n').at(-1));
  }
  const busy = net.createServer();
  await new Promise((r) => busy.listen(0, '127.0.0.1', r));
  const busyPort = busy.address().port;
  const rb = await run([cfg({ port: busyPort })]);
  const cb = await run(['check', cfg({ port: busyPort })]);
  busy.close();
  record(g, 'port already in use -> start exits 1 before any chain read; `check` says FAIL port (T1)',
    rb.code === 1 && /already in use/.test(rb.out) && cb.code === 1 && has(cb, /^FAIL port/), `${rb.out.trim().split('\n').at(-1)} | ${rowsOf(cb).find((l) => /port/.test(l))}`);
  const free = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const rd = await run([cfg({ port: free })]);
  record(g, 'no deploy record -> refuses to start (payTo only from deployments/)', rd.code === 1 && /belum dideploy/.test(rd.out), rd.out.trim().split('\n').at(-1));
  const rc = await run(['check', cfg({ port: free })]);
  record(g, '`server.mjs check`: config, port, RPC chainId, USDC domain, facilitator PASS; payTo FAIL until deployed; exit 1',
    rc.code === 1 && has(rc, /^PASS config/) && has(rc, /^PASS port/) && has(rc, /^PASS RPC chainId/) && has(rc, /^PASS native USDC/) && has(rc, /^FAIL payTo/) && has(rc, /^PASS facilitator \(url\)/) && /nothing was started or sent/.test(rc.out),
    rowsOf(rc).map((l) => l.split(' |')[0]).join('; '));
  const rw = await run(['check', cfg({ port: free, chainId: 84532, network: 'base-sepolia' })]);
  record(g, '`check` with a config chainId the RPC does not serve -> FAIL RPC chainId, exit 1 (T1)', rw.code === 1 && has(rw, /^FAIL RPC chainId/), rowsOf(rw).find((l) => /chainId/.test(l)));
  const stub = express().get('/supported', (req, res) => res.json({ kinds: [], extensions: [], signers: {} }));
  const stubServer = await new Promise((resolve) => { const s = stub.listen(0, '127.0.0.1', () => resolve(s)); });
  const re = await run(['check', cfg({ port: free, facilitator: { kind: 'url', url: `http://127.0.0.1:${stubServer.address().port}` } })]);
  stubServer.close();
  record(g, '`check` with a facilitator that lists nothing -> FAIL facilitator, exit 1 (T1)', re.code === 1 && has(re, /^FAIL facilitator \(url\) \/supported lists x402 v2 exact/), rowsOf(re).find((l) => /facilitator/.test(l)));

  // Hermes #8: maxTimeoutSeconds is an integer 1..600; a string is refused, not coerced.
  const rt = await run(['check', cfg({ port: free, maxTimeoutSeconds: '120' })]);
  const tries = [['"120"', '120'], ['0', 0], ['601', 601], ['1.5', 1.5], ['120', 120], ['absent', undefined]].map(([label, v]) => {
    try { return `${label}:${loadConfig(cfg({ maxTimeoutSeconds: v })).maxTimeoutSeconds}`; } catch { return `${label}:refused`; }
  });
  let appRefused = false;
  try { createApp({ ...appArgs, maxTimeoutSeconds: '120' }); } catch { appRefused = true; }
  record(g, 'maxTimeoutSeconds: "120", 0, 601, 1.5 refused by loadConfig, createApp and `check` (FAIL config); 120 kept, absent -> 120 (Hermes #8)',
    tries.join(' ') === '"120":refused 0:refused 601:refused 1.5:refused 120:120 absent:120' && appRefused && rt.code === 1 && has(rt, /^FAIL config .*maxTimeoutSeconds/),
    `${tries.join(' ')} | app refused ${appRefused} | ${rowsOf(rt)[0]}`);

  // CDP auth path, offline, with a throwaway Ed25519 key in the CDP format (base64 of seed + public key).
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url');
  const pubRaw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const secret = Buffer.concat([seed, pubRaw]).toString('base64');
  cdpSecret = secret;
  const envFile = join(dir, '.env.cdp-test');
  writeFileSync(envFile, `CDP_API_KEY_ID=test-key-id\nCDP_API_KEY_SECRET=${secret}\n`, { mode: 0o600 });
  const client = facilitatorFrom({ kind: 'cdp', envFile, keyIdVar: 'CDP_API_KEY_ID', secretVar: 'CDP_API_KEY_SECRET' });
  const h = await client.createAuthHeaders('verify');
  const jwt = h.headers?.Authorization?.replace(/^Bearer /, '') ?? '';
  const claims = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString() || '{}');
  record(g, 'CDP auth headers built in-process from the env file: JWT for POST .../x402/verify, signed with the key id',
    claims.sub === 'test-key-id' && claims.iss === 'cdp' && (claims.uris ?? []).includes('POST api.cdp.coinbase.com/platform/v2/x402/verify'), `${claims.iss} ${claims.uris}`);

  // T4 (replaces an inspect() check that could not fail): what actually goes over the wire to CDP for /supported.
  const realFetch = globalThis.fetch;
  const wire = [];
  globalThis.fetch = async (url, init = {}) => {
    wire.push({ url: String(url), headers: Object.fromEntries(new Headers(init.headers ?? {})), body: init.body == null ? '' : String(init.body) });
    return new Response(JSON.stringify({ kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK }], extensions: [], signers: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  let sup;
  try { sup = await facilitatorSupports(client, NETWORK); } finally { globalThis.fetch = realFetch; }
  const w = wire[0] ?? { url: '', headers: {}, body: '' };
  const [h64 = '', p64 = '', s64 = ''] = (w.headers.authorization ?? '').replace(/^Bearer /, '').split('.');
  const wClaims = JSON.parse(Buffer.from(p64, 'base64url').toString() || '{}');
  const signed = !!s64 && verifySig(null, Buffer.from(`${h64}.${p64}`), publicKey, Buffer.from(s64, 'base64url'));
  const wireText = wire.map((x) => `${x.url} ${JSON.stringify(x.headers)} ${x.body}`).join('\n');
  const leakedOnWire = [secret, seed.toString('base64'), seed.toString('hex'), secret.slice(0, 24)].some((x) => wireText.includes(x));
  record(g, 'on the wire to CDP: one GET .../x402/supported carrying only a Bearer JWT that verifies with the public key; the secret is nowhere in URL, headers or body (T4)',
    sup?.ok === true && wire.length === 1 && w.url === 'https://api.cdp.coinbase.com/platform/v2/x402/supported' && signed && wClaims.sub === 'test-key-id'
      && (wClaims.uris ?? []).includes('GET api.cdp.coinbase.com/platform/v2/x402/supported') && !leakedOnWire,
    `${wire.length} request(s) to ${w.url}, signature ${signed ? 'valid' : 'INVALID'}, secret on wire ${leakedOnWire}`);

  // T7: the systemd unit hands the credentials over as environment variables; the env file is then not read at all.
  process.env.T7_CDP_ID = 'env-key-id';
  process.env.T7_CDP_SECRET = secret;
  const envClient = facilitatorFrom({ kind: 'cdp', envFile: join(dir, 'does-not-exist'), keyIdVar: 'T7_CDP_ID', secretVar: 'T7_CDP_SECRET' });
  const envJwt = (await envClient.createAuthHeaders('verify')).headers?.Authorization?.replace(/^Bearer /, '') ?? '';
  const envClaims = JSON.parse(Buffer.from(envJwt.split('.')[1] ?? '', 'base64url').toString() || '{}');
  delete process.env.T7_CDP_ID;
  delete process.env.T7_CDP_SECRET;
  record(g, 'CDP credentials from the environment (systemd EnvironmentFile) are used without touching the env file (T7)', envClaims.sub === 'env-key-id' && envClaims.iss === 'cdp', `${envClaims.sub}`);
  let msg = '';
  try { facilitatorFrom({ kind: 'cdp', envFile, keyIdVar: 'CDP_API_KEY_ID', secretVar: 'NOPE' }); } catch (e) { msg = e.message; }
  record(g, 'missing CDP secret -> refuses, message names the variable only', /NOPE nggak ada/.test(msg) && !msg.includes(secret), msg);
  const urlClient = facilitatorFrom({ kind: 'url', url: fac.url });
  const settleClient = facilitatorFrom({ kind: 'url', url: fac.url }, { timeoutMs: DEFAULT_LIMITS.settleTimeoutMs });
  record(g, `facilitator clients: ${FACILITATOR_TIMEOUT_MS} ms per request for verify and /supported (CDP and url), ${DEFAULT_LIMITS.settleTimeoutMs} ms for the settle client; the production verify bound is 5 s (the suite's apps use ${SIM_VERIFY_MS / 1000} s for the simulator) (Hermes r2 #4)`,
    client.timeoutMs === FACILITATOR_TIMEOUT_MS && envClient.timeoutMs === FACILITATOR_TIMEOUT_MS && urlClient.timeoutMs === 5_000 && settleClient.timeoutMs === DEFAULT_LIMITS.settleTimeoutMs
      && DEFAULT_LIMITS.verifyTimeoutMs === 5_000 && FACILITATOR_TIMEOUT_MS === 5_000,
    `cdp ${client.timeoutMs} url ${urlClient.timeoutMs} settle ${settleClient.timeoutMs}, verifyTimeoutMs default ${DEFAULT_LIMITS.verifyTimeoutMs}`);

  // T10: the vault agent's key. In-process first: where it comes from, what is refused, and that it leaves process.env.
  const agentKey = generatePrivateKey();
  const agentAddr = privateKeyToAccount(agentKey).address;
  const otherKey = generatePrivateKey();
  const badKey = `0x${'f'.repeat(64)}`; // above the curve order: not a key
  agentKeys.push(agentKey, otherKey, badKey);
  const agentCfg = (over = {}) => ({ agent: { keyVar: 'T10_AGENT_KEY', address: agentAddr, ...over } });
  const envA = { T10_AGENT_KEY: agentKey, [AGENT_KEY_VAR]: otherKey, KEEP: '1' };
  const acct = agentFrom(agentCfg(), envA);
  record(g, 'agent key from the environment -> an account for the configured address; the variable and AGENT_PRIVATE_KEY are gone from env, the rest kept; the account object never carries the key (T10)',
    acct?.address === agentAddr && !('T10_AGENT_KEY' in envA) && !(AGENT_KEY_VAR in envA) && envA.KEEP === '1' && !JSON.stringify(acct).includes(agentKey.slice(2)),
    `${acct?.address} env ${Object.keys(envA).join(',')}`);
  const envNone = { [AGENT_KEY_VAR]: agentKey };
  const noAgent = agentFrom({}, envNone);
  record(g, 'a config without an agent (the Sepolia one) -> no account, and AGENT_PRIVATE_KEY is still deleted from env (T10)', noAgent === null && !(AGENT_KEY_VAR in envNone), `${noAgent} env ${Object.keys(envNone).join(',') || 'empty'}`);
  const errOf = (c, env) => { try { agentFrom(c, env); return 'accepted'; } catch (e) { return e.message; } };
  const eBad = errOf(agentCfg(), { T10_AGENT_KEY: badKey });
  const eOther = errOf(agentCfg(), { T10_AGENT_KEY: otherKey });
  const eMissing = errOf(agentCfg(), {});
  const agentEnvFile = join(dir, '.env.agent-test');
  writeFileSync(agentEnvFile, `T10_AGENT_KEY=${agentKey}\n`, { mode: 0o600 });
  const fromFile = agentFrom(agentCfg({ envFile: agentEnvFile }), {});
  const noKey = (m) => !agentKeys.some((k) => m.includes(k.replace(/^0x/, '')));
  record(g, 'agent key invalid, someone else\'s, or absent -> refused, the message names the variable and address only; from the envFile when the environment has none (T10)',
    /T10_AGENT_KEY is not a valid private key/.test(eBad) && /T10_AGENT_KEY is not the key of agent 0x/.test(eOther) && /not in the environment/.test(eMissing)
      && [eBad, eOther, eMissing].every(noKey) && fromFile?.address === agentAddr,
    `${eBad} / ${eOther} / ${eMissing} / file ${fromFile?.address === agentAddr}`);
  const cfgErr = (agent) => { try { loadConfig(cfg({ agent })); return 'accepted'; } catch (e) { return e.message.split(': ').at(-1); } };
  const vErr = (a, v) => { try { agentMatchesVault(a, v); return 'ok'; } catch (e) { return e.message; } };
  const vaultOther = privateKeyToAccount(otherKey).address;
  record(g, 'config agent: lowercase (unchecksummed) address or a bad keyVar refused, checksummed accepted; vault.agent() must equal the key\'s address (case-blind), no agent -> nothing to check (T10)',
    cfgErr({ keyVar: 'T10_AGENT_KEY', address: agentAddr.toLowerCase() }) !== 'accepted' && cfgErr({ keyVar: 'bad var', address: agentAddr }) !== 'accepted'
      && cfgErr({ keyVar: 'T10_AGENT_KEY', address: agentAddr }) === 'accepted' && vErr(acct, agentAddr.toLowerCase()) === 'ok' && /is not vault\.agent\(\)/.test(vErr(acct, vaultOther)) && vErr(null, vaultOther) === 'ok',
    `${cfgErr({ keyVar: 'T10_AGENT_KEY', address: agentAddr.toLowerCase() })} | ${vErr(acct, vaultOther)}`);

  // T10 through the process, on the real Sepolia vault (its agent is the testnet deployer, so a fresh key is not it).
  const { network: sepNet, chainId: sepId, rpc: sepRpc } = JSON.parse(readFileSync(`${ROOT}config/server.base-sepolia.json`, 'utf8'));
  const SEPOLIA = { network: sepNet, chainId: sepId, rpc: sepRpc }; // the live unit's RPC, from its config
  const sepRec = join(dir, 'sepolia-deploy.json');
  writeFileSync(sepRec, JSON.stringify({ chainId: 84532, address: '0xb9aB01bAcEd42E7f03233cCf2279Bff8b6350d52' }));
  const sepFac = express().get('/supported', (req, res) => res.json({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:84532' }], extensions: [], signers: {} }));
  const sepFacServer = await new Promise((resolve) => { const s = sepFac.listen(0, '127.0.0.1', () => resolve(s)); });
  const sepCfg = (over) => cfg({ ...SEPOLIA, port: free, deployment: sepRec, facilitator: { kind: 'url', url: `http://127.0.0.1:${sepFacServer.address().port}` }, ...over });
  const childEnv = (extra) => { const e = { ...process.env, ...extra }; delete e.STATE_DIRECTORY; return e; };
  const withAgent = { agent: { keyVar: 'T10_AGENT_KEY', address: agentAddr } };
  const ca = await run(['check', sepCfg(withAgent)], childEnv({ T10_AGENT_KEY: agentKey }));
  const sa = await run([sepCfg(withAgent)], childEnv({ T10_AGENT_KEY: agentKey }), /preflight on/);
  const cb2 = await run(['check', sepCfg(withAgent)], childEnv({ T10_AGENT_KEY: badKey }));
  const sn = await run([sepCfg({})], childEnv({ [AGENT_KEY_VAR]: agentKey }), /preflight on/);
  sepFacServer.close();
  const t10Out = [ca, sa, cb2, sn].map((r) => r.out).join('\n');
  record(g, '`check` with a fresh agent key on the Sepolia vault: PASS key loaded (address only), PASS payTo, FAIL agent key = vault.agent(); an invalid key -> FAIL naming the variable (T10)',
    ca.code === 1 && has(ca, new RegExp(`^PASS agent key T10_AGENT_KEY loaded \\| ${agentAddr}`)) && has(ca, /^PASS payTo/) && has(ca, /^FAIL agent key = vault\.agent\(\)/)
      && cb2.code === 1 && has(cb2, /^FAIL agent key T10_AGENT_KEY \| T10_AGENT_KEY is not a valid private key/),
    `${rowsOf(ca).filter((l) => /agent/.test(l)).map((l) => l.slice(0, 90)).join(' ; ')}`);
  record(g, 'start with an agent key that is not vault.agent() -> refused before the facilitator, exit 1, both addresses named; start with no agent in the config and AGENT_PRIVATE_KEY in the environment (the live Sepolia unit) -> serves, "key not loaded" (T10)',
    sa.code === 1 && /server not started: agent key 0x[0-9a-fA-F]{40} is not vault\.agent\(\) 0xfb2594F5B5514b862aBCE8E5FbCdC3774150584b/.test(sa.out) && !/preflight on/.test(sa.out)
      && /preflight on .*\| agent key not loaded/.test(sn.out),
    `${sa.out.trim().split('\n').at(-1).slice(0, 140)} | ${(sn.out.match(/\| agent [^\n]*/) ?? [''])[0]}`);
  record(g, 'no output of those four processes holds any agent key, with or without 0x (T10)', noKey(t10Out) && t10Out.length > 0, `${t10Out.length} chars`);

  // T5: IPv4 is forced by server.mjs itself (a child with no NODE_OPTIONS), by the npm scripts, and by the unit.
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const familyOf = (imp) => {
    const code = `import dns from 'node:dns'; import net from 'node:net'; ${imp} console.log(JSON.stringify({ order: dns.getDefaultResultOrder(), auto: net.getDefaultAutoSelectFamily() }));`;
    const r = spawnSync('node', ['--input-type=module', '-e', code], { cwd: ROOT, env, encoding: 'utf8', timeout: 60_000 });
    return parse(r.stdout.trim()) ?? { error: r.stderr.slice(0, 200) };
  };
  const withServer = familyOf(`await import(${JSON.stringify(`${ROOT}server.mjs`)});`);
  const bare = familyOf('');
  const scripts = JSON.parse(readFileSync(`${ROOT}package.json`, 'utf8')).scripts;
  const v4 = ['start', 'server:check', 'test:server'].filter((k) => scripts[k]?.startsWith('NODE_OPTIONS=--dns-result-order=ipv4first node '));
  const unit = readFileSync(`${ROOT}deploy/stocksmaxxing-preflight.service`, 'utf8');
  const unitOk = /^Environment=NODE_OPTIONS=--dns-result-order=ipv4first$/m.test(unit) && /^ExecStart=\/usr\/bin\/node \S*server\.mjs \S+/m.test(unit) && /^Restart=always$/m.test(unit);
  const nofile = Number(unit.match(/^LimitNOFILE=(\d+)$/m)?.[1] ?? 0);
  record(g, `the unit keeps the answer cache in StateDirectory=stocksmaxxing (start() reads $STATE_DIRECTORY) and allows more files than maxConnections ${SERVER_LIMITS.maxConnections} (Hermes r2 #8, #9)`,
    /^StateDirectory=stocksmaxxing$/m.test(unit) && nofile > SERVER_LIMITS.maxConnections + 256 && statePathFor({}, { STATE_DIRECTORY: '/var/lib/stocksmaxxing' }) === `/var/lib/stocksmaxxing/${STATE_FILE}`
      && statePathFor({ stateDir: '/tmp/x' }, {}) === `/tmp/x/${STATE_FILE}` && statePathFor({}, {}) === null,
    `StateDirectory ${/^StateDirectory=stocksmaxxing$/m.test(unit)} LimitNOFILE ${nofile}`);
  let installed = 'not installed or not readable';
  try { installed = readFileSync('/etc/systemd/system/stocksmaxxing-preflight.service', 'utf8') === unit ? 'same as the repo copy' : 'DIFFERENT from the repo copy'; } catch { /* kept */ }
  record(g, 'IPv4: a child importing server.mjs with no NODE_OPTIONS gets ipv4first + no IPv6 fallback (a bare child does not); npm scripts and the systemd unit pass NODE_OPTIONS (T5)',
    withServer.order === 'ipv4first' && withServer.auto === false && bare.order === 'verbatim' && bare.auto === true && v4.length === 3 && unitOk && !installed.startsWith('DIFFERENT')
      && dns.getDefaultResultOrder() === 'ipv4first' && net.getDefaultAutoSelectFamily() === false,
    `child ${JSON.stringify(withServer)} bare ${JSON.stringify(bare)} scripts ${v4.join(' ')} unit ${unitOk ? 'ok' : 'MISSING'} installed ${installed}`);

  // Hermes #15 / server #6: an RPC URL with a key in its path, through `check` and through a start that fails at the chain read.
  const rk = await run(['check', cfg({ port: free, rpc: FAKE_RPC })]);
  const rec = join(dir, 'deploy.json');
  writeFileSync(rec, JSON.stringify({ chainId: 8453, address: vault }));
  const rs = await run([cfg({ port: free, rpc: FAKE_RPC, deployment: rec })]);
  const failRpc = rowsOf(rk).find((l) => l.startsWith('FAIL RPC'));
  record(g, '`check` with a keyed RPC URL: RPC FAIL shows [url], neither host nor key', rk.code === 1 && !!failRpc && failRpc.includes('[url]') && !/127\.0\.0\.1:9(?!\d)/.test(rk.out) && !rk.out.includes('FAKEKEY'),
    failRpc?.slice(0, 120));
  record(g, 'start with a keyed RPC URL fails at the vault read; the message has neither host nor key', rs.code === 1 && /server not started/.test(rs.out) && !rs.out.includes('FAKEKEY') && !/127\.0\.0\.1:9(?!\d)/.test(rs.out),
    rs.out.trim().split('\n').at(-1).slice(0, 120));
  record(g, 'no log line or process output contains the CDP secret', ![...logs, ...outputs].some((l) => String(l).includes(secret)));
}

try {
  await setup();
  await freePaths();
  await paidPaths();
  await faultPaths();
  await verifyPaths();
  await dashboardPaths();
  await processPaths();
} catch (e) {
  await harness(e.stack ?? e.message);
}
await finish(results.some((r) => !r.pass) ? 1 : 0);
