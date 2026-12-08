import { createPublicClient, http, parseAbi } from 'viem';
import { base, baseSepolia } from 'viem/chains';
const c = { mainnet: createPublicClient({ chain: base, transport: http('https://mainnet.base.org') }), sepolia: createPublicClient({ chain: baseSepolia, transport: http('https://sepolia.base.org') }) };
const abi = parseAbi(['function isB20(address) view returns (bool)','function isB20Initialized(address) view returns (bool)','function getB20Address(uint8 variant,address sender,bytes32 salt) view returns (address)','function isActivated(bytes32) view returns (bool)','function admin() view returns (address)','function symbol() view returns (string)']);
const F='0xB20f000000000000000000000000000000000000', AR='0x8453000000000000000000000000000000000001';
const t=async(cl,a,fn,args=[])=>{try{return await cl.readContract({address:a,abi,functionName:fn,args})}catch(e){return 'ERR('+(e.shortMessage||e.message).split('\n')[0].slice(0,80)+')'}};
const addrs={NVDAc:'0xb20000000000000000000078ee7ce2fE4908108C', fakeB2:'0xb200000000000000000000000000000000001234', zero:'0x0000000000000000000000000000000000000000', randomEOA:'0x1111111111111111111111111111111111111111'};
for (const [n,cl] of Object.entries(c)) {
  console.log('==',n, 'factory code', (await cl.getCode({address:F}))??'none', 'AR code', (await cl.getCode({address:AR}))??'none');
  for (const [k,a] of Object.entries(addrs)) console.log(n,k,'isB20=',await t(cl,F,'isB20',[a]),'init=',await t(cl,F,'isB20Initialized',[a]),'symbol=',await t(cl,a,'symbol'));
  console.log(n,'getB20Address(ASSET, 0x1111.., 0x0)=',await t(cl,F,'getB20Address',[0,addrs.randomEOA,'0x'+'00'.repeat(32)]));
  console.log(n,'AR.admin=',await t(cl,AR,'admin'));
}
