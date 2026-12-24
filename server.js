'use strict';
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const ff = require('./lib/ffmpeg');
const cap = require('./lib/captions');
const ex = require('./lib/export');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const MEDIA_EXT = new Set(['.mkv', '.mp4', '.mov', '.m4v', '.webm', '.avi', '.wmv', '.flv', '.ts', '.m2ts', '.mts', '.mpg', '.mpeg', '.vob', '.3gp', '.ogv', '.mxf', '.mp3', '.m4a', '.wav', '.flac', '.ogg', '.opus', '.aac', '.wma']);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4' };

function loadConfig() {
  const file = process.env.VISUAL_FFMPEG_CONFIG || path.join(ROOT, 'config.json');
  let user = {};
  if (fs.existsSync(file)) {
    try {
      user = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      throw new Error(`${file} is not valid JSON: ${err.message}. Write Windows paths with double backslashes.`);
    }
  }
  const c = { port: 8090, dataDir: 'data', mediaFolders: [], password: '', ffmpegDir: '', ...user };
  c.dataDir = path.resolve(ROOT, c.dataDir);
  c.mediaFolders = c.mediaFolders.map((f) => path.resolve(ROOT, f));
  return c;
}

// Started without a window (see setup.ps1), messages go to a file instead.
const logAt = process.argv.indexOf('--log');
if (logAt > 0) {
  const log = fs.openSync(path.resolve(ROOT, process.argv[logAt + 1] || 'server.log'), 'w');
  const write = (...args) => fs.writeSync(log, `${new Date().toISOString()} ${args.map((a) => a?.stack || a).join(' ')}\n`);
  console.log = write;
  console.error = write;
  process.on('uncaughtException', (err) => { write(err); process.exit(1); });
}

const config = loadConfig();
const DIR = {
  uploads: path.join(config.dataDir, 'media'),
  exports: path.join(config.dataDir, 'exports'),
  previews: path.join(config.dataDir, 'work', 'previews'),
  captions: path.join(config.dataDir, 'work', 'captions'),
  temp: path.join(config.dataDir, 'work', 'temp'),
};

const sha = (text) => crypto.createHash('sha1').update(text).digest('hex').slice(0, 20);
const httpError = (status, message) => Object.assign(new Error(message), { status });
const exists = (file) => fsp.access(file).then(() => true, () => false);

let gpu = null;
let fonts = ['Arial', 'Segoe UI', 'Verdana'];

// ---------- media library ----------

const files = new Map();
const probes = new Map();

async function scan() {
  const found = [];
  async function walk(dir, root, depth) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return; // for example an external drive that is unplugged
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 5 && !entry.name.startsWith('.') && full !== config.dataDir) await walk(full, root, depth + 1);
      } else if (MEDIA_EXT.has(path.extname(entry.name).toLowerCase())) {
        const stat = await fsp.stat(full).catch(() => null);
        if (!stat) continue;
        found.push({
          id: sha(`${full}|${stat.size}|${stat.mtimeMs}`),
          path: full,
          name: entry.name,
          folder: path.relative(root, dir),
          size: stat.size,
          modified: stat.mtimeMs,
          uploaded: root === DIR.uploads,
        });
      }
    }
  }
  for (const root of [DIR.uploads, ...config.mediaFolders]) await walk(root, root, 0);
  files.clear();
  for (const f of found.sort((a, b) => b.modified - a.modified)) files.set(f.id, f);
  return [...files.values()];
}

async function getFile(id) {
  if (!files.has(id)) await scan();
  return files.get(id) || Promise.reject(httpError(404, 'That file is no longer in the library.'));
}

function getInfo(file) {
  if (!probes.has(file.id)) {
    const p = ff.probe(file.path).catch(() => {
      throw httpError(422, 'ffmpeg could not read this file. It may be damaged or not a media file.');
    });
    probes.set(file.id, p);
    p.catch(() => probes.delete(file.id));
  }
  return probes.get(file.id);
}

const publicFile = ({ path: _, ...rest }) => rest;

