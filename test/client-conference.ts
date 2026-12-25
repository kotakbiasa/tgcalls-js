import assert from 'node:assert/strict';
import { Format, StreamDevice, StreamMode } from 'ntgcalls';
import { TgCallsClient } from '../src/index.js';
const trace: any[] = [], callbacks = new Map<string, Function>();
const call = { id: 81n, accessHash: 82n };
const info = { call, id: 81n, accessHash: 82n, conference: true, inviteLink: 'https://t.me/call/facade_fixture' };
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
  createConference: async () => {trace.push('create-rpc'); return { info, connectionParams: '{"transport":"fixture"}', updates: bootstrap };},
  joinConference: async () => ({ info, connectionParams: '{"transport":"fixture"}', updates: bootstrap }),
  getChainBlocks: async () => bootstrap,
  sendConferenceBroadcast: async () => ({ _: 'updates', updates: [] }),
  getParticipants: async () => ({ participants: [], version: 1, nextOffset: '', count: 0 }),
  inviteConferenceParticipant: async (_call: unknown, user: bigint, options: any) => {trace.push(['invite', user, options.video]); return { updates: [] };},
  leaveConference: async (_call: unknown, ssrc: number) => {trace.push(['leave', ssrc]);},
};
const tg = new TgCallsClient({ client: adapter });
for (const [name, value] of Object.entries({
  createP2pCall: async (id: bigint) => {trace.push(['native.create', id]);},
  initConference: async (id: bigint) => {trace.push(['init', id]); return { payload: '{"ssrc":-17}', publicKey: Buffer.alloc(32, 3), block: block(0x639a3db6) };},
  applyBlocks: async (...args: any[]) => {trace.push(['blocks', ...args]);},
  connect: async () => {trace.push('connect');}, stop: async () => {trace.push('stop');},
  setStreamSources: async (...args: any[]) => {trace.push(['capture', ...args]);},
  mute: async () => true, unmute: async () => true, pause: async () => true, resume: async () => true,
  finishSubchainRequest: async () => {}, updateAudioSsrcMappings: async () => {},
  addIncomingVideo: async () => 1, removeIncomingVideo: async () => true, getEmojisFingerprint: async () => '',
  onStreamEnd: () => {}, onConnectionChange: () => {}, onRemoteSourceChange: () => {},
  onOutboundBlock: (fn: Function) => callbacks.set('block', fn),
  onSubchainRequest: (fn: Function) => callbacks.set('subchain', fn),
  onRequestParticipants: (fn: Function) => callbacks.set('participants', fn),
  onUpdateEmojis: (fn: Function) => callbacks.set('emojis', fn),
})) Object.defineProperty(tg.ntg, name, { configurable: true, value });
// The mock targets ntgcalls 3.0.7 capabilities; hide 4.x prototype methods on this instance.
for (const name of ['encryptMessage', 'decryptMessage', 'createRemoveBlock', 'getE2eParticipants']) {
  Object.defineProperty(tg.ntg, name, { configurable: true, value: undefined });
}
try {
  assert.equal(typeof tg.createConference, 'function', 'public conference core is missing');
  const first = await tg.createConference({ source: { kind: 'file', path: '/fixture/tone.mp3' } });
  assert.equal(first.callId, 81n);
  const names = trace.map((value) => Array.isArray(value) ? value[0] : value);
  assert.ok(names.indexOf('init') < names.indexOf('capture'));
  assert.ok(names.indexOf('capture') < names.indexOf('create-rpc'));
  assert.ok(names.indexOf('create-rpc') < names.indexOf('connect'));
  assert.equal(await tg.exportConferenceInvite(first), info.inviteLink);
  assert.equal(await tg.getEmojiFingerprint(first), null);
  await callbacks.get('emojis')!(first.nativeId, 'native fixture emojis');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(await tg.getEmojiFingerprint(first), 'native fixture emojis');
  await tg.inviteConferenceParticipants(first, [42n], { video: true });
  assert.deepEqual(trace.find((value) => Array.isArray(value) && value[0] === 'invite'), ['invite', 42n, true]);
  const capabilities = tg.getConferenceCapabilities();
  assert.equal(capabilities.fullSecurityConformance, false);
  await assert.rejects(() => tg.removeConferenceParticipants(first, [42n]), /removal\/rekey/);
  await assert.rejects(() => tg.sendConferenceMessage(first, { text: 'must never send plaintext' }), /application encryption/);
  await tg.leaveConference(first);
  await tg.leaveConference(first);
  assert.equal(trace.filter((value) => Array.isArray(value) && value[0] === 'leave').length, 1);
  const second = await tg.joinConference({ slug: 'facade_fixture' });
  assert.notEqual(first.nativeId, second.nativeId);
  await tg.dispose();
  assert.equal(trace.filter((value) => Array.isArray(value) && value[0] === 'leave').length, 2);

  // Capability-aware E2E message encryption/decryption (ntgcalls >= 4.0.0-alpha03)
  let onUpdate: ((u: unknown) => void) | undefined;
  const sentCipher: Buffer[] = [];
  const receivedMessages: any[] = [];
  const adapterV4: any = {
    ...adapter,
    installUpdateHandler: (cb: (u: unknown) => void) => { onUpdate = cb; return () => {}; },
    sendConferenceMessage: async (_call: unknown, encryptedMessage: Buffer) => {
      sentCipher.push(encryptedMessage);
      return true;
    },
  };
  const tgV4 = new TgCallsClient({ client: adapterV4 });
  for (const [name, value] of Object.entries({
    createP2pCall: async () => {},
    initConference: async () => ({ payload: '{"ssrc":-17}', publicKey: Buffer.alloc(32, 3), block: block(0x639a3db6) }),
    applyBlocks: async () => {},
    connect: async () => {}, stop: async () => {},
    setStreamSources: async () => {},
    mute: async () => true, unmute: async () => true, pause: async () => true, resume: async () => true,
    finishSubchainRequest: async () => {}, updateAudioSsrcMappings: async () => {},
    addIncomingVideo: async () => 1, removeIncomingVideo: async () => true, getEmojisFingerprint: async () => '',
    encryptMessage: async (_id: bigint, data: number[]) => {
      assert.ok(Array.isArray(data), 'encryptMessage receives JS Array for N-API bytes boundary');
      return Buffer.from(data.map((b) => b ^ 0x5a));
    },
    decryptMessage: async (_id: bigint, _userId: bigint, data: number[]) => {
      assert.ok(Array.isArray(data), 'decryptMessage receives JS Array for N-API bytes boundary');
      return Buffer.from(data.map((b) => b ^ 0x5a));
    },
    onStreamEnd: () => {}, onConnectionChange: () => {}, onRemoteSourceChange: () => {},
    onOutboundBlock: () => {}, onSubchainRequest: () => {}, onRequestParticipants: () => {}, onUpdateEmojis: () => {},
  })) Object.defineProperty(tgV4.ntg, name, { configurable: true, value });
  try {
    tgV4.on('conferenceMessage', (ev) => { receivedMessages.push(ev); });
    assert.equal(tgV4.getConferenceCapabilities().applicationEncryption, true);
    const handle = await tgV4.createConference();
    const receipt = await tgV4.sendConferenceMessage(handle, 'hello e2e');
    assert.equal(sentCipher.length, 1);
    assert.equal(receipt.bytes, sentCipher[0]!.length);
    onUpdate!({
      _: 'updateGroupCallEncryptedMessage',
      call,
      fromId: { _: 'peerUser', userId: 42n },
      encryptedMessage: sentCipher[0]!,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(receivedMessages.length, 1);
    assert.equal(receivedMessages[0].fromUserId, 42n);
    assert.equal(receivedMessages[0].text, 'hello e2e');
    assert.equal(receivedMessages[0].randomId, receipt.randomId);
  } finally {
    await tgV4.dispose();
  }

  // onAudioFrame/onVideoFrame configure, merge and keep EXTERNAL sinks for conferences.
  let onFrames: ((id: bigint, mode: StreamMode, device: StreamDevice, frames: any[]) => void) | undefined;
  const sources: Array<{ id: bigint; media: any }> = [];
  const tgFrames = new TgCallsClient({ client: adapter });
  for (const [name, value] of Object.entries({
    createP2pCall: async () => {},
    initConference: async () => ({ payload: '{"ssrc":-17}', publicKey: Buffer.alloc(32, 3), block: block(0x639a3db6) }),
    applyBlocks: async () => {}, connect: async () => {}, stop: async () => {},
    setStreamSources: async (id: bigint, mode: StreamMode, media: any) => { if (mode === StreamMode.PLAYBACK) sources.push({ id, media }); },
    mute: async () => true, unmute: async () => true, finishSubchainRequest: async () => {}, updateAudioSsrcMappings: async () => {},
    addIncomingVideo: async () => 1, removeIncomingVideo: async () => true, getEmojisFingerprint: async () => '',
    onFrames: (fn: typeof onFrames) => { onFrames = fn; },
    onStreamEnd: () => {}, onConnectionChange: () => {}, onRemoteSourceChange: () => {},
    onOutboundBlock: () => {}, onSubchainRequest: () => {}, onRequestParticipants: () => {}, onUpdateEmojis: () => {},
  })) Object.defineProperty(tgFrames.ntg, name, { configurable: true, value });
  try {
    const handle = await tgFrames.createConference();
    assert.equal(sources.length, 0, 'no PLAYBACK sinks until a frame subscription asks for them');
    const audio: any[] = [], resampled: any[] = [], video: any[] = [];
    const offAudio = await tgFrames.onAudioFrame(handle, (frame) => { audio.push(frame); });
    assert.equal(sources.at(-1)!.id, handle.nativeId);
    assert.equal(sources.at(-1)!.media.microphone.format, Format.PCM);
    await tgFrames.onVideoFrame(handle, (frame) => { video.push(frame); }, { device: 'camera', width: 4, height: 2 });
    assert.deepEqual(Object.keys(sources.at(-1)!.media).sort(), ['camera', 'microphone'], 'video keeps the audio sink');
    assert.equal(sources.at(-1)!.media.camera.format, Format.I420);
    await tgFrames.onAudioFrame(handle, (frame) => { resampled.push(frame); }, { sampleRate: 16000 });
    assert.deepEqual(Object.keys(sources.at(-1)!.media).sort(), ['camera', 'microphone'], 'audio keeps the camera sink');
    assert.equal(sources.at(-1)!.media.microphone.sampleRate, 48000, 'the native format of earlier subscribers is kept');

    const deliver = async (id: bigint) => {
      onFrames!(id, StreamMode.PLAYBACK, StreamDevice.MICROPHONE, [{ ssrc: 9n, data: Buffer.alloc(960, 1), frameData: { absoluteCaptureTimestampMs: 1n } }]);
      onFrames!(id, StreamMode.PLAYBACK, StreamDevice.CAMERA, [{ ssrc: 10n, data: Buffer.alloc(12, 1), frameData: { absoluteCaptureTimestampMs: 1n, width: 4, height: 2, rotation: 0 } }]);
      await new Promise((resolve) => setTimeout(resolve, 10));
    };
    await deliver(handle.nativeId);
    assert.deepEqual([audio.length, resampled.length, video.length], [1, 1, 1]);
    assert.equal(resampled[0].sampleRate, 16000);
    assert.equal(resampled[0].pcm.length, 320, 'later subscribers are resampled from the native format');

    // Membership recovery allocates a new native session: sinks and subscriptions follow it.
    const before = handle.nativeId, controller = (tgFrames as any).conferenceController;
    await controller.recover(controller.session(handle));
    assert.notEqual(handle.nativeId, before);
    assert.equal(sources.at(-1)!.id, handle.nativeId);
    assert.deepEqual(Object.keys(sources.at(-1)!.media).sort(), ['camera', 'microphone']);
    await deliver(before);
    assert.equal(audio.length, 1, 'frames of the retired native session are ignored');
    await deliver(handle.nativeId);
    assert.deepEqual([audio.length, resampled.length, video.length], [2, 2, 2]);
    offAudio();
    await deliver(handle.nativeId);
    assert.deepEqual([audio.length, video.length], [2, 3]);

    const count = sources.length;
    await tgFrames.leaveConference(handle);
    await tgFrames.onAudioFrame(handle, () => {});
    assert.equal(sources.length, count, 'a closed conference is not reconfigured');
  } finally {
    await tgFrames.dispose();
  }
  console.log('Client conference facade: native initialization/capture order, router emoji, invite, capability refusals, E2E message encryption/decryption and dispose passed (fixtures only).');
} finally { await tg.dispose(); }
