'use strict';

const $ = (id) => document.getElementById(id);
const video = $('video');

const FORMAT_NAMES = { mp4: 'MP4', mov: 'MOV (QuickTime)', mkv: 'MKV', webm: 'WebM', mp3: 'MP3, audio only', m4a: 'M4A, audio only', wav: 'WAV, audio only' };
const CODEC_NAMES = { copy: 'Keep original, no quality loss', h264: 'H.264, plays everywhere', hevc: 'H.265, smaller files', prores: 'ProRes, for editing', vp9: 'VP9' };
const PRESETS = {
  Classic: {},
  Boxed: { box: true, bold: false, size: 54, boxOpacity: 70 },
  'Film yellow': { font: 'Arial', color: '#ffe14d', bold: false, outline: 2.5, shadow: 2 },
  'Big and bold': { font: 'Arial Black', size: 92, outline: 6, shadow: 0, bold: false, margin: 220 },
};
const STYLE_FIELDS = ['font', 'size', 'bold', 'italic', 'color', 'spacing', 'box', 'boxColor', 'boxOpacity', 'outline', 'outlineColor', 'shadow', 'margin'];

let setup = null;
let file = null; // { id, name, info }
let session = 0; // increases whenever another file is opened, so late replies are ignored
let playable = false;
let position = 0;
let trim = { start: 0, end: 0 };
let stopAt = null;
let captions = null; // { id, name, cues }
let segments = [];
let style = {};
let codecChoice = null; // set once the user picks a codec themselves

// ---------- helpers ----------

async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(path, { ...options, headers: { 'X-Requested-With': 'visual-ffmpeg', ...options.headers } });
  } catch {
    throw new Error('Can\'t reach Visual FFmpeg. Check that it is still running.');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `The server answered with error ${res.status}.`);
  return body;
}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

function formatTime(seconds, short) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const h = Math.floor(ms / 3600000);
  const text = `${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}`;
  return short ? (h ? `${h}:${text}` : text) : `${pad(h)}:${text}.${pad(ms % 1000, 3)}`;
}

function parseTime(text) {
  const parts = text.trim().replace(',', '.').split(':');
  if (parts.length > 3 || !parts.every((p, i) => (i === parts.length - 1 ? /^\d+(\.\d*)?$|^\.\d+$/ : /^\d+$/).test(p))) return null;
  return parts.reduce((total, p) => total * 60 + Number(p), 0);
}

function formatSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (bytes >= 1000 && i < units.length - 1) { bytes /= 1000; i += 1; }
  return `${bytes.toFixed(bytes < 10 && i > 1 ? 1 : 0)} ${units[i]}`;
}

function note(id, text) {
  $(id).textContent = text || '';
  $(id).hidden = !text;
}

const debounce = (fn, ms) => {
  let timer;
  return () => { clearTimeout(timer); timer = setTimeout(fn, ms); };
};

// ---------- library ----------

async function showLibrary() {
  const list = $('files');
  try {
    const files = await api('/api/files');
    list.replaceChildren(...files.map((f) => {
      const open = el('button', { type: 'button', className: 'open', textContent: f.name });
      open.onclick = () => { location.hash = f.id; };
      const remove = f.uploaded ? el('button', { type: 'button', textContent: 'Delete', ariaLabel: `Delete ${f.name}` }) : null;
      if (remove) {
        remove.onclick = async () => {
          if (!confirm(`Delete ${f.name} from the library? This can't be undone.`)) return;
          await api(`/api/files/${f.id}`, { method: 'DELETE' }).catch((err) => alert(err.message));
          showLibrary();
        };
      }
      const details = [formatSize(f.size), new Date(f.modified).toLocaleDateString(), f.folder].filter(Boolean).join(', ');
      return el('li', {}, el('div', { className: 'grow' }, open, el('small', { textContent: details })), remove);
    }));
    if (!files.length) list.append(el('li', { className: 'empty', textContent: 'Nothing here yet. Upload a video to get started.' }));
  } catch (err) {
    list.replaceChildren(el('li', { className: 'error', textContent: err.message }));
  }
}

