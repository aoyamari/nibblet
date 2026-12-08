// T4 rehearsal on Base Sepolia (TESTNET ONLY): deploy the test mocks once, then write config/vault.base-sepolia.json
// so `node deploy.mjs check|deploy|verify config/vault.base-sepolia.json` runs the exact mainnet flow on testnet.
//
//   node test/sepolia-mocks.mjs
//
// Uses TESTNET_PRIVATE_KEY from .env inside this process; it is never printed. Refuses any chain but 84532.
// Sepolia has no Aerodrome pool or B20 stock, so the route is MockRouter (its own factory and pool) selling MockToken
// at the MockFeed price. The feed is refreshed (one testnet tx) when it is older than one hour.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { createPublicClient, createWalletClient, http, getAddress } from 'viem';
import { baseSepolia } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { compileWithMocks } from '../lib/build.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const RPC = 'https://sepolia.base.org';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'; // Circle USDC on Base Sepolia
const PRICE = 10_000_000_000n; // $100 per raw MockToken, 8 decimals
const STATE = `${ROOT}deployments/base-sepolia-mocks.json`;

const line = readFileSync(`${ROOT}.env`, 'utf8').split('\n').find((l) => l.startsWith('TESTNET_PRIVATE_KEY='));
const account = privateKeyToAccount(line.slice('TESTNET_PRIVATE_KEY='.length).trim());
const pub = createPublicClient({ chain: baseSepolia, transport: http(RPC) });
const wallet = createWalletClient({ account, chain: baseSepolia, transport: http(RPC) });
if ((await pub.getChainId()) !== 84532) throw new Error('RPC is not Base Sepolia; refusing');

const C = compileWithMocks();
const deploy = async (name, args) => {
  const hash = await wallet.deployContract({ abi: C[name].abi, bytecode: C[name].bytecode, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${name} deploy failed: ${hash}`);
  console.log(`SENT (testnet) ${name} ${r.contractAddress} tx ${hash}`);
  return getAddress(r.contractAddress);
};

let mocks = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : null;
if (mocks && (await pub.getCode({ address: mocks.router })) === undefined) mocks = null;
if (!mocks) {
  const now = (await pub.getBlock()).timestamp;
  const token = await deploy('MockToken', [10n ** 18n]); // uiMultiplier 1x
  const feed = await deploy('MockFeed', [8, PRICE, now]);
  const router = await deploy('MockRouter', [USDC, token, PRICE]);
  mocks = { chainId: 84532, token, feed, router, price: PRICE.toString(), at: new Date().toISOString() };
  mkdirSync(`${ROOT}deployments`, { recursive: true });
  writeFileSync(STATE, JSON.stringify(mocks, null, 2) + '\n');
} else {
  console.log(`mocks already on Base Sepolia: token ${mocks.token}, feed ${mocks.feed}, router ${mocks.router}`);
}

const [, , , updatedAt] = await pub.readContract({ address: mocks.feed, abi: C.MockFeed.abi, functionName: 'latestRoundData' });
const now = (await pub.getBlock()).timestamp;
if (now - updatedAt > 3600n) {
  const hash = await wallet.writeContract({ address: mocks.feed, abi: C.MockFeed.abi, functionName: 'set', args: [PRICE, now] });
  await pub.waitForTransactionReceipt({ hash });
  console.log(`SENT (testnet) MockFeed.set tx ${hash}`);
}

// Owner = agent = opexWallet = the testnet wallet, so later tasks (T6/T10 on Sepolia) can drive this vault.
const cfg = {
  network: 'base-sepolia', chainId: 84532, rpc: RPC, explorer: 'https://sepolia.basescan.org', usdc: USDC,
  factory: mocks.router, // MockRouter is its own CL factory
  deployer: { address: account.address, envFile: '.env', keyVar: 'TESTNET_PRIVATE_KEY' },
  agent: account.address, opexWallet: account.address,
  tokens: [{ symbol: 'MOCKc', token: mocks.token, feed: mocks.feed, router: mocks.router, pool: mocks.router, tickSpacing: 10 }],
};
writeFileSync(`${ROOT}config/vault.base-sepolia.json`, JSON.stringify(cfg, null, 2) + '\n');
console.log('written config/vault.base-sepolia.json');
