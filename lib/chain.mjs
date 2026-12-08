// lib/chain.mjs: the one chain-reading library for server.mjs (preflight), agent.mjs, the verifier and the tests (D2).
//
// Copied and adapted from lab/p4.mjs, which stays frozen as the P4 proof script (R16): market hours, feed age,
// B20 policy (policyExists first), the Aerodrome route check, the simulated swap and the deviation rule. Limits and
// routes come from the vault's own getters and are cached (they are immutable), never typed in here (flag 8). All
// reads of one request are pinned to one block and batched through Multicall3 (design doc, perf finding 2).
//
// preflight() never throws and never answers GO by default: GO needs every check to have run and passed. A failed
// read gives NO_GO with unavailable: true, so server.mjs can answer 503 instead of a verdict (T5, design doc).
// The verdict is about the market and the route. The vault's own wallet limits (budget, per-token cap, minimum) are
// reported next to it as vault.check, in the vault's error names, and do not change the verdict.
//
// Test seam: ctx.prelude (eth_simulateV1 blockStateCalls) runs every read and the swap after those blocks, so the
// tests can deploy a vault inside a simulation and read it with the same code. Production never sets it.
//
// Keys: readSecret() and loadAccount() read one variable from an env file inside this process. The value is never
// printed, logged, or put into an error message; loadAccount() returns an account, not the key.
import { existsSync, readFileSync } from 'node:fs';
import {
  createPublicClient, http, parseAbi, getAddress, isAddress, encodeFunctionData, decodeFunctionResult,
  encodeAbiParameters, keccak256, toBytes, toHex, toFunctionSelector,
} from 'viem';
import { base, baseSepolia } from 'viem/chains';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const ROOT = new URL('..', import.meta.url).pathname;

export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
export const POLICY_REGISTRY = '0x8453000000000000000000000000000000000002';
const USDC_BALANCE_SLOT = 9n; // FiatToken v2.2 balances; quote() proves the override in the same simulated block
const CHAINS = { 8453: base, 84532: baseSepolia };
// Aerodrome on Base, verified on chain (lab/p4.mjs): Voter -> FactoryRegistry approves the CL factory; a pool's
// gauge reports that Voter. Base Sepolia has no Aerodrome, so the route check there skips these three.
export const AERODROME = {
  8453: {
    voter: '0x16613524e02ad97eDfeF371bC883F2F5d6C480A5',
    factoryRegistry: '0x5C3F18F06CC09CA1910767A34a20F771039E37C0',
    factory: '0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef',
  },
};
const TRANSFER_SCOPES = ['TRANSFER_SENDER_POLICY', 'TRANSFER_RECEIVER_POLICY', 'TRANSFER_EXECUTOR_POLICY'];
const POLICY_TYPES = ['BLOCKLIST', 'ALLOWLIST', 'UNION', 'INTERSECT'];

const VAULT_ERRORS = ['NotOwner', 'NotAllowed', 'Blackout', 'StalePrice', 'ExceedsBudget', 'CapExceeded', 'BelowMinimum',
  'Deviation', 'AlreadyClaimed', 'UnusedAuthorization', 'ClaimExceedsInflow', 'Reentrancy', 'BadConfig'];
const ERROR_BY_SELECTOR = Object.fromEntries(VAULT_ERRORS.map((n) => [toFunctionSelector(`${n}()`), n]));

