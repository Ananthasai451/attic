import { Api, type TelegramClient } from "telegram";
import bigInt from "big-integer";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  baseName, changePassphrase, encodeHeader, encodeRecord, normalizePath, parsePartCaption, type Keys,
} from "@attic/core";
import { UPLOADS, ask, human, log, newPassphrase, saveHeader, type Entry, type Vault } from "./tg.ts";

async function confirm(question: string, yes: boolean) {
  if (yes) return;
  if ((await ask(`${question} [y/N] `)).toLowerCase() !== "y") throw new Error("cancelled");
}

async function deleteAll(client: TelegramClient, ch: Api.Channel, ids: number[]) {
  for (let i = 0; i < ids.length; i += 100) await client.deleteMessages(ch, ids.slice(i, i + 100), { revoke: true });
}

export async function mv(client: TelegramClient, v: Vault, keys: Keys, entries: Entry[], e: Entry, to: string) {
  const name = normalizePath(to.endsWith("/") ? to + baseName(e.rec.name) : to);
  if (name === e.rec.name) return log("nothing to do");
  if (entries.some((x) => x.rec.name === name)) throw new Error(`"${name}" already exists`);
  await client.editMessage(v.index, { message: e.msg, text: await encodeRecord(keys.meta, { ...e.rec, name }) });
  log(`${e.rec.name} → ${name}`);
}

export async function rm(client: TelegramClient, v: Vault, e: Entry, yes: boolean) {
  await confirm(`Delete "${e.rec.name}" (${human(e.rec.size)}) for good?`, yes);
  await deleteAll(client, v.index, [e.msg, ...e.dups]);
  await deleteAll(client, v.data, e.rec.parts.map((p) => p.msg));
  log(`deleted ${e.rec.name}`);
}

const GC_AGE_S = 48 * 3600;

export async function gc(client: TelegramClient, v: Vault, entries: Entry[], yes: boolean) {
  const used = new Set(entries.flatMap((e) => e.rec.parts.map((p) => p.msg)));
  if (existsSync(UPLOADS)) for (const f of readdirSync(UPLOADS).filter((f) => f.endsWith(".json"))) {
    let s: any;
    try { s = JSON.parse(readFileSync(join(UPLOADS, f), "utf8")); } catch { continue; }
    for (const p of Object.values<{ msg: number }>(s.sent ?? {})) used.add(p.msg);
  }
  const now = Date.now() / 1000, orphans: number[] = [];
  let bytes = 0, young = 0;
  for await (const m of client.iterMessages(v.data, {})) {
    if (!parsePartCaption(m.message ?? "") || used.has(m.id)) continue;
    if (now - m.date < GC_AGE_S) { young++; continue; }
    orphans.push(m.id);
    const doc = (m.media as Api.MessageMediaDocument | undefined)?.document;
    if (doc instanceof Api.Document) bytes += Number(doc.size);
  }
  if (young) log(`${young} unreferenced part(s) younger than 48 h kept: maybe another machine's upload in progress`);
  if (!orphans.length) return log("no orphan parts");
  await confirm(`Delete ${orphans.length} orphan part(s), ${human(bytes)}?`, yes);
  await deleteAll(client, v.data, orphans);
  log(`deleted ${orphans.length} orphan part(s)`);
}

const who = (u: Api.User) => u.username ? `@${u.username}` : `${[u.firstName, u.lastName].filter(Boolean).join(" ")} (id ${u.id})`;

export async function shareAdd(client: TelegramClient, v: Vault, user: string) {
  const u = await client.getEntity(user);
  if (!(u instanceof Api.User)) throw new Error(`${user} is not a user`);
  for (const ch of [v.index, v.data]) {
    const r = await client.invoke(new Api.channels.InviteToChannel({ channel: ch, users: [u] }));
    if (!(r instanceof Api.messages.InvitedUsers && r.missingInvitees.length)) continue;
    const link = await client.invoke(new Api.messages.ExportChatInvite({
      peer: ch, usageLimit: 1, expireDate: Math.floor(Date.now() / 1000) + 7 * 86400, title: `Attic ${who(u)}` }));
    log(`${who(u)} can't be added to ${ch.title} directly (their privacy settings). Send them this one-use link (valid 7 days):\n  ${(link as Api.ChatInviteExported).link}`);
  }
  log(`${who(u)} shared "${v.name}" (read-only). Give them the passphrase in person or via a password manager.`);
}

export async function shareRm(client: TelegramClient, v: Vault, user: string) {
  const u = await client.getEntity(user);
  if (!(u instanceof Api.User)) throw new Error(`${user} is not a user`);
  for (const ch of [v.index, v.data]) {
    for (const viewMessages of [true, false]) {
      await client.invoke(new Api.channels.EditBanned({
        channel: ch, participant: u, bannedRights: new Api.ChatBannedRights({ untilDate: 0, viewMessages }),
      }));
    }
  }
  log(`${who(u)} removed from "${v.name}". Consider \`attic passwd\` too.`);
}

export async function shareLs(client: TelegramClient, v: Vault) {
  const members = async (ch: Api.Channel) => {
    const r = await client.invoke(new Api.channels.GetParticipants({
      channel: ch, filter: new Api.ChannelParticipantsRecent(), offset: 0, limit: 200, hash: bigInt(0),
    })) as Api.channels.ChannelParticipants;
    const owner = new Set(r.participants.filter((p) => p instanceof Api.ChannelParticipantCreator).map((p) => String((p as any).userId)));
    return new Map(r.users.filter((u): u is Api.User => u instanceof Api.User && !owner.has(String(u.id))).map((u) => [String(u.id), u]));
  };
  const [idx, data] = [await members(v.index), await members(v.data)];
  const all = new Map([...idx, ...data]);
  if (!all.size) return log("not shared with anyone");
  for (const [id, u] of all) {
    const note = idx.has(id) && data.has(id) ? "" : `  (only in ${idx.has(id) ? v.index.title : v.data.title}: run share add again)`;
    log(`${who(u)}${note}`);
  }
}

export async function passwd(client: TelegramClient, v: Vault) {
  const old = process.env.TS_PASSPHRASE?.trim() ?? (await ask("Current passphrase: ", true));
  const next = await newPassphrase(process.env.TS_NEW_PASSPHRASE?.trim(), "Repeat new passphrase: ");
  const header = await changePassphrase(v.header, old, next);
  await client.editMessage(v.index, { message: v.headerMsg, text: encodeHeader(header) });
  saveHeader(v.name, encodeHeader(header));
  log(`passphrase of "${v.name}" changed. Tell your viewers the new one.`);
}
