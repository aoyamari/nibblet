// T4 (R10): deploy the vault from one config file, then prove it: getters == config, Sourcify exact match,
// and the bundle for the Basescan web form (Basescan blocks this VPS, so a human submits that form).
//
//   node deploy.mjs check  <config.json>                       read-only + eth_simulateV1; sends nothing
//   node deploy.mjs deploy <config.json> --send [--mainnet]    sends ONE deploy tx; Base mainnet also needs --mainnet
//   node deploy.mjs verify <config.json>                       deployed vault: getters == config, Sourcify, Basescan files
//
// config.deployer = { address, envFile, keyVar }: the key is read inside this process, must derive deployer.address,
// and is never printed. Bytecode comes from lib/build.mjs and must be the bytecode the last green T3 suite tested.
// config.agent and config.opexWallet are immutable in the vault, so they must be EIP-55 checksummed, and an address in
// RETIRED_ROLE_ADDRESSES is refused. With config.agentKey = { envFile, keyVar } (T10: the server's key,
// /etc/stocksmaxxing/server.env), check proves that key derives config.agent. On mainnet the opexWallet (receive-only,
// no key here) must not be the agent, the deployer or the owner, must never have sent a transaction (nonce 0, nothing
// pending) and must have no code (no contract, no EIP-7702 delegation); a balance is a WARN (the vault pays opex there).
// check also prices the agent's gas for AGENT_TXS buys, each after an allocate (L2 execution + L1 data fee).
//
// Exit codes: 0 ready / done | 1 a check failed | 2 usage or refusal (nothing was sent)
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import {
  createPublicClient, createWalletClient, defineChain, http, parseAbi, getAddress, isAddress, encodeFunctionData,
  decodeFunctionResult, decodeErrorResult, decodeEventLog, encodeDeployData, encodeAbiParameters, getContractAddress,
  keccak256, toHex, toBytes, formatEther, formatUnits, serializeTransaction,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { compileVault, vaultStdJsonInput, SOLC_VERSION, VAULT_ID } from './lib/build.mjs';

const ROOT = new URL('.', import.meta.url).pathname;
const SOURCIFY = 'https://sourcify.dev/server';
// The only CL factory a mainnet vault may trust for pool addresses (Aerodrome, approved by its FactoryRegistry).
const PINNED_FACTORY = { 8453: '0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef' };
const POLICY_REGISTRY = '0x8453000000000000000000000000000000000002';
const B20_SCOPES = ['TRANSFER_SENDER_POLICY', 'TRANSFER_RECEIVER_POLICY', 'TRANSFER_EXECUTOR_POLICY'];
const USDC_BALANCE_SLOT = 9n; // FiatToken balances mapping; proven inside the simulation before it is relied on
const CONSTANTS = { RESERVE_BPS: 3000n, OPEX_BPS: 1000n, OPEX_PER_DAY: 200_000n, CAP_BPS: 4000n, MIN_BUY: 500_000n, MAX_FEED_AGE: 14_400n, DEVIATION_BPS: 200n };
const SIM_FUND = 5_000_000n; // $5 into the simulated vault: invest 3.30, cap 1.32 per token
const SIM_BUY = 500_000n; // $0.50 per allowlisted token
const AGENT_TXS = 10n; // the agent's gas budget: this many buys, each after one allocate
const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F'; // OP Stack predeploy (Base, Base Sepolia)

const erc20Abi = parseAbi(['function decimals() view returns (uint8)', 'function balanceOf(address) view returns (uint256)']);
const b20Abi = parseAbi(['function policyId(bytes32) view returns (uint64)']);
const registryAbi = parseAbi(['function policyExists(uint64) view returns (bool)', 'function isAuthorized(uint64,address) view returns (bool)']);
const feedAbi = parseAbi(['function decimals() view returns (uint8)', 'function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)']);
const routerAbi = parseAbi(['function factory() view returns (address)']);
const oracleAbi = parseAbi(['function getL1Fee(bytes) view returns (uint256)']);
const authUsedEvent = parseAbi(['event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)'])[0];
const factoryAbi = parseAbi(['function getPool(address,address,int24) view returns (address)']);

// ------------------------------------------------------------------ output

const rows = [];
const row = (status, what, detail = '') => {
  rows.push({ status, what, detail });
  console.log(`${status.padEnd(4)} ${what}${detail ? ` | ${detail}` : ''}`);
};
const failed = () => rows.some((r) => r.status === 'FAIL');
const refuse = (msg) => { console.error(`STOP: ${msg}`); process.exit(2); };
const fresh = () => privateKeyToAccount(generatePrivateKey()).address;
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && isAddress(a) && isAddress(b) && getAddress(a) === getAddress(b);
const json = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x), 2);

// ------------------------------------------------------------------ roles: opexWallet (receive-only, no key here)

