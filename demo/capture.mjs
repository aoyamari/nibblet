// Step 5: every browser scene with ONE headless Chrome, closed at the end: the cards (HTML rendered here), the vault
// and its transactions on Blockscout, the live dashboard scrolled slowly. Frames go straight into ffmpeg, one scroll
// position per frame, so a scene lasts exactly its planned length. READ ONLY: pages are only opened and scrolled.
// --preview: one PNG per scene in build/preview/, no video.
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
import { BUILD, CHROME, EXPLORER, FPS, H, SERVICE, VAULT, W, dir, run } from './lib.mjs';

const preview = process.argv.includes('--preview');
const timeline = JSON.parse(readFileSync(`${BUILD}timeline.json`, 'utf8'));
const facts = JSON.parse(readFileSync(`${BUILD}facts.json`, 'utf8'));
dir(`${BUILD}video/`);
dir(`${BUILD}preview/`);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (h) => `${h.slice(0, 6)}…${h.slice(-4)}`;

// ------------------------------------------------------------------ cards
const CSS = `
* { box-sizing: border-box; margin: 0; padding: 0; }
body { width: ${W}px; height: ${H}px; overflow: hidden; font-family: 'Noto Sans', 'DejaVu Sans', sans-serif; color: #e6edf3;
  background: radial-gradient(1200px 700px at 78% 12%, #12306e 0%, rgba(18,48,110,0) 60%), linear-gradient(160deg, #0b0f1a 0%, #0d1424 100%); }
.wrap { position: absolute; left: 140px; right: 140px; top: 96px; bottom: 190px; display: flex; flex-direction: column; justify-content: center; }
.kicker { font-size: 28px; letter-spacing: 0.08em; text-transform: uppercase; color: #8fb3ff; margin-bottom: 26px; }
h1 { font-size: 150px; font-weight: 800; letter-spacing: -0.02em; line-height: 1; }
h1 .dot { color: #3d7bff; }
h2 { font-size: 66px; font-weight: 750; line-height: 1.12; margin-bottom: 18px; }
.sub { font-size: 30px; color: #9fb0c8; margin-bottom: 40px; }
.lead { font-size: 46px; color: #c9d6ea; margin-top: 28px; max-width: 1400px; line-height: 1.25; }
.chips { display: flex; gap: 18px; margin-top: 56px; flex-wrap: wrap; }
.chips span { font-size: 28px; padding: 12px 24px; border: 2px solid #2c4a86; border-radius: 999px; color: #bcd0f5; background: rgba(61,123,255,0.08); }
.mono { font-family: 'DejaVu Sans Mono', monospace; }
.qs { list-style: none; margin-top: 30px; display: grid; gap: 30px; }
.qs li { display: flex; align-items: baseline; gap: 34px; font-size: 52px; font-weight: 700; }
.qs li .n { color: #3d7bff; font-size: 44px; width: 60px; }
.qs li small { display: block; font-size: 30px; font-weight: 400; color: #9fb0c8; margin-top: 8px; }
.bar { display: flex; height: 150px; border-radius: 18px; overflow: hidden; margin: 24px 0 40px; font-size: 32px; font-weight: 700; }
.bar div { display: flex; flex-direction: column; justify-content: center; padding: 0 30px; }
.bar small { font-size: 24px; font-weight: 400; opacity: 0.9; margin-top: 6px; }
.grid { display: grid; grid-template-columns: 1fr 1fr; gap: 22px 60px; font-size: 31px; line-height: 1.3; color: #d5e0f2; }
.grid b { color: #fff; }
.addr { margin-top: 36px; font-size: 27px; color: #8fa3c2; }
table { border-collapse: collapse; width: 100%; font-size: 34px; }
th { text-align: left; font-size: 24px; letter-spacing: 0.08em; text-transform: uppercase; color: #8fa3c2; padding: 0 20px 14px; }
td { padding: 17px 20px; border-top: 1px solid #22314f; vertical-align: middle; }
.go { color: #3fb950; font-weight: 800; } .nogo { color: #ff6b6b; font-weight: 800; } .skip { color: #e3b341; font-weight: 700; } .muted { color: #9fb0c8; }
.big { display: grid; grid-template-columns: 300px 1fr; gap: 26px 40px; align-items: baseline; margin-top: 20px; }
.big .v { font-size: 84px; font-weight: 800; text-align: right; }
.big .k { font-size: 38px; color: #d5e0f2; } .big .k small { display: block; font-size: 26px; color: #8fa3c2; margin-top: 4px; }
.note { margin-top: 44px; font-size: 34px; line-height: 1.35; padding: 26px 32px; border-left: 6px solid #e3b341; background: rgba(227,179,65,0.08); }
code.url { display: inline-block; margin-top: 50px; font-size: 34px; padding: 18px 28px; border-radius: 12px; background: rgba(255,255,255,0.06); border: 2px solid #2c4a86; }
`;
const page = (body) => `<!doctype html><html><head><meta charset="utf-8"><style>${CSS}</style></head><body><div class="wrap">${body}</div></body></html>`;

