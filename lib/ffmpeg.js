'use strict';
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

let ffmpegPath = 'ffmpeg';
let ffprobePath = 'ffprobe';

/** Chocolatey puts a launcher on PATH. Use the real program so cancelling stops the actual encode. */
function resolveShim(name) {
  const text = (program, args) => spawnSync(program, args, { encoding: 'utf8', windowsHide: true }).stdout || '';
  const found = text('where.exe', [name]).split(/\r?\n/)[0].trim();
  if (!/chocolatey\\bin/i.test(found)) return found || null;
  // This prints the target but exits with an error code, which is expected.
  const target = /path to executable:\s*(.+)/i.exec(text(found, ['--shimgen-noop']))?.[1].trim();
  return target && fs.existsSync(target) ? target : found;
}

function locate(dir) {
  const find = (name) => (dir ? path.join(dir, `${name}.exe`) : resolveShim(name));
  const a = find('ffmpeg');
  const b = find('ffprobe');
  if (!a || !b || !fs.existsSync(a) || !fs.existsSync(b)) {
    throw new Error('ffmpeg and ffprobe were not found. Install them with "choco install ffmpeg-full", or set "ffmpegDir" in config.json.');
  }
  ffmpegPath = a;
  ffprobePath = b;
  return a;
}

/**
 * Runs ffmpeg and returns { promise, cancel }. The promise resolves with stdout.
 * With onProgress, stdout is ffmpeg's progress stream and seconds written are reported.
 */
function run(args, { cwd, onProgress, program = ffmpegPath } = {}) {
  const full = program === ffmpegPath
    ? ['-hide_banner', '-nostdin', '-v', 'error', ...(onProgress ? ['-progress', 'pipe:1', '-stats_period', '0.5'] : []), ...args]
    : args;
  const child = spawn(program, full, { cwd, windowsHide: true });
  let cancelled = false;
  const promise = new Promise((resolve, reject) => {
    const chunks = [];
    let stderr = '';
    let pending = '';
    child.stdout.on('data', (chunk) => {
      if (!onProgress) {
        chunks.push(chunk);
        return;
      }
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop();
      const update = {};
      for (const line of lines) {
        const [key, value] = line.trim().split('=');
        if (key === 'out_time_us' && Number(value) >= 0) update.seconds = Number(value) / 1e6;
        if (key === 'speed' && parseFloat(value)) update.speed = parseFloat(value);
      }
      if (Object.keys(update).length) onProgress(update);
    });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-6000); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (cancelled) reject(Object.assign(new Error('Cancelled'), { cancelled: true }));
      else if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(stderr.trim() || `ffmpeg stopped with code ${code}`));
    });
  });
  return { promise, cancel() { cancelled = true; child.kill(); } };
}

function ratio(text) {
  const [a, b] = String(text || '').split(/[/:]/).map(Number);
  return a > 0 && b > 0 ? a / b : 0;
}

async function probe(file) {
  const out = await run(['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { program: ffprobePath }).promise;
  const data = JSON.parse(out);
  const streams = data.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const info = {
    container: data.format.format_name,
    duration: Number(data.format.duration) || 0,
    startTime: Number(data.format.start_time) || 0,
    size: Number(data.format.size) || 0,
    video: null,
    audio: streams.filter((s) => s.codec_type === 'audio')
      .map((s) => ({ index: s.index, codec: s.codec_name, channels: s.channels || 2, language: s.tags?.language || '' })),
    subtitles: streams.filter((s) => s.codec_type === 'subtitle')
      .map((s) => ({ index: s.index, codec: s.codec_name, language: s.tags?.language || '' })),
  };
  if (v) {
    const rotation = Math.abs(Number(v.side_data_list?.find((d) => d.rotation !== undefined)?.rotation) || 0) % 180;
    const sar = ratio(v.sample_aspect_ratio) || 1;
    // Size as shown on screen: square pixels, rotation applied, even dimensions.
    let width = Math.floor((v.width * sar) / 2) * 2;
    let height = Math.floor(v.height / 2) * 2;
    if (rotation === 90) [width, height] = [height, width];
    info.video = {
      index: v.index,
      codec: v.codec_name,
      pixFmt: v.pix_fmt || '',
      width,
      height,
      squarePixels: Math.abs(sar - 1) < 0.001,
      fps: ratio(v.avg_frame_rate) || ratio(v.r_frame_rate) || 25,
      hdr: ['smpte2084', 'arib-std-b67'].includes(v.color_transfer),
    };
  }
  return info;
}

/** Tries a tiny encode with each GPU encoder; being compiled in does not mean the hardware exists. */
async function detectGpu() {
  for (const kind of ['nvenc', 'amf', 'qsv']) {
    const works = await Promise.all(['h264', 'hevc'].map((codec) => run([
      '-f', 'lavfi', '-i', 'color=s=640x360:d=0.2', '-pix_fmt', 'yuv420p', '-c:v', `${codec}_${kind}`, '-f', 'null', '-',
    ]).promise.then(() => true, () => false)));
    if (works.every(Boolean)) return kind;
  }
  return null;
}

module.exports = { locate, run, probe, detectGpu };
