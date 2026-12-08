// Read-only: current ERC-8056 multiplier state for every Coinbase tokenized stock (B20 Asset) on Base mainnet.
// Writes ../evidence/multiplier_state.json. No signing, eth_call only.
import { createPublicClient, http, parseAbi, formatUnits } from 'viem';
import { base } from 'viem/chains';
import { writeFileSync } from 'node:fs';

const c = createPublicClient({
  chain: base,
  transport: http('https://base-rpc.publicnode.com', { timeout: 30_000, retryCount: 3, retryDelay: 1500 }),
  batch: { multicall: { batchSize: 4096 } },
});
const abi = parseAbi([
  'function uiMultiplier() view returns (uint256)',
  'function newUIMultiplier() view returns (uint256)',
  'function effectiveAt() view returns (uint256)',
]);
const WAD = 10n ** 18n;

const api = await (await fetch('https://api.coinbase.com/v1/tokenized-stocks?page_size=500')).json();
const tokens = api.tokens;
const head = await c.getBlock();
const headTs = head.timestamp;

const calls = tokens.flatMap((t) => ['uiMultiplier', 'newUIMultiplier', 'effectiveAt'].map((fn) => ({ address: t.contract_address, abi, functionName: fn })));
const res = [];
for (let i = 0; i < calls.length; i += 300) {
  res.push(...(await c.multicall({ contracts: calls.slice(i, i + 300), allowFailure: true, blockNumber: head.number })));
}

const rows = tokens.map((t, i) => {
  const [m, nm, ea] = res.slice(i * 3, i * 3 + 3);
  const ok = m.status === 'success' && nm.status === 'success' && ea.status === 'success';
  const mult = ok ? m.result : null, newMult = ok ? nm.result : null, eff = ok ? ea.result : null;
  return {
    symbol: t.symbol, address: t.contract_address, api_multiplier: t.multiplier,
    ok, error: ok ? undefined : [m, nm, ea].find((x) => x.status !== 'success')?.error?.shortMessage,
    multiplier: mult === null ? null : formatUnits(mult === 0n ? WAD : mult, 18),
    newMultiplier: newMult === null ? null : formatUnits(newMult, 18),
    effectiveAt: eff === null ? null : Number(eff),
    effectiveAtIso: eff ? new Date(Number(eff) * 1000).toISOString() : null,
    pending: eff !== null && eff > headTs,
    changedFromOne: mult !== null && mult !== 0n && mult !== WAD,
    everScheduled: eff !== null && eff > 0n,
  };
});

const summary = {
  head_block: head.number.toString(), head_time: new Date(Number(headTs) * 1000).toISOString(),
  tokens: rows.length, read_ok: rows.filter((r) => r.ok).length,
  pending_now: rows.filter((r) => r.pending).length,
  ever_scheduled: rows.filter((r) => r.everScheduled).length,
  multiplier_not_one: rows.filter((r) => r.changedFromOne).length,
  not_one_but_never_scheduled: rows.filter((r) => r.changedFromOne && !r.everScheduled).length,
};
writeFileSync(new URL('../evidence/multiplier_state.json', import.meta.url), JSON.stringify({ summary, rows }, null, 1));
console.log(JSON.stringify(summary, null, 1));
for (const r of rows.filter((r) => r.pending || r.everScheduled || r.changedFromOne).sort((a, b) => (b.effectiveAt ?? 0) - (a.effectiveAt ?? 0)))
  console.log([r.symbol, `mult=${r.multiplier}`, `new=${r.newMultiplier}`, `eff=${r.effectiveAtIso}`, r.pending ? 'PENDING' : '', `api=${r.api_multiplier}`].join(' '));
for (const r of rows.filter((r) => !r.ok)) console.log('READ_FAIL', r.symbol, r.error);
