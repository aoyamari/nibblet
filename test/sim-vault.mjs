// TEST ONLY. Shared by test/chain.sim.mjs and test/server.sim.mjs: Base addresses, the pinned regression block, and a
// prelude that deploys a MockFeed + Vault inside eth_simulateV1 (nothing is broadcast).
import { encodeDeployData, encodeFunctionData, encodeAbiParameters, getContractAddress, keccak256, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import * as chain from '../lib/chain.mjs';

export const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const NVDAC = '0xb20000000000000000000078ee7ce2fE4908108C';
export const FEED = '0x04689a41629776563E6822F76f2e57D148d28513';
export const POOL = '0x853F5f1B92b16714Fe6CDA67CAad0856B83C7ab9';
export const ROUTER = '0x698Cb2b6dd822994581fEa6eA4Fc755d1363A92F';
export const FACTORY = '0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef';
export const AAPLC = '0xb200000000000000000000C2e324d24d7eEcd1fb';
export const AAPLC_POOL = '0xA3b1E3f9747065e2073722Ff4c9027d3eA4994F0';

// Regression fixture (Hermes #23): Base block 67,700,000 (8 Dec 2026 11:46 UTC). State there never changes, so its
// values are exact. publicnode served eth_simulateV1 a million blocks back on 8 Dec (Base makes ~5 blocks a second).
export const FIXTURE_BLOCK = 67_700_000n;
export const FIXTURE_QUOTE_OUT = 373_476n; // $0.50 USDC -> NVDAc raw through the pool there (test/chain.sim.mjs pins it)

export const fresh = () => privateKeyToAccount(generatePrivateKey()).address;
export const slotOf = (a) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, 9n]));
const USDC_PAUSE_SLOT = '0x0000000000000000000000000000000000000000000000000000000000000001'; // pauser | paused << 160

/**
 * Block times for the prelude, after `from` (unix s) and ahead of the wall clock: the next instant the NYSE is open
 * (16:00Z on a trading day: 11:00 EST / 12:00 EDT, before any early close) and the next Saturday 16:00Z.
 */
export function times(from = BigInt(Math.floor(Date.now() / 1000))) {
  const day = 86_400n;
  let d = (from / day + 1n) * day;
  const out = {};
  for (let i = 0; i < 14 && (!out.open || !out.saturday); i += 1, d += day) {
    const t = d + 16n * 3600n;
    if (!out.open && chain.marketStatus(t).open) out.open = t;
    if (!out.saturday && new Date(Number(t) * 1000).getUTCDay() === 6) out.saturday = t;
  }
  return out;
}

/**
 * One prelude block at `time`, deploying as `owner`: MockFeed(8 decimals, answer, updatedAt) and a vault on the real
 * NVDAc route (or a MockRouter route). Options: fund (USDC override on the vault + allocate as agent), blackout,
 * blacklist (FiatToken flag bit on the vault's balance slot), paused, gaugeVoter (code override on the pool's gauge
 * so voter() answers another address), vaultArt (another build).
 */
export function vaultPrelude(C, {
  owner, agent, opex, time, answer, updatedAt = time, route = 'real', fund, blackout, blacklist, paused, gauge, vaultArt = C.Vault,
}) {
  let nonce = 0n;
  const calls = [];
  const deploy = (art, args) => {
    const address = getContractAddress({ from: owner, nonce });
    nonce += 1n;
    calls.push({ from: owner, data: encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args }) });
    return address;
  };
  const feed = deploy(C.MockFeed, [8, answer, updatedAt]);
  let token = NVDAC; let router = ROUTER; let pool = POOL; let factory = FACTORY;
  if (route === 'mock') {
    token = deploy(C.MockToken, [10n ** 18n]);
    router = deploy(C.MockRouter, [USDC, token, answer]);
    pool = router; factory = router;
  }
  const vault = deploy(vaultArt, [USDC, factory, agent, opex, [token], [feed], [router], [pool], [10]]);
  const call = (from, functionName, args) => calls.push({ from, to: vault, data: encodeFunctionData({ abi: C.Vault.abi, functionName, args }) });
  if (blackout) call(owner, 'setBlackout', [token, blackout]);
  if (fund) call(agent, 'allocate', [[]]);
  const block = { blockOverrides: { time: toHex(time) }, calls };
  const overrides = {};
  if (fund) overrides[USDC] = { stateDiff: { [slotOf(vault)]: toHex(fund, { size: 32 }) } };
  if (gauge) overrides[gauge.address] = { code: `0x73${gauge.voter.slice(2).toLowerCase()}60005260206000f3` }; // returns voter for any call
  if (Object.keys(overrides).length) block.stateOverrides = overrides;
  const blocks = [block];
  // Blacklist and pause come one block later, after allocate (which moves USDC) has run.
  if (blacklist || paused) {
    const diff = {};
    if (blacklist) diff[slotOf(vault)] = toHex((fund ?? 0n) | (1n << 255n), { size: 32 }); // FiatToken flag bit on the balance slot
    if (paused) diff[USDC_PAUSE_SLOT] = toHex(1n << 160n, { size: 32 }); // paused = true (pauser cleared: test only)
    blocks.push({ blockOverrides: { time: toHex(time + 1n) }, stateOverrides: { [USDC]: { stateDiff: diff } }, calls: [] });
  }
  return { blocks, vault, feed, token, router, pool };
}

/** Index of the first failing prelude call at `block`, or -1. A NO_GO must never come from a broken setup. */
export async function preludeFails(pub, block, blocks) {
  const out = await pub.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: blocks, validation: false }, toHex(block)] });
  for (const b of out) {
    const i = b.calls.findIndex((c) => c.status !== '0x1');
    if (i >= 0) return i;
  }
  return -1;
}
