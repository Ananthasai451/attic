const MAX_SEGMENT = 255;
const MAX_PATH = 1024;
const utf8 = new TextEncoder();

export function normalizePath(input: string): string {
  const trimmed = input.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (trimmed === "") throw new Error("empty name");
  const segments = trimmed.split("/").map((s) => s.trim());
  for (const s of segments) {
    if (s === "") throw new Error(`empty folder name in "${input}"`);
    if (s === "." || s === "..") throw new Error(`"${s}" is not allowed in names`);
    if (/[\u0000-\u001f\u007f]/.test(s)) throw new Error("control characters are not allowed in names");
    if (utf8.encode(s).length > MAX_SEGMENT) throw new Error(`name part longer than ${MAX_SEGMENT} bytes`);
  }
  const path = segments.join("/");
  if (path.length > MAX_PATH) throw new Error(`name longer than ${MAX_PATH} characters`);
  return path;
}

export const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

export type Tree<T> = { folders: Record<string, Tree<T>>; files: T[] };

export function buildTree<T>(items: T[], pathOf: (item: T) => string): Tree<T> {
  const root: Tree<T> = { folders: {}, files: [] };
  for (const item of items) {
    const dirs = pathOf(item).split("/").slice(0, -1);
    let node = root;
    for (const dir of dirs) node = node.folders[dir] ??= { folders: {}, files: [] };
    node.files.push(item);
  }
  return root;
}
