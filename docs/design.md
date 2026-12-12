# Attic — Design Spec

Status: implemented. This document describes the code as of 2026-12-11.

## 1. Goal

Store personal photos and videos (videos often ~20 GB each) in Telegram, encrypted, and get each back as **one file**:
upload from any laptop (Windows, Linux, macOS), stream or download from any browser (iPhone, Android,
Android TV, laptops). No server, no native app, no paid storage.

**In v1:** original filenames, and folders as `/`-separated paths in the name (`Goa 2024/day1.mp4`);
the web app and `ls` show them as a folder tree.

**In v1:** sharing with up to ~5 people (§4.1): they can stream and download **everything**; only the
owner uploads, moves, renames or deletes.

**Never:** uploading from the browser (laptops only, via CLI); per-folder permissions; other uploaders;
thumbnails/previews; search.

**Not done** (planned earlier, not in the code):
- Local cache of decrypted index records (fetching only newer messages); every listing reads the whole index.
- Persistent browser block cache; the cache is in memory only.

## 2. Measured constraints (benchmark 2026-12-08, 100 Mbps line, free account)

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
  web/     static web app: login, list, stream, view photos, download   → Cloudflare Pages
  docs/
```

- Telegram client: **GramJS** in both CLI (Node/Bun) and browser (WebSocket transport).
- `core/` is the only place the format exists. CLI and web import it; they can never disagree.
- Releases: GitHub Actions on tag → `bun build --compile` for windows-x64, linux-x64, darwin-arm64/x64 →
  GitHub Release assets. Cloudflare Pages builds `web/` on every push to main.

## 4. Telegram layout

Two private channels, created by `attic init`:

| Channel | Contents |
|---|---|
| `ts-data` | Encrypted part documents only |
| `ts-index` | Pinned **vault header** + one **record message** per file |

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
  header — no file is re-encrypted. Used after removing a viewer, or if the passphrase leaks.
- From the master key, HKDF-SHA256 derives:
  - `K_meta` (info `"ts meta"`) — encrypts records.
  - `K_file` = HKDF(master, info `"ts file" ‖ fileId`) — encrypts one file's blocks.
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
The plaintext file is cut into blocks of **B = 1 048 548 bytes** (1 MiB − 28). Each block is encrypted:

```
encBlock = nonce(12, random) ‖ AES-256-GCM(K_file, nonce, plaintext, aad) ‖ tag(16)   = exactly 1 MiB
aad      = fileId(16) ‖ partIndex(u32 BE) ‖ blockIndexInPart(u32 BE)
```

Why these numbers:
- Encrypted block = exactly **1 MiB = one `getFile` request**, aligned on a 1 MiB boundary. Seeking costs
  one request per block, never two.
- One encrypted block = exactly **two 512 KiB upload pieces**.
- Random nonce per block (not counter-derived) so a resumed upload can never reuse a nonce with different
  data. 2^32 blocks per key is far beyond any file.
- AAD binds each block to its position: blocks cannot be swapped, reordered or moved between files
  without detection.
- Only the final block of a file is shorter (`plainLen + 28`).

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

After every part of a file is uploaded, the uploader posts **one text message** to `ts-index`:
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
- **Append-only.** Each file has its own record; machines uploading simultaneously never conflict.
- **Atomic visibility.** A file appears only once its record exists, i.e. after all parts succeeded.
- **List = read `ts-index` history.** There is no local cache. The CLI reads and decrypts the whole
  index on every command; the web app does it once per page load. Records with the same fileId are
  shown once. Fine for the expected size; add a cache if listing ever gets slow.
- Rename = edit the record message. Delete = delete the record, then the part messages.
- Ceiling: 4096 chars ≈ 80 parts ≈ 160 GB per single file (a little less with long names). `put`
  checks this before uploading anything. `ponytail:` no fallback; add "record as document" if a
  single file ever exceeds that.

## 7. Upload — CLI `put`

```
attic put <file…> [--name N] [--folder F]
```
Name defaults to the file's own name; `--folder "Goa 2024"` stores it as `Goa 2024/<name>`.
`put <directory>` uploads every photo and video inside (picked by file extension), stored as
`[<folder>/]<directory name>/<relative path>`. A name already in the vault is skipped.
`mv <name|id> <new path>` renames or moves (edits the record).

1. **Extension check:** the mime type comes from the extension. VOB, MPG, AVI, MKV, WMV, MTS, 3GP and FLV
   are first converted to H.264/AAC MP4 with the user's own ffmpeg: progressive 8-bit H.264 is remuxed
   (`-c:v copy`); otherwise the GPU encoder (VideoToolbox; NVENC, QSV, AMF on Windows), then libx264 CRF 18,
   deinterlaced when needed,
   cached in `<config>/converted/` until the upload finishes; a DVD's `VTS_xx_N.VOB` files become one MP4.
   No ffmpeg: those files are skipped. HEIC is uploaded as is, with a warning.
2. Generate `fileId` (16 random bytes), write resume state (§9).
3. **Pipeline:** all blocks still to send, across all parts, go into one queue served by
   **8 connections × 4 in flight** (32 workers). Each worker reads a block from disk → encrypts it →
   sends its two 512 KiB pieces with `saveBigFilePart`. Blocks may complete in any order.
4. Part's last block done → `messages.sendMedia` to `ts-data` (`InputFileBig`, `forceFile`) → store
   returned msg id. This runs while other parts' blocks are still uploading.
5. All parts posted → check they still exist in `ts-data` (re-upload any that vanished) → post the
   record (§6) → delete resume state.
6. Progress: percent, MiB done/total, MB/s, ETA, one line refreshed in place.

Memory stays constant regardless of file size: at most 32 blocks in flight, each holding 1 MiB of
plaintext and 1 MiB of ciphertext, so about 64 MiB of block buffers (plus GramJS's copy of each piece
being sent). No temp files.

## 8. Download and streaming

### 8.1 CLI `get`
`attic get <name|id> [dest]` — **2 connections × 4 in flight** (measured 2026-12-09 under the free-account throttle: 2×4 and 1×8 ran 3.65 MiB/s with 0 timeouts; 4×4 2.81 with 49, 8×2 2.32 with 29), each request = one encrypted
block → decrypt → positional write into `dest.part`. A done-blocks bitmap in
`<config>/downloads/<fileId>.json`, saved about once a second after an fsync, enables resume; rename on
completion. Connections go to the **DC that holds the file** (exported auth), not the home DC.

### 8.2 Web app
Static web app on Cloudflare Pages, on an origin of its own (`*.pages.dev`). All Telegram traffic and decryption happen on the device. The vault
is `ts` unless the URL has `?vault=V`.

**api_id / api_hash:** injected at build time from the GitHub Actions secrets `VITE_API_ID` and `VITE_API_HASH`, so they never sit in the repo
and viewers never type them. They are visible in the served JS — unavoidable for any web client, and
not account credentials (every Telegram open-source client ships its own).

**First run (owner and viewers alike):** phone → code → 2FA with **their own** Telegram account, then the
vault passphrase; unwrapping verifies it. Option "keep me unlocked on this device" stores the master key, imported as a
**non-extractable WebCrypto HKDF key**, in IndexedDB (usable, never readable).

The web app is read-only for everyone, owner included: list, stream, view photos, download. All writes are CLI.

**Streaming:**
```
<video src="./v/<fileId>.<ext>">
      │ Range: bytes=a-b
      ▼
