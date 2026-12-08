// Simulate a full B20 Asset lifecycle on Base Sepolia with eth_simulateV1 (no funds, nothing broadcast).
import { createPublicClient, http, parseAbi, encodeFunctionData, decodeFunctionResult, decodeErrorResult,
  encodeAbiParameters, parseAbiParameters, keccak256, stringToBytes, concatHex, numberToHex } from 'viem';
import { baseSepolia } from 'viem/chains';
import { Attribution } from 'ox/erc8021';
import { readFileSync } from 'node:fs';

const env = Object.fromEntries(readFileSync('/root/stocksmaxxing/.env', 'utf8').trim().split('\n').map((l) => l.split('=')));
const A = env.TESTNET_ADDRESS; // only the public address is used here
const B = '0x000000000000000000000000000000000000bEEF';
const C = '0x000000000000000000000000000000000000c0DE';
const client = createPublicClient({ chain: baseSepolia, transport: http('https://sepolia.base.org') });

const FACTORY = '0xB20f000000000000000000000000000000000000';
const factoryAbi = parseAbi([
  'function createB20(uint8 variant, bytes32 salt, bytes params, bytes[] initCalls) payable returns (address)',
  'function getB20Address(uint8 variant, address sender, bytes32 salt) view returns (address)',
]);
const tok = parseAbi([
  'function grantRole(bytes32 role, address account)',
  'function mint(address to, uint256 amount)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transferFrom(address from, address to, uint256 amount) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
  'function balanceOfUI(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function uiMultiplier() view returns (uint256)',
  'function newUIMultiplier() view returns (uint256)',
  'function effectiveAt() view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function toUIAmount(uint256) view returns (uint256)',
  'function fromUIAmount(uint256) view returns (uint256)',
  'function updateUIMultiplier(uint256 newMultiplier, uint256 effectiveAt)',
  'function updateMultiplier(uint256 newMultiplier)',
  'function cancelUIMultiplierUpdate()',
  'function pause(uint8[] features)',
  'function announce(bytes[] internalCalls, string id, string description, string uri)',
]);
const errAbi = parseAbi([
  'error AccessControlUnauthorizedAccount(address account, bytes32 neededRole)', 'error ContractPaused(uint8 feature)',
  'error EffectiveAtInPast(uint256 effectiveAt)', 'error EffectiveAtTooFar(uint256 effectiveAt)', 'error InitCallFailed(uint256 index)',
  'error InsufficientAllowance(address spender, uint256 allowance, uint256 needed)', 'error InsufficientBalance(address sender, uint256 balance, uint256 needed)',
  'error InvalidAmount()', 'error InvalidDecimals(uint8 decimals)', 'error InvalidMultiplier()', 'error InvalidReceiver(address receiver)',
  'error InvalidSender(address sender)', 'error InvalidSpender(address spender)', 'error TokenAlreadyExists(address token)',
  'error UIMultiplierUpdateDoesNotExist()', 'error UIMultiplierUpdateExists(uint256 effectiveAt)', 'error FeatureNotActivated(bytes32 feature)',
  'error UnsupportedVersion(uint8 version, uint8 variant)', 'error InternalCallFailed(bytes call)', 'error InternalCallMalformed(bytes call)',
  'error NonPayable()', 'error Unauthorized()', 'error PolicyForbids(bytes32 policyScope, uint64 policyId)', 'error AnnouncementInProgress()',
]);
const role = (n) => keccak256(stringToBytes(n));
const SUFFIX = Attribution.toDataSuffix({ codes: ['bc_testonly'] }); // fake code, testnet only

const decimalsArg = Number(process.env.DECIMALS ?? 8);
const salt = keccak256(stringToBytes('stocksmaxxing-friction-' + (process.env.SALT ?? Date.now())));
const token = await client.readContract({ address: FACTORY, abi: factoryAbi, functionName: 'getB20Address', args: [0, A, salt] });
const params = encodeAbiParameters(parseAbiParameters('(uint8 version,string name,string symbol,address initialAdmin,uint8 decimals)'),
  [{ version: 1, name: 'Friction Test Stock', symbol: 'FTSc', initialAdmin: A, decimals: decimalsArg }]);
