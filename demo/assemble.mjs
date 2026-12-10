// Step 6: every scene cut to its planned length (1920x1080, 30 fps; a short recording holds its last frame), each
// narration placed after the lead-in, all joined, the subtitles burned in, then checked with ffprobe.
import { readFileSync, writeFileSync } from 'node:fs';
import { BUILD, FPS, H, LEAD_IN, OUT, W, dir, run } from './lib.mjs';

const timeline = JSON.parse(readFileSync(`${BUILD}timeline.json`, 'utf8'));
const norm = dir(`${BUILD}norm/`);
const ff = (args) => run('ffmpeg', ['-v', 'error', '-y', ...args]);

for (const s of timeline.scenes) {
  const len = s.length.toFixed(3);
  ff(['-i', `${BUILD}video/${s.id}.raw.mp4`, '-an', '-vf',
    `fps=${FPS},scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=0x0b0f1a,setsar=1,tpad=stop_mode=clone:stop_duration=${len}`,
    '-t', len, '-r', String(FPS), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', `${norm}${s.id}.mp4`]);
  ff(['-i', `${BUILD}audio/${s.id}.mp3`, '-af', `adelay=${Math.round(LEAD_IN * 1000)}:all=1,apad`, '-t', len, '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', `${norm}${s.id}.wav`]);
}
const list = (ext) => timeline.scenes.map((s) => `file '${norm}${s.id}.${ext}'`).join('\n');
writeFileSync(`${norm}video.txt`, `${list('mp4')}\n`);
writeFileSync(`${norm}audio.txt`, `${list('wav')}\n`);
ff(['-f', 'concat', '-safe', '0', '-i', `${norm}video.txt`, '-c', 'copy', `${BUILD}video.mp4`]);
ff(['-f', 'concat', '-safe', '0', '-i', `${norm}audio.txt`, '-c', 'copy', `${BUILD}audio.wav`]);
ff(['-i', `${BUILD}video.mp4`, '-i', `${BUILD}audio.wav`, '-map', '0:v', '-map', '1:a',
  '-vf', `ass=filename=${BUILD}subs.ass`, '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11',
  '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(FPS),
  '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-movflags', '+faststart', '-shortest', OUT]);

// The checks: length, size, an audio stream.
const probe = JSON.parse(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,size:stream=codec_type,codec_name,width,height,r_frame_rate,channels,sample_rate', '-of', 'json', OUT]));
const v = probe.streams.find((x) => x.codec_type === 'video');
const a = probe.streams.find((x) => x.codec_type === 'audio');
const d = Number(probe.format.duration);
const summary = { file: OUT, durationSec: Number(d.toFixed(2)), sizeMB: Number((Number(probe.format.size) / 1e6).toFixed(1)),
  video: v && `${v.codec_name} ${v.width}x${v.height} ${v.r_frame_rate}`, audio: a ? `${a.codec_name} ${a.sample_rate} Hz ${a.channels} ch` : null,
  planned: Number(timeline.total.toFixed(2)) };
writeFileSync(`${BUILD}probe.json`, `${JSON.stringify(summary, null, 1)}\n`);
const bad = [];
if (!v || v.width !== W || v.height !== H) bad.push(`video ${summary.video}`);
if (!a) bad.push('no audio stream');
if (d < 120 || d > 180) bad.push(`duration ${d.toFixed(1)} s outside 2 to 3 minutes`);
if (Math.abs(d - timeline.total) > 0.5) bad.push(`duration ${d.toFixed(2)} s vs planned ${timeline.total.toFixed(2)} s`);
console.log(`assemble: ${JSON.stringify(summary)}`);
if (bad.length) { console.error(`CHECK FAILED: ${bad.join('; ')}`); process.exit(1); }
console.log('checks OK: 1920x1080, audio present, 2 to 3 minutes');
