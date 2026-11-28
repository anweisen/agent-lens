// mc record stop: turns the frames and the WAV of a recording into one MP4. Needs ffmpeg (config "ffmpeg", else
// ffmpeg on PATH, else ~/.local/bin/ffmpeg); without it the frames directory and the WAV stay as they are.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome, paths } from '../core/paths.mjs';

// evidence defaults: two-pass to a size a forge accepts (OneDev takes about 10 MB); --crf is the explicit override
export const ENCODE_DEFAULTS = { scale: 720, targetMb: 9, crf: null, trim: null, preset: 'slow', audioBitrate: '96k' };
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

// --crf, --scale, --preset, --audio-bitrate are CLI-only: given at "record start" they are kept here until stop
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

// throws on a bad flag; called before the recording starts or stops, so a typo never costs a take.
// An explicit --crf switches the size target off.
export function checkEncode(given) {
  const options = { ...ENCODE_DEFAULTS, ...given };
  const explicitCrf = options.crf !== null && options.crf !== undefined && !OFF.test(String(options.crf));
  const crf = explicitCrf ? Number(options.crf) : 30;
  if (!Number.isInteger(crf) || crf < 0 || crf > 51) throw new Error('--crf must be an integer 0-51');
  const noTarget = explicitCrf || options.targetMb === null || OFF.test(String(options.targetMb));
  const targetMb = noTarget ? null : Number(options.targetMb);
  if (targetMb !== null && !(targetMb > 0)) throw new Error('--target-mb must be a size in MB, or off');
  if (explicitCrf && 'targetMb' in given && given.targetMb !== null && !OFF.test(String(given.targetMb))) {
    throw new Error('--crf and --target-mb exclude each other');
  }
  const scale = OFF.test(String(options.scale)) ? 0 : Number(options.scale);
  if (!Number.isInteger(scale) || scale < 0) throw new Error('--scale must be a height in pixels, or off');
  if (!/^\d+k?$/i.test(String(options.audioBitrate))) throw new Error('--audio-bitrate must look like 128k');
  return {
    ...(targetMb === null ? { crf } : { targetMb }),
    scale, trim: parseTrim(options.trim), preset: String(options.preset), audioBitrate: String(options.audioBitrate),
  };
}

const kbps = rate => (/k$/i.test(rate) ? Number(rate.slice(0, -1)) : Number(rate) / 1000);

// 5 % below the target for the container and the rate control's overshoot; never below 80k of picture
// (the target then cannot be met: the result says so), never above 4000k (no visible gain at 720p)
export function videoKbps(targetMb, seconds, audioBitrate) {
  const totalKbps = (targetMb * 8e3 * 0.95) / seconds;
  return Math.round(Math.min(4000, Math.max(80, totalKbps - kbps(audioBitrate))));
}

export function videoFilter({ scale }, fps) {
  const filters = [`fps=${fps}`];
  // only ever down: a small region (the hotbar) stays sharp at its own size
  if (scale) filters.push(`scale=-2:'min(${scale},ih)':flags=lanczos`);
  // H.264 needs even sizes
  filters.push('pad=ceil(iw/2)*2:ceil(ih/2)*2');
  return filters.join(',');
}

// one ffmpeg run per entry: crf in one, or a two-pass at a bitrate (pass 1 without sound, to /dev/null)
export function ffmpegRuns(list, wav, video, options, fps, { rateKbps, passlog } = {}) {
  const input = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-i', wav];
  const trim = options.trim
    ? ['-ss', String(options.trim.from), ...(options.trim.to === null ? [] : ['-to', String(options.trim.to)])]
    : [];
  const picture = ['-map', '0:v', '-vf', videoFilter(options, fps), '-r', fps, '-c:v', 'libx264',
    '-preset', options.preset, '-pix_fmt', 'yuv420p'];
  const sound = ['-map', '1:a', '-c:a', 'aac', '-b:a', options.audioBitrate, '-movflags', '+faststart', video];
  if (!rateKbps) return [[...input, ...trim, ...picture, '-crf', String(options.crf), ...sound]];
  const rate = ['-b:v', `${rateKbps}k`, '-maxrate', `${rateKbps * 2}k`, '-bufsize', `${rateKbps * 4}k`,
    '-passlogfile:v', passlog];
  return [
    [...input, ...trim, ...picture, ...rate, '-pass:v', '1', '-an', '-f', 'null', '/dev/null'],
    [...input, ...trim, ...picture, ...rate, '-pass:v', '2', ...sound],
  ];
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
  const ffmpeg = findFfmpeg(config);
  if (!ffmpeg) {
    return {
      ...result,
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
  // the recorded rate (one frame every intervalTicks game ticks): no duplicated frames
  const fps = `20/${frames.intervalTicks || 2}`;
  const fullSeconds = result.durationMs / 1000;
  const seconds = Math.min(options.trim?.to ?? fullSeconds, fullSeconds) - (options.trim?.from ?? 0);
  if (seconds <= 0) return { ...result, videoSkipped: `--trim starts after the end (${fullSeconds} s)` };
  const encodeWith = (runOptions, rate) => {
    const passlog = path.join(frames.dir, 'x264-pass');
    for (const args of ffmpegRuns(list, result.file, video, runOptions, fps, { rateKbps: rate, passlog })) {
      const run = spawnSync(ffmpeg, args, { encoding: 'utf8', cwd: frames.dir });
      if (run.status !== 0) {
        return (run.stderr || run.error?.message || `exit ${run.status}`).trim().split('\n').slice(-3).join(' | ');
      }
    }
    return null;
  };
  // a target first tries crf 30: a short take or a small region then stays as small as it can be, and only
  // what does not fit pays for the two passes
  let rateKbps;
  let failed = encodeWith({ ...options, crf: options.crf ?? 30 });
  if (!failed && options.targetMb && fs.statSync(video).size > options.targetMb * 1e6) {
    rateKbps = videoKbps(options.targetMb, seconds, options.audioBitrate);
    failed = encodeWith(options, rateKbps);
  }
  if (failed) return { ...result, videoSkipped: `ffmpeg failed: ${failed}` };
  fs.rmSync(frames.dir, { recursive: true, force: true });
  const { dir, ms, pattern: _, ...kept } = frames;
  const videoMb = Math.round(fs.statSync(video).size / 1e5) / 10;
  const encode = { ...options, ...(rateKbps ? { videoKbps: rateKbps } : { crf: options.crf ?? 30 }),
    seconds: Math.round(seconds * 10) / 10 };
  const over = options.targetMb && videoMb > options.targetMb
    ? { videoWarning: `${videoMb} MB is over --target-mb ${options.targetMb}: --trim it or lower --scale` } : {};
  return { ...result, video, videoMb, encode, ...over, frames: kept };
}
