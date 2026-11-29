// mc record stop: turns the frames and the WAV of a recording into one MP4. Needs ffmpeg (config "ffmpeg", else
// ffmpeg on PATH, else ~/.local/bin/ffmpeg); without it the frames directory and the WAV stay as they are.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome, paths } from '../core/paths.mjs';

// evidence defaults: sized for a forge upload (OneDev takes about 10 MB). null = chosen by the encode planner;
// --crf is a fixed quality instead of a size
export const ENCODE_DEFAULTS = {
  targetMb: 9, crf: null, trim: null, scale: null, fps: null, preset: null, tune: null, audioBitrate: null,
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

// throws on a bad flag; called before the recording starts or stops, so a typo never costs a take.
// An explicit --crf switches the size target off. null = left to the planner.
export function checkEncode(given) {
  const options = { ...ENCODE_DEFAULTS, ...given };
  const set = key => options[key] !== null && options[key] !== undefined;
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
  return {
    ...(targetMb === null ? { crf: crf ?? 30 } : { targetMb }),
    trim: parseTrim(options.trim), scale, fpsTicks: set('fps') ? parseFps(options.fps) : null, preset, tune,
    audioBitrate,
  };
}

const kbps = rate => (/k$/i.test(rate) ? Number(rate.slice(0, -1)) : Number(rate) / 1000);

// 5 % below the target for the container and the rate control's overshoot; never below 40k of picture
// (the target then cannot be met: the result says so), never above 4000k (no visible gain at 720p)
export function videoKbps(targetMb, seconds, audioBitrate) {
  const totalKbps = (targetMb * 8e3 * 0.95) / seconds;
  return Math.round(Math.min(4000, Math.max(40, totalKbps - kbps(audioBitrate))));
}

// Encode planner. Calibrated with VMAF (at the 800 px PR embed width and fullscreen) on a real take: the CYP-493 finale,
// 1280x720 at 10 fps, text cards, a night camera flight, two-pass x264. bppf = video bits per pixel and frame at
// the output size and rate. Numbers and method: docs/usage.md "Recording size and quality".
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

const evenWidth = (source, height) => Math.max(2, Math.round((source.width * height) / source.height / 2) * 2);
const bppfOf = (rate, width, height, fps) => (rate * 1000) / (width * height * fps);
const round = (value, digits) => Math.round(value * 10 ** digits) / 10 ** digits;

// source: {width, height, ticks} of the recorded frames (ticks per frame); options from checkEncode
export function planEncode(seconds, source, options) {
  const totalKbps = (options.targetMb * 8e3 * 0.95) / seconds;
  const audioBitrate = options.audioBitrate ?? PLAN.audio.find(([from]) => totalKbps >= from)[1];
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
    mode: 'two-pass', width, height, fps: `20/${ticks}`, videoKbps: rate, audioBitrate,
    preset: options.preset ?? (bppf < PLAN.slowFromBppf ? 'veryslow' : 'slow'), tune: options.tune ?? 'animation',
    bppf: round(bppf, 4), predictedMb: round(((rate + kbps(audioBitrate)) * seconds) / 8e3 * 1.003, 2),
  };
}

