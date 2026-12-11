import { TelegramClient, Api, utils } from "telegram";
import bigInt from "big-integer";
import { ENC_BLOCK } from "./layout.ts";
import { decodeRecord, decryptBlock, parseHeader, type Header, type Keys, type VideoRecord } from "./crypto.ts";

export const errText = (e: any): string => e?.errorMessage ?? e?.message ?? String(e);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const permanent = (message: string) => Object.assign(new Error(message), { permanent: true });

export async function retry<T>(what: string, fn: () => Promise<T>, limitMs = 20_000, say: (s: string) => void = console.log): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer in ${limitMs / 1000}s`)), limitMs);
    });
    try {
      return await Promise.race([fn(), limit]);
    } catch (e: any) {
      clearTimeout(timer);
      if (e?.code === 420 && typeof e.seconds === "number") {
        say(`${what}: ${errText(e)}, waiting ${e.seconds}s`);
        await sleep(e.seconds * 1000 + 500);
        continue;
      }
      if (typeof e?.code === "number" && e.code >= 400 && e.code < 500) throw e;
      if (e?.permanent || e instanceof TypeError || e instanceof RangeError) throw e;
      const wait = Math.min(60, 2 ** attempt);
      say(`${what}: ${errText(e)}, retrying in ${wait}s`);
      await sleep(wait * 1000);
    } finally {
      clearTimeout(timer);
    }
  }
}

export type Vault = { name: string; index: Api.Channel; data: Api.Channel; header: Header; headerMsg: number; owner: boolean };

export async function scanDialogs(client: TelegramClient, name: string) {
  const byId = new Map<string, Api.Channel>();
  const candidates: Api.Channel[] = [];
  for await (const d of client.iterDialogs({})) {
    if (!(d.entity instanceof Api.Channel)) continue;
    byId.set(utils.getPeerId(d.entity), d.entity);
    if (d.entity.title === `${name}-index`) candidates.push(d.entity);
  }
  return { byId, index: candidates.find((c) => c.creator) ?? candidates[0] };
}

export async function openVault(client: TelegramClient, name: string): Promise<Vault> {
  const { byId, index } = await scanDialogs(client, name);
  if (!index) throw new Error(`vault "${name}" not found: run \`attic init\`, or ask the owner to share it`);
  const pinned = await client.getMessages(index, { filter: new Api.InputMessagesFilterPinned(), limit: 10 });
  const msg = pinned.find((m) => parseHeader(m.message ?? ""));
  const header = msg && parseHeader(msg.message);
  if (!header) throw new Error(`"${name}-index" has no vault header pinned`);
  const data = byId.get(header.dataChannel);
  if (!data) throw new Error(`data channel of vault "${name}" not found (not a member?)`);
  return { name, index, data, header, headerMsg: msg!.id, owner: !!(index.creator && data.creator) };
}

export type Entry = { msg: number; dups: number[]; rec: VideoRecord };

export async function listRecords(client: TelegramClient, v: Vault, keys: Keys, warn: (s: string) => void = console.warn,
  strict = false): Promise<Entry[]> {
  const byId = new Map<string, Entry>();
  for await (const m of client.iterMessages(v.index, {})) {
    try {
      const rec = await decodeRecord(keys.meta, m.message ?? "");
      if (!rec) continue;
      const seen = byId.get(rec.fileId);
      if (seen) seen.dups.push(m.id);
      else byId.set(rec.fileId, { msg: m.id, dups: [], rec });
    } catch (e) {
      if (strict) throw permanent(`index message ${m.id} unreadable (${errText(e)}): refusing to continue`);
      warn(`warning: index message ${m.id} unreadable: ${errText(e)}`);
    }
  }
  return [...byId.values()].sort((a, b) => a.rec.name.localeCompare(b.rec.name));
}

export type PartLoc = { dcId: number; id: string; accessHash: string; fileReference: Uint8Array };

export async function partLocations(client: TelegramClient, v: Vault, rec: VideoRecord): Promise<PartLoc[]> {
  const msgs = await client.getMessages(v.data, { ids: rec.parts.map((p) => p.msg) });
  return msgs.map((m, p) => {
    const doc = (m?.media as Api.MessageMediaDocument | undefined)?.document;
    if (!(doc instanceof Api.Document)) throw permanent(`part ${p + 1} of ${rec.name} is missing from the data channel`);
    return { dcId: doc.dcId, id: doc.id.toString(), accessHash: doc.accessHash.toString(), fileReference: new Uint8Array(doc.fileReference) };
  });
}

export async function fetchEncBlock(c: TelegramClient, loc: PartLoc, encOffset: number): Promise<Uint8Array> {
  const location = new Api.InputDocumentFileLocation({
    id: bigInt(loc.id), accessHash: bigInt(loc.accessHash), fileReference: Buffer.from(loc.fileReference), thumbSize: "",
  });
  const req = new Api.upload.GetFile({ location, offset: bigInt(encOffset), limit: ENC_BLOCK });
  const r: any = c.session.dcId === loc.dcId ? await c.invoke(req) : await (await c.getSender(loc.dcId)).send(req);
  return new Uint8Array(r.bytes);
}

export async function readBlock(fetch: () => Promise<Uint8Array>, key: CryptoKey, fileId: Uint8Array, part: number, blockInPart: number,
  say: (s: string) => void = console.log): Promise<Uint8Array> {
  const what = `part ${part + 1} block ${blockInPart}`;
  for (let attempt = 0; ; attempt++) {
    const enc = await retry(what, fetch, 20_000, say);
    try {
      return await decryptBlock(key, fileId, part, blockInPart, enc);
    } catch {
      if (attempt) throw new Error(`${what} fails its integrity check (corrupted or tampered)`);
    }
  }
}
