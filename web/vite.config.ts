import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
  "connect-src 'self' wss://*.web.telegram.org; media-src 'self'; worker-src 'self'; frame-src 'self'";
const csp = { name: "csp", apply: "build" as const,
  configResolved: (c: { env: Record<string, string> }) => {
    if (!c.env.VITE_API_ID || !c.env.VITE_API_HASH) throw new Error("Set VITE_API_ID and VITE_API_HASH before building");
  },
  transformIndexHtml: (html: string) => html.replace("<head>", `<head>\n  <meta http-equiv="Content-Security-Policy" content="${CSP}">`) };

export default defineConfig({
  base: "./",
  build: { target: "es2022" },
  plugins: [nodePolyfills(), csp],
  worker: { format: "es", plugins: () => [nodePolyfills()] },
  server: { host: true, allowedHosts: true },
});
