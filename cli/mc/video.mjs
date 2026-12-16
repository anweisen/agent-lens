// mc record stop: turns the frames (and optional WAV) of a recording into a GIF (default for silent video:
// renders inline on OneDev, GitHub, GitLab and Forgejo) or an MP4 (when sound is recorded, or when asked).
// Needs ffmpeg (config "ffmpeg", else ffmpeg on PATH, else ~/.local/bin/ffmpeg); without it the frames stay.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome, paths } from '../core/paths.mjs';

// evidence defaults: sized for a forge upload (OneDev takes about 10 MB). null = chosen by the encode planner;
// --crf is a fixed quality instead of a size (MP4 only)
export const ENCODE_DEFAULTS = {
  format: null, targetMb: 9, crf: null, trim: null, scale: null, fps: null, preset: null, tune: null,
  audioBitrate: null,
};
const ENCODE_KEYS = Object.keys(ENCODE_DEFAULTS);

const executable = file => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

export function findFfmpeg(config) {
  if (config.ffmpeg) {
    const file = expandHome(config.ffmpeg);
    return executable(file) ? file : null;
  }
  // a client or CLI started from a non-login shell often lacks ~/.local/bin on PATH
  const candidates = [
    ...(process.env.PATH || '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, 'ffmpeg')),
    path.join(os.homedir(), '.local', 'bin', 'ffmpeg'),
  ];
  return candidates.find(executable) ?? null;
}

// the encode flags are CLI-only: given at "record start" they are kept here until stop
const encodeFile = () => path.join(paths.state, 'record-encode.json');

export function takeEncodeOptions(body) {
  const options = {};
  for (const key of ENCODE_KEYS) {
    if (key in body) {
      options[key] = body[key];
      delete body[key];
    }
  }
  return options;
}

export function rememberEncodeOptions(options) {
  fs.mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  fs.writeFileSync(encodeFile(), JSON.stringify(options));
}

export function peekEncodeOptions() {
  try {
    return JSON.parse(fs.readFileSync(encodeFile(), 'utf8'));
  } catch {
    return {};
  }
}

function savedEncodeOptions() {
  try {
    return JSON.parse(fs.readFileSync(encodeFile(), 'utf8'));
  } catch {
    return {};
  } finally {
    fs.rmSync(encodeFile(), { force: true });
  }
}

const OFF = /^(0|off|none|false)$/i;
const FORMATS = ['gif', 'mp4'];

// "30-200", "-168" (from the start), "30-" (to the end), in seconds
function parseTrim(raw) {
  if (raw === null || raw === undefined || OFF.test(String(raw))) return null;
  const match = /^(\d+(?:\.\d+)?)?-(\d+(?:\.\d+)?)?$/.exec(String(raw));
  const from = Number(match?.[1] ?? 0);
  const to = match?.[2] === undefined ? null : Number(match[2]);
  if (!match || (!match[1] && !match[2]) || (to !== null && to <= from)) {
    throw new Error('--trim must be FROM-TO in seconds: 30-200, -168 or 30-');
  }
  return { from, to };
}

const PRESETS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow',
  'placebo'];
const TUNES = ['film', 'animation', 'grain', 'stillimage', 'psnr', 'ssim', 'fastdecode', 'zerolatency'];
const AUDIO = /^\d+k?$/i;

// frames come at whole game ticks: 20 / n fps
function parseFps(raw) {
  const value = String(raw).includes('/') ? Number(raw.split('/')[0]) / Number(raw.split('/')[1]) : Number(raw);
  const ticks = Math.round(20 / value);
  if (!(value > 0) || ticks < 1 || Math.abs(20 / ticks - value) > 0.05) {
    throw new Error('--fps must be 20 / whole ticks: 20, 10, 6.7 (20/3), 5');
  }
  return ticks;
}

export function mergeEncodeOptions(saved, given) {
  const merged = { ...saved };
  // stop wins, also across the two modes
  if ('crf' in given) delete merged.targetMb;
  if ('targetMb' in given) delete merged.crf;
  return { ...merged, ...given };
}

