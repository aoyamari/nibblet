// Read-only probe: multi-address getLogs on publicnode, historical eth_call depth, and API token count.
import { createPublicClient, http, parseAbi, parseAbiItem } from 'viem';
import { base } from 'viem/chains';

const c = createPublicClient({ chain: base, transport: http('https://base-rpc.publicnode.com', { timeout: 30_000, retryCount: 0 }) });
const FACTORY = '0xB20f000000000000000000000000000000000000';
const NVDAC = (await (await fetch('https://api.coinbase.com/v1/tokenized-stocks?page_size=500')).json());
const toks = NVDAC.tokens ?? [];
console.log('api tokens', toks.length, 'next_page_token' in NVDAC ? `next=${NVDAC.next_page_token}` : 'no next field', Object.keys(NVDAC));
const addrs = toks.map((t) => t.contract_address);
const nv = toks.find((t) => t.symbol === 'NVDAc')?.contract_address;
console.log('NVDAc', nv);

const evs = [
  parseAbiItem('event UIMultiplierUpdated(uint256 oldMultiplier, uint256 newMultiplier, uint256 effectiveAtTimestamp)'),
  parseAbiItem('event Announcement(address indexed caller, string id, string description, string uri)'),
];
const head = await c.getBlockNumber();
for (const n of [10, 100, addrs.length]) {
  try {
    const l = await c.getLogs({ address: addrs.slice(0, n), events: evs, fromBlock: head - 49_999n, toBlock: head });
    console.log('addresses', n, 'ok logs', l.length);
  } catch (e) { console.log('addresses', n, 'ERR', (e.details || e.shortMessage || '').toString().slice(0, 140)); }
}
const fab = parseAbi(['function isB20(address) view returns (bool)']);
for (const bn of [head - 1_000_000n, 60_000_000n, 55_000_000n, 50_000_000n, 45_000_000n, 40_000_000n, 30_000_000n]) {
  try { const r = await c.readContract({ address: FACTORY, abi: fab, functionName: 'isB20', args: [nv], blockNumber: bn }); console.log('isB20 at', bn.toString(), r); }
  catch (e) { console.log('isB20 at', bn.toString(), 'ERR', (e.details || e.shortMessage || '').toString().split('\n')[0].slice(0, 120)); }
}
