self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("message", () => {});

const SAFE = { "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox" };
const rfc5987 = (s) => encodeURIComponent(s).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

async function askPage(clientId, url, range) {
  const page = (clientId && (await self.clients.get(clientId)))
    || (await self.clients.matchAll({ type: "window" })).find((c) => !new URL(c.url).pathname.includes("/v/"));
  if (!page) return { status: 503, headers: {}, body: null };
  const { port1, port2 } = new MessageChannel();
  const reply = new Promise((resolve) => { port1.onmessage = (m) => resolve(m.data); });
  page.postMessage({ url, range }, [port2]);
  return reply;
}

async function download(e, name, finished) {
  const first = await askPage(e.clientId, e.request.url, "bytes=0-");
  if (first.status !== 206) { finished(); return new Response("page not open or video not selected", { status: 503 }); }
  const total = Number(first.headers["Content-Range"].split("/")[1]);
  let pos = first.body.byteLength;
  const stream = new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(first.body)); if (pos >= total) { c.close(); finished(); } },
    async pull(c) {
      const r = await askPage(e.clientId, e.request.url, `bytes=${pos}-`);
      if (r.status !== 206) { finished(); return c.error(new Error(`page answered ${r.status}`)); }
      pos += r.body.byteLength;
      c.enqueue(new Uint8Array(r.body));
      if (pos >= total) { c.close(); finished(); }
    },
    cancel: finished,
  });
  return new Response(stream, { headers: {
    "Content-Type": "application/octet-stream", "Content-Length": String(total),
    "Content-Disposition": `attachment; filename*=UTF-8''${rfc5987(name)}`, ...SAFE,
  } });
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (!url.pathname.includes("/v/")) return;
  const name = url.searchParams.get("download");
  if (name === null) {
    return e.respondWith((async () => {
      const r = await askPage(e.clientId, e.request.url, e.request.headers.get("range"));
      return new Response(r.body, { status: r.status, headers: { ...r.headers, ...SAFE } });
    })());
  }
  let finished;
  e.waitUntil(new Promise((r) => { finished = r; }));
  e.respondWith(download(e, name, finished));
});