// Only what this library reads. test/chain.sim.mjs checks every entry against the compiled Vault ABI.
export const vaultAbi = parseAbi([
  'function usdc() view returns (address)', 'function clFactory() view returns (address)', 'function owner() view returns (address)',
  'function agent() view returns (address)', 'function opexWallet() view returns (address)', 'function deployBlock() view returns (uint256)',
  'function tokens() view returns (address[])',
  'function routes(address) view returns (address feed, address router, address pool, int24 tickSpacing, uint8 feedDecimals, uint8 tokenDecimals)',
  'function MAX_FEED_AGE() view returns (uint256)', 'function DEVIATION_BPS() view returns (uint256)', 'function MIN_BUY() view returns (uint256)',
  'function CAP_BPS() view returns (uint256)', 'function blackoutUntil(address) view returns (uint256)',
  'function check(address token, uint256 usdIn) view returns (bytes4 reason)',
]);
const erc20Abi = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
const b20Abi = parseAbi([
  'function uiMultiplier() view returns (uint256)', 'function newUIMultiplier() view returns (uint256)',
  'function effectiveAt() view returns (uint256)', 'function policyId(bytes32) view returns (uint64)',
]);
const feedAbi = parseAbi(['function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)']);
const registryAbi = parseAbi(['function policyExists(uint64) view returns (bool)', 'function isAuthorized(uint64,address) view returns (bool)']);
const aeroAbi = parseAbi([
  'function isPoolFactoryApproved(address) view returns (bool)', 'function factory() view returns (address)', 'function gauge() view returns (address)',
  'function voter() view returns (address)', 'function token0() view returns (address)', 'function token1() view returns (address)',
  'function tickSpacing() view returns (int24)', 'function getPool(address,address,int24) view returns (address)',
]);
const routerAbi = parseAbi([
  'struct ExactInputSingleParams { address tokenIn; address tokenOut; int24 tickSpacing; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)',
]);
const multicallAbi = parseAbi(['function getCurrentBlockTimestamp() view returns (uint256)']);

const same = (a, b) => typeof a === 'string' && typeof b === 'string' && isAddress(a) && isAddress(b) && getAddress(a) === getAddress(b);

/** A read failed: the RPC is down, or a required call reverted. preflight turns it into NO_GO + unavailable. */
export class ChainError extends Error {}
const rpcError = (e) => (e instanceof ChainError ? e : new ChainError(`RPC: ${e.shortMessage ?? e.message}`));

// ------------------------------------------------------------------ clients, keys

export function client(rpc, chainId) {
  const chain = CHAINS[chainId];
  if (!chain) throw new Error(`chain ${chainId} nggak didukung`);
  return createPublicClient({ chain, transport: http(rpc, { retryCount: 1, timeout: 15_000 }) });
}

/** ctx for one request. block is pinned on first use (head - 3: load-balanced public nodes lag a block or two). */
export function context(pub, extra = {}) {
  return { pub, chainId: pub.chain.id, ...extra };
}

const chainChecked = new WeakSet();

// From lab/p4.mjs: refuse an RPC that serves another chain. Checked once per client, then the block is pinned.
async function pinned(ctx) {
  try {
    if (!chainChecked.has(ctx.pub)) {
      const id = await ctx.pub.getChainId();
      if (id !== ctx.chainId) throw new ChainError(`RPC serves chain ${id}, not ${ctx.chainId}`);
      chainChecked.add(ctx.pub);
    }
    if (ctx.block === undefined) ctx.block = (await ctx.pub.getBlockNumber()) - 3n;
  } catch (e) {
    throw rpcError(e);
  }
  return ctx.block;
}

/**
 * One variable from an env file (relative to the project root unless absolute), read inside this process.
 * The value is returned to the caller only: never printed, logged, or put into an error message. Surrounding
 * quotes are dropped and a quoted "\\n" becomes a newline (PEM keys stored on one line).
 */
export function readSecret({ envFile, name }) {
  const path = envFile.startsWith('/') ? envFile : `${ROOT}${envFile}`;
  if (!existsSync(path)) throw new Error(`${envFile} nggak ada`);
  const line = readFileSync(path, 'utf8').split('\n').find((l) => l.startsWith(`${name}=`));
  if (!line) throw new Error(`${name} nggak ada di ${envFile}`);
  let value = line.slice(name.length + 1).trim();
  if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1);
  if (value.includes('-----BEGIN')) value = value.replaceAll('\\n', '\n');
  if (!value) throw new Error(`${name} di ${envFile} kosong`);
  return value;
}

