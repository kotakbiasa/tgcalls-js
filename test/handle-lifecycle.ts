import assert from 'node:assert/strict';
import { TgCallsClient } from '../src/index.js';

// Regression: synthetic native handles must be retired, not accumulated forever.
// featureNativeIds grows on every conference create/join, viewer (re)join and
// generation reset; without a matching release the set leaks for process lifetime.
const call = { id: 81n, accessHash: 82n };
const info = { call, id: 81n, accessHash: 82n, conference: true, inviteLink: 'https://t.me/call/leak_fixture' };
const block = (magic: number) => {const data = Buffer.alloc(12); data.writeUInt32LE(magic); return data;};
const chain = (subChainId: number, nextOffset: number, blocks: Buffer[]) => ({ _: 'updateGroupCallChainBlocks', call, subChainId, nextOffset, blocks });
const bootstrap = { _: 'updates', updates: [chain(0, 1, [block(0x639a3db7)]), chain(1, 0, [])] };

const adapter: any = {
  isAdapter: true, resolveChatId: async (id: bigint) => id,
  getGroupCall: async () => call, joinGroupCall: async () => ({}), leaveGroupCall: async () => {},
  joinPresentationCall: async () => {}, leavePresentationCall: async () => {}, extractConnectionParams: () => null,
  installUpdateHandler: () => () => {}, dispose: () => {},
  getSelfInfo: async () => ({ userId: 5n, isBot: false, authorized: true }),
  getConferenceInfo: async () => info,
  createConference: async () => ({ info, connectionParams: '{"transport":"fixture"}', updates: bootstrap }),
  joinConference: async () => ({ info, connectionParams: '{"transport":"fixture"}', updates: bootstrap }),
  getChainBlocks: async () => bootstrap,
  sendConferenceBroadcast: async () => ({ _: 'updates', updates: [] }),
  getParticipants: async () => ({ participants: [], version: 1, nextOffset: '', count: 0 }),
  inviteConferenceParticipant: async () => ({ updates: [] }),
  leaveConference: async () => {},
};

function client(): any {
  const tg: any = new TgCallsClient({ client: adapter });
  const stubs: Record<string, unknown> = {
    createP2pCall: async (): Promise<void> => {},
    initConference: async (): Promise<{ payload: string; publicKey: Buffer; block: Buffer }> => ({ payload: '{"ssrc":-17}', publicKey: Buffer.alloc(32, 3), block: block(0x639a3db6) }),
    applyBlocks: async (): Promise<void> => {},
    connect: async (): Promise<void> => {}, stop: async (): Promise<void> => {},
    setStreamSources: async (): Promise<void> => {},
    mute: async (): Promise<boolean> => true, unmute: async (): Promise<boolean> => true,
    pause: async (): Promise<boolean> => true, resume: async (): Promise<boolean> => true,
    finishSubchainRequest: async (): Promise<void> => {}, updateAudioSsrcMappings: async (): Promise<void> => {},
    addIncomingVideo: async (): Promise<number> => 1, removeIncomingVideo: async (): Promise<boolean> => true,
    getEmojisFingerprint: async (): Promise<string> => '',
    onStreamEnd: (): void => {}, onConnectionChange: (): void => {}, onRemoteSourceChange: (): void => {},
    onOutboundBlock: (): void => {}, onSubchainRequest: (): void => {},
    onRequestParticipants: (): void => {}, onUpdateEmojis: (): void => {},
  };
  for (const [name, value] of Object.entries(stubs)) Object.defineProperty(tg.ntg, name, { configurable: true, value });
  return tg;
}

const handles = (tg: any): Set<bigint> => tg.featureNativeIds;
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

// create -> join -> leave must balance back to zero
{
  const tg = client();
  assert.equal(handles(tg).size, 0, 'fresh client must hold no synthetic handles');
  const first = await tg.createConference({ source: { kind: 'file', path: '/fixture/tone.mp3' } });
  assert.equal(handles(tg).size, 1, 'createConference must reserve exactly one handle');
  await tg.leaveConference(first);
  await settled();
  assert.equal(handles(tg).size, 0, 'leaveConference must retire the handle it allocated');

  const second = await tg.joinConference({ slug: 'leak_fixture' });
  assert.equal(handles(tg).size, 1, 'joinConference must reserve exactly one handle');
  await tg.leaveConference(second);
  await settled();
  assert.equal(handles(tg).size, 0, 'join+leave must not accumulate handles');

  await tg.dispose();
  assert.equal(handles(tg).size, 0, 'dispose must leave no synthetic handles behind');
}

// repeated create/leave cycles must stay flat (this is what leaked before)
{
  const tg = client();
  for (let i = 0; i < 5; i++) {
    const handle = await tg.createConference();
    assert.equal(handles(tg).size, 1, `cycle ${i}: exactly one live handle while active`);
    await tg.leaveConference(handle);
    await settled();
    assert.equal(handles(tg).size, 0, `cycle ${i}: no handle may survive leave`);
  }
  // handles allocated but never left must still be reclaimed by dispose
  await tg.createConference();
  await tg.createConference();
  assert.equal(handles(tg).size, 2, 'two live conferences hold two handles');
  await tg.dispose();
  assert.equal(handles(tg).size, 0, 'dispose must reclaim handles of un-left conferences');
}

console.log('handle lifecycle: no synthetic-handle leak');