// throws on a bad flag; called before the recording starts or stops, so a typo never costs a take.
// An explicit --crf switches the size target off. null = left to the planner.
export function checkEncode(given) {
  const options = { ...ENCODE_DEFAULTS, ...given };
  const set = key => options[key] !== null && options[key] !== undefined;
  const format = set('format') ? String(options.format).toLowerCase() : null;
  if (format !== null && !FORMATS.includes(format)) throw new Error(`--format must be one of ${FORMATS.join(' ')}`);
  const explicitCrf = set('crf') && !OFF.test(String(options.crf));
  const crf = explicitCrf ? Number(options.crf) : null;
  if (explicitCrf && (!Number.isInteger(crf) || crf < 0 || crf > 51)) throw new Error('--crf must be an integer 0-51');
  const noTarget = explicitCrf || !set('targetMb') || OFF.test(String(options.targetMb));
  const targetMb = noTarget ? null : Number(options.targetMb);
  if (targetMb !== null && !(targetMb > 0)) throw new Error('--target-mb must be a size in MB, or off');
  if (explicitCrf && 'targetMb' in given && given.targetMb !== null && !OFF.test(String(given.targetMb))) {
    throw new Error('--crf and --target-mb exclude each other');
  }
  const scale = !set('scale') ? null : OFF.test(String(options.scale)) ? 0 : Number(options.scale);
  if (scale !== null && (!Number.isInteger(scale) || scale < 0)) throw new Error('--scale must be a height in pixels, or off');
  const preset = set('preset') ? String(options.preset) : null;
  if (preset !== null && !PRESETS.includes(preset)) throw new Error(`--preset must be one of ${PRESETS.join(' ')}`);
  const tune = set('tune') ? (OFF.test(String(options.tune)) ? 'none' : String(options.tune)) : null;
  if (tune !== null && tune !== 'none' && !TUNES.includes(tune)) throw new Error(`--tune must be none or one of ${TUNES.join(' ')}`);
  const audioBitrate = set('audioBitrate') ? String(options.audioBitrate) : null;
  if (audioBitrate !== null && !AUDIO.test(audioBitrate)) throw new Error('--audio-bitrate must look like 128k');
  if (format === 'gif' && (explicitCrf || preset !== null || tune !== null || audioBitrate !== null)) {
    throw new Error('--crf, --preset, --tune and --audio-bitrate only apply to MP4');
  }
  return {
    format,
    ...(targetMb === null ? { crf: crf ?? 30 } : { targetMb }),
    trim: parseTrim(options.trim), scale, fpsTicks: set('fps') ? parseFps(options.fps) : null, preset, tune,
    audioBitrate,
  };
}

const kbps = rate => (!rate ? 0 : /k$/i.test(rate) ? Number(rate.slice(0, -1)) : Number(rate) / 1000);

// 5 % below the target for the container and the rate control's overshoot; never below 40k of picture
// (the target then cannot be met: the result says so), never above 4000k (no visible gain at 720p)
export function videoKbps(targetMb, seconds, audioBitrate) {
  const totalKbps = (targetMb * 8e3 * 0.95) / seconds;
  return Math.round(Math.min(4000, Math.max(40, totalKbps - kbps(audioBitrate))));
}

// Encode planner (MP4). Calibrated with VMAF (at the 800 px PR embed width and fullscreen) on a real take: the CYP-493
// finale, 1280x720 at 10 fps, text cards, a night camera flight, two-pass x264. bppf = video bits per pixel and frame
// at the output size and rate. Numbers and method: docs/usage.md "Recording size and quality".
export const PLAN = {
  // 360 only for long takes: VMAF likes it from about 150k down, small GUI text is the risk above that
  heights: [720, 540, 480, 360],
  // the largest height whose bppf reaches its floor wins (scored by the mean of VMAF at 800 px and fullscreen)
  minBppf: { 720: 0.05, 540: 0.048, 480: 0.0366 },
  // a 20 fps take keeps 20 fps from this bppf (at 20 fps and its height) on, else it is encoded at 10: its frames
  // cost 3-4 VMAF each below that, smoothness is the only gain. 6.7 fps is never chosen: dropping every third
  // frame lost 15-25 VMAF at every rate
  keep20Bppf: 0.085,
  // veryslow below this bppf (+1.3 to +1.6 VMAF at 90k-300k); above it slow (+0.5 at 1044k, 2.5x faster)
  slowFromBppf: 0.1,
  // audio by the total rate the target leaves: [from total kbps, bitrate]
  audio: [[300, '96k'], [160, '64k'], [0, '48k']],
};

