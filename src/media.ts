/**
 * Media source helpers: build ntgcalls AudioDescription input for a given
 * AudioSource, and resolve YouTube/other sites to a direct audio URL via yt-dlp.
 */

import { spawn } from 'child_process';
import fs from 'node:fs';
import path from 'node:path';
import { MediaDependencyError, TgCallsError } from './errors.js';
import { Format, MediaSource, NTgCalls, StreamMode, type AudioDescription, type DeviceInfo, type MediaDevices } from 'ntgcalls';
import type { AudioFilterPreset, AudioSource, PlaybackFilterOptions, TgCallsOptions, VideoOptions } from './types.js';

/**
 * Resolve a hardware device selector (`undefined` / `'default'`, human-readable
 * device name, `DeviceInfo` object, or raw metadata JSON string) to its native
 * `ntgcalls` metadata string.
 */
export function resolveDeviceMetadata(
  kind: keyof MediaDevices,
  selector?: string | DeviceInfo,
  devices?: MediaDevices,
): string {
  if (selector && typeof selector === 'object' && typeof selector.metadata === 'string' && selector.metadata) {
    return selector.metadata;
  }
  const trimmed = String(selector ?? 'default').trim();
  if (!trimmed) {
    throw new TgCallsError(`Invalid empty ${kind} device selector`);
  }
  // Complete metadata does not need host device discovery (which can abort in native code).
  if (trimmed.startsWith('{')) {
    return trimmed;
  }
  const list = (devices ?? NTgCalls.getMediaDevices())[kind] ?? [];
  if (selector === undefined || selector === 'default') {
    if (list.length === 0) {
      throw new TgCallsError(`No local ${kind} hardware devices reported by ntgcalls`);
    }
    return list[0]!.metadata;
  }
  const byName = list.find((d) => d.name === trimmed || d.name.toLowerCase() === trimmed.toLowerCase());
  if (byName) {
    return byName.metadata;
  }
  return trimmed;
}

/** Build an ntgcalls camera (`MediaSource.DEVICE`) or screen (`MediaSource.DESKTOP`) description. */
export function deviceVideoDescription(
  kind: 'camera' | 'screen',
  selector: string | DeviceInfo | undefined,
  video: VideoOptions = {},
  devices?: MediaDevices,
) {
  const width = video.width ? (video.width % 2 !== 0 ? video.width - 1 : video.width) : 1280;
  const height = video.height ? (video.height % 2 !== 0 ? video.height - 1 : video.height) : 720;
  const fps = video.fps ?? 30;
  return {
    mediaSource: kind === 'screen' ? MediaSource.DESKTOP : MediaSource.DEVICE,
    input: resolveDeviceMetadata(kind, selector, devices),
    width,
    height,
    fps,
    keepOpen: true,
  };
}

export const AUDIO_FILTER_PRESETS: Record<Exclude<AudioFilterPreset, 'off' | { custom: string }>, string> = {
  bassboost: 'equalizer=f=60:width_type=h:width=50:g=10',
  nightcore: 'asetrate=48000*1.25,aresample=48000',
  vaporwave: 'asetrate=48000*0.8,aresample=48000',
  '8d': 'apulsator=hz=0.125',
  karaoke: 'stereotools=mlev=0.03',
  treble: 'equalizer=f=3000:width_type=h:width=1000:g=8',
  normalizer: 'dynaudnorm=f=150:g=15',
  echo: 'aecho=0.8:0.88:60:0.4',
};

/** Seconds of the source consumed per second of output: `speed`, times the tempo change of a preset. */
export function playbackRate(playback?: PlaybackFilterOptions): number {
  const preset = playback?.filter === 'nightcore' ? 1.25 : playback?.filter === 'vaporwave' ? 0.8 : 1;
  return (playback?.speed ?? 1) * preset;
}

/** Resolve an AudioFilterPreset into an ffmpeg `-af` filter string (or null when off). */
export function resolveAudioFilterExpression(filter?: AudioFilterPreset): string | null {
  if (!filter || filter === 'off') {return null;}
  if (typeof filter === 'object') {
    const expr = filter.custom?.trim();
    if (!expr || /[\0\r\n]/.test(expr)) {
      throw new Error('Custom audio filter must be a non-empty single-line ffmpeg filter expression');
    }
    return expr;
  }
  const preset = AUDIO_FILTER_PRESETS[filter];
  if (!preset) {
    throw new Error(`Unknown audio filter preset "${String(filter)}"`);
  }
  return preset;
}