function safeName(name, fallback) {
  const clean = path.basename(String(name || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')).replace(/[. ]+$/, '').slice(0, 150);
  return !clean || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean) ? fallback : clean;
}

async function freeName(dir, name, taken = () => false) {
  const { name: base, ext } = path.parse(name);
  for (let n = 1; ; n += 1) {
    const candidate = n === 1 ? name : `${base} (${n})${ext}`;
    if (!taken(candidate) && !(await exists(path.join(dir, candidate)))) return candidate;
  }
}

// ---------- browser previews ----------

const previews = new Map(); // key -> { state, progress, error }
const previewFile = (id, forced) => path.join(DIR.previews, `${id}${forced ? '-c' : ''}.mp4`);

async function preparePreview(file, forced) {
  const info = await getInfo(file);
  const plan = forced ? 'convert' : ex.previewPlan(info);
  if (plan === 'direct') return { state: 'ready', url: `/media/${file.id}` };
  const target = previewFile(file.id, forced);
  const url = `/preview/${file.id}${forced ? '?forced=1' : ''}`;
  if (await exists(target)) return { state: 'ready', url };

  const running = previews.get(target);
  if (running && running.state !== 'failed') return running;
  const entry = { state: 'working', progress: 0, plan };
  previews.set(target, entry);
  const partial = `${target}.partial`;
  const attempt = (useGpu) => ff.run(ex.previewArgs(info, plan, { input: file.path, output: partial, gpu: useGpu }), {
    onProgress: (p) => { if (p.seconds && info.duration) entry.progress = Math.min(1, p.seconds / info.duration); },
  }).promise;
  attempt(gpu)
    .catch((err) => (gpu && plan === 'convert' ? attempt(null) : Promise.reject(err)))
    .then(() => fsp.rename(partial, target))
    .then(() => previews.delete(target))
    .catch((err) => {
      console.error(`Preview failed for ${file.name}: ${err.message}`);
      Object.assign(entry, { state: 'failed', error: err.message });
      fsp.rm(partial, { force: true }).catch(() => {});
    });
  return entry;
}

// ---------- short ffmpeg calls (frames and captions) ----------

let active = 0;
const waiting = [];
async function limited(work, isStale) {
  if (active >= 4) await new Promise((resolve) => { waiting.push(resolve); });
  active += 1;
  try {
    if (isStale()) throw httpError(499, 'Request closed');
    return await work();
  } finally {
    active -= 1;
    waiting.shift()?.();
  }
}

const captionSets = new Map();

async function saveCaptions(buffer, name) {
  const { cues, skipped } = cap.parseSrt(cap.decodeText(buffer));
  if (!cues.length) throw httpError(422, 'No captions were found in that file. Check that it is an SRT file.');
  const set = { id: sha(JSON.stringify(cues)), name: safeName(name, 'captions.srt'), cues, skipped };
  await fsp.writeFile(path.join(DIR.captions, `${set.id}.json`), JSON.stringify(set));
  captionSets.set(set.id, set);
  return set;
}

async function getCaptions(id) {
  if (!/^[0-9a-f]{20}$/.test(id || '')) throw httpError(400, 'Attach a caption file first.');
  if (!captionSets.has(id)) {
    const text = await fsp.readFile(path.join(DIR.captions, `${id}.json`), 'utf8')
      .catch(() => { throw httpError(404, 'That caption file is no longer available. Attach it again.'); });
    captionSets.set(id, JSON.parse(text));
  }
  return captionSets.get(id);
}

const images = new Map(); // ASS hash -> Promise<PNG>

// Captions are drawn by libass, exactly as in an export, onto a transparent frame.
// The filter leaves premultiplied, video-range colour; the tail turns that into a normal PNG.
const LEVELS = "clip((val-16)*255/218,0,255)";
// ffmpeg 8 and later skip unpremultiply unless the frames are tagged; older versions don't know the tag.
let alphaTag = '';
const captionTail = () => `${alphaTag}format=gbrap,unpremultiply=inplace=1,lutrgb=r='${LEVELS}':g='${LEVELS}':b='${LEVELS}',format=rgba`;

function captionImage(set, style, t, width, height, isStale) {
  const now = set.cues.filter((c) => c.start <= t && c.end > t).map((c) => ({ start: 0, end: 10, text: c.text }));
  const ass = cap.buildAss(now, style, width, height);
  const key = sha(`${width}x${height}${ass}`);
  if (!images.has(key)) {
    const job = limited(async () => {
      const name = `${key}.ass`;
      await fsp.writeFile(path.join(DIR.temp, name), ass);
      try {
        return await ff.run([
          '-f', 'lavfi', '-i', `color=c=black@0:s=${width}x${height}:r=25:d=1,format=rgba`,
          '-vf', `ass=${name}:alpha=1,${captionTail()}`, '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
        ], { cwd: DIR.temp }).promise;
      } finally {
        fsp.rm(path.join(DIR.temp, name), { force: true }).catch(() => {});
      }
    }, isStale);
    images.set(key, job);
    job.catch(() => images.delete(key));
    if (images.size > 300) images.delete(images.keys().next().value);
  }
  return images.get(key);
}

async function frameImage(file, t, height, isStale) {
  const info = await getInfo(file);
  if (!info.video) throw httpError(404, 'This file has no picture.');
  const time = Math.max(0, Math.min(t, info.duration - 1 / info.video.fps));
  const filters = [info.video.hdr && ex.HDR_TO_SDR, `scale=${Math.round((info.video.width / info.video.height) * height / 2) * 2}:${height}`].filter(Boolean);
  return limited(() => ff.run([
    ...(time > 0.002 ? ['-ss', (time - 0.002).toFixed(6)] : []), '-i', file.path, '-map', `0:${info.video.index}`,
    '-frames:v', '1', '-vf', filters.join(','), '-c:v', 'mjpeg', '-pix_fmt', 'yuvj420p', '-q:v', '4', '-f', 'image2pipe', 'pipe:1',
  ]).promise, isStale);
}

// ---------- exports ----------

const jobs = [];
let working = false;

async function addJob(body) {
  const file = await getFile(body.fileId);
  const info = await getInfo(file);
  const options = ex.resolveOptions(info, body);
  let cues = null;
  if (options.captionMode !== 'none') {
    const set = await getCaptions(body.captionsId);
    const offset = Math.max(-36000, Math.min(36000, Number(body.captionOffset) || 0));
    cues = cap.windowCues(set.cues, { offset, start: options.start, end: options.end });
    if (!cues.length) throw httpError(400, 'No captions fall inside the part you are exporting. Check the trim and the caption timing.');
  }
  const base = safeName(body.name, path.parse(file.name).name);
  const name = await freeName(DIR.exports, `${base}.${options.format}`,
    (n) => jobs.some((j) => ['queued', 'running'].includes(j.state) && j.name.toLowerCase() === n.toLowerCase()));
  const job = {
    id: crypto.randomUUID(), name, source: file.name, state: 'queued', progress: 0, speed: null, error: null,
    file, info, options, cues, style: body.style, temp: [],
  };
  jobs.push(job);
  nextJob();
  return publicJob(job);
}

/** Copies the file's own text subtitles out and trims them. Returns those with something left. */
async function cutSubtitles(job) {
  const { info, options: o } = job;
  const tracks = ex.tracksToCut(info, o).map((t, i) => ({ ...t, file: `${job.id}-${i}.${t.ext}` }));
  if (!tracks.length) return [];
  job.temp.push(...tracks.map((t) => t.file));
  const task = ff.run(['-i', job.file.path, ...tracks.flatMap((t) => ['-map', `0:${t.index}`, '-to', String(o.end), '-y', t.file])], { cwd: DIR.temp });
  job.cancel = task.cancel;
  await task.promise;
  const kept = [];
  for (const t of tracks) {
    const full = path.join(DIR.temp, t.file);
    const text = await fsp.readFile(full, 'utf8');
    const cut = t.ext === 'ass' ? cap.windowAss(text, { start: o.start, end: o.end }) : cap.buildSrt(cap.windowCues(cap.parseSrt(text).cues, { start: o.start, end: o.end }));
    if (!cut) continue;
    await fsp.writeFile(full, cut);
    kept.push(t);
  }
  return kept;
}

const publicJob = ({ id, name, source, state, progress, speed, error }) => ({ id, name, source, state, progress, speed, error });

async function nextJob() {
  if (working) return;
  const job = jobs.find((j) => j.state === 'queued');
  if (!job) return;
  working = true;
  job.state = 'running';
  const { info, options: o } = job;
  const partial = path.join(DIR.exports, `${job.name}.partial`);
  let captionFile = null;
  try {
    if (job.cues) {
      const asAss = o.captionMode === 'burn' || o.format === 'mkv';
      captionFile = `${job.id}.${asAss ? 'ass' : 'srt'}`;
      job.temp.push(captionFile);
      const size = ex.outputSize(info, o);
      const text = asAss ? cap.buildAss(job.cues, job.style, size.width, size.height) : cap.buildSrt(job.cues);
      await fsp.writeFile(path.join(DIR.temp, captionFile), text);
    }
    const cutTracks = await cutSubtitles(job);
    const args = ex.buildArgs(info, o, { input: job.file.path, output: partial, captionFile, cutTracks, gpu });
    if (job.state !== 'running') throw Object.assign(new Error('Cancelled'), { cancelled: true });
    const length = o.end - o.start;
    const task = ff.run(args, {
      cwd: DIR.temp,
      onProgress: (p) => {
        if (p.seconds && length) job.progress = Math.min(0.999, p.seconds / length);
        if (p.speed) job.speed = p.speed;
      },
    });
    job.cancel = task.cancel;
    await task.promise;
    await fsp.rename(partial, path.join(DIR.exports, job.name));
    job.state = 'done';
    job.progress = 1;
  } catch (err) {
    job.state = err.cancelled ? 'cancelled' : 'failed';
    if (!err.cancelled) {
      job.error = err.message;
      console.error(`Export failed for ${job.name}: ${err.message}`);
    }
    await fsp.rm(partial, { force: true }).catch(() => {});
  } finally {
    for (const name of job.temp) fsp.rm(path.join(DIR.temp, name), { force: true }).catch(() => {});
    job.cues = null;
    while (jobs.length > 50) jobs.shift();
    working = false;
    nextJob();
  }
}

async function listExports() {
  const list = [];
  for (const name of await fsp.readdir(DIR.exports)) {
    if (name.endsWith('.partial')) continue;
    const stat = await fsp.stat(path.join(DIR.exports, name)).catch(() => null);
    if (stat?.isFile()) list.push({ name, size: stat.size, modified: stat.mtimeMs });
  }
  return list.sort((a, b) => b.modified - a.modified);
}

async function getExport(name) {
  const match = (await listExports()).find((e) => e.name === name);
  if (!match) throw httpError(404, 'That export no longer exists.');
  return path.join(DIR.exports, match.name);
}

// ---------- HTTP ----------

function sendJson(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function sendImage(res, type, data) {
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'private, max-age=86400' });
  res.end(data);
}

