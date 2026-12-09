// deploy.mjs role rules for the mainnet vault (opexWallet: receive-only, no key on the VPS). READ ONLY: pure checks,
// Base mainnet reads at the pinned fixture block and at head - 3, and `deploy.mjs check` runs that read and simulate
// only (the full one with deployer: null, so no deployer key is loaded). Nothing is signed or sent.
//
//   node test/deploy.sim.mjs            (RPC=<url> to change the Base endpoint)
//
// Groups: A config | B clean-wallet rules (pure) | C chain state | D deploy.mjs check CLI | L leaks.
// Exit codes: 0 all pass | 1 a deploy.mjs assertion failed | 2 harness failure.
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { getAddress } from 'viem';
import * as chain from '../lib/chain.mjs';
import { configProblems, opexClashes, opexCleanRows, opexState, RETIRED_ROLE_ADDRESSES } from '../deploy.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const RPC = process.env.RPC ?? 'https://base-rpc.publicnode.com';
const RPC_HOST = new URL(RPC).host;
const FIX = 67_700_000n; // test/sim-vault.mjs FIXTURE_BLOCK
// Mainnet roles (README "Roles on Base mainnet"; opexWallet replaced by the builder on 9 Dec 2026, decision log).
const OPEX = '0x9599063056DF994490b919afC26b396879c8C38d';
const AGENT = '0x66e2311EB58a1C12189DF9fD2EFb5b3452F80AEd';
const DEPLOYER = '0xE6FeDE5E6f126029086aa1C040b281AE91Ac66cE';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

const show = (v) => chain.toJson(v);
const printed = [];
const say = (line) => { printed.push(line); console.log(line); };
const results = [];
const info = {};
const record = (group, name, pass, detail = '') => {
  results.push({ group, case: name, pass, detail });
  say(`${pass ? 'PASS' : 'FAIL [DEPLOY]'} ${group} | ${name}${detail ? ` | ${detail}` : ''}`);
};
const eq = (group, name, got, want) => record(group, name, show(got) === show(want), `got ${show(got)}${show(got) === show(want) ? '' : `, want ${show(want)}`}`);
const TMP = mkdtempSync(join(tmpdir(), 'deploy-sim-'));
function finish(code, note) {
  writeFileSync(`${ROOT}evidence/t4_deploy_roles_result.json`, chain.toJson({ at: new Date().toISOString(), passed: results.filter((r) => r.pass).length, failed: results.filter((r) => !r.pass).length, note, info, results }, 1));
  const failed = results.filter((r) => !r.pass).length;
  say(`\n${results.length - failed}/${results.length} pass${note ? ` | ${note}` : ''} | written to evidence/t4_deploy_roles_result.json`);
  rmSync(TMP, { recursive: true, force: true });
  process.exit(code);
}
const harness = (msg) => {
  say(`FAIL [HARNESS] ${chain.redact(String(msg))}`);
  finish(2, `harness: ${chain.redact(String(msg)).slice(0, 300)}`);
};

const vcfg = () => JSON.parse(readFileSync(`${ROOT}config/vault.base.json`, 'utf8'));
const statuses = (rows) => rows.map((r) => r[0]);
const RETIRED = Object.keys(RETIRED_ROLE_ADDRESSES);

// ------------------------------------------------------------------ A config

