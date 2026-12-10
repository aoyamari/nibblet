// Builder seed check, read-only: every native USDC Transfer to the mainnet vault since its deploy block, other than the
// x402 gate payment, at one pinned block. Writes evidence/seed.json. Signs and sends nothing.
// Two providers: publicnode scans the logs (the public base.org endpoint refuses eth_getLogs, "request limit reached",
// even for one block). base.org then reads every transfer's receipt again and classes it on its own, and both read the
// vault's USDC balance at the pinned block, which must equal all USDC in minus all USDC out: nothing was missed.
// LABEL: builder seed, not revenue.
//
//   node lab/seed_check.mjs [--from <address>]
//
// Each transfer is classed by the agent's own rule (agent.mjs:316-318):
//   payment  a USDC AuthorizationUsed by the sender right before the Transfer in the same tx (EIP-3009, as x402
//            settles). The agent passes it to allocate as a payment ref. This is revenue, not seed.
//   plain    anything else, from any sender. The agent allocates it as unattributed inflow (no ref). This is the seed.
// A seed sent through an EIP-3009 wallet would be listed as a payment and claimed as one: send it as a plain transfer.
// --from counts only plain transfers from that address as seed; other plain transfers are listed apart.
//
// Why a seed (decided 2026-12-09): x402 revenue is $0.01, the gate self-payment (test, not customer revenue). MIN_BUY 500000
// is a constant (contracts/Vault.sol:138) and the 40% per-token cap (:137, :336) means a first $0.50 buy needs an
// invest budget of at least $1.25. The vault has no withdraw path, so the reserve and the shares stay locked for good.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseAbi, parseEventLogs, getAddress, isAddress } from 'viem';
import * as chain from '../lib/chain.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const CHAIN_ID = 8453;
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const VAULT = '0x66e05A882AB4C08E404c59E56399b74EE9A5626B';
const DECIDED_SEED = 2_100_000n; // 2.10 USDC, the builder's decision
const LABEL = 'builder seed, not revenue';
const EVIDENCE = `${ROOT}evidence/seed.json`;
const LOG_CHUNK = 10_000n;
// Vault constants, checked against the chain below before they are used.
const RESERVE_BPS = 3_000n, OPEX_BPS = 1_000n, OPEX_PER_DAY = 200_000n, CAP_BPS = 4_000n, MIN_BUY = 500_000n;

export const usdcAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);
const vaultAbi = parseAbi([
  'function recordedBalance() view returns (uint256)', 'function allocationCount() view returns (uint256)',
  'function reservedUSDC() view returns (uint256)', 'function investTotal() view returns (uint256)',
  'function spentTotal() view returns (uint256)', 'function opexDay() view returns (uint256)',
  'function opexUsedToday() view returns (uint256)', 'function deployBlock() view returns (uint256)',
  'function RESERVE_BPS() view returns (uint256)', 'function OPEX_BPS() view returns (uint256)',
  'function OPEX_PER_DAY() view returns (uint256)', 'function CAP_BPS() view returns (uint256)', 'function MIN_BUY() view returns (uint256)',
]);

const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const json = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x), 2) + '\n';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const usd = (raw) => `${raw / 1_000_000n}.${(raw % 1_000_000n).toString().padStart(6, '0')}`;

/** The agent's rule (agent.mjs:316): a payment has the sender's AuthorizationUsed right before its Transfer. Pure. */
export function classify(receiptLogs, transfer) {
  const used = parseEventLogs({ abi: usdcAbi, logs: receiptLogs.filter((l) => same(l.address, USDC)), strict: false })
    .find((e) => e.eventName === 'AuthorizationUsed' && e.logIndex === transfer.logIndex - 1 && same(e.args.authorizer, transfer.args.from));
  return used ? { kind: 'payment', nonce: used.args.nonce } : { kind: 'plain', nonce: null };
}