// Addresses that held a role and must never be configured again (9 Dec 2026: the builder replaced the opexWallet).
export const RETIRED_ROLE_ADDRESSES = Object.freeze({ '0x1E965fBd9bC21d93ef24D0C25a1069f45E506FEc': 'opexWallet sampai 9 Des 2026, diganti' });
const retired = (a) => Object.keys(RETIRED_ROLE_ADDRESSES).find((r) => same(r, a));

/** The roles opexWallet must not share on mainnet: agent, deployer and owner (the vault's owner is its deployer). */
export function opexClashes(cfg, deployer) {
  return [['agent', cfg.agent], ['deployer', deployer], ['owner', deployer]].filter(([, a]) => same(a, cfg.opexWallet)).map(([n]) => n);
}

/**
 * [status, what, detail] rows for the opexWallet's chain state: it never sent a transaction (nonce 0, nothing pending),
 * it has no code (no contract, no EIP-7702 delegation: either would mean a key signs for it), and its balance (WARN,
 * not FAIL: once the vault exists it pays opex there).
 */
export function opexCleanRows({ nonce, pending, eth, usdc, code }) {
  const hasCode = typeof code === 'string' && code !== '' && code !== '0x';
  return [
    [nonce === 0 && pending === 0 ? 'PASS' : 'FAIL', 'opexWallet belum pernah kirim tx (nonce 0, nggak ada pending)', `nonce ${nonce}, pending ${pending}`],
    [hasCode ? 'FAIL' : 'PASS', 'opexWallet EOA polos (nggak ada kode atau delegasi EIP-7702)', hasCode ? `kode ${code.slice(0, 10)}...` : 'kode kosong'],
    [eth === 0n && usdc === 0n ? 'PASS' : 'WARN', 'opexWallet saldo 0 (wallet bersih)', `ETH ${formatEther(eth)}, USDC ${formatUnits(usdc, 6)}${eth === 0n && usdc === 0n ? '' : ' (wajar kalau vault udah bayar opex ke sini)'}`],
  ];
}

/** opexWallet's state: nonce, balances and code at block bn; the pending nonce is the node's current view. */
export async function opexState(pub, cfg, bn) {
  const [nonce, pending, eth, usdc, code] = await Promise.all([
    pub.getTransactionCount({ address: cfg.opexWallet, blockNumber: bn }),
    pub.getTransactionCount({ address: cfg.opexWallet, blockTag: 'pending' }),
    pub.getBalance({ address: cfg.opexWallet, blockNumber: bn }),
    pub.readContract({ address: cfg.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [cfg.opexWallet], blockNumber: bn }),
    pub.getCode({ address: cfg.opexWallet, blockNumber: bn }),
  ]);
  return { nonce, pending, eth, usdc, code: code ?? '0x' };
}

// ------------------------------------------------------------------ config

function loadConfig(path) {
  if (!path || !existsSync(path)) refuse(`config nggak ketemu: ${path}`);
  const cfg = JSON.parse(readFileSync(path, 'utf8'));
  const bad = configProblems(cfg);
  if (bad.length) refuse(`config ${path} nggak valid: ${bad.join(', ')}`);
  return cfg;
}

/** What is wrong with a vault config (empty: valid). */
export function configProblems(cfg) {
  const bad = [];
  const addr = (v, label) => { if (typeof v !== 'string' || !isAddress(v)) bad.push(label); };
  if (!Number.isInteger(cfg.chainId)) bad.push('chainId');
  if (typeof cfg.network !== 'string' || !/^[a-z0-9-]+$/.test(cfg.network)) bad.push('network');
  if (typeof cfg.rpc !== 'string' || !cfg.rpc.startsWith('https://')) bad.push('rpc');
  addr(cfg.usdc, 'usdc');
  addr(cfg.factory, 'factory');
  if (!Array.isArray(cfg.tokens) || cfg.tokens.length === 0) bad.push('tokens');
  const seen = new Set();
  for (const [i, t] of (cfg.tokens ?? []).entries()) {
    for (const k of ['token', 'feed', 'router', 'pool']) addr(t[k], `tokens[${i}].${k}`);
    if (!Number.isInteger(t.tickSpacing)) bad.push(`tokens[${i}].tickSpacing`);
    const key = String(t.token).toLowerCase();
    if (seen.has(key)) bad.push(`tokens[${i}] dobel`);
    seen.add(key);
  }
  // Immutable roles: a typo here is forever, so only an EIP-55 checksummed address is accepted.
  for (const r of ['agent', 'opexWallet']) if (cfg[r] !== null && (typeof cfg[r] !== 'string' || !isAddress(cfg[r], { strict: false }) || getAddress(cfg[r]) !== cfg[r])) bad.push(`${r} (EIP-55 checksum)`);
  for (const r of ['agent', 'opexWallet']) if (retired(cfg[r])) bad.push(`${r} ${cfg[r]} udah pensiun (${RETIRED_ROLE_ADDRESSES[retired(cfg[r])]})`);
  if (cfg.agentKey !== undefined && (cfg.agent === null || typeof cfg.agentKey?.envFile !== 'string' || typeof cfg.agentKey?.keyVar !== 'string')) bad.push('agentKey {envFile, keyVar} (with agent)');
  if (cfg.deployer !== null) {
    addr(cfg.deployer?.address, 'deployer.address');
    if (typeof cfg.deployer?.envFile !== 'string' || typeof cfg.deployer?.keyVar !== 'string') bad.push('deployer.envFile/keyVar');
  }
  return bad;
}

