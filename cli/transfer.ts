import { Api, utils, type TelegramClient } from "telegram";
import bigInt from "big-integer";
import { generateRandomLong } from "telegram/Helpers.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open, rename } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  ENC_BLOCK, PIECE, PLAIN_BLOCK, BLOCKS_PER_PART, blockCount, blockPos, encodeRecord, encryptBlock,
  partBlocks, partCaption, partCount, partFileName, partSize, pieceCount, plainBlockLen, randomBytes, baseName,
  type Keys, type PartRef, type FileRecord,
} from "@attic/core";
import { CONFIG_DIR, UPLOADS, errText, log, retry, runPool, writePrivate, type Pool, type Vault } from "./tg.ts";
import { fetchEncBlock, partLocations, readBlock, retry as coreRetry, type PartLoc } from "@attic/core/telegram.ts";

const MiB = 1048576;

const MIME: Record<string, string> = {
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/mp4", webm: "video/webm",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic", heif: "image/heif",
};
const PLAYABLE = new Set(["mp4", "m4v", "mov", "webm", "jpg", "jpeg", "png", "gif", "webp"]);
const ext = (p: string) => p.slice(p.lastIndexOf(".") + 1).toLowerCase();
const CONVERT = new Set(["mkv", "avi", "mts", "m2ts", "3gp", "vob", "mpg", "mpeg", "wmv", "flv"]);
export const needsMp4 = (p: string) => CONVERT.has(ext(p));
export const isMedia = (p: string) => ext(p) in MIME || needsMp4(p);
export const mp4Name = (name: string) => name.replace(/\.[^./]+$/, "") + ".mp4";

async function run(cmd: string[], onLine: (key: string, info: Record<string, string>) => void = () => {}) {
  let p;
  try {
    p = Bun.spawn(cmd, { stdio: ["ignore", "pipe", "inherit"] });
  } catch {
    throw new Error("ffmpeg is not installed (see the README)");
  }
  const info: Record<string, string> = {};
  let rest = "";
  for await (const chunk of p.stdout.pipeThrough(new TextDecoderStream())) {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    for (const l of lines) {
      const [k, v] = l.split("=");
      info[k] = v;
      onLine(k, info);
    }
  }
  return { code: await p.exited, info };
}