/** The split allocate would make of `inflow` now (contracts/Vault.sol:218-229), and whether a first $0.50 buy fits. Pure. */
export function splitNow(inflow, { opexDay, opexUsedToday, investTotal, spentTotal }, nowSec) {
  const used = BigInt(nowSec) / 86_400n === opexDay ? opexUsedToday : 0n;
  const reserve = (inflow * RESERVE_BPS) / 10_000n;
  let opex = (inflow * OPEX_BPS) / 10_000n;
  if (opex > OPEX_PER_DAY - used) opex = OPEX_PER_DAY - used;
  const invest = inflow - reserve - opex;
  const after = investTotal + invest;
  // buy(token, MIN_BUY) on an unspent token: budget (Vault.sol:335) and the 40% cap (:336)
  const firstBuyFits = after - spentTotal >= MIN_BUY && MIN_BUY * 10_000n <= after * CAP_BPS;
  return { inflow, reserve, opex, invest, investTotalAfter: after, firstBuyFits, investNeeded: (MIN_BUY * 10_000n + CAP_BPS - 1n) / CAP_BPS };
}

async function withRetry(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= 4) throw e;
      await sleep(3000); // a load-balanced node can trail the head by a block or two
    }
  }
}

/** USDC Transfer logs into (dir 'to') or out of (dir 'from') the vault, in chunks. */
async function vaultTransfers(pub, dir, from, to) {
  const out = [];
  for (let start = from; start <= to; start += LOG_CHUNK) {
    const end = start + LOG_CHUNK - 1n < to ? start + LOG_CHUNK - 1n : to;
    out.push(...await withRetry(() => pub.getLogs({ address: USDC, event: usdcAbi.find((x) => x.name === 'Transfer'), args: { [dir]: VAULT }, fromBlock: start, toBlock: end })));
  }
  return out.filter((l) => same(l.args[dir], VAULT));
}

