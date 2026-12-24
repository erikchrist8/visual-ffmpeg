'use strict';
// SRT parsing and ASS generation. The same ASS writer feeds the preview and the
// export, so what the browser shows is what ends up in the file.

const DEFAULT_STYLE = {
  font: 'Segoe UI',
  size: 60, // pixels on a frame whose short side is 1080
  bold: true,
  italic: false,
  color: '#ffffff',
  outline: 3,
  outlineColor: '#000000',
  shadow: 1,
  box: false,
  boxColor: '#000000',
  boxOpacity: 65,
  align: 2, // numpad layout: 1-3 bottom, 4-6 middle, 7-9 top
  margin: 60,
  spacing: 0,
};

function clamp(value, min, max, fallback) {
  const n = Number(value);
  return value === null || value === '' || !Number.isFinite(n) ? fallback : Math.min(max, Math.max(min, n));
}

function normalizeStyle(input = {}) {
  const s = input && typeof input === 'object' ? input : {};
  const d = DEFAULT_STYLE;
  const color = (v, fallback) => (/^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : fallback);
  const bool = (v, fallback) => (typeof v === 'boolean' ? v : fallback);
  // Commas and line breaks would break out of the ASS style line.
  const font = String(s.font || '').replace(/[,\r\n{}\\]/g, '').trim().slice(0, 80);
  return {
    font: font || d.font,
    size: clamp(s.size, 12, 300, d.size),
    bold: bool(s.bold, d.bold),
    italic: bool(s.italic, d.italic),
    color: color(s.color, d.color),
    outline: clamp(s.outline, 0, 20, d.outline),
    outlineColor: color(s.outlineColor, d.outlineColor),
    shadow: clamp(s.shadow, 0, 20, d.shadow),
    box: bool(s.box, d.box),
    boxColor: color(s.boxColor, d.boxColor),
    boxOpacity: clamp(s.boxOpacity, 0, 100, d.boxOpacity),
    align: Math.round(clamp(s.align, 1, 9, d.align)),
    margin: clamp(s.margin, 0, 500, d.margin),
    spacing: clamp(s.spacing, -5, 30, d.spacing),
  };
}

function decodeText(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder('utf-16le').decode(buffer);
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder('utf-16be').decode(buffer);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder('windows-1252').decode(buffer); // common in older SRT files
  }
}

const STAMP = String.raw`(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})(?:[,.](\d{1,3}))?`;
const TIMING = new RegExp(String.raw`^\s*${STAMP}\s*-->\s*${STAMP}`);

function stampSeconds(h, m, s, ms) {
  return Number(h || 0) * 3600 + Number(m) * 60 + Number(s) + Number((ms || '0').padEnd(3, '0')) / 1000;
}

function parseSrt(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  const starts = [];
  lines.forEach((line, i) => {
    const m = TIMING.exec(line);
    if (m) starts.push({ i, start: stampSeconds(m[1], m[2], m[3], m[4]), end: stampSeconds(m[5], m[6], m[7], m[8]) });
  });

  const cues = [];
  let skipped = 0;
  starts.forEach((entry, n) => {
    const next = starts[n + 1];
    const body = lines.slice(entry.i + 1, next ? next.i : lines.length);
    // Drop the index number belonging to the next cue.
    if (next && body.length && /^\s*\d+\s*$/.test(body[body.length - 1])
      && (body.length === 1 || !body[body.length - 2].trim())) body.pop();
    const content = body.join('\n').trim();
    if (!content || entry.end <= entry.start) {
      skipped += 1;
      return;
    }
    cues.push({ start: entry.start, end: entry.end, text: content });
  });
  cues.sort((a, b) => a.start - b.start);
  return { cues, skipped };
}

function assColor(hex, opacity = 100) {
  const alpha = Math.round(255 * (1 - opacity / 100)).toString(16).padStart(2, '0');
  return `&H${alpha}${hex.slice(5, 7)}${hex.slice(3, 5)}${hex.slice(1, 3)}`.toUpperCase();
}

