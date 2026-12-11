export const ENC_BLOCK = 1 << 20;
export const OVERHEAD = 28;
export const PLAIN_BLOCK = ENC_BLOCK - OVERHEAD;
export const PIECE = 512 * 1024;
export const BLOCKS_PER_PART = 2000;

function assertSize(size: number) {
  if (!Number.isSafeInteger(size) || size <= 0) throw new RangeError(`invalid file size ${size}`);
}

export function blockCount(size: number): number {
  assertSize(size);
  return Math.ceil(size / PLAIN_BLOCK);
}

export function plainBlockLen(size: number, b: number): number {
  const n = blockCount(size);
  if (!Number.isInteger(b) || b < 0 || b >= n) throw new RangeError(`block ${b} outside 0..${n - 1}`);
  return b < n - 1 ? PLAIN_BLOCK : size - b * PLAIN_BLOCK;
}

export function partCount(size: number, bpp = BLOCKS_PER_PART): number {
  return Math.ceil(blockCount(size) / bpp);
}

export function partBlocks(size: number, p: number, bpp = BLOCKS_PER_PART): { first: number; count: number } {
  const n = blockCount(size), parts = partCount(size, bpp);
  if (!Number.isInteger(p) || p < 0 || p >= parts) throw new RangeError(`part ${p} outside 0..${parts - 1}`);
  const first = p * bpp;
  return { first, count: Math.min(bpp, n - first) };
}

export function partSize(size: number, p: number, bpp = BLOCKS_PER_PART): number {
  const { first, count } = partBlocks(size, p, bpp);
  return (count - 1) * ENC_BLOCK + plainBlockLen(size, first + count - 1) + OVERHEAD;
}

export function pieceCount(encSize: number): number {
  return Math.ceil(encSize / PIECE);
}

export function blockPos(b: number, bpp = BLOCKS_PER_PART): { part: number; blockInPart: number; encOffset: number } {
  const blockInPart = b % bpp;
  return { part: Math.floor(b / bpp), blockInPart, encOffset: blockInPart * ENC_BLOCK };
}

export const partFileName = (fileIdHex: string, p: number) => `${fileIdHex}.${p}.bin`;
export const partCaption = (fileIdHex: string, p: number, total: number) => `tsp1 ${fileIdHex} ${p}/${total}`;

export function parsePartCaption(text: string): { fileId: string; part: number; total: number } | null {
  const m = /^tsp1 ([0-9a-f]{32}) (\d+)\/(\d+)$/.exec(text);
  if (!m) return null;
  const part = Number(m[2]), total = Number(m[3]);
  return part < total ? { fileId: m[1], part, total } : null;
}