const chainOf = (cfg) => defineChain({
  id: cfg.chainId, name: cfg.network, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [cfg.rpc] } },
});
const recordPath = (cfg) => `${ROOT}deployments/${cfg.network}.json`;

/**
 * Reads one variable from an env file (project-relative or absolute) inside this process. The key never leaves this
 * function except as an account; errors name the file and variable only, never the value.
 */
function accountFrom({ envFile, keyVar }) {
  const file = envFile.startsWith('/') ? envFile : `${ROOT}${envFile}`;
  if (!existsSync(file)) throw new Error(`${envFile} nggak ada`);
  const line = readFileSync(file, 'utf8').split('\n').find((l) => l.startsWith(`${keyVar}=`));
  if (!line) throw new Error(`${keyVar} nggak ada di ${envFile}`);
  try {
    return privateKeyToAccount(line.slice(keyVar.length + 1).trim());
  } catch {
    throw new Error(`${keyVar} di ${envFile} bukan private key yang valid`); // never the library message
  }
}

function loadAccount(deployer) {
  let account;
  try { account = accountFrom(deployer); } catch (e) { refuse(e.message); }
  if (!same(account.address, deployer.address)) refuse(`key ${deployer.keyVar} bukan punya deployer.address ${deployer.address}`);
  return account;
}

const ctorArgs = (cfg, agent, opexWallet) => [
  cfg.usdc, cfg.factory, agent, opexWallet, cfg.tokens.map((t) => t.token), cfg.tokens.map((t) => t.feed),
  cfg.tokens.map((t) => t.router), cfg.tokens.map((t) => t.pool), cfg.tokens.map((t) => t.tickSpacing),
];

// ------------------------------------------------------------------ getters == config (shared by check and verify)

const getterList = (cfg) => [
  ['usdc', []], ['clFactory', []], ['owner', []], ['agent', []], ['opexWallet', []], ['deployBlock', []], ['tokens', []],
  ...Object.keys(CONSTANTS).map((k) => [k, []]),
  ...cfg.tokens.map((t) => ['routes', [t.token]]),
];

/** got: decoded values in getterList order. want: { owner, agent, opexWallet, deployBlock, decimals: { [token]: [feed, token] } } */
function compareGetters(cfg, got, want, where) {
  const list = getterList(cfg);
  const v = (i) => got[i];
  const at = (name, args = []) => list.findIndex(([n, a]) => n === name && (a[0] ?? null) === (args[0] ?? null));
  const check = (label, ok, detail) => row(ok ? 'PASS' : 'FAIL', `${where}: ${label}`, detail);
  check('usdc == config', same(v(at('usdc')), cfg.usdc), v(at('usdc')));
  check('clFactory == config factory', same(v(at('clFactory')), cfg.factory), v(at('clFactory')));
  check('owner == deployer', same(v(at('owner')), want.owner), v(at('owner')));
  check('agent == config', same(v(at('agent')), want.agent), v(at('agent')));
  check('opexWallet == config', same(v(at('opexWallet')), want.opexWallet), v(at('opexWallet')));
  check('deployBlock == blok deploy', v(at('deployBlock')) === want.deployBlock, `${v(at('deployBlock'))} vs ${want.deployBlock}`);
  const toks = v(at('tokens')) ?? [];
  check('tokens() == urutan config', toks.length === cfg.tokens.length && toks.every((a, i) => same(a, cfg.tokens[i].token)), toks.join(','));
  const consts = Object.entries(CONSTANTS).filter(([k, e]) => v(at(k)) !== e);
  check('konstanta (30/10/60, cap 40%, min $0,50, feed 4 jam, deviasi 2%)', consts.length === 0, consts.length ? consts.map(([k]) => `${k}=${v(at(k))}`).join(' ') : '');
  for (const t of cfg.tokens) {
    const r = v(at('routes', [t.token])) ?? [];
    const [fd, td] = want.decimals[t.token];
    const ok = same(r[0], t.feed) && same(r[1], t.router) && same(r[2], t.pool) && Number(r[3]) === t.tickSpacing && Number(r[4]) === fd && Number(r[5]) === td;
    check(`routes(${t.symbol}) == config`, ok, `feed ${r[0]}, router ${r[1]}, pool ${r[2]}, ts ${r[3]}, dec ${r[4]}/${r[5]}`);
  }
}

