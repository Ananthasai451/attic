import { ENC_BLOCK, OVERHEAD, PLAIN_BLOCK, BLOCKS_PER_PART, partCount, partSize } from "./layout.ts";
import { normalizePath } from "./paths.ts";

const subtle = globalThis.crypto.subtle;
const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

const PBKDF2_ITER = 600_000;
const MIN_PASSPHRASE = 12;
const MAX_MESSAGE = 4096;
const NONCE = 12;

export class WrongPassphraseError extends Error {
  constructor() { super("wrong passphrase"); }
}

export const randomBytes = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n));

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function seal(key: CryptoKey, plain: Uint8Array, aad: Uint8Array, nonce = randomBytes(NONCE)): Promise<Uint8Array> {
  if (nonce.length !== NONCE) throw new Error(`nonce must be ${NONCE} bytes`);
  const ct = await subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad }, key, plain);
  return concat(nonce, new Uint8Array(ct));
}

async function open(key: CryptoKey, sealed: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  if (sealed.length < OVERHEAD) throw new Error("ciphertext too short");
  const iv = sealed.subarray(0, NONCE);
  const pt = await subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad }, key, sealed.subarray(NONCE));
  return new Uint8Array(pt);
}

function deriveAesKey(params: Pbkdf2Params | HkdfParams, base: CryptoKey): Promise<CryptoKey> {
  return subtle.deriveKey(params, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export type Header = {
  v: 1;
  kdf: "pbkdf2-sha256";
  iter: number;
  salt: string;
  wrappedKey: string;
  dataChannel: string;
};

const HEADER_PREFIX = "TSV1 ";
const WRAP_AAD = utf8.encode("ts vault v1");

async function wrappingKey(passphrase: string, salt: Uint8Array, iter: number): Promise<CryptoKey> {
  const base = await subtle.importKey("raw", utf8.encode(passphrase.normalize("NFC")), "PBKDF2", false, ["deriveKey"]);
  return deriveAesKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, base);
}

export function checkPassphrase(p: string): void {
  if ([...p].length < MIN_PASSPHRASE) throw new Error(`passphrase must be at least ${MIN_PASSPHRASE} characters`);
}

type WrapOpts = { iter?: number; salt?: Uint8Array; nonce?: Uint8Array };

async function wrap(master: Uint8Array, passphrase: string, dataChannel: string, o: WrapOpts = {}): Promise<Header> {
  const iter = o.iter ?? PBKDF2_ITER, salt = o.salt ?? randomBytes(16);
  const sealed = await seal(await wrappingKey(passphrase, salt, iter), master, WRAP_AAD, o.nonce);
  return { v: 1, kdf: "pbkdf2-sha256", iter, salt: salt.toBase64(), wrappedKey: sealed.toBase64(), dataChannel };
}

export async function createVault(passphrase: string, dataChannel: string, o: WrapOpts & { master?: Uint8Array } = {}) {
  checkPassphrase(passphrase);
  const master = o.master ?? randomBytes(32);
  return { header: await wrap(master, passphrase, dataChannel, o), master };
}

export async function unlockVault(h: Header, passphrase: string): Promise<Uint8Array> {
  try {
    return await open(await wrappingKey(passphrase, Uint8Array.fromBase64(h.salt), h.iter), Uint8Array.fromBase64(h.wrappedKey), WRAP_AAD);
  } catch {
    throw new WrongPassphraseError();
  }
}

export async function changePassphrase(h: Header, oldPass: string, newPass: string, o: WrapOpts = {}): Promise<Header> {
  checkPassphrase(newPass);
  return wrap(await unlockVault(h, oldPass), newPass, h.dataChannel, { iter: h.iter, ...o });
}

export const encodeHeader = (h: Header) => HEADER_PREFIX + utf8.encode(JSON.stringify(h)).toBase64();

export function parseHeader(text: string): Header | null {
  if (!text.startsWith(HEADER_PREFIX)) return null;
  try {
    const h = JSON.parse(fromUtf8.decode(Uint8Array.fromBase64(text.slice(HEADER_PREFIX.length))));
    const ok = h.v === 1 && h.kdf === "pbkdf2-sha256" && Number.isSafeInteger(h.iter) && h.iter >= 100_000 && h.iter <= 10_000_000 &&
      Uint8Array.fromBase64(h.salt).length === 16 && Uint8Array.fromBase64(h.wrappedKey).length === 32 + OVERHEAD && /^-?\d+$/.test(h.dataChannel);
    return ok ? h : null;
  } catch {
    return null;
  }
}

export type Keys = { base: CryptoKey; meta: CryptoKey; file: (fileId: Uint8Array) => Promise<CryptoKey> };

export async function deriveKeys(master: Uint8Array | CryptoKey): Promise<Keys> {
  const base = master instanceof CryptoKey ? master : await subtle.importKey("raw", master, "HKDF", false, ["deriveKey"]);
  const derive = (info: Uint8Array) => deriveAesKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info }, base);
  return {
    base,
    meta: await derive(utf8.encode("ts meta")),
    file: (fileId) => {
      if (fileId.length !== 16) throw new Error("fileId must be 16 bytes");
      return derive(concat(utf8.encode("ts file"), fileId));
    },
  };
}

