import assert from 'node:assert/strict';
import { TgCallsClient, AlreadyInCallError, ClientDisposedError } from '../src/index.js';
import { NativeEventRouter } from '../src/native-events.js';
const id=-42n, A={kind:'shell',command:'A'} as const, B={kind:'shell',command:'B'} as const;
function gate(){let release!: () => void;const wait=new Promise<void>(r=>{release=r});return {wait,release}}
const log: string[] = [];
const client: any = {isAdapter:true, getGroupCall:async()=>({id:123n}), installUpdateHandler:()=>()=>log.push('uninstall'),
  joinGroupCall:async()=> '{}', extractConnectionParams:(x: string)=>x, leaveGroupCall:async(_: unknown, s: number)=>log.push(`leave ${s}`),dispose:()=>log.push('dispose')};
const native: any = {createCall:async()=>'{"ssrc":37}',setStreamSources:async()=>{},connect:async()=>log.push('connect'),stop:async()=>log.push('stop'),mute:async()=>true,
  onStreamEnd:()=>{},onConnectionChange:()=>{}};
const tg: any = new TgCallsClient({client});
tg.ntg=native;tg.nativeEvents=new NativeEventRouter(native);
const entered=gate(), pending=gate();
client.joinGroupCall=async()=>{entered.release();await pending.wait;return '{}'};
const join=tg.join(id,A);await entered.wait;
await assert.rejects(tg.join(id,B),AlreadyInCallError);
await tg.dispose();pending.release();
await assert.rejects(join,ClientDisposedError);
assert.equal(tg.isActive(id),false);
assert.ok(log.includes('stop'),'native stop called on rollback');
assert.ok(log.includes('leave 37'),'LeaveGroupCall sent on rollback');
console.log('PASS P1#1 join rolls back after dispose',log);
