import assert from 'node:assert/strict';
import { TgCallsClient } from '../src/index.js';

// ntgcalls ignores a mute made before connect(), and Telegram only learns about mutes from us.
const chat = -100777n, song = { kind: 'shell', command: 'song' } as const;
const make = (reject = false) => {
  const log: string[] = [], errors: unknown[] = [];
  const adapter: any = { isAdapter: true, resolveChatId: async (id: bigint) => id, getGroupCall: async () => ({ id: 1n, accessHash: 2n }),
    joinGroupCall: async () => '{}', extractConnectionParams: (x: string) => x, leaveGroupCall: async () => {},
    editGroupCallParticipant: async (_call: unknown, who: unknown, o: any) => { log.push(`telegram:${String(who)}:${o.muted}`); if (reject) {throw new Error('GROUPCALL_FORBIDDEN');} },
    installUpdateHandler: () => () => {}, dispose: () => {} };
  const tg = new TgCallsClient({ client: adapter, logger: { error: (...args: unknown[]) => { errors.push(args); } } as any });
  for (const [name, value] of Object.entries({ createCall: async (): Promise<string> => '{"ssrc":1}', connect: async () => { log.push('connect'); }, stop: async () => {},
    mute: async (): Promise<boolean> => { log.push('mute'); return true; }, unmute: async (): Promise<boolean> => { log.push('unmute'); return true; },
    onStreamEnd: () => {}, onConnectionChange: () => {}, onRemoteSourceChange: () => {}, setStreamSources: async () => { log.push('source'); },
  })) {Object.defineProperty(tg.ntg, name, { configurable: true, value });}
  return { tg, log, errors };
};

{
  const { tg, log } = make();
  await tg.join(chat, song, { muted: true });
  assert.equal(log.at(-1), 'mute', 'a muted join mutes again after connect');
  log.length = 0;
  await tg.unmute(chat);
  await tg.mute(chat);
  assert.deepEqual(log, ['unmute', 'telegram:self:false', 'mute', 'telegram:self:true']);
  assert.equal(tg.getCall(chat)?.muted, true);
  log.length = 0;
  await tg.setSource(chat, song);
  assert.deepEqual(log, ['source'], 'a caller-requested mute survives a new source');
  await tg.dispose();
}
{
  const { tg, log } = make();
  await tg.join(chat, song, { joinAs: '@channel' });
  log.length = 0;
  await tg.mute(chat);
  assert.deepEqual(log, ['mute', 'telegram:@channel:true'], 'the participant that joined is the one muted');
  await tg.dispose();
}
{
  const { tg, log } = make();
  await tg.joinIdle(chat);
  assert.equal(log.at(-1), 'mute');
  log.length = 0;
  await tg.play(chat, song);
  assert.deepEqual(log, ['source', 'unmute', 'telegram:self:false'], 'the first track after joinIdle() is audible');
  assert.equal(tg.getCall(chat)?.muted, false);
  await tg.dispose();
}
for (const explicit of ['option', 'call'] as const) {
  const { tg, log } = make();
  await tg.joinIdle(chat, explicit === 'option' ? { muted: true } : {});
  if (explicit === 'call') {await tg.mute(chat);}
  log.length = 0;
  await tg.play(chat, song);
  assert.deepEqual(log, ['source'], `joinIdle() keeps an explicit mute (${explicit})`);
  await tg.dispose();
}
{
  const { tg, errors } = make(true);
  await tg.join(chat, song);
  assert.equal(await tg.mute(chat), true, 'the local mute holds when Telegram refuses the update');
  assert.equal(tg.getCall(chat)?.muted, true);
  assert.equal(errors.length, 1, 'the refusal is logged');
  await tg.dispose();
}
console.log('Mute state: muted join, Telegram status, joinAs, joinIdle and refusal passed.');
process.exit(0);
