// mc record stop: turns the frames and the WAV of a recording into one MP4. Needs ffmpeg (config "ffmpeg", else
// ffmpeg on PATH, else ~/.local/bin/ffmpeg); without it the frames directory and the WAV stay as they are.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome, paths } from '../core/paths.mjs';

// evidence defaults: a few minutes of game footage at 720p stay a few MB
export const ENCODE_DEFAULTS = { scale: 720, crf: 30, preset: 'slow', audioBitrate: '128k' };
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

// throws on a bad flag; called before the recording starts or stops, so a typo never costs a take
export function checkEncode(given) {
  const options = { ...ENCODE_DEFAULTS, ...given };
  const crf = Number(options.crf);
  if (!Number.isInteger(crf) || crf < 0 || crf > 51) throw new Error('--crf must be an integer 0-51');
  const scale = /^(0|off|none|false)$/i.test(String(options.scale)) ? 0 : Number(options.scale);
  if (!Number.isInteger(scale) || scale < 0) throw new Error('--scale must be a height in pixels, or off');
  if (!/^\d+k?$/i.test(String(options.audioBitrate))) throw new Error('--audio-bitrate must look like 128k');
  return { crf, scale, preset: String(options.preset), audioBitrate: String(options.audioBitrate) };
}

export function videoFilter({ scale }, fps) {
  const filters = [`fps=${fps}`];
  // only ever down: a small region (the hotbar) stays sharp at its own size
  if (scale) filters.push(`scale=-2:'min(${scale},ih)':flags=lanczos`);
  // H.264 needs even sizes
  filters.push('pad=ceil(iw/2)*2:ceil(ih/2)*2');
  return filters.join(',');
}

export function ffmpegArgs(list, wav, video, options, fps) {
  return [
    '-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-i', wav,
    '-vf', videoFilter(options, fps), '-r', fps, '-c:v', 'libx264', '-preset', options.preset,
    '-crf', String(options.crf), '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', options.audioBitrate,
    '-movflags', '+faststart', video,
  ];
}

// result: the answer of POST /record {action: "stop"}; given: encode flags of the stop command.
// Adds `video` (or `videoSkipped` with the reason).
export function muxRecording(config, result, given = {}) {
  const frames = result.frames;
  const options = checkEncode({ ...savedEncodeOptions(), ...given });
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
  const run = spawnSync(ffmpeg, ffmpegArgs(list, result.file, video, options, fps), { encoding: 'utf8' });
  if (run.status !== 0) {
    const reason = (run.stderr || run.error?.message || `exit ${run.status}`).trim().split('\n').slice(-3).join(' | ');
    return { ...result, videoSkipped: `ffmpeg failed: ${reason}` };
  }
  fs.rmSync(frames.dir, { recursive: true, force: true });
  const { dir, ms, pattern: _, ...kept } = frames;
  const bytes = fs.statSync(video).size;
  return { ...result, video, videoMb: Math.round(bytes / 1e5) / 10, encode: options, frames: kept };
}
