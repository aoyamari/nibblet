// lib/chain.mjs: the one chain-reading library for server.mjs (preflight), agent.mjs, the verifier and the tests (D2).
//
// Copied and adapted from lab/p4.mjs, which stays frozen as the P4 proof script (R16). Limits and routes come from
// the vault's own getters (validated, then cached: they are immutable), never typed in here (flag 8). Every read of
// one request runs at one pinned block (head - 3, or the caller's block), through Multicall3 or one eth_simulateV1.
//
// preflight() has two verdicts (Hermes chain review #1, #2). Since Paket 3 the top-level `verdict` is the buyer's, the
// market's only; the vault's own buy is a separate agentVerdict, and agent.mjs buys only when BOTH are GO (buyVerdict).
//   verdict (= marketVerdict, kept as an alias)   US market hours (NYSE calendar, block time), feed age with a 60 s
//                      margin, owner blackout, canonical Aerodrome route, B20 policy + simulated transfers, a probe
//                      swap vs the feed; reasons = these only. A NO_GO also carries the retry hints below.
//   agentVerdict { verdict, reasons, needsInflow } (verdict = executableVerdict, kept as an alias)   vault.buy(token,
//                      usdIn) simulated from the vault's agent at the same block: it must not revert, the vault's USDC
//                      must drop by exactly usdIn, its token balance must rise by at least the amount buy() returns
//                      (> 0), Purchased must be emitted, and gas + 25% must fit the limit. Budget, per-token cap and
//                      minimum are whatever the vault says by reverting; nothing here recomputes them. needsInflow =
//                      the vault's budget or cap blocks it. This is the vault's wallet, not the buyer's.
// The vault itself does not check market hours, and no on-chain oracle is added for them (Hermes #13): only this
// preflight looks at the calendar, so market hours stay advisory for anyone calling buy() directly.
//
// preflight() never throws and never answers GO by default. A failed or malformed read, a block more than 60 s
// behind the wall clock, or vault limits out of range give NO_GO with unavailable: true (server.mjs answers 503).
// Public output carries stable codes only; the redacted internal detail is a non-enumerable `internal` property,
// so it never reaches JSON. RPC URLs are cut to scheme://host:port wherever text leaves this module (Hermes #15, #16).
//
// Extra fields for the buyer, both from reads the preflight already makes (no extra RPC):
//   retryAfterSec + retryAdvice   on a market NO_GO only, ADVISORY: the largest wait over the reasons time can fix
//                                 (RETRY_AFTER, nextMarketOpen from the block time; null without one).
//   premium                       the probe swap vs the NAV feed: price per UI share on each side, premiumBps (+ = DEX
//                                 dearer), the premium per share and for the whole order (premiumOf). null without a fill.
//
// Test seam: ctx.prelude (eth_simulateV1 blockStateCalls) runs every read, the probe swap and the buy after those
// blocks, so the tests can deploy a vault inside a simulation. In production only agent.mjs --dry-run sets it, to
// judge each planned buy after the allocate and buys it would have sent before (nothing is sent in that mode).
//
// Keys: readSecret() and loadAccount() read one variable from an env file inside this process. The value is never
// printed, logged, or put into an error message; loadAccount() returns an account, not the key.
import { existsSync, readFileSync } from 'node:fs';
import {
  createPublicClient, http, parseAbi, getAddress, isAddress, encodeFunctionData, decodeFunctionResult,
  encodeAbiParameters, keccak256, toBytes, toHex, toFunctionSelector, parseEventLogs,
} from 'viem';
import { base, baseSepolia } from 'viem/chains';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const ROOT = new URL('..', import.meta.url).pathname;

export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
export const POLICY_REGISTRY = '0x8453000000000000000000000000000000000002';
const USDC_BALANCE_SLOT = 9n; // FiatToken v2.2 balances; every override is proven in the same simulated block
const CHAINS = { 8453: base, 84532: baseSepolia };
// Canonical Aerodrome on Base, verified on chain (lab/p4.mjs, deploy.mjs): Voter -> FactoryRegistry approves the CL
// factory; the router's factory() is that factory. A chain without an entry has no canonical route (fail-closed).
export const AERODROME = {
  8453: {
    voter: '0x16613524e02ad97eDfeF371bC883F2F5d6C480A5',
    factoryRegistry: '0x5C3F18F06CC09CA1910767A34a20F771039E37C0',
    factory: '0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef',
    router: '0x698Cb2b6dd822994581fEa6eA4Fc755d1363A92F',
  },
};
export const MAX_BLOCK_LAG = 60n; // seconds the pinned block may trail the wall clock (Hermes #5)
export const FEED_MARGIN = 60n; // preflight wants the feed this much younger than the vault's MAX_FEED_AGE (#5)
export const GAS = { limit: 600_000n, bufferBps: 12_500n }; // simulated buy gas x 1.25 must fit (#11)

// NYSE full closures and 13:00 ET early closes, from NYSE's published 2026-2028 calendar. Any other year is closed
// (fail-closed): add the year here before trading in it (Hermes #4).
export const NYSE = {
  2026: {
    holidays: ['2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25'],
    early: ['2026-11-27', '2026-12-24'],
  },
  2027: {
    holidays: ['2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24'],
    early: ['2027-11-26'],
  },
};

const TRANSFER_SCOPES = ['TRANSFER_SENDER_POLICY', 'TRANSFER_RECEIVER_POLICY', 'TRANSFER_EXECUTOR_POLICY'];
const POLICY_TYPES = ['BLOCKLIST', 'ALLOWLIST', 'UNION', 'INTERSECT'];
export const VAULT_ERRORS = ['NotOwner', 'NotAllowed', 'Blackout', 'StalePrice', 'ExceedsBudget', 'CapExceeded', 'BelowMinimum',
  'Deviation', 'AlreadyClaimed', 'UnusedAuthorization', 'ClaimExceedsInflow', 'Reentrancy', 'ZeroAmount', 'BadConfig'];
const ERROR_BY_SELECTOR = Object.fromEntries(VAULT_ERRORS.map((n) => [toFunctionSelector(`${n}()`), n]));

