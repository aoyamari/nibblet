// T6: server.mjs end to end against Base mainnet state. READ ONLY + SIMULATION: the vault exists only inside
// eth_simulateV1 (prelude), payments are signed by throwaway buyers whose USDC is a state override, and the
// facilitator is test/x402-sim-facilitator.mjs (real @x402/evm verify/settle code, settlement simulated, nothing
// broadcast). No CDP call, no real key: the CDP auth path is checked with a throwaway Ed25519 key, offline.
//
//   node test/server.sim.mjs            (RPC=<url> to change the endpoint)
//
// Exit codes: 0 all pass | 1 a server assertion failed | 2 harness failure.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  encodeDeployData, encodeFunctionData, decodeFunctionResult, encodeAbiParameters, getContractAddress, keccak256, toHex, parseAbi,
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
import { createApp, facilitatorFrom, parseUsd } from '../server.mjs';
import { startSimFacilitator } from './x402-sim-facilitator.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const RPC = process.env.RPC ?? 'https://base-rpc.publicnode.com';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const NVDAC = '0xb20000000000000000000078ee7ce2fE4908108C';
const FEED = '0x04689a41629776563E6822F76f2e57D148d28513';
const POOL = '0x853F5f1B92b16714Fe6CDA67CAad0856B83C7ab9';
const ROUTER = '0x698Cb2b6dd822994581fEa6eA4Fc755d1363A92F';
const FACTORY = '0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef';
const NETWORK = 'eip155:8453';
const PRICE = 10_000n; // $0.01
const OPEN = new Date('2026-12-08T15:00:00Z'); // Tue 10:00 New York
const SATURDAY = new Date('2026-12-12T15:00:00Z');
const PATH = '/preflight?token=NVDAc&usd=0.5';

const C = compileWithMocks();
const usdcAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)', 'function authorizationState(address,bytes32) view returns (bool)',
  'function name() view returns (string)', 'function version() view returns (string)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)', 'event Transfer(address indexed from, address indexed to, uint256 value)',
]);
const fresh = () => privateKeyToAccount(generatePrivateKey());
const slotOf = (a) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, 9n]));

// ------------------------------------------------------------------ results

const results = [];
const info = {};
const record = (group, name, pass, detail = '') => {
  results.push({ group, case: name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL [SERVER]'} ${group} | ${name}${detail ? ` | ${detail}` : ''}`);
};
const cleanup = [];
async function finish(code, note) {
  for (const f of cleanup.reverse()) await f().catch(() => {});
  const failed = results.filter((r) => !r.pass).length;
  writeFileSync(`${ROOT}evidence/t6_server_result.json`, chain.toJson({ at: new Date().toISOString(), rpc: RPC, passed: results.length - failed, failed, note, info, results }, 1));
  console.log(`\n${results.length - failed}/${results.length} pass${note ? ` | ${note}` : ''} | written to evidence/t6_server_result.json`);
  process.exit(code);
}
const harness = async (msg) => {
  console.log(`FAIL [HARNESS] ${msg}`);
  await finish(2, `harness: ${msg}`);
};

// ------------------------------------------------------------------ setup: vault in simulation, funded buyers

const pub = chain.client(RPC, 8453);
const head = (await pub.getBlockNumber()) - 3n;
const T0 = (await pub.getBlock({ blockNumber: head })).timestamp + 60n;
info.baseBlock = head;

// Feed calibrated to the real pool's $0.50 fill (as in test/chain.sim.mjs), so the paid answer is GO.
const q = await chain.quote(chain.context(pub, { block: head }), { usdc: USDC, clFactory: FACTORY }, { token: NVDAC, router: ROUTER, pool: POOL, tickSpacing: 10 }, 500_000n);
if (!q.ok) await harness(`live quote failed: ${q.detail}`);
const answer = (500_000n * 10n ** 16n) / (q.amountOut * 10n ** 6n);

const OWNER = fresh().address;
const deployCall = (art, args) => ({ from: OWNER, data: encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args }) });
const feed = getContractAddress({ from: OWNER, nonce: 0n });
const vault = getContractAddress({ from: OWNER, nonce: 1n });
const prelude = [{
  blockOverrides: { time: toHex(T0) },
  calls: [
    deployCall(C.MockFeed, [8, answer, T0]),
    deployCall(C.Vault, [USDC, FACTORY, fresh().address, fresh().address, [NVDAC], [feed], [ROUTER], [POOL], [10]]),
  ],
}];
const buyerA = fresh();
const buyerB = fresh();
const poor = fresh();
const funding = { stateOverrides: { [USDC]: { stateDiff: { [slotOf(buyerA.address)]: toHex(1_000_000n, { size: 32 }), [slotOf(buyerB.address)]: toHex(1_000_000n, { size: 32 }) } } }, calls: [] };
{
  const out = await pub.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: [funding, ...prelude], validation: false }, toHex(head)] });
  const bad = out.at(-1).calls.findIndex((c) => c.status !== '0x1');
  if (bad >= 0) await harness(`prelude call ${bad} failed`);
}