/** Check PATH without spawning after WebRTC has started native worker threads. */
export function requireMediaExecutable(executable: string, binary: 'ffmpeg' | 'ffprobe'): string {
  const hasDirectory = /[\\/]/.test(executable);
  const directories = hasDirectory ? [''] : (process.env.PATH ?? '').split(path.delimiter);
  const extensions = process.platform === 'win32' && !path.extname(executable)
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';') : [''];
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = hasDirectory ? executable + extension : path.join(directory, executable + extension);
      try {
        if (!fs.statSync(candidate).isFile()) {continue;}
        fs.accessSync(candidate, fs.constants.X_OK);
        return executable;
      } catch { /* try the next PATH entry */ }
    }
  }
  throw new MediaDependencyError(binary, executable, binary === 'ffmpeg' ? 'ffmpegPath' : 'ffprobePath');
}

function hasMediaExecutable(executable: string): boolean {
  try { requireMediaExecutable(executable, 'ffmpeg'); return true; }
  catch { return false; }
}

function formatTrimmed(n: number, digits: number): string {
  return n.toFixed(digits).replace(/\.?0+$/, '');
}

/** Build the shell command that pipes decoded s16le PCM to stdout. */
export function pcmCommand(source: AudioSource, opts: TgCallsOptions, playback?: PlaybackFilterOptions): string {
  if (source.kind === 'shell') {return source.command;}
  if (source.kind === 'external') {
    throw new Error('External audio sources push frames via pushAudioFrame() and do not use a shell command.');
  }
  if (source.kind === 'device') {
    throw new Error('Hardware device sources use MediaSource.DEVICE natively and do not use a shell command.');
  }
  const ffmpeg = shellQuote(requireMediaExecutable(opts.ffmpegPath ?? 'ffmpeg', 'ffmpeg'));
  const seekPrefix = playback?.startSec !== undefined && playback.startSec > 0
    ? `-ss ${formatTrimmed(playback.startSec, 3)} `
    : '';
  const filters: string[] = [];
  if (playback?.volume !== undefined && playback.volume !== 100) {
    filters.push(`volume=${formatTrimmed(playback.volume / 100, 4)}`);
  }
  if (playback?.speed !== undefined && playback.speed !== 1) {
    filters.push(`atempo=${formatTrimmed(playback.speed, 4)}`);
  }
  const presetExpr = resolveAudioFilterExpression(playback?.filter);
  if (presetExpr) {
    filters.push(presetExpr);
  }
  const filterFlag = filters.length > 0 ? `-af ${shellQuote(filters.join(','))} ` : '';
  switch (source.kind) {
    case 'file':
      return `${ffmpeg} -vn ${seekPrefix}-i ${shellQuote(source.path)} -loglevel panic ${filterFlag}-f s16le -ac 2 -ar 48000 pipe:1`;
    case 'url':
      return `${ffmpeg} -vn -reconnect 1 -reconnect_at_eof 1 -reconnect_streamed 1 -reconnect_delay_max 2 ${seekPrefix}-i ${shellQuote(source.audioUrl ?? source.url)} -loglevel panic ${filterFlag}-f s16le -ac 2 -ar 48000 pipe:1`;
  }
}

/** Build the ntgcalls microphone description (EXTERNAL, DEVICE, or SHELL via ffmpeg). */
export function audioDescription(source: AudioSource, opts: TgCallsOptions, playback?: PlaybackFilterOptions) {
  if (source.kind === 'device') {
    if (source.microphone === false) {
      throw new TgCallsError('Device source has microphone disabled (microphone: false)');
    }
    const sampleRate = source.sampleRate ?? 48000;
    const channelCount = source.channels ?? 2;
    return {
      mediaSource: MediaSource.DEVICE,
      input: resolveDeviceMetadata('microphone', source.microphone),
      sampleRate,
      channelCount,
      keepOpen: true,
    };
  }
  if (source.kind === 'external') {
    const sampleRate = source.sampleRate ?? 48000;
    const channelCount = source.channels ?? 1;
    if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
      throw new Error('External audio source sampleRate must be a positive integer');
    }
    if (channelCount !== 1 && channelCount !== 2) {
      throw new Error('External audio source channels must be 1 or 2');
    }
    return {
      mediaSource: MediaSource.EXTERNAL,
      input: '',
      sampleRate,
      channelCount,
      keepOpen: source.keepOpen ?? true,
      // ntgcalls 4.x treats an unset EXTERNAL format as encoded media, not raw PCM.
      format: Format.PCM,
    };
  }
  return {
    mediaSource: MediaSource.SHELL,
    input: pcmCommand(source, opts, playback),
    sampleRate: 48000,
    channelCount: 2,
    keepOpen: false,
    format: Format.PCM,
  };
}

