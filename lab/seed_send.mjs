// Builder seed send: ONE plain USDC transfer() of exactly 2.10 USDC from the vault owner to the mainnet vault.
// LABEL: builder seed, not revenue (README "Mainnet money"; decided 2026-12-09). Run by the builder only.
//
//   node lab/seed_send.mjs           dry-run (default): balances, eth_simulateV1, estimateGas, fee; signs nothing
//   node lab/seed_send.mjs --send    the same checks, then signs and sends the one transfer, waits for the receipt
//
// - The owner key is read in-process by lib/chain.mjs (.env.p4, P4_PRIVATE_KEY) and never printed. It must derive
//   the deployer recorded in deployments/base.json, and that address must be vault.owner() on chain.
// - Destination: the vault from deployments/base.json (chain 8453), checked on chain: code present, usdc() is native USDC.
// - Calldata is USDC.transfer(vault, 2100000), selector 0xa9059cbb: never transferWithAuthorization (EIP-3009), which
//   agent.mjs would read as an x402 payment. The receipt must show no AuthorizationUsed.
// - Never twice: refused when state/seed-8453.json or evidence/seed_send.json exists, or when the chain already has a
//   USDC Transfer owner -> vault of 2100000 outside the gate tx. state/seed-8453.json is created exclusively before
//   signing and holds the hash before the broadcast. With a state file and no evidence, a run only looks the saved
//   hash up (read-only) and writes the evidence once the receipt is there; it never signs again.
// - Afterwards: node lab/seed_check.mjs --from <owner> writes evidence/seed.json.
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { encodeFunctionData, parseAbi, parseEventLogs, getAddress, keccak256, serializeTransaction, formatEther, formatUnits, toHex } from 'viem';
import * as chain from '../lib/chain.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const CHAIN_ID = 8453;
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'; // native USDC on Base
const AMOUNT = 2_100_000n; // 2.10 USDC, the builder's decision
const OWNER_KEY = { envFile: '.env.p4', keyVar: 'P4_PRIVATE_KEY' };
const MAX_FEE_WEI = 50_000_000n; // 0.05 gwei, as config/agent.base.json maxFeeGwei: refuse above it
const LABEL = 'builder seed, not revenue';
const STATE = `${ROOT}state/seed-${CHAIN_ID}.json`;
const EVIDENCE = `${ROOT}evidence/seed_send.json`;
const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F';
const LOG_CHUNK = 10_000n;

const usdcAbi = parseAbi([
  'function transfer(address to, uint256 value) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
]);
const vaultAbi = parseAbi(['function usdc() view returns (address)', 'function owner() view returns (address)']);
const oracleAbi = parseAbi(['function getL1Fee(bytes) view returns (uint256)']);

const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const json = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x), 2) + '\n';
const usd = (raw) => formatUnits(raw, 6);
const gwei = (wei) => formatUnits(wei, 9);
class Refused extends Error {}
const refuse = (msg) => { throw new Refused(msg); };
const row = (s, name, detail = '') => console.log(`${s} ${name}${detail ? ` | ${detail}` : ''}`);

function writeState(state, { exclusive = false } = {}) {
  mkdirSync(`${ROOT}state`, { recursive: true });
  if (exclusive) return writeFileSync(STATE, json(state), { mode: 0o600, flag: 'wx' }); // fails if it exists: one sender
  writeFileSync(`${STATE}.tmp`, json(state), { mode: 0o600 });
  renameSync(`${STATE}.tmp`, STATE);
}

function setup() {
  const dep = JSON.parse(readFileSync(`${ROOT}deployments/base.json`, 'utf8'));
  if (dep.chainId !== CHAIN_ID || dep.network !== 'base') refuse('deployments/base.json is not a Base mainnet (8453) record');
  const gate = JSON.parse(readFileSync(`${ROOT}evidence/mainnet_gate.json`, 'utf8'));
  const scfg = JSON.parse(readFileSync(`${ROOT}config/server.base.json`, 'utf8'));
  const acfg = JSON.parse(readFileSync(`${ROOT}config/agent.base.json`, 'utf8'));
  return {
    vault: getAddress(dep.address), owner: getAddress(dep.deployer), deployBlock: BigInt(dep.deployBlock), gateTx: gate.settleTx,
    pub: chain.client(scfg.rpc, CHAIN_ID), cross: chain.client(acfg.crossRpc, CHAIN_ID),
  };
}

