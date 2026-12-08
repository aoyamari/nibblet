// P3: x402 payment with payTo = a contract, end to end. BASE SEPOLIA ONLY (chainId 84532 asserted).
// Usage: node p3.mjs compile | predict | deploy | pay [url] | sweep
// The private key is read from ../.env inside this process and never printed.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createPublicClient, createWalletClient, http, parseAbi, parseEventLogs, formatUnits, formatEther, getContractAddress } from 'viem';
import { baseSepolia } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';

const ROOT = '/root/stocksmaxxing';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'; // Base Sepolia USDC
const NETWORK = 'eip155:84532';
const MAX_AMOUNT = 10_000n; // $0.01 in 6-decimal USDC
const ARTIFACT = `${ROOT}/contracts/out/VaultProbe.json`;
const STATE = `${ROOT}/evidence/p3_vault.json`;
const usdcAbi = parseAbi(['function balanceOf(address) view returns (uint256)', 'event Transfer(address indexed from, address indexed to, uint256 value)']);

const env = Object.fromEntries(readFileSync(`${ROOT}/.env`, 'utf8').trim().split('\n').map((l) => l.split('=')));
const account = privateKeyToAccount(env.TESTNET_PRIVATE_KEY);
const pub = createPublicClient({ chain: baseSepolia, transport: http('https://sepolia.base.org') });
const wallet = createWalletClient({ account, chain: baseSepolia, transport: http('https://sepolia.base.org') });
if ((await pub.getChainId()) !== 84532) throw new Error('RPC is not Base Sepolia; refusing to continue');

const cmd = process.argv[2];
const t0 = Date.now();
const stage = (s) => process.env.DEBUG && console.error(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);
const usdcBal = (a) => pub.readContract({ address: USDC, abi: usdcAbi, functionName: 'balanceOf', args: [a] });
const loadState = () => JSON.parse(readFileSync(STATE, 'utf8'));

if (cmd === 'compile') {
  const solc = createRequire(import.meta.url)('solc');
  const input = {
    language: 'Solidity',
    sources: { 'VaultProbe.sol': { content: readFileSync(`${ROOT}/contracts/VaultProbe.sol`, 'utf8') } },
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'cancun', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errs = (out.errors ?? []).filter((e) => e.severity === 'error');
  for (const e of out.errors ?? []) console.log(e.severity, e.formattedMessage.trim().split('\n')[0]);
  if (errs.length) process.exit(1);
  const c = out.contracts['VaultProbe.sol'].VaultProbe;
  mkdirSync(`${ROOT}/contracts/out`, { recursive: true });
  writeFileSync(ARTIFACT, JSON.stringify({ compiler: solc.version(), abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` }, null, 1));
  console.log('compiled', solc.version(), 'bytecode bytes', c.evm.bytecode.object.length / 2, '->', ARTIFACT);
} else if (cmd === 'predict') {
  const nonce = await pub.getTransactionCount({ address: account.address });
  console.log('deployer', account.address, 'nonce', nonce, 'next CREATE address', getContractAddress({ from: account.address, nonce: BigInt(nonce) }));
} else if (cmd === 'deploy') {
  if (existsSync(STATE)) { console.log('already deployed', loadState()); process.exit(0); }
  const { abi, bytecode } = JSON.parse(readFileSync(ARTIFACT, 'utf8'));
  const eth = await pub.getBalance({ address: account.address });
  console.log('deployer ETH', formatEther(eth));
  if (eth === 0n) { console.log('NO_ETH: fund the deployer on Base Sepolia first'); process.exit(2); }
  const hash = await wallet.deployContract({ abi, bytecode });
  const rc = await pub.waitForTransactionReceipt({ hash });
  const st = { network: NETWORK, address: rc.contractAddress, deployTx: hash, block: rc.blockNumber.toString(), owner: account.address };
  writeFileSync(STATE, JSON.stringify(st, null, 1));
  console.log('deployed', st);
} else if (cmd === 'pay') {
  stage('importing x402 client');
  const { wrapFetchWithPayment, x402Client } = await import('@x402/fetch');
  const { ExactEvmScheme } = await import('@x402/evm/exact/client');
  const vault = loadState().address;
  stage(`vault ${vault}`);
  const url = process.argv[3] ?? 'http://127.0.0.1:4021/price/NVDAc';
  const client = new x402Client().register('eip155:*', new ExactEvmScheme(account));
  client.onBeforePaymentCreation(async ({ selectedRequirements: r }) => {
    if (r.network !== NETWORK) return { abort: true, reason: `wrong network ${r.network}` };
    if (r.asset.toLowerCase() !== USDC.toLowerCase()) return { abort: true, reason: `wrong asset ${r.asset}` };
    if (r.payTo.toLowerCase() !== vault.toLowerCase()) return { abort: true, reason: `payTo ${r.payTo} is not the probe contract` };
    if (BigInt(r.amount) > MAX_AMOUNT) return { abort: true, reason: `amount ${r.amount} above $0.01` };
    console.log('authorizing', r.amount, 'USDC units to', r.payTo, 'on', r.network);
  });
  const [vBefore, bBefore] = await Promise.all([usdcBal(vault), usdcBal(account.address)]);
  stage('balances read, calling seller');
  const res = await wrapFetchWithPayment(fetch, client)(url);
  stage('seller responded');
  console.log('status', res.status, 'body', (await res.text()).slice(0, 160));
  const hdr = res.headers.get('payment-response') ?? res.headers.get('x-payment-response');
  if (!hdr) { console.log('NO_PAYMENT_RESPONSE_HEADER'); process.exit(1); }
  const settle = JSON.parse(Buffer.from(hdr, 'base64').toString('utf8'));
  console.log('settlement', JSON.stringify(settle));
  const rc = await pub.waitForTransactionReceipt({ hash: settle.transaction });
  const xfers = parseEventLogs({ abi: usdcAbi, logs: rc.logs.filter((l) => l.address.toLowerCase() === USDC.toLowerCase()) });
  const toVault = xfers.filter((x) => x.args.to.toLowerCase() === vault.toLowerCase());
  const [vAfter, bAfter] = await Promise.all([usdcBal(vault), usdcBal(account.address)]);
  const result = {
    ok: rc.status === 'success' && toVault.length === 1,
    tx: settle.transaction, block: rc.blockNumber.toString(), submittedBy: rc.from,
    transfer: toVault.map((x) => ({ from: x.args.from, to: x.args.to, value: formatUnits(x.args.value, 6) })),
    vaultUSDC: [formatUnits(vBefore, 6), formatUnits(vAfter, 6)], buyerUSDC: [formatUnits(bBefore, 6), formatUnits(bAfter, 6)],
    explorer: `https://sepolia.basescan.org/tx/${settle.transaction}`,
  };
  writeFileSync(`${ROOT}/evidence/p3_result.json`, JSON.stringify(result, null, 1));
  console.log(JSON.stringify(result, null, 1));
} else if (cmd === 'sweep') {
  const { address, owner } = loadState();
  const { abi } = JSON.parse(readFileSync(ARTIFACT, 'utf8'));
  const bal = await usdcBal(address);
  if (bal === 0n) { console.log('vault empty'); process.exit(0); }
  const hash = await wallet.writeContract({ address, abi, functionName: 'sweep', args: [USDC, owner, bal] });
  const rc = await pub.waitForTransactionReceipt({ hash });
  console.log('sweep', rc.status, hash, formatUnits(bal, 6), 'USDC back to', owner);
} else {
  console.log('usage: node p3.mjs compile | predict | deploy | pay [url] | sweep');
}