Service Worker ──postMessage + MessageChannel port──▶ Page (scheduler, block cache)
      ▲                                                 │ missing blocks: postMessage job
      │                                                 ▼
      │                                     2 Web Workers (one GramJS connection each):
      │                                     getFile → decrypt → plaintext back to the page
      └──────── 206 Partial Content ◀── page answers on the port
```
- The GramJS connections for blocks live in **2 dedicated Web Workers**, one connection each, not the
  service worker (browsers, iOS especially, kill service workers at will) and not the page. M0 finding:
  on a mid-range Android, GramJS's pure-JS transport crypto blocks the thread ~250–280 ms per 1 MiB
  block, capping one thread at ~3 MB/s and stalling the player when it runs on the page. Workers keep
  the page free and spread the crypto over CPU cores. The page keeps one GramJS connection of its own
  for login, the index and part locations.
- **Message path:** the service worker posts `{url, range}` to the page with a fresh MessageChannel port.
  The page finds the blocks (cache, or a job posted to the least busy worker), joins and slices them,
  and replies on the port. Workers never talk to the service worker.
- **Start-up:** on open, fetch the first and last two blocks in parallel (iPhone files keep their index
  at the end). M0: time to first frame on Android 19 s → 3.6 s.
- Responses: `206`, exact `Content-Range`, `Content-Length`, `Accept-Ranges: bytes`, the record's mime
  (`application/octet-stream` unless it is `video/*` or `image/*`), plus `X-Content-Type-Options: nosniff`
  and `Content-Security-Policy: sandbox` added by the service worker.
  Every range is answered with at most 4 MiB (open-ended `bytes=a-` from Chrome included); players ask again.
- **Read-ahead:** when a request spans more than one block, the next 48 blocks after it (~48 MiB,
  ≈ 30 s of 1080p) are queued at low priority on **2 workers × 4 in flight**; 16 left half the request
  slots idle (measured). On a seek, queued read-ahead outside the new window is dropped.
- **Cache:** in-memory LRU of 128 blocks (128 MiB) so small rewinds are instant. Cleared when another
  file is opened. `ponytail:` no persistent cache; add Cache API storage if rewatching is common.

**Photos:** not streamed. The page fetches all of the photo's blocks through the same scheduler, joins
them into a `Blob` with the record's mime and shows it in an `<img>` via a `blob:` URL. A format the
browser cannot decode shows a "save it to this device" message.

**Download (browser):** one path for every browser: a hidden iframe navigates to `/v/<fileId>?download=<name>`;
the service worker answers with a streamed `Content-Disposition: attachment` response, pulling 4 MiB at a time
from the page (same scheduler as playback, so 2 workers × 4 in flight). The page must stay open; it
pings the service worker every 10 s while a download runs so the browser does not stop it. Not resumable.
(`<a download>` is not routed through the service worker in Chrome, hence the iframe.) iPhone: stream only;
full 20 GB downloads to iOS are not a goal: use the CLI on a laptop.

**Android TV:** deferred. M0 showed no browser on the tested TV can both play HEVC and run MTProto fast
enough. Requirements and measurements: [tv-requirements.md](tv-requirements.md).

## 9. Reliability

| Situation | Handling |
|---|---|
| Network drop / laptop sleep during `put` | Retry with backoff forever; resume state survives restarts. |
| Resume | State file `<config>/uploads/<fileId>.json`: vault, source path, size, mtime, stored name, fileId, per-part Telegram upload id, **done-block bitmap**, finished part msg ids. Resumes only if size, mtime and name match; otherwise start fresh with a new fileId. A lock file stops two processes uploading the same file. |
| Half-uploaded block | Tracked per **block**, not per piece: both 512 KiB halves of a block must come from the same encryption (random nonce). A block with one half done is re-encrypted and re-sent whole. |
| Telegram expired unfinished pieces | `FILE_PART_X_MISSING` on `sendMedia` → re-upload that part's blocks. |
| `FLOOD_WAIT_N` / `FLOOD_PREMIUM_WAIT_N` | Sleep N seconds, continue. Logged. GramJS's own flood sleep is off (`floodSleepThreshold: 0`): it made our 20 s limit re-send requests still waiting. This is how the free-account throttle shows up. |
| `FILE_REFERENCE_*` on download | Re-fetch the part messages to get fresh references, retry (up to 3 times). |
| Corrupted / tampered block | GCM tag fails → re-fetch once → if still bad, hard error naming the part/block. |
| Crash after parts, before record | Orphan parts; `gc` deletes part messages that no record and no local upload state uses **and** that are older than 48 h (never touches another machine's in-progress upload). It refuses to run if any index message cannot be decrypted, and asks before deleting. |
| Integrity check | `verify <name>` downloads every block and checks tags without writing to disk. |
| Session revoked | Clear error → `attic login`. |

Several machines may run `put` at the same time; they share nothing but the channels.

## 10. Security model

| Threat | Mitigation |
|---|---|
| Telegram (or a breach of it) reads data | Content, names, metadata encrypted; Telegram sees sizes/timing only. |
| Account takeover | Attacker gets ciphertext; still needs the passphrase. Enable Telegram 2FA. |
| Session file stolen from a laptop | `session` is full account access: stored `0600`; revoke via Telegram → Settings → Devices. |
| Malicious script in the web app | No third-party scripts, strict CSP set as a `<meta>` tag at build time (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' wss://*.web.telegram.org; media-src 'self'; worker-src 'self'; frame-src 'self'`), deploy only from the user's own repo. Decrypted files are served with `Content-Security-Policy: sandbox` and `nosniff`. |
| Wrong passphrase | Key check rejects before any decryption. |
| Weak passphrase | Minimum 12 characters, enforced on `init` and `passwd`; PBKDF2 600k slows guessing. |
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
attic ls                   list photos and videos: short id, size, date, name
attic get <name|id> [dst]  download (resumable)
attic mv <name|id> <path>  rename / move to another folder
attic rm <name|id>         delete record, then parts (asks first)
attic verify <name|id>     check every block
attic gc                   remove orphan parts older than 48 h (asks first)
attic share add|rm|ls      add/remove read-only viewers (both channels)
attic passwd               change the vault passphrase (re-wraps master key only)
```
Global flags: `--conns N --inflight K` (defaults `put` 8×4, `get`/`verify` 2×4; for tuning per machine);
`--vault V` (default `ts`, or `$TS_VAULT`) picks channels `V-index`/`V-data`, so a throwaway test vault
(`--vault ts-test`) never touches the real one. `--yes` / `-y` skips the confirmation of `rm` and `gc`.
Hidden test flag: `put --bpp N` (blocks per part) exercises multi-part uploads with small files.
Config: `~/.config/attic/` (or `$XDG_CONFIG_HOME/attic/`; Windows `%APPDATA%\attic\`), all files 0600:
`config.json` (api_id, api_hash), `session`, `<vault>-header.txt` (backup of the pinned header, written by
`init` and `passwd`), `uploads/` (upload resume state), `downloads/` (download resume state).
Passphrase prompted each run, or `TS_PASSPHRASE` env; `passwd` reads the new one from `TS_NEW_PASSPHRASE`.

## 12. Testing

- The repo ships without tests (removed before publishing). `core/vectors.json` stays: it is the format
  contract (known key + nonce → known bytes). Any reimplementation, or a change to `core/`, must reproduce it.
- Before every release: on a scratch vault (`--vault ts-test`), `put` a multi-part file (`--bpp 4`) → `ls`
  → `mv` → `verify` → `get` → SHA-256 equal → browser download → SHA-256 equal → `rm` → `gc`.
- Device checks (manual, per release): stream + seek and open a photo on iPhone Safari and Android Chrome.

## 13. Milestones (riskiest first)

| | Scope | Exit criterion |
|---|---|---|
| **M0 Spike** | Browser: GramJS login + service-worker streaming of one encrypted test file. | Plays and seeks on **iPhone Safari, Android Chrome, Android TV**. If iOS/TV fails, redesign §8.2 before going on. |
| M1 Core | `core/` format + test vectors (`core/vectors.json`). | Output matches the vectors. |
| M2 CLI | init, login, put (resume), ls, get (resume). | 20 GB round-trip, SHA-256 equal; kill-and-resume works mid-upload. |
| M3 Web | list + stream with read-ahead/cache. | 1080p plays without buffering on all three devices. |
| M4 Finish | browser download, mv, rm, verify, gc, share, passwd, Actions release + Cloudflare Pages deploy. | Fresh Windows/Linux machine: download release binary → upload works. |

## 14. Open questions

| # | Question | How to resolve |
|---|---|---|
| Q1 | Why did the 2 GB download drop to 4.9 MB/s? Telegram silent throttle vs local network. | Rerun bench with a progress ticker: fast-then-slow = throttle (→ Premium month when bulk-downloading); uneven = network. |
| Q2 | Windows throughput. | Run bench there; set `--conns/--inflight` if different. |
| Q3 | GramJS speed in a browser (WebSocket) vs Node. | Measure in M0. |
| Q4 | Android TV browser with working service workers. | M0. |
| Q5 | iOS Safari service-worker range behaviour for large videos. | M0. |
