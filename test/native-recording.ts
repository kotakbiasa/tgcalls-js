import assert from 'node:assert/strict';
import { Format, MediaSource, StreamMode } from 'ntgcalls';
import { MediaDependencyError, TgCallsClient } from '../src/index.js';
import { nativeRecordingDescription } from '../src/media.js';

// Mixed recordings are written by ntgcalls where it produces a complete file; ffmpeg covers the rest.
const present = process.execPath, missing = '/nonexistent/ffmpeg';
for (const [file, format] of [['a.ogg', Format.OGG], ['a.OPUS', Format.OGG], ['a.wav', Format.WAV], ['a.mp4', Format.MP4], ['a.m4a', Format.MP4]] as const) {
  assert.deepEqual(nativeRecordingDescription(file, 48000, 2, present),
    { mediaSource: MediaSource.FILE, input: file, sampleRate: 48000, channelCount: 2, keepOpen: false, format });
}
for (const [file, format] of [['a.mkv', Format.MATROSKA], ['a.mka', Format.MATROSKA], ['a.webm', Format.WEBM], ['a.flac', Format.FLAC]] as const) {
  assert.equal(nativeRecordingDescription(file, 48000, 1, present), undefined, `${file}: ffmpeg also writes the duration`);
  assert.equal(nativeRecordingDescription(file, 48000, 1, missing)?.format, format, `${file}: native without ffmpeg`);
}
assert.equal(nativeRecordingDescription('a.mp3', 48000, 1, missing), undefined);
assert.equal(nativeRecordingDescription('noextension', 48000, 1, missing), undefined);
assert.equal(nativeRecordingDescription('a.wav', 16000, 1, present), undefined, 'other sample rates use ffmpeg');

const chat = -100321n, sinks: any[] = [];
const adapter: any = { isAdapter: true, resolveChatId: async (id: bigint) => id, getGroupCall: async () => ({ id: 1n, accessHash: 2n }),
  joinGroupCall: async () => '{}', extractConnectionParams: (x: string) => x, leaveGroupCall: async () => {},
  installUpdateHandler: () => () => {}, dispose: () => {} };
const make = (ffmpegPath: string) => {
  const tg = new TgCallsClient({ client: adapter, ffmpegPath });
  for (const [name, value] of Object.entries({ createCall: async () => '{"ssrc":1}', connect: async () => {}, stop: async () => {},
    mute: async () => true, unmute: async () => true, onStreamEnd: () => {}, onConnectionChange: () => {}, onRemoteSourceChange: () => {}, onFrames: () => {},
    setStreamSources: async (_id: bigint, mode: StreamMode, media: any) => {
      await new Promise((r) => setTimeout(r, 5));
      if (mode === StreamMode.PLAYBACK) sinks.push(media.microphone?.mediaSource ?? 'cleared');
    },
  })) Object.defineProperty(tg.ntg, name, { configurable: true, value });
  return tg;
};
const tg = make(present);
await tg.join(chat, { kind: 'shell', command: 'true' }, { autoLeave: false });
await tg.onAudioFrame(chat, () => {});
await tg.startRecording(chat, 'a.ogg');
assert.deepEqual(sinks, [MediaSource.EXTERNAL, 'cleared', MediaSource.FILE], 'the frame sink is cleared first, otherwise the file is silent');
await tg.onAudioFrame(chat, () => {});
assert.equal(sinks.length, 3, 'a subscription does not take PLAYBACK from the recorder');
await tg.stopRecording(chat);

// Subscribing while a recording starts must not slip a frame sink between clear and record.
sinks.length = 0;
await Promise.all([tg.startRecording(chat, 'b.wav'), tg.onAudioFrame(chat, () => {}), tg.onVideoFrame(chat, () => {})]);
assert.deepEqual(sinks, ['cleared', MediaSource.FILE]);
await tg.stopRecording(chat);

sinks.length = 0;
await tg.startRecording(chat, 'c.ogg', { native: false });
assert.deepEqual(sinks, [MediaSource.SHELL], 'opt-out');
await tg.dispose();

const bare = make(missing);
await bare.join(chat, { kind: 'shell', command: 'true' }, { autoLeave: false });
await bare.startRecording(chat, 'd.flac');
await assert.rejects(bare.startRecording(chat, 'e.mp3'), MediaDependencyError);
assert.equal(bare.getRecording(chat)?.path, 'd.flac', 'an impossible target keeps the current recording');
await bare.dispose();
console.log('Native recording: format selection, ffmpeg fallback, sink clearing and subscription ordering passed.');
process.exit(0);
