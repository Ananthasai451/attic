#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { readdirSync, rmSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { normalizePath } from "@attic/core";
import { connect, errText, human, initVault, listRecords, log, login, openVault, unlock, type Entry } from "./tg.ts";
import { getFile, isMedia, mp4Name, needsMp4, putFile, toMp4, verifyFile } from "./transfer.ts";
import { gc, mv, passwd, rm, shareAdd, shareLs, shareRm } from "./admin.ts";

process.removeAllListeners("warning");

const USAGE = `attic <command> [options]

  login                         log this machine into Telegram
  init                          create a vault (two private channels) and choose its passphrase
  ls                            list photos and videos: short id, size, date, name
  put <file|dir>...             upload (resumable: run it again after a crash or Ctrl-C);
                                VOB, MPG, AVI, MKV, WMV... are converted to mp4 first (needs ffmpeg)
      --name N                  stored name (one file only; default: the file's name)
      --folder F                store under folder F, e.g. --folder "Goa 2024"
  get <name|id> [dest]          download (resumable)
  mv <name|id> <path>           rename; a path ending in / moves into that folder
  rm <name|id>                  delete a photo or video (asks first; --yes skips)
  verify <name|id>              download every block and check it, writing nothing
  gc                            delete orphan parts older than 48 h (asks first; --yes skips)
  share add|rm <@user>          add/remove a read-only viewer
  share ls                      list viewers
  passwd                        change the vault passphrase (files are not re-encrypted)

  --vault V                     vault name (default "ts", or $TS_VAULT); channels are V-index and V-data
  --conns N --inflight K        parallel connections x requests each (put 8x4, get 2x4)
  Passphrase: prompted, or $TS_PASSPHRASE (passwd: $TS_NEW_PASSPHRASE for the new one).`;

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    vault: { type: "string", default: process.env.TS_VAULT ?? "ts" },
    conns: { type: "string" },
    inflight: { type: "string" },
    name: { type: "string" },
    folder: { type: "string" },
    bpp: { type: "string" },
    yes: { type: "boolean", short: "y" },
    help: { type: "boolean", short: "h" },
  },
});
const [cmd, ...args] = positionals;
const int = (s: string | undefined, def: number, max: number) => {
  const n = s === undefined ? def : Number(s);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`expected a number 1..${max}, got "${s}"`);
  return n;
};

function find(entries: Entry[], q: string): Entry {
  const byName = entries.find((e) => e.rec.name === q);
  if (byName) return byName;
  const hits = /^[0-9a-f]{4,32}$/.test(q) ? entries.filter((e) => e.rec.fileId.startsWith(q)) : [];
  if (hits.length === 1) return hits[0];
  throw new Error(hits.length ? `"${q}" matches ${hits.length} items; use more of the id` : `nothing named "${q}" (see \`attic ls\`)`);
}

function collect(paths: string[]): { srcs: string[]; name: string }[] {
  const folder = o.folder ? normalizePath(o.folder) + "/" : "";
  const named = (src: string, name: string) => normalizePath(needsMp4(src) ? mp4Name(name) : name);
  if (o.name && (paths.length !== 1 || statSync(paths[0]).isDirectory())) throw new Error("--name needs exactly one file");
  return paths.flatMap((p) => {
    if (!statSync(p).isDirectory()) return [{ srcs: [p], name: named(p, folder + (o.name ?? basename(p))) }];
    const root = resolve(p), titles = new Map<string, string[]>();
    for (const f of readdirSync(root, { recursive: true }).map((rel) => join(root, String(rel))).sort()) {
      if (!isMedia(f) || !statSync(f).isFile() || /(^|[\\/])(VIDEO_TS|VTS_\d+_0)\.VOB$/i.test(f)) continue;
      const key = f.replace(/(VTS_\d+)_[1-9]\.VOB$/i, "$1.VOB");
      titles.set(key, [...(titles.get(key) ?? []), f]);
    }
    return [...titles].map(([key, srcs]) => ({ srcs, name: named(key, folder + basename(root) + "/" + relative(root, key).split(sep).join("/")) }));
  });
}

async function main() {
  if (o.help || !cmd) return console.log(USAGE);
  if (cmd === "login") return login();

  const NEEDS: Record<string, number> = { init: 0, ls: 0, put: 1, get: 1, mv: 2, rm: 1, verify: 1, gc: 0, share: 1, passwd: 0 };
  if (!(cmd in NEEDS)) throw new Error(`unknown command "${cmd}"\n\n${USAGE}`);
  if (args.length < NEEDS[cmd] || (cmd === "share" && args[0] !== "ls" && args.length < 2)) throw new Error(USAGE);
  const put = cmd === "put", get = cmd === "get" || cmd === "verify";
  const jobs = put ? collect(args) : [];
  if (put && !jobs.length) throw new Error("no photos or videos found");

  const conns = int(o.conns, put ? 8 : 2, 32), inflight = int(o.inflight, 4, 16);
  const pool = await connect(put || get ? conns : 1), client = pool[0];
  if (cmd === "init") return initVault(client, o.vault);

  const v = await openVault(client, o.vault);
  if (["put", "mv", "rm", "gc", "share", "passwd"].includes(cmd) && !v.owner)
    throw new Error(`vault "${o.vault}" was not created by this Telegram account: only its owner can change it`);
  if (cmd === "passwd") return passwd(client, v);
  if (cmd === "share") {
    if (args[0] === "ls") return shareLs(client, v);
    if (args[0] === "add") return shareAdd(client, v, args[1]);
    if (args[0] === "rm") return shareRm(client, v, args[1]);
    throw new Error(USAGE);
  }
  const keys = await unlock(v);
  const entries = await listRecords(client, v, keys, log, cmd === "gc");

  if (cmd === "ls") {
    for (const { rec } of entries)
      console.log(`${rec.fileId.slice(0, 8)}  ${human(rec.size).padStart(10)}  ${rec.createdAt.slice(0, 10)}  ${rec.name}`);
    return console.log(`${entries.length} item(s), ${human(entries.reduce((t, e) => t + e.rec.size, 0))}`);
  }
  if (cmd === "get") return getFile(pool, v, keys, find(entries, args[0]).rec, args[1], inflight);
  if (cmd === "verify") return verifyFile(pool, v, keys, find(entries, args[0]).rec, inflight);
  if (cmd === "mv") return mv(client, v, keys, entries, find(entries, args[0]), args[1]);
  if (cmd === "rm") return rm(client, v, find(entries, args[0]), !!o.yes);
  if (cmd === "gc") return gc(client, v, entries, !!o.yes);

  const existing = new Set(entries.map((e) => e.rec.name));
  const bpp = o.bpp === undefined ? undefined : int(o.bpp, 0, 2000);
  for (const { srcs, name } of jobs) {
    if (existing.has(name)) { console.log(`skip ${name}: already in the vault`); continue; }
    let src = srcs[0];
    if (needsMp4(src)) {
      try { src = await toMp4(srcs); } catch (e) { console.log(`skip ${name}: ${errText(e)}`); continue; }
    }
    await putFile(pool, v, keys, src, name, { inflight, bpp });
    if (src !== srcs[0]) rmSync(src);
    existing.add(name);
  }
}

try {
  await main();
  process.exit(0);
} catch (e) {
  console.error(`\nerror: ${errText(e)}`);
  process.exit(1);
}
