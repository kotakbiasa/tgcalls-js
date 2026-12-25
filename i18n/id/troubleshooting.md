# Pemecahan Masalah (Troubleshooting)

## 1. Binary Native `ntgcalls` Tidak Terinstal

`ntgcalls` mendistribusikan binary C++ siap pakai lewat `optionalDependencies` (`@ntgcalls/linux-x64-gnu`, `@ntgcalls/darwin-arm64`, `@ntgcalls/win32-x64-msvc`, dll). Jika `npm` melewati optional dependencies:

```bash
npm install --include=optional ntgcalls
```

## 2. Error `MediaDependencyError: ffmpeg/ffprobe not found`

Pastikan binary `ffmpeg` dan `ffprobe` terpasang di sistem atau berikan path lengkapnya saat membuat `TgCallsClient`:

```ts
const tg = new TgCallsClient({
  client,
  ffmpegPath: '/usr/local/bin/ffmpeg',
  ffprobePath: '/usr/local/bin/ffprobe',
  ytDlpPath: '/usr/local/bin/yt-dlp',
});
```

> **Catatan:** Jika kamu hanya memakai `{ kind: 'external' }` (misalnya untuk Voice AI / `connectGeminiLive`), `ffmpeg` **tidak diperlukan sama sekali**.

## 2b. Hening 3–4 Detik Setelah Mengubah Volume, Kecepatan, Filter, atau Posisi

Ini terjadi jika `nativeFilePlayback: true`. `ntgcalls` 4.0.0-rc04 hening saat lagu berpindah dari decoder-nya sendiri ke `ffmpeg`. Hapus opsi itu: jika `ffmpeg` terpasang, lagu akan diputar lewat `ffmpeg` sejak awal.

## 3. Panggilan P2P di `@mtcute/node` Tidak Menerima Update

Di `mtcute`, `await client.connect()` hanya membuka koneksi socket tanpa menyalakan dispatcher update. Selalu gunakan **`await client.start()`** agar `updatePhoneCall` dan `UpdateGroupCallConnection` diterima oleh `tgcalls-js`.

## 4. Terputus Setelah ~25 Detik di VPS yang Memblokir UDP

WebRTC membutuhkan koneksi UDP keluar. Pada host yang memblokir semua UDP:
- Untuk kehadiran idle (`joinIdle`), gunakan `await tg.joinIdle(chat, { allowCreate: true })` saat membuat voice chat baru (otomatis dibuat dalam mode RTMP-stream).
- Untuk siaran video/audio satu arah di channel/grup, gunakan `joinRtmp()` yang berjalan murni di atas TCP (RTMP/RTMPS).

## 5. Error `USER_PRIVACY_RESTRICTED` Saat `callUser()`

Target pengguna membatasi siapa yang boleh menelepon mereka di pengaturan privasi Telegram. Gunakan `await tg.getCallDenialReason(user)` sebelum memanggil `callUser()` untuk mengecek alasan penolakan tanpa membunyikan dering telepon.

## 6. `SIGABRT` Saat Mencari Perangkat Hardware di Linux

Pada `ntgcalls` 3.0.7, `TgCallsClient.getMediaDevices()` dapat mematikan proses Node jika koneksi ke PulseAudio gagal. Exception native `MediaDeviceError: Cannot connect to pulseaudio, error=-1` mencapai `std::terminate()` tanpa diubah menjadi error JavaScript, sehingga `try/catch` tidak dapat menangkapnya.

Selector nama perangkat dan `'default'` memerlukan enumerasi hardware. Pastikan server PulseAudio atau endpoint yang kompatibel tersedia sebelum mencari perangkat. `resolveDeviceMetadata()` kini melewati enumerasi ketika sudah menerima `DeviceInfo` lengkap atau string metadata JSON, termasuk pada helper audio, kamera, layar, dan speaker. Berhasil membangun deskripsi belum membuktikan perangkat tersebut bisa dibuka.

Suite offline melewati enumerasi native langsung secara default. Aktifkan tes tersebut pada host dengan backend media yang berfungsi:

```bash
TGCALLS_TEST_MEDIA_DEVICES=1 node --import tsx test/devices-and-diagnostics.ts
```

Flag ini hanya mengatur tes. Pemanggilan enumerasi dari aplikasi tetap membutuhkan backend yang berfungsi; abort tanpa PulseAudio masih menjadi keterbatasan upstream.