const decisionRows = () => facts.run.buys.map((b) => {
  const verdict = b.verdict === 'GO' ? '<span class="go">GO</span>' : b.verdict ? '<span class="nogo">NO_GO</span>' : '<span class="muted">not run</span>';
  const why = b.verdict === 'NO_GO'
    ? `${esc(b.reasons.join(', '))}: feed ${(Number(b.feedAgeSec) / 3600).toFixed(1)} h old`
    : b.why === 'BUDGET_LEFT_UNDER_MINIMUM' ? 'budget left under the $0.50 minimum' : b.verdict === 'GO' ? 'market, feed, route, fill and vault checks pass' : esc(b.why ?? '');
  const result = b.decision === 'sent' ? `<span class="go">bought $${esc(b.usd)}</span>` : `<span class="skip">skipped</span> <span class="muted">($${esc(b.usd)})</span>`;
  return `<tr><td><b>${esc(b.symbol)}</b></td><td>${verdict}</td><td class="muted">${why}</td><td>${result}</td></tr>`;
}).join('');

const CARDS = {
  title: () => page(`
    <div class="kicker">Base Stocks Maxxing hackathon · Agentic track</div>
    <h1>Nibblet<span class="dot">.</span></h1>
    <p class="lead">A paid pre-trade check for agents that buy tokenized stocks on Base.</p>
    <div class="chips"><span>x402 · $${facts.priceUsd} per check</span><span>Base mainnet</span><span class="mono">vault ${short(VAULT)}</span></div>`),
  problem: () => page(`
    <h2>A plain swap never asks</h2>
    <ol class="qs">
      <li><span class="n">1</span><div>Is the U.S. market open?<small>NYSE hours, holidays, early closes</small></div></li>
      <li><span class="n">2</span><div>Is the Chainlink NAV feed fresh?<small>a stale feed is a stale price</small></div></li>
      <li><span class="n">3</span><div>What premium does the pool charge?<small>the DEX fill against the NAV feed, per share</small></div></li>
    </ol>`),
  vault: () => page(`
    <h2>The vault: split on chain, no withdraw</h2>
    <div class="bar">
      <div style="flex:30;background:#1f3b75">30% reserve<small>stays in the vault</small></div>
      <div style="flex:10;min-width:330px;background:#6b4f12">10% opex<small>at most $0.20 a UTC day</small></div>
      <div style="flex:60;background:#1d5c35">60% invest budget<small>what the agent may spend</small></div>
    </div>
    <div class="grid">
      <div><b>Per-token cap:</b> 40% of the cumulative invest budget</div>
      <div><b>Minimum buy:</b> $0.50</div>
      <div><b>Every buy re-checked:</b> allowlist, feed under 4 h, budget, cap, fill within ±2% of the feed</div>
      <div><b>First allocation:</b> $${esc(facts.allocation.inflow)} in: $${esc(facts.allocation.reserve)} reserve, $${esc(facts.allocation.opex)} opex, $${esc(facts.allocation.invest)} invest</div>
    </div>
    <div class="addr mono">Vault ${VAULT} · Base mainnet</div>`),
  agent: () => page(`
    <h2>The agent buys only on GO</h2>
    <p class="sub">First live run: 9 Dec 2026, 15:12 UTC, started by the builder · allocate $${esc(facts.allocation.inflow)} sent first</p>
    <table><tr><th>token</th><th>preflight</th><th>why</th><th>result</th></tr>${decisionRows()}</table>`),
  honest: () => page(`
    <h2>Where it stands</h2>
    <div class="big">
      <div class="v">$${esc(facts.customerRevenue)}</div><div class="k">customer revenue</div>
      <div class="v">$${esc(facts.selfPayment)}</div><div class="k">self-payment by the builder<small>the one x402 payment so far: a test, not customer revenue</small></div>
      <div class="v">$${esc(facts.seed)}</div><div class="k">builder seed<small>funded the first buys; not revenue</small></div>
    </div>
    <div class="note">The GO gate is enforced by the agent, not the contract. The contract enforces the allowlist, budget, cap, feed age and the ±2% fill.</div>
    <div class="addr">Live from /verify.json at block ${esc(facts.block)}, status ${esc(facts.status)}</div>`),
  close: () => page(`
    <h1>Nibblet<span class="dot">.</span></h1>
    <p class="lead">Check before you buy.</p>
    <code class="url mono">GET ${SERVICE}/preflight?token=NVDAc&amp;usd=0.5</code>
    <p class="sub" style="margin-top:28px">$${facts.priceUsd} per check over x402 · free: /health, /verify.json, /dashboard</p>
    <div class="addr mono">Vault ${VAULT} · Base mainnet</div>`),
};

// ------------------------------------------------------------------ recording
function encoder(out) {
  const ff = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', out], { stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '';
  ff.stderr.on('data', (d) => { err += d; });
  const done = new Promise((res, rej) => ff.on('close', (c) => (c === 0 ? res() : rej(new Error(`ffmpeg ${c}: ${err.slice(-300)}`)))));
  return {
    write: (buf) => (ff.stdin.write(buf) ? Promise.resolve() : new Promise((r) => ff.stdin.once('drain', r))),
    end: () => { ff.stdin.end(); return done; },
  };
}
const ease = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x < 0.5 ? 2 * x * x : 1 - (-2 * x + 2) ** 2 / 2);

