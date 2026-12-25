import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Format, MediaSource, StreamMode } from 'ntgcalls';
import { MediaDependencyError, TgCallsClient } from '../src/index.js';
import { mediaProbe, nativeFileAudioDescription, playbackAudioDescription } from '../src/media.js';

// Local files play through the ntgcalls decoder; ffmpeg is only the fallback.
const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'tgcalls-native-playback-'));
function wav(name: string, channels: number): string {
  const data = Buffer.alloc(4800 * 2 * channels), head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); head.writeUInt16LE(channels, 22); head.writeUInt32LE(48000, 24);
  head.writeUInt32LE(48000 * channels * 2, 28); head.writeUInt16LE(channels * 2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(data.length, 40);
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.concat([head, data]));
  return file;
}
const song = { kind: 'file' as const, path: wav('song.wav', 2) };
const corrupt = { kind: 'file' as const, path: path.join(dir, 'corrupt.mp4') };
fs.writeFileSync(corrupt.path, 'This is not a media container.');
const noFfmpeg = { client: {} as never, ffmpegPath: path.join(dir, 'missing-ffmpeg') };
const ffmpegFirst = { client: {} as never, ffmpegPath: process.execPath }; // any executable: commands are only built
const withFfmpeg = { ...ffmpegFirst, nativeFilePlayback: true };

try {
  // Native, and no ffmpeg needed at all.
  assert.deepEqual(await playbackAudioDescription(song, noFfmpeg), {
    mediaSource: MediaSource.FILE, input: song.path, sampleRate: 48000, channelCount: 2, keepOpen: false, format: Format.AUTO,
  });
  assert.equal((await playbackAudioDescription(song, noFfmpeg, { volume: 100, speed: 1, filter: 'off', startSec: 0 })).mediaSource, MediaSource.FILE);

  // With ffmpeg installed a track stays on one decoder, because switching is silent for seconds.
  assert.equal((await playbackAudioDescription(song, ffmpegFirst)).mediaSource, MediaSource.SHELL, 'ffmpeg is the default');
  assert.equal((await playbackAudioDescription(song, withFfmpeg)).mediaSource, MediaSource.FILE, 'opt-in');

  // Everything native decoding does not cover goes through ffmpeg.
  for (const [why, playback] of Object.entries({
    seek: { startSec: 3 }, volume: { volume: 50 }, speed: { speed: 1.5 }, filter: { filter: 'bassboost' as const },
  })) {
    const desc = await playbackAudioDescription(song, withFfmpeg, playback);
    assert.equal(desc.mediaSource, MediaSource.SHELL, why);
    assert.equal(desc.format, Format.PCM);
  }
  assert.equal((await playbackAudioDescription(song, withFfmpeg, undefined, true)).mediaSource, MediaSource.SHELL, 'video keeps ffmpeg');
  assert.equal((await playbackAudioDescription(song, { ...withFfmpeg, nativeFilePlayback: false })).mediaSource, MediaSource.SHELL, 'opt-out');
  for (const source of [corrupt, { kind: 'file' as const, path: path.join(dir, 'absent.mp3') }, { kind: 'file' as const, path: dir },
    { kind: 'file' as const, path: wav('surround.wav', 6) }, { kind: 'url' as const, url: 'https://example.invalid/a.mp3' }]) {
    assert.equal((await playbackAudioDescription(source, withFfmpeg)).mediaSource, MediaSource.SHELL);
  }
  await assert.rejects(playbackAudioDescription(corrupt, noFfmpeg), MediaDependencyError);
  if (process.platform !== 'win32') {
    const fifo = path.join(dir, 'pipe.mp3');
    execFileSync('mkfifo', [fifo]);
    assert.equal(await nativeFileAudioDescription({ kind: 'file', path: fifo }, noFfmpeg), undefined, 'a FIFO is never probed');
  }

  // Bindings without getMediaInfo (3.x) keep using ffmpeg.
  const probe = mediaProbe.getInfo;
  try {
    mediaProbe.getInfo = undefined;
    assert.equal((await playbackAudioDescription(song, withFfmpeg)).mediaSource, MediaSource.SHELL);

    // Facade: a slow probe must not let an older switch overtake a newer one.
    mediaProbe.getInfo = async (file: string) => {
      if (file.endsWith('slow.wav')) {await new Promise((r) => setTimeout(r, 60));}
      return { container: 'wav', durationMs: 100n, audio: { codec: 'pcm_s16le', sampleRate: 48000, channels: 2, supported: true, passthrough: false } };
    };
    const chat = -100123n, sent: any[] = [];
    const adapter: any = { isAdapter: true, resolveChatId: async (id: bigint) => id, getGroupCall: async () => ({ id: 1n, accessHash: 2n }),
      joinGroupCall: async () => '{}', extractConnectionParams: (x: string) => x, leaveGroupCall: async () => {},
      installUpdateHandler: () => () => {}, dispose: () => {} };
    const tg = new TgCallsClient({ client: adapter, ffmpegPath: process.execPath, nativeFilePlayback: true });
    for (const [name, value] of Object.entries({ createCall: async () => '{"ssrc":1}', connect: async () => {}, stop: async () => {},
      mute: async () => true, unmute: async () => true, onStreamEnd: () => {}, onConnectionChange: () => {}, onRemoteSourceChange: () => {},
      setStreamSources: async (_id: bigint, mode: StreamMode, media: any) => { if (mode === StreamMode.CAPTURE) sent.push(media.microphone); },
    })) Object.defineProperty(tg.ntg, name, { configurable: true, value });
    await tg.join(chat, song, { autoLeave: false });
    assert.equal(sent.at(-1).mediaSource, MediaSource.FILE, 'join plays the file natively');
    const slow = { kind: 'file' as const, path: wav('slow.wav', 2) }, last = { kind: 'shell' as const, command: 'last' };
    const switching = [tg.setSource(chat, slow), tg.setSource(chat, last)];
    await Promise.all(switching);
    assert.deepEqual(sent.slice(-2).map((m) => m.input), [slow.path, 'last'], 'switches run in call order');
    assert.deepEqual(tg.getCurrent(chat), last);
    await tg.setSource(chat, song);
    await tg.setVolume(chat, 40);
    assert.equal(sent.at(-1).mediaSource, MediaSource.SHELL, 'changing volume moves the track to ffmpeg');
    const count = sent.length, pending = tg.setSource(chat, slow, { volume: 100 });
    const rejected = assert.rejects(pending, /No active call/);
    await new Promise((r) => setTimeout(r, 10));
    await tg.leave(chat);
    await rejected;
    assert.equal(sent.length, count, 'leaving during the probe sends nothing to a stopped call');
    await tg.dispose();
  } finally {
    mediaProbe.getInfo = probe;
  }
  console.log('Native file playback: decoder selection, ffmpeg fallback, opt-out and switch order passed.');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
