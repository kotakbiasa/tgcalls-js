import assert from 'node:assert/strict';
import { ConnectionState } from 'ntgcalls';
import { TgCallsClient } from '../src/index.js';
import { NativeEventRouter } from '../src/native-events.js';

// A native FAILED during connect must roll the join back (stop + LeaveGroupCall)
// instead of registering a call and notifying listeners.
const id = -42n, A = { kind: 'shell', command: 'A' } as const;
function gate() { let release!: () => void; const wait = new Promise<void>((r) => { release = r; }); return { wait, release }; }
const log: string[] = [];
const client: any = { isAdapter: true, getGroupCall: async () => ({ id: 123n }), installUpdateHandler: () => () => log.push('uninstall'),
  joinGroupCall: async () => '{}', extractConnectionParams: (x: string) => x,
  leaveGroupCall: async (_: unknown, s: number) => log.push(`leave ${s}`), dispose: () => log.push('dispose') };
const events: Record<string, (id: bigint, info: unknown) => void> = {};
const native: any = { createCall: async () => '{"ssrc":37}', setStreamSources: async () => {}, connect: async () => { log.push('connect'); },
  stop: async () => log.push('stop'), mute: async () => true,
  onStreamEnd: () => {}, onConnectionChange: (f: (id: bigint, info: unknown) => void) => { events.state = f; } };
const tg: any = new TgCallsClient({ client });
tg.ntg = native; tg.nativeEvents = new NativeEventRouter(native);
tg.on('connectionChange', () => log.push('listener'));
const entered = gate(), pending = gate();
native.connect = async () => { entered.release(); await pending.wait; };
const join = tg.join(id, A);
await entered.wait;
events.state(id, { state: 4 }); // FAILED while join in flight
await new Promise((r) => setImmediate(r));
pending.release();
await assert.rejects(join, /FAILED/);
assert.equal(tg.isActive(id), false, 'call not registered');
assert.ok(log.includes('leave 37'), 'LeaveGroupCall sent on rollback');
console.log('PASS P1#2 join rolls back on FAILED during connect', log);

// TIMEOUT is terminal as well: during a join it rolls back, afterwards it leaves the call.
native.connect = async () => { events.state!(id, { state: ConnectionState.TIMEOUT }); };
await assert.rejects(tg.join(id, A), /TIMEOUT/);
assert.equal(tg.isActive(id), false);
native.connect = async () => {};
for (const state of [ConnectionState.TIMEOUT, ConnectionState.FAILED, ConnectionState.CLOSED]) {
  await tg.join(id, A);
  assert.equal(tg.isActive(id), true);
  log.length = 0;
  events.state!(id, { state: ConnectionState.CONNECTING });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(tg.isActive(id), true, 'a transient state keeps the call');
  events.state!(id, { state });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(tg.isActive(id), false, `state ${state} cleans up the call`);
  assert.ok(log.includes('stop') && log.includes('leave 37'), 'native stop and LeaveGroupCall both ran');
}
console.log('PASS TIMEOUT rolls back a join and cleans up an active call');
await tg.dispose();