async function sendFile(req, res, file, { download, type } = {}) {
  const stat = await fsp.stat(file).catch(() => { throw httpError(404, 'File not found.'); });
  const headers = {
    'Content-Type': type || TYPES[path.extname(file).toLowerCase()] || 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-cache',
  };
  if (download) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(download).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`;
  let start = 0;
  let end = stat.size - 1;
  let status = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else {
      start = Math.max(0, stat.size - Number(range[2]));
    }
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
  }
  headers['Content-Length'] = Math.max(0, end - start + 1);
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || stat.size === 0) {
    res.end();
    return;
  }
  await pipeline(fs.createReadStream(file, { start, end }), res).catch(() => {}); // viewers seek and disconnect all the time
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw httpError(413, 'That file is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  try {
    const value = JSON.parse(await readBody(req, 1e6));
    if (value && typeof value === 'object') return value;
  } catch (err) {
    if (err.status) throw err;
  }
  throw httpError(400, 'The request was not valid.');
}

async function receiveUpload(req, name) {
  const clean = safeName(name, 'video');
  if (!MEDIA_EXT.has(path.extname(clean).toLowerCase())) throw httpError(415, 'That file type is not supported.');
  const temp = path.join(DIR.temp, `${crypto.randomUUID()}.upload`);
  try {
    await pipeline(req, fs.createWriteStream(temp));
    const final = path.join(DIR.uploads, await freeName(DIR.uploads, clean));
    await fsp.rename(temp, final);
    return (await scan()).find((f) => f.path === final);
  } catch (err) {
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw err;
  }
}

function networkUrls() {
  return Object.entries(os.networkInterfaces())
    .filter(([name]) => !/vEthernet|VirtualBox|VMware|WSL|Loopback/i.test(name))
    .flatMap(([, list]) => list)
    .filter((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))
    .map((a) => `http://${a.address}:${config.port}`);
}