// GIF size ladder: tried from sharpest/smoothest down until the GIF fits --target-mb (default 9 MB). Every tick
// step divides 100 centiseconds evenly (5, 10, 15, 20 cs), so GIF frame delays match game ticks exactly.
export const GIF_PLAN = {
  rungs: [
    { height: 720, ticks: 1 },
    { height: 540, ticks: 1 },
    { height: 540, ticks: 2 },
    { height: 480, ticks: 2 },
    { height: 360, ticks: 2 },
    { height: 360, ticks: 3 },
    { height: 270, ticks: 4 },
  ],
  heights: [720, 540, 480, 360, 270],
  ticks: [1, 2, 3, 4],
  // up to this length, capture at 20 fps (fixed-camera clips fit 720p@20fps in 9 MB; moving clips drop to 10 fps)
  capture20MaxS: 30,
};

const evenWidth = (source, height) => Math.max(2, Math.round((source.width * height) / source.height / 2) * 2);
const bppfOf = (rate, width, height, fps) => (rate * 1000) / (width * height * fps);
const round = (value, digits) => Math.round(value * 10 ** digits) / 10 ** digits;

// source: {width, height, ticks} of the recorded frames (ticks per frame); options from checkEncode
export function planEncode(seconds, source, options, { hasAudio = true } = {}) {
  const totalKbps = (options.targetMb * 8e3 * 0.95) / seconds;
  const audioBitrate = hasAudio ? (options.audioBitrate ?? PLAN.audio.find(([from]) => totalKbps >= from)[1]) : null;
  const rate = videoKbps(options.targetMb, seconds, audioBitrate);
  // [nominal, actual]: never scaled up, so a small source has fewer candidates
  const candidates = PLAN.heights.map(height => [height, Math.min(height, source.height)])
    .filter(([, height], index, all) => all.findIndex(([, other]) => other === height) === index);
  const fixedHeight = options.scale === null ? null : Math.min(options.scale || source.height, source.height);
  const pick = fps => {
    if (fixedHeight !== null) return fixedHeight;
    const fits = candidates.find(([nominal, height]) => {
      const floor = PLAN.minBppf[nominal];
      return floor === undefined || bppfOf(rate, evenWidth(source, height), height, fps) >= floor;
    });
    return (fits ?? candidates.at(-1))[1];
  };
  let ticks = options.fpsTicks === null ? source.ticks : Math.max(options.fpsTicks, source.ticks);
  if (options.fpsTicks === null) {
    const top = fixedHeight ?? candidates[0][1];
    if (ticks === 1 && bppfOf(rate, evenWidth(source, top), top, 20) < PLAN.keep20Bppf) ticks = 2;
  }
  const height = pick(20 / ticks);
  const width = evenWidth(source, height);
  const bppf = bppfOf(rate, width, height, 20 / ticks);
  return {
    mode: 'two-pass', format: 'mp4', width, height, fps: `20/${ticks}`, videoKbps: rate, audioBitrate,
    preset: options.preset ?? (bppf < PLAN.slowFromBppf ? 'veryslow' : 'slow'), tune: options.tune ?? 'animation',
    bppf: round(bppf, 4), predictedMb: round(((rate + kbps(audioBitrate)) * seconds) / 8e3 * 1.003, 2),
  };
}