/** seconds of frames from the page, scrolling from `from` to `to` (px) between holdStart and the end minus holdEnd. */
async function frames(p, enc, seconds, from, to, holdStart = 1, holdEnd = 1.2) {
  const n = Math.round(seconds * FPS);
  for (let i = 0; i < n; i++) {
    const x = (i / FPS - holdStart) / Math.max(0.1, seconds - holdStart - holdEnd);
    await p.evaluate((y) => window.scrollTo(0, y), Math.round(from + (to - from) * ease(x)));
    await enc.write(await p.screenshot({ type: 'jpeg', quality: 90 }));
  }
}
const badge = (p, text) => p.evaluate((t) => {
  const d = document.createElement('div');
  d.textContent = t;
  Object.assign(d.style, { position: 'fixed', right: '36px', bottom: '200px', zIndex: 2147483647, padding: '14px 24px', borderRadius: '12px',
    background: 'rgba(11,15,26,0.88)', color: '#fff', font: '600 28px "Noto Sans", sans-serif', boxShadow: '0 6px 24px rgba(0,0,0,0.35)' });
  document.body.appendChild(d);
}, text);
const maxScroll = (p) => p.evaluate(() => Math.max(0, document.documentElement.scrollHeight - window.innerHeight));

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--disable-dev-shm-usage', '--no-first-run', '--mute-audio'] });
try {
  const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1, locale: 'en-US', timezoneId: 'UTC', colorScheme: 'light' });
  const p = await ctx.newPage();
  for (const scene of timeline.scenes) {
    const out = `${BUILD}video/${scene.id}.raw.mp4`;
    const shot = `${BUILD}preview/${scene.id}.png`;
    if (scene.visual === 'card') {
      await p.setContent(CARDS[scene.id](), { waitUntil: 'load' });
      await p.evaluate(() => document.fonts.ready);
      await p.screenshot({ path: shot });
      if (!preview) run('ffmpeg', ['-v', 'error', '-y', '-loop', '1', '-framerate', String(FPS), '-i', shot, '-t', scene.length.toFixed(3),
        '-vf', 'fade=in:st=0:d=0.35', '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'stillimage', '-crf', '18', '-pix_fmt', 'yuv420p', out]);
    } else if (scene.visual === 'explorer-address') {
      await p.goto(`${EXPLORER}/address/${VAULT}?tab=tokens`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await p.getByText(/GOOGLC/i).first().waitFor({ timeout: 60_000 });
      await p.waitForTimeout(2500);
      await badge(p, 'Vault holdings · Blockscout, Base mainnet');
      const top = await p.getByText(/GOOGLC/i).first().evaluate((e) => e.getBoundingClientRect().top + window.scrollY);
      const to = Math.min(await maxScroll(p), Math.max(0, top - 520));
      if (preview) { await p.evaluate((y) => window.scrollTo(0, y), to); await p.screenshot({ path: shot }); continue; }
      const enc = encoder(out);
      await frames(p, enc, scene.length, 0, to, 1.2, 2);
      await enc.end();
    } else if (scene.visual === 'explorer-tx') {
      const txs = [['allocate', facts.allocation.tx], [`buy ${facts.purchases[0].symbol}`, facts.purchases[0].tx], [`buy ${facts.purchases[1].symbol}`, facts.purchases[1].tx]];
      const enc = preview ? null : encoder(out);
      const each = Math.round((scene.length / txs.length) * FPS) / FPS;
      for (const [i, [what, tx]] of txs.entries()) {
        await p.goto(`${EXPLORER}/tx/${tx}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        await p.getByText(/Tokens transferred/i).first().waitFor({ timeout: 60_000 });
        await p.waitForTimeout(2000);
        await badge(p, `${what} · ${short(tx)} · Blockscout`);
        if (preview) { if (i === 0) await p.screenshot({ path: shot }); continue; }
        const seconds = i < txs.length - 1 ? each : scene.length - each * (txs.length - 1);
        await frames(p, enc, seconds, 0, Math.min(await maxScroll(p), 160), 0.6, 0.8);
      }
      if (enc) await enc.end();
    } else if (scene.visual === 'dashboard') {
      await p.goto(`${SERVICE}/dashboard`, { waitUntil: 'load', timeout: 60_000 });
      await p.evaluate(() => { document.body.style.zoom = '1.25'; });
      await p.waitForTimeout(800);
      const to = await maxScroll(p);
      if (preview) { await p.screenshot({ path: shot }); continue; }
      const enc = encoder(out);
      await frames(p, enc, scene.length, 0, to, 1.5, 1.5);
      await enc.end();
    } else if (scene.visual !== 'terminal') {
      throw new Error(`scene ${scene.id}: unknown visual ${scene.visual}`);
    }
    console.log(`capture ${scene.id} (${scene.visual}): ${preview ? 'preview' : `${scene.length.toFixed(1)} s`}`);
  }
} finally {
  await browser.close();
}
