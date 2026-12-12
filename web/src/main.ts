import { Api } from "telegram";
import {
  PLAIN_BLOCK, WrongPassphraseError, baseName, blockCount, blockPos, buildTree, concat, deriveKeys, unlockVault,
  type Keys, type Tree, type FileRecord,
} from "@attic/core";
import { errText, listRecords, openVault, partLocations, retry, type Entry, type PartLoc, type Vault } from "@attic/core/telegram.ts";
import { newClient } from "./client.ts";
import "./app.css";
import type { Job, Reply } from "./worker.ts";

const WORKERS = 2, PER_WORKER = 4;
const READAHEAD = 48;
const CACHE = 128;
const CAP = 4 << 20;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
let slow: ReturnType<typeof setTimeout> | undefined;
const status = (s: string, error = false) => {
  clearTimeout(slow);
  if (s === "Loading…") slow = setTimeout(() => status("This is taking a while. Check your internet connection. Still trying…"), 20_000);
  for (const el of document.querySelectorAll("[data-status]")) {
    el.textContent = s;
    el.classList.toggle("error", error);
    el.classList.toggle("busy", s.endsWith("…"));
  }
};
const log = (s: string) => console.log(new Date().toTimeString().slice(0, 8), s);
const crashed = (msg: string) => {
  log(`ERROR ${msg}`);
  if (!document.querySelector("[data-status].error")) status("Something went wrong. Reload the page to try again.", true);
};
window.addEventListener("error", (e) => crashed(e.message));
window.addEventListener("unhandledrejection", (e) => { if (errText(e.reason) !== "cancelled") crashed(errText(e.reason)); });
const bytes = (n: number) => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(0.1, n / 1e6).toFixed(n >= 1e8 ? 0 : 1)} MB`;
const title = (name: string) => baseName(name).replace(/\.[^.]+$/, "");
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

function icon(id: string, cls = "i") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"), use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  svg.setAttribute("class", cls);
  svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", `#${id}`);
  svg.append(use);
  return svg;
}

type Ask = { title: string; hint: string; label: string; action: string; busy: string; back?: boolean; placeholder?: string; type?: string; autocomplete?: string; numeric?: boolean };

function ask(a: Ask): Promise<string> {
  return new Promise((resolve) => {
    const form = $<HTMLFormElement>("ask"), input = $<HTMLInputElement>("askInput"), button = $<HTMLButtonElement>("askButton");
    $("sheetTitle").textContent = a.title;
    $("sheetHint").textContent = a.hint;
    $("sheetHint").hidden = !a.hint;
    if (!document.querySelector("#sheet .error")) status("");
    $("askLabel").textContent = a.label;
    button.textContent = a.action;
    button.disabled = input.readOnly = false;
    $("askBack").hidden = !a.back;
    const secret = a.type === "password";
    $("askEye").hidden = !secret;
    if (secret) reveal(false);
    else input.type = a.type ?? "text";
    input.autocomplete = a.autocomplete ?? "off";
    input.inputMode = a.numeric ? "numeric" : "text";
    input.value = "";
    input.placeholder = a.placeholder ?? "";
    form.hidden = false;
    input.focus();
    form.onsubmit = (e) => {
      e.preventDefault();
      if (!input.value.trim() || button.disabled) return;
      status("");
      button.textContent = a.busy;
      button.disabled = input.readOnly = true;
      resolve(input.value.trim());
    };
  });
}

$("askBack").onclick = () => location.reload();

function reveal(on: boolean) {
  const eye = $("askEye");
  $<HTMLInputElement>("askInput").type = on ? "text" : "password";
  eye.setAttribute("aria-pressed", String(on));
  eye.setAttribute("aria-label", on ? "Hide what you typed" : "Show what you typed");
  eye.querySelector("use")!.setAttribute("href", on ? "#i-eye-off" : "#i-eye");
}
$("askEye").onclick = () => {
  reveal($("askEye").getAttribute("aria-pressed") !== "true");
  $("askInput").focus();
};