function config() {
  const g = 'A config';
  const cfg = vcfg();
  eq(g, 'mainnet vault config: opexWallet, agent and deployer are the README roles; the config is valid', [cfg.opexWallet, cfg.agent, cfg.deployer.address, configProblems(cfg)], [OPEX, AGENT, DEPLOYER, []]);
  eq(g, 'opexWallet is EIP-55 as written and differs from agent, deployer and owner', [getAddress(cfg.opexWallet) === cfg.opexWallet, opexClashes(cfg, cfg.deployer.address)], [true, []]);
  const all = readdirSync(`${ROOT}config`).filter((f) => f.endsWith('.json')).map((f) => readFileSync(`${ROOT}config/${f}`, 'utf8').toLowerCase());
  eq(g, 'no config file holds a retired role address (the old opexWallet)', [RETIRED.length >= 1, RETIRED.filter((r) => all.some((t) => t.includes(r.slice(2).toLowerCase())))], [true, []]);
  const has = (bad, re) => bad.some((b) => re.test(b));
  eq(g, 'a retired address is refused as opexWallet and as agent', [has(configProblems({ ...cfg, opexWallet: RETIRED[0] }), /opexWallet .* pensiun/), has(configProblems({ ...cfg, agent: RETIRED[0], agentKey: undefined }), /agent .* pensiun/)], [true, true]);
  eq(g, 'an opexWallet that is not EIP-55 (all lower case) is refused', has(configProblems({ ...cfg, opexWallet: OPEX.toLowerCase() }), /opexWallet \(EIP-55/), true);
  eq(g, 'opexWallet = agent / = deployer (also owner) / = agent in lower case -> named clashes', [opexClashes({ ...cfg, opexWallet: AGENT }, DEPLOYER), opexClashes({ ...cfg, opexWallet: DEPLOYER }, DEPLOYER), opexClashes({ ...cfg, opexWallet: AGENT, agent: AGENT.toLowerCase() }, DEPLOYER)],
    [['agent'], ['deployer', 'owner'], ['agent']]);
  const server = JSON.parse(readFileSync(`${ROOT}config/server.base.json`, 'utf8'));
  eq(g, 'the server and agent configs name the same agent as the vault config', [server.agent?.address], [cfg.agent]);
}

// ------------------------------------------------------------------ B clean-wallet rules

function cleanRules() {
  const g = 'B clean rules';
  const clean = { nonce: 0, pending: 0, eth: 0n, usdc: 0n, code: '0x' };
  eq(g, 'clean wallet: nonce 0, nothing pending, no code, no balance -> PASS PASS PASS', statuses(opexCleanRows(clean)), ['PASS', 'PASS', 'PASS']);
  eq(g, 'a sent tx (nonce 1) -> FAIL', statuses(opexCleanRows({ ...clean, nonce: 1 }))[0], 'FAIL');
  eq(g, 'a pending tx (pending 1) -> FAIL', statuses(opexCleanRows({ ...clean, pending: 1 }))[0], 'FAIL');
  eq(g, 'contract code -> FAIL; an EIP-7702 delegation (0xef0100 + address) -> FAIL; empty code read as "" -> PASS', [statuses(opexCleanRows({ ...clean, code: '0x6080604052' }))[1], statuses(opexCleanRows({ ...clean, code: `0xef0100${AGENT.slice(2)}` }))[1], statuses(opexCleanRows({ ...clean, code: '' }))[1]],
    ['FAIL', 'FAIL', 'PASS']);
  eq(g, 'any ETH or USDC -> WARN (reported; the vault pays opex there after deploy), never FAIL', [statuses(opexCleanRows({ ...clean, eth: 1n })), statuses(opexCleanRows({ ...clean, usdc: 1n }))], [['PASS', 'PASS', 'WARN'], ['PASS', 'PASS', 'WARN']]);
}

// ------------------------------------------------------------------ C chain state (Base mainnet, read only)

async function chainState() {
  const g = 'C chain';
  const pub = chain.client(RPC, 8453);
  const cfg = vcfg();
  const fix = await opexState(pub, cfg, FIX);
  eq(g, `opexWallet at the pinned block ${FIX}: nonce 0, no code, ETH 0, USDC 0 -> all PASS`, [fix.nonce, fix.code, fix.eth, fix.usdc, statuses(opexCleanRows(fix))], [0, '0x', 0n, 0n, ['PASS', 'PASS', 'PASS']]);
  const head = (await pub.getBlockNumber()) - 3n;
  const now = await opexState(pub, cfg, head);
  const rows = opexCleanRows(now);
  info.opexAtHead = { block: head, nonce: now.nonce, pending: now.pending, eth: now.eth, usdc: now.usdc, code: now.code };
  record(g, 'opexWallet now (head - 3): never sent a tx, no code (balances are reported, not asserted: opex arrives after deploy)', !statuses(rows).includes('FAIL') && statuses(rows).slice(0, 2).every((s) => s === 'PASS'),
    `block ${head}: ${rows.map((r) => `${r[0]} ${r[2]}`).join('; ')}`);
  const dep = opexCleanRows(await opexState(pub, { ...cfg, opexWallet: DEPLOYER }, head));
  const usdc = opexCleanRows(await opexState(pub, { ...cfg, opexWallet: USDC }, head));
  eq(g, 'the deployer as opexWallet -> FAIL (it has sent txs); the USDC contract -> FAIL (code)', [dep[0][0], usdc[1][0]], ['FAIL', 'FAIL']);
}

// ------------------------------------------------------------------ D deploy.mjs check CLI

function cli(cfgObj) {
  const path = join(TMP, `vault-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(path, JSON.stringify(cfgObj));
  const r = spawnSync(process.execPath, [`${ROOT}deploy.mjs`, 'check', path], { cwd: ROOT, encoding: 'utf8', timeout: 300_000, env: { ...process.env, NODE_OPTIONS: '--dns-result-order=ipv4first' } });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  printed.push(out);
  return { code: r.status, out, line: (re) => out.split('\n').find((l) => re.test(l)) ?? null };
}

function deployCli() {
  const g = 'D check CLI';
  const cfg = vcfg();
  let r = cli({ ...cfg, opexWallet: RETIRED[0] });
  eq(g, 'the old opexWallet in a config -> refused (exit 2) before any key or RPC', [r.code, /udah pensiun/.test(r.out), /chainId|via/.test(r.out)], [2, true, false]);
  r = cli({ ...cfg, opexWallet: OPEX.toLowerCase() });
  eq(g, 'an opexWallet without checksum -> refused (exit 2)', [r.code, /opexWallet \(EIP-55/.test(r.out)], [2, true]);
  // The real check on Base mainnet, one token, deployer: null (no deployer key read: that row FAILs, so exit 1).
  r = cli({ ...cfg, deployer: null, tokens: cfg.tokens.slice(0, 1) });
  const rows = ['opexWallet bukan agent, deployer, atau owner', 'opexWallet belum pernah kirim tx', 'opexWallet EOA polos'].map((t) => r.line(new RegExp(`^\\S+ +${t}`)));
  eq(g, 'mainnet check: opexWallet role row PASS, never-sent and no-code rows PASS (only the missing deployer FAILs)', [r.code, rows.map((l) => l?.split(' ')[0] ?? null), r.out.split('\n').filter((l) => l.startsWith('FAIL')).map((l) => l.split('|')[0].trim())],
    [1, ['PASS', 'PASS', 'PASS'], ['FAIL deployer di config']]);
  const bal = r.line(/^\S+ +opexWallet saldo 0/);
  record(g, 'mainnet check: the opexWallet balance row is there (PASS or WARN, never FAIL)', /^(PASS|WARN) /.test(bal ?? ''), (bal ?? 'missing').slice(0, 120));
  record(g, 'mainnet check: the simulated vault has opexWallet == config (the new address)', r.out.includes(`simulasi: opexWallet == config | ${OPEX}`), '');
}

// ------------------------------------------------------------------ L leaks

function leaks() {
  const secrets = [];
  for (const [envFile, name] of [['/etc/stocksmaxxing/server.env', 'AGENT_PRIVATE_KEY'], [`${ROOT}.env.p4`, 'P4_PRIVATE_KEY'], [`${ROOT}.env`, 'TESTNET_PRIVATE_KEY']]) {
    try { const v = chain.readSecret({ envFile, name }); if (v) secrets.push(v.replace(/^0x/, '').toLowerCase()); } catch { /* not in this copy */ }
  }
  const texts = printed.map((t) => t.toLowerCase());
  record('L leaks', `no private key (${secrets.length} checked) in ${printed.length} printed outputs`, !secrets.some((k) => texts.some((t) => t.includes(k))), '');
  const ev = chain.toJson({ info, results }).toLowerCase();
  record('L leaks', 'no RPC host in the evidence file', !ev.includes(RPC_HOST.toLowerCase()), '');
}

try {
  if (!existsSync(`${ROOT}evidence/t3_sim_result.json`)) harness('evidence/t3_sim_result.json missing: run npm run test:sim first');
  config();
  cleanRules();
  await chainState();
  deployCli();
  leaks();
} catch (e) {
  harness(e.stack ?? e.message);
}
finish(results.some((r) => !r.pass) ? 1 : 0);
