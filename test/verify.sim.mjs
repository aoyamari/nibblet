// T8: lib/verify.mjs, the public verifier. READ ONLY + SIMULATION: nothing is broadcast. Groups:
//   A pure rules (no RPC): usd format, inflow classes and labels (x402 only through a facilitator signer or the
//     server's settle record, else eip3009-direct: Hermes T8 F1/F2), the settle record, fundedBy, report status
//     (UNVERIFIED: F10).
//   B the real Vault.sol inside eth_simulateV1 on the pinned fixture block: a builder seed, an allocation, x402
//     payments (a customer and an owner self-payment), a plain transfer from a stranger, a second allocation with refs,
//     two $0.50 NVDAc buys on the real pool (the second spans both allocations). The verifier reads it through a test
//     io that answers getLogs, receipts and state from that simulation, as two providers. Each token's NAV feed at the
//     pinned block (report version 3, for the dashboard) comes with the state and is compared like it.
//   C the two providers disagree, or an RPC fails: MISMATCH (also a receipt log the scan missed: F11), PROBLEMS,
//     UNVERIFIED when the second provider cannot be read (F10), no report when the primary cannot.
//   L no URL and no key in anything written.
//
//   node test/verify.sim.mjs            (RPC=<url> to change the Base endpoint)
//
// Exit codes: 0 all pass | 1 a verify assertion failed | 2 harness failure (RPC, a prelude call that did not run).
import { writeFileSync } from 'node:fs';
import {
  decodeFunctionResult, encodeAbiParameters, encodeEventTopics, encodeFunctionData, getAddress, keccak256, parseAbi, parseSignature,
  toEventSelector, toHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { compileWithMocks } from '../lib/build.mjs';
import * as chain from '../lib/chain.mjs';
import * as S from './sim-vault.mjs';
import {
  LABELS, usd, classifyInflow, fundedBy, buildReport, createVerifier, usdcAbi as vUsdcAbi, providerLabel, settledTxs, readState,
} from '../lib/verify.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const RPC = process.env.RPC ?? 'https://base-rpc.publicnode.com';
const RPC_HOST = new URL(RPC).host;
const { USDC, NVDAC, FIXTURE_BLOCK: FIX } = S;
const show = (v) => chain.toJson(v);
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

const results = [];
const info = {};
const secrets = [];
const record = (group, name, pass, detail = '') => {
  results.push({ group, case: name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL [VERIFY]'} ${group} | ${name}${detail ? ` | ${detail}` : ''}`);
};
const eq = (group, name, got, want) => record(group, name, show(got) === show(want), `got ${show(got)}${show(got) === show(want) ? '' : `, want ${show(want)}`}`);
const written = [];
function finish(code, note) {
  const evidence = () => chain.toJson({ at: new Date().toISOString(), rpc: process.env.RPC ? 'RPC from the RPC env variable (URL not recorded)' : 'default public Base RPC (URL not recorded)', passed: results.filter((r) => r.pass).length, failed: results.filter((r) => !r.pass).length, note, info, results }, 1);
  const texts = [...written, evidence()];
  const leaks = texts.filter((t) => /https?:\/\//.test(t) || t.includes(RPC_HOST) || secrets.some((k) => t.includes(k)));
  record('L leaks', 'no report, result or the evidence file holds a URL, the RPC host or a throwaway key', leaks.length === 0, `${texts.length} texts checked`);
  if (leaks.length && code === 0) code = 1;
  writeFileSync(`${ROOT}evidence/t8_verify_result.json`, evidence());
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed}/${results.length} pass${note ? ` | ${note}` : ''} | written to evidence/t8_verify_result.json`);
  process.exit(code);
}
const harness = (msg) => {
  console.log(`FAIL [HARNESS] ${chain.redact(String(msg))}`);
  finish(2, `harness: ${chain.redact(String(msg)).slice(0, 300)}`);
};
const throwaway = () => { const k = generatePrivateKey(); secrets.push(k.slice(2).toLowerCase()); return privateKeyToAccount(k); };

// ------------------------------------------------------------------ A. pure rules

const OWNER = getAddress('0x00000000000000000000000000000000000000a1');
const AGENT = getAddress('0x00000000000000000000000000000000000000a2');
const OPEX = getAddress('0x00000000000000000000000000000000000000a3');
const VAULT = getAddress('0x00000000000000000000000000000000000000f0');
const CUST = getAddress('0x00000000000000000000000000000000000000c1');
const STRANGER = getAddress('0x00000000000000000000000000000000000000c2');
const OTHER_TOKEN = getAddress('0x00000000000000000000000000000000000000e1');
const FAC = getAddress('0x00000000000000000000000000000000000000d1'); // a facilitator signer
const DEPLOYER = getAddress('0x00000000000000000000000000000000000000a4');
const CTX = { usdc: USDC, vault: VAULT, roles: [OWNER, AGENT, OPEX], builders: [OWNER, DEPLOYER], facilitators: [FAC] };
const TXH = `0x${'ab'.repeat(32)}`;
const NONCE = keccak256(toHex('nonce'));
const logOf = (address, eventName, args, logIndex, data) => ({
  address, logIndex, blockNumber: 1n, transactionHash: '0x01',
  topics: encodeEventTopics({ abi: vUsdcAbi, eventName, args }),
  data: data ?? '0x',
});
const transferLog = (from, to, value, i) => logOf(USDC, 'Transfer', { from, to }, i, encodeAbiParameters([{ type: 'uint256' }], [value]));
const authLog = (authorizer, i, address = USDC) => logOf(address, 'AuthorizationUsed', { authorizer, nonce: NONCE }, i);
const classOf = (logs, from, i, ctx = CTX, txFrom = FAC, tx = TXH) => {
  const c = classifyInflow(logs, { logIndex: i, from, tx, txFrom }, ctx);
  return [c.kind, c.self, c.label];
};
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');

function pure() {
  const g = 'A pure';
  eq(g, 'usd: 2100000 -> 2.10, 10000 -> 0.01, 633000 -> 0.633, 0 -> 0.00, 1 -> 0.000001', [2_100_000n, 10_000n, 633_000n, 0n, 1n].map(usd), ['2.10', '0.01', '0.633', '0.00', '0.000001']);
  eq(g, 'labels are the decided wording', [LABELS.seed, LABELS.selfPayment, LABELS.direct], ['builder seed, not revenue', 'self-payment by builder or vault roles, not customer revenue', 'eip3009-direct, not revenue']);
  eq(g, 'x402: AuthorizationUsed by the sender right before the Transfer, from a customer, sent by a facilitator signer -> x402, "x402 payment"',
    classOf([authLog(CUST, 4), transferLog(CUST, VAULT, 10_000n, 5)], CUST, 5), ['x402', false, LABELS.x402]);
  eq(g, 'x402 from the owner, the agent, the opex wallet or the deployer -> self-payment, "self-payment by builder or vault roles, not customer revenue"',
    [OWNER, AGENT, OPEX, DEPLOYER].map((a) => classOf([authLog(a, 0), transferLog(a, VAULT, 10_000n, 1)], a, 1)), [OWNER, AGENT, OPEX, DEPLOYER].map(() => ['x402', true, LABELS.selfPayment]));
  // Hermes T8 F1/F2: anyone can submit a signed EIP-3009 authorization; revenue only through a facilitator or our settle record.
  const custPay = [authLog(CUST, 4), transferLog(CUST, VAULT, 10_000n, 5)];
  eq(g, 'F1: the same EIP-3009 transfer sent by someone else (the payer, a stranger) -> eip3009-direct, "eip3009-direct, not revenue"',
    [classOf(custPay, CUST, 5, CTX, CUST), classOf(custPay, CUST, 5, CTX, STRANGER)], [['eip3009-direct', false, LABELS.direct], ['eip3009-direct', false, LABELS.direct]]);
  eq(g, 'F2: sent by someone else but its hash is in the server settle record -> x402 (via settle-record); another hash in the record does not count',
    [classifyInflow(custPay, { logIndex: 5, from: CUST, tx: TXH, txFrom: STRANGER }, { ...CTX, settled: new Set([TXH]) }).via,
      classOf(custPay, CUST, 5, { ...CTX, settled: new Set([TXH]) }, STRANGER), classOf(custPay, CUST, 5, { ...CTX, settled: new Set([`0x${'cd'.repeat(32)}`]) }, STRANGER)],
    ['settle-record', ['x402', false, LABELS.x402], ['eip3009-direct', false, LABELS.direct]]);
  eq(g, 'F1: a direct EIP-3009 transfer from the owner, the deployer or a vault role is still labelled self-payment (not revenue either way)',
    [OWNER, DEPLOYER, AGENT].map((a) => classOf([authLog(a, 0), transferLog(a, VAULT, 10_000n, 1)], a, 1, CTX, STRANGER)), [OWNER, DEPLOYER, AGENT].map(() => ['eip3009-direct', true, LABELS.selfPayment]));
  eq(g, 'F1: no facilitator configured -> no transfer is x402 revenue without the settle record',
    classOf(custPay, CUST, 5, { ...CTX, facilitators: [] }, FAC), ['eip3009-direct', false, LABELS.direct]);
  eq(g, 'F2: the settle record from the server cache: settled entries by tx or by the PAYMENT-RESPONSE receipt (base64 JSON); pending, unknown, junk ignored',
    [...settledTxs([
      ['a', { state: 'settled', receipt: b64({ success: true, transaction: TXH.toUpperCase().replace('0X', '0x') }) }],
      ['b', { state: 'settled', tx: `0x${'cd'.repeat(32)}` }],
      ['c', { state: 'pending', tx: `0x${'ef'.repeat(32)}` }],
      ['d', { state: 'unknown', receipt: b64({ transaction: `0x${'12'.repeat(32)}` }) }],
      ['e', { state: 'settled', receipt: 'not base64 json' }],
      ['f', { state: 'settled', tx: '0x1234' }],
    ])], [TXH, `0x${'cd'.repeat(32)}`]);
  eq(g, 'AuthorizationUsed two logs before the Transfer (another log between) -> not x402: the owner\'s is seed, a stranger\'s other',
    [classOf([authLog(OWNER, 3), transferLog(OTHER_TOKEN, CUST, 1n, 4), transferLog(OWNER, VAULT, 10_000n, 5)], OWNER, 5),
      classOf([authLog(STRANGER, 3), transferLog(OTHER_TOKEN, CUST, 1n, 4), transferLog(STRANGER, VAULT, 10_000n, 5)], STRANGER, 5)],
    [['seed', false, LABELS.seed], ['other', false, LABELS.other]]);
  eq(g, 'AuthorizationUsed right before but by another authorizer -> not x402 (a stranger\'s transfer is other)',
    classOf([authLog(CUST, 4), transferLog(STRANGER, VAULT, 10_000n, 5)], STRANGER, 5), ['other', false, LABELS.other]);
  eq(g, 'an AuthorizationUsed emitted by another contract (not USDC) -> not x402',
    classOf([authLog(CUST, 4, OTHER_TOKEN), transferLog(CUST, VAULT, 10_000n, 5)], CUST, 5), ['other', false, LABELS.other]);
  eq(g, 'plain transfer from the builder (default: the owner) -> seed, "builder seed, not revenue"; from anyone else -> other, not revenue',
    [classOf([transferLog(OWNER, VAULT, 2_100_000n, 0)], OWNER, 0), classOf([transferLog(STRANGER, VAULT, 1n, 0)], STRANGER, 0)],
    [['seed', false, LABELS.seed], ['other', false, LABELS.other]]);
  eq(g, 'builders named explicitly: a plain transfer from a named builder -> seed; the owner then is not one',
    [classOf([transferLog(STRANGER, VAULT, 1n, 0)], STRANGER, 0, { ...CTX, builders: [STRANGER] }), classOf([transferLog(OWNER, VAULT, 1n, 0)], OWNER, 0, { ...CTX, builders: [STRANGER] })],
    [['seed', false, LABELS.seed], ['other', false, LABELS.other]]);

  // fundedBy: allocation 1 [0, 600000) from one seed; allocation 2 [600000, 2957000) from three inflows.
  const a1 = { id: 1n, investFrom: 0n, investTo: 600_000n, inflows: [{ tx: '0xa', from: OWNER, kind: 'seed', label: LABELS.seed, amount: 1_000_000n }] };
  const a2 = {
    id: 2n, investFrom: 600_000n, investTo: 2_957_000n, inflows: [
      { tx: '0xb', from: CUST, kind: 'x402', label: LABELS.x402, amount: 3_000_000n },
      { tx: '0xc', from: OWNER, kind: 'x402', label: LABELS.selfPayment, amount: 10_000n },
      { tx: '0xd', from: STRANGER, kind: 'other', label: LABELS.other, amount: 500_000n }],
  };
  const fb = (from, to) => fundedBy({ spentFrom: from, spentTo: to }, [a1, a2]);
  const inside = fb(0n, 500_000n);
  eq(g, 'fundedBy: a buy inside one allocation with one inflow -> that allocation, exact; the inflow, exact',
    [inside.allocations, inside.inflows.map((i) => [i.tx, i.amount, i.basis])], [[{ id: 1n, amount: 500_000n, basis: 'exact' }], [['0xa', 500_000n, 'exact']]]);
  const span = fb(500_000n, 1_000_000n);
  const shares = span.inflows.filter((i) => i.allocationId === 2n);
  eq(g, 'fundedBy: a buy spanning two allocations -> 100000 from #1 and 400000 from #2 (exact ranges)',
    span.allocations.map((a) => [a.id, a.amount, a.basis]), [[1n, 100_000n, 'exact'], [2n, 400_000n, 'exact']]);
  eq(g, 'fundedBy: inside an allocation of three inflows the split is pro rata, labelled approx, and adds up to the overlap',
    [shares.map((i) => [i.tx, i.amount, i.basis]), shares.reduce((s, i) => s + i.amount, 0n)],
    [[['0xb', 341_880n, 'approx'], ['0xc', 1_139n, 'approx'], ['0xd', 56_981n, 'approx']], 400_000n]);
  const later = fb(700_000n, 1_200_000n);
  eq(g, 'fundedBy: a buy wholly in the second allocation -> #2 only', later.allocations.map((a) => [a.id, a.amount]), [[2n, 500_000n]]);
  eq(g, 'fundedBy: a range no allocation covers -> nothing', fundedBy({ spentFrom: 5_000_000n, spentTo: 5_500_000n }, [a1, a2]), { allocations: [], inflows: [] });

  // buildReport on hand-made facts (no chain).
  const state = {
    usdc: USDC, owner: OWNER, agent: AGENT, opexWallet: OPEX, deployBlock: 1n, recordedBalance: 0n, reservedUSDC: 0n, investTotal: 0n, spentTotal: 0n,
    allocationCount: 0n, usdcBalance: 2_110_000n, tokens: [{ address: NVDAC, symbol: 'NVDAc', balance: 0n }],
  };
  const fact = (tx, block, inflows, outflows = [], events = []) => ({ tx, block, status: 'success', inflows, outflows, events, undecoded: 0 });
  const gate = fact('0x1', 10n, [{ tx: '0x1', block: 10n, logIndex: 1, from: OWNER, amount: 10_000n, kind: 'x402', nonce: NONCE, self: true, label: LABELS.selfPayment }]);
  const seed = fact('0x2', 20n, [{ tx: '0x2', block: 20n, logIndex: 0, from: OWNER, amount: 2_100_000n, kind: 'seed', nonce: null, self: false, label: LABELS.seed }]);
  const base = { chainId: 8453, vault: VAULT, usdc: USDC, block: 30n, state, facts: [gate, seed], builders: [OWNER] };
  const r = buildReport(base);
  eq(g, 'report on the mainnet shape (gate 0.01 self-payment + seed 2.10): OK, revenue 0.01 all self-payment, seed 2.10 labelled, unallocated 2.11, no purchase',
    [r.status, r.totals.revenueX402.usd, r.totals.revenueX402.selfPayment.usd, r.totals.revenueX402.customers.usd, r.totals.seed.usd, r.totals.seed.label, r.totals.unallocated.usd, r.purchases.length],
    ['OK', '0.01', '0.01', '0.00', '2.10', LABELS.seed, '2.11', 0]);
  // Version 4: the titles. Customers ($0.00), the builder's self-payment ($0.01) and the seed ($2.10) come first, apart,
  // each labelled; the all-x402 sum is labelled as such, so $0.01 never reads as revenue on its own.
  eq(g, 'v4 totals open with customerRevenue $0.00, selfPayment $0.01, seed $2.10, each labelled; revenueX402 labelled as every x402 payment',
    [Object.keys(r.totals).slice(0, 3), [r.totals.customerRevenue.usd, r.totals.customerRevenue.payments, r.totals.customerRevenue.label], [r.totals.selfPayment.usd, r.totals.selfPayment.payments, r.totals.selfPayment.label], r.totals.revenueX402.label, r.version],
    [['customerRevenue', 'selfPayment', 'seed'], ['0.00', 0, LABELS.customerRevenue], ['0.01', 1, LABELS.selfPayment], LABELS.x402All, 4]);
  eq(g, 'the report carries the labels, and every inflow its own', [r.labels.seed, r.labels.selfPayment, r.inflows.map((i) => i.label)], [LABELS.seed, LABELS.selfPayment, [LABELS.selfPayment, LABELS.seed]]);
  const mm = buildReport({ ...base, mismatches: [{ what: 'receipt', tx: '0x2', detail: 'the receipts differ' }] });
  eq(g, 'any provider difference -> MISMATCH (whatever the other checks say)', mm.status, 'MISMATCH');
  const missed = buildReport({ ...base, facts: [gate] });
  eq(g, 'a transfer the scan missed (balance 2.11, found 0.01) -> PROBLEMS, the balance check fails', [missed.status, missed.checks.find((c) => /USDC balance/.test(c.name)).pass], ['PROBLEMS', false]);
  const leak = fact('0x3', 25n, [], [{ tx: '0x3', block: 25n, logIndex: 0, to: STRANGER, amount: 5_000n }]);
  const out = buildReport({ ...base, facts: [gate, seed, leak], state: { ...state, usdcBalance: 2_105_000n } });
  eq(g, 'USDC out of the vault that is neither opex nor a buy -> PROBLEMS, listed as unexplained', [out.status, out.outflows.map((o) => o.kind)], ['PROBLEMS', ['unexplained']]);
  const allocEv = (refs, inflow) => ({ tx: '0x4', block: 26n, logIndex: 3, name: 'Allocated', args: { id: 1n, refs, inflow, opex: 0n, reserve: 0n, investFrom: 0n, investTo: inflow } });
  const st1 = { ...state, allocationCount: 1n, investTotal: 2_110_000n, recordedBalance: 2_110_000n };
  const goodRef = buildReport({ ...base, state: st1, facts: [gate, seed, fact('0x4', 26n, [], [], [allocEv([{ authorizer: OWNER, nonce: NONCE, amount: 10_000n }], 2_110_000n)])] });
  const badRef = buildReport({ ...base, state: st1, facts: [gate, seed, fact('0x4', 26n, [], [], [allocEv([{ authorizer: OWNER, nonce: NONCE, amount: 20_000n }], 2_110_000n)])] });
  eq(g, 'an Allocated ref that matches an x402 payment (authorizer, nonce, amount) is backed; one with another amount is not -> PROBLEMS',
    [goodRef.status, goodRef.allocations[0].refs[0].backed, badRef.status, badRef.allocations[0].refs[0].backed], ['OK', true, 'PROBLEMS', false]);
  const directIn = fact('0x5', 27n, [{ tx: '0x5', block: 27n, logIndex: 1, from: CUST, amount: 500_000n, kind: 'eip3009-direct', via: null, nonce: NONCE, self: false, label: LABELS.direct }]);
  const withDirect = buildReport({ ...base, facts: [gate, seed, directIn], state: { ...state, usdcBalance: 2_610_000n } });
  eq(g, 'F1: an eip3009-direct inflow is not revenue: revenue stays 0.01, eip3009Direct 0.50 labelled, status OK',
    [withDirect.status, withDirect.totals.revenueX402.usd, withDirect.totals.eip3009Direct.usd, withDirect.totals.eip3009Direct.label, withDirect.inflows.at(-1).label], ['OK', '0.01', '0.50', LABELS.direct, LABELS.direct]);
  const down = [{ step: 'receipt', error: 'HttpRequestError' }];
  const unv = buildReport({ ...base, unverified: down });
  eq(g, 'F10: the cross provider unread, every other check passes -> UNVERIFIED (never OK), the cross check fails naming the step',
    [unv.status, unv.checks[0].pass, /receipt: HttpRequestError/.test(unv.checks[0].detail), unv.unverified], ['UNVERIFIED', false, true, down]);
  eq(g, 'F10: unread cross + a provider difference before it -> MISMATCH; unread cross + a failed check -> PROBLEMS',
    [buildReport({ ...base, unverified: down, mismatches: [{ what: 'state' }] }).status, buildReport({ ...base, unverified: down, facts: [gate] }).status], ['MISMATCH', 'PROBLEMS']);
}

/** readState over a fake provider with two tokens of different decimals and feeds: each value lands on its own token. */
async function twoTokens() {
  const g = 'A pure';
  const [T1, T2, F1, F2, Z] = ['0x' + '11'.repeat(20), '0x' + '22'.repeat(20), '0x' + 'f1'.repeat(20), '0x' + 'f2'.repeat(20), '0x' + '00'.repeat(20)].map((a) => getAddress(a)); // not .map(getAddress): the index would be an EIP-1191 chainId
  const is = (c, a) => same(c.address, a);
  const io = {
    read: async (calls, block) => calls.map((c) => {
      if (block !== 77n) throw new Error('read at another block');
      switch (c.functionName) {
        case 'tokens': return [T1, T2];
        case 'usdc': return USDC;
        case 'owner': case 'agent': case 'opexWallet': return VAULT;
        case 'balanceOf': return is(c, USDC) ? 5n : is(c, T1) ? 100n : 200n;
        case 'symbol': return is(c, T1) ? 'ONE' : 'TWO';
        case 'uiMultiplier': return is(c, T1) ? 10n ** 18n : 2n * 10n ** 18n;
        case 'routes': return same(c.args[0], T1) ? [F1, Z, Z, 1, 8, 6] : [F2, Z, Z, 1, 18, 8];
        case 'latestRoundData': return is(c, F1) ? [9n, 111n, 3n, 1000n, 9n] : [8n, 222n, 4n, 2000n, 8n];
        default: return 0n;
      }
    }),
  };
  const st = await readState(io, VAULT, USDC, 77n);
  eq(g, 'readState, two tokens: each gets its own symbol, balance, uiMultiplier, route decimals and feed round (answer, updatedAt), all at the pinned block',
    st.tokens, [
      { address: T1, symbol: 'ONE', balance: 100n, decimals: 6, uiMultiplier: 10n ** 18n, feed: { address: F1, decimals: 8, answer: 111n, updatedAt: 1000n } },
      { address: T2, symbol: 'TWO', balance: 200n, decimals: 8, uiMultiplier: 2n * 10n ** 18n, feed: { address: F2, decimals: 18, answer: 222n, updatedAt: 2000n } },
    ]);
}

// ------------------------------------------------------------------ B. the real vault, in simulation

let pub; let C; let usdcDomain;
const TWA = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
  ],
};
const usdcCallAbi = parseAbi([
  'function transfer(address to, uint256 value) returns (bool)', 'function name() view returns (string)', 'function version() view returns (string)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
]);
const RELAYER = S.fresh();

async function x402Call(acct, to, value) {
  const msg = { from: acct.address, to, value, validAfter: 0n, validBefore: 2n ** 40n, nonce: keccak256(toHex(`${acct.address} ${value} ${Math.random()}`)) };
  const sig = await acct.signTypedData({ domain: usdcDomain, types: TWA, primaryType: 'TransferWithAuthorization', message: msg });
  const { r, s, v, yParity } = parseSignature(sig);
  return {
    nonce: msg.nonce,
    call: { from: RELAYER, to: USDC, data: encodeFunctionData({ abi: usdcCallAbi, functionName: 'transferWithAuthorization', args: [msg.from, to, value, 0n, msg.validBefore, msg.nonce, Number(v ?? BigInt(yParity + 27)), r, s] }) },
  };
}
const plain = (from, to, value) => ({ from, to: USDC, data: encodeFunctionData({ abi: usdcCallAbi, functionName: 'transfer', args: [to, value] }) });

let W; // the simulated world
async function world() {
  const T = S.times();
  const owner = throwaway();
  const customer = throwaway();
  const stranger = S.fresh();
  const roles = { owner: owner.address, agent: S.fresh(), opex: S.fresh() };
  const answer = (500_000n * 10n ** 16n) / (S.FIXTURE_QUOTE_OUT * 10n ** 6n);
  const p = S.vaultPrelude(C, { ...roles, time: T.open, answer });
  const vaultCall = (from, functionName, args) => ({ from, to: p.vault, data: encodeFunctionData({ abi: C.Vault.abi, functionName, args }) });
  const at = (k) => ({ time: toHex(T.open + BigInt(k) * 12n) });
  const funds = Object.fromEntries([owner.address, customer.address, stranger].map((a) => [S.slotOf(a), toHex(10n ** 9n, { size: 32 })]));
  const cust = await x402Call(customer, p.vault, 3_000_000n);
  const self = await x402Call(owner, p.vault, 10_000n);
  const blocks = [
    ...p.blocks,
    { blockOverrides: at(1), stateOverrides: { [USDC]: { stateDiff: funds } }, calls: [plain(owner.address, p.vault, 1_000_000n)] }, // seed 1.00
    { blockOverrides: at(2), calls: [vaultCall(roles.agent, 'allocate', [[]])] }, // #1: opex 0.10, reserve 0.30, invest 0.60
    { blockOverrides: at(3), calls: [cust.call, self.call, plain(stranger, p.vault, 500_000n)] }, // x402 3.00 + self 0.01 + stranger 0.50
    { blockOverrides: at(4), calls: [vaultCall(roles.agent, 'allocate', [[{ authorizer: customer.address, nonce: cust.nonce, amount: 3_000_000n }, { authorizer: owner.address, nonce: self.nonce, amount: 10_000n }]])] },
    { blockOverrides: at(5), calls: [vaultCall(roles.agent, 'buy', [NVDAC, 500_000n])] }, // [0, 0.50): #1
    { blockOverrides: at(6), calls: [vaultCall(roles.agent, 'buy', [NVDAC, 500_000n])] }, // [0.50, 1.00): #1 0.10 + #2 0.40
  ];
  const out = await pub.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: blocks, validation: false }, toHex(FIX)] });
  out.forEach((b, i) => { const f = b.calls.findIndex((c) => c.status !== '0x1'); if (f >= 0) harness(`world block ${i} call ${f} failed: ${b.calls[f].error?.message ?? b.calls[f].returnData}`); });
  const txOf = (bi) => out[bi].calls.map((c) => c.logs?.[0]?.transactionHash);
  return {
    T, blocks, out, answer, feed: p.feed, owner: owner.address, customer: customer.address, stranger, roles, vault: p.vault,
    tx: { seed: txOf(1)[0], alloc1: txOf(2)[0], cust: txOf(3)[0], self: txOf(3)[1], stranger: txOf(3)[2], alloc2: txOf(4)[0], buy1: txOf(5)[0], buy2: txOf(6)[0] },
    deployBlock: BigInt(out[0].number),
  };
}

const readCache = new Map();
const LEAKY_URL = 'https://rpc.example/v2/k3y-in-path'; // an RPC error message carries the URL: it must reach no report
/** A provider over the simulated world. f: faults (headDelta, chainId, tamper(rc), noReceipt(hash), receiptError, headError, stateError, state(s), logs(list)). */
function simIo(f = {}) {
  const raw = W.out.flatMap((b) => b.calls.flatMap((c) => c.logs ?? []))
    .map((l) => ({ ...l, blockNumber: BigInt(l.blockNumber), logIndex: Number(l.logIndex) }));
  const receipts = new Map();
  W.out.forEach((b, bi) => b.calls.forEach((c, ci) => {
    if (!c.logs?.length) return;
    const hash = c.logs[0].transactionHash;
    receipts.set(hash, {
      transactionHash: hash, from: W.blocks[bi].calls[ci].from, blockNumber: BigInt(b.number), status: c.status === '0x1' ? 'success' : 'reverted',
      logs: c.logs.map((l) => ({ ...l, blockNumber: BigInt(l.blockNumber), logIndex: Number(l.logIndex) })),
    });
  }));
  const stats = { logs: 0, receipts: 0, reads: 0 };
  const topicIs = (t, a) => !!t && same(`0x${t.slice(26)}`, a);
  const io = {
    stats,
    chainId: async () => f.chainId ?? 8453,
    head: async () => {
      if (f.headError) throw new Error(`HTTP request failed. URL: ${LEAKY_URL} Details: fetch failed`);
      return BigInt(W.out.at(-1).number) + 3n + (f.headDelta ?? 0n);
    },
    async logs({ address, event, args = {}, fromBlock, toBlock }) {
      stats.logs += 1;
      const topic0 = event ? toEventSelector(event) : null;
      const list = raw.filter((l) => same(l.address, address) && (!topic0 || l.topics[0] === topic0) && l.blockNumber >= fromBlock && l.blockNumber <= toBlock
        && (!args.from || topicIs(l.topics[1], args.from)) && (!args.to || topicIs(l.topics[2], args.to)));
      return f.logs ? f.logs(list) : list;
    },
    async receipt(hash) {
      stats.receipts += 1;
      if (f.receiptError) { const e = new Error(`HTTP request failed. URL: ${LEAKY_URL} Details: socket hang up`); e.name = 'HttpRequestError'; throw e; }
      const rc = receipts.get(hash);
      if (!rc || f.noReceipt?.(hash)) { const e = new Error(`Transaction receipt with hash "${hash}" could not be found.`); e.name = 'TransactionReceiptNotFoundError'; throw e; }
      const copy = structuredClone(rc);
      return f.tamper ? f.tamper(copy) : copy;
    },
    async read(calls) {
      stats.reads += 1;
      if (f.stateError) throw new Error(`HTTP request failed. URL: ${LEAKY_URL} Details: 503`);
      const key = show(calls.map((c) => [c.address, c.functionName, c.args ?? []]));
      if (!readCache.has(key)) {
        const blk = { blockOverrides: { time: toHex(W.T.open + 7n * 12n) }, calls: calls.map((c) => ({ to: c.address, data: encodeFunctionData(c) })) };
        const res = await pub.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: [...W.blocks, blk], validation: false }, toHex(FIX)] });
        const last = res.at(-1).calls;
        const bad = last.findIndex((c) => c.status !== '0x1');
        if (bad >= 0) throw new Error(`read ${calls[bad].functionName} failed`);
        readCache.set(key, last.map((c, i) => decodeFunctionResult({ abi: calls[i].abi, functionName: calls[i].functionName, data: c.returnData })));
      }
      const values = readCache.get(key);
      return f.state ? f.state(calls, values) : values;
    },
  };
  return io;
}
const verifierOn = (primary, cross, over = {}) => createVerifier({ primary, cross, chainId: 8453, vault: W.vault, usdc: USDC, providers: { primary: 'sim-a', cross: 'sim-b' }, facilitators: [RELAYER], ...over });
const runOn = async (primary, cross, over, runOpts) => { const r = await verifierOn(primary, cross, over).run(runOpts); written.push(show(r)); return r; };

async function real() {
  const g = 'B vault';
  const r = await runOn(simIo(), simIo(), { deployBlock: W.deployBlock });
  info.report = { status: r.status, totals: r.totals, checks: r.checks.map((c) => [c.pass, c.name]) };
  const t = r.totals;
  eq(g, 'status OK, every check passes', [r.status, r.checks.filter((c) => !c.pass).map((c) => c.name)], ['OK', []]);
  const nav = r.tokens.find((x) => same(x.address, NVDAC));
  eq(g, 'version 3: NVDAc carries its NAV feed at the pinned block: the vault route\'s feed and decimals, the answer (= the clPrice both buys recorded), updatedAt, uiMultiplier (= the buys\' multiplier)',
    [r.version, nav.feed.address, nav.feed.decimals, nav.decimals, nav.feed.answer, r.purchases.map((x) => x.clPrice), nav.feed.updatedAt, nav.uiMultiplier === r.purchases[0].multiplier && nav.uiMultiplier > 0n],
    [4, W.feed, 8, 8, W.answer, [W.answer, W.answer], W.T.open, true]);
  eq(g, 'scanned from vault.deployBlock() to the lower head - 3', [r.deployBlock, r.block], [W.deployBlock, BigInt(W.out.at(-1).number)]);
  eq(g, 'revenue x402 3.01 = customer 3.00 + owner self-payment 0.01 (labelled); seed 1.00 (labelled); stranger 0.50 is other, not revenue',
    [t.revenueX402.usd, t.revenueX402.payments, t.revenueX402.customers.usd, t.revenueX402.selfPayment.usd, t.revenueX402.selfPayment.label, t.seed.usd, t.seed.label, t.otherInflow.usd, t.otherInflow.label],
    ['3.01', 2, '3.00', '0.01', LABELS.selfPayment, '1.00', LABELS.seed, '0.50', LABELS.other]);
  eq(g, 'v4: customerRevenue = x402 minus self-payments (3.00, 1 payment), selfPayment 0.01 (1 payment), as revenueX402 splits them',
    [t.customerRevenue.usd, t.customerRevenue.payments, t.selfPayment.usd, t.selfPayment.payments, t.customerRevenue.usd === t.revenueX402.customers.usd],
    ['3.00', 1, '0.01', 1, true]);
  eq(g, 'every inflow classed from its receipt: seed, x402 customer, x402 self, other',
    r.inflows.map((i) => [i.tx, i.kind, i.label]),
    [[W.tx.seed, 'seed', LABELS.seed], [W.tx.cust, 'x402', LABELS.x402], [W.tx.self, 'x402', LABELS.selfPayment], [W.tx.stranger, 'other', LABELS.other]]);
  eq(g, 'reserve 1.353 (0.30 + 1.053), opex out 0.20 (0.10 + 0.10, the daily cap), invest budget 2.957, invested 1.00, unallocated 0, 2 purchases',
    [t.reserve.usd, t.opexOut.usd, t.investBudget.usd, t.invested.usd, t.budgetLeft.usd, t.unallocated.usd, t.purchases], ['1.353', '0.20', '2.957', '1.00', '1.957', '0.00', 2]);
  eq(g, 'allocation #1 took the seed; #2 took the customer, the self-payment and the stranger; both refs backed by their x402 transfers',
    r.allocations.map((a) => [a.id, a.tx, a.inflows.map((i) => i.tx), a.refs.map((x) => [x.backed, x.tx])]),
    [[1n, W.tx.alloc1, [W.tx.seed], []], [2n, W.tx.alloc2, [W.tx.cust, W.tx.self, W.tx.stranger], [[true, W.tx.cust], [true, W.tx.self]]]]);
  eq(g, 'USDC out: the two opex transfers and the two buys, nothing unexplained', r.outflows.map((o) => [o.tx, o.kind, o.amount.raw]),
    [[W.tx.alloc1, 'opex', 100_000n], [W.tx.alloc2, 'opex', 100_000n], [W.tx.buy1, 'buy', 500_000n], [W.tx.buy2, 'buy', 500_000n]]);
  const [b1, b2] = r.purchases;
  eq(g, 'purchase 1: NVDAc, 0.50 in, tokens out > 0, tx, allocation #1, fundedBy the seed (exact)',
    [b1.symbol, b1.token, b1.amountIn.usd, b1.amountOut > 0n, b1.tx, b1.allocations, b1.fundedBy.map((x) => [x.tx, x.kind, x.amount, x.basis])],
    ['NVDAc', getAddress(NVDAC), '0.50', true, W.tx.buy1, [1n], [[W.tx.seed, 'seed', 500_000n, 'exact']]]);
  eq(g, 'purchase 2 spans both allocations: 100000 from #1 (seed, exact) and 400000 from #2 split pro rata over its three inflows (approx)',
    [b2.allocations, b2.fundedByAllocation.map((x) => [x.id, x.amount]), b2.fundedBy.map((x) => [x.tx, x.amount, x.basis])],
    [[1n, 2n], [[1n, 100_000n], [2n, 400_000n]], [[W.tx.seed, 100_000n, 'exact'], [W.tx.cust, 341_880n, 'approx'], [W.tx.self, 1_139n, 'approx'], [W.tx.stranger, 56_981n, 'approx']]]);
  eq(g, 'the report states the revenue rule: the facilitator signers used, the settle record size', [r.revenueRule.facilitators, r.revenueRule.settleRecord, /facilitator signer/.test(r.revenueRule.rule)], [[getAddress(RELAYER)], 0, true]);

  // Hermes T8 F1/F2 on the real vault: the same world, the relayer not a known facilitator.
  const nofac = await runOn(simIo(), simIo(), { facilitators: [] });
  eq(g, 'F1: relayer not a facilitator signer -> the customer 3.00 and the owner 0.01 are eip3009-direct, not revenue (owner still self-payment); revenue 0; refs still backed, OK',
    [nofac.status, nofac.totals.revenueX402.usd, nofac.totals.eip3009Direct.usd, nofac.totals.eip3009Direct.selfPayment.usd, nofac.inflows.filter((i) => i.kind === 'eip3009-direct').map((i) => [i.tx, i.label]), nofac.allocations[1].refs.map((x) => x.backed)],
    ['OK', '0.00', '3.01', '0.01', [[W.tx.cust, LABELS.direct], [W.tx.self, LABELS.selfPayment]], [true, true]]);
  const rec = await runOn(simIo(), simIo(), { facilitators: [] }, { settled: [W.tx.cust.toUpperCase().replace('0X', '0x')] });
  eq(g, 'F2: the customer\'s tx hash in the server settle record (any case) -> x402 via settle-record, revenue 3.00; the owner\'s stays direct',
    [rec.status, rec.totals.revenueX402.usd, rec.inflows.find((i) => i.tx === W.tx.cust).via, rec.inflows.find((i) => i.tx === W.tx.self).kind, rec.revenueRule.settleRecord], ['OK', '3.00', 'settle-record', 'eip3009-direct', 1]);
  const dep = await runOn(simIo(), simIo(), { deployer: W.stranger });
  eq(g, 'the deployer from the deploy record is a builder next to the owner: its plain 0.50 becomes builder seed (the owner\'s 1.00 stays seed)',
    [dep.totals.seed.usd, dep.totals.otherInflow.usd, dep.builders], ['1.50', '0.00', [getAddress(W.owner), getAddress(W.stranger)]]);

  const nv = r.tokens.find((x) => x.symbol === 'NVDAc');
  eq(g, 'B20 balanceOf(vault) = the tokens both purchases received, no warning', [nv.balance, nv.balance === b1.amountOut + b2.amountOut, r.warnings], [nv.balance, true, []]);
  record(g, 'the report names providers by label only', r.providers?.primary === 'sim-a' && r.providers?.cross === 'sim-b' && providerLabel('https://a.rpc-one.example/v2/k3y?k=1') === 'rpc-one.example', show(r.providers));

  // The memo: logs and receipts SAFE_DEPTH behind the pin are kept; a rerun does not rescan from the deploy block.
  const p = simIo();
  const v = verifierOn(p, simIo(), { chunk: 2n, depth: 0n });
  const once = await v.run();
  const logs1 = p.stats.logs; const rc1 = p.stats.receipts;
  const twice = await v.run();
  record(g, 'second run on the same verifier: same report, no getLogs from the deploy block again, receipts kept (depth 0 in this test)',
    show(twice) === show(once) && once.status === 'OK' && p.stats.logs === logs1 && p.stats.receipts === rc1 && logs1 > 3, `getLogs ${logs1} then ${p.stats.logs - logs1}, receipts ${rc1} then ${p.stats.receipts - rc1}`);
}

// ------------------------------------------------------------------ C. providers disagree, RPC failures

async function cross() {
  const g = 'C cross';
  const amountTamper = (hash) => (rc) => {
    if (rc.transactionHash !== hash) return rc;
    const l = rc.logs.find((x) => same(x.address, USDC) && x.topics[0] === toEventSelector(vUsdcAbi.find((e) => e.name === 'Transfer')));
    l.data = encodeAbiParameters([{ type: 'uint256' }], [BigInt(l.data) + 1n]);
    return rc;
  };
  const tampered = await runOn(simIo(), simIo({ tamper: amountTamper(W.tx.seed) }));
  eq(g, 'the second provider\'s receipt of the seed says another amount -> MISMATCH naming that tx', [tampered.status, tampered.mismatches.map((m) => [m.what, m.tx])], ['MISMATCH', [['receipt', W.tx.seed]]]);
  const missing = await runOn(simIo(), simIo({ noReceipt: (h) => h === W.tx.buy2 }), { tries: 0 });
  eq(g, 'the second provider has no receipt for a purchase -> MISMATCH', [missing.status, missing.mismatches.map((m) => [m.what, m.tx])], ['MISMATCH', [['receipt', W.tx.buy2]]]);
  const usdcIndex = (calls) => calls.findIndex((c) => c.functionName === 'balanceOf' && same(c.address, USDC));
  const richer = await runOn(simIo(), simIo({ state: (calls, values) => { const i = usdcIndex(calls); return i < 0 ? values : values.map((x, j) => (j === i ? x + 1n : x)); } }));
  eq(g, 'the second provider reads another USDC balance at the pinned block -> MISMATCH (state)', [richer.status, richer.mismatches.map((m) => m.what)], ['MISMATCH', ['state']]);
  const roundOf = (calls) => calls.some((c) => c.functionName === 'latestRoundData');
  const navOff = await runOn(simIo(), simIo({ state: (calls, values) => (roundOf(calls) ? values.map((x) => [x[0], x[1] + 1n, x[2], x[3], x[4]]) : values) }));
  eq(g, 'the second provider reads another NAV feed answer at the pinned block -> MISMATCH (state)', [navOff.status, navOff.mismatches.map((m) => m.what)], ['MISMATCH', ['state']]);
  const ghost = await runOn(simIo({ logs: (list) => list.map((l) => (l.transactionHash === W.tx.stranger ? { ...l, logIndex: l.logIndex + 50 } : l)) }), simIo());
  eq(g, 'a primary log that is not in its own receipt -> MISMATCH (logs; and the receipt\'s real log is missing from the scan)', [ghost.status, ghost.mismatches.map((m) => [m.what, m.tx])], ['MISMATCH', [['logs', W.tx.stranger], ['scan', W.tx.stranger]]]);
  // Hermes T8 F11: the receipt has a log about the vault's money that the primary's getLogs did not return.
  const isUsdcOut = (l) => same(l.address, USDC) && same(`0x${l.topics[1].slice(26)}`, W.vault);
  const noOut = await runOn(simIo({ logs: (list) => list.filter((l) => !(l.transactionHash === W.tx.buy1 && isUsdcOut(l))) }), simIo());
  eq(g, 'F11: getLogs drops the USDC transfer out of a buy (the tx is still found by its Purchased) -> MISMATCH (scan) for that tx, not just PROBLEMS',
    [noOut.status, noOut.mismatches.map((m) => [m.what, m.tx])], ['MISMATCH', [['scan', W.tx.buy1]]]);
  const noEvent = await runOn(simIo({ logs: (list) => list.filter((l) => !(l.transactionHash === W.tx.buy2 && same(l.address, W.vault))) }), simIo());
  eq(g, 'F11: getLogs drops a vault event (the second Purchased; the tx is still found by its USDC out) -> MISMATCH (scan)',
    [noEvent.status, noEvent.mismatches.map((m) => [m.what, m.tx])], ['MISMATCH', [['scan', W.tx.buy2]]]);
  const dropSeed = await runOn(simIo({ logs: (list) => list.filter((l) => l.transactionHash !== W.tx.seed) }), simIo());
  eq(g, 'the log scan misses the seed transfer (both providers agree on what was read) -> PROBLEMS, never OK: balance and allocation checks fail',
    [dropSeed.status, dropSeed.checks.filter((c) => !c.pass).map((c) => c.name.split(' ')[0])], ['PROBLEMS', ['USDC', 'every']]);
  const lagging = await runOn(simIo(), simIo({ headDelta: -2n }));
  eq(g, 'the pin is the lower head - 3 (the second provider trails by 2 blocks)', lagging.block, BigInt(W.out.at(-1).number) - 2n);
  const refusal = async (p, c, over) => { try { await verifierOn(p, c, { tries: 0, ...over }).run(); return 'report'; } catch (e) { return e.message.split(':')[0].slice(0, 120); } };
  // Hermes T8 F10: the second provider failing gives a report from the primary, UNVERIFIED with the reason, never OK.
  const good = await runOn(simIo(), simIo());
  // A throw here is the bug under test (no report), not a harness failure: it becomes a report that fails every case.
  const reportOrThrow = async (...a) => { try { return await runOn(...a); } catch (e) { return { status: `THREW ${e.name}`, unverified: [], mismatches: [], totals: null, checks: [{ pass: null }], block: null }; } };
  const rcDown = await reportOrThrow(simIo(), simIo({ receiptError: true }), { tries: 0 });
  eq(g, 'F10: an RPC error on the second provider\'s receipts -> a report, status UNVERIFIED (not OK, not MISMATCH), reason { step receipt, error name }, totals as the primary reads them',
    [rcDown.status, rcDown.unverified, rcDown.mismatches, show(rcDown.totals) === show(good.totals), rcDown.checks[0].pass], ['UNVERIFIED', [{ step: 'receipt', error: 'HttpRequestError' }], [], true, false]);
  const headDown = await reportOrThrow(simIo(), simIo({ headError: true }), { tries: 0 });
  eq(g, 'F10: the second provider\'s head unreadable -> UNVERIFIED (step head), pinned at the primary head - 3',
    [headDown.status, headDown.unverified.map((u) => u.step), headDown.block], ['UNVERIFIED', ['head'], BigInt(W.out.at(-1).number)]);
  const stateDown = await reportOrThrow(simIo(), simIo({ stateError: true }), { tries: 0 });
  eq(g, 'F10: the second provider\'s state unreadable -> UNVERIFIED (step state); no receipt asked of it after that',
    [stateDown.status, stateDown.unverified.map((u) => u.step)], ['UNVERIFIED', ['state']]);
  const otherChain = await reportOrThrow(simIo(), simIo({ chainId: 1 }));
  eq(g, 'F10: the second provider serves another chain -> UNVERIFIED naming the chain, its data unused',
    [otherChain.status, otherChain.unverified], ['UNVERIFIED', [{ step: 'chainId', error: 'the cross provider serves chain 1, not 8453' }]]);
  record(g, 'F10: no UNVERIFIED report carries the RPC error message or its URL', [rcDown, headDown, stateDown].every((x) => !show(x).includes('rpc.example') && !show(x).includes('k3y')));
  eq(g, 'the primary failing -> no report at all (the server answers 503): a receipt error, another chain',
    [await refusal(simIo({ receiptError: true }), simIo()), await refusal(simIo({ chainId: 1 }), simIo())], ['HTTP request failed. URL', 'primary RPC serves chain 1, not 8453']);
  eq(g, 'a deploy record whose block is not vault.deployBlock() -> no report', await refusal(simIo(), simIo(), { deployBlock: W.deployBlock + 1n }), `deploy record block ${W.deployBlock + 1n} is not vault.deployBlock() ${W.deployBlock}`);

  // Receipts younger than the safe depth are read again on every run: a reorg after the first run is seen.
  let reorg = false;
  const cr = simIo({ tamper: (rc) => (reorg ? amountTamper(W.tx.buy1)(rc) : rc) });
  const v = verifierOn(simIo(), cr);
  const before = await v.run();
  reorg = true;
  const after = await v.run();
  written.push(show(after));
  eq(g, 'a receipt inside the safe depth is not kept: the same verifier sees the second provider change after a run -> OK then MISMATCH', [before.status, after.status], ['OK', 'MISMATCH']);
}

// ------------------------------------------------------------------ main

try {
  pure();
  await twoTokens();
  pub = chain.client(RPC, 8453);
  info.fixtureBlock = FIX;
  C = compileWithMocks();
  const [name, version] = await Promise.all(['name', 'version'].map((functionName) => pub.readContract({ address: USDC, abi: usdcCallAbi, functionName, blockNumber: FIX })));
  usdcDomain = { name, version, chainId: 8453, verifyingContract: USDC };
  W = await world();
  info.world = { vault: W.vault, deployBlock: W.deployBlock, txs: W.tx };
  await real();
  await cross();
} catch (e) {
  harness(e.stack ?? e.message);
}
finish(results.some((r) => !r.pass) ? 1 : 0);
