# Attic — Design Spec

Status: draft v1 · 2026-12-08

## 1. Goal

Store personal videos (often ~20 GB each) in Telegram, encrypted, and get them back as **one file**:
upload from any laptop (Windows, Linux, macOS), stream or download from any browser (iPhone, Android,
Android TV, laptops). No server, no native app, no paid storage.

**In v1:** original filenames, and folders as `/`-separated paths in the name (`Goa 2024/day1.mp4`);
the web app and `ls` show them as a folder tree.

**In v1:** sharing with up to ~5 people (§4.1): they can stream and download **everything**; only the
owner uploads, moves, renames or deletes.

**Never:** uploading from the browser (laptops only, via CLI); per-folder permissions; other uploaders;
thumbnails/previews; search.

**Not now:** transcoding.

## 2. Measured constraints (benchmark 2026-12-08, home line, free account, DC 5)

| | Setting | Speed | Note |
|---|---|---|---|
| Upload | 8 conn × 4 inflight | 11.0 MB/s (256 MB) | 86% of 102 Mbps line |
| Upload | 4 conn × 4 inflight | 11.4 MB/s (2 GB) | no throttling over a full part |
| Download | 4 conn × 4 inflight | 8.0 MB/s (256 MB) | line-bound |
| Download | 4 conn × 4 inflight | 4.9 MB/s (2 GB) | **unexplained drop**, zero flood waits (open question Q1) |
| Either | 1 conn × 1 inflight | ~2 MB/s | latency-bound: parallelism is mandatory |
| Download | 8+ conns | slower | line congestion: more connections hurt |

Consequences: the ceiling is the user's line, not Telegram (except possibly long downloads).
Helper bots are dropped. A 20 GB upload takes ~30 min; a full download 43–70 min; streaming 1080p
(1–2 MB/s) is comfortable, 4K (5–6 MB/s) borderline.

Telegram hard limits (non-Premium) that shape the format:
- Upload: `upload.saveBigFilePart`, pieces of 512 KiB, max 4000 pieces → **max 2000 MiB per document**.
- Download: `upload.getFile`, `limit` ≤ 1 MiB, offset multiple of 4 KiB, a request must not cross a 1 MiB boundary.
- Text message ≤ 4096 chars.
- File references in documents expire; must be refreshed by re-fetching the message.

## 3. Architecture

```
attic/                one TypeScript repo, Bun for tooling
  core/    format: crypto, block math, record (de)serialisation, Telegram helpers (shared)
  cli/     init, login, put, ls, get, mv, rm, verify, gc, share, passwd  → Bun binaries (win/linux/mac)
  web/     static PWA: login, list, stream, download          → GitHub Pages
  docs/
```

- Telegram client: **GramJS** in both CLI (Node/Bun) and browser (WebSocket transport).
- `core/` is the only place the format exists. CLI and web import it; they can never disagree.
- Releases: GitHub Actions on tag → `bun build --compile` for windows-x64, linux-x64, darwin-arm64/x64 →
  GitHub Release assets. Pages deploy of `web/` from the same workflow.

## 4. Telegram layout

Two private channels, created by `attic init`:

| Channel | Contents |
|---|---|
| `ts-data` | Encrypted part documents only |
| `ts-index` | Pinned **vault header** + one **record message** per video |

Splitting index from data means listing = reading the small index channel's history; no scanning
thousands of 2 GB documents.

**Discovery:** clients look through the user's dialogs for the channel titled `<vault>-index` (your own
before one someone else created) and read its pinned `TSV1 ` header, which holds the data channel's id.
Write commands (`put`, `mv`, `rm`, `gc`, `share`, `passwd`) refuse unless this account created both
channels, so a look-alike vault someone adds you to can never receive your uploads.
`init` turns on "restrict saving content" (no forwarding) for both channels, and saves a copy of the
header to `<config>/<vault>-header.txt`: the pinned header is the only other copy of the wrapped master key.

### 4.1 Sharing (read-only viewers)

Telegram enforces the permissions; no extra cryptography is needed.

