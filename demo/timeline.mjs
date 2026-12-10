// Step 2a (--scenes): build/scenes.json from script.md, for tts.py.
// Step 3: once the audio exists, each scene's start and length (lead-in + narration + tail, whole frames) in
// build/timeline.json, and the burned-in subtitles in build/subs.ass, timed from the TTS word boundaries.
import { readFileSync, writeFileSync } from 'node:fs';
import { BUILD, FPS, H, LEAD_IN, TAIL, W, dir, duration, parseScript } from './lib.mjs';

const scenes = parseScript();
if (process.argv.includes('--scenes')) {
  writeFileSync(`${dir(BUILD)}scenes.json`, JSON.stringify(scenes.map(({ id, visual, spoken }) => ({ id, visual, spoken }))));
  console.log(`scenes: ${scenes.map((s) => s.id).join(', ')}`);
  process.exit(0);
}

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const ts = (t) => {
  const cs = Math.max(0, Math.round(t * 100));
  return `${Math.floor(cs / 360000)}:${String(Math.floor(cs / 6000) % 60).padStart(2, '0')}:${String(Math.floor(cs / 100) % 60).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};

/** The shown tokens of a scene with their times: each TTS word boundary is matched, in order, to the spoken word it
 * reads, and lands on the token that word came from ({shown|spoken} tokens can hold several spoken words). */
function timedTokens(scene, bounds) {
  const spoken = scene.words.flatMap((w, tok) => w.spoken.split(' ').map((s) => ({ n: norm(s), tok })));
  const t = scene.words.map((w) => ({ text: w.shown, start: null, end: null }));
  let p = 0;
  for (const b of bounds) {
    const bn = norm(b.text);
    let j = -1;
    for (let k = p; k < Math.min(spoken.length, p + 6); k++) {
      const n = spoken[k].n;
      if (n && bn && (n === bn || n.startsWith(bn) || bn.startsWith(n))) { j = k; break; }
    }
    if (j < 0) j = Math.min(p, spoken.length - 1);
    const x = t[spoken[j].tok];
    x.start = x.start === null ? b.start : Math.min(x.start, b.start);
    x.end = Math.max(x.end ?? 0, b.end);
    p = j + 1;
  }
  for (let i = 0; i < t.length; i++) { // a token no boundary reached sits right after the one before it
    if (t[i].start === null) { t[i].start = i ? t[i - 1].end : 0; t[i].end = t[i].start; }
  }
  return t;
}

const MAX = 76; // characters per cue; longer wraps to a second line
const textOf = (ts) => ts.map((x) => x.text).join(' ');
const endsSentence = (w) => /[.?!:]$/.test(w) && !/^([A-Za-z]\.)+$/.test(w); // "U.S." is not an end

/** A sentence longer than MAX is cut at the comma nearest its middle (or the word nearest it), until every part fits. */
function chunk(ts) {
  if (ts.length < 2 || textOf(ts).length <= MAX) return [ts];
  const half = textOf(ts).length / 2;
  let best = -1; let bestScore = Infinity;
  for (let i = 1; i < ts.length; i++) {
    const left = textOf(ts.slice(0, i)).length;
    const right = textOf(ts.slice(i)).length;
    if (left < 14 || right < 14) continue;
    const score = Math.abs(left - half) - (/[,;:]$/.test(ts[i - 1].text) ? 18 : 0);
    if (score < bestScore) { bestScore = score; best = i; }
  }
  if (best < 0) best = Math.floor(ts.length / 2);
  return [...chunk(ts.slice(0, best)), ...chunk(ts.slice(best))];
}

/** Tokens into cues: per sentence, long ones cut, a short one joined to the next when both fit. */
function cues(tokens) {
  const sentences = [];
  let cur = [];
  for (const tok of tokens) { cur.push(tok); if (endsSentence(tok.text)) { sentences.push(cur); cur = []; } }
  if (cur.length) sentences.push(cur);
  const parts = sentences.flatMap(chunk);
  const out = [];
  for (const part of parts) {
    const last = out.at(-1);
    if (last && (textOf(last).length < 20 || textOf(part).length < 12) && textOf([...last, ...part]).length <= MAX) last.push(...part);
    else out.push([...part]);
  }
  return out.map((c) => ({ text: textOf(c), start: c[0].start, end: c.at(-1).end }));
}

const timeline = [];
const events = [];
let at = 0;
for (const s of scenes) {
  const audio = duration(`${BUILD}audio/${s.id}.mp3`);
  const length = Math.ceil((LEAD_IN + audio + TAIL) * FPS) / FPS;
  timeline.push({ id: s.id, visual: s.visual, start: at, length, audio });
  const cs = cues(timedTokens(s, JSON.parse(readFileSync(`${BUILD}audio/${s.id}.words.json`, 'utf8'))));
  cs.forEach((c, i) => {
    const start = at + LEAD_IN + c.start;
    const next = i + 1 < cs.length ? at + LEAD_IN + cs[i + 1].start - 0.04 : at + length - 0.1;
    const end = Math.min(at + LEAD_IN + c.end + 0.35, next);
    events.push(`Dialogue: 0,${ts(start)},${ts(end)},Sub,,0,0,0,,${c.text.replace(/[{}\\]/g, '')}`);
  });
  at += length;
}

const ass = `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Sub,Noto Sans,44,&H00FFFFFF,&H00FFFFFF,&H40101010,&H00000000,0,0,0,0,100,100,0,0,3,14,0,2,220,220,36,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`;
writeFileSync(`${BUILD}subs.ass`, ass);
writeFileSync(`${BUILD}timeline.json`, `${JSON.stringify({ total: at, fps: FPS, scenes: timeline }, null, 1)}\n`);
console.log(`timeline: ${timeline.map((x) => `${x.id} ${x.length.toFixed(1)}s`).join(', ')} | total ${at.toFixed(1)} s, ${events.length} subtitle cues`);
if (at < 120 || at > 180) console.log(`WARNING: total ${at.toFixed(1)} s is outside 2 to 3 minutes; change NIBBLET_RATE or the script`);
