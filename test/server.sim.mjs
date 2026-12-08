// T6: server.mjs end to end against Base mainnet state. READ ONLY + SIMULATION: the vault exists only inside
// eth_simulateV1 (a prelude on the pinned fixture block, funded and allocated so its buy() can run), payments are
// signed by throwaway buyers whose USDC is a state override, and the facilitator is test/x402-sim-facilitator.mjs
// (real @x402/evm verify/settle code at head - 3, settlement simulated, nothing broadcast). No CDP call, no real key:
// the CDP auth path is checked with a throwaway Ed25519 key, offline. The RPC printed and stored is redacted.
//
//   node test/server.sim.mjs            (RPC=<url> to change the endpoint)
//
// Exit codes: 0 all pass | 1 a server assertion failed | 2 harness failure.
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import net from 'node:net';
import dns from 'node:dns';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  encodeFunctionData, decodeFunctionResult, encodeAbiParameters, keccak256, toHex, parseAbi,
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
import * as S from './sim-vault.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const RPC = process.env.RPC ?? 'https://base-rpc.publicnode.com';
const FAKE_RPC = 'http://127.0.0.1:9/v2/FAKEKEY'; // Hermes #15: this key must never appear in any output
const { USDC, NVDAC, POOL, FIXTURE_BLOCK: FIX } = S;
const NETWORK = 'eip155:8453';
const PRICE = 10_000n; // $0.01
const PATH = '/preflight?token=NVDAc&usd=0.5';

const usdcAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)', 'function authorizationState(address,bytes32) view returns (bool)',
  'function name() view returns (string)', 'function version() view returns (string)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)', 'event Transfer(address indexed from, address indexed to, uint256 value)',
]);
const fresh = () => privateKeyToAccount(generatePrivateKey());
const codesOf = (b) => (b?.reasons ?? []).map((x) => x.code);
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
  writeFileSync(`${ROOT}evidence/t6_server_result.json`, chain.toJson({ at: new Date().toISOString(), rpc: chain.redact(RPC), passed: results.length - failed, failed, note, info, results }, 1));
  console.log(`\n${results.length - failed}/${results.length} pass${note ? ` | ${note}` : ''} | written to evidence/t6_server_result.json`);
  process.exit(code);
}
const harness = async (msg) => {
  console.log(`FAIL [HARNESS] ${chain.redact(msg)}`);
  await finish(2, `harness: ${chain.redact(msg).slice(0, 300)}`);
};

// ------------------------------------------------------------------ setup: vault in simulation, funded buyers

let C; let pub; let head; let fac; let base; let usdcName; let usdcVersion; let vault; let buyerA; let buyerB; let poor;
const logs = [];
const outputs = []; // every response body and process output, for the leak check
const mode = { rpcDown: false, saturday: false };
let appArgs;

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
  const open = S.vaultPrelude(C, { ...roles, time: T.open, answer, fund: 10_000_000n });
  const sat = S.vaultPrelude(C, { ...roles, time: T.saturday, answer, fund: 10_000_000n });
  for (const [label, p] of [['open', open], ['saturday', sat]]) {
    if ((await S.preludeFails(pub, FIX, p.blocks)) >= 0) await harness(`prelude ${label} failed`);
  }
  vault = open.vault;
  info.times = { open: T.open, saturday: T.saturday };

  // The facilitator works at head - 3 (EIP-3009 validity is checked against that block's time); the vault address
  // only receives USDC there, so it needs no code.
  buyerA = privateKeyToAccount(generatePrivateKey());
  buyerB = privateKeyToAccount(generatePrivateKey());
  poor = privateKeyToAccount(generatePrivateKey());
  const funding = { stateOverrides: { [USDC]: { stateDiff: { [slotOf(buyerA.address)]: toHex(1_000_000n, { size: 32 }), [slotOf(buyerB.address)]: toHex(1_000_000n, { size: 32 }) } } }, calls: [] };
  fac = await startSimFacilitator({ pub, block: head, baseBlocks: [funding] });
  cleanup.push(fac.close);
  [usdcName, usdcVersion] = await Promise.all(['name', 'version'].map((f) => pub.readContract({ address: USDC, abi: usdcAbi, functionName: f })));

  const fakePub = chain.client(FAKE_RPC, 8453);
  appArgs = {
    network: NETWORK, vault, usdc: USDC, usdcDomain: { name: usdcName, version: usdcVersion }, price: PRICE,
    tokens: [{ symbol: 'NVDAc', address: NVDAC }], facilitator: new HTTPFacilitatorClient({ url: fac.url }),
    chainCtx: () => (mode.rpcDown ? chain.context(fakePub, { block: FIX }) : chain.context(pub, { block: FIX, prelude: (mode.saturday ? sat : open).blocks })),
    log: (l) => logs.push(l),
  };
  base = await listen(createApp(appArgs));
}