| Role | Telegram role in both channels | Can |
|---|---|---|
| Owner | Creator | upload, mv, rm, share, unshare |
| Viewer (≤ ~5 people, own Telegram accounts) | Plain subscriber | read all records, stream, download |

- Channel subscribers **cannot post, edit or delete** — Telegram blocks it server-side, whatever client
  they use.
- `attic share add @user` adds the person to both channels; the owner gives them the passphrase
  out of band (in person / password manager share).
- Viewers open the web app, log in with **their own** Telegram account, enter the passphrase, done.
- `attic share rm @user` removes them from both channels: they immediately lose access to
  everything still in Telegram. Optionally follow with `attic passwd` (§5.1) — cheap hygiene.
- What a removed viewer already downloaded stays with them; that cannot be undone by any design.

## 5. Cryptography

### 5.1 Keys
- **Master key:** 32 random bytes, generated once by `init`. Never derived from the passphrase.
- Passphrase → **PBKDF2-SHA256, 600 000 iterations**, 16-byte random salt → 32-byte wrapping key, which
  encrypts the master key (AES-256-GCM) into the header.
  (PBKDF2 because it is native in both WebCrypto and Node; Argon2 would need WASM. Params live in the
  header, so they can be raised later.)
- **Changing the passphrase** (`attic passwd`) only re-wraps the master key and edits the pinned
  header — no video is re-encrypted. Used after removing a viewer, or if the passphrase leaks.
- From the master key, HKDF-SHA256 derives:
  - `K_meta` (info `"ts meta"`) — encrypts records.
  - `K_file` = HKDF(master, info `"ts file" ‖ fileId`) — encrypts one video's blocks.
- **Key check:** unwrapping is AES-GCM, so a wrong passphrase fails the tag check immediately instead of
  producing garbage.
- Lose the passphrase → data is unrecoverable. This is intended. Users must store it in a password manager.

### 5.2 Vault header (pinned in `ts-index`)
```
TSV1 <base64 JSON>
{ "v":1, "kdf":"pbkdf2-sha256", "iter":600000, "salt":"…",
  "wrappedKey":"<nonce ‖ AES-GCM(wrappingKey, masterKey) ‖ tag>", "dataChannel": 123456789 }
```
Safe to be readable by channel members: useless without the passphrase. Created by `init`, edited
only by `passwd`.

### 5.3 Block format (the heart of seekable encryption)
The plaintext video is cut into blocks of **B = 1 048 548 bytes** (1 MiB − 28). Each block is encrypted:

```
encBlock = nonce(12, random) ‖ AES-256-GCM(K_file, nonce, plaintext, aad) ‖ tag(16)   = exactly 1 MiB
aad      = fileId(16) ‖ partIndex(u32 BE) ‖ blockIndexInPart(u32 BE)
```

Why these numbers:
- Encrypted block = exactly **1 MiB = one `getFile` request**, aligned on a 1 MiB boundary. Seeking costs
  one request per block, never two.
- One encrypted block = exactly **two 512 KiB upload pieces**.
- Random nonce per block (not counter-derived) so a resumed upload can never reuse a nonce with different
  data. 2^32 blocks per key is far beyond any video.
- AAD binds each block to its position: blocks cannot be swapped, reordered or moved between videos
  without detection.
- Only the final block of a video is shorter (`plainLen + 28`).

### 5.4 Parts
- A part holds up to **2000 encrypted blocks = 2000 MiB** (the non-Premium document maximum).
- Part `p` holds global blocks `[2000p, 2000p+2000)`.
- 20 GB video → 11 parts.

Seek math (plaintext offset `o`):
```
block    = floor(o / B)
part     = floor(block / 2000)
encOff   = (block mod 2000) · 1 MiB          // offset inside the part document
inBlock  = o mod B
```

Part documents: filename `<fileIdHex>.<p>.bin`, mime `application/octet-stream`, caption
`tsp1 <fileIdHex> <p>/<total>`. Telegram sees sizes and timing only — never names or content.

## 6. Record messages (the index)