function upload(item) {
  const bar = el('progress', { max: 1, value: 0 });
  const status = el('span', { textContent: `Uploading ${item.name}` });
  const cancel = el('button', { type: 'button', textContent: 'Cancel' });
  const row = el('div', { className: 'row' }, el('div', { className: 'grow' }, status, bar), cancel);
  $('uploads').append(row);
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest(); // fetch can't report upload progress
    const fail = (message) => {
      status.textContent = `${item.name}: ${message}`;
      status.className = 'error';
      bar.remove();
      cancel.textContent = 'Dismiss';
      cancel.onclick = () => row.remove();
      resolve(null);
    };
    xhr.open('POST', `/api/files?name=${encodeURIComponent(item.name)}`);
    xhr.setRequestHeader('X-Requested-With', 'visual-ffmpeg');
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => {
      bar.value = e.loaded / e.total;
      status.textContent = `Uploading ${item.name}, ${Math.floor((e.loaded / e.total) * 100)}%`;
    };
    xhr.onload = () => {
      if (xhr.status !== 201) return fail(xhr.response?.error || 'The upload failed.');
      row.remove();
      return resolve(xhr.response);
    };
    xhr.onerror = () => fail('The connection was lost. Try the upload again.');
    xhr.onabort = () => { row.remove(); resolve(null); };
    cancel.onclick = () => xhr.abort();
    xhr.send(item);
  });
}

async function takeFiles(list) {
  const all = [...list];
  const subs = all.filter((f) => /\.(srt|vtt)$/i.test(f.name));
  const media = all.filter((f) => !subs.includes(f));
  if (subs.length && file) attachCaptions(subs[0]);
  if (!media.length) {
    if (subs.length && !file) alert('Open a video first, then attach the caption file to it.');
    return;
  }
  if (file) location.hash = '';
  const done = [];
  for (const item of media) done.push(await upload(item));
  showLibrary();
  if (media.length === 1 && done[0] && !file) location.hash = done[0].id;
}

// ---------- opening a file ----------

async function openFile(id) {
  const mine = ++session;
  video.pause();
  video.removeAttribute('src');
  video.load();
  file = null;
  playable = false;
  if (!id) {
    $('editor').hidden = true;
    $('library').hidden = false;
    document.body.classList.remove('editing');
    document.title = 'Visual FFmpeg';
    showLibrary();
    return;
  }
  let opened;
  try {
    opened = await api(`/api/files/${id}`);
  } catch (err) {
    if (mine !== session) return;
    alert(err.message);
    location.hash = ''; // back to the library
    return;
  }
  if (mine !== session) return;
  file = opened;
  const { info } = file;
  const v = info.video;
  document.title = `${file.name} - Visual FFmpeg`;
  document.body.classList.add('editing');
  $('library').hidden = true;
  $('editor').hidden = false;
  $('fileName').textContent = file.name;
  $('fileInfo').textContent = [
    v && `${v.width}×${v.height}`, v && `${Number(v.fps.toFixed(3))} fps`, v && v.codec.toUpperCase(),
    info.audio.length ? `${info.audio.map((a) => a.codec.toUpperCase()).join(' + ')} audio` : 'no audio',
    formatTime(info.duration, true), formatSize(file.size),
  ].filter(Boolean).join(', ');
  $('stage').style.setProperty('--ar', v ? v.width / v.height : 4);
  $('captionPanel').hidden = !v;

  codecChoice = null;
  setCaptions(null);
  $('offset').value = 0;
  position = 0;
  stopAt = null;
  trim = { start: 0, end: info.duration };
  $('name').value = file.name.replace(/\.[^.]+$/, '');
  $('keepRow').hidden = !info.subtitles.length;
  buildFormats();
  buildStrip();
  drawTrim();
  showStill();
  loadPreview(mine, false);
}