function indianPhone(raw: string): string {
  const d = raw.replace(/[\s().-]/g, "");
  if (d.startsWith("+")) return d;
  if (/^\d{10}$/.test(d)) return "+91" + d;
  if (/^0\d{10}$/.test(d)) return "+91" + d.slice(1);
  if (/^91\d{10}$/.test(d)) return "+" + d;
  return d;
}

function idb<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("attic", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("keys");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const r = f(open.result.transaction("keys", mode).objectStore("keys"));
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    };
  });
}

const vaultName = new URLSearchParams(location.search).get("vault") ?? "ts";
status("Loading…");
const client = newClient(localStorage.getItem("session") ?? "");
await client.connect();
if (!(await client.checkAuthorization())) {
  await client.start({
    phoneNumber: async () => indianPhone(await ask({
      title: "Sign in with Telegram", hint: "Enter the mobile number you use for Telegram. Outside India? Start with + and your country code.",
      label: "Mobile number", action: "Next", busy: "Sending code…", type: "tel", autocomplete: "tel-national", placeholder: "98765 43210",
    })),
    phoneCode: () => ask({
      title: "Check Telegram", hint: "Telegram just sent you a code. Open the Telegram app and type the code here.",
      label: "Code", action: "Sign in", busy: "Signing in…", back: true, autocomplete: "one-time-code", numeric: true,
    }),
    password: () => ask({
      title: "Enter your Telegram password", hint: "This is the extra password you set in Telegram’s settings.",
      label: "Password", action: "Sign in", busy: "Signing in…", type: "password", autocomplete: "current-password",
    }),
    onError: (e) => {
      log(`login: ${e.message}`);
      const m = e.message;
      status(/CODE_INVALID|CODE_EMPTY/.test(m) ? "That code isn’t right. Try again."
        : /CODE_EXPIRED/.test(m) ? "That code has expired. Reload the page to get a new one."
        : /PHONE_NUMBER/.test(m) ? "That number isn’t right. Check it and try again."
        : /PASSWORD/.test(m) ? "That password isn’t right. Try again."
        : /FLOOD/.test(m) ? "Too many tries. Wait a few minutes, then try again."
        : "Something went wrong. Check your internet connection and try again.", true);
    },
  });
}
const session = client.session.save() as unknown as string;
localStorage.setItem("session", session);

$("logout").onclick = async () => {
  if (!confirm("Sign out on this device? You will need your phone and passphrase to sign in again.")) return;
  await client.invoke(new Api.auth.LogOut()).catch(() => {});
  localStorage.clear();
  await idb("readwrite", (s) => s.clear());
  location.reload();
};

$("ask").hidden = true;
$("askBack").hidden = true;
status("Loading…");
const vault: Vault = await openVault(client, vaultName).catch(async (e) => {
  if (!/not found/.test(errText(e))) throw e;
  await client.invoke(new Api.auth.LogOut()).catch(() => {});
  localStorage.removeItem("session");
  status("Your library isn’t on this Telegram account. Reload the page to sign in with a different one.", true);
  throw e;
});
let keys: Keys | undefined;
const stored = await idb<CryptoKey | undefined>("readonly", (s) => s.get(vaultName));
if (stored) keys = await deriveKeys(stored);
while (!keys) {
  $("remember").hidden = false;
  const pass = await ask({
    title: "Unlock Attic", hint: "Enter the passphrase you chose when you set this up.",
    label: "Passphrase", action: "Unlock", busy: "Unlocking…", type: "password", autocomplete: "current-password",
  });
  try {
    keys = await deriveKeys(await unlockVault(vault.header, pass));
    if ($<HTMLInputElement>("rememberBox").checked) await idb("readwrite", (s) => s.put(keys!.base, vaultName));
  } catch (e) {
    if (!(e instanceof WrongPassphraseError)) throw e;
    status("That passphrase isn’t right. Try again.", true);
  }
}
$("remember").hidden = true;