After every part of a video is uploaded, the uploader posts **one text message** to `ts-index`:
```
tsr1 <base64( nonce(12) ‖ AES-GCM(K_meta, nonce, JSON) ‖ tag )>
JSON = {
  "v":1, "fileId":"<hex>", "name":"Goa trip 2024.mp4", "size":21474836480,
  "mime":"video/mp4", "createdAt":"2026-12-08T…", "uploadedFrom":"win-laptop",
  "blockSize":1048548, "blocksPerPart":2000,
  "parts":[ {"msg":1201,"size":2097152000}, … ]
}
```

Properties:
- **Append-only.** Each video has its own record; machines uploading simultaneously never conflict.
- **Atomic visibility.** A video appears only once its record exists, i.e. after all parts succeeded.
- **List = read `ts-index` history.** Clients cache decrypted records locally and fetch only newer
  messages (`min_id`), so listing is fast even with thousands of videos.
- Rename = edit the record message. Delete = delete the record, then the part messages.
- Ceiling: 4096 chars ≈ 150 parts ≈ 290 GB per single video. `ponytail:` no fallback; add
  "record as document" if a single video ever exceeds that.

## 7. Upload — CLI `put`

```
attic put <file…> [--name N] [--folder F]
```
Name defaults to the file's own name; `--folder "Goa 2024"` stores it as `Goa 2024/<name>`.
`put <directory>` uploads every video inside, keeping the sub-folder structure.
`mv <name|id> <new path>` renames or moves (edits the record).

1. **Preflight** (if `ffprobe` is on PATH): check the container/codecs are browser-playable
   (MP4/MOV/WebM; H.264/HEVC/AV1/VP9; AAC/Opus). If not (e.g. MKV), offer
   `ffmpeg -c copy -movflags +faststart` remux to a temp MP4 (lossless, needs disk space).
   No ffprobe → warn and upload as-is. Faststart is not required for MP4s: range requests reach the
   index at the end.
2. Generate `fileId` (16 random bytes), write resume state (§9).
3. **Pipeline per part** (parts sequential, pieces parallel):
   read block from disk → encrypt → split in two 512 KiB pieces → `saveBigFilePart` on a pool of
   **8 connections × 4 in flight** (32 pieces ≈ 16 MiB of RAM). Pieces may complete in any order.
4. Part finished → `messages.sendMedia` to `ts-data` (`InputFileBig`, `forceFile`) → store returned msg id.
5. All parts done → post the record (§6) → delete resume state.
6. Progress: MB/s, ETA, part n/total, one line refreshed in place.

Memory stays constant regardless of video size; no temp files (except optional remux).

## 8. Download and streaming

### 8.1 CLI `get`
`attic get <name|id> [dest]` — **2 connections × 4 in flight** (measured 2026-12-09 under the free-account throttle: 2×4 and 1×8 ran 3.65 MiB/s with 0 timeouts; 4×4 2.81 with 49, 8×2 2.32 with 29), each request = one encrypted
block → decrypt → positional write into `dest.part`. Done-blocks bitmap enables resume; rename on
completion. Connections go to the **DC that holds the file** (exported auth), not the home DC.

### 8.2 Web app
Static PWA on GitHub Pages. All Telegram traffic and decryption happen on the device.

**api_id / api_hash:** injected at deploy time from GitHub Actions secrets, so they never sit in the repo
and viewers never type them. They are visible in the served JS — unavoidable for any web client, and
not account credentials (every Telegram open-source client ships its own).

**First run (owner and viewers alike):** phone → code → 2FA with **their own** Telegram account, then the
vault passphrase; unwrapping verifies it. Option "remember on this device" stores the master key as a
**non-extractable WebCrypto key** in IndexedDB (usable, never readable).

The web app is read-only for everyone, owner included: list, stream, download. All writes are CLI.

**Streaming:**
```
<video src="/v/<fileId>">
      │ Range: bytes=a-b
      ▼
Service Worker ──MessageChannel──▶ Page (holds GramJS connection)
      ▲                              │ blocks for [a,b]: cache hit, or getFile → decrypt
      └──── 206 Partial Content ◀────┘
```
- The GramJS connections live in **dedicated Web Workers** (2–3, one connection each), not the service
  worker (browsers, iOS especially, kill service workers at will) and not the page. M0 finding: on a
  mid-range Android, GramJS's pure-JS transport crypto blocks the thread ~250–280 ms per 1 MiB block,
  capping one thread at ~3 MB/s and stalling the player when it runs on the page. Workers keep the page
  free and spread the crypto over CPU cores; the page hands each worker a MessageChannel port to the
  service worker. Also evaluate a faster AES-IGE implementation for the transport (Telegram's own web
  clients do both).
