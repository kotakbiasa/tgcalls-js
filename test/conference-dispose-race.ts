import assert from 'node:assert/strict';
import { TgCallsClient } from '../src/index.js';

// createConference finishing after dispose() must not leave an active conference.
function gate() { let release!: (v: unknown) => void; const wait = new Promise<unknown>((r) => { release = r; }); return { wait, release }; }
const call = { id: 81n, accessHash: 82n };
const info = { call, id: 81n, accessHash: 82n, conference: true, inviteLink: 'https://t.me/call/x' };
const block = (magic: number) => { const data = Buffer.alloc(12); data.writeUInt32LE(magic); return data; };
const chain = { _: 'updateGroupCallChainBlocks', call, subChainId: 0, nextOffset: 1, blocks: [block(0x639a3db7)] };
const chain2 = { _: 'updateGroupCallChainBlocks', call, subChainId: 1, nextOffset: 0, blocks: [] };
const bootstrap = { _: 'updates', updates: [chain, chain2] };
const log: string[] = [];
const adapter: any = {
  isAdapter: true, resolveChatId: async (id: bigint) => id,
  getGroupCall: async () => call, joinGroupCall: async (): Promise<object> => ({}), leaveGroupCall: async () => {},
  joinPresentationCall: async () => {}, leavePresentationCall: async () => {}, extractConnectionParams: () => null,
  installUpdateHandler: () => () => log.push('uninstall'), dispose: () => log.push('dispose'),
  getConferenceInfo: async () => info,
  createConference: async () => { log.push('create'); return { info, connectionParams: '{"transport":"fixture"}', updates: bootstrap }; },
  joinConference: async () => ({ info, connectionParams: '{"transport":"fixture"}', updates: bootstrap }),
  getChainBlocks: async () => bootstrap,
  sendConferenceBroadcast: async () => ({ _: 'updates', updates: [] }),
  getParticipants: async () => ({ participants: [], version: 1, nextOffset: '', count: 0 }),
  inviteConferenceParticipant: async () => ({ updates: [] }),
  leaveConference: async () => { log.push('leave'); },
};
const self = gate();
adapter.getSelfInfo = () => self.wait;
const tg: any = new TgCallsClient({ client: adapter });
for (const [name, fn] of Object.entries({
  createP2pCall: async () => {}, initConference: async () => ({ payload: '{"ssrc":-17}', publicKey: Buffer.alloc(32, 3), block: block(0x639a3db6) }),
  applyBlocks: async () => {}, finishSubchainRequest: async () => {}, connect: async () => {}, stop: async () => {},
  setStreamSources: async () => {}, mute: async (): Promise<boolean> => true, unmute: async (): Promise<boolean> => true,
  pause: async (): Promise<boolean> => true, resume: async (): Promise<boolean> => true, updateAudioSsrcMappings: async () => {},
  addIncomingVideo: async (): Promise<number> => 1, removeIncomingVideo: async (): Promise<boolean> => true,
  onStreamEnd: () => {}, onConnectionChange: () => {}, onRemoteSourceChange: () => {},
}) as Array<[string, unknown]>) {
  Object.defineProperty(tg.ntg, name, { configurable: true, value: fn });
}
const pending = tg.createConference();
await new Promise((r) => setTimeout(r, 10));
await tg.dispose();
self.release({ authorized: true, isBot: false, userId: 1n });
await assert.rejects(pending, /cancelled/);
assert.deepEqual(tg.activeConferences(), [], 'no conference survives dispose');
assert.deepEqual(log, ['uninstall', 'dispose'], 'create never ran after dispose');
console.log('PASS P1#6 createConference after dispose is cancelled');
// Native ntgcalls teardown with a stub adapter aborts at exit (pre-existing on
// cdca42d); all assertions above have run, so exit explicitly.
process.exit(0);