/**
 * The account for `keyVar` in `envFile`. The key stays inside this function: errors never contain it, and the
 * returned viem account does not expose it.
 */
export function loadAccount({ envFile, keyVar, address }) {
  const key = readSecret({ envFile, name: keyVar });
  let account;
  try {
    account = privateKeyToAccount(key);
  } catch {
    throw new Error(`${keyVar} di ${envFile} bukan private key yang valid`); // the library message could echo the value
  }
  if (address !== undefined && !same(account.address, address)) throw new Error(`${keyVar} bukan key buat ${address}`);
  return account;
}

// ------------------------------------------------------------------ reads (one block, Multicall3; or after ctx.prelude)

async function simulate(ctx, blocks) {
  const block = await pinned(ctx);
  const out = await ctx.pub.request({
    method: 'eth_simulateV1',
    params: [{ blockStateCalls: [...(ctx.prelude ?? []), ...blocks], validation: false }, toHex(block)],
  });
  return out.slice(ctx.prelude?.length ?? 0);
}

/**
 * reads: [{ address, abi, functionName, args, optional }]. Returns { timestamp, values } where timestamp is the
 * block.timestamp the reads ran at (the vault's own clock). A failed optional read is undefined; a failed
 * required read, or any RPC failure, throws ChainError.
 */
async function readMany(ctx, reads) {
  const all = [{ address: MULTICALL3, abi: multicallAbi, functionName: 'getCurrentBlockTimestamp' }, ...reads];
  let out;
  try {
    if (!ctx.prelude) {
      const res = await ctx.pub.multicall({ contracts: all, allowFailure: true, blockNumber: await pinned(ctx), multicallAddress: MULTICALL3 });
      out = res.map((r) => (r.status === 'success' ? { ok: true, value: r.result } : { ok: false }));
    } else {
      const [blk] = await simulate(ctx, [{ calls: all.map((r) => ({ to: r.address, data: encodeFunctionData(r) })) }]);
      out = blk.calls.map((c, i) => (c.status === '0x1' ? { ok: true, value: decodeFunctionResult({ abi: all[i].abi, functionName: all[i].functionName, data: c.returnData }) } : { ok: false }));
    }
  } catch (e) {
    throw rpcError(e);
  }
  const [ts, ...rest] = out;
  if (!ts?.ok) throw new ChainError('block timestamp unreadable');
  rest.forEach((r, i) => {
    if (!r.ok && !reads[i].optional) throw new ChainError(`${reads[i].functionName} on ${reads[i].address} reverted`);
  });
  return { timestamp: ts.value, values: rest.map((r) => (r.ok ? r.value : undefined)) };
}

async function codeAt(ctx, address) {
  try {
    return (await ctx.pub.getCode({ address, blockNumber: await pinned(ctx) })) ?? '0x';
  } catch (e) {
    throw rpcError(e);
  }
}

// ------------------------------------------------------------------ vault parameters (immutable, cached)

const paramsCache = new Map();

