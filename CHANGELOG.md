# Changelog

## Unreleased

- **Fix joining E2E conferences:** `joinConference()` always failed with `GROUPCALL_INVALID`, because Telegram rejects the resolved call for people who are not members yet. It now joins with the original link or invite message and starts from the server's join block. Live verified with `teleproto` and `@mtcute/node`.
- **Receive audio and video frames in E2E conferences:** `onAudioFrame()`, `onVideoFrame()` and `enableSpeakerOutput()` now set up incoming media for conferences, so `onVoiceActivity()` and Gemini Live can hear the participants.
- **Folder recordings no longer keep raw video:** the `.i420` and `.s16le` files are deleted once the MP4 is valid. They stay when encoding fails, so the video can be recovered.

## 0.4.1 (2026-12-27)

- **Fix truncated or empty recordings:** `ntgcalls` 3.x kills ffmpeg when a recording stops, so the last buffered part was lost and short files stayed at 0 bytes. ffmpeg now completes the file, and `stopRecording()` returns when it is ready; if ffmpeg fails, `recordingError` is emitted. Also applies to P2P recordings. Not available on Windows.
- **`dispose()` always finishes:** a failing step, such as a conference that cannot be left, no longer keeps group calls connected and update handlers installed. The error is thrown after everything else is cleaned up.
- **Gemini Live reports a closed session:** when the server closes the WebSocket, `onError` is called, `isReady` becomes `false` and the call's frame listeners are removed.
- **Frame subscriptions in group calls no longer replace each other:** `onAudioFrame()`, `onVideoFrame()` and `enableSpeakerOutput()` share one playback description, which returns after a recording stops. `onAudioFrame()` and `onVideoFrame()` keep working after a stream viewer rejoins.
- **`enableSpeakerOutput()` is rejected during a group call recording** instead of silently ending it.
- **`speechEnd` when frames stop:** `onVoiceActivity()` ends the speech 300 ms (or `silenceFrames` × 10 ms, if longer) after the last frame of a speaker who mutes or leaves.
- **Playback position survives repeated changes:** `setVolume()`, `setSpeed()` and `setAudioFilter()` continue from the real position in the track. They used the time since the last source change, so a second change or one after `seek()` jumped back. A paused track now stays paused.
- **Queue fixes:** after `skip()` with nothing queued, the next track starts at once and `resume()` continues the skipped one; `skip()` keeps the track in a loop `'all'` rotation; a queued track that fails to start is logged and skipped instead of stopping the queue; concurrent `play()`/`enqueue()`/`playNext()`/`skip()` calls run in order, so none is lost while joining.
- **Source switches keep their order:** overlapping `setSource()` calls in one chat now run one after another.
- **No tight repeat loop:** a looped or hold track that ends within a second restarts at most once per second.
- **Fix audio leaking from a muted join:** `muted: true` now silences the call. `ntgcalls` ignored a mute made before the connection, so conferences kept sending audio; group calls used the same order.
- **Mute status reaches Telegram:** `mute()` and `unmute()` also update our participant with `phone.editGroupCallParticipant`, and both accept a `ConferenceHandle`. If Telegram refuses, the local change stays and the refusal is logged.
- **First track after `joinIdle()` is audible:** the automatic mute of `joinIdle()` ends when a source starts. An explicit `muted: true` or `mute()` is kept.
- **Clean up on `ConnectionState.TIMEOUT`:** group calls, conferences and P2P calls now treat a native timeout like `FAILED`; previously the call stayed registered and `LeaveGroupCall` was never sent.
- **Joins that fail or outlive the client are rolled back:** a join whose native connection fails, or that is still running when `dispose()` is called, no longer registers a call. An incoming P2P call accepted after `stopListeningCalls()` is discarded.
- **More recording, RTMP and stream fixes:** two outgoing calls can no longer claim the same recording file, repeated resumes no longer lengthen the recording name, replacing an RTMP publisher no longer leaves an ffmpeg process behind, and stream viewer recovery no longer deadlocks.
- **`streamEnd` describes the track that ended,** not the next one in the queue.
- **Local hardware devices:** `{ kind: 'device' }` sources for microphone, camera and screen, plus `getMediaDevices()`, `enableSpeakerOutput()`, `getMediaState()`, `ping()` and `cpuUsage()`. Passing complete device metadata skips device discovery, which can abort Node on Linux without PulseAudio (see [Troubleshooting](docs/troubleshooting.md)).

## 0.4.0 (2026-11-24)

