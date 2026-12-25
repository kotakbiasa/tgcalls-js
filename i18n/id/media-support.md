# Dukungan Media & Decoder

`tgcalls-js` versi beta berjalan di atas `ntgcalls@4.0.0-rc04` dan memanfaatkan `ffmpeg` + `ffprobe` untuk dekode kontainer media, probing resolusi video, muxing perekaman, serta upload RTMP.

## Ringkasan Kebutuhan Binary Eksternal

| Mode / Fitur | `ffmpeg` | `ffprobe` | `yt-dlp` |
|---|---|---|---|
| `{ kind: 'external' }` / `connectGeminiLive()` | **Tidak perlu** | **Tidak perlu** | **Tidak perlu** |
| `{ kind: 'shell', command }` | Opsional (sesuai command) | Tidak perlu | Tidak perlu |
| `{ kind: 'file' }` (audio saja, tanpa seek/volume/kecepatan/filter) | Opsional | Tidak perlu | Tidak perlu |
| Seek, volume, kecepatan, dan filter audio | **Wajib** | Tidak perlu | Tidak perlu |
| `{ kind: 'url' }` (audio saja) | **Wajib** | Tidak perlu | Tidak perlu |
| `{ kind: 'file' }` / `{ kind: 'url' }` (+ Video / Screen Share) | **Wajib** | **Wajib** | Tidak perlu |
| `joinYouTube()` / `resolveYouTube()` | **Wajib** | Opsional (jika video) | **Wajib** |
| Perekaman gabungan ke `.ogg`/`.opus`/`.wav`/`.mp4`/`.m4a` | **Tidak perlu** | Tidak perlu | Tidak perlu |
| Perekaman gabungan ke `.mkv`/`.mka`/`.webm`/`.flac` | Opsional (tanpa `ffmpeg`, file tidak memuat durasi) | Tidak perlu | Tidak perlu |
| Perekaman gabungan ke `.mp3` dan format lain, serta perekaman P2P | **Wajib** | Tidak perlu | Tidak perlu |
| Perekaman folder per-peserta (`{ dir, video }`) | **Wajib** (jika `video: true`) | **Wajib** | Tidak perlu |
| Publisher RTMP (`joinRtmp`) | **Wajib** | Opsional | Tidak perlu |

## Mengapa `MediaSource.SHELL` + `ffmpeg` Dipakai untuk File/URL?

`ntgcalls` 4.x bisa mendekode file audio lokal sendiri, tetapi seek, volume, kecepatan, filter, URL, dan video tetap membutuhkan `ffmpeg`. Di `4.0.0-rc04`, lagu juga hening 3–4 detik saat berpindah antara decoder `ntgcalls` dan `ffmpeg`. Karena itu, jika `ffmpeg` terpasang, `tgcalls-js` memakainya sejak awal lagu; isi `nativeFilePlayback: true` untuk mengutamakan decoder `ntgcalls`. Untuk `ffmpeg`, `tgcalls-js` mem-pipe output `ffmpeg` (`s16le` 48 kHz untuk audio dan `yuv420p` I420 untuk video) atau menggunakan `MediaSource.EXTERNAL` untuk Voice AI tanpa proses eksternal.
