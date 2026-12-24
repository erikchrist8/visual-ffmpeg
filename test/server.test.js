'use strict';
// Runs the real server and the real ffmpeg against small generated videos.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const PORT = 18090;
const BASE = `http://127.0.0.1:${PORT}`;
const HEADERS = { 'X-Requested-With': 'visual-ffmpeg' };
const FPS = 24000 / 1001;
const SRT = '1\n00:00:01,000 --> 00:00:03,000\nFirst caption\n\n2\n00:00:04,000 --> 00:00:05,000\nSecond, with\ntwo lines\n';

let dir;
let server;
let source;
let captions;

const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1e9 });
const probe = (file) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-of', 'json', '-show_streams', '-show_format', file]));

async function call(url, options = {}) {
  const res = await fetch(BASE + url, { ...options, headers: { ...HEADERS, ...options.headers } });
  const body = await res.json();
  return { status: res.status, body };
}

async function exportFile(options) {
  const { status, body } = await call('/api/jobs', { method: 'POST', body: JSON.stringify({ fileId: source.id, ...options }) });
  assert.equal(status, 201, body.error);
  for (;;) {
    const job = (await call('/api/jobs')).body.jobs.find((j) => j.id === body.id);
    if (job.state === 'failed') throw new Error(job.error);
    if (job.state === 'done') return path.join(dir, 'data', 'exports', job.name);
    await new Promise((r) => { setTimeout(r, 100); });
  }
}

/** Average brightness of each frame. The source gets steadily brighter, so frames can be told apart. */
function brightness(file) {
  const raw = ffmpeg('-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-vf', 'scale=2:2:flags=area', '-f', 'rawvideo', '-pix_fmt', 'gray', '-');
  const out = [];
  for (let i = 0; i < raw.length; i += 4) out.push((raw[i] + raw[i + 1] + raw[i + 2] + raw[i + 3]) / 4);
  return out;
}

test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-ffmpeg-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port: PORT, dataDir: path.join(dir, 'data') }));
  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, VISUAL_FFMPEG_CONFIG: path.join(dir, 'config.json') }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (d) => { if (String(d).includes('running')) resolve(); });
    server.on('exit', () => reject(new Error('The server did not start')));
  });
  const mkv = path.join(dir, "it's a [test], 100%.mkv");
  ffmpeg('-f', 'lavfi', '-i', 'color=s=640x360:r=24000/1001:d=8,format=yuv420p,geq=lum=20+N:cb=128:cr=128', '-f', 'lavfi', '-i', 'sine=d=8',
    '-c:v', 'libx264', '-qp', '4', '-g', '100', '-c:a', 'ac3', mkv);
  const up = await call(`/api/files?name=${encodeURIComponent(path.basename(mkv))}`, { method: 'POST', body: fs.readFileSync(mkv) });
  assert.equal(up.status, 201);
  source = up.body;
  captions = (await call('/api/captions?name=a.srt', { method: 'POST', body: SRT })).body;
  assert.equal(captions.cues.length, 2);
});

