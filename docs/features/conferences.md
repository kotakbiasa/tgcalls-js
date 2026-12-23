# E2E Group Conferences

Telegram **Group Conferences** are end-to-end encrypted multi-party calls where participants maintain a cryptographically signed subchain of membership blocks and derive a shared 4-emoji verification fingerprint. `tgcalls-js` implements the full conference signaling, subchain block synchronization, participant SSRC/video mapping, and capability-aware E2E message encryption on top of `ntgcalls`.

---

## Native Capability Matrix (`ntgcalls` 3.0.7 vs 4.x)

Because `ntgcalls` evolves independently, `tgcalls-js` inspects the loaded native binary at runtime via `tg.getConferenceCapabilities()`:

| Capability | `ntgcalls@3.0.7` | `ntgcalls >= 4.0.0-alpha03` | `ntgcalls >= 4.0.0-rc02` | Notes |
|---|---|---|---|---|
| `coreLifecycle` (create, join, invite, subchains, audio/video, emoji fingerprint) | ✅ Supported | ✅ Supported | ✅ Supported | Live-verified on `4.0.0-rc02` with 2 accounts (matching fingerprints, E2E message decryption, removal + rekey) |
| `applicationEncryption` (`sendConferenceMessage` / `conferenceMessage`) | ❌ Throws `UnsupportedNativeCapabilityError` | ✅ Auto-enabled | ✅ Auto-enabled | Uses native `encryptMessage` / `decryptMessage` |
| `removeParticipants` (`removeConferenceParticipants`) | ❌ Throws `UnsupportedNativeCapabilityError` | ❌ Throws `UnsupportedNativeCapabilityError` | ✅ Auto-enabled | Native `createRemoveBlock` + `phone.deleteConferenceCallParticipants`; removal rotates the E2E epoch/key (implicit rekey) |
| `e2eParticipants` (`getE2eParticipants`) | ❌ Throws `UnsupportedNativeCapabilityError` | ❌ Throws `UnsupportedNativeCapabilityError` | ✅ Auto-enabled | Native `getE2eParticipants` |
| `rekey` (`rekeyConference`) | ❌ Throws `UnsupportedNativeCapabilityError` | ❌ Throws `UnsupportedNativeCapabilityError` | ❌ Upstream pending | Never synthesizes JS keys; removal rekeys implicitly |

> **Security guarantee:** `tgcalls-js` **never** falls back to plaintext, never implements custom JavaScript cryptography, and never synthesizes private keys or signed chain blocks. All cryptographic primitives stay inside `ntgcalls`.

---

## How Conference Lifecycle Works

1. **Create or Join:** `createConference()` / `joinConference()` allocates a dedicated native handle (`ConferenceHandle = { nativeId, callId }`), initializes the native conference (`createP2pCall` → `initConference`), installs your capture media (`prepareCapture`), and sends the MTProto create/join RPC.
2. **Subchain Sync:** `tgcalls-js` validates incoming `UpdateGroupCallChainBlocks` server block constructors, applies them to `ntgcalls.applyBlocks()`, and responds to native `outboundBlock` / `subchainRequest` / `requestParticipants` events automatically.
3. **Emoji Fingerprint:** As participants join and subchains converge, `ntgcalls` emits `updateEmojis`. Read the current 4-emoji string anytime via `getEmojiFingerprint(handle)`.
4. **Separate from `ChatRef`:** Conferences are identified by an opaque `ConferenceHandle` (not a group `ChatRef`). Always pass the handle returned by `createConference` or `joinConference` to conference methods.

---

## Complete Two-Client Conference Example

```ts
// --- Host creates the conference ---
host.on('conferenceError', (err) => console.error('[host] conference error:', err));

const hostHandle = await host.createConference({
  source: { kind: 'file', path: './host-audio.mp3' },
});

// Export shareable invite link (https://t.me/call/<slug>)
const inviteLink = await host.exportConferenceInvite(hostHandle);
console.log('Invite link:', inviteLink);

// Optionally ring a specific Telegram user directly
await host.inviteConferenceParticipants(hostHandle, ['@alice'], { video: false });

// --- Guest joins via slug ---
guest.on('conferenceError', (err) => console.error('[guest] conference error:', err));

const slug = inviteLink.split('/').pop()!;
const guestHandle = await guest.joinConference({ slug }, {
  source: { kind: 'file', path: './guest-audio.mp3' },
});

// Compare 4-emoji E2E fingerprint out-of-band
const hostEmojis = await host.getEmojiFingerprint(hostHandle);
const guestEmojis = await guest.getEmojiFingerprint(guestHandle);
console.log('Fingerprints match:', hostEmojis === guestEmojis, hostEmojis);

// Leave cleanly
await guest.leaveConference(guestHandle);
await host.leaveConference(hostHandle);
```