function blockAad(fileId: Uint8Array, part: number, blockInPart: number): Uint8Array {
  const a = new Uint8Array(24);
  a.set(fileId);
  const v = new DataView(a.buffer);
  v.setUint32(16, part);
  v.setUint32(20, blockInPart);
  return a;
}

export async function encryptBlock(key: CryptoKey, fileId: Uint8Array, part: number, blockInPart: number,
  plain: Uint8Array, nonce?: Uint8Array): Promise<Uint8Array> {
  if (plain.length === 0 || plain.length > PLAIN_BLOCK) throw new RangeError(`block plaintext must be 1..${PLAIN_BLOCK} bytes`);
  return seal(key, plain, blockAad(fileId, part, blockInPart), nonce);
}

export async function decryptBlock(key: CryptoKey, fileId: Uint8Array, part: number, blockInPart: number,
  block: Uint8Array): Promise<Uint8Array> {
  if (block.length > ENC_BLOCK) throw new RangeError("encrypted block larger than 1 MiB");
  return open(key, block, blockAad(fileId, part, blockInPart));
}

export type PartRef = { msg: number; size: number };
export type VideoRecord = {
  v: 1;
  fileId: string;
  name: string;
  size: number;
  mime: string;
  createdAt: string;
  uploadedFrom: string;
  blockSize: number;
  blocksPerPart: number;
  parts: PartRef[];
};

const RECORD_PREFIX = "tsr1 ";
const RECORD_AAD = utf8.encode("ts record v1");

function validateRecord(r: VideoRecord): void {
  const fail = (why: string): never => { throw new Error(`invalid record ${r.fileId}: ${why}`); };
  if (r.v !== 1) fail("version");
  if (!/^[0-9a-f]{32}$/.test(r.fileId)) fail("fileId");
  if (normalizePath(r.name) !== r.name) fail("name not normalized");
  if (r.blockSize !== PLAIN_BLOCK) fail("blockSize");
  if (!Number.isInteger(r.blocksPerPart) || r.blocksPerPart < 1 || r.blocksPerPart > BLOCKS_PER_PART) fail("blocksPerPart");
  if (r.parts.length !== partCount(r.size, r.blocksPerPart)) fail("part count");
  r.parts.forEach((p, i) => {
    if (!Number.isSafeInteger(p.msg) || p.msg <= 0) fail(`part ${i} message id`);
    if (p.size !== partSize(r.size, i, r.blocksPerPart)) fail(`part ${i} size`);
  });
}

export async function encodeRecord(meta: CryptoKey, r: VideoRecord, nonce?: Uint8Array): Promise<string> {
  validateRecord(r);
  const text = RECORD_PREFIX + (await seal(meta, utf8.encode(JSON.stringify(r)), RECORD_AAD, nonce)).toBase64();
  if (text.length > MAX_MESSAGE) throw new Error(`record too large for one message (${r.parts.length} parts)`);
  return text;
}

export async function decodeRecord(meta: CryptoKey, text: string): Promise<VideoRecord | null> {
  if (!text.startsWith(RECORD_PREFIX)) return null;
  const json = fromUtf8.decode(await open(meta, Uint8Array.fromBase64(text.slice(RECORD_PREFIX.length)), RECORD_AAD));
  const r = JSON.parse(json) as VideoRecord;
  validateRecord(r);
  return r;
}