// Only what this library uses. test/chain.sim.mjs checks every entry against the compiled Vault ABI.
export const vaultAbi = parseAbi([
  'function usdc() view returns (address)', 'function clFactory() view returns (address)', 'function owner() view returns (address)',
  'function agent() view returns (address)', 'function opexWallet() view returns (address)', 'function deployBlock() view returns (uint256)',
  'function tokens() view returns (address[])',
  'function routes(address) view returns (address feed, address router, address pool, int24 tickSpacing, uint8 feedDecimals, uint8 tokenDecimals)',
  'function MAX_FEED_AGE() view returns (uint256)', 'function DEVIATION_BPS() view returns (uint256)', 'function MIN_BUY() view returns (uint256)',
  'function CAP_BPS() view returns (uint256)', 'function blackoutUntil(address) view returns (uint256)',
  'function buy(address token, uint256 usdIn) returns (uint256 received)',
  'event Purchased(address indexed token, uint256 multiplier, uint256 clPrice, uint256 usdIn, uint256 received, uint256 spentFrom, uint256 spentTo)',
]);
const erc20Abi = parseAbi([
  'function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)',
  'function transfer(address,uint256) returns (bool)', 'function decimals() view returns (uint8)',
  'function paused() view returns (bool)', 'function isBlacklisted(address) view returns (bool)',
]);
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
const ZERO = '0x0000000000000000000000000000000000000000';

const same = (a, b) => typeof a === 'string' && typeof b === 'string' && isAddress(a) && isAddress(b) && getAddress(a) === getAddress(b);

// ------------------------------------------------------------------ redaction, errors

