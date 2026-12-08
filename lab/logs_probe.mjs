import { createPublicClient, http, parseAbiItem } from 'viem';
import { base } from 'viem/chains';
const c = createPublicClient({ chain: base, transport: http((process.env.RPC ?? 'https://mainnet.base.org') ) });
const ev = parseAbiItem('event UIMultiplierUpdated(uint256 oldMultiplier, uint256 newMultiplier, uint256 effectiveAtTimestamp)');
const TOKEN = '0xb200000000000000000000397293Cb8cda9a10c5';
for (const span of [100n, 1000n, 2000n, 5000n]) {
  const to = 59802122n; try { const l = await c.getLogs({ address: TOKEN, event: ev, fromBlock: to - span, toBlock: to }); console.log('span', span, 'ok', l.length); }
  catch (e) { console.log('span', span, 'ERR', (e.details || e.shortMessage || '').slice(0, 150)); }
}
