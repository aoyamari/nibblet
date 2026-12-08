// One compiler setup for the test suite, the deploy script, Sourcify and the Basescan form.
// If these settings or source paths differ anywhere, the deployed bytecode is not the bytecode the suite tested.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { keccak256 } from 'viem';

const ROOT = new URL('..', import.meta.url).pathname;
const solc = createRequire(import.meta.url)('solc');

export const VAULT_SOURCE = 'contracts/Vault.sol';
export const VAULT_ID = `${VAULT_SOURCE}:Vault`;
const MOCKS_SOURCE = 'contracts/test/Mocks.sol';

// Only these settings reach the metadata hash inside the bytecode. outputSelection does not.
const SETTINGS = { optimizer: { enabled: true, runs: 200 }, evmVersion: 'cancun' };

// "0.8.28+commit.7893614a.Emscripten.clang" -> "0.8.28+commit.7893614a" (Sourcify and Basescan want this form)
export const SOLC_VERSION = solc.version().replace(/\.Emscripten.*$/, '');

const source = (f) => ({ content: readFileSync(ROOT + f, 'utf8') });

/** Standard JSON input for the vault alone: what Sourcify recompiles and what the Basescan form takes. */
export function vaultStdJsonInput() {
  return {
    language: 'Solidity',
    sources: { [VAULT_SOURCE]: source(VAULT_SOURCE) },
    settings: { ...SETTINGS, outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'metadata'] } } },
  };
}

function run(input) {
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors ?? []).filter((e) => e.severity === 'error');
  if (errors.length) throw new Error(`compile failed: ${errors.map((e) => e.formattedMessage).join('\n')}`);
  return out;
}

const artifact = (out, file, name) => {
  const c = out.contracts[file][name];
  return { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}`, layout: c.storageLayout };
};

/** Vault only, compiled from exactly the input that gets published. */
export function compileVault() {
  const out = run(vaultStdJsonInput());
  const vault = artifact(out, VAULT_SOURCE, 'Vault');
  return { solc: SOLC_VERSION, Vault: vault, initcodeHash: keccak256(vault.bytecode) };
}

/** Vault plus the test-only mocks. The vault bytecode must equal compileVault()'s; checked here, every time. */
export function compileWithMocks() {
  const out = run({
    language: 'Solidity',
    sources: { [VAULT_SOURCE]: source(VAULT_SOURCE), [MOCKS_SOURCE]: source(MOCKS_SOURCE) },
    settings: { ...SETTINGS, outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'storageLayout'] } } },
  });
  const vault = artifact(out, VAULT_SOURCE, 'Vault');
  const alone = compileVault();
  if (keccak256(vault.bytecode) !== alone.initcodeHash) throw new Error('vault bytecode changes when the mocks are compiled with it');
  return {
    solc: SOLC_VERSION,
    initcodeHash: alone.initcodeHash,
    Vault: vault,
    MockFeed: artifact(out, MOCKS_SOURCE, 'MockFeed'),
    MockToken: artifact(out, MOCKS_SOURCE, 'MockToken'),
    MockRouter: artifact(out, MOCKS_SOURCE, 'MockRouter'),
    MockLyingVault: artifact(out, MOCKS_SOURCE, 'MockLyingVault'),
  };
}
