import { createPublicClient, http, parseAbi, formatUnits } from 'viem';
import { base } from 'viem/chains';
const c = createPublicClient({ chain: base, transport: http('https://base-rpc.publicnode.com') });
const abi = parseAbi(['function getRoundData(uint80) view returns (uint80,int256,uint256,uint256,uint80)']);
const FEED = '0x388b0dC46C0Fb05A74BeE0994fa5b02c6Fcca2eA'; const start = 36893488147419108416n;
for (let r = start; r < start + 8n; r++) {
  try { const x = await c.readContract({ address: FEED, abi, functionName: 'getRoundData', args: [r] }); console.log(r.toString(), formatUnits(x[1], 8), new Date(Number(x[3]) * 1000).toISOString()); }
  catch (e) { console.log(r.toString(), 'ERR', e.shortMessage); }
}