// Every URL in text becomes [url], host included: RPC keys live in paths and query strings (Hermes #15) and, at
// some providers, in the host name itself (https://<key>.provider.example/; Hermes server #6). Also cut: a host or
// IPv4 with a port or path but no scheme ("rpc.example.org/v2/KEY"), and the host of every RPC URL given to client(),
// wherever it appears ("getaddrinfo ENOTFOUND <key>.provider.example"). A bare dotted name ("server.mjs") is kept.
const SECRET_HOSTS = new Set();
const URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>()[\]{},]+/gi;
const BARE_RE = /\b(?:(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*|(?:\d{1,3}\.){3}\d{1,3})(?::\d{1,5})?\/[^\s"'`<>()[\]{},]*|\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/gi;
const escapeRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function redact(text) {
  let s = String(text ?? '').replace(URL_RE, '[url]');
  for (const h of SECRET_HOSTS) s = s.replace(new RegExp(escapeRe(h), 'gi'), '[rpc-host]');
  return s.replace(BARE_RE, '[url]');
}

/** Remember an RPC URL's host for redact(); a URL given without a scheme is read as https. */
function rememberHost(rpc) {
  for (const u of [rpc, `https://${rpc}`]) {
    try {
      const { hostname } = new URL(u);
      if (hostname) {
        SECRET_HOSTS.add(hostname.toLowerCase());
        return;
      }
    } catch { /* try the next form */ }
  }
}

/** A read could not be trusted. `code` is public and stable; the message is redacted detail for logs only. */
export class ChainError extends Error {
  constructor(code, detail = code) {
    super(redact(detail).slice(0, 600)); // redact first: a cut URL could hide its own key from the pattern
    this.name = 'ChainError';
    this.code = code;
  }
}
// The full library message (it names the URL, so it goes through redact) is kept for operator logs only.
const rpcError = (e) => (e instanceof ChainError ? e : new ChainError('DATA_UNAVAILABLE', `RPC: ${e?.message ?? e}`));

// ------------------------------------------------------------------ clients, keys

export function client(rpc, chainId) {
  rememberHost(String(rpc));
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
      if (id !== ctx.chainId) throw new ChainError('WRONG_CHAIN', `RPC serves chain ${id}, not ${ctx.chainId}`);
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

/** eth_simulateV1 of `blocks` after ctx.prelude at the pinned block; returns those blocks' results (agent.mjs: allocate). */
export async function simulate(ctx, blocks) {
  const block = await pinned(ctx);
  let out;
  try {
    out = await ctx.pub.request({
      method: 'eth_simulateV1',
      params: [{ blockStateCalls: [...(ctx.prelude ?? []), ...blocks], validation: false }, toHex(block)],
    });
  } catch (e) {
    throw rpcError(e);
  }
  const want = (ctx.prelude?.length ?? 0) + blocks.length;
  if (!Array.isArray(out) || out.length !== want) throw new ChainError('DATA_UNAVAILABLE', `eth_simulateV1 returned ${out?.length} blocks, want ${want}`);
  const mine = out.slice(ctx.prelude?.length ?? 0);
  mine.forEach((b, i) => {
    if (!Array.isArray(b?.calls) || b.calls.length !== blocks[i].calls.length) throw new ChainError('DATA_UNAVAILABLE', 'eth_simulateV1 call count mismatch');
  });
  return mine;
}

// Result shapes (Hermes #6): a value of the wrong shape counts as a failed read.
const TYPES = {
  address: (v) => typeof v === 'string' && isAddress(v),
  uint: (v) => typeof v === 'bigint' && v >= 0n,
  bool: (v) => typeof v === 'boolean',
  small: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 255,
  int24: (v) => typeof v === 'number' && Number.isInteger(v),
  'address[]': (v) => Array.isArray(v) && v.every((a) => typeof a === 'string' && isAddress(a)),
  round: (v) => Array.isArray(v) && v.length === 5 && v.every((x) => typeof x === 'bigint'),
  route: (v) => Array.isArray(v) && v.length === 6 && [0, 1, 2].every((i) => typeof v[i] === 'string' && isAddress(v[i]))
    && TYPES.int24(v[3]) && TYPES.small(v[4]) && TYPES.small(v[5]),
};

/**
 * reads: [{ address, abi, functionName, args, type, optional }]. Returns { timestamp, values }: timestamp is the
 * block.timestamp the reads ran at (the vault's own clock). A failed or wrongly shaped optional read is undefined;
 * a failed or wrongly shaped required read, a short result, or any RPC failure throws ChainError.
 */
export async function readMany(ctx, reads) {
  const all = [{ address: MULTICALL3, abi: multicallAbi, functionName: 'getCurrentBlockTimestamp', type: 'uint' }, ...reads];
  let out;
  if (!ctx.prelude) {
    let res;
    try {
      res = await ctx.pub.multicall({ contracts: all, allowFailure: true, blockNumber: await pinned(ctx), multicallAddress: MULTICALL3 });
    } catch (e) {
      throw rpcError(e);
    }
    if (!Array.isArray(res) || res.length !== all.length) throw new ChainError('DATA_UNAVAILABLE', `multicall returned ${res?.length} results, want ${all.length}`);
    out = res.map((r) => (r?.status === 'success' ? { ok: true, value: r.result } : { ok: false }));
  } else {
    const [blk] = await simulate(ctx, [{ calls: all.map((r) => ({ to: r.address, data: encodeFunctionData(r) })) }]);
    out = blk.calls.map((c, i) => {
      if (c.status !== '0x1') return { ok: false };
      try {
        return { ok: true, value: decodeFunctionResult({ abi: all[i].abi, functionName: all[i].functionName, data: c.returnData }) };
      } catch {
        return { ok: false };
      }
    });
  }
  out = out.map((r, i) => (r.ok && all[i].type && !TYPES[all[i].type](r.value) ? { ok: false } : r));
  const [ts, ...rest] = out;
  if (!ts.ok) throw new ChainError('DATA_UNAVAILABLE', 'block timestamp unreadable');
  rest.forEach((r, i) => {
    if (!r.ok && !reads[i].optional) throw new ChainError('DATA_UNAVAILABLE', `${reads[i].functionName} on ${reads[i].address} failed or malformed`);
  });
  return { timestamp: ts.value, values: rest.map((r) => (r.ok ? r.value : undefined)) };
}

// Returns extcodesize(addr) and the first 32 bytes of its code; placed by state override at an unused address, so
// code deployed inside ctx.prelude is seen too (eth_getCode cannot see a simulation).
const CODE_READER = { address: '0x00000000000000000000000000000000c0dec0de', code: '0x600035803b600052602060006020833c60406000f3' };

/** The first (up to 32) bytes of the code at `address`, '0x' when there is none. B20 precompiles answer '0xef'. */
async function codeAt(ctx, address) {
  if (!ctx.prelude) {
    const blockNumber = await pinned(ctx);
    try {
      return ((await ctx.pub.getCode({ address, blockNumber })) ?? '0x').slice(0, 66);
    } catch (e) {
      throw rpcError(e);
    }
  }
  const [blk] = await simulate(ctx, [{
    stateOverrides: { [CODE_READER.address]: { code: CODE_READER.code } },
    calls: [{ to: CODE_READER.address, data: encodeAbiParameters([{ type: 'address' }], [address]) }],
  }]);
  const c = blk.calls[0];
  if (c.status !== '0x1' || c.returnData?.length !== 130) throw new ChainError('DATA_UNAVAILABLE', 'code reader failed');
  const size = Number(BigInt(c.returnData.slice(0, 66)));
  return `0x${c.returnData.slice(66, 66 + 2 * Math.min(size, 32))}`;
}

// ------------------------------------------------------------------ vault parameters (immutable, validated, cached)

const paramsCache = new Map();

/** Everything the vault fixed at deploy: roles, limits, allowlist routes. Read once per process and vault. */
export async function vaultParams(ctx, vault) {
  if (!isAddress(vault ?? '')) throw new ChainError('VAULT_PARAMS_INVALID', `vault ${vault} is not an address`);
  // Live: cached per process. Inside a simulation only under an explicit ctx.preludeId, since two preludes can put
  // different vaults at the same address.
  const key = ctx.prelude ? (ctx.preludeId === undefined ? null : `${ctx.chainId}:${getAddress(vault)}:sim:${ctx.preludeId}`) : `${ctx.chainId}:${getAddress(vault)}:live`;
  if (key && paramsCache.has(key)) return paramsCache.get(key);
  const spec = [['usdc', 'address'], ['clFactory', 'address'], ['owner', 'address'], ['agent', 'address'], ['opexWallet', 'address'],
    ['deployBlock', 'uint'], ['tokens', 'address[]'], ['MAX_FEED_AGE', 'uint'], ['DEVIATION_BPS', 'uint'], ['MIN_BUY', 'uint'], ['CAP_BPS', 'uint']];
  const v = (functionName, type, args = []) => ({ address: vault, abi: vaultAbi, functionName, args, type });
  const { values } = await readMany(ctx, spec.map(([n, t]) => v(n, t)));
  const p = Object.fromEntries(spec.map(([n], i) => [n, values[i]]));
  const bad = [];
  if (p.tokens.length === 0 || p.tokens.length > 32) bad.push('tokens');
  const { values: rs } = p.tokens.length ? await readMany(ctx, p.tokens.map((t) => v('routes', 'route', [t]))) : { values: [] };
  const routes = p.tokens.map((token, i) => {
    const [feed, router, pool, tickSpacing, feedDecimals, tokenDecimals] = rs[i];
    if ([feed, router, pool].some((a) => same(a, ZERO)) || feedDecimals > 36 || tokenDecimals > 36) bad.push(`route ${token}`);
    return Object.freeze({ token: getAddress(token), feed, router, pool, tickSpacing, feedDecimals, tokenDecimals });
  });
  // Range checks (Hermes #6): a vault outside these is not one this library can reason about.
  if (!(p.MAX_FEED_AGE > FEED_MARGIN && p.MAX_FEED_AGE <= 7n * 86_400n)) bad.push('maxFeedAge');
  if (!(p.DEVIATION_BPS >= 1n && p.DEVIATION_BPS <= 1_000n)) bad.push('deviationBps');
  if (!(p.MIN_BUY > 0n)) bad.push('minBuy');
  if (!(p.CAP_BPS <= 10_000n)) bad.push('capBps');
  if ([p.usdc, p.clFactory, p.owner, p.agent].some((a) => same(a, ZERO))) bad.push('roles');
  if (bad.length) throw new ChainError('VAULT_PARAMS_INVALID', `vault ${vault}: ${bad.join(', ')} out of range`);
  const params = Object.freeze({
    address: getAddress(vault), usdc: p.usdc, clFactory: p.clFactory, owner: p.owner, agent: p.agent, opexWallet: p.opexWallet,
    deployBlock: p.deployBlock, routes: Object.freeze(routes),
    limits: Object.freeze({ maxFeedAge: p.MAX_FEED_AGE, deviationBps: p.DEVIATION_BPS, minBuy: p.MIN_BUY, capBps: p.CAP_BPS }),
  });
  if (key) paramsCache.set(key, params); // only successful, validated reads are cached
  return params;
}

// ------------------------------------------------------------------ pure rules

/** New York calendar parts of unix time t (seconds, a number): weekday, year, month, day, hour (00-23), minute. */
const NY_TIME = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const nyParts = (t) => Object.fromEntries(NY_TIME.formatToParts(new Date(t * 1000)).map((x) => [x.type, x.value]));

/**
 * US regular session at unix time `ts` (the block timestamp, never a request's clock: Hermes #12), America/New_York
 * with DST, NYSE calendar above. A year missing from the calendar is closed.
 */
export function marketStatus(ts) {
  const p = nyParts(Number(ts));
  const ymd = `${p.year}-${p.month}-${p.day}`;
  const at = { newYork: `${ymd} ${p.weekday} ${p.hour}:${p.minute}` };
  const cal = NYSE[Number(p.year)];
  if (!cal) return { open: false, why: 'CALENDAR_UNKNOWN', ...at };
  if (['Sat', 'Sun'].includes(p.weekday)) return { open: false, why: 'WEEKEND', ...at };
  if (cal.holidays.includes(ymd)) return { open: false, why: 'HOLIDAY', ...at };
  const close = cal.early.includes(ymd) ? 13 * 60 : 16 * 60;
  const min = Number(p.hour) * 60 + Number(p.minute);
  const session = `09:30-${close === 780 ? '13:00' : '16:00'} ET`;
  if (min < 9 * 60 + 30) return { open: false, why: 'BEFORE_OPEN', session, ...at };
  if (min >= close) return { open: false, why: close === 780 ? 'EARLY_CLOSE' : 'AFTER_CLOSE', session, ...at };
  return { open: true, why: 'OPEN', session, ...at };
}

/** Vault _check StalePrice, same order: answer <= 0, updatedAt in the future, older than maxAge. */
export function feedVerdict(answer, updatedAt, now, maxAge) {
  if (answer <= 0n) return { ok: false, why: 'ANSWER_NOT_POSITIVE' };
  if (updatedAt > now) return { ok: false, why: 'UPDATED_IN_FUTURE' };
  if (now - updatedAt > maxAge) return { ok: false, why: 'TOO_OLD', age: now - updatedAt, maxAge };
  return { ok: true, age: now - updatedAt, maxAge };
}

/** Raw tokens the feed says usdIn buys (vault buy(): never times the UI multiplier). USDC decimals read on chain. */
export function expectedOut(usdIn, answer, feedDecimals, tokenDecimals, usdcDecimals = 6) {
  if (answer <= 0n) return 0n;
  return (usdIn * 10n ** BigInt(feedDecimals + tokenDecimals)) / (answer * 10n ** BigInt(usdcDecimals));
}

/** Vault buy(): received within ±bps of expected, both bounds inclusive, and neither amount zero (Hermes #3). */
export function deviationVerdict(received, expected, bps) {
  const ok = expected > 0n && received > 0n
    && received * 10_000n >= expected * (10_000n - bps) && received * 10_000n <= expected * (10_000n + bps);
  return { ok, deviationBps: expected > 0n ? Number(((received - expected) * 10_000n) / expected) : null };
}

// Retry hints for a NO_GO: advisory only, never acted on here. agent.mjs does not use them; its timer stays at 15 min.
// Seconds from the pinned block, over the reasons a wait can fix: MARKET_CLOSED (to the next NYSE open, nextMarketOpen)
// and the codes in RETRY_AFTER (StalePrice is the vault's FEED_STALE). retryAfterSec is the largest of them; a reason
// that time does not fix does not change it, and shows null in byReason. needsInflow says the vault budget or the
// per-token cap blocks the buy (NEEDS_INFLOW): even after the wait the vault needs USDC coming in. Since Paket 3
// preflight() takes retryAfterSec from the market reasons and needsInflow from the vault's (agentVerdict).
export const RETRY_AFTER = Object.freeze({ FEED_STALE: 300, StalePrice: 300, BLOCK_STALE: 15 });
export const NEEDS_INFLOW = Object.freeze(['ExceedsBudget', 'CapExceeded']);
export const RETRY_NOTE = 'advisory: seconds from the block of this answer until a wait could change the verdict, over the '
  + 'reasons time can fix: MARKET_CLOSED = until the next NYSE open (09:30 New York time, NYSE calendar), FEED_STALE = 300 '
  + '(NAV feeds update on their own schedule), BLOCK_STALE = 15; the largest wins. null = no such reason, or one with no '
  + 'known end (past the NYSE calendar). Other reasons (blackout, route, policy, deviation) show null in byReason and '
  + 'may outlast the wait. The vault\'s own budget and cap are not here: see agentVerdict.needsInflow. Nothing retries '
  + 'for you.';

/**
 * Unix time (bigint) of the next NYSE regular open, 09:30 America/New_York, at or after unix time `ts`: weekends,
 * the holidays above and DST included. At 09:30:00 itself the market is open (marketStatus), so the open is that same
 * second and a MARKET_CLOSED wait is 0, not a day. Early closes change only the close, so after 13:00 on such a day the
 * next open is the next trading day. null when that day falls in a year the calendar does not cover (fail-closed).
 */
export function nextMarketOpen(ts) {
  const now = Number(ts);
  const today = nyParts(now);
  for (let i = 0; i <= 14; i += 1) {
    const d = new Date(Date.UTC(Number(today.year), Number(today.month) - 1, Number(today.day) + i));
    const [y, m, day] = [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
    const cal = NYSE[y];
    if (!cal) return null;
    const ymd = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6 || cal.holidays.includes(ymd)) continue;
    // 09:30 New York is 13:30Z under EDT and 14:30Z under EST; a weekday morning is never inside a DST switch.
    const open = [13, 14].map((h) => Date.UTC(y, m - 1, day, h, 30) / 1000).find((t) => { const p = nyParts(t); return p.hour === '09' && p.minute === '30'; });
    if (open >= now) return BigInt(open);
  }
  return null;
}

/** { retryAfterSec, needsInflow, byReason } for these reason codes at block time `blockTime` (bigint or undefined). */
export function retryAdvice(codes, blockTime) {
  const byReason = {};
  for (const code of new Set(codes)) {
    if (code === 'MARKET_CLOSED') {
      const next = blockTime === undefined ? null : nextMarketOpen(blockTime);
      byReason[code] = next === null ? null : Number(next - BigInt(blockTime));
    } else {
      byReason[code] = RETRY_AFTER[code] ?? null;
    }
  }
  const timed = Object.keys(byReason).filter((c) => c === 'MARKET_CLOSED' || c in RETRY_AFTER).map((c) => byReason[c]);
  // Only what a wait can fix counts; a market closed past the calendar has no known end, so no hint at all.
  const retryAfterSec = timed.length === 0 || timed.includes(null) ? null : Math.max(...timed);
  const needsInflow = Object.keys(byReason).some((c) => NEEDS_INFLOW.includes(c));
  return { retryAfterSec, needsInflow, byReason };
}

const usd6 = (micro) => {
  const neg = micro < 0n;
  const a = neg ? -micro : micro;
  return `${neg ? '-' : ''}${a / 1_000_000n}.${String(a % 1_000_000n).padStart(6, '0')}`;
};

/**
 * Premium of the probe swap over the Chainlink NAV feed, from numbers the preflight already has (no extra read).
 * usdIn USDC units -> amountOut raw tokens; answer = USD per RAW token. A share is a UI share: raw x uiMultiplier / 1e18,
 * so a price per share is a raw price / multiplier. premiumBps is signed: + = the DEX is dearer than the feed. USD values
 * are decimal strings rounded toward zero to 6 decimals. null without a positive fill or price; per-share values are
 * null without a uiMultiplier (premiumBps and the order premium do not depend on it).
 */
export function premiumOf({ usdIn, amountOut, answer, feedDecimals, tokenDecimals, usdcDecimals, uiMultiplier }) {
  if (!(amountOut > 0n) || !(answer > 0n) || !(usdIn > 0n)) return null;
  const [ud, td, fd] = [usdcDecimals, tokenDecimals, feedDecimals].map((x) => 10n ** BigInt(x));
  const M = uiMultiplier > 0n ? uiMultiplier : null;
  const E18 = 10n ** 18n;
  const M6 = 1_000_000n;
  // D / (ud * td * fd) = usdIn in USD minus the feed value of amountOut in USD (signed).
  const D = usdIn * td * fd - amountOut * answer * ud;
  return {
    pricePerShareDex: M ? usd6((usdIn * td * E18 * M6) / (ud * amountOut * M)) : null,
    pricePerShareFeed: M ? usd6((answer * E18 * M6) / (fd * M)) : null,
    premiumBps: Number((D * 10_000n) / (amountOut * answer * ud)),
    premiumUsdPerShare: M ? usd6((D * E18 * M6) / (M * ud * amountOut * fd)) : null,
    premiumUsdForOrder: usd6((D * M6) / (ud * td * fd)),
    basis: 'probe swap of usdIn on the vault route at this block vs the Chainlink NAV feed; per UI share (uiMultiplier applied); + = DEX dearer',
  };
}

function vaultRevertCode(call) {
  // eth_simulateV1 puts revert data in error.data (returnData stays "0x").
  const data = call.returnData && call.returnData !== '0x' ? call.returnData : call.error?.data;
  const s = typeof data === 'string' ? data.slice(0, 10).toLowerCase() : '';
  if (ERROR_BY_SELECTOR[s]) return ERROR_BY_SELECTOR[s];
  if (s === '0x08c379a0') return 'EXTERNAL_REVERT'; // Error(string) from a contract buy() calls: router, USDC, token
  if (s === '0x4e487b71') return 'BUY_PANIC';
  return 'BUY_REVERTS';
}

// ------------------------------------------------------------------ chain checks

/**
 * The route against canonical Aerodrome on this chain (Hermes #9): router and factory pinned above, factory approved
 * by the FactoryRegistry, pool listed by the factory, pool tokens and tick spacing. A gauge that does not report the
 * Voter is a warning, not a NO_GO. Problems and warnings are stable codes.
 */
export async function routeCheck(ctx, params, route) {
  const aero = AERODROME[ctx.chainId];
  if (!aero) return { ok: false, problems: ['NO_CANONICAL_ROUTE'], warnings: [] };
  const r = (address, functionName, type, args = [], optional = false) => ({ address, abi: aeroAbi, functionName, args, type, optional });
  const { values: [routerFactory, listed, poolFactory, token0, token1, tickSpacing, approved, gauge] } = await readMany(ctx, [
    r(route.router, 'factory', 'address'), r(params.clFactory, 'getPool', 'address', [params.usdc, route.token, route.tickSpacing]),
    r(route.pool, 'factory', 'address', [], true), r(route.pool, 'token0', 'address', [], true), r(route.pool, 'token1', 'address', [], true),
    r(route.pool, 'tickSpacing', 'int24', [], true), r(aero.factoryRegistry, 'isPoolFactoryApproved', 'bool', [params.clFactory], true),
    r(route.pool, 'gauge', 'address', [], true),
  ]);
  const problems = [];
  if (!same(route.router, aero.router)) problems.push('ROUTER_NOT_CANONICAL');
  if (!same(params.clFactory, aero.factory)) problems.push('FACTORY_NOT_CANONICAL');
  if (approved !== true) problems.push('FACTORY_NOT_APPROVED');
  if (!same(routerFactory, params.clFactory)) problems.push('ROUTER_FACTORY_MISMATCH');
  if (!same(listed, route.pool)) problems.push('POOL_NOT_LISTED');
  if (!same(poolFactory, params.clFactory)) problems.push('POOL_FACTORY_MISMATCH');
  const pair = [token0, token1].filter(Boolean).map((a) => getAddress(a)).sort().join();
  if (pair !== [params.usdc, route.token].map((a) => getAddress(a)).sort().join()) problems.push('POOL_TOKENS_MISMATCH');
  if (tickSpacing !== route.tickSpacing) problems.push('POOL_TICKSPACING_MISMATCH');
  const warnings = [];
  const voter = gauge && !same(gauge, ZERO) ? (await readMany(ctx, [r(gauge, 'voter', 'address', [], true)])).values[0] : undefined;
  if (!same(voter, aero.voter)) warnings.push('GAUGE_VOTER_MISMATCH');
  return { ok: problems.length === 0, problems, warnings };
}

/**
 * Can the swap's two transfers happen? The token must have code (Hermes #7). For a B20 token: every transfer scope's
 * policy must exist and authorize the pool (sender, executor) and the vault (receiver); the registry answers for the
 * built-in ids too (0 = always allow, ALWAYS_BLOCK = never; checked on chain 8 Dec). Then, for any token, both
 * transfers are simulated: 1 raw token pool -> vault and 1 USDC unit vault -> pool (vault balance overridden), plus
 * USDC paused() and isBlacklisted(vault | pool) read as they are. The recipient is always the vault (Hermes #8).
 */
export async function policyCheck(ctx, params, route) {
  const code = await codeAt(ctx, route.token);
  if (!code || code === '0x') return { ok: false, b20: false, problems: ['TOKEN_NO_CODE'] };
  const b20 = code === '0xef';
  const problems = [];
  let scopes;
  if (b20) {
    const { values: ids } = await readMany(ctx, TRANSFER_SCOPES.map((s) => ({ address: route.token, abi: b20Abi, functionName: 'policyId', args: [keccak256(toBytes(s))], type: 'uint' })));
    const reg = (functionName, args) => ({ address: POLICY_REGISTRY, abi: registryAbi, functionName, args, type: 'bool' });
    const [sender, receiver, executor] = ids;
    const { values } = await readMany(ctx, [
      ...ids.map((id) => reg('policyExists', [id])),
      reg('isAuthorized', [sender, route.pool]), reg('isAuthorized', [executor, route.pool]), reg('isAuthorized', [receiver, params.address]),
    ]);
    const [eS, eR, eE, poolSends, poolExecutes, vaultReceives] = values;
    scopes = Object.fromEntries(TRANSFER_SCOPES.map((s, i) => [s, { policyId: ids[i], exists: values[i], type: POLICY_TYPES[Number((ids[i] >> 56n) & 0x7fn)] ?? 'MALFORMED' }]));
    TRANSFER_SCOPES.forEach((s, i) => { if (values[i] !== true) problems.push(`${s}_MISSING`); });
    // isAuthorized answers for unknown ids too, so it only counts when policyExists is true.
    if (eS && poolSends !== true) problems.push('POOL_MAY_NOT_SEND');
    if (eE && poolExecutes !== true) problems.push('POOL_MAY_NOT_EXECUTE');
    if (eR && vaultReceives !== true) problems.push('VAULT_MAY_NOT_RECEIVE');
  }
  // USDC state as it is (FiatToken keeps the blacklist flag in the balance slot, so these must not run after the
  // balance override below). Optional: a USDC without these views simply has no such switch.
  const u = (functionName, args = []) => ({ address: params.usdc, abi: erc20Abi, functionName, args, type: 'bool', optional: true });
  const { values: [paused, blVault, blPool] } = await readMany(ctx, [u('paused'), u('isBlacklisted', [params.address]), u('isBlacklisted', [route.pool])]);
  if (paused === true) problems.push('USDC_PAUSED');
  if (blVault === true || blPool === true) problems.push('USDC_BLACKLISTED');
  const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [params.address, USDC_BALANCE_SLOT]));
  const call = (from, to, args) => ({ from, to, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args }) });
  const [blk] = await simulate(ctx, [{
    stateOverrides: { [params.usdc]: { stateDiff: { [slot]: toHex(1n, { size: 32 }) } } },
    calls: [call(route.pool, route.token, [params.address, 1n]), call(params.address, params.usdc, [route.pool, 1n])],
  }]);
  const okTransfer = (c) => c.status === '0x1' && (c.returnData === '0x' || (c.returnData.length === 66 && BigInt(c.returnData) === 1n));
  if (!okTransfer(blk.calls[0])) problems.push('TOKEN_POOL_TO_VAULT_FAILS');
  if (!okTransfer(blk.calls[1])) problems.push('USDC_VAULT_TO_POOL_FAILS');
  return { ok: problems.length === 0, b20, scopes, problems };
}