function assTime(seconds) {
  const cs = Math.max(0, Math.round(seconds * 100));
  const pad = (n) => String(n).padStart(2, '0');
  return `${Math.floor(cs / 360000)}:${pad(Math.floor(cs / 6000) % 60)}:${pad(Math.floor(cs / 100) % 60)}.${pad(cs % 100)}`;
}

function assText(text) {
  const tags = [];
  const keep = (tag) => `\u0001${tags.push(tag) - 1}\u0002`;
  return text
    .replace(/[\u0001\u0002]/g, '')
    .replace(/\{\\an([1-9])\}/g, (_, n) => keep(`{\\an${n}}`))
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/<(\/?)([biu])>/gi, (_, close, t) => keep(`{\\${t.toLowerCase()}${close ? '' : 1}}`))
    .replace(/<font[^>]*?color\s*=\s*["']?#?([0-9a-f]{6})\b[^>]*>/gi, (_, c) => keep(`{\\c${assColor(`#${c}`).replace('&H00', '&H')}&}`))
    .replace(/<\/font>/gi, () => keep('{\\c}'))
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/\\/g, '\\\u2060') // stop libass reading a literal backslash as a command
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\n/g, '\\N')
    .replace(/\u0001(\d+)\u0002/g, (_, i) => tags[i]);
}

/** Moves cues by `offset`, then cuts them to the [start, end) window and rebases to zero. */
function windowCues(cues, { offset = 0, start = 0, end = Infinity } = {}) {
  const out = [];
  for (const cue of cues) {
    const from = Math.max(cue.start + offset, start);
    const to = Math.min(cue.end + offset, end);
    if (to - from > 0.005) out.push({ start: from - start, end: to - start, text: cue.text });
  }
  return out;
}

function buildAss(cues, styleInput, width, height) {
  const s = normalizeStyle(styleInput);
  const scale = 1080 / Math.min(width, height);
  const flag = (v) => (v ? -1 : 0);
  // BorderStyle 4 draws a single box behind all lines; its padding is the Shadow field.
  const style = [
    'Default', s.font, s.size, assColor(s.color), assColor(s.color), assColor(s.outlineColor),
    s.box ? assColor(s.boxColor, s.boxOpacity) : assColor('#000000', 60),
    flag(s.bold), flag(s.italic), 0, 0, 100, 100, s.spacing, 0,
    s.box ? 4 : 1, s.box ? 0 : s.outline, s.box ? Math.round(s.size * 0.22) : s.shadow,
    s.align, 60, 60, s.margin, 1,
  ].join(',');
  return `\uFEFF${[
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${Math.round(width * scale)}`,
    `PlayResY: ${Math.round(height * scale)}`,
    'ScaledBorderAndShadow: yes',
    'WrapStyle: 0',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: ${style}`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...cues.map((c) => `Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Default,,0,0,0,,${assText(c.text)}`),
    '',
  ].join('\n')}`;
}

function buildSrt(cues) {
  const stamp = (seconds) => {
    const ms = Math.round(seconds * 1000);
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
  };
  return cues.map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.end)}\n${c.text}\n`).join('\n');
}

/** Same as windowCues, for a finished ASS file, keeping its own styles. Returns null if nothing is left. */
function windowAss(text, { start, end }) {
  const seconds = (stamp) => stamp.split(':').reduce((total, part) => total * 60 + Number(part), 0);
  let kept = 0;
  const lines = text.split(/\r?\n/).flatMap((line) => {
    const m = /^(Dialogue:[^,]*,)\s*([\d:.]+)\s*,\s*([\d:.]+)\s*(,.*)$/.exec(line);
    if (!m) return [line];
    const [cue] = windowCues([{ start: seconds(m[2]), end: seconds(m[3]) }], { start, end });
    if (!cue) return [];
    kept += 1;
    return [`${m[1]}${assTime(cue.start)},${assTime(cue.end)}${m[4]}`];
  });
  return kept ? lines.join('\n') : null;
}

module.exports = { DEFAULT_STYLE, normalizeStyle, decodeText, parseSrt, windowCues, windowAss, buildAss, buildSrt, assText };