async function loadPreview(mine, forced) {
  try {
    for (;;) {
      const p = await api(`/api/files/${file.id}/preview${forced ? '?forced=1' : ''}`);
      if (mine !== session) return;
      if (p.state === 'failed') throw new Error('The playable preview could not be made. You can still trim and export.');
      if (p.state === 'ready') {
        video.onloadeddata = () => {
          if (mine !== session) return;
          playable = true;
          $('still').hidden = true;
          note('stageNote', file.info.video ? '' : 'Audio only');
          video.currentTime = midFrame(position);
        };
        video.onerror = () => {
          if (mine !== session || !video.getAttribute('src')) return;
          playable = false;
          if (forced) note('stageNote', 'This browser can\'t play the preview.');
          else loadPreview(mine, true); // this browser can't play it as is, so ask for a converted copy
        };
        video.src = p.url;
        return;
      }
      note('stageNote', `Preparing playback, ${Math.floor(p.progress * 100)}%. You can already trim and style captions.`);
      await new Promise((r) => { setTimeout(r, 700); });
      if (mine !== session) return;
    }
  } catch (err) {
    if (mine === session) note('stageNote', err.message);
  }
}

// Until the video can play, show the exact frame as a picture.
const showStill = debounce(() => {
  if (!file?.info.video || playable) return;
  const still = $('still');
  still.src = `/api/files/${file.id}/frame?h=720&t=${position.toFixed(3)}`;
  still.hidden = false;
}, 80);

function buildStrip() {
  const strip = $('strip');
  strip.replaceChildren();
  if (!file.info.video) return;
  const count = Math.max(4, Math.min(16, Math.round(strip.clientWidth / (60 * (file.info.video.width / file.info.video.height)))));
  for (let i = 0; i < count; i += 1) {
    const t = ((i + 0.5) / count) * file.info.duration;
    strip.append(el('img', { alt: '', draggable: false, src: `/api/files/${file.id}/frame?h=120&t=${t.toFixed(3)}` }));
  }
}

// ---------- playback ----------

const fps = () => file.info.video?.fps || 100;
const roundMs = (t) => Math.round(t * 1000) / 1000;
/** Start time of the frame on screen at t. */
const frameStart = (t) => roundMs(Math.floor(t * fps() + 0.05) / fps());
/** Seeking to the middle of a frame avoids landing on its neighbour. */
const midFrame = (t) => Math.min(Math.max(0, file.info.duration - 0.5 / fps()), frameStart(t) + 0.5 / fps());

function seek(t) {
  stopAt = null;
  position = Math.max(0, Math.min(file.info.duration, t));
  if (playable) video.currentTime = midFrame(position);
  else showStill();
}

function step(frames) {
  video.pause();
  seek((Math.floor(position * fps() + 0.05) + frames) / fps());
}

function togglePlay() {
  if (!playable) return;
  stopAt = null;
  if (video.paused) video.play().catch(() => {});
  else video.pause();
}

function playSelection() {
  if (!playable) return;
  seek(trim.start);
  stopAt = trim.end;
  video.play().catch(() => {});
}

function tick() {
  requestAnimationFrame(tick);
  if (!file) return;
  if (playable && (!video.paused || !video.seeking)) {
    if (!video.paused) position = video.currentTime;
    if (stopAt !== null && position >= stopAt) {
      video.pause();
      seek(stopAt);
    }
  }
  const shown = Math.min(frameStart(position), file.info.duration);
  const text = formatTime(shown);
  if ($('clock').textContent !== text) $('clock').textContent = text;
  $('playhead').style.left = `${(position / file.info.duration) * 100}%`;
  showCaption();
}

// ---------- trimming ----------

function setTrim(next) {
  const { duration } = file.info;
  const gap = Math.min(duration, 1 / fps());
  let start = next.start ?? trim.start;
  let end = next.end ?? trim.end;
  if (next.start !== undefined) start = Math.min(start, end - gap);
  else end = Math.max(end, start + gap);
  start = Math.max(0, Math.min(start, duration - gap));
  end = Math.min(duration, end);
  trim = { start: roundMs(start), end: end >= duration - 0.0005 ? duration : roundMs(end) };
  drawTrim();
}

