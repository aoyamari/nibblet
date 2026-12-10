// Step 4: the terminal scenes, recorded live with vhs (ttyd + a headless browser of its own, run on its own, before
// capture.mjs opens one). Only free GETs: /health, /preflight without a payment (402), /verify.json. The prompt is a
// bare "$ ", the shell starts in an empty folder, and nothing prints the environment.
import { readFileSync, writeFileSync } from 'node:fs';
import { BUILD, FPS, H, SERVICE, W, dir, run } from './lib.mjs';

const timeline = JSON.parse(readFileSync(`${BUILD}timeline.json`, 'utf8'));
const work = dir(`${BUILD}term/`);
dir(`${BUILD}video/`);

const PF = '"$U/preflight?token=NVDAc&usd=0.5"';
// Each step: the command typed, its typing speed (ms per character), and how long to hold after its output.
const SCENES = {
  preflight: [
    { cmd: `U=${SERVICE}`, ms: 18, hold: 0.3, wait: false },
    { cmd: "curl -s $U/health | jq '{network, payTo, price, tokens}'", ms: 24, hold: 3.6 },
    { cmd: `curl -si ${PF} | head -n 1`, ms: 22, hold: 2.6 },
    { cmd: `curl -si ${PF} | grep -i '^payment-required' | cut -d' ' -f2 | base64 -di | jq '.accepts[0] | {scheme, network, amount, payTo}'`, ms: 15, hold: 0 },
  ],
  verify: [
    { cmd: `U=${SERVICE}`, ms: 12, hold: 0.2, wait: false },
    { cmd: 'curl -s $U/verify.json | jq \'{status, block, customerRevenue: .totals.customerRevenue.usd, selfPayment: .totals.selfPayment.usd, builderSeed: .totals.seed.usd, invested: .totals.invested.usd, purchases: [.purchases[] | "\\(.symbol) $\\(.amountIn.usd)"]}\'', ms: 11, hold: 0 },
  ],
};

for (const scene of timeline.scenes.filter((s) => s.visual === 'terminal')) {
  const steps = SCENES[scene.id];
  if (!steps) throw new Error(`no terminal steps for scene ${scene.id}`);
  const typed = steps.reduce((t, s) => t + (s.cmd.length * s.ms) / 1000 + 0.15 + s.hold, 0.4);
  const rest = Math.max(1, scene.length - typed); // the last output stays on screen; assemble.mjs trims or pads to the frame
  const out = `${BUILD}video/${scene.id}.raw.mp4`;
  const tape = [
    `Output "${out}"`,
    'Set Shell "bash"',
    'Set FontFamily "DejaVu Sans Mono"',
    'Set FontSize 25',
    `Set Width ${W}`,
    `Set Height ${H}`,
    'Set Padding 56',
    'Set Theme "Catppuccin Mocha"',
    `Set Framerate ${FPS}`,
    'Set WaitPattern /\\$\\s*$/',
    'Set WaitTimeout 30s',
    'Hide',
    `Type \`export PS1='$ ' HISTFILE=/dev/null; unset PROMPT_COMMAND; cd ${work} && clear\``,
    'Enter',
    'Sleep 700ms',
    'Show',
    'Sleep 400ms',
    ...steps.flatMap((s) => [
      `Type@${s.ms}ms \`${s.cmd}\``, 'Sleep 150ms', 'Enter',
      ...(s.wait === false ? [] : ['Wait']),
      ...(s.hold ? [`Sleep ${Math.round(s.hold * 1000)}ms`] : []),
    ]),
    `Sleep ${Math.round(rest * 1000)}ms`,
  ].join('\n');
  const tapeFile = `${BUILD}term-${scene.id}.tape`;
  writeFileSync(tapeFile, `${tape}\n`);
  run('vhs', ['-q', tapeFile], { cwd: work, timeout: 300_000, env: { ...process.env, VHS_NO_SANDBOX: 'true' } }); // root on the VPS: Chrome's sandbox refuses root; vhs only loads its local ttyd
  console.log(`terminal ${scene.id}: recorded (${scene.length.toFixed(1)} s planned)`);
}
