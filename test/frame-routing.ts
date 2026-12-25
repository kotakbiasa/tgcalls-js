import assert from 'node:assert/strict';
import { MediaSource, StreamDevice, StreamMode } from 'ntgcalls';
import { GeminiLiveSession, TgCallsClient } from '../src/index.js';

const chat = -100999n, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const make = () => {
  const state = { sinks: [] as any[], log: [] as string[], frames: (() => {}) as (id: bigint, mode: StreamMode, device: StreamDevice, frames: any[]) => void };
  const adapter: any = { isAdapter: true, resolveChatId: async (id: bigint) => id, getGroupCall: async () => ({ id: 1n, accessHash: 2n }), joinGroupCall: async () => '{}',
    extractConnectionParams: (x: string) => x, leaveGroupCall: async () => { state.log.push('left'); }, installUpdateHandler: () => () => { state.log.push('uninstalled'); }, dispose: () => {} };
  const tg = new TgCallsClient({ client: adapter, ffmpegPath: process.execPath, logger: { error: () => {} } as any });
  for (const [name, value] of Object.entries({ createCall: async () => '{"ssrc":1}', connect: async () => {}, stop: async () => {},
    onStreamEnd: () => {}, onConnectionChange: () => {}, onRemoteSourceChange: () => {}, onFrames: (cb: typeof state.frames) => { state.frames = cb; },
    setStreamSources: async (_id: bigint, mode: StreamMode, media: any) => { if (mode === StreamMode.PLAYBACK) {state.sinks.push(media);} },
  })) {Object.defineProperty(tg.ntg, name, { configurable: true, value });}
  return { tg, state };
};
const speaker = { name: 'Test', metadata: '{"id":"spk"}' };
const audio = (level: number) => { const data = Buffer.alloc(960); for (let i = 0; i < 480; i++) {data.writeInt16LE(level, i * 2);} return [{ ssrc: 5n, data, frameData: { absoluteCaptureTimestampMs: 1n } }]; };