/** Native media probe; undefined on ntgcalls 3.x. Replaceable in tests because the binding is read-only. @internal */
export const mediaProbe: { getInfo?: typeof NTgCalls.getMediaInfo } = {
  getInfo: typeof NTgCalls.getMediaInfo === 'function' ? (file, mode) => NTgCalls.getMediaInfo(file, mode) : undefined,
};

/**
 * Describe a local file for the decoder built into ntgcalls 4.x, or return
 * undefined when ffmpeg is needed: seek, volume, speed and filters, surround
 * audio, anything that is not a regular file, or media ntgcalls cannot decode.
 *
 * ffmpeg is preferred when it is installed: rc04 goes silent for 3 to 4 seconds
 * when a call switches between its own decoder and a shell source, for example
 * at the first setVolume(). `nativeFilePlayback: true` always decodes natively.
 */
export async function nativeFileAudioDescription(
  source: AudioSource,
  opts: TgCallsOptions,
  playback?: PlaybackFilterOptions,
): Promise<AudioDescription | undefined> {
  if (source.kind !== 'file' || opts.nativeFilePlayback === false) {return undefined;}
  if (opts.nativeFilePlayback !== true && hasMediaExecutable(opts.ffmpegPath ?? 'ffmpeg')) {return undefined;}
  if ((playback?.startSec ?? 0) > 0 || (playback?.volume ?? 100) !== 100 || (playback?.speed ?? 1) !== 1
    || resolveAudioFilterExpression(playback?.filter)) {return undefined;}
  if (!mediaProbe.getInfo) {return undefined;}
  try {
    // Probing a FIFO or device would consume its data before playback.
    if (!(await fs.promises.stat(source.path)).isFile()) {return undefined;}
    const { audio } = await mediaProbe.getInfo(source.path, StreamMode.CAPTURE);
    if (!audio?.supported || audio.channels < 1 || audio.channels > 2) {return undefined;}
  } catch {
    return undefined; // ffmpeg may still read it, and otherwise reports the error
  }
  return {
    mediaSource: MediaSource.FILE,
    input: source.path,
    sampleRate: 48000,
    channelCount: 2,
    keepOpen: false,
    format: Format.AUTO,
  };
}

/**
 * Microphone description for playback: ffmpeg, or native decoding as nativeFileAudioDescription() describes.
 * Pass `withVideo` when a video channel plays the same file, so ffmpeg keeps both in sync.
 */
export async function playbackAudioDescription(
  source: AudioSource,
  opts: TgCallsOptions,
  playback?: PlaybackFilterOptions,
  withVideo = false,
): Promise<AudioDescription> {
  return (withVideo ? undefined : await nativeFileAudioDescription(source, opts, playback))
    ?? audioDescription(source, opts, playback);
}

/**
 * Build the PLAYBACK microphone AudioDescription that records incoming call
 * audio. ntgcalls mixes all remote speakers (its ThreadedAudioMixer) and pipes
 * s16le PCM to this shell command's stdin; ffmpeg encodes it to `path`
 * (container inferred from the extension, e.g. .wav / .mp3 / .opus). Stopping
 * the recording destroys the native writer, which SIGTERMs ffmpeg so it
 * finalizes the container cleanly.
 */
export function recordingDescription(
  path: string,
  sampleRate = 48000,
  channels = 1,
  ffmpegPath = 'ffmpeg',
) {
  const ffmpeg = shellQuote(requireMediaExecutable(ffmpegPath, 'ffmpeg'));
  const input = `${ffmpeg} -loglevel error -f s16le -ar ${sampleRate} -ac ${channels} -i pipe:0 -y ${shellQuote(path)}`;
  return {
    mediaSource: MediaSource.SHELL,
    input,
    sampleRate,
    channelCount: channels,
    keepOpen: false,
    format: Format.PCM,
  };
}

/** Containers ntgcalls 4.x finalizes completely, duration included. */
const NATIVE_RECORDING_FORMATS: Record<string, Format> = {
  '.ogg': Format.OGG, '.opus': Format.OGG, '.wav': Format.WAV, '.mp4': Format.MP4, '.m4a': Format.MP4,
};
/** Playable, but written without a duration: only used when ffmpeg is unavailable. */
const NATIVE_RECORDING_FALLBACK_FORMATS: Record<string, Format> = {
  '.mkv': Format.MATROSKA, '.mka': Format.MATROSKA, '.webm': Format.WEBM, '.flac': Format.FLAC,
};