/**
 * Probe swap for the market verdict: usdIn of USDC through the vault's route, as a fresh address whose USDC balance
 * is overridden; balanceOf(probe) must read back usdIn in the same block, or the layout changed.
 */
export async function quote(ctx, params, route, usdIn) {
  const slotOf = (a) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, USDC_BALANCE_SLOT]));
  const probe = privateKeyToAccount(generatePrivateKey()).address;
  const swap = {
    tokenIn: params.usdc, tokenOut: route.token, tickSpacing: route.tickSpacing, recipient: probe,
    deadline: 2n ** 40n, amountIn: usdIn, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
  };
  const [blk] = await simulate(ctx, [{
    stateOverrides: { [params.usdc]: { stateDiff: { [slotOf(probe)]: toHex(usdIn, { size: 32 }) } } },
    calls: [
      { from: probe, to: params.usdc, data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [probe] }) },
      { from: probe, to: params.usdc, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [route.router, usdIn] }) },
      { from: probe, to: route.router, data: encodeFunctionData({ abi: routerAbi, functionName: 'exactInputSingle', args: [swap] }) },
    ],
  }]);
  const [bal, ap, sw] = blk.calls;
  if (bal.status !== '0x1' || BigInt(bal.returnData) !== usdIn) throw new ChainError('DATA_UNAVAILABLE', 'USDC balance override did not take (storage layout changed)');
  if (ap.status !== '0x1' || sw.status !== '0x1') return { ok: false, reverted: true, code: 'SWAP_REVERTS' };
  const amountOut = decodeFunctionResult({ abi: routerAbi, functionName: 'exactInputSingle', data: sw.returnData });
  return { ok: true, amountOut, gasUsed: BigInt(sw.gasUsed) };
}