export async function toMp4(srcs: string[]): Promise<string> {
  const dir = join(CONFIG_DIR, "converted");
  const stamps = srcs.map((f) => {
    const { size, mtimeMs } = statSync(f);
    return [resolve(f), size, mtimeMs];
  });
  const id = createHash("sha256").update(JSON.stringify(stamps)).digest("hex").slice(0, 16);
  const out = join(dir, `${id}.mp4`), tmp = join(dir, `${id}.tmp.mp4`);
  if (existsSync(out)) return out;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const input = srcs.length > 1 ? `concat:${srcs.join("|")}` : srcs[0];
  const { info: { codec_name: codec, pix_fmt: pix, field_order: field, duration } } = await run(["ffprobe", "-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=codec_name,pix_fmt,field_order:format=duration", "-of", "default=nw=1", input]);
  const encode = (args: string[], pixFmt = "nv12") => ["-vf", "yadif=deint=interlaced", ...args, "-pix_fmt", pixFmt];
  const ways: [string, string[]][] = [
    ...(codec === "h264" && pix === "yuv420p" && /^(progressive|unknown|)$/.test(field ?? "") ? [["copying the picture", ["-c:v", "copy"]] as [string, string[]]] : []),
    ...(process.platform === "darwin" ? [["Mac graphics chip", encode(["-c:v", "h264_videotoolbox", "-q:v", "70"])] as [string, string[]]] : []),
    ...(process.platform === "win32" ? [
      ["NVIDIA graphics chip", encode(["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "21", "-b:v", "0"])],
      ["Intel graphics chip", encode(["-c:v", "h264_qsv", "-global_quality", "21"])],
      ["AMD graphics chip", encode(["-c:v", "h264_amf", "-quality", "quality", "-rc", "cqp", "-qp_i", "20", "-qp_p", "22"])],
    ] as [string, string[]][] : []),
    ["processor", encode(["-c:v", "libx264", "-crf", "18", "-preset", "medium"], "yuv420p")],
  ];
  for (const [how, video] of ways) {
    const label = `converting ${baseName(srcs[0])} to mp4 (${how})`;
    process.stdout.write(`\r\x1b[K${label}`);
    const { code } = await run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-y", "-i", input,
      "-map", "0:v:0", "-map", "0:a:0?", ...video, "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-map_metadata", "0", tmp], (key, info) => {
      if (key !== "progress") return;
      const pct = Math.min(100, Number(info.out_time_us) / 1e4 / Number(duration) || 0);
      process.stdout.write(`\r\x1b[K${`${label}  ${pct.toFixed(0)}%  ${info.speed ?? ""}`.slice(0, (process.stdout.columns || 200) - 1)}`);
    });
    process.stdout.write("\n");
    if (code === 0) break;
    if (how === "processor") throw new Error("ffmpeg could not convert it");
  }
  await rename(tmp, out);
  return out;
}

const bits = {
  from: (b64: string, n: number) => {
    const m = new Uint8Array(Math.ceil(n / 8));
    if (b64) m.set(Uint8Array.fromBase64(b64));
    return m;
  },
  has: (m: Uint8Array, i: number) => (m[i >> 3] >> (i & 7)) & 1,
  set: (m: Uint8Array, i: number) => { m[i >> 3] |= 1 << (i & 7); },
};

function saver(write: () => void) {
  let last = 0;
  const now = () => {
    last = Date.now();
    write();
  };
  const onInt = () => {
    now();
    process.stdout.write("\nstopped; run the same command again to resume\n");
    process.exit(130);
  };
  process.on("SIGINT", onInt);
  return {
    maybe: () => { if (Date.now() - last > 1000) now(); },
    now,
    stop: () => process.off("SIGINT", onInt),
  };
}

let retries = 0, why = "", redraw = () => {};
const quiet = (s: string) => { retries++; why = s; redraw(); };

function progress(total: number) {
  const t0 = performance.now();
  let done = 0, moved = 0, last = 0, note = "";
  const draw = () => {
    const s = (performance.now() - t0) / 1000, rate = moved / MiB / Math.max(s, 0.001);
    const eta = rate > 0 ? Math.round((total - done) / MiB / rate) : 0;
    const line = `${((done / total) * 100).toFixed(1)}%  ${(done / MiB).toFixed(0)}/${(total / MiB).toFixed(0)} MiB` +
      `  ${rate.toFixed(2)} MB/s  ETA ${Math.floor(eta / 60)}m${String(eta % 60).padStart(2, "0")}s` +
      (retries ? `  (${retries} retried, last: ${why})` : "") + `  ${note}`;
    process.stdout.write(`\r\x1b[K${line.slice(0, (process.stdout.columns || 200) - 1)}`);
  };
  redraw = draw;
  return {
    set: (n: number, label?: string) => { done = n; if (label !== undefined) note = label; draw(); },
    add: (n: number) => { done += n; moved += n; if (performance.now() - last > 500) { last = performance.now(); draw(); } },
    end: () => { draw(); process.stdout.write("\n"); },
  };
}

function lock(path: string): () => void {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(path, String(process.pid), { flag: "wx" });
  } catch {
    const pid = Number(readFileSync(path, "utf8"));
    if (pid !== process.pid && alive(pid)) throw new Error(`this file is already being uploaded (process ${pid})`);
    writeFileSync(path, String(process.pid));
  }
  return () => rmSync(path, { force: true });
}

async function readExact(fh: Awaited<ReturnType<typeof open>>, buf: Uint8Array, pos: number) {
  const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
  if (bytesRead !== buf.length) throw new Error("source file changed while uploading");
}

type OpenPart = { tgId: string; done: string };
type UpState = {
  vault: string; path: string; size: number; mtime: number; name: string; fileId: string; bpp: number; createdAt: string;
  sent: Record<number, PartRef>;
  open: Record<number, OpenPart>;
};

