// Mainnet $0.01 gate: ONE real x402 payment to the live preflight on Base mainnet, then an on-chain check of it.
// LABEL: test, not customer revenue. The payer is the vault owner/deployer, the only VPS wallet holding mainnet USDC, so this
// is a self-payment that proves the payment path, not a customer. Its key is read in-process by lib/chain.mjs and is
// never printed. lab/p4.mjs is not used and not changed.
//
//   node lab/mainnet_gate.mjs pay "token=NVDAc&usd=0.5" [--dry-run]   pays once; --dry-run stops before signing
//   node lab/mainnet_gate.mjs verify                                   reads the chain, writes evidence/mainnet_gate.json
//
// pay refuses a second run (state/gate-8453.json or the evidence exists) and anything other than exactly 10000
// (= $0.01) native USDC to the vault on eip155:8453. It saves (payer, nonce) BEFORE sending the signed request, so a
// lost response can still be checked: verify finds the settlement by its AuthorizationUsed(payer, nonce) event.
// The split 30/10/60 does not run at payment: a USDC transfer runs no vault code. It runs in Vault.allocate
// (contracts/Vault.sol:201-237) when the agent or owner allocates; verify asserts the payment tx has no vault event.
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { parseAbi, parseEventLogs, getAddress } from 'viem';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { decodePaymentResponseHeader } from '@x402/core/http';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import * as chain from '../lib/chain.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const SERVICE = 'https://preflight.147-135-78-16.sslip.io';
const CHAIN_ID = 8453;
const NETWORK = `eip155:${CHAIN_ID}`;
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const VAULT = '0x66e05A882AB4C08E404c59E56399b74EE9A5626B';
const PRICE = 10_000n; // $0.01, USDC 6 decimals
const PAYER = { address: '0xE6FeDE5E6f126029086aa1C040b281AE91Ac66cE', envFile: '.env.p4', keyVar: 'P4_PRIVATE_KEY' };
const PAYER_ROLE = 'vault owner/deployer (the only VPS wallet holding mainnet USDC): a self-payment, not a customer';
const LABEL = 'test, not customer revenue';
const STATE = `${ROOT}state/gate-${CHAIN_ID}.json`;
const EVIDENCE = `${ROOT}evidence/mainnet_gate.json`;
const LOG_CHUNK = 10_000n;

export const usdcAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);
const vaultAbi = parseAbi([
  'function claimOf(address authorizer, bytes32 nonce) view returns (uint256 amount, uint256 allocationId)',
  'function recordedBalance() view returns (uint256)',
  'function allocationCount() view returns (uint256)',
]);