type Waiter = { resolve: (b: Uint8Array) => void; reject: (e: Error) => void };
const waiting = new Map<number, Waiter>();
let jobIds = 0;

const workers = Array.from({ length: WORKERS }, () => {
  const w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  w.postMessage({ session });
  w.onmessage = (e: MessageEvent<Reply>) => {
    const r = e.data;
    if ("log" in r) return log(r.log);
    const p = waiting.get(r.id)!;
    waiting.delete(r.id);
    if (r.plain) p.resolve(new Uint8Array(r.plain));
    else p.reject(Object.assign(new Error(r.error), { stale: r.stale }));
  };
  return { w, active: 0 };
});

type Current = { rec: FileRecord; key: CryptoKey; fileId: Uint8Array; locs: PartLoc[]; refreshing?: Promise<void> };
let cur: Current | undefined;
let lastDownload = 0;

const partList = (rec: FileRecord) => retry("part list", () => partLocations(client, vault, rec), 20_000, log);

async function fetchBlock(c: Current, b: number, w: Slot): Promise<Uint8Array> {
  const { part, blockInPart, encOffset } = blockPos(b, c.rec.blocksPerPart);
  for (let tries = 0; ; tries++) {
    try {
      const id = jobIds++;
      const job: Job = { id, loc: c.locs[part], key: c.key, fileId: c.fileId, part, blockInPart, encOffset };
      return await new Promise<Uint8Array>((resolve, reject) => { waiting.set(id, { resolve, reject }); w.w.postMessage(job); });
    } catch (e: any) {
      if (!e.stale || tries >= 3) throw e;
      await (c.refreshing ??= partList(c.rec).then((l) => { c.locs = l; }).finally(() => { c.refreshing = undefined; }));
    }
  }
}

type Slot = (typeof workers)[number];
type QJob = { b: number; run: (w: Slot) => Promise<void>; reject: (e: Error) => void };
let cache = new Map<number, Promise<Uint8Array>>();
let pending = new Map<number, QJob>();
let urgentQ: QJob[] = [], prefetchQ: QJob[] = [];

function cancel(j: QJob) {
  pending.delete(j.b);
  j.reject(new Error("cancelled"));
}

function pump() {
  for (;;) {
    const w = workers.reduce((a, b) => (b.active < a.active ? b : a));
    if (w.active >= PER_WORKER || !(urgentQ.length || prefetchQ.length)) return;
    const job = urgentQ.shift() ?? prefetchQ.shift()!;
    pending.delete(job.b);
    w.active++;
    job.run(w).finally(() => { w.active--; pump(); });
  }
}

function getBlock(c: Current, b: number, urgent: boolean): Promise<Uint8Array> {
  const hit = cache.get(b);
  if (hit) {
    cache.delete(b); cache.set(b, hit);
    const job = pending.get(b);
    if (urgent && job && prefetchQ.includes(job)) { prefetchQ.splice(prefetchQ.indexOf(job), 1); urgentQ.push(job); pump(); }
    return hit;
  }
  if (urgent) prefetchQ = prefetchQ.filter((j) => {
    if (j.b >= b && j.b <= b + READAHEAD) return true;
    cancel(j);
    return false;
  });
  const p = new Promise<Uint8Array>((resolve, reject) => {
    const job: QJob = { b, reject, run: (w) => fetchBlock(c, b, w).then(resolve, reject) };
    pending.set(b, job);
    (urgent ? urgentQ : prefetchQ).push(job);
  });
  p.catch(() => { if (cache.get(b) === p) cache.delete(b); });
  cache.set(b, p);
  if (cache.size > CACHE) cache.delete(cache.keys().next().value!);
  while (prefetchQ.length > 2 * READAHEAD) cancel(prefetchQ.shift()!);
  pump();
  return p;
}