/**
 * vault.buy(token, usdIn) from `caller`, simulated at the pinned block with the vault's real state (Hermes #1, #2).
 * Returns { ok, code?, problems, received, gasUsed, gasWithBuffer, gasLimit }. code is the vault error name when
 * buy reverts (ExceedsBudget, CapExceeded, BelowMinimum, Deviation, StalePrice, ZeroAmount, NotOwner, ...).
 */
export async function buyCheck(ctx, params, route, usdIn, caller, gasLimit = GAS.limit) {
  const bal = (token) => ({ from: caller, to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [params.address] }) });
  const [blk] = await simulate(ctx, [{
    calls: [
      bal(params.usdc), bal(route.token),
      { from: caller, to: params.address, data: encodeFunctionData({ abi: vaultAbi, functionName: 'buy', args: [route.token, usdIn] }) },
      bal(params.usdc), bal(route.token),
    ],
  }]);
  const [u0, t0, b, u1, t1] = blk.calls;
  if ([u0, t0, u1, t1].some((c) => c.status !== '0x1' || c.returnData.length !== 66)) throw new ChainError('DATA_UNAVAILABLE', 'vault balances unreadable');
  if (b.status !== '0x1') return { ok: false, code: vaultRevertCode(b), problems: [] };
  const [usdcBefore, tokenBefore, usdcAfter, tokenAfter] = [u0, t0, u1, t1].map((c) => BigInt(c.returnData));
  const received = decodeFunctionResult({ abi: vaultAbi, functionName: 'buy', data: b.returnData });
  const gasUsed = BigInt(b.gasUsed);
  const gasWithBuffer = (gasUsed * GAS.bufferBps) / 10_000n;
  const problems = [];
  if (usdcAfter > usdcBefore || usdcBefore - usdcAfter !== usdIn) problems.push('BUY_USDC_DELTA');
  if (!(received > 0n)) problems.push('BUY_RECEIVED_ZERO');
  if (tokenAfter < tokenBefore || tokenAfter - tokenBefore < received) problems.push('BUY_TOKEN_DELTA');
  const events = parseEventLogs({ abi: vaultAbi, logs: (b.logs ?? []).filter((l) => same(l.address, params.address)), strict: false });
  const ev = events.find((e) => e.eventName === 'Purchased');
  if (!ev || !same(ev.args.token, route.token) || ev.args.usdIn !== usdIn || ev.args.received !== received) problems.push('BUY_NO_EVENT');
  if (gasWithBuffer > gasLimit) problems.push('GAS_TOO_HIGH');
  return { ok: problems.length === 0, problems, received, gasUsed, gasWithBuffer, gasLimit };
}