/**
 * Describe a recording written by ntgcalls itself, or return undefined when ffmpeg is needed.
 * The caller must clear the previous PLAYBACK sink first: switching directly from an
 * EXTERNAL or SHELL sink to a FILE one records silence.
 */
export function nativeRecordingDescription(
  file: string,
  sampleRate = 48000,
  channels = 1,
  ffmpegPath = 'ffmpeg',
): AudioDescription | undefined {
  if (sampleRate !== 48000 || (channels !== 1 && channels !== 2)) {return undefined;}
  const extension = path.extname(file).toLowerCase();
  let format: Format | undefined = NATIVE_RECORDING_FORMATS[extension];
  if (format === undefined && NATIVE_RECORDING_FALLBACK_FORMATS[extension] !== undefined) {
    try { requireMediaExecutable(ffmpegPath, 'ffmpeg'); }
    catch { format = NATIVE_RECORDING_FALLBACK_FORMATS[extension]; }
  }
  // ntgcalls 3.x has no container formats, so the lookups above are undefined there.
  if (format === undefined) {return undefined;}
  return { mediaSource: MediaSource.FILE, input: file, sampleRate, channelCount: channels, keepOpen: false, format };
}

/**
 * Probe a video file or direct URL to extract original dimensions and frame rate,
 * calculating proportional target dimensions (even integers for YUV420p).
 * Matches pytgcalls ffmpeg.py check_stream behavior.
 */
export async function probeVideo(
  filePathOrUrl: string,
  opts: TgCallsOptions = { client: {} as never },
  target: VideoOptions = {},
): Promise<{ width: number; height: number; fps: number }> {
  const ffprobe = requireMediaExecutable(opts.ffprobePath ?? 'ffprobe', 'ffprobe');
  return new Promise((resolve) => {
    const args = [
      '-v', 'error',
      '-show_entries', 'stream=width,height,r_frame_rate,codec_type',
      '-of', 'json',
      filePathOrUrl,
    ];
    const proc = spawn(ffprobe, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    proc.stdout.on('data', (d: Buffer) => { out += d.toString(); });

    const fallback = () => {
      const w = target.width ?? 1280;
      const h = target.height ?? 720;
      const fps = target.fps ?? 30;
      resolve({
        width: w % 2 !== 0 ? w - 1 : w,
        height: h % 2 !== 0 ? h - 1 : h,
        fps,
      });
    };

    const timer = setTimeout(() => {
      proc.kill();
      fallback();
    }, 7000);

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        return fallback();
      }
      try {
        const data = JSON.parse(out) as {
          streams?: Array<{
            codec_type?: string;
            width?: number;
            height?: number;
            r_frame_rate?: string;
          }>;
        };
        const vStream = data.streams?.find((s) => s.codec_type === 'video');
        if (!vStream || !vStream.width || !vStream.height) {
          return fallback();
        }

        const origW = Number(vStream.width);
        const origH = Number(vStream.height);
        const maxW = target.width ?? 1280;
        const maxH = target.height ?? 720;
        const ratio = origW / origH;

        let newW = Math.min(origW, maxW);
        let newH = Math.floor(newW / ratio);

        if (newH > maxH && target.adjustByHeight !== false) {
          newH = maxH;
          newW = Math.floor(newH * ratio);
        }

        // Even dimensions required for YUV420p
        newW = newW % 2 !== 0 ? newW - 1 : newW;
        newH = newH % 2 !== 0 ? newH - 1 : newH;

        let fps = target.fps ?? 30;
        if (!target.fps && vStream.r_frame_rate && typeof vStream.r_frame_rate === 'string') {
          const parts = vStream.r_frame_rate.split('/');
          if (parts.length === 2 && Number(parts[1]) > 0) {
            const parsedFps = Math.round(Number(parts[0]) / Number(parts[1]));
            if (parsedFps > 0 && parsedFps <= 30) {
              fps = parsedFps;
            }
          }
        }
        resolve({ width: newW, height: newH, fps });
      } catch {
        fallback();
      }
    });

    proc.on('error', () => {
      clearTimeout(timer);
      fallback();
    });
  });
}

/**
 * Build the ntgcalls camera/screen description using PyTgCalls' raw yuv420p
 * FFmpeg pipeline.
 */