type RangeReply = { status: number; headers: Record<string, string>; body: ArrayBuffer | null };

async function serveRange(url: string, range: string | null): Promise<RangeReply> {
  const c = cur;
  if (url.includes("?download=")) lastDownload = Date.now();
  if (!c || !url.includes(`/v/${c.rec.fileId}`)) return { status: 404, headers: {}, body: null };
  const size = c.rec.size, n = blockCount(size);
  const m = /bytes=(\d*)-(\d*)/.exec(range ?? "");
  let start = 0, end = size - 1;
  if (m?.[1]) { start = +m[1]; if (m[2]) end = +m[2]; }
  else if (m?.[2]) start = Math.max(0, size - +m[2]);
  if (start >= size) return { status: 416, headers: { "Content-Range": `bytes */${size}` }, body: null };
  end = Math.min(end, start + CAP - 1, size - 1);

  const first = Math.floor(start / PLAIN_BLOCK), last = Math.floor(end / PLAIN_BLOCK);
  const want: Promise<Uint8Array>[] = [];
  for (let b = first; b <= last; b++) want.push(getBlock(c, b, true));
  if (end - start + 1 > PLAIN_BLOCK) for (let b = last + 1; b <= Math.min(last + READAHEAD, n - 1); b++) getBlock(c, b, false);
  const data = concat(...(await Promise.all(want)));
  const off = start - first * PLAIN_BLOCK;
  const body = data.slice(off, off + (end - start + 1));
  return {
    status: 206,
    headers: {
      "Content-Type": /^(video|image)\//.test(c.rec.mime) ? c.rec.mime : "application/octet-stream", "Accept-Ranges": "bytes",
      "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(body.length),
    },
    body: body.buffer,
  };
}

if (!("serviceWorker" in navigator)) {
  status("This browser can’t open Attic. Open this page in Safari, Chrome or Firefox.", true);
  throw new Error("no service workers");
}
navigator.serviceWorker.onmessage = async (e) => {
  const port = e.ports[0];
  try {
    const r = await serveRange(e.data.url, e.data.range);
    port.postMessage(r, r.body ? [r.body] : []);
  } catch (err) {
    log(`range ${e.data.range} failed: ${errText(err)}`);
    port.postMessage({ status: 500, headers: {}, body: null });
  }
};
await navigator.serviceWorker.register("./sw.js");
await navigator.serviceWorker.ready;
if (!navigator.serviceWorker.controller) {
  const claimed = new Promise((r) => navigator.serviceWorker.addEventListener("controllerchange", () => r(true), { once: true }));
  if (!(await Promise.race([claimed, new Promise((r) => setTimeout(r, 3000, false))]))) {
    location.reload();
    await new Promise(() => {});
  }
}

setInterval(() => { if (Date.now() - lastDownload < 30_000) navigator.serviceWorker.controller?.postMessage("keepalive"); }, 10_000);

const video = $<HTMLVideoElement>("video");
const photo = $<HTMLImageElement>("photo");
const isPhoto = (e: Entry) => e.rec.mime.startsWith("image/");
const ambient = $<HTMLCanvasElement>("ambient").getContext("2d")!;
const paintAmbient = (src: CanvasImageSource) => { ambient.drawImage(src, 0, 0, 32, 18); document.body.classList.add("ambient"); };
let ambientAt = 0;
video.addEventListener("timeupdate", () => {
  if (performance.now() - ambientAt < 400) return;
  ambientAt = performance.now();
  paintAmbient(video);
});
photo.addEventListener("load", () => paintAmbient(photo));
photo.addEventListener("error", () => {
  if (!photo.getAttribute("src")) return;
  photo.hidden = true;
  status("This photo can’t be shown in this browser. Save it to this device to see it.", true);
});
video.addEventListener("error", () => {
  if (!video.getAttribute("src")) return;
  log(`video error ${video.error?.code}: ${video.error?.message}`);
  status(video.error?.code === 4 ? "This video can’t play in this browser. Save it to this device to watch it." : "The video stopped. Choose it again to keep watching.", true);
});