// ------------------------------------------------------------------ preflight

const MARKET_REQUIRED = ['market', 'feed', 'blackout', 'route', 'policy', 'quote'];

/**
 * GO / NO_GO for the vault buying `usdIn` (USDC units) of `token` now. caller defaults to the vault's agent and must
 * be the agent or the owner (Hermes #10). Time is the pinned block's timestamp, never an argument (#12).
 * Never throws.
 */
export async function preflight(ctx, { vault, token, usdIn, caller, gasLimit = GAS.limit }) {
  const out = {
    verdict: 'NO_GO', marketVerdict: 'NO_GO', executableVerdict: 'NO_GO', agentVerdict: null,
    reasons: [], market: { reasons: [] }, executable: { reasons: [] }, flags: [], warnings: [], checks: {}, source: { chainId: ctx.chainId },
  };
  const mReason = (code, extra = {}) => out.market.reasons.push({ code, ...extra });
  const xReason = (code, extra = {}) => out.executable.reasons.push({ code, ...extra });
  const both = (code) => { mReason(code); xReason(code); };
  try {
    if (typeof usdIn !== 'bigint' || usdIn <= 0n || !isAddress(token ?? '') || (caller !== undefined && !isAddress(caller))) {
      both('BAD_INPUT');
      return finish(out);
    }
    const params = await vaultParams(ctx, vault);
    out.vault = { address: params.address, agent: params.agent, owner: params.owner, limits: params.limits };
    const route = params.routes.find((r) => same(r.token, token));
    if (!route) {
      both('NOT_ALLOWED');
      return finish(out);
    }
    const who = caller ?? params.agent;
    const callerOk = same(who, params.agent) || same(who, params.owner);

    const { timestamp, values: [round, blackoutUntil, usdcDecimals, uiMultiplier, newUIMultiplier, effectiveAt] } = await readMany(ctx, [
      { address: route.feed, abi: feedAbi, functionName: 'latestRoundData', type: 'round' },
      { address: params.address, abi: vaultAbi, functionName: 'blackoutUntil', args: [route.token], type: 'uint' },
      { address: params.usdc, abi: erc20Abi, functionName: 'decimals', type: 'small' },
      { address: route.token, abi: b20Abi, functionName: 'uiMultiplier', type: 'uint', optional: true },
      { address: route.token, abi: b20Abi, functionName: 'newUIMultiplier', type: 'uint', optional: true },
      { address: route.token, abi: b20Abi, functionName: 'effectiveAt', type: 'uint', optional: true },
    ]);
    const lag = BigInt(Math.floor(Date.now() / 1000)) - timestamp;
    if (lag > MAX_BLOCK_LAG) throw new ChainError('BLOCK_STALE', `pinned block is ${lag}s behind the wall clock`);
    out.source = { chainId: ctx.chainId, block: ctx.block, blockTime: timestamp };
    const [, answer, , updatedAt] = round;

    const market = marketStatus(timestamp);
    out.checks.market = { ok: market.open, ...market };
    out.checks.feed = { ...feedVerdict(answer, updatedAt, timestamp, params.limits.maxFeedAge - FEED_MARGIN), answer, updatedAt };
    out.checks.blackout = { ok: !(timestamp < blackoutUntil), until: blackoutUntil };

    const [rt, pol, q, buy] = await Promise.all([
      routeCheck(ctx, params, route),
      policyCheck(ctx, params, route),
      answer > 0n ? quote(ctx, params, route, usdIn) : Promise.resolve({ ok: false, skipped: true }),
      callerOk ? buyCheck(ctx, params, route, usdIn, who, gasLimit) : Promise.resolve(null),
    ]);
    out.checks.route = rt;
    out.checks.policy = pol;
    const expected = expectedOut(usdIn, answer, route.feedDecimals, route.tokenDecimals, usdcDecimals);
    if (q.ok) {
      const dev = deviationVerdict(q.amountOut, expected, params.limits.deviationBps);
      out.checks.quote = { ok: dev.ok, amountOut: q.amountOut, expected, deviationBps: dev.deviationBps, maxDeviationBps: params.limits.deviationBps };
    } else {
      out.checks.quote = q;
    }
    out.checks.buy = buy ?? { ok: false, skipped: true };

    out.valuation = {
      answerPerRawToken: answer, feedDecimals: route.feedDecimals, usdcDecimals, uiMultiplier: uiMultiplier ?? null,
      pricePerShare: uiMultiplier ? (answer * 10n ** 18n) / uiMultiplier : null,
    };
    out.premium = q.ok ? premiumOf({
      usdIn, amountOut: q.amountOut, answer, feedDecimals: route.feedDecimals, tokenDecimals: route.tokenDecimals, usdcDecimals, uiMultiplier,
    }) : null;
    if (uiMultiplier !== undefined && newUIMultiplier !== undefined && effectiveAt !== undefined
      && (newUIMultiplier !== uiMultiplier || effectiveAt > timestamp)) {
      out.flags.push({ code: 'MULTIPLIER_SCHEDULED', newUIMultiplier, effectiveAt });
    }
    out.warnings.push(...rt.warnings);

    // Market verdict (advisory).
    if (!market.open) mReason('MARKET_CLOSED', { why: market.why, newYork: market.newYork });
    if (!out.checks.feed.ok) mReason('FEED_STALE', { why: out.checks.feed.why, age: out.checks.feed.age, maxAge: params.limits.maxFeedAge - FEED_MARGIN });
    if (!out.checks.blackout.ok) mReason('BLACKOUT', { until: blackoutUntil });
    if (!rt.ok) mReason('ROUTE', { problems: rt.problems });
    if (!pol.ok) mReason('POLICY', { problems: pol.problems });
    if (q.reverted) mReason('SWAP_REVERTS');
    else if (q.ok && (expected === 0n || q.amountOut === 0n)) mReason('EXPECTED_ZERO');
    else if (q.ok && !out.checks.quote.ok) mReason('DEVIATION', { deviationBps: out.checks.quote.deviationBps, maxDeviationBps: params.limits.deviationBps });

    // Executable verdict: what the vault itself would do.
    if (!callerOk) xReason('CALLER_NOT_AGENT');
    else if (buy.code) xReason(buy.code);
    else for (const p of buy.problems) xReason(p);

    out.marketVerdict = MARKET_REQUIRED.every((k) => out.checks[k]?.ok === true) && out.market.reasons.length === 0 ? 'GO' : 'NO_GO';
    out.executableVerdict = buy?.ok === true && out.executable.reasons.length === 0 ? 'GO' : 'NO_GO';
    return finish(out);
  } catch (e) {
    const code = e instanceof ChainError ? e.code : 'INTERNAL_ERROR';
    out.market.reasons = [{ code }];
    out.executable.reasons = [{ code }];
    out.unavailable = true;
    Object.defineProperty(out, 'internal', { value: redact(e?.message ?? e), enumerable: false });
    return finish(out, true);
  }
}

