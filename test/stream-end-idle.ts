import assert from 'node:assert/strict';
import { StreamMode, StreamType } from 'ntgcalls';
import { TgCallsClient } from '../src/index.js';

// After the last track ends, the call must go idle: getCurrent() reports no
// track, enqueue() starts immediately, and streamEnd.source names the track
// that actually ended (not the next one).
const id = -1007778889990n;
const A = { kind: 'file' as const, path: '/tmp/tgcalls-se-a.mp3' };
const B = { kind: 'file' as const, path: '/tmp/tgcalls-se-b.mp3' };
const adapter: any = {
  isAdapter: true,
  resolveChatId: async () => id,
  getGroupCall: async () => ({ id: 1n, accessHash: 2n }),
  joinGroupCall: async () => ({ params: '{"transport":"fixture"}' }),
  leaveGroupCall: async () => {},
  joinPresentationCall: async () => {},
  leavePresentationCall: async () => {},
  extractConnectionParams: (r: any) => r.params,
  installUpdateHandler: () => () => {},
  dispose: () => {},
};
const media: unknown[] = [];
const tg = new TgCallsClient({ client: adapter });
for (const [name, fn] of Object.entries({
  createCall: async () => '{"ssrc":321}',
  setStreamSources: async (_id: bigint, _mode: StreamMode, m: unknown) => { media.push(m); },
  connect: async () => {}, stop: async () => {}, mute: async () => true,
  onStreamEnd: () => {}, onConnectionChange: () => {}, onRemoteSourceChange: () => {},
}) as Array<[string, unknown]>) {
  Object.defineProperty(tg.ntg, name, { configurable: true, value: fn });
}
const ended: Array<{ source: unknown }> = [];
tg.on('streamEnd', (e) => { ended.push(e); });
await tg.play(id, A);
await tg.enqueue(id, B);
const internals = tg as unknown as { handleStreamEnd: (id: bigint, t: StreamType) => Promise<void> };
await internals.handleStreamEnd(id, StreamType.AUDIO);
assert.deepEqual(ended[0]!.source, A, 'streamEnd.source is the track that ended');
assert.deepEqual(tg.getCurrent(id), B);
await internals.handleStreamEnd(id, StreamType.AUDIO);
assert.deepEqual(ended[1]!.source, B);
assert.equal(tg.getCurrent(id)?.kind, 'shell', 'idle after last track: getCurrent reports no track');
const before = media.length;
await tg.enqueue(id, A);
assert.equal(media.length, before + 1, 'enqueue after idle starts immediately');
assert.deepEqual(tg.getCurrent(id), A);
console.log('PASS P1#3 streamEnd idles the call and enqueue restarts playback');
await tg.leave(id);
await tg.dispose();
