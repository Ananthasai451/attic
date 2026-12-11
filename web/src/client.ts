import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { Logger, LogLevel } from "telegram/extensions/Logger.js";

const WEB_DC = ["", "pluto", "venus", "aurora", "vesta", "flora"];

export function newClient(session = "") {
  const s = new StringSession(session);
  if (s.dcId && /^[\d.:]+$/.test(s.serverAddress ?? "")) s.setDC(s.dcId, `${WEB_DC[s.dcId]}.web.telegram.org`, 443);
  return new TelegramClient(s, Number(import.meta.env.VITE_API_ID), import.meta.env.VITE_API_HASH,
  { connectionRetries: Infinity, autoReconnect: true, useWSS: true, floodSleepThreshold: 0, baseLogger: new Logger(LogLevel.ERROR) },
  );
}