function drawTrim() {
  const { duration } = file.info;
  const pct = (t) => `${(t / duration) * 100}%`;
  $('handleStart').style.left = pct(trim.start);
  $('handleEnd').style.left = pct(trim.end);
  $('cutStart').style.width = pct(trim.start);
  $('cutEnd').style.width = pct(duration - trim.end);
  for (const [id, value] of [['handleStart', trim.start], ['handleEnd', trim.end]]) {
    $(id).ariaValueMin = 0;
    $(id).ariaValueMax = duration;
    $(id).ariaValueNow = value;
    $(id).ariaValueText = formatTime(value);
  }
  for (const [id, value] of [['start', trim.start], ['end', trim.end], ['length', trim.end - trim.start]]) {
    $(id).value = formatTime(value);
    $(id).ariaInvalid = null;
  }
  updateExport();
}

function wireTimeInput(id, apply) {
  const input = $(id);
  input.onchange = () => {
    const value = parseTime(input.value);
    if (value === null) {
      input.ariaInvalid = 'true';
      input.title = 'Write a time such as 1:23.500 or 83.5';
      return;
    }
    input.title = '';
    apply(value);
  };
  input.onkeydown = (e) => { if (e.key === 'Enter') input.onchange(); };
}

function wireTimeline() {
  const line = $('timeline');
  const timeAt = (e) => {
    const box = line.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)) * file.info.duration;
  };
  const drag = (node, move) => {
    node.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      e.stopPropagation();
      node.setPointerCapture(e.pointerId);
      video.pause();
      move(e);
      node.onpointermove = move;
    });
    const stop = () => { node.onpointermove = null; };
    node.addEventListener('pointerup', stop);
    node.addEventListener('pointercancel', stop);
  };
  const setters = {
    handleStart: (t) => { setTrim({ start: frameStart(t) }); seek(trim.start); },
    handleEnd: (t) => { setTrim({ end: t >= file.info.duration ? t : frameStart(t) }); seek(trim.end); },
  };
  drag(line, (e) => seek(timeAt(e)));
  for (const [id, set] of Object.entries(setters)) {
    drag($(id), (e) => set(timeAt(e)));
    $(id).addEventListener('keydown', (e) => {
      const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (!by) return;
      e.preventDefault();
      e.stopPropagation();
      const now = id === 'handleStart' ? trim.start : trim.end;
      set(now + by * (e.shiftKey ? 1 : 1 / fps()) + 0.001);
    });
  }
}

// ---------- captions ----------

async function attachCaptions(srt) {
  const mine = session;
  note('srtNote', '');
  try {
    const set = await api(`/api/captions?name=${encodeURIComponent(srt.name)}`, { method: 'POST', body: srt });
    if (mine !== session) return;
    setCaptions(set);
    if (set.skipped) note('srtNote', `${set.skipped} ${set.skipped === 1 ? 'entry was' : 'entries were'} empty or had bad timing and will be left out.`);
    if (!segmentAt(position)) goToCue(set.cues[0]);
  } catch (err) {
    if (mine === session) note('srtNote', err.message);
  }
}

function setCaptions(set) {
  captions = set;
  segments = set ? buildSegments(set.cues) : [];
  $('overlay').replaceChildren();
  $('srtName').textContent = set ? `${set.name}, ${set.cues.length} ${set.cues.length === 1 ? 'caption' : 'captions'}` : 'No caption file attached';
  $('srtLabel').firstElementChild.textContent = set ? 'Replace' : 'Attach SRT';
  $('srtRemove').hidden = !set;
  $('captionControls').hidden = !set;
  note('srtNote', '');
  $('cues').replaceChildren(...(set?.cues || []).map((cue) => {
    const b = el('button', { type: 'button' }, el('time', { textContent: formatTime(cue.start, true) }), el('span', { textContent: cue.text.replace(/<[^>]+>|\{\\[^}]*\}/g, '') }));
    b.onclick = () => goToCue(cue);
    return el('li', {}, b);
  }));
  drawCueTrack();
  updateExport();
}