let selects = 0;

async function select(e: Entry) {
  if (Date.now() - lastDownload < 30_000 && !confirm("A download is running. Opening something else stops it. Continue?"))
    throw new Error("cancelled");
  const token = ++selects;
  const fileId = Uint8Array.fromHex(e.rec.fileId);
  const c: Current = {
    rec: e.rec, fileId, key: await keys!.file(fileId),
    locs: await partList(e.rec),
  };
  if (token !== selects) throw new Error("cancelled");
  for (const j of [...urgentQ, ...prefetchQ]) j.reject(new Error("cancelled"));
  cur = c; cache = new Map(); pending = new Map(); urgentQ = []; prefetchQ = [];
  return c;
}

let shown: Entry | undefined;

function show(e: Entry) {
  shown = e;
  for (const r of document.querySelectorAll(".row")) r.setAttribute("aria-current", String((r as HTMLElement).dataset.id === e.rec.fileId));
  $("empty").hidden = true;
  $("player").hidden = false;
  $("content").classList.add("playing");
  $("videoTitle").textContent = photo.alt = title(e.rec.name);
  document.title = `${title(e.rec.name)} – Attic`;
  $("videoMeta").textContent = `Added ${day(e.rec.createdAt)} · ${bytes(e.rec.size)}`;
  $("note").hidden = true;
  status("");
}

function clearScreen() {
  video.pause(); video.removeAttribute("src"); video.load(); video.hidden = true; video.style.removeProperty("--ar");
  URL.revokeObjectURL(photo.src);
  photo.removeAttribute("src"); photo.hidden = true;
  document.body.classList.remove("ambient");
}

async function play(e: Entry) {
  show(e);
  clearScreen();
  status("Loading…");
  const c = await select(e);
  const n = blockCount(e.rec.size);
  if (isPhoto(e)) {
    const blocks = await Promise.all(Array.from({ length: n }, (_, b) => getBlock(c, b, true)));
    if (shown !== e) return;
    photo.src = URL.createObjectURL(new Blob([concat(...blocks)], { type: e.rec.mime }));
    photo.hidden = false;
    status("");
  } else {
    for (const b of new Set([0, 1, n - 2, n - 1])) if (b >= 0 && b < n) getBlock(c, b, true);
    const t0 = performance.now();
    video.addEventListener("loadedmetadata", () => {
      if (video.videoWidth) video.style.setProperty("--ar", `${video.videoWidth} / ${video.videoHeight}`);
      log(`${e.rec.name}: ${video.videoWidth}×${video.videoHeight}, first frame data in ${Math.round(performance.now() - t0)} ms`);
    }, { once: true });
    const dot = e.rec.name.lastIndexOf(".");
    video.src = `./v/${e.rec.fileId}${dot > 0 ? e.rec.name.slice(dot) : ""}`;
    video.hidden = false;
    status("");
    video.play().catch(() => {});
  }
  if (matchMedia("(max-width: 760px), (max-width: 1100px) and (orientation: portrait)").matches) scrollTo({ top: 0, behavior: "smooth" });
}

async function download(e: Entry) {
  if (cur?.rec.fileId !== e.rec.fileId) {
    show(e);
    clearScreen();
    await select(e);
  }
  const name = baseName(e.rec.name);
  const f = document.createElement("iframe");
  f.hidden = true;
  f.src = `./v/${e.rec.fileId}?download=${encodeURIComponent(name)}`;
  document.body.append(f);
  setTimeout(() => f.remove(), 60_000);
  const note = $("note");
  note.textContent = `Saving “${name}” to your Downloads. Keep this page open until it’s done.`;
  note.hidden = false;
}