// ------------------------------------------------------------------ check

async function check(cfg) {
  const C = compileVault();
  const pub = createPublicClient({ chain: chainOf(cfg), transport: http(cfg.rpc) });

  let tested = null;
  try { tested = JSON.parse(readFileSync(`${ROOT}evidence/t3_sim_result.json`, 'utf8')); } catch { /* reported below */ }
  const sameCode = tested?.vaultInitcodeHash === C.initcodeHash;
  row(tested?.failed === 0 && tested?.passed > 0 && sameCode ? 'PASS' : 'FAIL', 'bytecode = bytecode yang lulus suite T3',
    tested ? `suite ${tested.passed} pass / ${tested.failed} fail (${tested.at}), hash ${sameCode ? 'sama' : 'BEDA: jalanin npm run test:sim'}` : 'evidence/t3_sim_result.json nggak ada: jalanin npm run test:sim');

  const chainId = await pub.getChainId();
  row(chainId === cfg.chainId ? 'PASS' : 'FAIL', 'RPC chainId == config', `${chainId}`);
  if (chainId !== cfg.chainId) return { ready: false };
  const bn = (await pub.getBlockNumber()) - 3n; // load-balanced RPC nodes lag; pin a block they all have
  const { timestamp: now } = await pub.getBlock({ blockNumber: bn });
  const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args, blockNumber: bn });

  // Roles. Missing ones are simulated with throwaway addresses so everything else can still be checked.
  for (const r of ['agent', 'opexWallet']) row(cfg[r] ? 'PASS' : 'FAIL', `${r} di config`, cfg[r] ?? 'BELUM DIISI (simulasi pakai alamat acak)');
  let from;
  if (cfg.deployer) {
    from = loadAccount(cfg.deployer).address;
    row('PASS', 'deployer di config, key cocok', `${from} (${cfg.deployer.keyVar} di ${cfg.deployer.envFile})`);
  } else {
    from = fresh();
    row('FAIL', 'deployer di config', 'BELUM DIISI (simulasi pakai alamat acak, nonce 0)');
  }
  const agent = cfg.agent ?? fresh();
  const opexWallet = cfg.opexWallet ?? fresh();
  if (cfg.agentKey) {
    let keyAddr = null;
    let err = '';
    try { keyAddr = accountFrom(cfg.agentKey).address; } catch (e) { err = e.message; }
    row(keyAddr && same(keyAddr, cfg.agent) ? 'PASS' : 'FAIL', `agent == alamat key ${cfg.agentKey.keyVar} di ${cfg.agentKey.envFile}`, keyAddr ? `${keyAddr} (key nggak ditampilin)` : err);
  }
  if (cfg.chainId === 8453 && cfg.opexWallet) {
    const clash = opexClashes(cfg, from);
    row(clash.length ? 'FAIL' : 'PASS', 'opexWallet bukan agent, deployer, atau owner (key-nya nggak dipegang VPS)', clash.length ? `sama dengan ${clash.join(', ')}` : cfg.opexWallet);
    for (const r of opexCleanRows(await opexState(pub, cfg, bn))) row(...r);
  }
  const nonce = await pub.getTransactionCount({ address: from, blockNumber: bn });
  const vault = getContractAddress({ from, nonce: BigInt(nonce) });
  row('INFO', 'alamat vault yang diprediksi', `${vault} (nonce deployer ${nonce}, blok ${bn})`);

  // Routes, feeds, B20 policy. The allowlist is immutable, so a wrong entry here cannot be fixed after deploy.
  // Pools come from the pinned factory, never from the router (audit #4); the router must use that same factory.
  const pinned = PINNED_FACTORY[cfg.chainId];
  if (pinned) row(same(cfg.factory, pinned) ? 'PASS' : 'FAIL', 'factory == Aerodrome CL factory yang di-pin', cfg.factory);
  else row('INFO', 'factory tanpa pin buat chain ini (testnet/mock)', cfg.factory);
  const decimals = {};
  for (const t of cfg.tokens) {
    const isB20 = (await pub.getCode({ address: t.token, blockNumber: bn })) === '0xef';
    const pool = await read(cfg.factory, factoryAbi, 'getPool', [cfg.usdc, t.token, t.tickSpacing]);
    row(same(pool, t.pool) ? 'PASS' : 'FAIL', `${t.symbol} pool == factory.getPool(USDC, token, ${t.tickSpacing})`, `${pool}${isB20 ? ', token B20' : ''}`);
    const routerFactory = await read(t.router, routerAbi, 'factory');
    row(same(routerFactory, cfg.factory) ? 'PASS' : 'FAIL', `${t.symbol} router.factory() == factory`, routerFactory);
    const [fd, td, [, answer, , updatedAt]] = await Promise.all([read(t.feed, feedAbi, 'decimals'), read(t.token, erc20Abi, 'decimals'), read(t.feed, feedAbi, 'latestRoundData')]);
    decimals[t.token] = [fd, td];
    const age = now - updatedAt;
    row(answer <= 0n ? 'FAIL' : age > CONSTANTS.MAX_FEED_AGE ? 'WARN' : 'PASS', `${t.symbol} feed`,
      `answer ${answer} (${fd} dec, per token mentah), umur ${(Number(age) / 60).toFixed(1)} menit${age > CONSTANTS.MAX_FEED_AGE ? ': basi sekarang, beli bakal StalePrice' : ''}`);
    if (!isB20) { row('INFO', `${t.symbol} bukan B20`, 'cek policy dilewati'); continue; }
    // policyExists first: isAuthorized answers true even for an unknown id.
    const who = { vault, pool: t.pool, router: t.router };
    const bad = [];
    for (const s of B20_SCOPES) {
      const id = await read(t.token, b20Abi, 'policyId', [keccak256(toBytes(s))]);
      if (!(await read(POLICY_REGISTRY, registryAbi, 'policyExists', [id]))) { bad.push(`${s}: policy ${id} nggak ada`); continue; }
      for (const [k, a] of Object.entries(who)) if (!(await read(POLICY_REGISTRY, registryAbi, 'isAuthorized', [id, a]))) bad.push(`${s}: ${k} ditolak`);
    }
    row(bad.length ? 'FAIL' : 'PASS', `${t.symbol} policy B20 nerima vault, pool, router`, bad.join('; ') || `${B20_SCOPES.length} scope`);
  }

  // One eth_simulateV1 request: prove the USDC slot, deploy + read every getter, then fund, allocate, buy $0.50 per token.
  const { abi, bytecode } = C.Vault;
  const slotOf = (a) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, USDC_BALANCE_SLOT]));
  const probe = fresh();
  const getters = getterList(cfg);
  // allocate is simulated with one real ref (a used EIP-3009 authorization from recent USDC logs), as the agent will
  // send it: the ref's claim storage is most of allocate's gas. No log found -> no refs, and the row says so.
  const used = await pub.getLogs({ address: cfg.usdc, event: authUsedEvent, fromBlock: bn - 300n, toBlock: bn }).catch(() => []);
  const refs = used.length ? [{ authorizer: used[0].args.authorizer, nonce: used[0].args.nonce, amount: 10_000n }] : [];
  const blocks = [
    { stateOverrides: { [cfg.usdc]: { stateDiff: { [slotOf(probe)]: toHex(123_456_789n, { size: 32 }) } } },
      calls: [{ to: cfg.usdc, data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [probe] }) }] },
    { calls: [
      { from, data: encodeDeployData({ abi, bytecode, args: ctorArgs(cfg, agent, opexWallet) }) },
      ...getters.map(([fn, args]) => ({ from, to: vault, data: encodeFunctionData({ abi, functionName: fn, args }) })),
    ] },
    { stateOverrides: { [cfg.usdc]: { stateDiff: { [slotOf(vault)]: toHex(SIM_FUND, { size: 32 }) } } },
      calls: [
        { from: agent, to: vault, data: encodeFunctionData({ abi, functionName: 'allocate', args: [refs] }) },
        ...cfg.tokens.map((t) => ({ from: agent, to: vault, data: encodeFunctionData({ abi, functionName: 'buy', args: [t.token, SIM_BUY] }) })),
      ] },
  ];
  let sim;
  try {
    sim = await pub.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: blocks, validation: false }, toHex(bn)] });
  } catch (e) {
    row('FAIL', 'eth_simulateV1', e.shortMessage ?? e.message);
    return { ready: false };
  }
  const why = (call) => {
    const data = call.error?.data ?? call.returnData;
    try { return decodeErrorResult({ abi, data }).errorName; } catch { return data && data !== '0x' ? data.slice(0, 10) : call.error?.message ?? 'revert tanpa data'; }
  };

  const slotOk = sim[0].calls[0].status === '0x1' && BigInt(sim[0].calls[0].returnData) === 123_456_789n;
  row(slotOk ? 'PASS' : 'FAIL', `harness: slot saldo USDC = ${USDC_BALANCE_SLOT}`, slotOk ? '' : 'override nggak kebaca: simulasi beli di bawah nggak berarti');

  const [deployCall, ...getterCalls] = sim[1].calls;
  const deployBlock = BigInt(sim[1].number);
  const deployGas = BigInt(deployCall.gasUsed);
  row(deployCall.status === '0x1' ? 'PASS' : 'FAIL', 'simulasi deploy', deployCall.status === '0x1' ? `gas ${deployGas}` : `revert ${why(deployCall)}`);
  if (deployCall.status !== '0x1') return { ready: false };
  const got = getterCalls.map((c, i) => (c.status === '0x1' ? decodeFunctionResult({ abi, functionName: getters[i][0], data: c.returnData }) : undefined));
  compareGetters(cfg, got, { owner: from, agent, opexWallet, deployBlock, decimals }, 'simulasi');

  const [allocCall, ...buyCalls] = sim[2].calls;
  row(allocCall.status === '0x1' ? 'PASS' : 'FAIL', `simulasi allocate $${formatUnits(SIM_FUND, 6)} (agent, ${refs.length} ref)`, allocCall.status === '0x1' ? `gas ${BigInt(allocCall.gasUsed)}` : `revert ${why(allocCall)}`);
  for (const [i, t] of cfg.tokens.entries()) {
    const c = buyCalls[i];
    if (c.status !== '0x1') {
      const reason = why(c);
      row(reason === 'StalePrice' ? 'WARN' : 'FAIL', `${t.symbol} simulasi buy $${formatUnits(SIM_BUY, 6)} lewat pool`, `revert ${reason}${reason === 'StalePrice' ? ': rute belum kebukti, ulang pas feed segar' : ''}`);
      continue;
    }
    const ev = c.logs.map((l) => { try { return decodeEventLog({ abi, data: l.data, topics: l.topics }); } catch { return null; } }).find((e) => e?.eventName === 'Purchased');
    const [fd, td] = decimals[t.token];
    const expected = (SIM_BUY * 10n ** BigInt(fd + td)) / (ev.args.clPrice * 10n ** 6n);
    const dev = (Number(ev.args.received - expected) / Number(expected)) * 100;
    row('PASS', `${t.symbol} simulasi buy $${formatUnits(SIM_BUY, 6)} lewat pool`, `received ${ev.args.received} raw vs feed ${expected} (${dev.toFixed(3)}%), gas ${BigInt(c.gasUsed)}`);
  }

  // Gas money for the agent: AGENT_TXS buys at the dearest token's simulated gas, each after one allocate.
  const fees = await pub.estimateFeesPerGas();
  const okBuys = buyCalls.filter((c) => c.status === '0x1').map((c, i) => ({ gas: BigInt(c.gasUsed), token: cfg.tokens[buyCalls.indexOf(c)] }));
  if (allocCall.status === '0x1' && okBuys.length) {
    const top = okBuys.reduce((a, b) => (b.gas > a.gas ? b : a));
    const l1 = (data, gas) => read(GAS_PRICE_ORACLE, oracleAbi, 'getL1Fee', [serializeTransaction({
      chainId: cfg.chainId, type: 'eip1559', to: vault, data, gas, nonce: 1000, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    })]);
    const allocData = encodeFunctionData({ abi, functionName: 'allocate', args: [refs] });
    const buyData = encodeFunctionData({ abi, functionName: 'buy', args: [top.token.token, SIM_BUY] });
    const allocGas = BigInt(allocCall.gasUsed);
    const [l1Alloc, l1Buy] = await Promise.all([l1(allocData, allocGas * 13n / 10n), l1(buyData, top.gas * 13n / 10n)]);
    const block = await pub.getBlock({ blockNumber: bn });
    const paid = (gas, l1fee) => gas * (block.baseFeePerGas + fees.maxPriorityFeePerGas) + l1fee; // what a mined tx costs now
    const perPair = paid(allocGas, l1Alloc) + paid(top.gas, l1Buy);
    const spend = perPair * AGENT_TXS;
    const upfront = (top.gas * 13n / 10n) * fees.maxFeePerGas + l1Buy; // balance a single buy needs to be accepted
    const need = spend * 5n > upfront * 2n ? spend * 5n : upfront * 2n; // x5 for base-fee spikes
    const have = await pub.getBalance({ address: agent, blockNumber: bn });
    row(have >= need ? 'PASS' : 'WARN', `gas agent buat ${AGENT_TXS}x (allocate + buy ${top.token.symbol}, buy termahal)`,
      `allocate ${allocGas} gas, buy ${top.gas} gas, base fee ${formatUnits(block.baseFeePerGas, 9)} gwei + tip ${formatUnits(fees.maxPriorityFeePerGas, 9)}, L1 ${formatEther(l1Alloc + l1Buy)} ETH per pasang | ${AGENT_TXS}x sekarang ${formatEther(spend)} ETH, isi ±${formatEther(need)} ETH (x5) | agent punya ${formatEther(have)}`);
  } else {
    row('WARN', `gas agent buat ${AGENT_TXS}x buy`, 'nggak ada buy yang lolos simulasi, jadi gas buy belum keukur');
  }

  // Gas money for the real deploy.
  const gasPrice = await pub.getGasPrice();
  const need = (deployGas * 13n / 10n) * gasPrice * 2n; // estimate +30%, price x2 headroom
  const have = await pub.getBalance({ address: from });
  if (cfg.deployer) row(have >= need ? 'PASS' : 'FAIL', 'saldo ETH deployer cukup buat deploy', `punya ${formatEther(have)}, butuh ±${formatEther(need)}`);

  const ready = !failed();
  console.log(`\n${ready ? 'SIAP DEPLOY' : 'BELUM SIAP'}: ${rows.filter((r) => r.status === 'FAIL').length} FAIL, ${rows.filter((r) => r.status === 'WARN').length} WARN | nothing was sent`);
  return { ready, from, nonce, vault, args: ctorArgs(cfg, agent, opexWallet), C };
}

