# Attic on Android TV — requirements (deferred)

Status: deferred · 2026-12-08. To be picked up together with the planned Android TV browser project.
Main design: [design.md](design.md).

## Why this is separate

The attic web app streams fine on Mac, iPhone Safari (11 MB/s) and Android Chrome (M0 spike).
On the projector **no available browser can stream reliably**: one engine can't show HEVC, the other is
too slow. Measured, not guessed (below).

## Target device (the projector)

| | |
|---|---|
| SoC | Amlogic (`txhd2`), 4 × Cortex-A53, running **32-bit** (armeabi-v7a), CPU has AES/PMULL/SHA instructions |
| RAM | ~1 GB |
| OS | Android 13 TV, Play Store disabled (vendor store instead); ADB on `192.168.1.6:5555` |
| Video decoders | **Hardware HEVC** (`c2.amlogic.hevc.decoder`) and H.264 |
| Built-in browser | none; system WebView 101 (Chromium, 2022, not upgradable) |
| Native apps | YouTube, Nuvio stream smoothly (native TLS uses hardware AES; hardware decode) |

## Measurements (M0, 2026-12-08)

Per 1 MiB received from Telegram, GramJS runs AES-CTR (transport obfuscation) + AES-IGE (MTProto) in
JavaScript. Throughput on the projector, single thread unless stated:

| | Chromium 101 (WebView) | Firefox 157 (GeckoView) |
|---|---|---|
| HEVC `<video>` support | **no** (audio only, 0×0 picture) | **yes** |
| Service workers | yes | yes |
| GramJS AES-IGE | 3.6 MB/s | 1.0 MB/s |
| GramJS AES-CTR (byte-loop implementation) | 1.4 MB/s | 0.6 MB/s |
| GramJS total | ~1.0 MB/s (0.5 MB/s observed end-to-end) | ~0.4 MB/s |
| WebCrypto AES-CTR / AES-GCM (hardware) | 85 / 83 MB/s | 30 / 31 MB/s |
| Raw IGE on 1 / 2 / 3 / 4 Web Workers | 4.0 / 7.8 / 11.5 / 14.0 MB/s | 1.25 / 2.5 / ~3+ / — MB/s |
| Projected streaming after M3 fixes (WebCrypto CTR + IGE in workers) | ~3–6 MB/s | ~1–2 MB/s |

Need: ~1.6 MB/s for 1080p iPhone HEVC, ~5–6 MB/s for 4K. Other observations: PBKDF2 (600k) took 23 s;
the page thread was blocked 1.5–2.4 s at a time; `prompt()` is blocked by TV browsers (fixed in the
spike with an in-page form).

Re-run the checks with the spike pages (served by `npm run dev` in `spike/`, HTTPS via a tunnel):
`codecs.html` (codec + service-worker support), `aesbench.html` (crypto throughput), `/` (full stream test).

## What a browser must provide for attic to work on TV

**Must**
1. **HEVC (and H.264) playback in `<video>` through the device's hardware decoder** (MediaCodec).
2. **Service workers that intercept the `<video>` element's range requests**, answering `206 Partial
   Content` (design.md §8.2).
3. **JavaScript fast enough for MTProto in Web Workers**: at least ~2 MB/s of AES-IGE per core on a
   Cortex-A53 in 32-bit mode, i.e. an optimizing JIT on ARM32 (Chromium-class V8 meets this; Gecko 157
   on ARM32 does not).
4. **WebCrypto with hardware AES** (AES-CTR, AES-GCM, PBKDF2, HKDF).
5. Web Workers (module workers), WebSocket (wss), IndexedDB, Cache/Storage APIs.
6. Normal in-page forms and focus; must not block or loop on JS dialogs.
7. D-pad usable `<video>` controls: play/pause, seek ±10 s, fullscreen.
8. Runs within ~1 GB RAM alongside a 64 MiB decrypted-block cache.

**Should**
- Persist storage across restarts (Telegram session, remembered key) without clearing.
- Remote-friendly text entry (or rely on QR login, below).
- Keep the screen awake during playback; match the video's frame rate.

**Could (makes attic nicer on any TV browser)**
- Expose a fast native AES-IGE to pages (would remove the main CPU cost).
- Background media playback, picture-in-picture.

## attic changes needed regardless of the browser

- **QR-code login** (`auth.exportLoginToken`): scan with Telegram on the phone instead of typing on a remote.
- "Remember on this device" by default on TV, so the 23 s PBKDF2 runs once.
- Large, D-pad-navigable UI for the list and player. Status of the current web UI (checked in a 960×540 @2x
  viewport, which is what most 1080p TV browsers report): text and targets are already readable from a sofa and
  the layout fits one screen. Still to do and to verify on a real TV:
  - D-pad: arrow keys must move between the video list, the player and "Save to this device" in a predictable
    order (list ↑/↓, → into the player, ← back). Today it relies on the browser's own spatial navigation.
  - Focus must be obvious from 3 m: a thicker, brighter focus ring at TV sizes, and the focused row scrolled
    into view.
  - OK/Enter on a row plays it and moves focus to the player; Back returns to the list.
  - The video's own controls must work with the remote (play/pause, seek with ←/→).
  - Hide "Sign out" behind a less reachable spot, so it isn't hit by accident with the remote.
- GramJS CTR via WebCrypto + IGE in workers (already planned for M3; benefits phones too).

## Acceptance test (when this is picked up)

On the projector, with IMG_0910.MOV (HEVC, 844 MB, 8.7 min):
- first frame ≤ 3 s after pressing play
- no "buffering" during 5 min of continuous playback
- seek to any point resumes ≤ 2 s
- sustained download ≥ 3 MB/s

## Fallbacks if the browser route stalls

- Native Android TV app: TDLib (native, hardware AES) + Media3/ExoPlayer (hardware HEVC) + the same block
  format (checked against `core/` test vectors), QR login. Estimated 1–2 weeks.
- Stopgap today: screen-mirror from the phone.