/** Everything the vault fixed at deploy: roles, limits, allowlist routes. Read once per process and vault. */
export async function vaultParams(ctx, vault) {
  if (!isAddress(vault)) throw new ChainError(`vault ${vault} bukan alamat`);
  // Live: cached per process (the values are immutable). Inside a simulation only under an explicit ctx.preludeId,
  // since two preludes can put different vaults at the same address.
  const key = ctx.prelude ? (ctx.preludeId === undefined ? null : `${ctx.chainId}:${getAddress(vault)}:sim:${ctx.preludeId}`) : `${ctx.chainId}:${getAddress(vault)}:live`;
  if (key && paramsCache.has(key)) return paramsCache.get(key);
  const names = ['usdc', 'clFactory', 'owner', 'agent', 'opexWallet', 'deployBlock', 'tokens', 'MAX_FEED_AGE', 'DEVIATION_BPS', 'MIN_BUY', 'CAP_BPS'];
  const v = (functionName, args = []) => ({ address: vault, abi: vaultAbi, functionName, args });
  const { values } = await readMany(ctx, names.map((n) => v(n)));
  const p = Object.fromEntries(names.map((n, i) => [n, values[i]]));
  const { values: rs } = p.tokens.length ? await readMany(ctx, p.tokens.map((t) => v('routes', [t]))) : { values: [] };
  const routes = p.tokens.map((token, i) => {
    const [feed, router, pool, tickSpacing, feedDecimals, tokenDecimals] = rs[i];
    return Object.freeze({ token: getAddress(token), feed, router, pool, tickSpacing, feedDecimals, tokenDecimals });
  });
  const params = Object.freeze({
    address: getAddress(vault), usdc: p.usdc, clFactory: p.clFactory, owner: p.owner, agent: p.agent, opexWallet: p.opexWallet,
    deployBlock: p.deployBlock, routes: Object.freeze(routes),
    limits: Object.freeze({ maxFeedAge: p.MAX_FEED_AGE, deviationBps: p.DEVIATION_BPS, minBuy: p.MIN_BUY, capBps: p.CAP_BPS }),
  });
  if (key) paramsCache.set(key, params); // only successful reads are cached
  return params;
}

// ------------------------------------------------------------------ pure rules (the vault's own math)

/** US regular session, America/New_York, with the NYSE closures left in 2026. From lab/p4.mjs. */
export function marketStatus(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(now).map((x) => [x.type, x.value]));
  const ymd = `${p.year}-${p.month}-${p.day}`;
  const min = Number(p.hour) * 60 + Number(p.minute);
  const holidays = new Set(['2026-11-26', '2026-12-25']);
  const earlyClose = new Set(['2026-11-27', '2026-12-24']);
  const close = earlyClose.has(ymd) ? 13 * 60 : 16 * 60;
  const open = !['Sat', 'Sun'].includes(p.weekday) && !holidays.has(ymd) && min >= 9 * 60 + 30 && min < close;
  return { open, newYork: `${ymd} ${p.weekday} ${p.hour}:${p.minute}`, session: `09:30-${close === 780 ? '13:00' : '16:00'} ET` };
}

/** Vault _check StalePrice, same order: answer <= 0, updatedAt in the future, older than maxAge. */
export function feedVerdict(answer, updatedAt, now, maxAge) {
  if (answer <= 0n) return { ok: false, detail: `answer ${answer} <= 0` };
  if (updatedAt > now) return { ok: false, detail: `updatedAt ${updatedAt} is after block time ${now}` };
  if (now - updatedAt > maxAge) return { ok: false, detail: `age ${now - updatedAt}s > ${maxAge}s` };
  return { ok: true, detail: `age ${now - updatedAt}s <= ${maxAge}s` };
}

/** Raw tokens the feed says usdIn buys (vault buy(): never times the UI multiplier). */
export function expectedOut(usdIn, answer, feedDecimals, tokenDecimals) {
  return (usdIn * 10n ** BigInt(feedDecimals + tokenDecimals)) / (answer * 10n ** 6n);
}

/** Vault buy(): received must lie within ±bps of expected, both bounds inclusive. */
export function deviationVerdict(received, expected, bps) {
  const ok = received * 10_000n >= expected * (10_000n - bps) && received * 10_000n <= expected * (10_000n + bps);
  return { ok, deviationBps: expected === 0n ? null : Number(((received - expected) * 10_000n) / expected) };
}

// ------------------------------------------------------------------ chain checks

/**
 * The route the vault swaps through: pool from the vault's clFactory, router on that factory, Aerodrome-approved.
 * A MockRouter route (suite, Base Sepolia) is not a CL pool and fails the pool checks, so preflight there is NO_GO ROUTE.
 */