const fac = await startSimFacilitator({ pub, block: head, baseBlocks: [funding, ...prelude] });
cleanup.push(fac.close);
const [usdcName, usdcVersion] = await Promise.all(['name', 'version'].map((f) => pub.readContract({ address: USDC, abi: usdcAbi, functionName: f })));

const logs = [];
const mode = { rpcDown: false, now: OPEN };
const downPub = chain.client('http://127.0.0.1:9', 8453);
const appArgs = {
  network: NETWORK, vault, usdc: USDC, usdcDomain: { name: usdcName, version: usdcVersion }, price: PRICE,
  tokens: [{ symbol: 'NVDAc', address: NVDAC }], facilitator: new HTTPFacilitatorClient({ url: fac.url }),
  chainCtx: () => (mode.rpcDown ? chain.context(downPub, { block: head }) : chain.context(pub, { block: head, prelude })),
  now: () => mode.now, log: (l) => logs.push(l),
};
const listen = async (app) => {
  const s = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  cleanup.push(() => new Promise((r) => s.close(r)));
  return `http://127.0.0.1:${s.address().port}`;
};
const base = await listen(createApp(appArgs));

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
const send = async (headers, url = base) => {
  const r = await fetch(url + PATH, { headers });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  const req = r.headers.get('payment-required');
  const settle = r.headers.get('payment-response');
  return { status: r.status, body, why: req ? decodePaymentRequiredHeader(req).error : body?.error, settle: settle ? decodePaymentResponseHeader(settle) : null };
};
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

// ------------------------------------------------------------------ A. free paths

async function freePaths() {
  const g = 'A free';
  const r = await fetch(base + PATH);
  const req = decodePaymentRequiredHeader(r.headers.get('payment-required'));
  const a = req.accepts?.[0] ?? {};
  info.paymentRequired = req;
  record(g, 'no payment -> 402', r.status === 402, String(r.status));
  record(g, '402 asks for x402 v2 exact on eip155:8453, payTo = vault, asset = native USDC, 10000 units ($0.01)',
    req.x402Version === 2 && req.accepts.length === 1 && a.scheme === 'exact' && a.network === NETWORK && getAddress(a.payTo) === vault
      && getAddress(a.asset) === USDC && a.amount === '10000', `${a.scheme} ${a.network} payTo ${a.payTo} asset ${a.asset} amount ${a.amount}`);
  record(g, '402 pins assetTransferMethod eip3009 and the on-chain USDC EIP-712 domain',
    a.extra?.assetTransferMethod === 'eip3009' && a.extra?.name === usdcName && a.extra?.version === usdcVersion, JSON.stringify(a.extra));
  record(g, '402 carries Bazaar discovery metadata (query params token, usd)',
    !!req.extensions?.bazaar?.info?.input?.queryParams?.token && !!req.extensions?.bazaar?.schema, Object.keys(req.extensions ?? {}).join(','));

  const h = await (await fetch(`${base}/health`)).json();
  record(g, '/health is free and shows payTo + asset', getAddress(h.payTo) === vault && getAddress(h.asset) === USDC && h.assetTransferMethod === 'eip3009');

  const verifyBefore = fac.stats.verify;
  const bad = [];
  for (const qs of ['token=NVDAc&usd=abc', 'token=FOO&usd=0.5', 'token=NVDAc&usd=0', 'token=NVDAc&usd=0.0000001', 'token=NVDAc', 'usd=0.5', `token=${POOL}&usd=0.5`]) {
    bad.push(`${qs}:${(await fetch(`${base}/preflight?${qs}`)).status}`);
  }
  record(g, 'bad input -> 400 before any payment is asked (never 402, facilitator untouched)',
    bad.every((b) => b.endsWith(':400')) && fac.stats.verify === verifyBefore, bad.join(' '));
  record(g, 'parseUsd: 0.5, 1000000, 6 decimals ok; 7 decimals, 0, negative, exponent rejected',
    parseUsd('0.5') === 500_000n && parseUsd('1000000') === 1_000_000_000_000n && parseUsd('0.000001') === 1n
      && [parseUsd('0.0000001'), parseUsd('0'), parseUsd('-1'), parseUsd('1e3'), parseUsd('1000001')].every((v) => v === null));
}