async function main(argv) {
  const fromAt = argv.indexOf('--from');
  const seedFrom = fromAt >= 0 ? argv[fromAt + 1] : null;
  if (fromAt >= 0 && !isAddress(seedFrom ?? '')) { console.error('usage: node lab/seed_check.mjs [--from <address>]'); return 2; }
  const dep = JSON.parse(readFileSync(`${ROOT}deployments/base.json`, 'utf8'));
  const gate = JSON.parse(readFileSync(`${ROOT}evidence/mainnet_gate.json`, 'utf8'));
  const vcfg = JSON.parse(readFileSync(`${ROOT}config/vault.base.json`, 'utf8'));
  const scfg = JSON.parse(readFileSync(`${ROOT}config/server.base.json`, 'utf8'));
  const acfg = JSON.parse(readFileSync(`${ROOT}config/agent.base.json`, 'utf8'));
  if (dep.chainId !== CHAIN_ID || !same(dep.address, VAULT)) throw new Error('deployments/base.json is not the pinned mainnet vault');
  const roles = { [getAddress(vcfg.deployer.address)]: 'owner/deployer', [getAddress(vcfg.agent)]: 'agent', [getAddress(vcfg.opexWallet)]: 'opexWallet' };
  const providers = { publicnode: chain.client(scfg.rpc, CHAIN_ID), 'base.org': chain.client(acfg.crossRpc, CHAIN_ID) };

  const checks = [];
  const ok = (provider, name, pass, detail = '') => {
    checks.push({ provider, name, pass: !!pass, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'} [${provider}] ${name}${detail ? ` | ${detail}` : ''}`);
  };

  // One block for both providers: the lower head, 3 back (load-balanced nodes lag).
  const heads = {};
  for (const [name, pub] of Object.entries(providers)) {
    const id = await pub.getChainId();
    ok(name, 'RPC serves Base mainnet', id === CHAIN_ID, `chain ${id}`);
    if (id !== CHAIN_ID) return 1;
    heads[name] = await pub.getBlockNumber();
  }
  const pin = (heads.publicnode < heads['base.org'] ? heads.publicnode : heads['base.org']) - 3n;
  const deployBlock = BigInt(dep.deployBlock);

  const logsIn = await vaultTransfers(providers.publicnode, 'to', deployBlock, pin);
  const logsOut = await vaultTransfers(providers.publicnode, 'from', deployBlock, pin);
  const seen = { publicnode: [], 'base.org': [] };
  for (const t of logsIn) {
    for (const [name, pub] of Object.entries(providers)) {
      const rc = await withRetry(() => pub.getTransactionReceipt({ hash: t.transactionHash }));
      // Each provider finds the Transfer in its own receipt (same index) and classes it from its own logs.
      const mine = parseEventLogs({ abi: usdcAbi, logs: rc.logs.filter((l) => same(l.address, USDC)), strict: false })
        .find((e) => e.eventName === 'Transfer' && e.logIndex === t.logIndex && same(e.args.to, VAULT));
      if (!mine) { seen[name].push({ tx: t.transactionHash, missing: true }); continue; }
      const c = classify(rc.logs, mine);
      seen[name].push({ tx: t.transactionHash, block: rc.blockNumber, logIndex: mine.logIndex, from: getAddress(mine.args.from), amount: mine.args.value, kind: c.kind, nonce: c.nonce, status: rc.status });
    }
  }
  const key = (r) => (r.missing ? `${r.tx}:missing` : `${r.tx}:${r.block}:${r.logIndex}:${r.from}:${r.amount}:${r.kind}:${r.status}`);
  ok('both', `base.org reads every transfer publicnode found from its own receipt, same sender, amount and class (blocks ${deployBlock}..${pin})`,
    seen.publicnode.map(key).join() === seen['base.org'].map(key).join() && !seen['base.org'].some((r) => r.missing), `${logsIn.length} in, ${logsOut.length} out`);
  const totalIn = logsIn.reduce((a, l) => a + l.args.value, 0n);
  const totalOut = logsOut.reduce((a, l) => a + l.args.value, 0n);
  const balances = {};
  for (const [name, pub] of Object.entries(providers)) {
    balances[name] = await withRetry(() => pub.readContract({ address: USDC, abi: usdcAbi, functionName: 'balanceOf', args: [VAULT], blockNumber: pin }));
    ok(name, 'nothing missed: vault USDC at the pinned block == all USDC in - all USDC out since deploy', balances[name] === totalIn - totalOut,
      `balance ${usd(balances[name])}, in ${usd(totalIn)}, out ${usd(totalOut)}`);
  }

  const rows = seen.publicnode.map((r) => ({ ...r, role: roles[r.from] ?? 'not a vault role', explorer: `https://basescan.org/tx/${r.tx}` }));
  const gateRows = rows.filter((r) => same(r.tx, gate.settleTx));
  ok('publicnode', 'the gate payment is there once: an x402 payment of 10000 from the gate payer', gateRows.length === 1 && gateRows[0].kind === 'payment' && gateRows[0].amount === 10_000n && same(gateRows[0].from, gate.payer),
    gateRows.map((r) => `${r.kind} ${r.amount} from ${r.from}`).join('; ') || 'not found');
  const others = rows.filter((r) => !same(r.tx, gate.settleTx));
  for (const r of others) console.log(`  transfer ${r.kind.padEnd(7)} ${usd(r.amount)} USDC from ${r.from} (${r.role}) tx ${r.tx} block ${r.block}`);

  const seeds = others.filter((r) => r.kind === 'plain' && (!seedFrom || same(r.from, seedFrom)));
  const otherPlain = others.filter((r) => r.kind === 'plain' && seedFrom && !same(r.from, seedFrom));
  const payments = rows.filter((r) => r.kind === 'payment');
  const seedTotal = seeds.reduce((a, r) => a + r.amount, 0n);
  const paymentTotal = payments.reduce((a, r) => a + r.amount, 0n);
  ok('publicnode', 'every transfer to the vault landed (receipt status success)', rows.every((r) => r.status === 'success'));
  ok('publicnode', `seed: plain transfers${seedFrom ? ` from ${getAddress(seedFrom)}` : ''} add up to the decided ${usd(DECIDED_SEED)} USDC`, seedTotal === DECIDED_SEED,
    `${seeds.length} transfer(s), ${usd(seedTotal)} USDC${others.some((r) => r.kind === 'payment') ? '; a non-gate EIP-3009 transfer is listed as a payment (a seed sent that way would be claimed as one)' : ''}`);

  // Vault now, and what allocate would do with what has not been allocated yet.
  const pub = providers.publicnode;
  const r = (functionName) => pub.readContract({ address: VAULT, abi: vaultAbi, functionName, blockNumber: pin });
  const [usdcNow, recorded, allocations, reserved, investTotal, spentTotal, opexDay, opexUsedToday, onchainDeploy, ...consts] = await Promise.all([
    pub.readContract({ address: USDC, abi: usdcAbi, functionName: 'balanceOf', args: [VAULT], blockNumber: pin }),
    ...['recordedBalance', 'allocationCount', 'reservedUSDC', 'investTotal', 'spentTotal', 'opexDay', 'opexUsedToday', 'deployBlock', 'RESERVE_BPS', 'OPEX_BPS', 'OPEX_PER_DAY', 'CAP_BPS', 'MIN_BUY'].map(r),
  ]);
  ok('publicnode', 'vault constants match the ones this script computes with (30/10, $0.20 a day, cap 40%, min $0.50)',
    [RESERVE_BPS, OPEX_BPS, OPEX_PER_DAY, CAP_BPS, MIN_BUY].every((v, i) => v === consts[i]) && onchainDeploy === deployBlock, consts.join(' '));
  const block = await pub.getBlock({ blockNumber: pin });
  const vaultNow = { block: pin, usdc: usdcNow, recordedBalance: recorded, allocationCount: allocations, reservedUSDC: reserved, investTotal, spentTotal, opexDay, opexUsedToday };
  const transferredIn = rows.reduce((a, x) => a + x.amount, 0n);
  if (allocations === 0n) {
    ok('publicnode', 'nothing allocated yet: the vault USDC is exactly the transfers listed (gate + seed + any other)', usdcNow === transferredIn && recorded === 0n,
      `vault ${usd(usdcNow)} vs transfers ${usd(transferredIn)}, recordedBalance ${recorded}`);
  } else {
    console.log(`  allocated already: ${allocations} allocation(s); reserve ${usd(reserved)}, invest ${usd(investTotal)}, spent ${usd(spentTotal)}`);
  }
  const split = splitNow(usdcNow - recorded, vaultNow, block.timestamp);
  ok('publicnode', `a first $0.50 buy fits once the unallocated USDC is allocated (invest budget >= ${usd(split.investNeeded)} for the 40% cap)`,
    split.firstBuyFits || spentTotal > 0n, `allocate now: inflow ${usd(split.inflow)} -> reserve ${usd(split.reserve)}, opex ${usd(split.opex)}, invest ${usd(split.invest)}; investTotal ${usd(split.investTotalAfter)}`);

  const allPass = checks.every((c) => c.pass);
  const out = {
    label: LABEL,
    note: 'USDC the builder sent to the vault with a plain transfer to fund the first on-chain buy. It is not revenue: x402 revenue is the payments listed, today only the $0.01 gate self-payment (test, not customer revenue). MIN_BUY 500000 is a constant (contracts/Vault.sol:138) and the 40% cap (:137, :336) needs an invest budget of at least $1.25 for a first $0.50 buy, which is why a seed exists. The vault has no withdraw path: the 30% reserve and every share bought stay locked for good, and the 10% opex (at most $0.20 a day) goes to the opexWallet.',
    at: new Date().toISOString(), network: `eip155:${CHAIN_ID}`, vault: VAULT, usdc: USDC, scanned: { from: deployBlock, to: pin },
    decidedSeed: DECIDED_SEED, seedFrom: seedFrom ? getAddress(seedFrom) : null,
    seed: { total: seedTotal, totalUsd: usd(seedTotal), transfers: seeds },
    revenue: { label: 'x402 payments (EIP-3009), the gate self-payment included: test, not customer revenue', total: paymentTotal, totalUsd: usd(paymentTotal), gateTx: gate.settleTx, gateLabel: gate.label, transfers: payments },
    otherPlainTransfers: otherPlain,
    vaultNow, balances: { ...balances, usdcIn: totalIn, usdcOut: totalOut }, allocateNow: split,
    // Only opex ever leaves the vault; reserve, unspent budget and every share bought stay for good (no withdraw path).
    staysInVaultAfterAllocate: usdcNow - split.opex,
    providers: Object.keys(providers), allPass, checks,
  };
  writeFileSync(`${EVIDENCE}.tmp`, json(out), { mode: 0o644 });
  renameSync(`${EVIDENCE}.tmp`, EVIDENCE);
  console.log(`${allPass ? 'SEED PASS' : 'SEED FAIL'} | seed ${usd(seedTotal)} USDC, x402 revenue ${usd(paymentTotal)} USDC | written evidence/seed.json`);
  return allPass ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (e) {
    console.error(`ERROR: ${chain.redact(e?.message ?? e)}`);
    process.exit(1);
  }
}