export async function routeCheck(ctx, params, route) {
  const aero = AERODROME[ctx.chainId];
  const r = (address, functionName, args = [], optional = false) => ({ address, abi: aeroAbi, functionName, args, optional });
  const reads = [
    r(route.router, 'factory'), r(route.pool, 'factory', [], true), r(route.pool, 'token0', [], true), r(route.pool, 'token1', [], true),
    r(route.pool, 'tickSpacing', [], true), r(params.clFactory, 'getPool', [params.usdc, route.token, route.tickSpacing]),
    ...(aero ? [r(aero.factoryRegistry, 'isPoolFactoryApproved', [params.clFactory]), r(route.pool, 'gauge', [], true)] : []),
  ];
  const { values: [routerFactory, poolFactory, token0, token1, tickSpacing, listed, approved, gauge] } = await readMany(ctx, reads);
  const problems = [];
  if (!same(routerFactory, params.clFactory)) problems.push(`router.factory() ${routerFactory} != clFactory`);
  if (!same(listed, route.pool)) problems.push(`clFactory.getPool() ${listed} != pool`);
  if (!same(poolFactory, params.clFactory)) problems.push(`pool.factory() ${poolFactory ?? 'unreadable'} != clFactory`);
  const pair = [token0, token1].filter(Boolean).map((a) => getAddress(a)).sort().join();
  if (pair !== [params.usdc, route.token].map((a) => getAddress(a)).sort().join()) problems.push('pool tokens are not USDC + token');
  if (tickSpacing !== route.tickSpacing) problems.push(`pool tickSpacing ${tickSpacing ?? 'unreadable'} != ${route.tickSpacing}`);
  if (aero) {
    if (!same(params.clFactory, aero.factory)) problems.push('clFactory is not the Aerodrome CL factory');
    if (approved !== true) problems.push('clFactory not approved by the Aerodrome FactoryRegistry');
    const voter = gauge && !same(gauge, '0x0000000000000000000000000000000000000000')
      ? (await readMany(ctx, [r(gauge, 'voter', [], true)])).values[0] : undefined;
    if (!same(voter, aero.voter)) problems.push('pool gauge does not report the Aerodrome Voter');
  }
  return { ok: problems.length === 0, problems };
}

/** B20 transfer policies for the swap: pool may send and execute, recipient may receive. Non-B20 tokens: n/a. */
export async function policyCheck(ctx, token, { pool, recipient }) {
  if ((await codeAt(ctx, token)) !== '0xef') return { ok: true, b20: false, detail: 'not a B20 token: no transfer policy' };
  const { values: ids } = await readMany(ctx, TRANSFER_SCOPES.map((s) => ({ address: token, abi: b20Abi, functionName: 'policyId', args: [keccak256(toBytes(s))] })));
  const [sender, receiver, executor] = ids;
  const reg = (functionName, args) => ({ address: POLICY_REGISTRY, abi: registryAbi, functionName, args });
  // isAuthorized never reverts and answers for unknown ids too, so it only counts when policyExists is true.
  const { values } = await readMany(ctx, [
    ...ids.map((id) => reg('policyExists', [id])),
    reg('isAuthorized', [sender, pool]), reg('isAuthorized', [executor, pool]), reg('isAuthorized', [receiver, recipient]),
  ]);
  const [eS, eR, eE, poolSends, poolExecutes, recipientReceives] = values;
  const scopes = Object.fromEntries(TRANSFER_SCOPES.map((s, i) => [s, { policyId: ids[i], exists: values[i], type: POLICY_TYPES[Number((ids[i] >> 56n) & 0x7fn)] ?? 'MALFORMED' }]));
  const problems = [];
  TRANSFER_SCOPES.forEach((s, i) => { if (values[i] !== true) problems.push(`${s} policy ${ids[i]} does not exist`); });
  if (eS && poolSends !== true) problems.push('pool may not send the token');
  if (eE && poolExecutes !== true) problems.push('pool may not execute transfers');
  if (eR && recipientReceives !== true) problems.push(`recipient ${recipient} may not receive the token`);
  return { ok: problems.length === 0, b20: true, scopes, problems };
}

