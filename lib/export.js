'use strict';
// Turns the choices made in the browser into ffmpeg arguments. Pure functions, no I/O.

const TEXT_SUBS = ['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text'];

const FORMATS = {
  mp4: { muxer: 'mp4', codecs: ['h264', 'hevc'], copyVideo: ['h264', 'hevc', 'av1', 'mpeg4'], copyAudio: ['aac', 'mp3', 'ac3', 'eac3', 'alac'], audio: 'aac', sub: 'mov_text' },
  mov: { muxer: 'mov', codecs: ['h264', 'hevc', 'prores'], copyVideo: ['h264', 'hevc', 'prores', 'mpeg4', 'dnxhd', 'mjpeg'], copyAudio: ['aac', 'mp3', 'ac3', 'alac', 'pcm_s16le', 'pcm_s24le'], audio: 'aac', sub: 'mov_text' },
  mkv: { muxer: 'matroska', codecs: ['h264', 'hevc'], copyVideo: true, copyAudio: true, audio: 'aac', sub: 'ass' },
  webm: { muxer: 'webm', codecs: ['vp9'], copyVideo: ['vp8', 'vp9', 'av1'], copyAudio: ['opus', 'vorbis'], audio: 'opus', sub: 'webvtt' },
  mp3: { muxer: 'mp3', audioOnly: true, copyAudio: ['mp3'], audio: 'mp3' },
  m4a: { muxer: 'ipod', audioOnly: true, copyAudio: ['aac', 'alac'], audio: 'aac' },
  wav: { muxer: 'wav', audioOnly: true, copyAudio: [], audio: 'wav' },
};

// MOV files only know one spelling of each language code, and ffmpeg drops the others.
const MOV_LANGUAGE = { fre: 'fra', deu: 'ger', nld: 'dut', swe: 'sve', ell: 'gre', isl: 'ice', zho: 'chi', cze: 'ces', slo: 'slk', rum: 'ron', msa: 'may', fas: 'per' };

function languageArgs(format, kind, n, language) {
  if (!language) return [];
  return [`-metadata:s:${kind}:${n}`, `language=${(format === 'mov' && MOV_LANGUAGE[language]) || language}`];
}

const QUALITY = { // lower number = better picture
  high: { h264: 17, hevc: 19, vp9: 24, gpu: 18, prores: 3 },
  balanced: { h264: 21, hevc: 24, vp9: 31, gpu: 23, prores: 2 },
  small: { h264: 26, hevc: 29, vp9: 38, gpu: 29, prores: 1 },
};

const HDR_TO_SDR = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';

const isTrimmed = (info, o) => o.start > 0 || o.end < info.duration;
const allows = (list, codec) => list === true || list.includes(codec);

function fail(message) {
  throw Object.assign(new Error(message), { status: 400 });
}

/** The reason the picture can't be copied untouched, or null if it can. */
function copyBlocker(info, o) {
  if (isTrimmed(info, o)) return 'Exact trimming needs the video re-encoded.';
  if (o.captionMode === 'burn') return 'Burning in captions needs the video re-encoded.';
  if (o.height) return 'Resizing needs the video re-encoded.';
  if (!allows(FORMATS[o.format].copyVideo, info.video.codec)) return `${o.format.toUpperCase()} can't hold this file's ${info.video.codec.toUpperCase()} video as it is.`;
  return null;
}

function resolveOptions(info, raw) {
  const format = FORMATS[raw.format] ? raw.format : fail('Unknown output format.');
  const spec = FORMATS[format];
  if (!spec.audioOnly && !info.video) fail('This file has no video. Choose an audio format.');
  if (spec.audioOnly && !info.audio.length) fail('This file has no audio track.');

  const number = (v, fallback) => (v === undefined || v === null || !Number.isFinite(Number(v)) ? fallback : Number(v));
  const start = Math.max(0, number(raw.start, 0));
  let end = number(raw.end, info.duration);
  if (!(end < info.duration - 0.0005)) end = info.duration;
  if (end - start < 0.01) fail('The end must come after the start.');

  const o = {
    format,
    start,
    end,
    captionMode: !spec.audioOnly && ['burn', 'track'].includes(raw.captionMode) ? raw.captionMode : 'none',
    height: 0,
    quality: QUALITY[raw.quality] ? raw.quality : 'balanced',
    gpu: Boolean(raw.gpu),
    keepSubtitles: Boolean(raw.keepSubtitles),
    codec: 'copy',
  };
  if (spec.audioOnly) return o;
  const short = Math.min(info.video.width, info.video.height);
  const height = Math.round(number(raw.height, 0));
  o.height = height >= 144 && height < short ? height : 0;
  if (raw.codec === 'copy') {
    const blocker = copyBlocker(info, o);
    if (blocker) fail(blocker);
  } else {
    o.codec = spec.codecs.includes(raw.codec) ? raw.codec : spec.codecs[0];
  }
  return o;
}