const listen = async (app) => {
  const s = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  cleanup.push(() => new Promise((r) => s.close(r)));
  return `http://127.0.0.1:${s.address().port}`;
};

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
  outputs.push(text);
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

  const proxied = await fetch(base + PATH, { headers: { 'X-Forwarded-Proto': 'https' } }); // fetch keeps its own Host
  const resUrl = decodePaymentRequiredHeader(proxied.headers.get('payment-required')).resource?.url ?? '';
  record(g, 'behind the loopback proxy (Caddy): the 402 resource URL takes the forwarded https scheme; direct stays http (T7)',
    resUrl.startsWith(`${base.replace('http://', 'https://')}/preflight?`) && (req.resource?.url ?? '').startsWith(`${base}/preflight?`), `${resUrl} | direct ${req.resource?.url}`);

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
  record(g, 'RPC down after a valid payment -> 503 NO_GO unavailable DATA_UNAVAILABLE, settle never called (not charged)',
    down.status === 503 && down.body.verdict === 'NO_GO' && down.body.unavailable === true && codesOf(down.body).join() === 'DATA_UNAVAILABLE'
      && fac.stats.settle === st0 && fac.stats.settled === s1 && !down.settle,
    `${down.status} ${down.body.verdict} ${codesOf(down.body)}`);
  const downLog = logs.find((l) => l.startsWith('preflight unavailable'));
  record(g, 'RPC URL with a key: 503 body has only the code; the log has the redacted detail (host kept, key gone) (Hermes #15, #16)',
    !JSON.stringify(down.body).includes('FAKEKEY') && !JSON.stringify(down.body).includes('URL') && !!downLog && downLog.includes('http://127.0.0.1:9') && !downLog.includes('FAKEKEY'),
    downLog?.slice(0, 120));
  const retry = await send(payC.headers);
  record(g, 'same payment retried after the RPC is back -> 200, settled once', retry.status === 200 && retry.body.verdict === 'GO' && fac.stats.settled === s1 + 1, `${retry.status} ${retry.body.verdict}`);

  // NO_GO is a paid answer. Saturday = a prelude block on a Saturday: the block's time decides, not the request.
  mode.saturday = true;
  const sat = await send((await paymentFor(buyerB)).headers);
  mode.saturday = false;
  record(g, 'Saturday block -> 200 NO_GO MARKET_CLOSED (executable GO: the vault ignores hours), settled (the verdict is what is sold)',
    sat.status === 200 && sat.body.verdict === 'NO_GO' && codesOf(sat.body).join() === 'MARKET_CLOSED' && sat.body.executableVerdict === 'GO' && fac.stats.settled === s1 + 2,
    `${sat.status} ${sat.body.verdict} ${codesOf(sat.body)} executable ${sat.body.executableVerdict}`);
  record(g, 'every reason in every answer is a stable code with structured fields, no raw detail text (Hermes #16)',
    [ok, sat, down].every((x) => (x.body.reasons ?? []).every((r) => /^[A-Za-z_]+$/.test(r.code) && !('detail' in r))));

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
  record(g, 'no log line or process output contains the secret', ![...logs, rb.out, rd.out, rc.out].some((l) => l.includes(secret)));

  // CDP allowlists this VPS by IPv4 only: importing server.mjs must force IPv4, and the npm scripts must pass it too.
  const scripts = JSON.parse(readFileSync(`${ROOT}package.json`, 'utf8')).scripts;
  const v4 = ['start', 'server:check', 'test:server'].filter((k) => scripts[k]?.startsWith('NODE_OPTIONS=--dns-result-order=ipv4first node '));
  record(g, 'IPv4 forced for CDP: server.mjs sets ipv4first with no IPv6 fallback; start, server:check, test:server pass NODE_OPTIONS',
    dns.getDefaultResultOrder() === 'ipv4first' && net.getDefaultAutoSelectFamily() === false && v4.length === 3,
    `order ${dns.getDefaultResultOrder()}, autoSelectFamily ${net.getDefaultAutoSelectFamily()}, scripts ${v4.join(' ')}`);

  // Hermes #15: an RPC URL with a key in its path, through `check` and through a start that fails at the chain read.
  const rk = await run(['check', cfg({ port: free, rpc: FAKE_RPC })]);
  const rec = join(dir, 'deploy.json');
  writeFileSync(rec, JSON.stringify({ chainId: 8453, address: vault }));
  const rs = await run([cfg({ port: free, rpc: FAKE_RPC, deployment: rec })]);
  outputs.push(rk.out, rs.out, rc.out, rb.out, rd.out);
  record(g, '`check` with a keyed RPC URL: RPC FAIL names the host only, never the key', rk.code === 1 && /^FAIL RPC .*http:\/\/127\.0\.0\.1:9/m.test(rk.out) && !rk.out.includes('FAKEKEY'),
    rk.out.split('\n').find((l) => l.startsWith('FAIL RPC'))?.slice(0, 120));
  record(g, 'start with a keyed RPC URL fails at the vault read; the message has no key', rs.code === 1 && /server not started/.test(rs.out) && !rs.out.includes('FAKEKEY'), rs.out.trim().split('\n').at(-1).slice(0, 120));
}

try {
  await setup();
  await freePaths();
  await paidPaths();
  await processPaths();
} catch (e) {
  await harness(e.stack ?? e.message);
}
info.facilitator = fac.stats;
const leaked = [...logs, ...outputs, ...results.map((r) => `${r.case} ${r.detail}`), chain.toJson(info)].filter((t) => String(t).includes('FAKEKEY'));
record('D leaks', 'the fake RPC path key appears in no log line, response, process output or result (Hermes #15)', leaked.length === 0, `${logs.length + outputs.length} texts checked`);
await finish(results.some((r) => !r.pass) ? 1 : 0);