/**
 * Swap usdIn of USDC through the vault's route in a simulation, as a fresh address whose USDC balance is overridden
 * (FiatToken balance slot 9, from lab/p4.mjs). The override is proven in the same block: balanceOf(probe) must read
 * back usdIn, otherwise the layout changed and the quote would mean nothing.
 */
export async function quote(ctx, params, route, usdIn) {
  const slotOf = (a) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, USDC_BALANCE_SLOT]));
  const probe = privateKeyToAccount(generatePrivateKey()).address;
  const swap = {
    tokenIn: params.usdc, tokenOut: route.token, tickSpacing: route.tickSpacing, recipient: probe,
    deadline: 2n ** 40n, amountIn: usdIn, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
  };
  let blk;
  try {
    [blk] = await simulate(ctx, [{
      stateOverrides: { [params.usdc]: { stateDiff: { [slotOf(probe)]: toHex(usdIn, { size: 32 }) } } },
      calls: [
        { from: probe, to: params.usdc, data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [probe] }) },
        { from: probe, to: params.usdc, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [route.router, usdIn] }) },
        { from: probe, to: route.router, data: encodeFunctionData({ abi: routerAbi, functionName: 'exactInputSingle', args: [swap] }) },
      ],
    }]);
  } catch (e) {
    throw rpcError(e);
  }
  const [bal, ap, sw] = blk.calls;
  if (bal.status !== '0x1' || BigInt(bal.returnData) !== usdIn) throw new ChainError('USDC balance override did not take (storage layout changed); cannot simulate the swap');
  if (ap.status !== '0x1' || sw.status !== '0x1') {
    return { ok: false, reverted: true, detail: `simulated swap reverted (${(sw.error?.message ?? ap.error?.message ?? 'no reason').slice(0, 120)})` };
  }
  const amountOut = decodeFunctionResult({ abi: routerAbi, functionName: 'exactInputSingle', data: sw.returnData });
  return { ok: true, amountOut, gasUsed: BigInt(sw.gasUsed) };
}

// ------------------------------------------------------------------ preflight

const REQUIRED = ['market', 'feed', 'blackout', 'route', 'policy', 'quote'];

/**
 * GO / NO_GO for buying `usdIn` (USDC, 6 decimals) of `token` through the vault's route, with the vault's limits.
 * Vault-wallet limits (budget, per-token cap, minimum) are reported in vault.check, not in the verdict: they
 * depend on the vault's balance, not on the market. Never throws.
 */