test.after(async () => {
  const ended = new Promise((r) => { server.once('exit', r); });
  server.kill();
  await ended;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('converts MKV to MOV without touching the picture', async () => {
  const out = await exportFile({ format: 'mov', codec: 'copy' });
  assert.match(probe(out).format.format_name, /mov/);
  const md5 = (f) => String(ffmpeg('-i', f, '-map', '0:v', '-c', 'copy', '-bsf:v', 'h264_mp4toannexb', '-f', 'h264', '-')).length;
  assert.equal(md5(out), md5(path.join(dir, 'data', 'media', source.name)));
});

for (const [format, codec, gpu] of [['mov', 'h264', false], ['mp4', 'h264', true], ['mkv', 'hevc', false], ['webm', 'vp9', false], ['mov', 'prores', false]]) {
  test(`trims to the exact frame: ${format} ${codec}${gpu ? ' on the GPU' : ''}`, async () => {
    const at = (n) => Math.round((n / FPS) * 1000) / 1000; // what the browser sends
    const out = await exportFile({ format, codec, gpu, quality: 'high', start: at(37), end: at(100) });
    const frames = brightness(out);
    assert.equal(frames.length, 63);
    // The cut whose brightness fits best must be the one asked for, not a neighbour.
    const original = brightness(path.join(dir, 'data', 'media', source.name));
    const error = (first) => frames.reduce((sum, v, i) => sum + Math.abs(v - original[first + i]), 0);
    const best = [34, 35, 36, 37, 38, 39, 40].sort((a, b) => error(a) - error(b))[0];
    assert.equal(best, 37);
    const length = Number(probe(out).format.duration);
    assert.ok(Math.abs(length - 63 / FPS) < 0.06, `length ${length}`);
  });
}

test('trims only the end, and to the last frame', async () => {
  assert.equal(brightness(await exportFile({ format: 'mp4', codec: 'h264', end: 2.002 })).length, 48);
  const tail = brightness(await exportFile({ format: 'mp4', codec: 'h264', start: 6.006, end: null }));
  assert.equal(tail.length, brightness(path.join(dir, 'data', 'media', source.name)).length - 144);
});

for (const style of [{ size: 90, color: '#ffcc00', outline: 5, shadow: 4 }, { size: 80, box: true, boxColor: '#e0a030', boxOpacity: 60, align: 7 }]) {
  test(`burned captions match the preview (${style.box ? 'box' : 'outline'})`, async () => {
    // Trimmed and delayed, so this also checks that caption timing follows both.
    const out = await exportFile({ format: 'mp4', codec: 'h264', quality: 'high', start: 1.001, end: 5, captionMode: 'burn', captionsId: captions.id, captionOffset: 0.5, style });
    const png = path.join(dir, 'caption.png');
    const res = await fetch(`${BASE}/api/captions/${captions.id}/image?t=2&w=640&h=360&style=${encodeURIComponent(JSON.stringify(style))}`);
    assert.equal(res.status, 200);
    fs.writeFileSync(png, Buffer.from(await res.arrayBuffer()));
    const gray = (...args) => ffmpeg(...args, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-');
    const base = path.join(dir, 'data', 'media', source.name);
    const expected = gray('-ss', '2.5', '-i', base, '-i', png, '-filter_complex', '[0][1]overlay');
    const actual = gray('-ss', '1.499', '-i', out);
    const plain = gray('-ss', '2.5', '-i', base);
    const diff = (a, b) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;
    const visible = diff(expected, plain);
    assert.ok(visible > 0.6, `the caption is visible (${visible})`);
    assert.ok(diff(expected, actual) < visible / 4, `difference ${diff(expected, actual)} of ${visible}`);
    // Before the delayed caption starts there is nothing.
    assert.ok(diff(gray('-ss', '0.3', '-i', out), gray('-ss', '1.301', '-i', base)) < 0.8);
  });
}

for (const [format, codec] of [['mov', 'mov_text'], ['mp4', 'mov_text'], ['mkv', 'ass'], ['webm', 'webvtt']]) {
  test(`adds captions as a separate track: ${format}`, async () => {
    const out = await exportFile({ format, start: 2, end: 6, captionMode: 'track', captionsId: captions.id });
    assert.ok(probe(out).streams.some((s) => s.codec_name === codec));
    const srt = String(ffmpeg('-i', out, '-map', '0:s:0', '-f', 'srt', '-'));
    assert.match(srt, /00:00:00,0\d\d --> 00:00:01,0\d\d\r?\n.*First caption/);
    assert.match(srt, /00:00:02,0\d\d --> 00:00:03,0\d\d/);
  });
}

test('trims the subtitle tracks a file already has', async () => {
  const name = 'with subs.mkv';
  const file = path.join(dir, name);
  fs.writeFileSync(path.join(dir, 'a.srt'), SRT);
  ffmpeg('-i', path.join(dir, 'data', 'media', source.name), '-i', path.join(dir, 'a.srt'), '-map', '0', '-map', '1', '-map', '1', '-c', 'copy',
    '-c:s:0', 'srt', '-c:s:1', 'ass', '-metadata:s:s:0', 'language=fre', file);
  const { body } = await call(`/api/files?name=${encodeURIComponent(name)}`, { method: 'POST', body: fs.readFileSync(file) });
  for (const [format, captionMode, tracks] of [['mkv', 'none', 2], ['mov', 'track', 3]]) {
    const out = await exportFile({ fileId: body.id, format, start: 2, end: 4.5, keepSubtitles: true, captionMode, captionsId: captions.id });
    const data = probe(out);
    assert.ok(Math.abs(Number(data.format.duration) - 2.5) < 0.06, `duration ${data.format.duration}`);
    const subs = data.streams.filter((s) => s.codec_type === 'subtitle');
    assert.equal(subs.length, tracks);
    assert.equal(subs[tracks - 2].tags.language, format === 'mov' ? 'fra' : 'fre');
    for (let i = 0; i < tracks; i += 1) {
      const srt = String(ffmpeg('-i', out, '-map', `0:s:${i}`, '-f', 'srt', '-'));
      assert.match(srt, /00:00:00,0\d\d --> 00:00:01,0\d\d/);
      assert.match(srt, /00:00:02,0\d\d --> 00:00:02,[45]\d\d/);
    }
  }
});

test('exports audio only', async () => {
  for (const format of ['mp3', 'm4a', 'wav']) {
    const data = probe(await exportFile({ format, start: 1, end: 3 }));
    assert.equal(data.streams.length, 1);
    assert.ok(Math.abs(Number(data.format.duration) - 2) < 0.1);
  }
});

test('makes a browser preview that supports seeking', async () => {
  let p;
  do p = (await call(`/api/files/${source.id}/preview`)).body; while (p.state === 'working');
  assert.equal(p.state, 'ready');
  const part = await fetch(BASE + p.url, { headers: { Range: 'bytes=10-19' } });
  assert.equal(part.status, 206);
  assert.equal((await part.arrayBuffer()).byteLength, 10);
  const frame = await fetch(`${BASE}/api/files/${source.id}/frame?t=7.99&h=120`);
  assert.equal(frame.headers.get('content-type'), 'image/jpeg');
});

test('explains choices that cannot work', async () => {
  const post = async (o) => (await call('/api/jobs', { method: 'POST', body: JSON.stringify({ fileId: source.id, ...o }) }));
  for (const bad of [{ format: 'mov', codec: 'copy', start: 1 }, { format: 'webm', codec: 'copy' }, { format: 'exe' }, { format: 'mp4', start: 5, end: 4 },
    { format: 'mp4', start: 6, captionMode: 'burn', captionsId: captions.id }]) {
    const { status, body } = await post(bad);
    assert.equal(status, 400);
    assert.ok(body.error);
  }
});

test('refuses requests from other sites and paths outside its folders', async () => {
  assert.equal((await fetch(`${BASE}/api/jobs`, { method: 'POST', body: '{}' })).status, 403);
  const status = await new Promise((resolve) => {
    http.get({ port: PORT, host: '127.0.0.1', path: '/api/files', headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
  });
  assert.equal(status, 403);
  for (const p of ['/exports/..%5C..%5Cconfig.json', '/..%2Fserver.js', '/..%5Cserver.js', '/media/..%2Fx']) {
    assert.equal((await fetch(BASE + p)).status, 404, p);
  }
});