const offset = () => Number($('offset').value) || 0;
const goToCue = (cue) => seek(cue.start + offset() + Math.min(0.1, (cue.end - cue.start) / 2));

/** Splits the timeline wherever a caption appears or disappears; each piece needs one picture. */
function buildSegments(cues) {
  const edges = cues.flatMap((c) => [[c.start, 1], [c.end, -1]]).sort((a, b) => a[0] - b[0]);
  const out = [];
  let open = 0;
  edges.forEach(([time, change], i) => {
    open += change;
    const until = edges[i + 1]?.[0];
    if (open > 0 && until - time > 0.001) out.push({ start: time, end: until });
  });
  return out;
}

function segmentIndex(t) {
  let low = 0;
  let high = segments.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (segments[mid].end <= t) low = mid + 1;
    else high = mid;
  }
  return low;
}

function segmentAt(t) {
  const s = segments[segmentIndex(t - offset())];
  return s && s.start <= t - offset() ? s : null;
}

const pictures = new Map();

function picture(segment) {
  const v = file.info.video;
  const need = $('stage').clientWidth * devicePixelRatio;
  const k = Math.min(1, ([960, 1280, 1920].find((w) => w >= need) || 1920) / v.width);
  const url = `/api/captions/${captions.id}/image?t=${((segment.start + segment.end) / 2).toFixed(3)}&w=${Math.round(v.width * k)}&h=${Math.round(v.height * k)}&style=${encodeURIComponent(JSON.stringify(style))}`;
  let img = pictures.get(url);
  if (!img) {
    img = new Image();
    img.alt = '';
    img.onerror = () => pictures.delete(url); // the next frame asks again
    img.src = url;
    pictures.set(url, img);
    if (pictures.size > 80) pictures.delete(pictures.keys().next().value);
  }
  return img;
}

let styleSettled = true;
const settleStyle = debounce(() => { styleSettled = true; }, 90);

function showCaption() {
  const overlay = $('overlay');
  if (!captions) return;
  const t = position - offset();
  const index = segmentIndex(t);
  const current = segments[index]?.start <= t ? segments[index] : null;
  if (!current) {
    if (overlay.firstChild) overlay.replaceChildren();
  } else if (styleSettled) {
    const img = picture(current);
    if (img.complete && img.naturalWidth && overlay.firstChild !== img) overlay.replaceChildren(img);
    else if (overlay.firstChild !== img && overlay.dataset.at !== String(current.start)) overlay.replaceChildren();
    overlay.dataset.at = current.start;
  }
  if (styleSettled) for (const s of segments.slice(index + (current ? 1 : 0), index + 4)) picture(s);
}

function drawCueTrack() {
  const canvas = $('cueTrack');
  const width = canvas.clientWidth * devicePixelRatio;
  if (!width || !file) return;
  canvas.width = width;
  canvas.height = 10 * devicePixelRatio;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = getComputedStyle(document.body).getPropertyValue('--soft');
  const k = width / file.info.duration;
  for (const s of segments) ctx.fillRect((s.start + offset()) * k, 3 * devicePixelRatio, Math.max(1, (s.end - s.start) * k - 1), 5 * devicePixelRatio);
}

function setStyle(next) {
  style = next;
  for (const key of STYLE_FIELDS) {
    const input = $(key);
    if (input.type === 'checkbox') input.checked = style[key];
    else input.value = style[key];
    if (input.type === 'range') input.nextElementSibling.textContent = input.value + (key === 'boxOpacity' ? '%' : '');
  }
  $('boxColor').hidden = !style.box;
  document.querySelectorAll('.onlybox').forEach((n) => { n.hidden = !style.box; });
  document.querySelectorAll('.nobox').forEach((n) => { n.hidden = style.box; });
  document.querySelectorAll('#align button').forEach((b) => { b.ariaChecked = String(Number(b.value) === style.align); });
  try { localStorage.setItem('captionStyle', JSON.stringify(style)); } catch { /* private browsing */ }
  styleSettled = false;
  settleStyle();
}