// GIF candidate list from highest quality to smallest, bounded by the recorded size/rate and explicit overrides.
export function planGifRungs(source, options) {
  const fixedHeight = options.scale === null ? null : Math.min(options.scale || source.height, source.height);
  const fixedTicks = options.fpsTicks === null ? null : Math.max(options.fpsTicks, source.ticks);
  let raw;
  if (!options.targetMb || (fixedHeight !== null && fixedTicks !== null)) {
    raw = [{ height: fixedHeight ?? source.height, ticks: fixedTicks ?? source.ticks }];
  } else if (fixedHeight !== null) {
    const ticks = GIF_PLAN.ticks.filter(tick => tick >= source.ticks);
    raw = (ticks.length ? ticks : [source.ticks]).map(tick => ({ height: fixedHeight, ticks: tick }));
  } else if (fixedTicks !== null) {
    raw = GIF_PLAN.heights.map(height => ({ height: Math.min(height, source.height), ticks: fixedTicks }));
  } else {
    raw = GIF_PLAN.rungs.map(rung => ({
      height: Math.min(rung.height, source.height),
      ticks: Math.max(rung.ticks, source.ticks),
    }));
  }
  const seen = new Set();
  const rungs = [];
  for (const { height, ticks } of raw) {
    const key = `${height}:${ticks}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rungs.push({ width: evenWidth(source, height), height, ticks, fps: `20/${ticks}` });
  }
  return rungs;
}

// record start: the capture interval for a take of about this length, so the frames are taken at the rate the
// encode will use. A 1280x720 window is assumed (a smaller region only ever fits better).
export function planCapture(seconds, options, { hasAudio = true } = {}) {
  if (options.format === 'gif') {
    if (options.fpsTicks !== null) return options.fpsTicks;
    if (options.targetMb === undefined || options.targetMb === null) return 1;
    return seconds <= GIF_PLAN.capture20MaxS ? 1 : 2;
  }
  if (options.targetMb === undefined || options.targetMb === null) return 2;
  const plan = planEncode(seconds, { width: 1280, height: 720, ticks: 1 }, { ...options, fpsTicks: null }, { hasAudio });
  return Number(plan.fps.split('/')[1]);
}

export function videoFilter({ height }, fps) {
  const filters = [`fps=${fps}`];
  // only ever down: a small region (the hotbar) stays sharp at its own size
  if (height) filters.push(`scale=-2:'min(${height},ih)':flags=lanczos`);
  // H.264 needs even sizes
  filters.push('pad=ceil(iw/2)*2:ceil(ih/2)*2');
  return filters.join(',');
}

// Ordered Bayer dithering is temporally deterministic: static pixels map identically across frames, so
// diff_mode=rectangle compresses unchanged areas to almost nothing (3-10x smaller than error diffusion).
export function gifFilter({ height }, fps) {
  const filters = [`fps=${fps}`];
  if (height) filters.push(`scale=-2:'min(${height},ih)':flags=lanczos`);
  return `${filters.join(',')},split[s0][s1];[s0]palettegen=stats_mode=full[p];`
    + '[s1][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle';
}

export function ffmpegGifRun(list, output, run, { maxBytes } = {}) {
  const trim = run.trim
    ? ['-ss', String(run.trim.from), ...(run.trim.to === null ? [] : ['-to', String(run.trim.to)])]
    : [];
  return [
    '-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list,
    ...trim, '-vf', gifFilter(run, run.fps),
    ...(maxBytes ? ['-fs', String(maxBytes)] : []),
    '-loop', '0', output,
  ];
}

// one ffmpeg run per entry: crf in one (stopped at maxBytes), or a two-pass at a bitrate (pass 1 without sound)
export function ffmpegRuns(list, wav, video, run, { passlog, maxBytes } = {}) {
  const hasAudio = Boolean(wav && run.audioBitrate);
  const input = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list,
    ...(hasAudio ? ['-i', wav] : [])];
  const trim = run.trim
    ? ['-ss', String(run.trim.from), ...(run.trim.to === null ? [] : ['-to', String(run.trim.to)])]
    : [];
  const picture = ['-map', '0:v', '-vf', videoFilter(run, run.fps), '-r', run.fps, '-c:v', 'libx264',
    '-preset', run.preset, ...(run.tune && run.tune !== 'none' ? ['-tune', run.tune] : []), '-pix_fmt', 'yuv420p'];
  const sound = [...(hasAudio ? ['-map', '1:a', '-c:a', 'aac', '-b:a', run.audioBitrate] : ['-an']),
    '-movflags', '+faststart', video];
  if (!run.videoKbps) {
    return [[...input, ...trim, ...picture, '-crf', String(run.crf), ...(maxBytes ? ['-fs', String(maxBytes)] : []),
      ...sound]];
  }
  const rate = ['-b:v', `${run.videoKbps}k`, '-maxrate', `${run.videoKbps * 2}k`, '-bufsize', `${run.videoKbps * 4}k`,
    '-passlogfile:v', passlog];
  return [
    [...input, ...trim, ...picture, ...rate, '-pass:v', '1', '-an', '-f', 'null', '/dev/null'],
    [...input, ...trim, ...picture, ...rate, '-pass:v', '2', ...sound],
  ];
}

// how evenly the frames came: the rate they were asked for, the rate reached, the longest gap between two
export function frameTiming(frames) {
  const ms = frames.ms || [];
  const asked = 20 / (frames.intervalTicks || 2);
  if (ms.length < 2) return { askedFps: round(asked, 2) };
  let maxGapMs = 0;
  for (let index = 1; index < ms.length; index++) maxGapMs = Math.max(maxGapMs, ms[index] - ms[index - 1]);
  const span = (ms.at(-1) - ms[0]) / 1000;
  return { askedFps: round(asked, 2), fps: round((ms.length - 1) / span, 2), maxGapMs };
}

// result: the answer of POST /record {action: "stop"}; given: encode flags of the stop command.
// Adds `video` (or `videoSkipped` with the reason).
export function muxRecording(config, result, given = {}) {
  const frames = result.frames;
  const options = checkEncode(mergeEncodeOptions(savedEncodeOptions(), given));
  if (!frames?.count) return result;
  const timing = frameTiming(frames);
  const outExt = path.extname(result.file).toLowerCase();
  const hasAudio = result.audio !== false && outExt === '.wav';
  const format = options.format ?? (outExt === '.gif' ? 'gif' : 'mp4');
  const ffmpeg = findFfmpeg(config);
  if (!ffmpeg) {
    const keptWhat = hasAudio ? 'frames and WAV are kept' : 'frames are kept';
    return {
      ...result, frames: { ...frames, ...timing },
      videoSkipped: `ffmpeg not found (config "ffmpeg", PATH, ~/.local/bin): ${keptWhat}`,
    };
  }
  // an older mod writes PNGs with four digits
  const pattern = frames.pattern || 'frame-%04d.png';
  const frameName = index => pattern.replace(/%0(\d)d/, (_, digits) => String(index).padStart(Number(digits), '0'));
  // every frame is shown from its own time (the first from 0) until the next one, so picture and sound stay
  // aligned even when a frame was grabbed late
  const starts = frames.ms.map((ms, index) => (index === 0 ? 0 : ms));
  const lines = ['ffconcat version 1.0'];
  starts.forEach((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1] : Math.max(result.durationMs, start + 50);
    lines.push(`file ${frameName(index)}`, `duration ${((end - start) / 1000).toFixed(3)}`);
  });
  // the concat demuxer ignores the last duration unless the file is named once more
  lines.push(`file ${frameName(starts.length - 1)}`);
  const list = path.join(frames.dir, 'frames.ffconcat');
  fs.writeFileSync(list, `${lines.join('\n')}\n`);
  const video = outExt === '.wav' ? result.file.replace(/\.wav$/i, `.${format}`) : result.file;
  fs.mkdirSync(path.dirname(video), { recursive: true });
  const fullSeconds = result.durationMs / 1000;
  const seconds = Math.min(options.trim?.to ?? fullSeconds, fullSeconds) - (options.trim?.from ?? 0);
  if (seconds <= 0) return { ...result, videoSkipped: `--trim starts after the end (${fullSeconds} s)` };
  const source = { width: frames.rect?.w ?? 1280, height: frames.rect?.h ?? 720, ticks: frames.intervalTicks || 2 };
  const limit = options.targetMb ? Math.round(options.targetMb * 1e6) : null;

  let shown;
  let failed = null;
  if (format === 'gif') {
    const rungs = planGifRungs(source, options);
    let chosen = rungs.at(-1);
    let attempts = 0;
    for (const [index, rung] of rungs.entries()) {
      attempts++;
      const last = index === rungs.length - 1;
      // 2 % above limit for -fs so any file finishing <= limit is guaranteed complete, not truncated
      const maxBytes = limit && !last ? Math.round(limit * 1.02) : null;
      const args = ffmpegGifRun(list, video, { ...rung, trim: options.trim }, { maxBytes });
      const ran = spawnSync(ffmpeg, args, { encoding: 'utf8', cwd: frames.dir });
      if (ran.status !== 0) {
        failed = (ran.stderr || ran.error?.message || `exit ${ran.status}`).trim().split('\n').slice(-3).join(' | ');
        break;
      }
      chosen = rung;
      if (!limit || last || fs.statSync(video).size <= limit) break;
    }
    shown = { format: 'gif', width: chosen.width, height: chosen.height, fps: chosen.fps, attempts };
  } else {
    const wav = hasAudio ? result.file : null;
    const encodeWith = (run, maxBytes) => {
      const passlog = path.join(frames.dir, 'x264-pass');
      for (const args of ffmpegRuns(list, wav, video, { ...run, trim: options.trim }, { passlog, maxBytes })) {
        const ran = spawnSync(ffmpeg, args, { encoding: 'utf8', cwd: frames.dir });
        if (ran.status !== 0) {
          return (ran.stderr || ran.error?.message || `exit ${ran.status}`).trim().split('\n').slice(-3).join(' | ');
        }
      }
      return null;
    };
    // crf 30 first, at the recorded size and rate (or the explicit ones): a short take or a small region stays as
    // small as it can be. With a target it stops at that size (-fs), so a take that does not fit costs only the
    // part encoded until then, and the planner's two-pass takes over.
    const crfHeight = options.scale === null ? 0 : options.scale;
    const crfTicks = Math.max(options.fpsTicks ?? source.ticks, source.ticks);
    let plan = {
      mode: 'crf', format: 'mp4', crf: options.crf ?? 30, height: crfHeight, fps: `20/${crfTicks}`,
      preset: options.preset ?? 'slow', tune: options.tune ?? 'none',
      audioBitrate: hasAudio ? (options.audioBitrate ?? '96k') : null,
    };
    failed = encodeWith(plan, limit);
    if (!failed && limit && fs.statSync(video).size >= limit * 0.99) {
      plan = planEncode(seconds, source, options, { hasAudio });
      failed = encodeWith(plan);
    }
    shown = plan.mode === 'crf'
      ? { ...plan, height: plan.height ? Math.min(plan.height, source.height) : source.height }
      : plan;
  }

  if (failed) return { ...result, videoSkipped: `ffmpeg failed: ${failed}` };
  fs.rmSync(frames.dir, { recursive: true, force: true });
  const { dir, ms, pattern: _, ...kept } = frames;
  const videoMb = Math.round(fs.statSync(video).size / 1e4) / 100;
  const encode = { ...shown, targetMb: options.targetMb ?? null, seconds: round(seconds, 1), videoMb };
  const over = options.targetMb && videoMb > options.targetMb
    ? { videoWarning: `${videoMb} MB is over --target-mb ${options.targetMb}: --trim it, lower --scale`
      + (format === 'gif' ? ', or use --out *.mp4 for long clips' : '') } : {};
  return { ...result, video, videoMb, encode, ...over, frames: { ...kept, ...timing } };
}

export const LIMIT_MS = 600_000;
const DEFAULT_MAX_MS = 120_000;

// record start: normalizes out/audio/format (silent video defaults to GIF, audio+video to MP4), expands --expect-ms
// into --max-ms (1.2x + 10 s), and with video + no --interval-ticks picks the capture rate. Mutates body and encode.
export function planRecordStart(body, encode) {
  const expectMs = body.expectMs;
  delete body.expectMs;
  if (expectMs !== undefined && !(Number.isInteger(expectMs) && expectMs >= 1000 && expectMs <= LIMIT_MS)) {
    throw new Error(`--expect-ms must be 1000-${LIMIT_MS}`);
  }
  if (expectMs !== undefined && body.maxMs === undefined) {
    body.maxMs = Math.min(LIMIT_MS, Math.round(expectMs * 1.2) + 10_000);
  }
  const givenFormat = encode.format ? String(encode.format).toLowerCase() : null;
  if (givenFormat !== null && !FORMATS.includes(givenFormat)) {
    throw new Error(`--format must be one of ${FORMATS.join(' ')}`);
  }
  if (typeof body.out === 'string') {
    const ext = path.extname(body.out).toLowerCase();
    if (ext === '.gif') {
      if (body.audio === true) throw new Error('--out ending in .gif has no audio; use .wav or .mp4 for sound');
      if (givenFormat && givenFormat !== 'gif') throw new Error(`--out ends in .gif, incompatible with --format ${givenFormat}`);
      encode.format = 'gif';
      body.audio = false;
      if (body.video === undefined) body.video = 'full';
    } else if (ext === '.mp4') {
      if (givenFormat && givenFormat !== 'mp4') throw new Error(`--out ends in .mp4, incompatible with --format ${givenFormat}`);
      encode.format = 'mp4';
      if (body.audio === undefined) body.audio = false;
      if (body.video === undefined) body.video = 'full';
    } else if (ext === '.wav') {
      if (body.audio === false) throw new Error('--out ending in .wav requires audio; use .gif or .mp4 for silent video');
      if (givenFormat === 'gif') throw new Error('--format gif has no audio; use --out <file>.gif');
      if (body.video && !givenFormat) encode.format = 'mp4';
    } else {
      throw new Error('--out must end in .gif, .mp4 or .wav');
    }
  }
  const checked = checkEncode(encode);
  if (!body.video || body.intervalTicks !== undefined) return null;
  const seconds = (expectMs ?? body.maxMs ?? DEFAULT_MAX_MS) / 1000;
  const hasAudio = body.audio !== false;
  body.intervalTicks = planCapture(seconds, checked, { hasAudio });
  return {
    intervalTicks: body.intervalTicks, fps: round(20 / body.intervalTicks, 2), plannedForS: seconds,
    ...(checked.format ? { format: checked.format } : {}),
  };
}
