import assert from 'node:assert/strict';
import { StreamMode, StreamType } from 'ntgcalls';
import { TgCallsClient } from '../src/index.js';

const chat = -100888n, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sh = (command: string) => ({ kind: 'shell' as const, command });
const make = (joinFails = 0) => {
  const state = { time: 0n, log: [] as string[], played: [] as string[], bad: new Set<string>(), end: (() => {}) as (id: bigint, type: StreamType) => void };
  const adapter: any = { isAdapter: true, resolveChatId: async (id: bigint) => id, getGroupCall: async () => ({ id: 1n, accessHash: 2n }),
    joinGroupCall: async () => { await sleep(5); if (joinFails-- > 0) {throw new Error('join failed');} return '{}'; },
    extractConnectionParams: (x: string) => x, leaveGroupCall: async () => {}, installUpdateHandler: () => () => {}, dispose: () => {} };
  const tg = new TgCallsClient({ client: adapter, ffmpegPath: process.execPath, logger: { error: () => {} } as any });
  for (const [name, value] of Object.entries({ createCall: async () => '{"ssrc":1}', connect: async () => {}, stop: async () => {},
    pause: async () => { state.log.push('pause'); return true; }, resume: async () => { state.log.push('resume'); return true; }, time: async () => state.time,
    onStreamEnd: (cb: typeof state.end) => { state.end = cb; }, onConnectionChange: () => {}, onRemoteSourceChange: () => {},
    setStreamSources: async (_id: bigint, mode: StreamMode, media: any) => {
      const input = media.microphone?.input;
      if (mode !== StreamMode.CAPTURE) {return;}
      if (state.bad.has(input)) {throw new Error('cannot start');}
      state.time = 0n; state.played.push(input); state.log.push('source');
    },
  })) {Object.defineProperty(tg.ntg, name, { configurable: true, value });}
  return { tg, state };
};
const queue = (tg: TgCallsClient) => tg.getQueue(chat).map((s: any) => s.command);

{ // Position: offset + streamed time * rate, also across seek, presets, pause and overlapping calls.
  const { tg, state } = make();
  const position = () => Number(/-ss (\S+)/.exec(state.played.at(-1)!)?.[1] ?? 0);
  await tg.play(chat, { kind: 'file', path: '/x.mp3' });
  state.time = 60n; await tg.setVolume(chat, 50); assert.equal(position(), 60);
  state.time = 10n; await tg.setSpeed(chat, 2); assert.equal(position(), 70);
  state.time = 10n; await tg.setAudioFilter(chat, 'nightcore'); assert.equal(position(), 90);
  state.time = 10n; await tg.setAudioFilter(chat, 'off'); assert.equal(position(), 115);
  await tg.seek(chat, 5); assert.equal(position(), 5);
  state.time = 10n; await Promise.all([tg.setVolume(chat, 80), tg.setSpeed(chat, 1)]);
  assert.equal(position(), 25, 'overlapping changes count the streamed time once');
  await tg.pause(chat); state.log.length = 0;
  await tg.setVolume(chat, 90);
  assert.deepEqual(state.log, ['source', 'pause'], 'a paused track stays paused');
  await tg.play(chat, { kind: 'file', path: '/y.mp3' });
  state.time = 3n; await tg.setVolume(chat, 70); assert.equal(position(), 3, 'a new track starts at 0');
  assert.equal(state.log.filter((x) => x === 'pause').length, 1, 'a new track ends the pause');
  await tg.dispose();
}
{ // skip() with nothing queued: the call is idle, and the track can still be resumed.
  const { tg, state } = make();
  await tg.play(chat, sh('a'));
  await tg.skip(chat);
  assert.equal((tg.getCurrent(chat) as any).command, '');
  await tg.resume(chat);
  assert.equal((tg.getCurrent(chat) as any).command, 'a');
  await tg.skip(chat);
  await tg.enqueue(chat, sh('b'));
  assert.deepEqual(state.played, ['a', 'b']);
  assert.deepEqual(queue(tg), []);
  // loop 'all' keeps skipped tracks
  await tg.enqueue(chat, sh('c')); await tg.setLoop(chat, 'all');
  await tg.skip(chat);
  assert.equal((tg.getCurrent(chat) as any).command, 'c');
  assert.deepEqual(queue(tg), ['b']);
  await tg.dispose();
}
{ // One track that cannot start does not stop the queue; when all fail the call becomes idle.
  const { tg, state } = make();
  await tg.play(chat, sh('a'));
  for (const name of ['bad', 'good', 'bad']) {await tg.enqueue(chat, sh(name));}
  state.bad.add('bad');
  state.end(chat, StreamType.AUDIO); await sleep(10);
  assert.equal((tg.getCurrent(chat) as any).command, 'good');
  state.end(chat, StreamType.AUDIO); await sleep(10);
  assert.equal((tg.getCurrent(chat) as any).command, '');
  assert.deepEqual(queue(tg), []);
  await tg.dispose();
}
{ // Concurrent first tracks: one join, nothing lost; a failed join does not lose the second track.
  const { tg } = make();
  await Promise.all([tg.enqueue(chat, sh('a')), tg.enqueue(chat, sh('b')), tg.playNext(chat, sh('c'))]);
  assert.equal((tg.getCurrent(chat) as any).command, 'a');
  assert.deepEqual(queue(tg), ['c', 'b']);
  await tg.dispose();
  const failing = make(1);
  const results = await Promise.allSettled([failing.tg.enqueue(chat, sh('a')), failing.tg.enqueue(chat, sh('b'))]);
  assert.deepEqual(results.map((r) => r.status), ['rejected', 'fulfilled']);
  assert.equal((failing.tg.getCurrent(chat) as any).command, 'b');
  await failing.tg.dispose();
}
for (const mode of ['one', 'all', 'hold'] as const) { // A source that ends at once restarts at most once per second.
  const { tg, state } = make();
  await tg.play(chat, sh('broken'));
  if (mode === 'hold') {await tg.playOnHold(chat, sh('broken'));} else {await tg.setLoop(chat, mode);}
  state.end(chat, StreamType.AUDIO); await sleep(100);
  assert.equal(state.played.length, 1, `${mode}: no immediate restart`);
  await sleep(1000);
  assert.equal(state.played.length, 2, `${mode}: restarts after a second`);
  state.end(chat, StreamType.AUDIO); await sleep(10);
  await tg.play(chat, sh('new')); await sleep(1100);
  assert.deepEqual(state.played, ['broken', 'broken', 'new'], `${mode}: a waiting repeat gives way to a new track`);
  await tg.dispose();
}
console.log('Playlist robustness: position, skip, failing tracks, concurrent joins and repeat pacing passed.');
process.exit(0);