/** Only answer to this machine's own names, so an outside website can't reach the service through a visitor's browser. */
function hostAllowed(header = '') {
  const host = header.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  const self = os.hostname().toLowerCase();
  return net.isIP(host) !== 0 || host === 'localhost' || host === self || host.startsWith(`${self}.`);
}

function passwordOk(req) {
  if (!config.password) return true;
  const given = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString('utf8').replace(/^[^:]*:/, '');
  const hash = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(hash(given), hash(config.password));
}

async function route(req, res) {
  if (!hostAllowed(req.headers.host)) throw httpError(403, 'Unknown host name. Use this machine\'s IP address.');
  if (!passwordOk(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Visual FFmpeg", charset="UTF-8"' });
    res.end('Password required');
    return;
  }
  const isRead = ['GET', 'HEAD'].includes(req.method);
  // Other sites can't add this header without permission, which blocks cross-site requests.
  if (!isRead && req.headers['x-requested-with'] !== 'visual-ffmpeg') throw httpError(403, 'Request refused.');

  const url = new URL(req.url, 'http://localhost');
  const q = url.searchParams;
  let parts;
  try {
    parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    throw httpError(400, 'Bad address.');
  }
  const [a, b, c, d] = parts;
  const isStale = () => res.destroyed;

  if (isRead) {
    if (a === 'media' && b) {
      const file = await getFile(b);
      // Browsers refuse video/quicktime but play the same data as MP4.
      return sendFile(req, res, file.path, { type: 'video/mp4' });
    }
    if (a === 'preview' && b) {
      const file = await getFile(b);
      return sendFile(req, res, previewFile(file.id, q.has('forced')));
    }
    if (a === 'exports' && b) return sendFile(req, res, await getExport(b), { download: b });
    if (a === 'api') {
      if (b === 'setup') return sendJson(res, { gpu, fonts, urls: networkUrls(), defaultStyle: cap.DEFAULT_STYLE, formats: ex.FORMATS });
      if (b === 'files' && !c) return sendJson(res, (await scan()).map(publicFile));
      if (b === 'files' && !d) {
        const file = await getFile(c);
        const info = await getInfo(file);
        return sendJson(res, { ...publicFile(file), info });
      }
      if (b === 'files' && d === 'preview') return sendJson(res, await preparePreview(await getFile(c), q.has('forced')));
      if (b === 'files' && d === 'frame') {
        const height = Math.max(40, Math.min(1080, Math.round(Number(q.get('h')) / 2) * 2 || 360));
        return sendImage(res, 'image/jpeg', await frameImage(await getFile(c), Number(q.get('t')) || 0, height, isStale));
      }
      if (b === 'captions' && d === 'image') {
        const even = (v) => Math.max(64, Math.min(3840, Math.round(Number(v) / 2) * 2 || 1280));
        let style = {};
        try {
          style = JSON.parse(q.get('style') || '{}');
        } catch { /* fall back to the default style */ }
        const png = await captionImage(await getCaptions(c), style, Number(q.get('t')) || 0, even(q.get('w')), even(q.get('h')), isStale);
        return sendImage(res, 'image/png', png);
      }
      if (b === 'jobs') return sendJson(res, { jobs: jobs.map(publicJob).reverse(), exports: await listExports() });
    }
    const file = path.join(PUBLIC, a ? path.basename(url.pathname) : 'index.html');
    if (parts.length <= 1 && await exists(file)) return sendFile(req, res, file);
    throw httpError(404, 'Not found.');
  }

  if (a !== 'api') throw httpError(404, 'Not found.');
  if (req.method === 'POST' && b === 'files' && !c) return sendJson(res, publicFile(await receiveUpload(req, q.get('name'))), 201);
  if (req.method === 'POST' && b === 'captions' && !c) return sendJson(res, await saveCaptions(await readBody(req, 2e7), q.get('name')), 201);
  if (req.method === 'POST' && b === 'jobs' && !c) return sendJson(res, await addJob(await readJson(req)), 201);
  if (req.method === 'DELETE' && b === 'files' && c) {
    const file = await getFile(c);
    if (!file.uploaded) throw httpError(403, 'Files in your own folders can only be deleted on the computer itself.');
    await fsp.rm(file.path).catch(() => { throw httpError(409, 'That file is in use. Try again when exports have finished.'); });
    for (const forced of [false, true]) await fsp.rm(previewFile(file.id, forced), { force: true }).catch(() => {});
    files.delete(c);
    return sendJson(res, {});
  }
  if (req.method === 'DELETE' && b === 'exports' && c) {
    await fsp.rm(await getExport(c)).catch((err) => { throw err.status ? err : httpError(409, 'That file is in use. Try again in a moment.'); });
    return sendJson(res, {});
  }
  if (req.method === 'DELETE' && b === 'jobs' && c) {
    const job = jobs.find((j) => j.id === c);
    if (!job) throw httpError(404, 'That export is no longer in the list.');
    if (job.state === 'running') {
      job.state = 'cancelling';
      job.cancel?.();
    } else {
      jobs.splice(jobs.indexOf(job), 1);
    }
    return sendJson(res, {});
  }
  throw httpError(404, 'Not found.');
}

const server = http.createServer((req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  route(req, res).catch((err) => {
    if (!err.status && !req.destroyed) console.error(err);
    if (res.headersSent || res.destroyed) {
      res.destroy();
      return;
    }
    if (!req.complete) res.setHeader('Connection', 'close');
    sendJson(res, { error: err.status ? err.message : 'Something went wrong on the server. Its log has the details.' }, err.status || 500);
  });
});
server.requestTimeout = 0; // large uploads can take longer than Node's five-minute default

function loadFonts() {
  const script = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Drawing; (New-Object System.Drawing.Text.InstalledFontCollection).Families | ForEach-Object Name';
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true, encoding: 'utf8' }, (err, out) => {
      const names = (out || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (!err && names.length) fonts = names;
      resolve();
    });
  });
}