- **Start-up:** on open, fetch the first and last two blocks in parallel (iPhone files keep their index
  at the end). M0: time to first frame on Android 19 s → 3.6 s.
- Responses: `206`, exact `Content-Range`, `Content-Length`, `Accept-Ranges: bytes`, record's mime.
  Every range is answered with at most 4 MiB (open-ended `bytes=a-` from Chrome included); players ask again.
- **Read-ahead:** after serving block k, prefetch k+1…k+48 (~48 MiB, ≈ 30 s of 1080p) on **2 connections × 4
  in flight**; 16 left half the request slots idle (measured). On a seek, queued read-ahead outside the new
  window is dropped.
- **Cache:** in-memory LRU of 128 blocks (128 MiB) so small rewinds are instant.
  `ponytail:` no persistent cache; add Cache API storage if rewatching is common.

**Download (browser):** one path for every browser: a hidden iframe navigates to `/v/<fileId>?download=<name>`;
the service worker answers with a streamed `Content-Disposition: attachment` response, pulling 4 MiB at a time
from the page (same scheduler as playback, so 2×4 connections). The page must stay open; not resumable.
(`<a download>` is not routed through the service worker in Chrome, hence the iframe.) iPhone: stream only;
full 20 GB downloads to iOS are not a goal: use the CLI on a laptop.

**Android TV:** deferred. M0 showed no browser on the projector can both play HEVC and run MTProto fast
enough. Requirements and measurements: [tv-requirements.md](tv-requirements.md).

## 9. Reliability

