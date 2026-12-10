// dashboard-export.mjs (Paket 2): the agent timeline for GET /dashboard, exported where the preflight service can read
// it. READ ONLY toward the chain and the agent: it reads the agent's run log and send-run evidence (root-only, mode 600)
// and writes one checked, public file (mode 644): state/dashboard-<chainId>.json. Only what timelineOf/cleanTimeline
// keep is written (times, steps, verdicts, reason codes, amounts, token addresses, tx hashes): no path, no receipt, no
// detail text, no nonce. Written whole (temp file, fsync, rename), so the server never reads half a file.
//
//   node dashboard-export.mjs [chainId=8453] [--dir <project dir>] [--out <file>]
//
// Run by the agent unit after each cycle (deploy/stocksmaxxing-agent.service, ExecStopPost) or by hand. The agent's own
// files are never changed. Exit 0 written | 1 failed (the previous export, if any, stays).
import { closeSync, existsSync, fchmodSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { timelineOf } from './lib/dashboard.mjs';

const HERE = new URL('.', import.meta.url).pathname;

function argsOf(argv) {
  const out = { chainId: 8453, dir: HERE, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dir') out.dir = argv[++i];
    else if (argv[i] === '--out') out.out = argv[++i];
    else if (/^\d{1,10}$/.test(argv[i])) out.chainId = Number(argv[i]);
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  if (!out.dir) throw new Error('--dir needs a directory');
  return out;
}

/** The parsed run-log lines (a line that does not parse is skipped and counted). */
function runsOf(file) {
  if (!existsSync(file)) return { runs: [], bad: 0 };
  let bad = 0;
  const runs = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).flatMap((l) => {
    try { return [JSON.parse(l)]; } catch { bad += 1; return []; }
  });
  return { runs, bad };
}

/** The parsed evidence files of send runs on this chain (agent-<chainId>-*-send.json). */
function sendsOf(dir, chainId) {
  if (!existsSync(dir)) return [];
  const name = new RegExp(`^agent-${chainId}-.+-send\\.json$`);
  return readdirSync(dir).filter((f) => name.test(f)).sort().map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
}

function writeWhole(path, text) {
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'wx', 0o644); // 'wx': a temp file that already exists is not ours, and is left alone
  try {
    try {
      // Public on purpose (the server's user is not root). The open mode is cut by the umask, so set it on the fd
      // before any byte is written: the mode never depends on the umask, not even for the temp file.
      fchmodSync(fd, 0o644);
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* already gone */ } // any failure after the open: no temp file is left behind
    throw e;
  }
}

function main() {
  const a = argsOf(process.argv.slice(2));
  const { runs, bad } = runsOf(join(a.dir, 'state', `agent-${a.chainId}-runs.jsonl`));
  const sends = sendsOf(join(a.dir, 'evidence', 'agent'), a.chainId);
  const t = timelineOf({ runs, sends, chainId: a.chainId, exportedAt: new Date().toISOString() });
  const out = a.out ?? join(a.dir, 'state', `dashboard-${a.chainId}.json`);
  if (!existsSync(dirname(out))) throw new Error('the output directory does not exist');
  writeWhole(out, `${JSON.stringify(t)}\n`);
  console.log(`dashboard timeline ${a.chainId}: ${t.decisions.length} decision(s) from ${sends.length} send run(s), ${t.idle.reduce((s, d) => s + d.runs, 0)} idle run(s) over ${t.idle.length} day(s)${bad ? `, ${bad} unreadable run-log line(s) skipped` : ''}`);
}

try {
  main();
} catch (e) {
  // The message names no file: the export may run where its output is read by others.
  console.error(`dashboard export failed: ${e?.code ?? e?.name ?? 'Error'}`);
  process.exit(1);
}