function wireStyle() {
  $('font').append(...setup.fonts.map((f) => el('option', { value: f, textContent: f })));
  for (const key of STYLE_FIELDS) {
    $(key).addEventListener('input', () => {
      const input = $(key);
      const value = input.type === 'checkbox' ? input.checked : input.type === 'range' ? Number(input.value) : input.value;
      setStyle({ ...style, [key]: value });
    });
  }
  const places = { 7: 'Top left', 8: 'Top centre', 9: 'Top right', 4: 'Middle left', 5: 'Middle', 6: 'Middle right', 1: 'Bottom left', 2: 'Bottom centre', 3: 'Bottom right' };
  for (const n of [7, 8, 9, 4, 5, 6, 1, 2, 3]) {
    const b = el('button', { type: 'button', value: n, role: 'radio', ariaLabel: places[n], title: places[n] });
    b.onclick = () => setStyle({ ...style, align: n });
    $('align').append(b);
  }
  for (const [name, preset] of Object.entries(PRESETS)) {
    const b = el('button', { type: 'button', textContent: name });
    b.onclick = () => setStyle({ ...setup.defaultStyle, ...preset });
    $('presets').append(b);
  }
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('captionStyle')) || {}; } catch { /* use the default */ }
  setStyle({ ...setup.defaultStyle, ...saved });
}

// ---------- export settings ----------

function buildFormats() {
  const { info } = file;
  const usable = Object.keys(setup.formats).filter((f) => (setup.formats[f].audioOnly ? info.audio.length : info.video));
  const wanted = $('format').value;
  $('format').replaceChildren(...usable.map((f) => el('option', { value: f, textContent: FORMAT_NAMES[f] })));
  const own = file.name.split('.').pop().toLowerCase();
  $('format').value = usable.includes(wanted) ? wanted : (usable.find((f) => f !== own) || usable[0]);
  if (info.video) {
    const short = Math.min(info.video.width, info.video.height);
    $('height').replaceChildren(el('option', { value: 0, textContent: `Original (${info.video.width}×${info.video.height})` }),
      ...[2160, 1440, 1080, 720, 480].filter((h) => h < short).map((h) => el('option', { value: h, textContent: `${h}p` })));
  }
}

const captionMode = () => (captions ? document.querySelector('input[name=mode]:checked').value : 'none');

/** Mirrors copyBlocker in lib/export.js, which has the final say. */
function copyBlocker(spec) {
  if (trim.start > 0 || trim.end < file.info.duration) return 'Trimming to an exact time';
  if (captionMode() === 'burn') return 'Putting captions in the picture';
  if (Number($('height').value)) return 'Resizing';
  if (spec.copyVideo !== true && !spec.copyVideo.includes(file.info.video.codec)) return `Fitting ${file.info.video.codec.toUpperCase()} video into this format`;
  return null;
}