export function videoDescription(
  source: Exclude<AudioSource, { kind: 'shell' | 'external' | 'device' }>,
  video: VideoOptions,
  opts: TgCallsOptions,
  playback?: PlaybackFilterOptions,
) {
  const ffmpeg = shellQuote(requireMediaExecutable(opts.ffmpegPath ?? 'ffmpeg', 'ffmpeg'));
  const width = video.width ? (video.width % 2 !== 0 ? video.width - 1 : video.width) : 1280;
  const height = video.height ? (video.height % 2 !== 0 ? video.height - 1 : video.height) : 720;
  const fps = video.fps ?? 30;
  const seekPrefix = playback?.startSec !== undefined && playback.startSec > 0
    ? `-ss ${formatTrimmed(playback.startSec, 3)} `
    : '';
  const ptsPrefix = playback?.speed !== undefined && playback.speed !== 1
    ? `setpts=${formatTrimmed(1 / playback.speed, 6)}*PTS,`
    : '';
  const scaleFilter = `${ptsPrefix}scale=${width}:${height}:flags=bicubic,format=yuv420p`;
  let input: string;
  if (source.kind === 'file') {
    input = `${ffmpeg} -an ${seekPrefix}-i ${shellQuote(source.path)} -loglevel panic -f rawvideo -r ${fps} -pix_fmt yuv420p -vf ${scaleFilter} pipe:1`;
  } else {
    input = `${ffmpeg} -an -reconnect 1 -reconnect_at_eof 1 -reconnect_streamed 1 -reconnect_delay_max 2 ${seekPrefix}-i ${shellQuote(source.url)} -loglevel panic -f rawvideo -r ${fps} -pix_fmt yuv420p -vf ${scaleFilter} pipe:1`;
  }
  return {
    mediaSource: MediaSource.SHELL,
    input,
    width,
    height,
    fps,
    keepOpen: false,
    format: Format.I420,
  };
}

function shellQuote(s: string): string {
  if (process.platform === 'win32') {
    return `"${s.replace(/"/g, '')}"`;
  }
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) {
    return s;
  }
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/**
 * Resolve a YouTube (or any yt-dlp-supported) link to a direct audio URL.
 * Returns null when yt-dlp fails or is missing.
 */
export async function resolveYouTube(
  url: string,
  opts: TgCallsOptions,
  video = false,
): Promise<string | null> {
  const bin = opts.ytDlpPath ?? 'yt-dlp';
  const format = video
    ? 'best[height<=720]/bestvideo[height<=720]+bestaudio/best'
    : 'bestaudio/best';
  return new Promise((resolve) => {
    const proc = spawn(bin, [
      '-f', format,
      '--no-playlist',
      '-g',
      '--',
      url,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let out = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve(null);
    }, 20_000);

    proc.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
      if (code === 0 && lines.length > 0) {
        resolve(lines[lines.length - 1]);
      } else {
        resolve(null);
      }
    });
  });
}

/**
 * Resolve a YouTube (or any yt-dlp-supported) link for VIDEO playback.
 *
 * Mirrors pytgcalls' YtDlp.extract(): separate video + audio streams
 * (`bestvideo[vcodec~="(vp09|avc1)"]+m4a/best`) sorted toward `maxHeight`
 * (`-S res:N`). Restricting to vp09/avc1 avoids AV1, which is very heavy to
 * decode in real time on a small VPS. Unlike resolveYouTube(), the picture is
 * not stuck at the low-res pre-merged `best` format. `-g` prints one URL per
 * stream: line 1 = video, line 2 = audio. When only one URL comes back (a
 * single combined format) `audioUrl` is omitted and `url` carries both.
 */
export async function resolveYouTubeStreams(
  url: string,
  opts: TgCallsOptions,
  maxHeight = 720,
): Promise<{ url: string; audioUrl?: string } | null> {
  const bin = opts.ytDlpPath ?? 'yt-dlp';
  const format = 'bestvideo[vcodec~="(vp09|avc1)"]+m4a/best';
  return new Promise((resolve) => {
    const proc = spawn(bin, [
      '-f', format,
      '-S', `res:${maxHeight}`,
      '--no-playlist',
      '--no-warnings',
      '-g',
      '--',
      url,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let out = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve(null);
    }, 20_000);

    proc.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
      if (code !== 0 || lines.length === 0) {
        resolve(null);
      } else if (lines.length >= 2) {
        resolve({ url: lines[0], audioUrl: lines[1] });
      } else {
        resolve({ url: lines[0] });
      }
    });
  });
}