const initCalls = ['MINT_ROLE', 'OPERATOR_ROLE', 'PAUSE_ROLE', 'UNPAUSE_ROLE'].map((n) => encodeFunctionData({ abi: tok, functionName: 'grantRole', args: [role(n), A] }));

const head = await client.getBlock();
const T0 = head.timestamp + 10n;
const U = 10n ** BigInt(decimalsArg);
const WAD = 10n ** 18n;

const steps = []; // [label, from, to, abiFn, args, suffix?]
const call = (label, from, to, fn, args = [], suffix) => ({ label, from, to, fn, args, suffix });
const blk1 = [
  call('createB20(ASSET, decimals=' + decimalsArg + ')', A, FACTORY, 'createB20', [0, salt, params, initCalls]),
  call('createB20 again same salt', A, FACTORY, 'createB20', [0, salt, params, initCalls]),
  call('mint(A, 100)', A, token, 'mint', [A, 100n * U]),
  call('transfer(B, 10)', A, token, 'transfer', [B, 10n * U]),
  call('transfer(B, 1) + BuilderCode suffix', A, token, 'transfer', [B, 1n * U], SUFFIX),
  call('balanceOf(B)', A, token, 'balanceOf', [B]),
  call('approve(C, 5)', A, token, 'approve', [C, 5n * U]),
  call('approve(C, 5) + BuilderCode suffix', A, token, 'approve', [C, 5n * U], SUFFIX),
  call('transferFrom(A->B, 5) by C', C, token, 'transferFrom', [A, B, 5n * U]),
  call('transferFrom(A->B, 1 wei) by C (allowance 0)', C, token, 'transferFrom', [A, B, 1n]),
  call('transfer(token itself, 1)', A, token, 'transfer', [token, 1n]),
  call('transfer(0x0, 1)', A, token, 'transfer', [ '0x0000000000000000000000000000000000000000', 1n]),
  call('transfer(B, 0)', A, token, 'transfer', [B, 0n]),
  call('transfer(B, 2^256-1)', A, token, 'transfer', [B, 2n ** 256n - 1n]),
  call('approve(0x0, 1)', A, token, 'approve', ['0x0000000000000000000000000000000000000000', 1n]),
  call('updateUIMultiplier(2, T0+3600) [NOT WAD]', A, token, 'updateUIMultiplier', [2n, T0 + 3600n]),
  call('uiMultiplier()', A, token, 'uiMultiplier'),
  call('newUIMultiplier()', A, token, 'newUIMultiplier'),
  call('cancelUIMultiplierUpdate()', A, token, 'cancelUIMultiplierUpdate'),
  call('updateUIMultiplier(0, T0+3600)', A, token, 'updateUIMultiplier', [0n, T0 + 3600n]),
  call('cancelUIMultiplierUpdate()#2', A, token, 'cancelUIMultiplierUpdate'),
  call('updateUIMultiplier(2e18, T0-1) [past]', A, token, 'updateUIMultiplier', [2n * WAD, T0 - 1n]),
  call('updateUIMultiplier(2e18, T0) [now]', A, token, 'updateUIMultiplier', [2n * WAD, T0]),
  call('cancelUIMultiplierUpdate()#3', A, token, 'cancelUIMultiplierUpdate'),
  call('updateUIMultiplier(2e18, T0+100y) [far]', A, token, 'updateUIMultiplier', [2n * WAD, T0 + 3153600000n]),
  call('cancelUIMultiplierUpdate() [clear 100y]', A, token, 'cancelUIMultiplierUpdate'),
  call('updateUIMultiplier(2e18, T0+2^40) [very far]', A, token, 'updateUIMultiplier', [2n * WAD, T0 + 2n ** 40n]),
  call('cancelUIMultiplierUpdate() [clear 2^40]', A, token, 'cancelUIMultiplierUpdate'),
  call('updateUIMultiplier(2e18, T0+3600) [2:1 split]', A, token, 'updateUIMultiplier', [2n * WAD, T0 + 3600n]),
  call('updateUIMultiplier(3e18, T0+7200) [2nd pending]', A, token, 'updateUIMultiplier', [3n * WAD, T0 + 7200n]),
  call('updateUIMultiplier by non-operator B', B, token, 'updateUIMultiplier', [3n * WAD, T0 + 7200n]),
  call('uiMultiplier() before flip', A, token, 'uiMultiplier'),
  call('newUIMultiplier() before flip', A, token, 'newUIMultiplier'),
  call('effectiveAt()', A, token, 'effectiveAt'),
  call('balanceOfUI(B) before flip', A, token, 'balanceOfUI', [B]),
  call('toUIAmount(1)', A, token, 'toUIAmount', [1n]),
];
const blk2 = [
  call('uiMultiplier() after flip', A, token, 'uiMultiplier'),
  call('balanceOf(B) after flip (raw)', A, token, 'balanceOf', [B]),
  call('balanceOfUI(B) after flip', A, token, 'balanceOfUI', [B]),
  call('allowance(A,C) after flip', A, token, 'allowance', [A, C]),
  call('toUIAmount(1) (1 raw unit)', A, token, 'toUIAmount', [1n]),
  call('fromUIAmount(1) (1 UI unit)', A, token, 'fromUIAmount', [1n]),
  call('updateUIMultiplier(3e18, T0+7200) (after flip)', A, token, 'updateUIMultiplier', [3n * WAD, T0 + 7200n]),
  call('updateUIMultiplier(1.5e18, now+60) (reverse-ish while pending)', A, token, 'updateUIMultiplier', [15n * WAD / 10n, T0 + 3700n]),
  call('updateMultiplier(1e18) instant (deprecated)', A, token, 'updateMultiplier', [WAD]),
  call('newUIMultiplier() after instant', A, token, 'newUIMultiplier'),
  call('effectiveAt() after instant', A, token, 'effectiveAt'),
  call('pause([TRANSFER])', A, token, 'pause', [[0]]),
  call('approve(C, 1) while TRANSFER paused', A, token, 'approve', [C, 1n]),
  call('transfer(B, 1) while TRANSFER paused', A, token, 'transfer', [B, 1n]),
];