export function uploadStates(): [string, UpState][] {
  if (!existsSync(UPLOADS)) return [];
  return readdirSync(UPLOADS).filter((f) => f.endsWith(".json")).flatMap((f): [string, UpState][] => {
    try { return [[join(UPLOADS, f), JSON.parse(readFileSync(join(UPLOADS, f), "utf8"))]]; } catch { return []; }
  });
}

function upState(vault: string, path: string, name: string, bpp: number): UpState {
  const { size, mtimeMs: mtime } = statSync(path);
  for (const [file, s] of uploadStates()) {
    if (s.vault !== vault || s.path !== path) continue;
    if (s.size === size && s.mtime === mtime && s.name === name && s.sent) return s;
    rmSync(file);
  }
  return {
    vault, path, size, mtime, name, fileId: randomBytes(16).toHex(), bpp, createdAt: new Date().toISOString(),
    sent: {}, open: {},
  };
}

export async function putFile(pool: Pool, v: Vault, keys: Keys, src: string, name: string, o: { inflight: number; bpp?: number }) {
  const path = resolve(src);
  if (!PLAYABLE.has(ext(path))) log(`warning: ${name}: .${ext(path)} may not open in every browser; uploading anyway`);
  const s = upState(v.name, path, name, o.bpp ?? BLOCKS_PER_PART);
  const { size, bpp } = s, fileId = Uint8Array.fromHex(s.fileId), key = await keys.file(fileId);
  const total = partCount(size, bpp);
  const record = (parts: PartRef[]): FileRecord => ({
    v: 1, fileId: s.fileId, name, size, mime: MIME[ext(path)] ?? "application/octet-stream", createdAt: s.createdAt,
    uploadedFrom: hostname(), blockSize: PLAIN_BLOCK, blocksPerPart: bpp, parts,
  });
  await encodeRecord(keys.meta, record(Array.from({ length: total }, (_, p) => ({ msg: 2 ** 31 - 1, size: partSize(size, p, bpp) }))));

  const stateFile = join(UPLOADS, `${s.fileId}.json`);
  const unlock = lock(stateFile + ".lock");
  const save = saver(() => writePrivate(stateFile, JSON.stringify(s)));
  save.now();
  const nSent = () => Object.keys(s.sent).length;
  const fh = await open(path, "r");
  const prog = progress(size);
  if (nSent() || Object.keys(s.open).length) log(`${name}: resuming (${nSent()}/${total} parts already posted)`);

  const maps = new Map<number, Uint8Array>();
  const bitmap = (p: number) => {
    let m = maps.get(p);
    if (!m) {
      const part = (s.open[p] ??= { tgId: generateRandomLong().toString(), done: "" });
      maps.set(p, (m = bits.from(part.done, partBlocks(size, p, bpp).count)));
    }
    return m;
  };

  const finishPart = async (p: number) => {
    const encSize = partSize(size, p, bpp);
    try {
      const msg = await sendPart(pool[0], v, s.fileId, p, total, s.open[p].tgId, pieceCount(encSize));
      s.sent[p] = { msg, size: encSize };
    } catch (e) {
      if (!/^FILE_PART_\d+_MISSING$/.test(errText(e))) throw e;
      log(`${name}: Telegram expired unfinished pieces of part ${p + 1}; uploading that part again`);
    }
    delete s.open[p];
    maps.delete(p);
    save.now();
  };

  try {
    for (;;) {
      while (nSent() < total) {
        const todo: [number, number][] = [], left = new Map<number, number>();
        let bytes = 0;
        for (let p = 0; p < total; p++) {
          const { first, count } = partBlocks(size, p, bpp);
          if (s.sent[p]) { bytes += Math.min(count * PLAIN_BLOCK, size - first * PLAIN_BLOCK); continue; }
          const m = bitmap(p);
          let n = 0;
          for (let i = 0; i < count; i++) {
            if (bits.has(m, i)) bytes += plainBlockLen(size, first + i);
            else { todo.push([p, i]); n++; }
          }
          left.set(p, n);
        }
        prog.set(bytes, `${name}  ${total} part(s)`);

        let failure: unknown;
        const sends: Promise<void>[] = [];
        const finish = (p: number) => sends.push(finishPart(p).catch((e) => { failure ??= e; }));
        for (const [p, n] of left) if (n === 0) finish(p);

        await runPool(pool, o.inflight, todo, async (c, [p, i]) => {
          if (failure) throw failure;
          const { first } = partBlocks(size, p, bpp), pieces = pieceCount(partSize(size, p, bpp));
          const m = bitmap(p), part = s.open[p];
          const plain = new Uint8Array(plainBlockLen(size, first + i));
          await readExact(fh, plain, (first + i) * PLAIN_BLOCK);
          const enc = await encryptBlock(key, fileId, p, i, plain);
          for (let h = 0; h * PIECE < enc.length; h++) {
            const piece = Buffer.from(enc.buffer, enc.byteOffset + h * PIECE, Math.min(PIECE, enc.length - h * PIECE));
            await coreRetry(`part ${p + 1} block ${i}`, async () => {
              const ok = await c.invoke(new Api.upload.SaveBigFilePart({
                fileId: bigInt(part.tgId), filePart: i * (ENC_BLOCK / PIECE) + h, fileTotalParts: pieces, bytes: piece,
              }));
              if (!ok) throw new Error("saveBigFilePart refused");
            }, 60_000, quiet);
          }
          bits.set(m, i);
          part.done = m.toBase64();
          save.maybe();
          prog.add(plain.length);
          const n = left.get(p)! - 1;
          left.set(p, n);
          if (n === 0) finish(p);
        });
        await Promise.all(sends);
        if (failure) throw failure;
      }
      const posted = await retry("part check", () => pool[0].getMessages(v.data, { ids: Array.from({ length: total }, (_, p) => s.sent[p].msg) }));
      const missing = posted.flatMap((m, p) => (m?.media as Api.MessageMediaDocument | undefined)?.document ? [] : [p]);
      if (!missing.length) break;
      log(`${name}: part(s) ${missing.map((p) => p + 1).join(", ")} vanished from the data channel; uploading them again`);
      for (const p of missing) delete s.sent[p];
      save.now();
    }
    prog.end();

    const text = await encodeRecord(keys.meta, record(Array.from({ length: total }, (_, p) => s.sent[p])));
    await retry("record", () => pool[0].sendMessage(v.index, { message: text }));
    save.stop();
    rmSync(stateFile);
    log(`uploaded ${name} (${s.fileId.slice(0, 8)})`);
  } catch (e) {
    save.now();
    throw e;
  } finally {
    save.stop();
    unlock();
    await fh.close();
  }
}

