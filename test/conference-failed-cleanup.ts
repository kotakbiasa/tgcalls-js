import assert from 'node:assert/strict';
import { ConnectionState } from 'ntgcalls';
import { ConferenceE2eFailureError, TgCallsClient } from '../src/index.js';

// Native FAILED/CLOSED on a conference must clean up even without a public
// connectionChange listener.
const call = { id: 81n, accessHash: 82n };
const info = { call, id: 81n, accessHash: 82n, conference: true, inviteLink: 'https://t.me/call/x' };
const block = (magic: number) => { const data = Buffer.alloc(12); data.writeUInt32LE(magic); return data; };
const chain = { _: 'updateGroupCallChainBlocks', call, subChainId: 0, nextOffset: 1, blocks: [block(0x639a3db7)] };
const chain2 = { _: 'updateGroupCallChainBlocks', call, subChainId: 1, nextOffset: 0, blocks: [] };
const bootstrap = { _: 'updates', updates: [chain, chain2] };
const log: string[] = [];
const adapter: any = {
  isAdapter: true, resolveChatId: async (id: bigint) => id,
  getGroupCall: async () => call, joinGroupCall: async () => ({}), leaveGroupCall: async () => {},
  joinPresentationCall: async () => {}, leavePresentationCall: async () => {}, extractConnectionParams: () => null,
  installUpdateHandler: () => () => {}, dispose: () => {},
  getConferenceInfo: async () => info,
  createConference: async () => ({ info, connectionParams: '{"transport":"fixture"}', updates: bootstrap }),
  joinConference: async () => ({ info, connectionParams: '{"transport":"fixture"}', updates: bootstrap }),
  getChainBlocks: async () => bootstrap,
  sendConferenceBroadcast: async () => ({ _: 'updates', updates: [] }),
  getParticipants: async () => ({ participants: [], version: 1, nextOffset: '', count: 0 }),
  inviteConferenceParticipant: async () => ({ updates: [] }),
  leaveConference: async () => { log.push('leave'); },
  getSelfInfo: async () => ({ authorized: true, isBot: false, userId: 1n }),
};
const tg: any = new TgCallsClient({ client: adapter });
let e2eFailure: ((id: bigint) => void) | undefined;
let e2eParticipants: ((id: bigint, users: bigint[]) => void) | undefined;
let connCb: ((id: bigint, info: unknown) => void) | undefined;
for (const [name, fn] of Object.entries({
  createP2pCall: async () => {}, initConference: async () => ({ payload: '{"ssrc":-17}', publicKey: Buffer.alloc(32, 3), block: block(0x639a3db6) }),
  applyBlocks: async () => {}, finishSubchainRequest: async () => {}, connect: async () => {}, stop: async (): Promise<void> => {},
  setStreamSources: async () => {}, mute: async () => true, unmute: async () => true,
  pause: async () => true, resume: async () => true, updateAudioSsrcMappings: async () => {},
  addIncomingVideo: async () => 1, removeIncomingVideo: async () => true,
  onE2eFailure: (f: typeof e2eFailure) => { e2eFailure = f; }, onE2eParticipants: (f: typeof e2eParticipants) => { e2eParticipants = f; },
  onStreamEnd: () => {}, onConnectionChange: (f: typeof connCb) => { connCb = f; }, onRemoteSourceChange: () => {},
}) as Array<[string, unknown]>) {
  Object.defineProperty(tg.ntg, name, { configurable: true, value: fn });
}
const h = await tg.createConference();
assert.equal(tg.activeConferences().length, 1);
connCb!(h.nativeId, { state: 4 }); // FAILED, no public listener subscribed
await new Promise((r) => setTimeout(r, 50));
assert.equal(tg.activeConferences().length, 0, 'failed conference is cleaned up without a listener');
assert.deepEqual(log, ['leave']);
console.log('PASS P1#5 conference FAILED self-cleans without listener');

// Native E2E failure and membership changes reach the application.
const errors: unknown[] = [], members: any[] = [];
tg.on('conferenceError', (error: unknown) => { errors.push(error); });
tg.on('conferenceParticipants', (event: unknown) => { members.push(event); });
const second = await tg.createConference();
e2eParticipants!(second.nativeId, [1n, 42n]);
e2eFailure!(second.nativeId);
e2eFailure!(999999n); // unknown native session
await new Promise((r) => setTimeout(r, 10));
assert.equal(errors.length, 1);
assert.ok(errors[0] instanceof ConferenceE2eFailureError);
assert.equal((errors[0] as ConferenceE2eFailureError).handle, second);
assert.deepEqual(members, [{ handle: second, callId: 81n, userIds: [1n, 42n] }]);
assert.equal(tg.activeConferences().length, 1, 'the application decides whether to leave');

// TIMEOUT cleans up like FAILED and CLOSED.
connCb!(second.nativeId, { state: ConnectionState.TIMEOUT });
await new Promise((r) => setTimeout(r, 50));
assert.equal(tg.activeConferences().length, 0, 'timed out conference is cleaned up');
console.log('PASS conference TIMEOUT cleanup, E2E failure and participant events');
process.exit(0);