// ------------------------------------------------------------------ deploy

async function deploy(cfg, flags) {
  if (!flags.has('--send')) refuse('deploy butuh --send. Mau lihat tanpa ngirim apa pun: node deploy.mjs check <config>');
  if (cfg.chainId === 8453 && !flags.has('--mainnet')) refuse('Base mainnet butuh --mainnet juga (deploy mainnet nunggu gerbang Rabu 12:00 WIB)');
  const rec = recordPath(cfg);
  if (existsSync(rec)) refuse(`${rec} udah ada (vault ${JSON.parse(readFileSync(rec, 'utf8')).address}); nggak deploy ulang. Hapus file itu manual kalau memang mau vault baru.`);
  const res = await check(cfg);
  if (!res.ready) refuse('check belum hijau; nggak ada yang dikirim');

  const account = loadAccount(cfg.deployer);
  const chain = chainOf(cfg);
  const pub = createPublicClient({ chain, transport: http(cfg.rpc) });
  const wallet = createWalletClient({ account, chain, transport: http(cfg.rpc) });
  const pending = await pub.getTransactionCount({ address: account.address, blockTag: 'pending' });
  if (pending !== res.nonce) refuse(`nonce deployer berubah sejak check (${res.nonce} -> ${pending}); jalanin ulang`);

  const { abi, bytecode } = res.C.Vault;
  const hash = await wallet.deployContract({ abi, bytecode, args: res.args, nonce: pending });
  console.log(`SENT deploy tx ${hash}`);
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== 'success') { row('FAIL', 'deploy tx', `status ${receipt.status}`); process.exit(1); }
  if (!same(receipt.contractAddress, res.vault)) { row('FAIL', 'alamat vault == prediksi', `${receipt.contractAddress} vs ${res.vault}`); process.exit(1); }
  row('PASS', 'vault ter-deploy', `${receipt.contractAddress} blok ${receipt.blockNumber}, gas ${receipt.gasUsed}`);

  const deployData = encodeDeployData({ abi, bytecode, args: res.args });
  mkdirSync(`${ROOT}deployments`, { recursive: true });
  writeFileSync(rec, json({
    network: cfg.network, chainId: cfg.chainId, address: getAddress(receipt.contractAddress), deployTx: hash,
    deployBlock: receipt.blockNumber, deployer: account.address, initcodeHash: res.C.initcodeHash, solc: SOLC_VERSION,
    contractIdentifier: VAULT_ID, constructorArgs: `0x${deployData.slice(bytecode.length)}`, config: cfg, at: new Date().toISOString(),
  }) + '\n');
  console.log(`written ${rec}\n`);
  rows.length = 0;
  await verify(cfg);
}