function updateExport() {
  if (!file || !$('format').value) return;
  const format = $('format').value;
  const spec = setup.formats[format];
  const isVideo = !spec.audioOnly;
  $('ext').textContent = `.${format}`;
  let codec = null;
  let blocker = null;
  if (isVideo) {
    blocker = copyBlocker(spec);
    const options = [...(blocker ? [] : ['copy']), ...spec.codecs];
    codec = options.includes(codecChoice) ? codecChoice : options[0];
    $('codec').replaceChildren(...options.map((c) => el('option', { value: c, textContent: CODEC_NAMES[c] })));
    $('codec').value = codec;
  }
  document.querySelectorAll('.forvideo').forEach((n) => { n.hidden = !isVideo; });
  document.querySelectorAll('.forencode').forEach((n) => { n.hidden = !isVideo || codec === 'copy'; });
  $('gpuRow').hidden = !setup.gpu || !['h264', 'hevc'].includes(codec);
  $('keepRow').hidden = !isVideo || !file.info.subtitles.length;
  const notes = [];
  if (blocker) notes.push(`${blocker} means the video has to be re-encoded.`);
  if (codec && codec !== 'copy' && file.info.video.hdr) notes.push('This HDR video will be converted to standard colour.');
  note('codecNote', notes.join(' '));
  $('modeNote').textContent = captionMode() === 'burn' ? 'They always show, exactly as in the preview.'
    : format === 'mkv' ? 'The style is saved in the MKV. Players that support styled subtitles will use it.'
      : `The video player decides how these look. ${format.toUpperCase()} doesn't keep the style below.`;
  $('export').textContent = `Export ${format.toUpperCase()}`;
}

async function startExport() {
  const button = $('export');
  button.disabled = true;
  note('exportError', '');
  try {
    await api('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileId: file.id,
        name: $('name').value,
        format: $('format').value,
        codec: $('codec').value,
        quality: $('quality').value,
        height: Number($('height').value) || 0,
        gpu: $('gpu').checked,
        keepSubtitles: $('keep').checked,
        start: trim.start,
        end: trim.end,
        captionMode: captionMode(),
        captionsId: captions?.id,
        captionOffset: offset(),
        style,
      }),
    });
    await refreshExports();
    $('exports').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (err) {
    note('exportError', err.message);
  } finally {
    button.disabled = false;
  }
}

// ---------- export list ----------

let exportsShown = '';

async function refreshExports() {
  const data = await api('/api/jobs');
  const signature = JSON.stringify(data);
  const busy = data.jobs.some((j) => ['queued', 'running', 'cancelling'].includes(j.state));
  if (signature === exportsShown) return busy;
  exportsShown = signature;

  const action = (text, label, path, question) => {
    const b = el('button', { type: 'button', textContent: text, ariaLabel: `${text} ${label}` });
    b.onclick = async () => {
      if (question && !confirm(question)) return;
      await api(path, { method: 'DELETE' }).catch((err) => alert(err.message));
      refreshExports().catch(() => {});
    };
    return b;
  };
  const rows = data.jobs.filter((j) => j.state !== 'done').map((j) => {
    const text = {
      queued: 'Waiting for the export before it',
      running: `${Math.floor(j.progress * 100)}%${j.speed ? `, ${j.speed.toFixed(1)}× playback speed` : ''}`,
      cancelling: 'Cancelling',
      cancelled: 'Cancelled',
      failed: 'Export failed.',
    }[j.state];
    const over = ['failed', 'cancelled'].includes(j.state);
    return el('li', {}, el('div', { className: 'grow' }, el('strong', { textContent: j.name }), el('small', { textContent: text }),
      j.error ? el('small', { className: 'error', textContent: j.error }) : null,
      j.state === 'running' ? el('progress', { max: 1, value: j.progress, ariaLabel: `Progress of ${j.name}` }) : null),
    action(over ? 'Dismiss' : 'Cancel', j.name, `/api/jobs/${j.id}`));
  });
  rows.push(...data.exports.map((e) => el('li', {},
    el('div', { className: 'grow' }, el('strong', { textContent: e.name }), el('small', { textContent: `${formatSize(e.size)}, ${new Date(e.modified).toLocaleString()}` })),
    el('a', { className: 'button', href: `/exports/${encodeURIComponent(e.name)}`, download: e.name, textContent: 'Download', ariaLabel: `Download ${e.name}` }),
    action('Delete', e.name, `/api/exports/${encodeURIComponent(e.name)}`, `Delete ${e.name}? This can't be undone.`))));
  if (!rows.length) rows.push(el('li', { className: 'empty', textContent: 'Finished files will appear here, on every device.' }));
  $('exportList').replaceChildren(...rows);
  return busy;
}