const enc = (c) => {
  const abi = c.to === FACTORY ? factoryAbi : tok;
  const data = encodeFunctionData({ abi, functionName: c.fn, args: c.args });
  return c.suffix ? concatHex([data, c.suffix]) : data;
};
const res = await client.request({
  method: 'eth_simulateV1',
  params: [{
    blockStateCalls: [
      { blockOverrides: { time: numberToHex(T0) }, calls: blk1.map((c) => ({ from: c.from, to: c.to, data: enc(c) })) },
      { blockOverrides: { time: numberToHex(T0 + 3601n) }, calls: blk2.map((c) => ({ from: c.from, to: c.to, data: enc(c) })) },
    ],
    validation: false, traceTransfers: false,
  }, 'latest'],
});
console.log(`token=${token} T0=${T0} decimals=${decimalsArg} suffix=${SUFFIX}`);
const all = [...blk1, ...blk2];
const results = [...res[0].calls, ...res[1].calls];
results.forEach((r, i) => {
  const c = all[i]; const abi = c.to === FACTORY ? factoryAbi : tok;
  let out;
  if (r.status === '0x1') {
    try { out = decodeFunctionResult({ abi, functionName: c.fn, data: r.returnData }); } catch { out = r.returnData; }
    out = 'OK ' + JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? v.toString() : v)) + ` logs=${r.logs.length} gas=${parseInt(r.gasUsed, 16)}`;
  } else {
    const raw = r.error?.data ?? r.returnData;
    let e; try { const d = decodeErrorResult({ abi: errAbi, data: raw }); e = d.errorName + '(' + (d.args ?? []).map(String).join(',') + ')'; } catch { e = (r.error?.message ?? '') + ' data=' + String(raw).slice(0, 74); }
    out = 'REVERT ' + e;
  }
  console.log(`${String(i + 1).padStart(2)} [blk${i < blk1.length ? 1 : 2}] ${c.label.padEnd(52)} -> ${out}`);
});