async function cleanUp() {
  const old = Date.now() - 14 * 86400e3;
  const sweep = async (dir, test) => {
    for (const name of await fsp.readdir(dir)) {
      const full = path.join(dir, name);
      const stat = await fsp.stat(full).catch(() => null);
      if (stat && test(name, stat)) await fsp.rm(full, { force: true }).catch(() => {});
    }
  };
  await sweep(DIR.temp, () => true);
  await sweep(DIR.exports, (name) => name.endsWith('.partial'));
  await sweep(DIR.previews, (name, stat) => name.endsWith('.partial') || stat.mtimeMs < old);
}

function shutDown() {
  jobs.forEach((j) => j.cancel?.());
  process.exit(0);
}

async function main() {
  // Take the port first: a second copy must stop here, before it cleans up files the first is using.
  await new Promise((resolve, reject) => {
    server.once('error', (err) => reject(err.code === 'EADDRINUSE'
      ? new Error(`Port ${config.port} is already in use. Visual FFmpeg may already be running; otherwise change "port" in config.json.`) : err));
    server.listen(config.port, '0.0.0.0', resolve);
  });
  const program = ff.locate(config.ffmpegDir);
  for (const dir of Object.values(DIR)) fs.mkdirSync(dir, { recursive: true });
  await cleanUp();
  const help = await ff.run(['-h', 'filter=setparams']).promise;
  if (String(help).includes('alpha_mode')) alphaTag = 'setparams=alpha_mode=premultiplied,';
  [gpu] = await Promise.all([ff.detectGpu(), loadFonts()]);
  process.on('SIGINT', shutDown);
  process.on('SIGTERM', shutDown);
  console.log(`Visual FFmpeg is running\n  This computer:  http://localhost:${config.port}`);
  networkUrls().forEach((u) => console.log(`  Other devices:  ${u}`));
  console.log(`  ffmpeg:         ${program}\n  GPU encoding:   ${gpu || 'not available'}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