- **Gemini Multimodal Live Voice & Video AI Bridge (`connectGeminiLive`):** built-in WebSocket `BidiGenerateContent` session (`GeminiLiveSession`) connecting group voice chats, 1-on-1 P2P calls, and E2E conferences directly to Google's Gemini Live API (`models/gemini-2.5-flash-native-audio-latest`), with automatic `48 kHz ↔ 16 kHz / 24 kHz` PCM resampling, real-time input/output audio transcription, thought separation (`onThoughtOutput`), instant barge-in interruption, and optional multimodal video frame forwarding (`i420ToBmp`) — verified live over Telegram 1-on-1 P2P voice call.
- **Voice AI External Frame Bridge (`{ kind: 'external' }`):** zero-`ffmpeg` `MediaSource.EXTERNAL` capture & playback across group calls, P2P calls, and conferences (`onAudioFrame`, `onVideoFrame`, `pushAudioFrame` with auto-10ms slicing & paced queue, `pushVideoFrame`, `interruptAudio`, `onVoiceActivity` VAD, `resamplePcmS16le`, `computePcmRms`, `i420ToBmp`).
- **Playback Filters, Advanced Queue & Voice Chat Admin RPCs:**
  - `seek()`, `setVolume()` (0–200%), `setSpeed()` (0.5–2.0×), `setLoop('off' | 'one' | 'all')`, and `setAudioFilter()` (`'bassboost'`, `'nightcore'`, `'vaporwave'`, `'8d'`, `'karaoke'`, `'treble'`, `'normalizer'`, `'echo'`, or `{ custom }`).
  - `playNext()`, `removeQueueTrack()`, `moveQueueTrack()`, `shuffleQueue()`, and `idleTimeoutMs` auto-leave timer.
  - `joinAs` channel/alias support, `getParticipants()`, `editParticipant()`, `setRaiseHand()`, `muteParticipant()`, `setParticipantVolume()`, `setCallTitle()`, `endGroupCall()`, `exportCallInvite()`, and `toggleNativeRecording()`.
- **Call preflight without ringing (#17):** `canRequestCall()` and `getCallDenialReason()` via `users.getFullUser` and session checks on both GramJS/teleproto and mtcute adapters (verified live).
- **Per-participant folder recording (#18):** `startRecording(chat, { dir, video })`, `ParticipantRegistry`, `GroupParticipantController`, `FolderRecorder`, MTProto participant pagination/delta/min-field merge cache, attributed `remoteSourceChange` (`origin: 'mtproto'`), and `manifest.json` (verified live).
- **Outgoing P2P recording & finalization (#19, #23):** per-call `OutgoingCallOptions.record` override, active path collision guards, H.264/AAC MP4 muxing, `confirmCall` `phone.PhoneCall` unwrap, and `recordingStopped` / `recordingError` events (verified live: `1280×720` H.264/AAC MP4).
- **RTMP publisher & broadcast stream viewer (#20):** `getStreamRtmpUrl()` (`revoke: false`), `joinRtmp()` (`RtmpPublisher`), and `joinStreamMode()` (`BroadcastController`) with explicit media-DC routing (verified live on Telegram RTMP ingest & DC 5).
- **Experimental E2E conference core (#21):** `createConference()`, `joinConference()`, `exportConferenceInvite()`, `inviteConferenceParticipants()`, `getEmojiFingerprint()`, `leaveConference()`, and capability-aware `sendConferenceMessage()` / `conferenceMessage` for `ntgcalls >= 4.0.0-alpha03` (2-account live E2E audio + matching 4-emoji fingerprint verified).
- **Opt-in state persistence & fresh resume (#22):** `statePath`, `flushState()`, and `resumeFromState()` with atomic writes, fresh group rejoin/SSRC allocation, playlist restore, and fresh recording segment directories (verified live).
- **Media requirements (#24):** documented `ntgcalls@3.0.7` `FILE`/`FFMPEG` limits and `ffmpeg`/`ffprobe` requirements in `docs/media-support.md`; added `MediaDependencyError`.

## 0.3.0 (2026-11-20)

- **1-on-1 P2P voice & video calls (incoming & outgoing) — verified live** on both `teleproto`/GramJS and `@mtcute/node`:
  - `listenCalls({ source, video?, record?, autoAccept?, onIncoming?, debug? })`, `callUser(userId, { video?, record? })`, `stopListeningCalls()`, `activeCallPeers()`, and `getEmojiFingerprint()`.
  - Automatic plain-JS-array conversion (`jsBytes()`) across the `ntgcalls` N-API `bytes::binary` boundary (`initExchange`, `exchangeKeys`, `sendSignalingData`, `RTCServer.peerTag`).
  - V2 external MTProto signaling (`8.0.0`/`9.0.0`) negotiation, lossless 64-bit TL `accessHash` handling (`asBigInt0()`), and `ConnectionState.CLOSED` (`16`) emission on peer teardown.
  - Multi-handler event subscription (`on`, `off`, `once`) with unsubscribe callbacks and isolated error handling.

## 0.2.0 (2026-11-19)

- **Built-in playlist & queue:** `play()`, `enqueue()` / `then()`, `skip()`, `playOnHold()`, `clearQueue()`, `getCurrent()`, and `getQueue()` with automatic track advancement and hold-loop fallback.
- **Incoming call audio recording:** `startRecording(chat, path, opts?)`, `stopRecording(chat)`, `getRecording(chat)`, and `isRecording(chat)` mixing remote speakers natively via `ntgcalls` into `ffmpeg` (`.wav`, `.mp3`, `.opus`).

## 0.1.0 (2026-11-18)

- **Core group voice, video & screen-share SDK:**
  - `join()`, `joinYouTube()`, `joinIdle()`, `setSource()`, `startPresentation()`, `stopPresentation()`, `pause()`, `resume()`, `mute()`, `unmute()`, `leave()`, `time()`, and `dispose()`.
  - Dual MTProto adapter support (`GramjsAdapter` for `teleproto` / `telegram` and `MtcuteAdapter` for `@mtcute/node`) with automatic client detection.
  - High-resolution split video+audio stream resolution (`resolveYouTubeStreams()`, `VideoQuality` presets `360p`–`4K`), typed errors (`TgCallsError`, `AlreadyInCallError`, `NoVoiceChatError`, `UnrecognizedClientError`), and configurable `logger`.