{ // Audio, video, speaker and recording share PLAYBACK.
  const { tg, state } = make();
  await tg.join(chat, { kind: 'external' });
  await tg.onVideoFrame(chat, () => {});
  const received: any[] = [];
  await tg.onAudioFrame(chat, (frame) => { received.push(frame); }, { sampleRate: 16000 });
  assert.deepEqual(Object.keys(state.sinks.at(-1)).sort(), ['camera', 'microphone', 'screen'], 'audio keeps the video sinks');
  assert.equal(state.sinks.at(-1).microphone.sampleRate, 48000, 'the first audio format stays');
  state.frames(chat, StreamMode.PLAYBACK, StreamDevice.MICROPHONE, audio(1000));
  await sleep(5);
  assert.equal(received[0].pcm.byteLength, 320, 'a later subscriber still gets the rate it asked for');

  await tg.startRecording(chat, 'x.ogg');
  const recording = state.sinks.length;
  await assert.rejects(tg.enableSpeakerOutput(chat, speaker), /stopRecording/);
  assert.equal(state.sinks.length, recording, 'the recording keeps PLAYBACK');
  assert.equal(await tg.stopRecording(chat), 'x.ogg');
  assert.deepEqual(state.sinks.at(-2), {}, 'the recorder is closed first');
  assert.deepEqual(Object.keys(state.sinks.at(-1)).sort(), ['camera', 'microphone', 'screen'], 'subscribers get frames again');

  await tg.enableSpeakerOutput(chat, speaker);
  assert.equal(state.sinks.at(-1).microphone.mediaSource, MediaSource.DEVICE);
  assert.ok(state.sinks.at(-1).camera, 'the speaker keeps the video sinks');
  await tg.onAudioFrame(chat, () => {});
  assert.equal(state.sinks.at(-1).microphone.mediaSource, MediaSource.EXTERNAL, 'the latest audio request wins');
  await tg.dispose();
}
{ // A stream viewer gets a new native id when it rejoins.
  const { tg, state } = make();
  await tg.join(chat, { kind: 'external' });
  const viewer = { nativeId: -9001n, mode: 'STREAM' };
  (tg as any).viewers.set(chat, viewer);
  let count = 0, video = 0;
  await tg.onAudioFrame(chat, () => { count++; });
  await tg.onVideoFrame(chat, () => { video++; });
  const picture = [{ ssrc: 5n, data: Buffer.alloc(24), frameData: { width: 4, height: 4, rotation: 0, absoluteCaptureTimestampMs: 1n } }];
  for (const id of [-9001n, -9002n]) {
    viewer.nativeId = id;
    state.frames(id, StreamMode.PLAYBACK, StreamDevice.MICROPHONE, audio(1000));
    state.frames(id, StreamMode.PLAYBACK, StreamDevice.CAMERA, picture);
  }
  state.frames(-9001n, StreamMode.PLAYBACK, StreamDevice.MICROPHONE, audio(1000));
  await sleep(5);
  assert.deepEqual([count, video], [2, 2]);
  (tg as any).viewers.delete(chat);
  await tg.dispose();
}
{ // speechEnd also comes when frames stop, once, and not after unsubscribing.
  const { tg, state } = make();
  await tg.join(chat, { kind: 'external' });
  const events: string[] = [];
  const off = await tg.onVoiceActivity(chat, (event) => { events.push(event.type); });
  const speak = () => { for (let i = 0; i < 5; i++) {state.frames(chat, StreamMode.PLAYBACK, StreamDevice.MICROPHONE, audio(9000));} };
  speak(); await sleep(150); speak(); await sleep(200);
  assert.deepEqual(events, ['speechStart'], 'a short gap does not end the speech');
  await sleep(200);
  assert.deepEqual(events, ['speechStart', 'speechEnd']);
  speak(); await sleep(5); off(); await sleep(400);
  assert.deepEqual(events, ['speechStart', 'speechEnd', 'speechStart']);
  await tg.dispose();
}
{ // dispose() finishes although one step fails.
  const { tg, state } = make();
  await tg.join(chat, { kind: 'external' });
  (tg as any).conferenceController = { dispose: async () => { throw new Error('Conference cleanup failed'); }, getHandles: () => [] };
  await assert.rejects(tg.dispose(), /Conference cleanup failed/);
  assert.deepEqual(state.log, ['left', 'uninstalled']);
  assert.deepEqual(tg.activeCalls(), []);
}
{ // The server closing the Gemini socket ends the session visibly; our own close() is not an error.
  const run = async (closeDuringStart: boolean) => {
    const on: Record<string, (event: any) => void> = {}, errors: string[] = [];
    let unsubscribed = 0;
    const port: any = { interruptAudio: async () => ({ droppedFrames: 0, droppedBytes: 0 }), pushAudioFrame: async () => {},
      onAudioFrame: async () => { if (closeDuringStart) {on.close!({ code: 1011 });} return () => { unsubscribed++; }; } };
    const socket: any = { addEventListener: (type: string, listener: (event: any) => void) => { on[type] = listener; }, send: () => {}, close: () => { on.close!({ code: 1000 }); } };
    const session = new GeminiLiveSession(port, 1n, { apiKey: 'x', createWebSocket: () => socket, onError: (error) => { errors.push(error.message); } });
    const started = session.start();
    on.open!({}); on.message!({ data: '{"setupComplete":{}}' });
    return { on, errors, session, started, unsubscribed: () => unsubscribed };
  };
  const dropped = await run(false);
  await dropped.started;
  dropped.on.close!({ code: 1011, reason: 'quota' }); await sleep(5);
  assert.deepEqual(dropped.errors, ['Gemini Live WebSocket closed (code=1011, reason=quota)']);
  assert.equal(dropped.session.isReady, false);
  assert.equal(dropped.unsubscribed(), 1);

  const own = await run(false);
  await own.started;
  await own.session.close(); await sleep(5);
  assert.deepEqual(own.errors, []);

  const early = await run(true);
  await assert.rejects(early.started, /closed while it was starting/);
  assert.equal(early.unsubscribed(), 1, 'no listener is left behind');
}
console.log('Frame routing: shared sinks, viewer rejoin, speech gaps, dispose and Gemini close passed.');
process.exit(0);
