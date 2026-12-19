import assert from 'node:assert/strict';
import { P2PCallManager } from '../src/calls.js';

// A late onIncoming decision after stop() must not accept (or create) a call.
function gate() { let release!: (v: boolean) => void; const wait = new Promise<boolean>((r) => { release = r; }); return { wait, release }; }
const log: string[] = [];
const adapter: any = {
  installCallHandler: () => () => {}, getDhConfig: async () => ({}), acceptCall: async () => {},
  sendSignalingData: async () => {}, discardCall: async () => { log.push('discard'); },
};
const ntg: any = { createP2pCall: async () => { log.push('create'); }, initExchange: async () => Buffer.alloc(4),
  onSignalingData: () => {}, onFrames: () => {} };
const decision = gate();
const mgr = new P2PCallManager(ntg, adapter, {
  source: { kind: 'shell', command: 'x' },
  onIncoming: () => decision.wait,
});
mgr.start();
const internals = mgr as unknown as { onPhoneCall: (pc: unknown) => Promise<void> };
const incoming = internals.onPhoneCall({ className: 'PhoneCallRequested', id: 7n, accessHash: 8n, adminId: 9n, gAHash: Buffer.alloc(32) });
await new Promise((r) => setTimeout(r, 10));
await mgr.stop();
decision.release(true);
await incoming;
assert.deepEqual(log, ['discard'], 'late accept decision is discarded, never created');
assert.deepEqual(mgr.activePeers(), []);
console.log('PASS P1#4 incoming call after stop is discarded');
