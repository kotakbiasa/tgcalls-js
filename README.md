<div align="center">

<img src="docs/assets/banner.jpg" alt="tgcalls-js: voice and video calls for Telegram, with group calls, a music queue, recording, livestreams, encryption and voice AI" width="100%" />

# tgcalls-js

**Modern `pytgcalls`-style Telegram voice, video & livestream SDK for Node.js.**

Built on [`ntgcalls`](https://www.npmjs.com/package/ntgcalls) (native C++ WebRTC core — prebuilt binaries, zero compiling) and works with [`teleproto`](https://www.npmjs.com/package/teleproto), `telegram` (GramJS), or [`@mtcute/node`](https://www.npmjs.com/package/@mtcute/node).

[![Documentation](https://img.shields.io/badge/docs-tgcalls--js.gitbook.io-0284C7?style=flat&logo=gitbook&logoColor=white)](https://tgcalls-js.gitbook.io/docs/)
[![Release](https://img.shields.io/github/v/release/kotakbiasa/tgcalls-js?style=flat&color=0EA5E9)](https://github.com/kotakbiasa/tgcalls-js/releases)
[![Node](https://img.shields.io/badge/node-%E2%89%A518-339933?style=flat&logo=node.js&logoColor=white)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-64748B?style=flat)](LICENSE)

[**Read the Docs**](https://tgcalls-js.gitbook.io/docs/) · [**Quick Start**](https://tgcalls-js.gitbook.io/docs/getting-started/getting-started) · [**Features**](https://tgcalls-js.gitbook.io/docs/features-and-guides/group-calls) · [**API Reference**](https://tgcalls-js.gitbook.io/docs/api-reference/api) · [**Changelog**](CHANGELOG.md) · [**Bahasa Indonesia**](https://tgcalls-js.gitbook.io/docs/bahasa-indonesia/)

</div>

---

## Highlights

| Capability | What's Included | Guide |
|---|---|---|
| **Group Voice & Video** | Files, URLs, HLS, YouTube, custom PCM, camera video up to 4K, and screen share | [Group Calls](https://tgcalls-js.gitbook.io/docs/features-and-guides/group-calls) |
| **Music & Room Controls** | Queue, loop, seek, volume, speed, audio filters, and participant and room controls | [Playback & Controls](https://tgcalls-js.gitbook.io/docs/features-and-guides/playback-and-participants) |
| **1-on-1 P2P Calls** | Incoming and outgoing voice and video, checks without ringing, emoji verification, and recording | [P2P Calls](https://tgcalls-js.gitbook.io/docs/features-and-guides/p2p-calls) |
| **Recording** | One mixed audio file, or separate WAV and MP4 files per participant | [Recording](https://tgcalls-js.gitbook.io/docs/features-and-guides/recording) |
| **RTMP & Livestreams** | Publish to a Telegram livestream with a queue and reconnect, or watch one | [RTMP & Streams](https://tgcalls-js.gitbook.io/docs/features-and-guides/rtmp-and-streams) |
| **E2E Conferences** | Encrypted multi-party calls with invite links and emoji verification | [E2E Conferences](https://tgcalls-js.gitbook.io/docs/features-and-guides/conferences) |
| **Voice AI & Gemini Live** | Built-in Gemini Live, PCM and video frames without `ffmpeg`, voice activity detection, and interruption | [Voice AI Bridge](https://tgcalls-js.gitbook.io/docs/features-and-guides/external-frames) |
| **Local Devices** | Use the microphone, camera, screen, and speaker of your computer, without `ffmpeg` | [API Reference](https://tgcalls-js.gitbook.io/docs/api-reference/api) |
| **Restart Recovery** | Save calls and queues to a file and resume them after a restart | [Persistence](https://tgcalls-js.gitbook.io/docs/features-and-guides/persistence) |

---

## Install

```bash
# Pin the stable release tag (npm 12+ requires --allow-git for GitHub dependencies)
npm install --allow-git=all github:kotakbiasa/tgcalls-js#v0.4.1
```

> **Known issue in v0.4.1:** `joinConference()` fails, and `onAudioFrame()` / `onVideoFrame()` receive nothing in E2E conferences. Both are fixed on `main`. Other calls are not affected.

### Stable and beta

| | Branch | `ntgcalls` | Use it for |
|---|---|---|---|
| **Stable** | [`main`](https://github.com/kotakbiasa/tgcalls-js/tree/main) | `3.0.7` | Production |
| **Beta** | [`beta`](https://github.com/kotakbiasa/tgcalls-js/tree/beta) | `4.0.0-rc04` (release candidate) | Trying `ntgcalls` 4.x features |

```bash
# Newest stable code, including fixes made after v0.4.1
npm install --allow-git=all github:kotakbiasa/tgcalls-js#main

# Beta
npm install --allow-git=all github:kotakbiasa/tgcalls-js#beta
```

A branch moves with every push. For a reproducible install, pin the tag or a commit (`#<commit-sha>`).

Only in beta: recording to common formats and playing local files without ffmpeg, encrypted conference messages, and removing conference participants.

**Requirements:** Node.js ≥ 18, a Telegram **user account** session (bots cannot join voice chats), and `ffmpeg` / `ffprobe` on `PATH` (optional if you only use local devices or `{ kind: 'external' }` frames; `yt-dlp` only for `joinYouTube()`).

---

## Quick Start

```ts
import { TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions/index.js';
import { TgCallsClient } from 'tgcalls-js';

const client = new TelegramClient(
  new StringSession(process.env.TG_SESSION!),
  Number(process.env.TG_API_ID),
  process.env.TG_API_HASH!,
  { connectionRetries: 5 },
);
await client.connect();

const tg = new TgCallsClient({ client });

// Play audio or video in a group voice chat
await tg.play('@mygroup', { kind: 'file', path: './song.mp3' });
await tg.enqueue('@mygroup', { kind: 'file', path: './next.mp3' });
await tg.setVolume('@mygroup', 125);

// Clean shutdown
process.once('SIGINT', async () => {
  await tg.dispose();
  await client.disconnect();
});
```

<details>
<summary>Using <strong>@mtcute/node</strong> instead?</summary>

```ts
import { TelegramClient } from '@mtcute/node';
import { TgCallsClient } from 'tgcalls-js';

const client = new TelegramClient({
  apiId: Number(process.env.TG_API_ID),
  apiHash: process.env.TG_API_HASH!,
  storage: 'my-account',
});
await client.start(); // use start() so the updates loop is active

const tg = new TgCallsClient({ client });
await tg.join('@mygroup', { kind: 'file', path: './song.mp3' });
```

</details>

---

## Documentation

Full guides, architecture notes, runnable examples, and API tables are hosted at **[tgcalls-js.gitbook.io/docs](https://tgcalls-js.gitbook.io/docs/)**:

- **Getting Started:** [Installation](https://tgcalls-js.gitbook.io/docs/getting-started/getting-started) · [Usage Guide](https://tgcalls-js.gitbook.io/docs/getting-started/guide) · [Troubleshooting](https://tgcalls-js.gitbook.io/docs/getting-started/troubleshooting)
- **API & Internals:** [Core API Reference](https://tgcalls-js.gitbook.io/docs/api-reference/api) · [Extended APIs](https://tgcalls-js.gitbook.io/docs/api-reference/roadmap-api) · [Roadmap Status](https://tgcalls-js.gitbook.io/docs/internals-and-status/roadmap) · [Media Support](https://tgcalls-js.gitbook.io/docs/internals-and-status/media-support)
- **AI Agents & LLMs:** [`llms.txt`](https://tgcalls-js.gitbook.io/docs/llms.txt) · GitBook MCP (`https://tgcalls-js.gitbook.io/docs/~gitbook/mcp`)

---

## Development

```bash
npm install
npm run typecheck:all
npm test        # runs isolated offline test suite against real ntgcalls native core
```

## License

[MIT](LICENSE)
