// T8 verifier CLI, READ ONLY: rebuilds the mainnet vault's money from the chain (lib/verify.mjs) and writes
// evidence/verify.json. Signs and sends nothing, reads no key and no env file.
//
//   node lab/verify.mjs [config/server.base.json] [--builder <address>]... [--state <answers.json>] [--out <file>]
//
// The vault, its deploy block and deployer come from the config's deployment record (deployments/base.json); the two
// providers are the config's rpc (logs, receipts, state) and crossRpc (every receipt again, state). --builder names an
// address whose plain transfers count as builder seed (default: vault.owner() and the deployer). x402 revenue: EIP-3009
// transfers sent by the config's facilitatorSigners, or settled by the server: --state names the server's answer
// cache (e.g. /var/lib/stocksmaxxing/answers.json, read only; it keeps the last 600 s of settlements).
// Exit 0 status OK | 1 MISMATCH, PROBLEMS or UNVERIFIED | 2 the primary chain could not be read (redacted message).
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getAddress, isAddress } from 'viem';
import * as chain from '../lib/chain.mjs';
import { verify, clientIo, providerLabel, settledTxs } from '../lib/verify.mjs';

const ROOT = new URL('..', import.meta.url).pathname;

export function parseArgs(argv) {
  const out = { config: 'config/server.base.json', builders: [], out: 'evidence/verify.json' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--builder') {
      const v = argv[++i];
      if (!isAddress(v ?? '', { strict: false })) throw new Error('--builder needs an address');
      out.builders.push(getAddress(v));
    } else if (a === '--state') {
      out.state = argv[++i];
      if (!out.state) throw new Error('--state needs a file');
    } else if (a === '--out') {
      out.out = argv[++i];
      if (!out.out) throw new Error('--out needs a file');
    } else if (!a.startsWith('--')) out.config = a;
    else throw new Error(`unknown flag ${a}`);
  }
  return out;
}

/** One line per total and check, for the terminal. */
export function summary(r) {
  const t = r.totals;
  const lines = [
    `status ${r.status} | ${r.network} | vault ${r.vault} | blocks ${r.deployBlock}..${r.block} | providers ${r.providers?.primary} + ${r.providers?.cross}`,
    `revenue x402   ${t.revenueX402.usd} USDC (${t.revenueX402.payments} payment(s); self-payment ${t.revenueX402.selfPayment.usd}: "${r.labels.selfPayment}"; customers ${t.revenueX402.customers.usd})`,
    `seed           ${t.seed.usd} USDC (${t.seed.transfers} transfer(s): "${r.labels.seed}")`,
    `eip3009 direct ${t.eip3009Direct.usd} USDC (${t.eip3009Direct.transfers} transfer(s): "${r.labels.direct}"; self-payment ${t.eip3009Direct.selfPayment.usd})`,
    `other inflow   ${t.otherInflow.usd} USDC (${t.otherInflow.transfers})`,
    `revenue rule   ${r.revenueRule.facilitators.length} facilitator signer(s), ${r.revenueRule.settleRecord} settled tx(s) in the server record`,
    `reserve ${t.reserve.usd} | opex out ${t.opexOut.usd} | invest budget ${t.investBudget.usd} | invested ${t.invested.usd} (${t.purchases} purchase(s)) | unallocated ${t.unallocated.usd} | USDC ${t.usdcBalance.usd}`,
    `B20 ${r.tokens.map((x) => `${x.symbol} ${x.balance}`).join(' | ')}`,
    ...r.inflows.map((i) => `in  ${i.tx} ${i.from} ${i.amount.usd} ${i.kind}${i.via ? ` via ${i.via}` : ''}: ${i.label}`),
    ...r.purchases.map((p) => `buy ${p.tx} ${p.symbol} in ${p.amountIn.usd} out ${p.amountOut} alloc ${p.allocations.join(',')} fundedBy ${p.fundedBy.map((f) => `${f.kind} ${f.amount} ${f.basis}`).join(', ')}`),
    ...r.checks.map((c) => `${c.pass ? 'PASS' : 'FAIL'} ${c.name}${c.detail ? ` | ${c.detail}` : ''}`),
    ...r.warnings.map((w) => `WARN ${w.code} ${w.symbol ?? ''}`),
    ...r.mismatches.map((m) => `MISMATCH ${m.what} ${m.tx ?? ''} ${m.detail}`),
    ...r.unverified.map((u) => `UNVERIFIED cross ${u.step}: ${u.error}`),
  ];
  return lines.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = JSON.parse(readFileSync(args.config.startsWith('/') ? args.config : `${ROOT}${args.config}`, 'utf8'));
  if (!cfg.crossRpc) throw new Error(`${args.config} has no crossRpc: the verifier needs a second provider`);
  const rec = JSON.parse(readFileSync(cfg.deployment.startsWith('/') ? cfg.deployment : `${ROOT}${cfg.deployment}`, 'utf8'));
  if (rec.chainId !== cfg.chainId || !isAddress(rec.address ?? '')) throw new Error(`${cfg.deployment}: chainId or address does not match the config`);
  const usdc = getAddress(rec.config?.usdc ?? '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
  const settled = args.state ? settledTxs(JSON.parse(readFileSync(args.state, 'utf8')).entries) : [];
  const report = await verify({
    primary: clientIo(chain.client(cfg.rpc, cfg.chainId)), cross: clientIo(chain.client(cfg.crossRpc, cfg.chainId)),
    chainId: cfg.chainId, vault: getAddress(rec.address), usdc, deployBlock: rec.deployBlock, builders: args.builders,
    deployer: isAddress(rec.deployer ?? '') ? getAddress(rec.deployer) : null, facilitators: cfg.facilitatorSigners ?? [],
    providers: { primary: providerLabel(cfg.rpc), cross: providerLabel(cfg.crossRpc) },
  }, { settled });
  const evidence = { at: new Date().toISOString(), tool: 'lab/verify.mjs (read only)', deployTx: rec.deployTx, ...report };
  const out = args.out.startsWith('/') ? args.out : `${ROOT}${args.out}`;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(`${out}.tmp`, `${chain.toJson(evidence, 1)}\n`);
  renameSync(`${out}.tmp`, out);
  console.log(summary(report));
  console.log(`written to ${args.out}`);
  return report.status === 'OK' ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), (e) => {
    console.error(`FAIL ${chain.redact(e?.message ?? String(e))}`);
    process.exit(2);
  });
}