/** USDC Transfer logs owner -> vault since the deploy block (publicnode: the public base.org endpoint refuses eth_getLogs). */
async function ownerTransfers(s) {
  const head = await s.pub.getBlockNumber();
  const out = [];
  for (let start = s.deployBlock; start <= head; start += LOG_CHUNK) {
    const end = start + LOG_CHUNK - 1n < head ? start + LOG_CHUNK - 1n : head;
    out.push(...await s.pub.getLogs({ address: USDC, event: usdcAbi.find((x) => x.name === 'Transfer'), args: { from: s.owner, to: s.vault }, fromBlock: start, toBlock: end }));
  }
  return out.filter((l) => same(l.args.from, s.owner) && same(l.args.to, s.vault));
}

/** Checks on the landed receipt, from one provider. Pure (exported for the harness). */
export function receiptChecks(rc, tx, s, amount = AMOUNT) {
  const ev = parseEventLogs({ abi: usdcAbi, logs: rc.logs.filter((l) => same(l.address, USDC)), strict: false });
  const transfers = ev.filter((e) => e.eventName === 'Transfer');
  const seed = transfers.filter((e) => same(e.args.from, s.owner) && same(e.args.to, s.vault) && e.args.value === amount);
  return [
    ['receipt status success', rc.status === 'success', `block ${rc.blockNumber}`],
    ['tx from the owner to the USDC contract, calldata transfer(vault, 2100000), no ETH value', same(tx.from, s.owner) && same(tx.to, USDC) && tx.value === 0n
      && tx.input === encodeFunctionData({ abi: usdcAbi, functionName: 'transfer', args: [s.vault, amount] }), `selector ${tx.input.slice(0, 10)}`],
    [`exactly one USDC Transfer, owner -> vault ${amount}`, transfers.length === 1 && seed.length === 1, `${transfers.length} USDC Transfer(s)`],
    ['no AuthorizationUsed: a plain transfer, not EIP-3009 (agent.mjs counts it as unattributed inflow, not a payment)', !ev.some((e) => e.eventName === 'AuthorizationUsed')],
  ];
}

async function finish(s, state) {
  const checks = [];
  let landed = null;
  for (const [name, pub] of [['publicnode', s.pub], ['base.org', s.cross]]) {
    let rc = null;
    for (let i = 0; i < 6 && !rc; i++) {
      try {
        rc = await pub.getTransactionReceipt({ hash: state.hash });
      } catch {
        await new Promise((r) => setTimeout(r, 3000)); // a load-balanced node can trail a block or two
      }
    }
    if (!rc) {
      row('WAIT', `[${name}] no receipt yet for ${state.hash}`, 'nothing sent; run again later');
      return 2;
    }
    const tx = await pub.getTransaction({ hash: state.hash });
    for (const [n, pass, detail] of receiptChecks(rc, tx, s)) {
      checks.push({ provider: name, name: n, pass, detail: detail ?? '' });
      row(pass ? 'PASS' : 'FAIL', `[${name}] ${n}`, detail);
    }
    if (name === 'publicnode') landed = rc;
  }
  const allPass = checks.every((c) => c.pass);
  const fee = landed.gasUsed * landed.effectiveGasPrice + (landed.l1Fee ?? 0n);
  writeFileSync(`${EVIDENCE}.tmp`, json({
    label: LABEL,
    note: 'One plain USDC transfer() from the vault owner to the mainnet vault, to fund the first on-chain buy. It is not revenue: x402 revenue is the $0.01 gate self-payment (test, not customer revenue). Kept in the vault for good except the 10% opex; see README "Mainnet money".',
    at: new Date().toISOString(), network: `eip155:${CHAIN_ID}`, token: USDC, from: s.owner, to: s.vault, amount: AMOUNT, amountUsd: usd(AMOUNT),
    tx: state.hash, block: landed.blockNumber, explorer: `https://basescan.org/tx/${state.hash}`, nonce: state.nonce,
    gasUsed: landed.gasUsed, effectiveGasPrice: landed.effectiveGasPrice, l1Fee: landed.l1Fee ?? null, feeWei: fee,
    next: `node lab/seed_check.mjs --from ${s.owner}`, providers: ['publicnode', 'base.org'], allPass, checks,
  }), { mode: 0o644 });
  renameSync(`${EVIDENCE}.tmp`, EVIDENCE);
  writeState({ ...state, status: allPass ? 'confirmed' : 'landed-with-failed-checks', block: landed.blockNumber });
  console.log(`${allPass ? 'SEED SENT' : 'SEED CHECK FAIL'} | tx ${state.hash} block ${landed.blockNumber} fee ${formatEther(fee)} ETH | written evidence/seed_send.json`);
  console.log(`next: node lab/seed_check.mjs --from ${s.owner}`);
  return allPass ? 0 : 1;
}

