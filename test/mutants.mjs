// Mutation check for the T3 suite: each mutant is contracts/Vault.sol with one deliberate bug, run through the
// unchanged test/vault.sim.mjs in a throwaway copy of the project. SIMULATION ONLY, like the suite itself.
//
//   node test/mutants.mjs            writes evidence/t3_mutation_result.txt; exit 0 only if every mutant is caught
//
// Caught = the suite exits 1 with at least one [VAULT] failure and no [HARNESS] failure. A mutant that does not
// compile, or a harness failure, counts as INVALID (not caught), so a broken patch can never pass for a kill.
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = new URL('..', import.meta.url).pathname;

const STALE = `        (, int256 answer,, uint256 updatedAt,) = IFeed(r.feed).latestRoundData();
        if (answer <= 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > MAX_FEED_AGE) {
            return (StalePrice.selector, 0);
        }
`;
const MIN_BUY_LINE = '        if (usdIn < MIN_BUY) return (BelowMinimum.selector, 0);\n';
const EFFECTS = `        // Effects before the swap (CEI): a callback during the swap already sees this buy as spent.
        uint256 spentFrom = spentTotal;
        spentTotal = spentFrom + usdIn;
        spent[token] += usdIn;
        recordedBalance -= usdIn;

`;
const OUTFLOW_LINE = '        _checkOutflow(usdcBefore, usdIn);\n';

// [name, what it undoes, list of [old, new] replacements; every old must occur exactly once]
const MUTANTS = [
  ['order', 'StalePrice checked after BelowMinimum again (old R6 order; undoes Hermes #2)', [[STALE, ''], [MIN_BUY_LINE, MIN_BUY_LINE + STALE]]],
  ['open', 'allocate without _onlyAgentOrOwner (permissionless again; undoes Hermes #1)',
    [['    function allocate(Ref[] calldata refs) external nonReentrant returns (uint256 id) {\n        _onlyAgentOrOwner();\n', '    function allocate(Ref[] calldata refs) external nonReentrant returns (uint256 id) {\n']]],
  ['mult', 'expected amount times uiMultiplier (UI units instead of raw; undoes Hermes #4)',
    [['/ (price * 1e6);', '* IERC8056(token).uiMultiplier() / 1e18 / (price * 1e6);']]],
  ['minout', 'amountOutMinimum back to 0 (undoes audit #1)',
    [['_swap(r, token, usdIn, expected * (10_000 - DEVIATION_BPS) / 10_000);', '_swap(r, token, usdIn, 0);']]],
  ['guard', 'nonReentrant does nothing, CEI kept (undoes the lock of audit #3)',
    [['    modifier nonReentrant() {\n        if (_locked) revert Reentrancy();\n        _locked = true;\n        _;\n        _locked = false;\n    }', '    modifier nonReentrant() {\n        _;\n    }']]],
  ['cei', 'buy effects moved after the swap, lock kept (undoes the CEI of audit #3)',
    [[EFFECTS, ''], [OUTFLOW_LINE, OUTFLOW_LINE + EFFECTS.split('\n').slice(1).join('\n')]]],
  ['blackoutinv', 'setBlackout asserts the money invariants again (undoes audit #9)',
    [['        emit BlackoutSet(token, until);\n', '        emit BlackoutSet(token, until);\n        _checkInvariants();\n']]],
];

const source = readFileSync(`${ROOT}contracts/Vault.sol`, 'utf8');
const lines = [`T3 mutation check, ${new Date().toISOString()}. Simulation only (eth_simulateV1 on Base mainnet state).`,
  'Each mutant = contracts/Vault.sol with one deliberate bug, run through the unchanged test/vault.sim.mjs.', ''];
let allCaught = true;

for (const [name, what, edits] of MUTANTS) {
  let code = source;
  for (const [from, to] of edits) {
    const n = code.split(from).length - 1;
    if (n !== 1) throw new Error(`mutant ${name}: patch text found ${n} times; update the patch to the current Vault.sol`);
    code = code.replace(from, to);
  }
  const dir = mkdtempSync(join(tmpdir(), `vault-mutant-${name}-`));
  try {
    for (const p of ['contracts', 'lib', 'test', 'package.json']) cpSync(`${ROOT}${p}`, join(dir, p), { recursive: true });
    cpSync(`${ROOT}evidence`, join(dir, 'evidence'), { recursive: true, filter: (s) => !s.includes('base-std') });
    symlinkSync(`${ROOT}node_modules`, join(dir, 'node_modules'));
    writeFileSync(join(dir, 'contracts/Vault.sol'), code);
    const r = spawnSync('node', ['test/vault.sim.mjs'], { cwd: dir, encoding: 'utf8', timeout: 400_000 });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    const vaultFails = out.split('\n').filter((l) => l.startsWith('FAIL [VAULT]'));
    const harness = out.includes('FAIL [HARNESS]') || out.includes('compile failed') || r.status === 2 || r.status === null;
    const verdict = r.status === 1 && vaultFails.length > 0 && !harness ? 'CAUGHT' : r.status === 0 ? 'SURVIVED' : 'INVALID';
    if (verdict !== 'CAUGHT') allCaught = false;
    const tally = out.trim().split('\n').at(-1)?.split('|')[0].trim();
    console.log(`${verdict.padEnd(8)} ${name.padEnd(12)} exit ${r.status} | ${tally} | ${vaultFails.length} VAULT failures | ${what}`);
    lines.push(`== ${name}: ${verdict} (exit ${r.status}, ${tally}) | ${what}`, ...vaultFails, ...(verdict === 'INVALID' ? [out.slice(-600)] : []), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

lines.push(`Result: ${allCaught ? `all ${MUTANTS.length} mutants caught` : 'NOT all mutants caught'}.`);
writeFileSync(`${ROOT}evidence/t3_mutation_result.txt`, lines.join('\n') + '\n');
console.log(`\n${allCaught ? `all ${MUTANTS.length} mutants caught` : 'NOT all mutants caught'} | written to evidence/t3_mutation_result.txt`);
process.exit(allCaught ? 0 : 1);
