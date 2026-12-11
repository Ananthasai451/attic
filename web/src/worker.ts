import "./shim.ts";
import { errText, fetchEncBlock, readBlock, type PartLoc } from "@attic/core/telegram.ts";
import { newClient } from "./client.ts";

export type Job = { id: number; loc: PartLoc; key: CryptoKey; fileId: Uint8Array; part: number; blockInPart: number; encOffset: number };
export type Reply = { id: number; plain?: ArrayBuffer; error?: string; stale?: boolean } | { log: string };

const say = (log: string) => postMessage({ log } satisfies Reply);
let ready: Promise<ReturnType<typeof newClient>>;

onmessage = async (e: MessageEvent<{ session: string } | Job>) => {
  if ("session" in e.data) {
    const c = newClient(e.data.session);
    ready = c.connect().then(() => c);
    return;
  }
  const j = e.data;
  try {
    const c = await ready;
    const plain = await readBlock(() => fetchEncBlock(c, j.loc, j.encOffset), j.key, j.fileId, j.part, j.blockInPart, say);
    const buf = plain.byteLength === plain.buffer.byteLength ? plain.buffer as ArrayBuffer : plain.slice().buffer;
    postMessage({ id: j.id, plain: buf } satisfies Reply, [buf]);
  } catch (err) {
    const error = errText(err);
    postMessage({ id: j.id, error, stale: error.startsWith("FILE_REFERENCE_") } satisfies Reply);
  }
};