function finish(out, failed = false) {
  if (failed) {
    out.marketVerdict = 'NO_GO';
    out.executableVerdict = 'NO_GO';
  }
  // Paket 3: the buyer pays to know the market, not the vault's wallet. `verdict` and `reasons` are the market's; the
  // vault's budget, cap, minimum and simulated buy are agentVerdict. agent.mjs needs both (buyVerdict), as before.
  out.reasons = [...out.market.reasons];
  out.verdict = !failed && out.marketVerdict === 'GO' ? 'GO' : 'NO_GO';
  const vaultSide = retryAdvice(out.executable.reasons.map((r) => r.code));
  out.agentVerdict = { verdict: out.executableVerdict, reasons: [...out.executable.reasons], needsInflow: vaultSide.needsInflow };
  if (out.verdict === 'NO_GO') {
    const advice = retryAdvice(out.reasons.map((r) => r.code), out.source?.blockTime);
    out.retryAfterSec = advice.retryAfterSec;
    out.retryAdvice = { advisory: true, byReason: advice.byReason, note: RETRY_NOTE };
  }
  return out;
}

/**
 * The market and the vault reasons in one list, the way `reasons` read before Paket 3 (agent.mjs records it in its
 * evidence): a vault reason that only repeats a market code (BAD_INPUT, a failed read) is left out.
 */
export function allReasons(v) {
  const market = v.reasons ?? [];
  return [...market, ...(v.agentVerdict?.reasons ?? []).filter((r) => !market.some((m) => m.code === r.code && Object.keys(r).length === 1))];
}

/** JSON with bigints as decimal strings (for responses and evidence files). */
export const toJson = (v, space) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x), space);