const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const json = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x), 2) + '\n';
const refuse = (msg) => { console.error(`REFUSED: ${msg}`); process.exit(2); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeAtomic(path, text, mode) {
  mkdirSync(new URL('.', pathToFileURL(path)).pathname, { recursive: true });
  writeFileSync(`${path}.tmp`, text, { mode });
  renameSync(`${path}.tmp`, path);
}

function setup() {
  const dep = JSON.parse(readFileSync(`${ROOT}deployments/base.json`, 'utf8'));
  const vcfg = JSON.parse(readFileSync(`${ROOT}config/vault.base.json`, 'utf8'));
  const scfg = JSON.parse(readFileSync(`${ROOT}config/server.base.json`, 'utf8'));
  const acfg = JSON.parse(readFileSync(`${ROOT}config/agent.base.json`, 'utf8'));
  if (dep.chainId !== CHAIN_ID || !same(dep.address, VAULT)) refuse('deployments/base.json is not the pinned mainnet vault');
  for (const [role, a] of [['vault', VAULT], ['agent', vcfg.agent], ['opexWallet', vcfg.opexWallet]]) {
    if (same(PAYER.address, a)) refuse(`the payer may not be the ${role}`);
  }
  return { primary: chain.client(scfg.rpc, CHAIN_ID), cross: chain.client(acfg.crossRpc, CHAIN_ID) };
}

async function get(path, headers = {}) {
  const r = await fetch(`${SERVICE}${path}`, { headers, signal: AbortSignal.timeout(90_000) });
  return { status: r.status, text: await r.text(), headers: r.headers };
}

const usdcBalance = (pub, a) => pub.readContract({ address: USDC, abi: usdcAbi, functionName: 'balanceOf', args: [a] });

// ---------------------------------------------------------------- pay

async function pay(query, dry) {
  if (existsSync(STATE) || existsSync(EVIDENCE)) refuse('the gate already ran (state/gate-8453.json or evidence/mainnet_gate.json exists); never pays twice');
  const q = new URLSearchParams(query ?? '');
  const token = q.get('token');
  const usd = q.get('usd');
  if (!token || !usd || [...q.keys()].some((k) => k !== 'token' && k !== 'usd')) refuse('give "token=<symbol>&usd=<amount>", e.g. "token=NVDAc&usd=0.5"');
  const { primary: pub } = setup();
  if (await pub.getChainId() !== CHAIN_ID) refuse('RPC is not Base mainnet');

  const health = JSON.parse((await get('/health')).text);
  if (health.network !== NETWORK || !same(health.payTo, VAULT) || !same(health.asset, USDC)) refuse(`/health is not ${NETWORK} paying the vault in native USDC`);
  if (!health.tokens.includes(token)) refuse(`token must be one of ${health.tokens.join(', ')}`);
  if (!(Number(usd) >= Number(health.minUsd))) refuse(`usd must be at least ${health.minUsd}`);

  const acct = chain.loadAccount(PAYER); // throws unless the key derives PAYER.address; the key is never printed
  const block = await pub.getBlockNumber();
  const [payerUsdc, payerEth, vaultUsdc] = await Promise.all([usdcBalance(pub, acct.address), pub.getBalance({ address: acct.address }), usdcBalance(pub, VAULT)]);
  console.log(`payer ${acct.address} USDC ${payerUsdc} ETH-wei ${payerEth} (gas is paid by the facilitator) | vault ${VAULT} USDC ${vaultUsdc} | block ${block}`);
  if (payerUsdc < PRICE) refuse('payer has under $0.01 USDC');

  const path = `/preflight?${new URLSearchParams({ token, usd })}`;
  const unpaid = await get(path);
  if (unpaid.status !== 402) refuse(`expected 402 from the unpaid request, got ${unpaid.status}: ${unpaid.text.slice(0, 200)}`);
  const hc = new x402HTTPClient(new x402Client().register('eip155:*', new ExactEvmScheme(acct)));
  let body = {};
  try { body = JSON.parse(unpaid.text || '{}'); } catch { /* the requirements are in the header */ }
  const required = hc.getPaymentRequiredResponse((n) => unpaid.headers.get(n), body);
  const a = required.accepts?.[0];
  const asked = { accepts: required.accepts?.length, scheme: a?.scheme, network: a?.network, asset: a?.asset, payTo: a?.payTo, amount: a?.amount, method: a?.extra?.assetTransferMethod };
  console.log(`402 asks ${JSON.stringify(asked)}`);
  if (!(asked.accepts === 1 && a.scheme === 'exact' && a.network === NETWORK && same(a.asset, USDC) && same(a.payTo, VAULT) && a.amount === String(PRICE) && asked.method === 'eip3009')) {
    refuse('the 402 is not exactly 10000 native USDC to the vault on Base mainnet (eip3009); nothing signed');
  }
  if (dry) {
    console.log(`DRY RUN: would pay ${PRICE} USDC from ${acct.address} to ${VAULT} for ${path}. Nothing signed, nothing sent.`);
    return 0;
  }

  const payload = await hc.createPaymentPayload(required);
  const au = payload.payload.authorization;
  if (!same(au.from, PAYER.address) || !same(au.to, VAULT) || String(au.value) !== String(PRICE)) refuse('the signed authorization is not payer -> vault 10000; not sent');
  const state = {
    label: LABEL, at: new Date().toISOString(), endpoint: `${SERVICE}${path}`, network: NETWORK, payer: getAddress(au.from), vault: VAULT,
    amount: String(PRICE), nonce: au.nonce, validBefore: String(au.validBefore), before: { block, payerUsdc, vaultUsdc }, response: null,
  };
  writeAtomic(STATE, json(state), 0o600); // before sending: a lost response is still found by (payer, nonce)
  console.log(`SENDING one paid request, nonce ${au.nonce}`);

  let paid;
  try {
    paid = await get(path, hc.encodePaymentSignatureHeader(payload));
  } catch (e) {
    console.error(`request failed: ${chain.redact(e?.message ?? e)}; run verify, it looks the settlement up by (payer, nonce)`);
    return 1;
  }
  let receipt = null;
  try { receipt = decodePaymentResponseHeader(paid.headers.get('payment-response') ?? ''); } catch { /* no receipt header */ }
  let verdict = null;
  try { verdict = JSON.parse(paid.text); } catch { /* not JSON */ }
  state.response = {
    status: paid.status, receiptSuccess: receipt?.success ?? null, tx: receipt?.transaction ?? null,
    verdict: verdict?.verdict ?? null, reasons: (verdict?.reasons ?? []).map((r) => r.code), bodySha256: createHash('sha256').update(paid.text).digest('hex'),
  };
  writeAtomic(STATE, json(state), 0o600);
  console.log(`response ${paid.status} | receipt ${receipt?.success} tx ${receipt?.transaction} | verdict ${state.response.verdict} ${state.response.reasons.join(',')}`);
  console.log('next: node lab/mainnet_gate.mjs verify');
  return paid.status === 200 && receipt?.success === true ? 0 : 1;
}

// ---------------------------------------------------------------- verify

/** Checks on one settle receipt. Pure, so it can be run against any receipt (the Sepolia one in the harness). */
export function settlementChecks(rc, { usdc, vault, payer, nonce, amount }) {
  const fromUsdc = rc.logs.filter((l) => same(l.address, usdc));
  const ev = parseEventLogs({ abi: usdcAbi, logs: fromUsdc });
  const used = ev.filter((e) => e.eventName === 'AuthorizationUsed' && same(e.args.authorizer, payer) && e.args.nonce === nonce);
  const toVault = ev.filter((e) => e.eventName === 'Transfer' && same(e.args.to, vault));
  const paid = toVault.filter((e) => same(e.args.from, payer) && e.args.value === amount);
  const vaultLogs = rc.logs.filter((l) => same(l.address, vault));
  return [
    ['settle tx succeeded', rc.status === 'success', `block ${rc.blockNumber}, status ${rc.status}`],
    ['exactly one USDC AuthorizationUsed(payer, nonce) in the settle tx', used.length === 1, `${used.length} found`],
    [`exactly one USDC Transfer(payer -> vault, ${amount}) and no other USDC Transfer to the vault in the settle tx`, paid.length === 1 && toVault.length === 1,
      `${paid.length} matching, ${toVault.length} to the vault`],
    ['no vault event in the settle tx: the 30/10/60 split does not run at payment (it runs in allocate, contracts/Vault.sol:201-237)', vaultLogs.length === 0,
      `${vaultLogs.length} vault logs`],
  ];
}

async function receiptWithRetry(pub, hash) {
  for (let i = 0; ; i++) {
    try {
      return await pub.getTransactionReceipt({ hash });
    } catch (e) {
      if (i >= 5) throw e;
      await sleep(3000); // a load-balanced node can trail the head by a block or two
    }
  }
}

async function logsSince(pub, from, event, args) {
  const head = await pub.getBlockNumber();
  const out = [];
  for (let start = from; start <= head; start += LOG_CHUNK) {
    const end = start + LOG_CHUNK - 1n < head ? start + LOG_CHUNK - 1n : head;
    out.push(...await pub.getLogs({ address: USDC, event: usdcAbi.find((x) => x.name === event), args, fromBlock: start, toBlock: end }));
  }
  return out;
}

async function verify() {
  if (!existsSync(STATE)) refuse('no state/gate-8453.json: run pay first');
  const st = JSON.parse(readFileSync(STATE, 'utf8'));
  const { primary, cross } = setup();
  const checks = [];
  const ok = (provider, name, pass, detail = '') => {
    checks.push({ provider, name, pass: !!pass, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'} [${provider}] ${name}${detail ? ` | ${detail}` : ''}`);
  };
  const payer = getAddress(st.payer);
  const amount = BigInt(st.amount);
  const from = BigInt(st.before.block);

  ok('pay', 'paid request answered 200 with a successful PAYMENT-RESPONSE receipt', st.response?.status === 200 && st.response?.receiptSuccess === true && /^0x[0-9a-f]{64}$/.test(st.response?.tx ?? ''),
    st.response ? `${st.response.status} verdict ${st.response.verdict} ${st.response.reasons.join(',')} tx ${st.response.tx}` : 'no response recorded');

  // The settlement is found on chain by its authorization, not taken from the server's receipt.
  const usedLogs = await logsSince(primary, from, 'AuthorizationUsed', { authorizer: payer, nonce: st.nonce });
  const tx = usedLogs[0]?.transactionHash ?? null;
  ok('publicnode', 'AuthorizationUsed(payer, nonce) on chain exactly once since pay started', usedLogs.length === 1, `${usedLogs.length} found, tx ${tx}`);
  if (!tx) return finish(st, null, null, checks);
  ok('pay', 'tx found on chain == tx in the server receipt', st.response?.tx === tx, `${st.response?.tx} vs ${tx}`);

  const receipts = {};
  for (const [name, pub] of [['publicnode', primary], ['base.org', cross]]) {
    ok(name, 'RPC serves Base mainnet', await pub.getChainId() === CHAIN_ID);
    const rc = await receiptWithRetry(pub, tx);
    receipts[name] = rc;
    for (const [n, pass, detail] of settlementChecks(rc, { usdc: USDC, vault: VAULT, payer, nonce: st.nonce, amount })) ok(name, n, pass, detail);
    ok(name, 'authorizationState(payer, nonce) = used', await pub.readContract({ address: USDC, abi: usdcAbi, functionName: 'authorizationState', args: [payer, st.nonce] }) === true);
  }
  ok('both', 'both providers see the same settle block and log count',
    receipts.publicnode.blockNumber === receipts['base.org'].blockNumber && receipts.publicnode.logs.length === receipts['base.org'].logs.length,
    `block ${receipts.publicnode.blockNumber}/${receipts['base.org'].blockNumber}, logs ${receipts.publicnode.logs.length}/${receipts['base.org'].logs.length}`);

  const transfers = await logsSince(primary, from, 'Transfer', { from: payer, to: VAULT });
  ok('publicnode', 'no second charge: exactly one USDC Transfer payer -> vault since pay started', transfers.length === 1 && transfers[0].transactionHash === tx,
    `${transfers.length} transfer(s) from block ${from}`);

  const [claimAmount, allocationId] = await primary.readContract({ address: VAULT, abi: vaultAbi, functionName: 'claimOf', args: [payer, st.nonce] });
  const [vaultUsdc, recorded, allocations] = await Promise.all([
    usdcBalance(primary, VAULT),
    primary.readContract({ address: VAULT, abi: vaultAbi, functionName: 'recordedBalance' }),
    primary.readContract({ address: VAULT, abi: vaultAbi, functionName: 'allocationCount' }),
  ]);
  const split = allocationId === 0n
    ? { atPayment: false, allocated: false, unallocatedInflow: vaultUsdc - recorded,
      note: 'not split yet: the 10000 waits in the vault as inflow until the agent (or owner) calls allocate, which then sends 30% to the reserve, 10% to opexWallet (capped at $0.20 a day) and books 60% as invest budget' }
    : { atPayment: false, allocated: true, allocationId, claimAmount, note: `split ran later, in allocation ${allocationId}` };
  ok('publicnode', allocationId === 0n ? 'vault: the payment is unclaimed and sits as unallocated inflow (>= 10000)' : `vault: the payment was claimed by allocation ${allocationId}`,
    allocationId === 0n ? vaultUsdc - recorded >= amount : claimAmount === amount,
    `claimOf (${claimAmount}, ${allocationId}), vault USDC ${vaultUsdc}, recordedBalance ${recorded}, allocationCount ${allocations}`);
  return finish(st, tx, receipts.publicnode, checks, split);
}

function finish(st, tx, rc, checks, split = null) {
  const allPass = checks.every((c) => c.pass);
  writeAtomic(EVIDENCE, json({
    label: LABEL,
    note: `One $0.01 x402 payment to the mainnet vault by the builder, to prove the payment path end to end. Payer: ${PAYER_ROLE}.`,
    at: new Date().toISOString(), network: NETWORK, endpoint: st.endpoint, vault: VAULT, payer: st.payer, payerRole: PAYER_ROLE,
    asset: USDC, amount: st.amount, nonce: st.nonce, settleTx: tx, block: rc?.blockNumber ?? null, explorer: tx ? `https://basescan.org/tx/${tx}` : null,
    response: st.response, split, providers: ['publicnode', 'base.org'], allPass, checks,
  }), 0o644);
  console.log(`${allPass ? 'GATE PASS' : 'GATE FAIL'} | written evidence/mainnet_gate.json`);
  return allPass ? 0 : 1;
}

// ---------------------------------------------------------------- main

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, arg] = process.argv.slice(2);
  try {
    if (mode === 'pay') process.exit(await pay(arg, process.argv.includes('--dry-run')));
    else if (mode === 'verify') process.exit(await verify());
    else { console.error('usage: node lab/mainnet_gate.mjs pay "token=NVDAc&usd=0.5" [--dry-run] | verify'); process.exit(2); }
  } catch (e) {
    console.error(`ERROR: ${chain.redact(e?.message ?? e)}`);
    process.exit(1);
  }
}