export async function preflight(ctx, { vault, token, usdIn, recipient, now = new Date() }) {
  const out = { verdict: 'NO_GO', reasons: [], flags: [], checks: {}, source: { chainId: ctx.chainId } };
  const reason = (code, detail) => out.reasons.push({ code, detail });
  try {
    if (typeof usdIn !== 'bigint' || usdIn <= 0n || !isAddress(token ?? '')) {
      reason('BAD_INPUT', 'token must be an address and usdIn a positive amount in USDC units');
      return out;
    }
    const params = await vaultParams(ctx, vault);
    out.vault = { address: params.address, limits: params.limits };
    const route = params.routes.find((r) => same(r.token, token));
    if (!route) {
      reason('NOT_ALLOWED', `${token} is not on the vault allowlist`);
      return out;
    }
    const to = recipient ?? params.address;
    const { timestamp, values: [round, blackoutUntil, checkSel, uiMultiplier, newUIMultiplier, effectiveAt] } = await readMany(ctx, [
      { address: route.feed, abi: feedAbi, functionName: 'latestRoundData' },
      { address: params.address, abi: vaultAbi, functionName: 'blackoutUntil', args: [route.token] },
      { address: params.address, abi: vaultAbi, functionName: 'check', args: [route.token, usdIn] },
      { address: route.token, abi: b20Abi, functionName: 'uiMultiplier', optional: true },
      { address: route.token, abi: b20Abi, functionName: 'newUIMultiplier', optional: true },
      { address: route.token, abi: b20Abi, functionName: 'effectiveAt', optional: true },
    ]);
    out.source = { chainId: ctx.chainId, block: ctx.block, blockTime: timestamp };
    const [, answer, , updatedAt] = round;
    out.vault.check = checkSel === '0x00000000' ? 'OK' : ERROR_BY_SELECTOR[checkSel] ?? checkSel;

    const market = marketStatus(now);
    out.checks.market = { ok: market.open, ...market };
    out.checks.feed = { ...feedVerdict(answer, updatedAt, timestamp, params.limits.maxFeedAge), answer, updatedAt };
    out.checks.blackout = { ok: !(timestamp < blackoutUntil), until: blackoutUntil };

    const [rt, pol, q] = await Promise.all([
      routeCheck(ctx, params, route),
      policyCheck(ctx, route.token, { pool: route.pool, recipient: to }),
      answer > 0n ? quote(ctx, params, route, usdIn) : Promise.resolve({ ok: false, skipped: true, detail: 'not run: no usable feed answer to compare with' }),
    ]);
    out.checks.route = rt;
    out.checks.policy = pol;
    if (q.ok) {
      const expected = expectedOut(usdIn, answer, route.feedDecimals, route.tokenDecimals);
      const dev = deviationVerdict(q.amountOut, expected, params.limits.deviationBps);
      out.checks.quote = { ok: dev.ok, amountOut: q.amountOut, expected, deviationBps: dev.deviationBps, maxDeviationBps: params.limits.deviationBps };
    } else {
      out.checks.quote = q;
    }

    out.valuation = {
      answerPerRawToken: answer, feedDecimals: route.feedDecimals, uiMultiplier: uiMultiplier ?? null,
      pricePerShare: uiMultiplier ? (answer * 10n ** 18n) / uiMultiplier : null,
    };
    if (uiMultiplier !== undefined && newUIMultiplier !== undefined && effectiveAt !== undefined
      && (newUIMultiplier !== uiMultiplier || effectiveAt > timestamp)) {
      out.flags.push({ code: 'MULTIPLIER_SCHEDULED', newUIMultiplier, effectiveAt });
    }

    if (!out.checks.market.ok) reason('MARKET_CLOSED', `${market.newYork} New York, session ${market.session}`);
    if (!out.checks.feed.ok) reason('FEED_STALE', out.checks.feed.detail);
    if (!out.checks.blackout.ok) reason('BLACKOUT', `owner blackout until ${blackoutUntil}`);
    if (!rt.ok) reason('ROUTE', rt.problems.join('; '));
    if (!pol.ok) reason('POLICY', pol.problems.join('; '));
    // A skipped quote adds no reason of its own (FEED_STALE already says why); it still keeps the verdict NO_GO.
    if (q.reverted) reason('SWAP_REVERTS', q.detail);
    else if (!q.skipped && !out.checks.quote.ok) reason('DEVIATION', out.checks.quote.deviationBps === undefined ? out.checks.quote.detail : `${out.checks.quote.deviationBps} bps vs feed, max ±${params.limits.deviationBps}`);

    // GO only when every required check ran and said ok === true.
    out.verdict = REQUIRED.every((k) => out.checks[k]?.ok === true) && out.reasons.length === 0 ? 'GO' : 'NO_GO';
  } catch (e) {
    out.verdict = 'NO_GO';
    out.unavailable = true;
    out.reasons = [{ code: 'DATA_UNAVAILABLE', detail: e instanceof ChainError ? e.message : `internal: ${e.message}` }];
  }
  return out;
}

/** JSON with bigints as decimal strings (for responses and evidence files). */
export const toJson = (v, space) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x), space);
