import { Attribution } from 'ox/erc8021';
const show = (label, fn) => { try { console.log(label, JSON.stringify(fn())); } catch (e) { console.log(label, 'THROWS:', e.message.split('\n')[0]); } };
show('toDataSuffix(baseapp)          =', () => Attribution.toDataSuffix({ codes: ['baseapp'] }));
show('toDataSuffix(bc_b7k3p9da)      =', () => Attribution.toDataSuffix({ codes: ['bc_b7k3p9da'] }));
const docsOverviewExample = '0x07626173656170700080218021802180218021802180218021';
show('fromData(docs overview example)=', () => Attribution.fromData('0xa9059cbb' + docsOverviewExample.slice(2)));
show('fromData(correct baseapp)      =', () => Attribution.fromData('0xa9059cbb' + Attribution.toDataSuffix({ codes: ['baseapp'] }).slice(2)));
// weird inputs
for (const c of ['', 'bc_UPPER', 'bc_with,comma', 'bc_' + 'x'.repeat(300), 'bc_émoji🚀', ' bc_space ']) show(`toDataSuffix(${JSON.stringify(c).slice(0,30)})`, () => Attribution.toDataSuffix({ codes: [c] }));
show('toDataSuffix(two codes)        =', () => Attribution.toDataSuffix({ codes: ['bc_aaaa1111', 'bc_bbbb2222'] }));
show('fromData(comma code roundtrip) =', () => Attribution.fromData('0x' + Attribution.toDataSuffix({ codes: ['bc_with,comma'] }).slice(2)));