### Supported `ConferenceRef` Formats for `joinConference()`

```ts
type ConferenceRef =
  | { slug: string }                       // from https://t.me/call/<slug>
  | { inviteMessageId: number }            // from an invite message ID
  | { id: bigint; accessHash: bigint };    // raw call ID + access hash
```

### `ConferenceOptions`

| Option | Type | Default | Description |
|---|---|---|---|
| `source` | `AudioSource` | — | Optional audio source (`'file'`, `'url'`, `'shell'`, or `'external'`) |
| `video` | `VideoOptions` | — | Optional camera video (for `'file'` / `'url'` sources) |
| `muted` | `boolean` | `!source` | Join with microphone muted |
| `videoStopped` | `boolean` | `!video` | Join with camera disabled |
| `signal` | `AbortSignal` | — | Cancel in-flight create/join/subchain RPCs |

---

## E2E Encrypted Conference Messages (`ntgcalls >= 4.0.0-alpha03`)

Check `getConferenceCapabilities().applicationEncryption` before sending or receiving encrypted conference messages:

```ts
const caps = tg.getConferenceCapabilities();

if (caps.applicationEncryption) {
  // Listen for incoming decrypted messages
  tg.on('conferenceMessage', (event) => {
    console.log(`[call ${event.callId}] from ${event.fromUserId}:`, {
      text: event.text,         // decoded UTF-8 text (when JSON text payload)
      randomId: event.randomId, // message random ID
      raw: event.raw,           // raw decrypted Buffer
      parsed: event.parsed,     // parsed JSON object (if valid JSON)
    });
  });

  // Send a plain text message
  const receipt = await tg.sendConferenceMessage(handle, 'Hello E2E conference!');
  console.log('Sent:', receipt.randomId, receipt.bytes, 'bytes');

  // Send formatted message object or raw Uint8Array bytes
  await tg.sendConferenceMessage(handle, { text: 'Bold alert', entities: [] });
  await tg.sendConferenceMessage(handle, new Uint8Array([1, 2, 3, 4]));
}
```

## Removing Participants (`ntgcalls >= 4.0.0-rc02`)

Removal uses the native E2E chain to build a signed `changeSetGroupState` block, then asks Telegram to remove the participants and rebroadcast that block — remaining members rekey to a new E2E epoch automatically:

```ts
const caps = tg.getConferenceCapabilities();

if (caps.removeParticipants) {
  // Force-remove active members; `{ onlyLeft: true }` removes members that already left
  const receipt = await tg.removeConferenceParticipants(handle, [userId], { kick: true });
  console.log('removed', receipt.userIds, 'block bytes:', receipt.blockBytes);

  // Ask the native session which user IDs remain in the E2E chain
  if (caps.e2eParticipants) console.log(await tg.getE2eParticipants(handle));
}
```

- `ids` are Telegram user IDs; the current session user cannot be removed.
- The wrapper never creates the block in JavaScript: `ntgcalls` returns signed bytes from `createRemoveBlock`. On native builds without it, the call rejects with `UnsupportedNativeCapabilityError` before any RPC.
- A standalone `rekeyConference()` primitive is still pending upstream (`capabilities.rekey === false`); removing a participant rekeys remaining members implicitly through the new chain block.
- Joining by slug/invite works before membership: the wrapper keeps the original reference for `phone.getGroupCallChainBlocks` / `phone.joinGroupCall`, then bootstraps the native session from the join echo via the short-poll path.

### Live verification (`ntgcalls@4.0.0-rc02`, 2 accounts)

Observed wrapper output (account IDs redacted to the two test accounts):

```text
FINGERPRINT_MATCH { a: '🍦🍓🐝🚀', b: '🍦🍓🐝🚀' }
A_SENT            { bytes: 360 }
B_MESSAGE         from 6039921496: "delta live removal test"
A_REMOVED_B       { userIds: [6455257710], blockBytes: 412, kick: true }
AFTER_REMOVE      { activeA: 1, e2eA: [6039921496], fpA: '👺💩📎4⃣' }
B_SEND_AFTER_REMOVE_REJECTED  Failed to encrypt the message
```

The removed account receives `GROUPCALL_INVALID` on its chain polls; the remaining account keeps the call and rotates to a new E2E epoch.

## Introspection & Cleanup

```ts
tg.activeConferences();                // ConferenceHandle[] of active conferences
tg.getConferenceCapabilities();        // frozen capability snapshot
await tg.leaveConference(handle);      // leave one conference
await tg.dispose();                    // automatically leaves all active conferences
```