// ------------------------------------------------------------------ verify

async function sourcify(cfg, rec) {
  const status = async () => {
    const r = await fetch(`${SOURCIFY}/v2/contract/${cfg.chainId}/${rec.address}`);
    return r.ok ? r.json() : null;
  };
  let s = await status();
  if (s?.match !== 'exact_match') {
    const r = await fetch(`${SOURCIFY}/v2/verify/${cfg.chainId}/${rec.address}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stdJsonInput: vaultStdJsonInput(), compilerVersion: SOLC_VERSION, contractIdentifier: VAULT_ID, creationTransactionHash: rec.deployTx }),
    });
    const body = await r.json().catch(() => ({}));
    if (r.status === 202) {
      let job;
      for (let i = 0; i < 60; i++) {
        await new Promise((ok) => setTimeout(ok, 3000));
        job = await (await fetch(`${SOURCIFY}/v2/verify/${body.verificationId}`)).json();
        if (job.isJobCompleted) break;
      }
      if (!job?.isJobCompleted) row('FAIL', 'Sourcify job', `belum selesai setelah 3 menit (${body.verificationId})`);
      else if (job.error) row('FAIL', 'Sourcify job', `${job.error.customCode}: ${job.error.message}`);
    } else if (r.status !== 409) {
      row('FAIL', 'Sourcify submit', `HTTP ${r.status} ${body.customCode ?? ''} ${body.message ?? ''}`);
    }
    s = await status();
  }
  row(s?.match === 'exact_match' ? 'PASS' : 'FAIL', 'Sourcify full match (exact_match)',
    `match ${s?.match ?? 'none'}, creation ${s?.creationMatch ?? '-'}, runtime ${s?.runtimeMatch ?? '-'} | https://repo.sourcify.dev/${cfg.chainId}/${rec.address}`);
  return s?.match ?? null;
}

function basescanBundle(cfg, rec, sourcifyMatch) {
  const dir = `${ROOT}deployments/${cfg.network}-basescan`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/Vault.standard-input.json`, JSON.stringify(vaultStdJsonInput(), null, 2) + '\n');
  writeFileSync(`${dir}/constructor-args.txt`, rec.constructorArgs.slice(2) + '\n');
  writeFileSync(`${dir}/FORM.md`, [
    `# Form verifikasi Basescan: Vault ${rec.address} (${cfg.network})`,
    '',
    `Sourcify: ${sourcifyMatch ?? 'belum'} (https://repo.sourcify.dev/${cfg.chainId}/${rec.address})`,
    '',
    `1. Buka ${cfg.explorer}/verifyContract?a=${rec.address}`,
    '2. Compiler Type: Solidity (Standard-Json-Input)',
    `3. Compiler Version: v${SOLC_VERSION}`,
    '4. Open Source License Type: MIT License (MIT)',
    '5. Upload `Vault.standard-input.json` dari folder ini',
    `6. Contract name kalau ditanya: \`${VAULT_ID}\``,
    '7. Constructor arguments kalau nggak kedeteksi otomatis: isi `constructor-args.txt` (hex tanpa 0x)',
    `8. Cek: tab Contract di ${cfg.explorer}/address/${rec.address}#code ada centang hijau`,
    '',
  ].join('\n'));
  row('INFO', 'paket form Basescan', `${dir}/FORM.md`);
}