function outputSize(info, o) {
  const { width, height } = info.video;
  if (!o.height) return { width, height };
  const k = o.height / Math.min(width, height);
  const even = (n) => Math.round((n * k) / 2) * 2;
  return { width: even(width), height: even(height) };
}

function videoCodecArgs(o, gpu) {
  const q = QUALITY[o.quality];
  if (o.codec === 'prores') return ['-c:v', 'prores_ks', '-profile:v', String(q.prores), '-vendor', 'apl0', '-pix_fmt', 'yuv422p10le'];
  if (o.codec === 'vp9') return ['-c:v', 'libvpx-vp9', '-crf', String(q.vp9), '-b:v', '0', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4', '-pix_fmt', 'yuv420p'];
  const args = [];
  if (o.gpu && gpu) {
    const n = String(q.gpu);
    args.push('-c:v', `${o.codec}_${gpu}`);
    if (gpu === 'amf') {
      args.push('-quality', 'quality', '-rc', 'cqp', '-qp_i', n, '-qp_p', n);
      if (o.codec === 'h264') args.push('-qp_b', n);
    }
    if (gpu === 'nvenc') args.push('-preset', 'p5', '-rc', 'vbr', '-cq', n, '-b:v', '0');
    if (gpu === 'qsv') args.push('-global_quality', n);
  } else {
    args.push('-c:v', o.codec === 'hevc' ? 'libx265' : 'libx264', '-preset', 'medium', '-crf', String(q[o.codec]));
    if (o.codec === 'hevc') args.push('-x265-params', 'log-level=error');
  }
  args.push('-pix_fmt', 'yuv420p');
  return args;
}

function audioArgs(info, o) {
  const spec = FORMATS[o.format];
  const trimmed = isTrimmed(info, o);
  const tracks = spec.audioOnly ? info.audio.slice(0, 1) : info.audio;
  const args = [];
  tracks.forEach((track, i) => {
    args.push('-map', `0:${track.index}`, ...languageArgs(o.format, 'a', i, track.language));
    if (!trimmed && allows(spec.copyAudio, track.codec)) {
      args.push(`-c:a:${i}`, 'copy');
    } else if (spec.audio === 'aac') {
      args.push(`-c:a:${i}`, 'aac', `-b:a:${i}`, track.channels > 2 ? '384k' : '192k');
    } else if (spec.audio === 'opus') {
      // Opus rejects some surround layouts, so name one it accepts.
      const layout = { 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' }[track.channels] || 'stereo';
      args.push(`-c:a:${i}`, 'libopus', `-b:a:${i}`, track.channels > 2 ? '320k' : '128k', `-filter:a:${i}`, `aformat=channel_layouts=${layout}`);
    } else if (spec.audio === 'mp3') {
      args.push(`-c:a:${i}`, 'libmp3lame', `-q:a:${i}`, '2', `-ac:a:${i}`, String(Math.min(2, track.channels)));
    } else {
      args.push(`-c:a:${i}`, 'pcm_s16le');
    }
  });
  return args;
}

/**
 * captionFile is a bare filename inside ffmpeg's working directory (avoids escaping
 * Windows paths in filters), with its timings already moved to the trimmed timeline.
 * cutTracks are the source's own text subtitles, prepared the same way: ffmpeg's seeking
 * gives wrong timings to subtitles that are on screen at either end of the cut.
 */
function buildArgs(info, o, { input, output, captionFile, gpu, cutTracks = [] }) {
  const spec = FORMATS[o.format];
  const args = [];
  // Typed times are rounded to the millisecond, so step back slightly or the
  // chosen first frame could land just before the cut and be dropped.
  const slack = info.video ? Math.min(0.002, 0.4 / info.video.fps) : 0;
  const from = o.start > 0 ? Math.max(0, o.start - slack) : 0;
  if (from > 0) args.push('-ss', from.toFixed(6));
  args.push('-i', input);
  const track = o.captionMode === 'track';
  if (track) args.push('-i', captionFile);
  for (const t of cutTracks) args.push('-i', t.file);

  if (!spec.audioOnly) {
    args.push('-map', `0:${info.video.index}`);
    if (o.codec === 'copy') {
      args.push('-c:v', 'copy');
    } else {
      const { width, height } = outputSize(info, o);
      const filters = [];
      if (info.video.hdr) filters.push(HDR_TO_SDR);
      filters.push(`scale=${width}:${height}`, 'setsar=1');
      if (o.captionMode === 'burn') filters.push(`ass=${captionFile}`);
      args.push('-vf', filters.join(','), ...videoCodecArgs(o, gpu));
    }
    const codec = o.codec === 'copy' ? info.video.codec : o.codec;
    if (codec === 'hevc' && ['mp4', 'mov'].includes(o.format)) args.push('-tag:v', 'hvc1'); // needed by Apple players
  }

  args.push(...audioArgs(info, o));

  if (!spec.audioOnly) {
    let n = 0;
    if (track) {
      args.push('-map', '1:0', '-c:s:0', spec.sub, '-disposition:s:0', 'default');
      n = 1;
    }
    if (o.keepSubtitles) {
      const add = (map, codec, language) => {
        args.push('-map', map, `-c:s:${n}`, codec, ...languageArgs(o.format, 's', n, language));
        if (track) args.push(`-disposition:s:${n}`, '0');
        n += 1;
      };
      for (const sub of info.subtitles) {
        const text = TEXT_SUBS.includes(sub.codec);
        if (!text && o.format !== 'mkv') continue; // picture-based subtitles only fit in MKV
        if (text && isTrimmed(info, o)) continue; // added from cutTracks below
        add(`0:${sub.index}`, o.format === 'mkv' && sub.codec !== 'mov_text' ? 'copy' : spec.sub, sub.language);
      }
      cutTracks.forEach((t, i) => {
        add(`${i + (track ? 2 : 1)}:0`, o.format === 'mkv' ? 'copy' : spec.sub, t.language);
      });
    }
  }

  if (o.end < info.duration) args.push('-t', (o.end - slack - from).toFixed(6));
  if (['mp4', 'mov', 'm4a'].includes(o.format)) args.push('-movflags', '+faststart');
  args.push('-max_muxing_queue_size', '4096', '-f', spec.muxer, '-y', output);
  return args;
}

/** How to make a file playable in a browser: serve it as is, rewrap it, or convert a small copy. */
function previewPlan(info) {
  const v = info.video;
  const audioOk = info.audio.every((a) => ['aac', 'mp3'].includes(a.codec));
  const isMp4 = /mp4|mov/.test(info.container);
  if (!v) return isMp4 && audioOk ? 'direct' : 'convert';
  if (v.codec !== 'h264' || !/^yuvj?420p$/.test(v.pixFmt) || Math.abs(info.startTime) > 0.05) return 'convert';
  return isMp4 && audioOk ? 'direct' : 'rewrap';
}

function previewArgs(info, plan, { input, output, gpu }) {
  const args = ['-i', input];
  if (info.video) {
    args.push('-map', `0:${info.video.index}`);
    if (plan === 'rewrap') {
      args.push('-c:v', 'copy');
    } else {
      const size = outputSize(info, { height: Math.min(info.video.width, info.video.height) > 720 ? 720 : 0 });
      const filters = [info.video.hdr && HDR_TO_SDR, `scale=${size.width}:${size.height}`, 'setsar=1'].filter(Boolean);
      args.push('-vf', filters.join(','));
      args.push(...(gpu ? videoCodecArgs({ codec: 'h264', quality: 'balanced', gpu: true }, gpu)
        : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p']));
      args.push('-g', '24'); // frequent keyframes keep scrubbing quick
    }
  }
  if (info.audio.length) args.push('-map', `0:${info.audio[0].index}`, '-c:a', 'aac', '-ac', '2', '-b:a', '160k');
  args.push('-movflags', '+faststart', '-f', 'mp4', '-y', output);
  return args;
}

/** The source's text subtitles that must be cut separately, with the format to extract each one to. */
function tracksToCut(info, o) {
  if (!o.keepSubtitles || FORMATS[o.format].audioOnly || !isTrimmed(info, o)) return [];
  return info.subtitles.filter((s) => TEXT_SUBS.includes(s.codec))
    .map((s) => ({ index: s.index, language: s.language, ext: ['ass', 'ssa'].includes(s.codec) ? 'ass' : 'srt' }));
}

module.exports = { tracksToCut, FORMATS, HDR_TO_SDR, resolveOptions, outputSize, buildArgs, previewPlan, previewArgs };
