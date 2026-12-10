// Shared by the demo build steps: the script parser, paths, and small process helpers. Read only toward the chain.
import { readFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

export const DEMO = new URL('.', import.meta.url).pathname;
export const ROOT = new URL('..', import.meta.url).pathname;
export const BUILD = `${DEMO}build/`;
export const OUT = `${DEMO}nibblet-demo.mp4`;
export const SERVICE = 'https://preflight.147-135-78-16.sslip.io';
export const VAULT = '0x66e05A882AB4C08E404c59E56399b74EE9A5626B';
export const SEND_RUN = 'evidence/agent/agent-8453-2026-12-09T15-12-20-466Z-3186012-1-send.json';
export const EXPLORER = 'https://base.blockscout.com';
export const W = 1920;
export const H = 1080;
export const FPS = 30;
export const LEAD_IN = 0.15; // seconds before a scene's narration (the TTS file adds its own short silence)
export const TAIL = 0.2; // and after it
export const VOICE = process.env.NIBBLET_VOICE || 'en-US-AriaNeural';
export const CHROME = process.env.NIBBLET_CHROME || '/usr/bin/google-chrome';

export const dir = (p) => { mkdirSync(p, { recursive: true }); return p; };

/**
 * demo/script.md -> [{ id, visual, shown, spoken, words: [{ shown, spoken }] }]. A scene is "## scene: id | visual"
 * and its narration the lines that start with "> ". "{a|b}" shows a and speaks b.
 */
export function parseScript(text = readFileSync(`${DEMO}script.md`, 'utf8')) {
  const scenes = [];
  let cur = null;
  for (const line of text.split('\n')) {
    const h = line.match(/^## scene: *([a-z0-9-]+) *\| *([a-z-]+) *$/);
    if (h) { cur = { id: h[1], visual: h[2], lines: [] }; scenes.push(cur); continue; }
    if (cur && line.startsWith('> ')) cur.lines.push(line.slice(2).trim());
  }
  return scenes.map(({ id, visual, lines }) => {
    const raw = lines.join(' ').replace(/\s+/g, ' ').trim();
    if (!raw) throw new Error(`scene ${id}: no narration`);
    // Tokens: a {shown|spoken} pair is one token; anything else splits on spaces.
    const words = [];
    for (const m of raw.matchAll(/\{([^|}]+)\|([^}]+)\}(\S*)|(\S+)/g)) {
      if (m[4] !== undefined) words.push({ shown: m[4], spoken: m[4] });
      else words.push({ shown: m[1] + m[3], spoken: m[2] + m[3] });
    }
    return {
      id, visual, words,
      shown: words.map((w) => w.shown).join(' '),
      spoken: words.map((w) => w.spoken).join(' '),
    };
  });
}

export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(' ')}... exit ${r.status}: ${(r.stderr || '').slice(-600)}`);
  return r.stdout;
}

export const duration = (file) => Number(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).trim());