async function verify(cfg) {
  const path = recordPath(cfg);
  if (!existsSync(path)) refuse(`${path} nggak ada: belum ada deploy buat ${cfg.network}`);
  const rec = JSON.parse(readFileSync(path, 'utf8'));
  const pub = createPublicClient({ chain: chainOf(cfg), transport: http(cfg.rpc) });
  row(json(cfg) === json(rec.config) ? 'PASS' : 'FAIL', 'config sekarang == config waktu deploy', path);
  row(rec.initcodeHash === compileVault().initcodeHash ? 'PASS' : 'FAIL', 'source sekarang == source yang dideploy', rec.initcodeHash);

  const code = await pub.getCode({ address: rec.address });
  row(code && code !== '0x' ? 'PASS' : 'FAIL', 'ada kode di alamat vault', `${rec.address}, ${code ? (code.length - 2) / 2 : 0} byte`);
  const { abi } = compileVault().Vault;
  const got = await Promise.all(getterList(cfg).map(([fn, args]) => pub.readContract({ address: rec.address, abi, functionName: fn, args }).catch(() => undefined)));
  const decimals = {};
  for (const t of cfg.tokens) decimals[t.token] = await Promise.all([pub.readContract({ address: t.feed, abi: feedAbi, functionName: 'decimals' }), pub.readContract({ address: t.token, abi: erc20Abi, functionName: 'decimals' })]);
  compareGetters(cfg, got, { owner: rec.deployer, agent: cfg.agent, opexWallet: cfg.opexWallet, deployBlock: BigInt(rec.deployBlock), decimals }, 'onchain');

  const match = await sourcify(cfg, rec);
  basescanBundle(cfg, rec, match);
  rec.verified = { at: new Date().toISOString(), sourcify: match, getters: !rows.some((r) => r.status === 'FAIL' && r.what.startsWith('onchain')) };
  writeFileSync(path, json(rec) + '\n');
  console.log(`\n${failed() ? 'VERIFY GAGAL' : 'VERIFIED'}: ${rows.filter((r) => r.status === 'FAIL').length} FAIL`);
}

// ------------------------------------------------------------------ main

// Only when run as a script: test/deploy.sim.mjs imports the role rules above.
if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const [cmd, cfgPath, ...rest] = process.argv.slice(2);
  const flags = new Set(rest);
  if (!['check', 'deploy', 'verify'].includes(cmd)) refuse('pakai: node deploy.mjs check|deploy|verify <config.json> [--send] [--mainnet]');
  const cfg = loadConfig(cfgPath);
  console.log(`${cmd} ${cfg.network} (chain ${cfg.chainId}) via ${cfg.rpc}\n`);
  if (cmd === 'check') await check(cfg);
  else if (cmd === 'deploy') await deploy(cfg, flags);
  else await verify(cfg);
  process.exit(failed() ? 1 : 0);
}