async function pollExports() {
  const busy = await refreshExports().catch(() => false);
  setTimeout(pollExports, busy ? 800 : 4000);
}

// ---------- start ----------

function wire() {
  $('refresh').onclick = showLibrary;
  $('upload').onchange = (e) => { takeFiles(e.target.files); e.target.value = ''; };
  $('close').onclick = () => { location.hash = ''; };
  $('play').onclick = togglePlay;
  $('playSelection').onclick = playSelection;
  $('prevFrame').onclick = () => step(-1);
  $('nextFrame').onclick = () => step(1);
  $('volume').oninput = (e) => { video.volume = Number(e.target.value); };
  $('stage').onclick = togglePlay;
  const playState = () => {
    $('play').querySelector('use').setAttribute('href', video.paused ? '#i-play' : '#i-pause');
    $('play').ariaLabel = video.paused ? 'Play' : 'Pause';
  };
  video.onplay = playState;
  video.onpause = playState;

  $('setStart').onclick = () => setTrim({ start: frameStart(position) });
  $('setEnd').onclick = () => setTrim({ end: frameStart(position) });
  $('resetTrim').onclick = () => { trim = { start: 0, end: file.info.duration }; drawTrim(); };
  wireTimeInput('start', (t) => { setTrim({ start: t }); seek(trim.start); });
  wireTimeInput('end', (t) => { setTrim({ end: t }); seek(trim.end); });
  wireTimeInput('length', (t) => { setTrim({ end: trim.start + t }); seek(trim.end); });
  wireTimeline();

  $('srt').onchange = (e) => { if (e.target.files[0]) attachCaptions(e.target.files[0]); e.target.value = ''; };
  $('srtRemove').onclick = () => setCaptions(null);
  $('offset').oninput = drawCueTrack;
  document.querySelectorAll('input[name=mode]').forEach((r) => { r.onchange = updateExport; });
  wireStyle();

  $('format').onchange = updateExport;
  $('height').onchange = updateExport;
  $('codec').onchange = (e) => { codecChoice = e.target.value; updateExport(); };
  $('export').onclick = startExport;

  document.addEventListener('keydown', (e) => {
    if (!file || e.ctrlKey || e.metaKey || e.altKey) return;
    const { target } = e;
    if (target.matches('select, textarea, input:not([type=checkbox], [type=radio])')) return;
    if (e.key === ' ' && target.matches('button, input, summary, a')) return;
    if (/^Arrow/.test(e.key) && target.matches('input')) return;
    const act = {
      ' ': togglePlay,
      ArrowLeft: () => (e.shiftKey ? seek(position - 1) : step(-1)),
      ArrowRight: () => (e.shiftKey ? seek(position + 1) : step(1)),
      i: () => $('setStart').click(),
      o: () => $('setEnd').click(),
    }[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (act) { e.preventDefault(); act(); }
  });

  let depth = 0;
  const hasFiles = (e) => e.dataTransfer?.types.includes('Files');
  const dragState = (n) => { depth = Math.max(0, n); document.body.classList.toggle('dragging', depth > 0); };
  addEventListener('dragenter', (e) => { if (hasFiles(e)) dragState(depth + 1); });
  addEventListener('dragleave', (e) => { if (hasFiles(e)) dragState(depth - 1); });
  addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragState(0);
    takeFiles(e.dataTransfer.files);
  });
  addEventListener('resize', debounce(drawCueTrack, 150));
  addEventListener('hashchange', () => openFile(location.hash.slice(1)));
}

async function begin() {
  try {
    setup = await api('/api/setup');
  } catch (err) {
    $('files').replaceChildren(el('li', { className: 'error', textContent: err.message }));
    return;
  }
  if (setup.urls.length) {
    $('address').append('On other devices, open ', el('a', { href: setup.urls[0], textContent: setup.urls[0].replace('http://', '') }));
  }
  wire();
  pollExports();
  requestAnimationFrame(tick);
  openFile(location.hash.slice(1));
}

begin();