const failed = (what: string) => (err: unknown) => {
  if (errText(err) === "cancelled") return;
  status(`Couldn’t ${what}. Check your internet connection and try again.`, true);
  log(errText(err));
};

const span = (cls: string, text: string) => Object.assign(document.createElement("span"), { className: cls, textContent: text });

function renderTree(t: Tree<Entry>, into: HTMLElement) {
  for (const [name, sub] of Object.entries(t.folders).sort(([a], [b]) => a.localeCompare(b))) {
    const d = document.createElement("details"), s = document.createElement("summary");
    d.open = Object.keys(t.folders).length === 1 && !t.files.length;
    s.append(icon("i-chevron", "i chev"), icon("i-folder", "i folder"), span("name", name));
    d.append(s);
    renderTree(sub, d);
    into.append(d);
  }
  for (const e of t.files) {
    const name = baseName(e.rec.name);
    const b = document.createElement("button");
    b.className = "file";
    b.append(icon(isPhoto(e) ? "i-photo" : "i-film"), span("name", title(name)));
    b.title = title(name);
    b.onclick = () => play(e).catch(failed(isPhoto(e) ? "open this photo" : "open this video"));
    const dl = document.createElement("button");
    dl.className = "dl";
    dl.setAttribute("aria-label", `Save ${title(name)} to this device`);
    dl.title = `Save ${title(name)} to this device`;
    dl.append(icon("i-download"));
    dl.onclick = () => download(e).catch(failed("save this file"));
    const row = document.createElement("div");
    row.className = "row";
    row.dataset.id = e.rec.fileId;
    row.append(b, dl);
    into.append(row);
  }
}

document.addEventListener("keydown", (k) => {
  const t = k.target as HTMLElement;
  if (k.metaKey || k.ctrlKey || k.altKey || t.matches("input, textarea") || $("app").hidden) return;
  const media = !video.hidden && video.getAttribute("src") ? video : !photo.hidden && photo.getAttribute("src") ? photo : null;
  const inList = !!t.closest("#list");
  if (k.code === "ArrowUp" || k.code === "ArrowDown") {
    const items = [...document.querySelectorAll<HTMLElement>("#list summary, #list .file")].filter((el) => !(el.matches("summary") ? el.parentElement!.parentElement! : el).closest("details:not([open])"));
    const at = inList ? items.indexOf(t) : items.findIndex((el) => el.closest(".row")?.getAttribute("aria-current") === "true");
    items[Math.max(0, Math.min(items.length - 1, at < 0 ? 0 : inList ? at + (k.code === "ArrowDown" ? 1 : -1) : at))]?.focus();
  } else if ((k.code === "ArrowLeft" || k.code === "ArrowRight") && inList) {
    const folder = t.matches("summary") ? t.parentElement as HTMLDetailsElement : null;
    if (folder) folder.open = k.code === "ArrowRight";
    else if (k.code === "ArrowLeft") t.closest("details")?.querySelector<HTMLElement>(":scope > summary")?.focus();
  } else if ((k.code === "ArrowLeft" || k.code === "ArrowRight") && media === video && t !== video) {
    video.currentTime += k.code === "ArrowRight" ? 10 : -10;
  } else if ((k.code === "Space" && t !== video || k.key === "MediaPlayPause") && media === video) {
    video.paused ? video.play().catch(() => {}) : video.pause();
  } else if (k.code === "KeyF" && media) {
    document.fullscreenElement ? document.exitFullscreen() : media.requestFullscreen().catch(() => {});
  } else return;
  k.preventDefault();
});

$("downloadButton").onclick = () => { if (shown) download(shown).catch(failed("save this file")); };


const entries = await listRecords(client, vault, keys, log);
if (entries.length) renderTree(buildTree(entries, (e) => e.rec.name), $("list"));
else $("list").innerHTML = `<p class="library-empty">Nothing here yet. Add photos and videos from your computer and they’ll show up here.</p>`;
$("sheet").hidden = true;
$("app").hidden = false;
status("");

