// T6: server.mjs end to end against Base mainnet state, hardened with the Hermes server audit (9 Dec 2026).
// READ ONLY + SIMULATION: the vault exists only inside eth_simulateV1 (a prelude on the pinned fixture block, funded
// and allocated so its buy() can run), payments are signed by throwaway buyers whose USDC is a state override, and
// the facilitator is test/x402-sim-facilitator.mjs (real @x402/evm verify/settle code at head - 3, settlement
// simulated, nothing broadcast; settle faults on demand). No CDP call, no real key: the CDP auth path is checked with
// a throwaway Ed25519 key, offline, with fetch intercepted. Evidence names the RPC by a label, never its URL.
//
//   node test/server.sim.mjs            (RPC=<url> to change the endpoint)
//
// Exit codes: 0 all pass | 1 a server assertion failed | 2 harness failure.
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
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
  parseEventLogs, getAddress,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from '@x402/core/http';
import { ExactEvmScheme as ClientScheme } from '@x402/evm/exact/client';
import { wrapFetchWithPayment } from '@x402/fetch';
import { compileWithMocks } from '../lib/build.mjs';
import * as chain from '../lib/chain.mjs';
import {
  createApp, facilitatorFrom, facilitatorSupports, parseUsd, serve, heldSize, paymentStats, holdUntil, loadConfig,
  chainSettlementProbe, SERVER_LIMITS, DEFAULT_LIMITS,
} from '../server.mjs';
import { startSimFacilitator } from './x402-sim-facilitator.mjs';
import * as S from './sim-vault.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const RPC = process.env.RPC ?? 'https://base-rpc.publicnode.com';
const RPC_LABEL = process.env.RPC ? 'RPC from the RPC env variable (URL not recorded)' : 'default public Base RPC (URL not recorded)'; // Hermes server #6
const RPC_HOST = new URL(RPC).host;
const FAKE_RPC = 'http://127.0.0.1:9/v2/FAKEKEY'; // Hermes #15: this key must never appear in any output
const { USDC, NVDAC, POOL, FIXTURE_BLOCK: FIX } = S;
const NETWORK = 'eip155:8453';
const PRICE = 10_000n; // $0.01
const PATH = '/preflight?token=NVDAc&usd=0.5';
const PATH_OTHER = '/preflight?token=NVDAc&usd=0.6';

const usdcAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)', 'function authorizationState(address,bytes32) view returns (bool)',
  'function name() view returns (string)', 'function version() view returns (string)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)', 'event Transfer(address indexed from, address indexed to, uint256 value)',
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