// ------------------------------------------------------------------ B. paid paths

async function paidPaths() {
  const g = 'B paid';
  const s0 = fac.stats.settled;
  const pay = await paymentFor(buyerA);
  const ok = await send(pay.headers);
  record(g, 'valid payment -> 200 GO, settled once', ok.status === 200 && ok.body.verdict === 'GO' && ok.settle?.success === true && fac.stats.settled === s0 + 1,
    `${ok.status} ${ok.body.verdict} ${chain.toJson(ok.body.reasons)} settled ${fac.stats.settled - s0}`);
  record(g, 'response echoes the request and the vault limits; source block pinned', ok.body.request?.token === 'NVDAc' && ok.body.request?.usd === '0.5' && ok.body.vault?.limits?.deviationBps === '200');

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

  // Replay, three ways.
  const v0 = fac.stats.verify;
  const again = await send(pay.headers);
  record(g, 'replay of the same payment -> 402 from the server guard, facilitator not even asked', again.status === 402 && fac.stats.verify === v0 && fac.stats.settled === s0 + 1, `${again.status} ${again.why}`);
  const base2 = await listen(createApp(appArgs)); // fresh guard: proves the facilitator + USDC layer rejects it too
  const again2 = await send(pay.headers, base2);
  record(g, 'replay on a fresh server instance -> 402 from the facilitator (USDC nonce already used)', again2.status === 402 && fac.stats.settled === s0 + 1, `${again2.status} ${again2.why}`);
  const payB = await paymentFor(buyerB);
  const both = await Promise.all([send(payB.headers), send(payB.headers)]);
  record(g, 'same payment twice concurrently -> exactly one 200, one 402, one settlement',
    both.map((x) => x.status).sort().join() === '200,402' && fac.stats.settled === s0 + 2, both.map((x) => `${x.status} ${x.why ?? x.body.verdict}`).join(' / '));

  // Broken or unacceptable payments: 402, nothing settled, the handler never runs.
  const s1 = fac.stats.settled;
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
    record(g, `${label} -> 402, nothing settled`, r.status === 402 && fac.stats.settled === s1, `${r.status} ${r.why}`);
  }
  const p2 = await paymentFor(poor);
  const r2 = await send(p2.headers);
  record(g, 'buyer without USDC -> 402, nothing settled', r2.status === 402 && fac.stats.settled === s1, `${r2.status} ${r2.why}`);
  const r3 = await send({ 'PAYMENT-SIGNATURE': 'not-base64!' });
  record(g, 'garbage payment header -> 402', r3.status === 402 && fac.stats.settled === s1, `${r3.status} ${r3.why}`);

  // RPC down: 503 (never GO), not charged; the same authorization works once the RPC is back.
  const payC = await paymentFor(buyerA);
  mode.rpcDown = true;
  const st0 = fac.stats.settle;
  const down = await send(payC.headers);
  mode.rpcDown = false;
  record(g, 'RPC down after a valid payment -> 503 NO_GO unavailable, settle never called (not charged)',
    down.status === 503 && down.body.verdict === 'NO_GO' && down.body.unavailable === true && fac.stats.settle === st0 && fac.stats.settled === s1 && !down.settle,
    `${down.status} ${down.body.verdict} ${down.body.reasons?.[0]?.detail?.slice(0, 60)}`);
  const retry = await send(payC.headers);
  record(g, 'same payment retried after the RPC is back -> 200, settled once', retry.status === 200 && retry.body.verdict === 'GO' && fac.stats.settled === s1 + 1, `${retry.status} ${retry.body.verdict}`);

  // NO_GO is a paid answer.
  mode.now = SATURDAY;
  const sat = await send((await paymentFor(buyerB)).headers);
  mode.now = OPEN;
  record(g, 'market closed -> 200 NO_GO MARKET_CLOSED, settled (the verdict is what is sold)',
    sat.status === 200 && sat.body.verdict === 'NO_GO' && sat.body.reasons.map((x) => x.code).join() === 'MARKET_CLOSED' && fac.stats.settled === s1 + 2);

  // The standard x402 fetch client against this server.
  const pf = wrapFetchWithPayment(fetch, new x402Client().register('eip155:*', new ClientScheme(buyerB)));
  const std = await pf(base + PATH);
  const stdBody = await std.json();
  record(g, '@x402/fetch client pays and gets 200 GO', std.status === 200 && stdBody.verdict === 'GO' && fac.stats.settled === s1 + 3, `${std.status} ${stdBody.verdict}`);
  record(g, `vault balance after all settlements = ${fac.stats.settled} x price`, (await readAfterSettlements('balanceOf', [vault])) === BigInt(fac.stats.settled) * PRICE);

  record(g, 'request log: one line per request, no payment header content',
    logs.length > 10 && !logs.some((l) => l.includes(pay.headers['PAYMENT-SIGNATURE'].slice(0, 40)) || /signature/i.test(l)), `${logs.length} lines, e.g. ${logs.find((l) => l.includes(' 200 GO'))}`);
}