async function sendPart(client: TelegramClient, v: Vault, fid: string, p: number, total: number, tgId: string, pieces: number) {
  const caption = partCaption(fid, p, total), fileName = partFileName(fid, p);
  const randomId = generateRandomLong();
  try {
    const r = await retry(`part ${p + 1} send`, () => client.invoke(new Api.messages.SendMedia({
      peer: utils.getInputPeer(v.data),
      media: new Api.InputMediaUploadedDocument({
        file: new Api.InputFileBig({ id: bigInt(tgId), parts: pieces, name: fileName }),
        mimeType: "application/octet-stream",
        attributes: [new Api.DocumentAttributeFilename({ fileName })],
        forceFile: true,
      }),
      message: caption,
      randomId,
    })), 300_000);
    const u = (r as Api.Updates).updates?.find((u) => u instanceof Api.UpdateNewChannelMessage) as Api.UpdateNewChannelMessage | undefined;
    if (!u) throw new Error("sendMedia: no message in Telegram's reply");
    return u.message.id;
  } catch (e) {
    if (errText(e) !== "RANDOM_ID_DUPLICATE") throw e;
    const [m] = await client.getMessages(v.data, { search: caption, limit: 1 });
    if (m?.message !== caption) throw new Error(`part ${p + 1} was sent but its message cannot be found`);
    return m.id;
  }
}