// E (Hermes #15, server #6, T6): nothing this run produced, the evidence file included, may hold any of these.
const LEAKS = [
  ['fake RPC key', (t) => t.includes('FAKEKEY')],
  ['fake RPC host', (t) => /127\.0\.0\.1:9(?!\d)/.test(t)],
  ['real RPC host', (t) => t.includes(RPC_HOST)],
  ['a JWT', (t) => /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(t)],
  ['a URL from a handler error', (t) => t.includes('SECRETPATH') || t.includes('k3y-secret')],
  ['the probe RPC key', (t) => t.includes('PROBEKEY') || t.includes('probe-secret')],
  ['the CDP secret', (t) => !!cdpSecret && t.includes(cdpSecret)],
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
  record('E leaks', 'no log line, response, process output, result or the evidence file holds an RPC key or host (fake or real), a JWT, a handler-error URL, the probe key or the CDP secret',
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
let buyerA; let buyerB; let buyerC; let poor; let open; let sat; let slowPub;
const mode = { rpcDown: false, saturday: false };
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
    async getLogs({ args }) {
      const want = encodeEventTopics({ abi: usdcAbi, eventName: 'AuthorizationUsed', args: { authorizer: args.authorizer, nonce: args.nonce } });
      return [...fac.receipts].flatMap(([hash, r]) => (r.logs ?? [])
        .filter((l) => getAddress(l.address) === USDC && want.every((t, i) => l.topics?.[i]?.toLowerCase() === t.toLowerCase()))
        .map((l) => ({ ...l, transactionHash: hash })));
    },
    async getTransactionReceipt({ hash }) {
      const r = fac.receipts.get(hash);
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
  for (const [label, p] of [['open', open], ['saturday', sat]]) {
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
    tokens: [{ symbol: 'NVDAc', address: NVDAC }], facilitator: new HTTPFacilitatorClient({ url: fac.url }),
    chainCtx: () => (mode.rpcDown ? chain.context(fakePub, { block: FIX }) : chain.context(pub, { block: FIX, prelude: (mode.saturday ? sat : open).blocks })),
    settlementProbe: chainSettlementProbe(probeClient(), USDC),
    limits: { unpaidPerMin: 100_000, paidPerMin: 100_000 }, // the suite itself is one IP; limits get their own instance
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
  const r = await fetch(url + path, { headers, ...init });
  const text = await r.text();
  outputs.push(text);
  let body; try { body = JSON.parse(text); } catch { body = text; }
  const reqH = r.headers.get('payment-required');
  const settle = r.headers.get('payment-response');
  const required = reqH ? decodePaymentRequiredHeader(reqH) : null;
  return {
    status: r.status, body, text, required, why: required ? required.error : body?.error, settle: settle ? decodePaymentResponseHeader(settle) : null,
    settleRaw: settle, cache: r.headers.get('cache-control') ?? '', retryAfter: r.headers.get('retry-after'),
  };
}
/** Re-sign an EIP-3009 authorization after changing it (a correctly signed but unacceptable payment). */
async function resign(payload, acct) {
  const a = payload.payload.authorization;
  payload.payload.signature = await acct.signTypedData({
    domain: { name: usdcName, version: usdcVersion, chainId: 8453, verifyingContract: USDC },
    primaryType: 'TransferWithAuthorization',
    types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
    message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
  });
  return payload;
}
async function readAfterSettlements(functionName, args) {
  const data = encodeFunctionData({ abi: usdcAbi, functionName, args });
  const [c] = (await fac.simulate([{ to: USDC, data }])).calls;
  return decodeFunctionResult({ abi: usdcAbi, functionName, data: c.returnData });
}
/** A raw HTTP request (fetch refuses a GET with a body). */
function rawRequest(url, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const req = http.request({ host: u.hostname, port: u.port, path, method, headers }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => { outputs.push(text); resolve({ status: res.statusCode, text }); });
    });
    req.on('error', (e) => resolve({ status: 0, text: e.message }));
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

  // T2: two concurrent requests with one authorization: one is answered, the other gets 409 without reaching verify.
  const payB = await paymentFor(buyerB);
  const v1 = fac.stats.verify;
  const both = await Promise.all([send(payB.headers), send(payB.headers)]);
  const conflict = both.find((x) => x.status === 409);
  record(g, 'same payment twice concurrently -> one 200, one 409 PAYMENT_IN_FLIGHT + Retry-After; verify === v+1, one settlement (T2, Hermes #4)',
    both.map((x) => x.status).sort().join() === '200,409' && conflict?.body.error === 'PAYMENT_IN_FLIGHT' && Number(conflict?.retryAfter) > 0 && fac.stats.verify === v1 + 1 && fac.stats.settled === s0 + 2,
    `${both.map((x) => `${x.status} ${x.why ?? x.body.verdict}`).join(' / ')} verify +${fac.stats.verify - v1}`);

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
  const s1 = fac.stats.settled; const st1 = fac.stats.settle; const fs1 = fac.stats.failedSettle;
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
  record(g, 'every reason in every answer is a stable code with structured fields, no raw detail text (Hermes #16)',
    [ok, satR, down].every((x) => (x.body.reasons ?? []).every((r) => /^[A-Za-z_]+$/.test(r.code) && !('detail' in r))));

  // The standard x402 fetch client against this server.
  const pf = wrapFetchWithPayment(fetch, new x402Client().register('eip155:*', new ClientScheme(buyerB)));
  const std = await pf(base + PATH);
  const stdBody = await std.json();
  record(g, '@x402/fetch client pays and gets 200 GO', std.status === 200 && stdBody.verdict === 'GO' && fac.stats.settled === s1 + 3, `${std.status} ${stdBody.verdict}`);
  record(g, 'exactly 5 settlements so far: A, the concurrent pair once, the retry after the RPC, Saturday, the fetch client (T7)', fac.stats.settled === 5, `settled ${fac.stats.settled}`);
  record(g, `vault balance after all settlements = ${fac.stats.settled} x price`, (await readAfterSettlements('balanceOf', [vault])) === BigInt(fac.stats.settled) * PRICE);

  const reqLines = events('request');
  record(g, 'request log: one JSON line per request, no payment header content; no hold left behind',
    reqLines.length > 20 && !logs.some((l) => l.includes(pay.headers['PAYMENT-SIGNATURE'].slice(0, 40)) || /signature/i.test(l)) && heldSize(mainApp) === 0,
    `${reqLines.length} request lines, e.g. ${JSON.stringify(reqLines.find((l) => l.verdict === 'GO'))}`);
}

// ------------------------------------------------------------------ C. faults, limits (each on its own instance)

async function faultPaths() {
  const g = 'C faults';
  const fast = { paidPerMin: 1000, unpaidPerMin: 1000 };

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
  const released = await waitFor(() => heldSize(slow.app) === 0, 2000, 10);
  const closed = await waitFor(() => events('client_closed').length > 0, 30_000);
  await sleep(500);
  record(g, 'buyer aborts mid-read -> hold released on close at once, handler answers 499 (client_closed), settle never called (Hermes #1, #5)',
    heldNow && how === 'AbortError' && released && closed && fac.stats.settle === s1 && fac.stats.settled === sd1,
    `held ${heldNow} ${how} released ${released} client_closed ${closed} settle +${fac.stats.settle - s1}`);
  const afterAbort = await send(payAb.headers);
  record(g, 'the same authorization after the abort -> 200 on the next try, settled once (the abort charged nothing)',
    afterAbort.status === 200 && fac.stats.settled === sd1 + 1, `${afterAbort.status} ${afterAbort.body.verdict}`);

  // Hermes #9: the facilitator settles but its answer is lost -> the chain says paid -> answer + the real receipt.
  const fx = await makeApp({ limits: { ...fast, settleTimeoutMs: 8000 } });
  const payL = await paymentFor(buyerA);
  const v0 = fac.stats.verify; const s2 = fac.stats.settle; const sd2 = fac.stats.settled;
  fac.faults.settle = 'error-after';
  const lost = await send(payL.headers, fx.url);
  fac.faults.settle = null;
  const lostRc = fac.receipts.get(lost.settle?.transaction);
  const lostLog = events('settle_unknown').find((l) => l.nonce === payL.payload.payload.authorization.nonce);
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
  const hungLog = events('settle_unknown').find((l) => l.nonce === payH.payload.payload.authorization.nonce);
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

  // Settle fails and nothing moved: 402, counted against payer and IP, and the authorization still pays later.
  const ff = await makeApp({ limits: fast });
  const payF = await paymentFor(buyerA);
  const sd5 = fac.stats.settled;
  fac.faults.settle = 'fail';
  const failed = await send(payF.headers, ff.url);
  fac.faults.settle = null;
  record(g, 'settle fails with nothing on chain -> 402 settle_failed (no facilitator text), failedSettle counted, settle_failed logged (Hermes #13)',
    failed.status === 402 && fac.stats.settled === sd5 && paymentStats(ff.app).failedSettle === 1 && events('settle_failed').length >= 1 && !failed.text.includes('sim fault'),
    `${failed.status} ${failed.why ?? failed.body?.error} failedSettle ${paymentStats(ff.app).failedSettle}`);
  const failedRetry = await send(payF.headers, ff.url);
  record(g, 'the same authorization after the failed settle -> 200, settled once (nonce still unused)', failedRetry.status === 200 && fac.stats.settled === sd5 + 1, `${failedRetry.status}`);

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
  const unkLog = events('settle_unknown').filter((l) => l.nonce === payU.payload.payload.authorization.nonce);
  record(g, 'settle answer lost + chain unreadable -> 502 SETTLEMENT_UNKNOWN; retry while unknown -> 503 + Retry-After; chain back -> 200 + receipt; settled once (Hermes #9)',
    unk.status === 502 && /^SETTLEMENT_UNKNOWN/.test(unk.body.error ?? '') && unk2.status === 503 && Number(unk2.retryAfter) > 0 && unk3.status === 200 && unk3.settle?.success === true
      && fac.stats.settled === sd6 + 1 && fac.stats.verify === v4 + 1 && unkLog.length >= 3 && unkLog.every((l) => !JSON.stringify(l).includes('PROBEKEY')),
    `${unk.status} / ${unk2.status} / ${unk3.status} settled +${fac.stats.settled - sd6} logs ${unkLog.map((l) => l.probe).join(',')}`);

  // Hermes #13: a payer or an IP with failedSettle failed settles in the window -> 429 before verify.
  const ft = await makeApp({ limits: { ...fast, failedSettle: 2 } });
  fac.faults.settle = 'fail';
  const xff = (ip) => ({ 'X-Forwarded-For': ip });
  const f1 = await send({ ...(await paymentFor(buyerA)).headers, ...xff('10.0.0.1') }, ft.url);
  const f2 = await send({ ...(await paymentFor(buyerA)).headers, ...xff('10.0.0.2') }, ft.url);
  const v5 = fac.stats.verify;
  const f3 = await send({ ...(await paymentFor(buyerA)).headers, ...xff('10.0.0.3') }, ft.url);
  record(g, 'payer with 2 failed settles (from 2 IPs) -> 429 SETTLE_FAILURES + Retry-After from a third IP, not verified (Hermes #13)',
    f1.status === 402 && f2.status === 402 && f3.status === 429 && f3.body.error === 'SETTLE_FAILURES' && Number(f3.retryAfter) > 0 && fac.stats.verify === v5,
    `${f1.status} ${f2.status} ${f3.status} ${f3.body.error}`);
  const i1 = await send({ ...(await paymentFor(buyerB)).headers, ...xff('10.0.0.9') }, ft.url);
  const i2 = await send({ ...(await paymentFor(buyerC)).headers, ...xff('10.0.0.9') }, ft.url);
  const v6 = fac.stats.verify;
  const i3 = await send({ ...(await paymentFor(buyerC)).headers, ...xff('10.0.0.9') }, ft.url);
  fac.faults.settle = null;
  record(g, 'IP with 2 failed settles (2 payers) -> 429 SETTLE_FAILURES for its next paid request, not verified (Hermes #13)',
    i1.status === 402 && i2.status === 402 && i3.status === 429 && i3.body.error === 'SETTLE_FAILURES' && fac.stats.verify === v6, `${i1.status} ${i2.status} ${i3.status}`);

  // Hermes #3: per-IP limits with the defaults (X-Forwarded-For from loopback = Caddy's client IP).
  const rl = await makeApp({ limits: { ...DEFAULT_LIMITS } });
  const statuses = [];
  for (let i = 0; i < DEFAULT_LIMITS.unpaidPerMin; i += 1) statuses.push((await fetch(`${rl.url}/health`, { headers: xff('10.1.1.1') })).status);
  const over = await send(xff('10.1.1.1'), rl.url, '/health');
  const otherIp = (await fetch(`${rl.url}/health`, { headers: xff('10.1.1.2') })).status;
  record(g, `${DEFAULT_LIMITS.unpaidPerMin} unpaid requests a minute per IP, the next -> 429 RATE_LIMITED + Retry-After (1..60 s); another IP unaffected (Hermes #3)`,
    statuses.every((s) => s === 200) && over.status === 429 && over.body.error === 'RATE_LIMITED' && Number(over.retryAfter) >= 1 && Number(over.retryAfter) <= 60 && otherIp === 200,
    `${statuses.length} x 200, then ${over.status} Retry-After ${over.retryAfter}, other IP ${otherIp}`);
  const paidSt = [];
  for (let i = 0; i < DEFAULT_LIMITS.paidPerMin; i += 1) paidSt.push((await send({ 'PAYMENT-SIGNATURE': 'garbage', ...xff('10.1.1.3') }, rl.url)).status);
  const paidOver = await send({ 'PAYMENT-SIGNATURE': 'garbage', ...xff('10.1.1.3') }, rl.url);
  record(g, `${DEFAULT_LIMITS.paidPerMin} requests with a payment a minute per IP, the next -> 429 RATE_LIMITED before the payment is looked at (Hermes #3)`,
    paidSt.every((s) => s === 402) && paidOver.status === 429 && paidOver.body.error === 'RATE_LIMITED' && Number(paidOver.retryAfter) > 0, `${paidSt.join(',')} then ${paidOver.status}`);

  // Hermes #3: at most verifyInFlight paid requests in flight -> 429 BUSY for the next, not verified.
  const cap = await makeApp({ chainCtx: slowCtx, limits: { ...fast, verifyInFlight: 1 } });
  const payX = await paymentFor(buyerA);
  const payY = await paymentFor(buyerB);
  const vx = fac.stats.verify;
  const first = send(payX.headers, cap.url);
  await waitFor(() => fac.stats.verify === vx + 1, 10_000, 10);
  const second = await send(payY.headers, cap.url);
  const vAfter = fac.stats.verify;
  const firstR = await first;
  record(g, 'verifyInFlight 1: a second paid request while one is in flight -> 429 BUSY + Retry-After, not verified; the first -> 200 (Hermes #3)',
    second.status === 429 && second.body.error === 'BUSY' && Number(second.retryAfter) > 0 && vAfter === vx + 1 && firstR.status === 200, `${second.status} ${second.body.error} / ${firstR.status}`);

  // Hermes #1: at most maxHeld authorizations held -> 429 HOLDS_FULL.
  const hc = await makeApp({ chainCtx: slowCtx, limits: { ...fast, maxHeld: 1 } });
  const payM = await paymentFor(buyerB);
  const payN = await paymentFor(buyerC);
  const holdFirst = send(payM.headers, hc.url);
  await waitFor(() => heldSize(hc.app) === 1, 5000, 10);
  const holdSecond = await send(payN.headers, hc.url);
  const holdFirstR = await holdFirst;
  record(g, 'maxHeld 1: another payer while one authorization is held -> 429 HOLDS_FULL + Retry-After; the held one -> 200; none left after (Hermes #1)',
    holdSecond.status === 429 && holdSecond.body.error === 'HOLDS_FULL' && Number(holdSecond.retryAfter) > 0 && holdFirstR.status === 200 && heldSize(hc.app) === 0,
    `${holdSecond.status} ${holdSecond.body.error} / ${holdFirstR.status}`);

  // Hermes #1: hold expiry = min(validBefore, now + maxTimeoutSeconds + 30).
  const t = 1_800_000_000;
  record(g, 'holdUntil = min(validBefore, now + maxTimeoutSeconds + 30); a far or unreadable validBefore is capped (Hermes #1)',
    holdUntil(String(t + 10 ** 9), t, 120) === t + 150 && holdUntil(String(t + 40), t, 120) === t + 40 && holdUntil('not a number', t, 120) === t + 150 && holdUntil(String(t + 10), t, 600) === t + 10,
    `${holdUntil(String(t + 10 ** 9), t, 120) - t} ${holdUntil(String(t + 40), t, 120) - t}`);

  // Hermes #15: the server start() uses.
  const sl = (await listen(createApp(appArgs))).server;
  record(g, `serve(): requestTimeout ${SERVER_LIMITS.requestTimeout}, headersTimeout ${SERVER_LIMITS.headersTimeout}, keepAliveTimeout ${SERVER_LIMITS.keepAliveTimeout}, maxConnections ${SERVER_LIMITS.maxConnections} (Hermes #15)`,
    sl.requestTimeout === 10_000 && sl.headersTimeout === 10_000 && sl.keepAliveTimeout === 5_000 && sl.maxConnections === 256,
    `${sl.requestTimeout} ${sl.headersTimeout} ${sl.keepAliveTimeout} ${sl.maxConnections}`);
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
  const run = (args) => new Promise((resolve) => {
    const child = spawn('node', ['server.mjs', ...args], { cwd: ROOT });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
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
  await processPaths();
} catch (e) {
  await harness(e.stack ?? e.message);
}
await finish(results.some((r) => !r.pass) ? 1 : 0);