// record start: the capture interval for a take of about this length, so the frames are taken at the rate the
// encode will use. A 1280x720 window is assumed (a smaller region only ever fits better).
export function planCapture(seconds, options) {
  if (options.targetMb === undefined || options.targetMb === null) return 2;
  const plan = planEncode(seconds, { width: 1280, height: 720, ticks: 1 }, { ...options, fpsTicks: null });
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

// one ffmpeg run per entry: crf in one (stopped at maxBytes), or a two-pass at a bitrate (pass 1 without sound)
export function ffmpegRuns(list, wav, video, run, { passlog, maxBytes } = {}) {
  const input = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-i', wav];
  const trim = run.trim
    ? ['-ss', String(run.trim.from), ...(run.trim.to === null ? [] : ['-to', String(run.trim.to)])]
    : [];
  const picture = ['-map', '0:v', '-vf', videoFilter(run, run.fps), '-r', run.fps, '-c:v', 'libx264',
    '-preset', run.preset, ...(run.tune && run.tune !== 'none' ? ['-tune', run.tune] : []), '-pix_fmt', 'yuv420p'];
  const sound = ['-map', '1:a', '-c:a', 'aac', '-b:a', run.audioBitrate, '-movflags', '+faststart', video];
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
  const saved = savedEncodeOptions();
  // stop wins, also across the two modes
  if ('crf' in given) delete saved.targetMb;
  if ('targetMb' in given) delete saved.crf;
  const options = checkEncode({ ...saved, ...given });
  if (!frames?.count) return result;
  const timing = frameTiming(frames);
  const ffmpeg = findFfmpeg(config);
  if (!ffmpeg) {
    return {
      ...result, frames: { ...frames, ...timing },
      videoSkipped: 'ffmpeg not found (config "ffmpeg", PATH, ~/.local/bin): frames and WAV are kept',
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
  const video = result.file.replace(/\.wav$/i, '.mp4');
  const fullSeconds = result.durationMs / 1000;
  const seconds = Math.min(options.trim?.to ?? fullSeconds, fullSeconds) - (options.trim?.from ?? 0);
  if (seconds <= 0) return { ...result, videoSkipped: `--trim starts after the end (${fullSeconds} s)` };
  const source = { width: frames.rect?.w ?? 1280, height: frames.rect?.h ?? 720, ticks: frames.intervalTicks || 2 };
  const encodeWith = (run, maxBytes) => {
    const passlog = path.join(frames.dir, 'x264-pass');
    for (const args of ffmpegRuns(list, result.file, video, { ...run, trim: options.trim }, { passlog, maxBytes })) {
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
    mode: 'crf', crf: options.crf ?? 30, height: crfHeight, fps: `20/${crfTicks}`, preset: options.preset ?? 'slow',
    tune: options.tune ?? 'none', audioBitrate: options.audioBitrate ?? '96k',
  };
  const limit = options.targetMb ? Math.round(options.targetMb * 1e6) : null;
  let failed = encodeWith(plan, limit);
  if (!failed && limit && fs.statSync(video).size >= limit * 0.99) {
    plan = planEncode(seconds, source, options);
    failed = encodeWith(plan);
  }
  if (failed) return { ...result, videoSkipped: `ffmpeg failed: ${failed}` };
  fs.rmSync(frames.dir, { recursive: true, force: true });
  const { dir, ms, pattern: _, ...kept } = frames;
  const videoMb = Math.round(fs.statSync(video).size / 1e4) / 100;
  const shown = plan.mode === 'crf'
    ? { ...plan, height: plan.height ? Math.min(plan.height, source.height) : source.height }
    : plan;
  const encode = { ...shown, targetMb: options.targetMb ?? null, seconds: round(seconds, 1), videoMb };
  const over = options.targetMb && videoMb > options.targetMb
    ? { videoWarning: `${videoMb} MB is over --target-mb ${options.targetMb}: --trim it or lower --scale` } : {};
  return { ...result, video, videoMb, encode, ...over, frames: { ...kept, ...timing } };
}

export const LIMIT_MS = 600_000;
const DEFAULT_MAX_MS = 120_000;

// record start: --expect-ms (CLI-only) sets --max-ms to 1.2x it plus 10 s unless given, and with --video and no
// --interval-ticks the take's expected length (else --max-ms) picks the capture rate. Changes body; returns what
// was planned, for the start result.
export function planRecordStart(body, encode) {
  const expectMs = body.expectMs;
  delete body.expectMs;
  if (expectMs !== undefined && !(Number.isInteger(expectMs) && expectMs >= 1000 && expectMs <= LIMIT_MS)) {
    throw new Error(`--expect-ms must be 1000-${LIMIT_MS}`);
  }
  if (expectMs !== undefined && body.maxMs === undefined) {
    body.maxMs = Math.min(LIMIT_MS, Math.round(expectMs * 1.2) + 10_000);
  }
  if (!body.video || body.intervalTicks !== undefined) return null;
  const seconds = (expectMs ?? body.maxMs ?? DEFAULT_MAX_MS) / 1000;
  body.intervalTicks = planCapture(seconds, checkEncode(encode));
  return { intervalTicks: body.intervalTicks, fps: round(20 / body.intervalTicks, 2), plannedForS: seconds };
}
