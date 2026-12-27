<div align="center">

<img src="https://raw.githubusercontent.com/kotakbiasa/tgcalls-js/main/docs/assets/banner.jpg" alt="tgcalls-js: panggilan suara dan video Telegram, dengan panggilan grup, antrean musik, rekaman, livestream, enkripsi, dan voice AI" width="100%" />

# tgcalls-js

**SDK panggilan suara, video, livestream & Voice AI Telegram bergaya `pytgcalls` untuk Node.js.**

Dibangun di atas [`ntgcalls`](https://www.npmjs.com/package/ntgcalls) (engine WebRTC C++ native — binary siap pakai tanpa kompilasi) dan mendukung [`teleproto`](https://www.npmjs.com/package/teleproto), `telegram` (GramJS), maupun [`@mtcute/node`](https://www.npmjs.com/package/@mtcute/node).

[![Documentation](https://img.shields.io/badge/docs-tgcalls--js.gitbook.io-0284C7?style=flat&logo=gitbook&logoColor=white)](https://tgcalls-js.gitbook.io/docs/)
[![Release](https://img.shields.io/github/v/release/kotakbiasa/tgcalls-js?style=flat&color=0EA5E9)](https://github.com/kotakbiasa/tgcalls-js/releases)
[![Node](https://img.shields.io/badge/node-%E2%89%A518-339933?style=flat&logo=node.js&logoColor=white)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-64748B?style=flat)](https://github.com/kotakbiasa/tgcalls-js/blob/main/LICENSE)

[**English**](https://tgcalls-js.gitbook.io/docs/)

</div>

---

## Fitur Utama

| Kemampuan | Yang Tersedia | Panduan |
|---|---|---|
| **Suara & Video Grup** | File, URL, HLS, YouTube, PCM sendiri, video kamera sampai 4K, dan berbagi layar | [Panggilan Grup](features/group-calls.md) |
| **Musik & Kontrol Room** | Antrean, loop, seek, volume, kecepatan, filter audio, serta kontrol peserta dan room | [Pemutaran & Peserta](features/playback-and-participants.md) |
| **Panggilan P2P 1-lawan-1** | Suara dan video masuk maupun keluar, cek tanpa dering, verifikasi emoji, dan perekaman | [Panggilan P2P](features/p2p-calls.md) |
| **Perekaman** | Satu file audio gabungan, atau file WAV dan MP4 terpisah per peserta | [Perekaman](features/recording.md) |
| **RTMP & Livestream** | Siaran ke livestream Telegram dengan antrean dan sambung ulang, atau menonton siaran | [RTMP & Siaran](features/rtmp-and-streams.md) |
| **Konferensi E2E** | Panggilan terenkripsi banyak peserta dengan tautan undangan dan verifikasi emoji | [Konferensi E2E](features/conferences.md) |
| **Voice AI & Gemini Live** | Gemini Live bawaan, frame PCM dan video tanpa `ffmpeg`, deteksi suara, dan penyelaan | [Voice AI & Gemini Live](features/external-frames.md) |
| **Perangkat Lokal** | Pakai mikrofon, kamera, layar, dan speaker komputermu, tanpa `ffmpeg` | [Referensi API](api.md) |
| **Pemulihan Restart** | Simpan panggilan dan antrean ke file, lalu lanjutkan setelah restart | [Persistensi](features/persistence.md) |

---

## Instalasi

```bash
# Gunakan tag rilis stabil (npm 12+ membutuhkan --allow-git untuk dependency GitHub)
npm install --allow-git=all github:kotakbiasa/tgcalls-js#v0.4.1
```

> **Masalah di v0.4.1:** `joinConference()` gagal, dan `onAudioFrame()` / `onVideoFrame()` tidak menerima apa pun di konferensi E2E. Keduanya sudah diperbaiki di `main`. Panggilan lain tidak terpengaruh.

### Stabil dan beta

| | Branch | `ntgcalls` | Untuk |
|---|---|---|---|
| **Stabil** | [`main`](https://github.com/kotakbiasa/tgcalls-js/tree/main) | `3.0.7` | Produksi |
| **Beta** | [`beta`](https://github.com/kotakbiasa/tgcalls-js/tree/beta) | `4.0.0-rc04` (kandidat rilis) | Mencoba fitur `ntgcalls` 4.x |

```bash
# Kode stabil terbaru, termasuk perbaikan setelah v0.4.1
npm install --allow-git=all github:kotakbiasa/tgcalls-js#main

# Beta
npm install --allow-git=all github:kotakbiasa/tgcalls-js#beta
```

Isi branch berubah setiap ada push. Agar hasil instalasi selalu sama, pakai tag atau commit tertentu (`#<commit-sha>`).

Hanya ada di beta: merekam ke format umum dan memutar file lokal tanpa ffmpeg, pesan terenkripsi di konferensi, dan mengeluarkan peserta konferensi.

**Kebutuhan sistem:** Node.js ≥ 18, sesi **akun pengguna (userbot)** Telegram (akun bot biasa tidak diizinkan Telegram masuk ke voice chat), serta `ffmpeg` / `ffprobe` di `PATH` (opsional jika hanya memakai perangkat lokal atau `{ kind: 'external' }`; `yt-dlp` hanya untuk `joinYouTube()`).

---

## Mulai Cepat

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

// Putar audio di voice chat grup
await tg.play('@grupku', { kind: 'file', path: './lagu.mp3' });
await tg.enqueue('@grupku', { kind: 'file', path: './berikutnya.mp3' });
await tg.setVolume('@grupku', 125);

// Bersihkan panggilan saat keluar
process.once('SIGINT', async () => {
  await tg.dispose();
  await client.disconnect();
});
```
