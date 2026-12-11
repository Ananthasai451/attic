import { TelegramClient, Api, utils } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { Logger, LogLevel } from "telegram/extensions/Logger.js";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { checkPassphrase, createVault, deriveKeys, encodeHeader, unlockVault, type Keys } from "@attic/core";
import { retry as coreRetry, errText, scanDialogs, type Vault } from "@attic/core/telegram.ts";
export { errText, openVault, listRecords, type Vault, type Entry } from "@attic/core/telegram.ts";

export const CONFIG_DIR = process.platform === "win32"
  ? join(process.env.APPDATA ?? homedir(), "attic")
  : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "attic");
const CONFIG = join(CONFIG_DIR, "config.json");
const SESSION = join(CONFIG_DIR, "session");
export const UPLOADS = join(CONFIG_DIR, "uploads");

export function writePrivate(path: string, data: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path + ".tmp", data, { mode: 0o600 });
  renameSync(path + ".tmp", path);
}

export const log = (s: string) => process.stdout.write(`\r\x1b[K${s}\n`);
export const human = (n: number) => n >= 1 << 30 ? `${(n / 2 ** 30).toFixed(1)} GiB` : `${(n / 2 ** 20).toFixed(1)} MiB`;

export function ask(question: string, hidden = false): Promise<string> {
  const stdin = process.stdin;
  process.stdout.write(question);
  return new Promise((resolve) => {
    let s = "";
    const finish = () => {
      stdin.off("data", onData);
      if (stdin.isTTY) try { stdin.setRawMode(false); } catch {}
      stdin.pause();
      process.stdout.write("\n");
    };
    const onData = (chunk: string) => {
      for (const c of chunk) {
        if (c === "\r" || c === "\n") { finish(); return resolve(s.trim()); }
        if (c === "\u0003") { finish(); process.exit(130); }
        if (c === "\u007f" || c === "\b") {
          if (s) { s = s.slice(0, -1); if (!hidden) process.stdout.write("\b \b"); }
          continue;
        }
        s += c;
        if (!hidden) process.stdout.write(c);
      }
    };
    if (stdin.isTTY) {
      try { stdin.setRawMode(true); }
      catch {
        if (hidden) process.stdout.write("\n(this terminal can't hide typing: what you type will be visible; set TS_PASSPHRASE to avoid typing it)\n");
      }
    }
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    stdin.resume();
  });
}

export async function newPassphrase(env: string | undefined, repeatPrompt: string): Promise<string> {
  const pass = env ?? (await ask("New passphrase: ", true));
  checkPassphrase(pass);
  if (env === undefined && (await ask(repeatPrompt, true)) !== pass) throw new Error("passphrases differ");
  return pass;
}

type Config = { apiId: number; apiHash: string };

async function loadConfig(): Promise<Config> {
  if (existsSync(CONFIG)) return JSON.parse(readFileSync(CONFIG, "utf8"));
  console.log("Telegram API credentials: https://my.telegram.org → API development tools");
  const apiId = Number(await ask("api_id: ")), apiHash = await ask("api_hash: ");
  if (!Number.isInteger(apiId) || !/^[0-9a-f]{32}$/.test(apiHash)) throw new Error("invalid api_id / api_hash");
  writePrivate(CONFIG, JSON.stringify({ apiId, apiHash }));
  return { apiId, apiHash };
}

function newClient(cfg: Config, session: string) {
  return new TelegramClient(new StringSession(session), cfg.apiId, cfg.apiHash, {
    connectionRetries: Infinity, autoReconnect: true, floodSleepThreshold: 0, baseLogger: new Logger(LogLevel.ERROR),
  });
}

export async function login() {
  const cfg = await loadConfig();
  const c = newClient(cfg, "");
  await c.start({
    phoneNumber: () => ask("Phone (+countrycode): "),
    phoneCode: () => ask("Login code (sent to your Telegram app): "),
    password: () => ask("2FA password: ", true),
    onError: (e) => console.error(e.message),
  });
  writePrivate(SESSION, c.session.save() as unknown as string);
  console.log(`Logged in. Session saved to ${SESSION} (full account access: keep it private).`);
  await c.destroy();
}

export type Pool = TelegramClient[];

export async function connect(n = 1): Promise<Pool> {
  if (!existsSync(SESSION)) throw new Error("not logged in: run `attic login`");
  const cfg = await loadConfig(), session = readFileSync(SESSION, "utf8");
  const pool = Array.from({ length: n }, () => newClient(cfg, session));
  await Promise.all(pool.map((c) => c.connect()));
  if (!(await pool[0].checkAuthorization())) throw new Error("session revoked: run `attic login`");
  return pool;
}

export async function runPool<T>(pool: Pool, inflight: number, items: T[], job: (c: TelegramClient, item: T) => Promise<void>) {
  let next = 0, failed = false;
  const worker = async (c: TelegramClient) => {
    while (!failed && next < items.length) {
      try { await job(c, items[next++]); } catch (e) { failed = true; throw e; }
    }
  };
  await Promise.all(pool.flatMap((c) => Array.from({ length: inflight }, () => worker(c))));
}

export const retry = <T>(what: string, fn: () => Promise<T>, limitMs?: number) => coreRetry(what, fn, limitMs, log);

async function createChannel(client: TelegramClient, title: string, about: string): Promise<Api.Channel> {
  for await (const d of client.iterDialogs({}))
    if (d.entity instanceof Api.Channel && d.entity.creator && d.entity.title === title && (!d.message || d.message.className === "MessageService")) return d.entity;
  try {
    const r = (await client.invoke(new Api.channels.CreateChannel({ title, about, broadcast: true }))) as Api.Updates;
    return r.chats[0] as Api.Channel;
  } catch (e) {
    if (/FLOOD/.test(errText(e))) throw new Error("Telegram limits how often an account can create channels. Try again in a few hours: init will pick up where it stopped.");
    throw e;
  }
}

export async function initVault(client: TelegramClient, name: string) {
  if ((await scanDialogs(client, name)).index) throw new Error(`vault "${name}" already exists`);
  console.log("Choose the vault passphrase. It encrypts everything and CANNOT be recovered:");
  console.log("lose it and everything in this vault is lost. Store it in a password manager.");
  const pass = await newPassphrase(process.env.TS_PASSPHRASE?.trim(), "Repeat passphrase: ");

  const data = await createChannel(client, `${name}-data`, "Attic: encrypted file parts");
  const index = await createChannel(client, `${name}-index`, "Attic: encrypted index");
  const header = await createVault(pass, utils.getPeerId(data));
  const text = encodeHeader(header);
  const msg = await client.sendMessage(index, { message: text });
  await client.pinMessage(index, msg, { notify: false });
  for (const ch of [index, data]) await client.invoke(new Api.messages.ToggleNoForwards({ peer: ch, enabled: true }));
  saveHeader(name, text);
  console.log(`Vault "${name}" created: channels "${name}-index" and "${name}-data".`);
}

export function saveHeader(vault: string, text: string) {
  const path = join(CONFIG_DIR, `${vault}-header.txt`);
  writePrivate(path, text + "\n");
  console.log(`Vault header backed up to ${path}: keep a copy with your passphrase.`);
}

export async function unlock(v: Vault): Promise<Keys> {
  const pass = process.env.TS_PASSPHRASE?.trim() ?? (await ask("Passphrase: ", true));
  return deriveKeys(await unlockVault(v.header, pass));
}