| Situation | Handling |
|---|---|
| Network drop / laptop sleep during `put` | Retry with backoff forever; resume state survives restarts. |
| Resume | State file `~/.config/attic/uploads/<fileId>.json` (Windows: `%APPDATA%`): source path, size, mtime, fileId, per-part Telegram upload id, **done-block bitmap**, finished part msg ids. Resumes only if size+mtime match; otherwise start fresh with a new fileId. |
| Half-uploaded block | Tracked per **block**, not per piece: both 512 KiB halves of a block must come from the same encryption (random nonce). A block with one half done is re-encrypted and re-sent whole. |
| Telegram expired unfinished pieces | `FILE_PART_X_MISSING` on `sendMedia` → re-upload that part's blocks. |
| `FLOOD_WAIT_N` / `FLOOD_PREMIUM_WAIT_N` | Sleep N seconds, continue. Logged. GramJS's own flood sleep is off (`floodSleepThreshold: 0`): it made our 20 s limit re-send requests still waiting. This is how the free-account throttle shows up. |
| `FILE_REFERENCE_EXPIRED` on download | Re-fetch the part message to get a fresh reference, retry. |
| Corrupted / tampered block | GCM tag fails → re-fetch once → if still bad, hard error naming the part/block. |
| Crash after parts, before record | Orphan parts; `gc` deletes parts whose fileId has no record **and** are older than 48 h (never touches another machine's in-progress upload). |
| Integrity check | `verify <name>` downloads every block and checks tags without writing to disk. |
| Session revoked | Clear error → `attic login`. |

Several machines may run `put` at the same time; they share nothing but the channels.

## 10. Security model

| Threat | Mitigation |
|---|---|
| Telegram (or a breach of it) reads data | Content, names, metadata encrypted; Telegram sees sizes/timing only. |
| Account takeover | Attacker gets ciphertext; still needs the passphrase. Enable Telegram 2FA. |
| Session file stolen from a laptop | `session` is full account access: stored `0600`; revoke via Telegram → Settings → Devices. |
| Malicious script in the web app | No third-party scripts, strict CSP (`default-src 'self'; connect-src wss://*.web.telegram.org`), deploy only from the user's own repo. |
| Wrong passphrase | Key check rejects before any decryption. |
| Weak passphrase | Minimum length enforced on `init`; PBKDF2 600k slows guessing. |
| Lost passphrase | Unrecoverable by design. Documented on `init`. |
| Viewer tries to delete / upload / edit | Impossible: subscribers have no post/edit/delete rights; Telegram enforces it. |
| Viewer leaks the passphrase | Useless without channel membership. `passwd` changes it for future viewers. |
| Removed viewer | Loses channel access instantly (`share rm`). **Limit:** `passwd` re-wraps the same master key, so anyone who ever had the passphrase can still decrypt ciphertext they kept; forwarding is blocked, but what they already downloaded stays with them. Invite links from `share add` expire after 7 days. |
| Session in the browser | `localStorage` = full Telegram account access, readable by any page on the same origin: deploy the web app on an origin of its own (see §8.2). |

## 11. CLI surface

```
attic init                 create channels + vault header, choose passphrase
attic login                log this machine into Telegram
attic put <file…>          upload (resumable)
attic ls                   list videos: name, size, date, short id
attic get <name|id> [dst]  download (resumable)
attic mv <name|id> <path>  rename / move to another folder
attic rm <name|id>         delete record, then parts
attic verify <name|id>     check every block
attic gc                   remove orphan parts older than 48 h
attic share add|rm|ls      add/remove read-only viewers (both channels)
attic passwd               change the vault passphrase (re-wraps master key only)
```
Global flags: `--conns N --inflight K` (defaults per §2, for tuning per machine); `--vault V` (default `ts`, or
`$TS_VAULT`) picks channels `V-index`/`V-data`, so a throwaway test vault (`--vault ts-test`) never touches the real one.
Hidden test flag: `put --bpp N` (blocks per part) exercises multi-part uploads with small files.
Config: `~/.config/attic/` (Windows `%APPDATA%\attic\`): `config.json` (api_id, api_hash),
`session` (0600), `uploads/`. Passphrase prompted each run, or `TS_PASSPHRASE` env.

## 12. Testing

- The repo ships without tests (removed before publishing). `core/vectors.json` stays: it is the format
  contract (known key + nonce → known bytes). Any reimplementation, or a change to `core/`, must reproduce it.
- Before every release: on a scratch vault (`--vault ts-test`), `put` a multi-part file (`--bpp 4`) → `ls`
  → `mv` → `verify` → `get` → SHA-256 equal → browser download → SHA-256 equal → `rm` → `gc`.
- Device checks (manual, per release): stream + seek on iPhone Safari and Android Chrome.

## 13. Milestones (riskiest first)

| | Scope | Exit criterion |
|---|---|---|
| **M0 Spike** | Browser: GramJS login + service-worker streaming of one encrypted test file. | Plays and seeks on **iPhone Safari, Android Chrome, Android TV**. If iOS/TV fails, redesign §8.2 before going on. |
| M1 Core | `core/` format + tests + test vectors. | All tests pass. |
| M2 CLI | init, login, put (resume), ls, get (resume). | 20 GB round-trip, SHA-256 equal; kill-and-resume works mid-upload. |
| M3 Web | list + stream with read-ahead/cache. | 1080p plays without buffering on all three devices. |
| M4 Finish | browser download, mv, rm, verify, gc, share, passwd, Actions release + Pages deploy. | Fresh Windows/Linux machine: download release binary → upload works. |

## 14. Open questions

| # | Question | How to resolve |
|---|---|---|
| Q1 | Why did the 2 GB download drop to 4.9 MB/s? Telegram silent throttle vs home network. | Rerun bench with progress ticker at home: fast-then-slow = throttle (→ Premium month when bulk-downloading); uneven = network. |
| Q2 | Windows laptop throughput (old Wi-Fi card?). | Run bench there; set `--conns/--inflight` if different. |
| Q3 | GramJS speed in a browser (WebSocket) vs Node. | Measure in M0. |
| Q4 | Android TV browser with working service workers. | M0. |
| Q5 | iOS Safari service-worker range behaviour for large videos. | M0. |
