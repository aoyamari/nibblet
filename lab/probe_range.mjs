// Read-only probe: head block, block time, and the largest topic-only getLogs window each public RPC accepts.
import { createPublicClient, http, parseAbiItem } from 'viem';
import { base } from 'viem/chains';

const rpcs = { publicnode: 'https://base-rpc.publicnode.com', basepublic: 'https://mainnet.base.org' };
const evs = [
  parseAbiItem('event UIMultiplierUpdated(uint256 oldMultiplier, uint256 newMultiplier, uint256 effectiveAtTimestamp)'),
  parseAbiItem('event MultiplierUpdated(uint256 multiplier)'),
];

for (const [name, url] of Object.entries(rpcs)) {
  const c = createPublicClient({ chain: base, transport: http(url, { timeout: 30_000, retryCount: 0 }) });
  const head = await c.getBlock();
  const old = await c.getBlock({ blockNumber: head.number - 100_000n });
  const bt = Number(head.timestamp - old.timestamp) / 100_000;
  console.log(name, 'head', head.number.toString(), new Date(Number(head.timestamp) * 1000).toISOString(), 'avg block time s', bt.toFixed(3));
  for (const span of [50_000n, 200_000n, 1_000_000n]) {
    const t0 = Date.now();
    try {
      const l = await c.getLogs({ events: evs, fromBlock: head.number - span, toBlock: head.number });
      console.log(' ', name, 'span', span.toString(), 'ok logs', l.length, `${Date.now() - t0}ms`);
    } catch (e) {
      console.log(' ', name, 'span', span.toString(), 'ERR', (e.details || e.shortMessage || e.message || '').toString().slice(0, 140));
    }
  }
}