// ------------------------------------------------------------------ C. process: ports, deploy record, check, keys

async function processPaths() {
  const g = 'C process';
  const dir = mkdtempSync(join(tmpdir(), 'server-test-'));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  const cfg = (over) => {
    const file = join(dir, `cfg-${Math.random().toString(16).slice(2)}.json`);
    writeFileSync(file, JSON.stringify({
      network: 'base', chainId: 8453, rpc: RPC, deployment: join(dir, 'missing.json'), host: '127.0.0.1', port: 8402, priceUsd: '0.01',
      facilitator: { kind: 'url', url: fac.url }, ...over,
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
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
  for (const port of [4199, 20128]) {
    const r = await run([cfg({ port })]);
    record(g, `port ${port} refused before anything starts`, r.code === 1 && /reserved for another service/.test(r.out), r.out.trim().split('\n').at(-1));
  }
  const busy = net.createServer();
  await new Promise((r) => busy.listen(0, '127.0.0.1', r));
  const busyPort = busy.address().port;
  const rb = await run([cfg({ port: busyPort })]);
  busy.close();
  record(g, 'port already in use -> exit 1 before any chain read', rb.code === 1 && /already in use/.test(rb.out), rb.out.trim().split('\n').at(-1));
  const free = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const rd = await run([cfg({ port: free })]);
  record(g, 'no deploy record -> refuses to start (payTo only from deployments/)', rd.code === 1 && /belum dideploy/.test(rd.out), rd.out.trim().split('\n').at(-1));
  const rc = await run(['check', cfg({ port: free })]);
  const rows = rc.out.split('\n');
  const has = (re) => rows.some((l) => re.test(l));
  record(g, '`server.mjs check`: config, port, RPC, USDC domain, facilitator PASS; payTo FAIL until deployed; exit 1',
    rc.code === 1 && has(/^PASS config/) && has(/^PASS port/) && has(/^PASS native USDC/) && has(/^FAIL payTo/) && has(/^PASS facilitator \(url\)/) && has(/nothing was started or sent/),
    rows.filter((l) => /^(PASS|FAIL)/.test(l)).map((l) => l.split(' |')[0]).join('; '));

  // CDP auth path, offline, with a throwaway Ed25519 key in the CDP format (base64 of seed + public key).
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url');
  const pubRaw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const secret = Buffer.concat([seed, pubRaw]).toString('base64');
  const envFile = join(dir, '.env.cdp-test');
  writeFileSync(envFile, `CDP_API_KEY_ID=test-key-id\nCDP_API_KEY_SECRET=${secret}\n`, { mode: 0o600 });
  const client = facilitatorFrom({ kind: 'cdp', envFile, keyIdVar: 'CDP_API_KEY_ID', secretVar: 'CDP_API_KEY_SECRET' });
  const h = await client.createAuthHeaders('verify');
  const jwt = h.headers?.Authorization?.replace(/^Bearer /, '') ?? '';
  const claims = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString() || '{}');
  record(g, 'CDP auth headers built in-process from the env file: JWT for POST .../x402/verify, signed with the key id',
    claims.sub === 'test-key-id' && claims.iss === 'cdp' && (claims.uris ?? []).includes('POST api.cdp.coinbase.com/platform/v2/x402/verify'), `${claims.iss} ${claims.uris}`);
  record(g, 'the facilitator client object does not expose the secret (inspect)', !inspect(client, { depth: 12, showHidden: true }).includes(secret));
  let msg = '';
  try { facilitatorFrom({ kind: 'cdp', envFile, keyIdVar: 'CDP_API_KEY_ID', secretVar: 'NOPE' }); } catch (e) { msg = e.message; }
  record(g, 'missing CDP secret -> refuses, message names the variable only', /NOPE nggak ada/.test(msg) && !msg.includes(secret), msg);
  record(g, 'no log line or process output contains the secret', ![...logs, rb.out, rd.out, rc.out].some((l) => l.includes(secret)));
}

try {
  await freePaths();
  await paidPaths();
  await processPaths();
} catch (e) {
  await harness(e.stack ?? e.message);
}
info.facilitator = fac.stats;
await finish(results.some((r) => !r.pass) ? 1 : 0);