async function main(send) {
  const s = setup();
  if (existsSync(EVIDENCE)) refuse(`evidence/seed_send.json exists: the seed was already sent (${JSON.parse(readFileSync(EVIDENCE, 'utf8')).tx})`);
  if (existsSync(STATE)) {
    const st = JSON.parse(readFileSync(STATE, 'utf8'));
    console.log(`state/seed-${CHAIN_ID}.json exists (status ${st.status}, tx ${st.hash ?? 'none'}): never signs again${send ? '; --send ignored' : ''}`);
    if (!st.hash) refuse('a run stopped before it had a signed transaction; check the owner nonce and USDC on chain, then move the state file by hand');
    return finish(s, st);
  }

  // Chain, vault and roles.
  for (const [name, pub] of [['publicnode', s.pub], ['base.org', s.cross]]) {
    const id = await pub.getChainId();
    if (id !== CHAIN_ID) refuse(`${name} RPC serves chain ${id}, not ${CHAIN_ID}`);
  }
  row('PASS', 'chainId', `${CHAIN_ID} on both providers`);
  const code = await s.pub.getCode({ address: s.vault });
  const [vaultUsdc, vaultOwner] = await Promise.all(['usdc', 'owner'].map((f) => s.pub.readContract({ address: s.vault, abi: vaultAbi, functionName: f })));
  if (!code || code === '0x' || !same(vaultUsdc, USDC) || !same(vaultOwner, s.owner)) refuse('deployments/base.json vault: no code, or usdc()/owner() differ');
  row('PASS', 'destination = vault from deployments/base.json', `${s.vault}, code ${(code.length - 2) / 2} B, usdc() native, owner() ${vaultOwner}`);
  const account = chain.loadAccount({ ...OWNER_KEY, address: s.owner }); // throws unless the key derives the owner; never printed
  row('PASS', 'owner key (.env.p4) derives the vault owner', `${account.address} (key not shown)`);

  // Never twice: the chain too.
  const prior = (await ownerTransfers(s)).filter((l) => !same(l.transactionHash, s.gateTx));
  const priorSeed = prior.filter((l) => l.args.value === AMOUNT);
  if (priorSeed.length) refuse(`the chain already has a Transfer owner -> vault of 2100000: ${priorSeed.map((l) => l.transactionHash).join(', ')}`);
  row(prior.length ? 'WARN' : 'PASS', 'no earlier Transfer owner -> vault outside the gate tx', prior.length ? `${prior.length} of another amount: ${prior.map((l) => `${l.args.value} in ${l.transactionHash}`).join(', ')}` : 'none');

  // Balances and nonce.
  const [usdcBal, ethBal, latest, pending, vaultBefore] = await Promise.all([
    s.pub.readContract({ address: USDC, abi: usdcAbi, functionName: 'balanceOf', args: [s.owner] }),
    s.pub.getBalance({ address: s.owner }),
    s.pub.getTransactionCount({ address: s.owner, blockTag: 'latest' }),
    s.pub.getTransactionCount({ address: s.owner, blockTag: 'pending' }),
    s.pub.readContract({ address: USDC, abi: usdcAbi, functionName: 'balanceOf', args: [s.vault] }),
  ]);
  if (usdcBal < AMOUNT) refuse(`owner has ${usd(usdcBal)} USDC, needs ${usd(AMOUNT)}`);
  row('PASS', 'owner USDC covers 2.10', `${usd(usdcBal)} USDC`);
  if (pending !== latest) refuse(`owner has a pending transaction (nonce latest ${latest}, pending ${pending})`);
  row('PASS', 'no pending owner transaction', `nonce ${latest}`);

  // Simulation: the exact call, from the owner, at the head.
  const data = encodeFunctionData({ abi: usdcAbi, functionName: 'transfer', args: [s.vault, AMOUNT] });
  const block = await s.pub.getBlock({ blockNumber: (await s.pub.getBlockNumber()) - 3n }); // load-balanced nodes lag
  const [sim] = await s.pub.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: [{ calls: [
    { from: s.owner, to: USDC, data },
    { from: s.owner, to: USDC, data: encodeFunctionData({ abi: usdcAbi, functionName: 'balanceOf', args: [s.vault] }) },
  ] }], validation: false }, toHex(block.number)] });
  const [call, after] = sim.calls;
  const simEv = call.status === '0x1' ? parseEventLogs({ abi: usdcAbi, logs: call.logs.filter((l) => same(l.address, USDC)), strict: false }) : [];
  const simOk = call.status === '0x1' && simEv.length === 1 && simEv[0].eventName === 'Transfer' && same(simEv[0].args.from, s.owner) && same(simEv[0].args.to, s.vault)
    && simEv[0].args.value === AMOUNT && BigInt(after.returnData) === vaultBefore + AMOUNT;
  if (!simOk) refuse(`eth_simulateV1: the transfer does not do exactly owner -> vault 2100000 (status ${call.status}, ${simEv.length} log(s))`);
  row('PASS', 'eth_simulateV1: one Transfer owner -> vault 2100000, no AuthorizationUsed, vault USDC +2.10', `vault ${usd(vaultBefore)} -> ${usd(BigInt(after.returnData))}`);

  // Gas and fee.
  const estimate = await s.pub.estimateGas({ account: s.owner, to: USDC, data });
  const gas = (estimate * 13n) / 10n;
  const fees = await s.pub.estimateFeesPerGas();
  if (fees.maxFeePerGas > MAX_FEE_WEI) refuse(`maxFeePerGas ${gwei(fees.maxFeePerGas)} gwei is over the 0.05 gwei cap; wait for lower fees`);
  const unsigned = { chainId: CHAIN_ID, type: 'eip1559', to: USDC, data, value: 0n, gas, nonce: latest, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas };
  const l1 = await s.pub.readContract({ address: GAS_PRICE_ORACLE, abi: oracleAbi, functionName: 'getL1Fee', args: [serializeTransaction(unsigned)] });
  const likely = estimate * (block.baseFeePerGas + fees.maxPriorityFeePerGas) + l1;
  const worst = gas * fees.maxFeePerGas + l1;
  if (ethBal < gas * fees.maxFeePerGas + 2n * l1) refuse(`owner has ${formatEther(ethBal)} ETH, needs ${formatEther(gas * fees.maxFeePerGas + 2n * l1)}`);
  row('PASS', 'gas and fee', `estimateGas ${estimate}, limit ${gas}, base fee ${gwei(block.baseFeePerGas)} + tip ${gwei(fees.maxPriorityFeePerGas)} gwei (max ${gwei(fees.maxFeePerGas)}), L1 ${formatEther(l1)} ETH | fee ~${formatEther(likely)} ETH, at most ${formatEther(worst)} | owner ETH ${formatEther(ethBal)}`);
  console.log(`\nfrom   ${s.owner} (owner)\nto     ${USDC} (native USDC).transfer(${s.vault} vault, ${AMOUNT} = ${usd(AMOUNT)} USDC)\nnonce  ${latest}\nlabel  ${LABEL}`);

  if (!send) {
    console.log('\nDRY RUN: nothing signed, nothing sent. Send with: node lab/seed_send.mjs --send');
    return 0;
  }

  // Send: state first (exclusive), nonce again, sign, hash into state, broadcast, receipt.
  const state = { label: LABEL, at: new Date().toISOString(), from: s.owner, to: s.vault, token: USDC, amount: AMOUNT, nonce: latest, hash: null, status: 'signing' };
  try {
    writeState(state, { exclusive: true });
  } catch {
    refuse('state/seed-8453.json appeared meanwhile: another run is sending');
  }
  const [latest2, pending2] = await Promise.all([
    s.pub.getTransactionCount({ address: s.owner, blockTag: 'latest' }),
    s.pub.getTransactionCount({ address: s.owner, blockTag: 'pending' }),
  ]);
  if (latest2 !== latest || pending2 !== latest) refuse(`owner nonce changed before signing (latest ${latest2}, pending ${pending2}, planned ${latest}); nothing signed`);
  const signed = await account.signTransaction(unsigned);
  state.hash = keccak256(signed);
  state.status = 'signed';
  writeState(state); // the hash is on disk before the broadcast
  console.log(`SIGNED ${state.hash}; broadcasting`);
  try {
    await s.pub.sendRawTransaction({ serializedTransaction: signed });
  } catch (e) {
    console.error(`broadcast error: ${chain.redact(e?.shortMessage ?? e?.message ?? e)}; the hash is saved, run this again to look it up (it never signs again)`);
    return 1;
  }
  writeState({ ...state, status: 'broadcast' });
  console.log(`SENT ${state.hash}; waiting for the receipt`);
  try {
    await s.pub.waitForTransactionReceipt({ hash: state.hash, timeout: 180_000 });
  } catch {
    console.error('no receipt within 180 s; run this again later to look the saved hash up (it never signs again)');
    return 1;
  }
  return finish(s, { ...state, status: 'broadcast' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.some((a) => a !== '--send')) {
    console.error('usage: node lab/seed_send.mjs [--send]');
    process.exit(2);
  }
  try {
    process.exit(await main(args.includes('--send')));
  } catch (e) {
    if (e instanceof Refused) {
      console.error(`REFUSED: ${e.message}`);
      process.exit(2);
    }
    console.error(`ERROR: ${chain.redact(e?.message ?? e)}`);
    process.exit(1);
  }
}