async function readBlocks(pool: Pool, v: Vault, keys: Keys, rec: FileRecord, blocks: number[], inflight: number,
  use: (b: number, plain: Uint8Array) => Promise<void> | void) {
  let locs: PartLoc[] = [];
  let refreshing: Promise<void> | undefined;
  const refresh = () => (refreshing ??= retry("part list", () => partLocations(pool[0], v, rec))
    .then((l) => { locs = l; }).finally(() => { refreshing = undefined; }));
  await refresh();

  const fetchBlock = async (c: TelegramClient, part: number, encOffset: number): Promise<Uint8Array> => {
    for (let tries = 0; ; tries++) {
      try {
        return await fetchEncBlock(c, locs[part], encOffset);
      } catch (e) {
        if (!errText(e).startsWith("FILE_REFERENCE_") || tries >= 3) throw e;
        await refresh();
      }
    }
  };

  const fileId = Uint8Array.fromHex(rec.fileId), key = await keys.file(fileId);
  await runPool(pool, inflight, blocks, async (c, b) => {
    const { part, blockInPart, encOffset } = blockPos(b, rec.blocksPerPart);
    const plain = await readBlock(() => fetchBlock(c, part, encOffset), key, fileId, part, blockInPart, quiet);
    if (plain.length !== plainBlockLen(rec.size, b)) throw new Error(`${rec.name}: block ${b} has the wrong length`);
    await use(b, plain);
  });
}

type DownState = { dest: string; done: string };

function safeFileName(name: string): string {
  const s = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "") || "_";
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s) ? "_" + s : s;
}

export async function getFile(pool: Pool, v: Vault, keys: Keys, rec: FileRecord, destArg: string | undefined, inflight: number) {
  const fileName = safeFileName(baseName(rec.name));
  let dest = resolve(destArg ?? fileName);
  if (existsSync(dest) && statSync(dest).isDirectory()) dest = join(dest, fileName);
  if (existsSync(dest)) throw new Error(`${dest} already exists`);
  const tmp = dest + ".part", stateFile = join(CONFIG_DIR, "downloads", `${rec.fileId}.json`);

  const n = blockCount(rec.size);
  let s: DownState = { dest, done: "" };
  if (existsSync(stateFile) && existsSync(tmp)) {
    const old: DownState = JSON.parse(readFileSync(stateFile, "utf8"));
    if (old.dest === dest) s = old;
  }
  const done = bits.from(s.done, n);
  const save = saver(() => writePrivate(stateFile, JSON.stringify(s)));

  const fh = await open(tmp, existsSync(tmp) ? "r+" : "w+");
  await fh.truncate(rec.size);
  const todo = [...Array(n).keys()].filter((b) => !bits.has(done, b));
  let synced = 0;
  const prog = progress(rec.size);
  prog.set(rec.size - todo.reduce((t, b) => t + plainBlockLen(rec.size, b), 0), rec.name);

  try {
    await readBlocks(pool, v, keys, rec, todo, inflight, async (b, plain) => {
      const { bytesWritten } = await fh.write(plain, 0, plain.length, b * PLAIN_BLOCK);
      if (bytesWritten !== plain.length) throw new Error(`short write to ${tmp}`);
      bits.set(done, b);
      prog.add(plain.length);
      if (Date.now() - synced > 1000) {
        synced = Date.now();
        const snap = done.toBase64();
        await fh.datasync();
        s.done = snap;
        save.now();
      }
    });
    prog.end();
    await fh.close();
    await rename(tmp, dest);
    save.stop();
    rmSync(stateFile, { force: true });
    log(`saved ${dest}`);
  } catch (e) {
    save.now();
    throw e;
  } finally {
    save.stop();
    await fh.close().catch(() => {});
  }
}

export async function verifyFile(pool: Pool, v: Vault, keys: Keys, rec: FileRecord, inflight: number) {
  const prog = progress(rec.size);
  prog.set(0, `verify ${rec.name}`);
  await readBlocks(pool, v, keys, rec, [...Array(blockCount(rec.size)).keys()], inflight, (_, plain) => prog.add(plain.length));
  prog.end();
  log(`${rec.name}: all ${blockCount(rec.size)} blocks intact`);
}
