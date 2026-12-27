import { createWriteStream, existsSync, mkdirSync, statSync } from "node:fs";
import { chmod, unlink } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import makeWASocket, {
  Browsers,
  BufferJSON,
  DisconnectReason,
  downloadMediaMessage,
  getContentType,
  initAuthCreds,
  makeCacheableSignalKeyStore,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataTypeMap,
  type WAMessage,
  type WAMessageKey,
  type WASocket,
} from "baileys";
import { createCallManager, type Call, type CallManager, type IncomingCall } from "baileys-voip";
import pino from "pino";
import type { WhatsAppConfig } from "./config.js";
import { safeMediaPath } from "./gowa.js";
import { DOCUMENT_LIMIT, verifyAttachment, type WhatsAppAttachment } from "./media.js";
import { jidNumber, type WhatsAppMessage } from "./policy.js";
import type { VoiceCallOptions, WhatsAppBlockAction, WhatsAppChatAction, WhatsAppDeleteScope, WhatsAppTransport } from "./transport.js";

/** Node 24 built-in SQLite auth store matching Baileys production SignalKeyStore requirements
 * (transactional writes, BufferJSON serialization, listIds, cacheable wrapper). */
export function useNodeSqliteAuthState(dbPath: string): {
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  close: () => void;
} {
  mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS auth_kv (
      category TEXT NOT NULL,
      id TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (category, id)
    );`);
  const getStmt = db.prepare("SELECT value FROM auth_kv WHERE category=? AND id=?");
  const setStmt = db.prepare("INSERT INTO auth_kv (category, id, value) VALUES (?, ?, ?) ON CONFLICT(category, id) DO UPDATE SET value=excluded.value");
  const delStmt = db.prepare("DELETE FROM auth_kv WHERE category=? AND id=?");
  const listStmt = db.prepare("SELECT id FROM auth_kv WHERE category=?");

  const readCreds = (): AuthenticationCreds => {
    const row = getStmt.get("creds", "main") as { value?: string } | undefined;
    if (!row?.value) return initAuthCreds();
    return JSON.parse(row.value, BufferJSON.reviver) as AuthenticationCreds;
  };
  const creds = readCreds();
  const saveCreds = async (): Promise<void> => {
    setStmt.run("creds", "main", JSON.stringify(creds, BufferJSON.replacer));
  };

  const keys = {
    async get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]): Promise<{ [id: string]: SignalDataTypeMap[T] }> {
      const result: { [id: string]: SignalDataTypeMap[T] } = {};
      for (const id of ids) {
        const row = getStmt.get(String(type), id) as { value?: string } | undefined;
        if (!row?.value) continue;
        result[id] = JSON.parse(row.value, BufferJSON.reviver) as SignalDataTypeMap[T];
      }
      return result;
    },
    async set(data: Record<string, Record<string, unknown>>): Promise<void> {
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const [category, entries] of Object.entries(data)) {
          if (!entries) continue;
          for (const [id, value] of Object.entries(entries)) {
            if (value === null || value === undefined) delStmt.run(category, id);
            else setStmt.run(category, id, JSON.stringify(value, BufferJSON.replacer));
          }
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    async *listIds(type: keyof SignalDataTypeMap): AsyncIterable<string> {
      for (const row of listStmt.all(String(type)) as Array<{ id: string }>) {
        yield String(row.id);
      }
    },
  };

  return { state: { creds, keys }, saveCreds, close: () => db.close() };
}

/** Local searchable chat/message store for `whatsapp-access` CLI (chats, messages, download)
 * and `getMessage` retry lookup. */
export class BaileysHistoryStore {
  readonly db: DatabaseSync;
  constructor(dbPath: string) {
    mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS chats (
        jid TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        last_message_time INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS messages (
        chat_jid TEXT NOT NULL,
        id TEXT NOT NULL,
        sender_jid TEXT NOT NULL DEFAULT '',
        from_me INTEGER NOT NULL DEFAULT 0,
        timestamp INTEGER NOT NULL DEFAULT 0,
        body TEXT NOT NULL DEFAULT '',
        media_type TEXT,
        raw_json TEXT NOT NULL,
        PRIMARY KEY (chat_jid, id)
      );
      CREATE INDEX IF NOT EXISTS idx_messages_chat_ts ON messages(chat_jid, timestamp DESC);
      CREATE TABLE IF NOT EXISTS lid_map (
        lid TEXT PRIMARY KEY,
        pn TEXT NOT NULL
      );`);
  }

  recordLid(lid?: string | null, pn?: string | null): void {
    if (!lid || !pn) return;
    const cleanLid = lid.trim();
    const cleanPn = pn.trim();
    if (!cleanLid.endsWith("@lid") || !jidNumber(cleanPn)) return;
    this.db.prepare("INSERT INTO lid_map (lid, pn) VALUES (?, ?) ON CONFLICT(lid) DO UPDATE SET pn=excluded.pn")
      .run(cleanLid, jidNumber(cleanPn)! + "@s.whatsapp.net");
  }

  resolvePn(jid?: string | null): string | undefined {
    if (!jid) return undefined;
    if (jidNumber(jid)) return jidNumber(jid)! + "@s.whatsapp.net";
    if (!jid.endsWith("@lid")) return undefined;
    const row = this.db.prepare("SELECT pn FROM lid_map WHERE lid=?").get(jid) as { pn?: string } | undefined;
    return row?.pn;
  }

  upsertChat(jid: string, name?: string | null, lastMessageTime?: number): void {
    if (!jid || jid === "status@broadcast") return;
    const ts = Number.isFinite(lastMessageTime) ? Math.floor(lastMessageTime!) : 0;
    const cleanName = (name ?? "").trim();
    this.db.prepare(`INSERT INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        name = CASE WHEN excluded.name != '' THEN excluded.name ELSE chats.name END,
        last_message_time = MAX(chats.last_message_time, excluded.last_message_time)`)
      .run(jid, cleanName, ts);
  }

  upsertMessage(msg: WAMessage, canonicalChatJid?: string): void {
    const id = msg.key?.id;
    const rawChat = canonicalChatJid || msg.key?.remoteJid;
    if (!id || !rawChat || rawChat === "status@broadcast") return;
    const { body, mediaType } = extractContent(msg);
    const tsSec = Number(msg.messageTimestamp ?? 0);
    const tsMs = tsSec > 1e12 ? tsSec : tsSec * 1000;
    const sender = (msg.key?.participantAlt || msg.key?.participant || msg.key?.remoteJidAlt || msg.key?.remoteJid || "").trim();
    this.recordLid(msg.key?.remoteJid, msg.key?.remoteJidAlt);
    this.recordLid(msg.key?.participant, msg.key?.participantAlt);
    this.upsertChat(rawChat, !msg.key?.fromMe ? msg.pushName : undefined, tsMs);
    this.db.prepare(`INSERT INTO messages (chat_jid, id, sender_jid, from_me, timestamp, body, media_type, raw_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_jid, id) DO UPDATE SET
        body = CASE WHEN excluded.body != '' THEN excluded.body ELSE messages.body END,
        media_type = COALESCE(excluded.media_type, messages.media_type),
        raw_json = excluded.raw_json`)
      .run(rawChat, id, sender, msg.key?.fromMe ? 1 : 0, tsMs, body, mediaType ?? null, JSON.stringify(msg, BufferJSON.replacer));
  }

  getRawMessage(chatJid: string, id: string): WAMessage | undefined {
    let row = this.db.prepare("SELECT raw_json FROM messages WHERE chat_jid=? AND id=?").get(chatJid, id) as { raw_json?: string } | undefined;
    if (!row) row = this.db.prepare("SELECT raw_json FROM messages WHERE id=? LIMIT 1").get(id) as { raw_json?: string } | undefined;
    if (!row?.raw_json) return undefined;
    return JSON.parse(row.raw_json, BufferJSON.reviver) as WAMessage;
  }

  getChatName(chatJid: string): string | undefined {
    const row = this.db.prepare("SELECT name FROM chats WHERE jid=?").get(chatJid) as { name?: string } | undefined;
    return row?.name?.trim() || undefined;
  }

  updateMessageBody(chatJid: string, id: string, body: string): void {
    this.db.prepare("UPDATE messages SET body=? WHERE chat_jid=? AND id=?").run(body, chatJid, id);
  }

  lastMessagesForChat(chatJid: string): Array<{ key: WAMessageKey; messageTimestamp: number }> {
    const row = this.db.prepare("SELECT raw_json, timestamp FROM messages WHERE chat_jid=? ORDER BY timestamp DESC LIMIT 1").get(chatJid) as { raw_json?: string; timestamp?: number } | undefined;
    if (!row?.raw_json) return [];
    const parsed = JSON.parse(row.raw_json, BufferJSON.reviver) as WAMessage;
    if (!parsed?.key?.id || !parsed?.key?.remoteJid) return [];
    const rawTs = Number(parsed.messageTimestamp ?? (row.timestamp ? Math.floor(row.timestamp / 1000) : 0));
    const tsSec = rawTs > 1e12 ? Math.floor(rawTs / 1000) : rawTs;
    return [{ key: parsed.key, messageTimestamp: tsSec }];
  }

  listChats(search = "", offset = 0, limit = 100): Record<string, unknown> {
    const q = `%${search.trim().toLowerCase()}%`;
    const rows = search.trim()
      ? this.db.prepare("SELECT jid, name, last_message_time FROM chats WHERE lower(jid) LIKE ? OR lower(name) LIKE ? ORDER BY last_message_time DESC LIMIT ? OFFSET ?").all(q, q, limit, offset)
      : this.db.prepare("SELECT jid, name, last_message_time FROM chats ORDER BY last_message_time DESC LIMIT ? OFFSET ?").all(limit, offset);
    return {
      data: (rows as Array<{ jid: string; name: string; last_message_time: number }>).map((r) => ({
        jid: r.jid,
        name: r.name,
        last_message_time: r.last_message_time ? new Date(r.last_message_time).toISOString() : null,
      })),
    };
  }

  listMessages(chatJid: string, search = "", offset = 0, limit = 100): Record<string, unknown> {
    const q = `%${search.trim().toLowerCase()}%`;
    const rows = search.trim()
      ? this.db.prepare("SELECT id, chat_jid, sender_jid, from_me, timestamp, body, media_type FROM messages WHERE chat_jid=? AND lower(body) LIKE ? ORDER BY timestamp DESC LIMIT ? OFFSET ?").all(chatJid, q, limit, offset)
      : this.db.prepare("SELECT id, chat_jid, sender_jid, from_me, timestamp, body, media_type FROM messages WHERE chat_jid=? ORDER BY timestamp DESC LIMIT ? OFFSET ?").all(chatJid, limit, offset);
    return {
      data: (rows as Array<{ id: string; chat_jid: string; sender_jid: string; from_me: number; timestamp: number; body: string; media_type: string | null }>).map((r) => ({
        id: r.id,
        chat_jid: r.chat_jid,
        sender_jid: r.sender_jid,
        is_from_me: r.from_me === 1,
        timestamp: r.timestamp ? new Date(r.timestamp).toISOString() : null,
        content: r.body,
        media_type: r.media_type,
      })),
    };
  }

  close(): void { this.db.close(); }
}

function unwrapMessageContent(content: WAMessage["message"]): WAMessage["message"] {
  let cur = content;
  for (let i = 0; i < 4 && cur; i++) {
    if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
    else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
    else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
    else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
    else break;
  }
  return cur;
}

export function extractContent(msg: WAMessage): { body: string; mediaType?: string; fileName?: string } {
  const inner = unwrapMessageContent(msg.message);
  if (!inner) return { body: "" };
  const type = getContentType(inner);
  if (type === "conversation") return { body: String(inner.conversation ?? "") };
  if (type === "extendedTextMessage") return { body: String(inner.extendedTextMessage?.text ?? "") };
  if (type === "imageMessage") return { body: String(inner.imageMessage?.caption ?? ""), mediaType: "image" };
  if (type === "videoMessage") return { body: String(inner.videoMessage?.caption ?? ""), mediaType: "video" };
  if (type === "audioMessage") return { body: "", mediaType: "audio" };
  if (type === "documentMessage") {
    return {
      body: String(inner.documentMessage?.caption ?? ""),
      mediaType: "document",
      fileName: inner.documentMessage?.fileName || undefined,
    };
  }
  return { body: "" };
}

function guessMime(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  const map: Record<string, string> = {
    ".mp4": "video/mp4", ".mov": "video/quicktime", ".mkv": "video/x-matroska", ".webm": "video/webm",
    ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".flac": "audio/flac",
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif",
    ".pdf": "application/pdf", ".txt": "text/plain", ".json": "application/json", ".zip": "application/zip",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  };
  return map[ext] ?? "application/octet-stream";
}

function safeFileSegment(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "file";
}

export function normalizeBaileysMessage(
  msg: WAMessage,
  config: WhatsAppConfig,
  resolveLid: (jid?: string | null) => string | undefined,
  now = Date.now(),
): WhatsAppMessage | undefined {
  const id = msg.key?.id;
  const remote = msg.key?.remoteJid;
  if (!id || !remote || remote === "status@broadcast") return undefined;
  const fromMe = Boolean(msg.key?.fromMe);
  const { body, mediaType } = extractContent(msg);
  if (!body && !mediaType) return undefined;
  const tsRaw = Number(msg.messageTimestamp ?? 0);
  const timestamp = tsRaw > 1e12 ? tsRaw : tsRaw * 1000;

  const altRemote = msg.key?.remoteJidAlt || resolveLid(remote);
  const altPart = msg.key?.participantAlt || resolveLid(msg.key?.participant);
  const chatPn = jidNumber(remote) ?? jidNumber(altRemote);
  const chatId = chatPn ? `${chatPn}@s.whatsapp.net` : remote;
  const senderPn = fromMe ? config.number : (jidNumber(msg.key?.participant) ?? jidNumber(altPart) ?? chatPn);
  const sender = senderPn ? `${senderPn}@s.whatsapp.net` : (msg.key?.participant || remote);

  const normalized: WhatsAppMessage = {
    id,
    chatId,
    sender,
    fromMe,
    timestamp: Number.isFinite(timestamp) ? timestamp : 0,
    body: body.slice(0, 100_000),
    ...(mediaType ? { mediaType } : {}),
  };

  // Enforce the exact same security & freshness policy as parseWebhook:
  // groups, stale messages (>10 min), and future timestamps never become instructions.
  if (remote.endsWith("@g.us") || !Number.isFinite(timestamp) || now - timestamp > 10 * 60_000 || timestamp - now > 120_000) {
    return normalized;
  }
  if (fromMe) {
    if (chatPn === config.number) {
      normalized.ownerChat = config.number + "@s.whatsapp.net";
    }
  } else if (senderPn && config.owners.includes(senderPn) && (!chatPn || chatPn === senderPn)) {
    normalized.ownerChat = senderPn + "@s.whatsapp.net";
  } else if (senderPn && config.guests?.some((g) => g.number === senderPn) && (!chatPn || chatPn === senderPn)) {
    normalized.ownerChat = senderPn + "@s.whatsapp.net";
    normalized.guest = true;
  }
  return normalized;
}

export interface BaileysClientOptions {
  directory: string;
  outgoingRoot: string;
  onMessage?: (message: WhatsAppMessage) => void;
  onIncomingCall?: (offer: IncomingCall, resolvePn: (jid?: string | null) => string | undefined) => void | Promise<void>;
  onOutgoingCall?: (call: Call, targetChat: string, options?: VoiceCallOptions) => void;
}

export class BaileysClient implements WhatsAppTransport {
  private sock?: WASocket;
  private callManager?: CallManager;
  private auth?: ReturnType<typeof useNodeSqliteAuthState>;
  readonly history: BaileysHistoryStore;
  private readonly mediaRoot: string;
  private readonly baileysRoot: string;
  private readonly logger = pino({ level: "warn" });
  private connected = false;
  private latestQr?: string;
  private closing = false;
  private reopeningForPairing = false;
  private reconnectTimer?: NodeJS.Timeout;
  private reconnectAttempts = 0;
  private qrWaiters: Array<() => void> = [];

  constructor(readonly config: WhatsAppConfig, private readonly options: BaileysClientOptions) {
    this.baileysRoot = path.join(options.directory, "baileys");
    this.mediaRoot = path.join(this.baileysRoot, "media");
    mkdirSync(this.mediaRoot, { recursive: true, mode: 0o700 });
    this.history = new BaileysHistoryStore(path.join(this.baileysRoot, "history.db"));
  }

  async start(): Promise<void> {
    this.closing = false;
    if (!this.auth) {
      this.auth = useNodeSqliteAuthState(path.join(this.baileysRoot, "auth.db"));
    }
    await this.openSocket();
  }

  private async openSocket(): Promise<void> {
    if (this.closing || !this.auth) return;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    const { state, saveCreds } = this.auth;
    // Clear stale unregistered pairing creds so an expired attempt never wedges a fresh login.
    if (!state.creds.registered && (state.creds.me || state.creds.pairingCode)) {
      state.creds.me = undefined;
      state.creds.pairingCode = undefined;
      await saveCreds().catch(() => {});
    }
    const sock = makeWASocket({
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, this.logger),
      },
      logger: this.logger,
      browser: Browsers.macOS("Chrome"),
      qrTimeout: 60_000,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      getMessage: async (key: WAMessageKey) => {
        if (!key.id || !key.remoteJid) return undefined;
        const raw = this.history.getRawMessage(key.remoteJid, key.id);
        return raw?.message ?? undefined;
      },
    });
    this.sock = sock;

    sock.ev.on("creds.update", () => { void saveCreds().catch(() => {}); });

    sock.ev.on("connection.update", (update) => {
      if (this.sock !== sock) return;
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        this.latestQr = qr;
        const waiters = this.qrWaiters.splice(0);
        for (const resolve of waiters) resolve();
      }
      if (connection === "open") {
        this.connected = true;
        this.latestQr = undefined;
        this.reconnectAttempts = 0;
        const me = jidNumber(sock.user?.id);
        console.log(`TeleCode WhatsApp (Baileys) connected${me ? ` as +${me}` : ""}.`);
        this.attachCallManager(sock);
      } else if (connection === "close") {
        this.connected = false;
        void this.callManager?.destroy().catch(() => {});
        this.callManager = undefined;
        if (this.closing || this.reopeningForPairing) return;
        const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        if (loggedOut) {
          console.error("TeleCode WhatsApp (Baileys) logged out. Re-pair with: npm run whatsapp -- pair-code");
          return;
        }
        const isRestartRequired = statusCode === DisconnectReason.restartRequired;
        const delayMs = isRestartRequired
          ? 200
          : Math.min(30_000, 1500 * Math.pow(2, Math.min(this.reconnectAttempts++, 5)));
        console.warn(`TeleCode WhatsApp (Baileys) disconnected (code=${statusCode ?? "?"}); reconnecting in ${isRestartRequired ? "0.2s" : `${Math.round(delayMs / 1000)}s`}.`);
        this.reconnectTimer = setTimeout(() => { void this.openSocket().catch(() => {}); }, delayMs);
        this.reconnectTimer.unref?.();
      }
    });

    sock.ev.on("messaging-history.set", ({ chats, contacts, messages }) => {
      for (const contact of contacts ?? []) {
        this.history.recordLid(contact.lid, contact.phoneNumber || contact.id);
        const jid = this.history.resolvePn(contact.id) ?? contact.id;
        if (jid) this.history.upsertChat(jid, contact.name || contact.notify || undefined);
      }
      for (const chat of chats ?? []) {
        const jid = this.history.resolvePn(chat.id) ?? chat.id;
        if (jid) this.history.upsertChat(jid, chat.name || undefined, Number(chat.conversationTimestamp ?? 0) * 1000);
      }
      for (const msg of messages ?? []) {
        const remote = msg.key?.remoteJid;
        const canonical = remote ? (this.history.resolvePn(msg.key?.remoteJidAlt || remote) ?? remote) : undefined;
        this.history.upsertMessage(msg, canonical);
      }
    });

    sock.ev.on("contacts.upsert", (contacts) => {
      for (const contact of contacts) {
        this.history.recordLid(contact.lid, contact.phoneNumber || contact.id);
        const jid = this.history.resolvePn(contact.id) ?? contact.id;
        if (jid) this.history.upsertChat(jid, contact.name || contact.notify || undefined);
      }
    });

    sock.ev.on("messages.upsert", ({ messages, type }) => {
      for (const msg of messages) {
        this.history.recordLid(msg.key?.remoteJid, msg.key?.remoteJidAlt);
        this.history.recordLid(msg.key?.participant, msg.key?.participantAlt);
        const remote = msg.key?.remoteJid;
        const canonical = remote ? (this.history.resolvePn(msg.key?.remoteJidAlt || remote) ?? remote) : undefined;
        this.history.upsertMessage(msg, canonical);
        if (type !== "notify") continue;
        const normalized = normalizeBaileysMessage(msg, this.config, (jid) => this.history.resolvePn(jid));
        if (normalized) this.options.onMessage?.(normalized);
      }
    });
  }

  private attachCallManager(sock: WASocket): void {
    if (this.config.voiceCalls?.enabled === false) return;
    try {
      void this.callManager?.destroy().catch(() => {});
      const calls = createCallManager(sock);
      this.callManager = calls;
      calls.on("error", (err) => {
        console.error("WhatsApp voice call error:", err instanceof Error ? err.message : String(err));
      });
      calls.on("incoming", (offer) => {
        if (!this.options.onIncomingCall) return;
        void Promise.resolve(this.options.onIncomingCall(offer, (jid) => this.history.resolvePn(jid))).catch((err) => {
          console.error("Incoming WhatsApp call handler failed:", err instanceof Error ? err.message : String(err));
        });
      });
    } catch (err) {
      console.warn("WhatsApp baileys-voip call manager unavailable:", err instanceof Error ? err.message : String(err));
    }
  }

  async assertAccount(): Promise<void> {
    if (!this.sock || !this.connected) {
      throw new Error("WhatsApp (Baileys) is not connected. Complete Linked Devices pairing first (npm run whatsapp -- pair-code).");
    }
    const number = jidNumber(this.sock.user?.id);
    if (number !== this.config.number) {
      throw new Error("The linked WhatsApp account does not match the configured test number. Sending is blocked.");
    }
  }

  async send(chat: string, text: string, messageId?: string, replyTo?: string): Promise<string> {
    await this.assertAccount();
    let quoted: WAMessage | undefined;
    if (replyTo) {
      quoted = this.history.getRawMessage(chat, replyTo);
      if (!quoted) throw new Error("Quoted message not found in local Baileys store.");
    }
    const opts = (messageId || quoted) ? { ...(messageId ? { messageId } : {}), ...(quoted ? { quoted } : {}) } : undefined;
    const sent = await this.sock!.sendMessage(chat, { text }, opts);
    const id = sent?.key?.id;
    if (!id) throw new Error("WhatsApp did not return a sent message ID. Delivery is uncertain; do not retry automatically.");
    if (messageId && id !== messageId) throw new Error("Baileys did not honor the reserved WhatsApp message ID. Do not retry automatically.");
    if (sent) this.history.upsertMessage(sent, chat);
    return id;
  }

  async edit(chat: string, messageId: string, text: string): Promise<void> {
    await this.assertAccount();
    const stored = this.history.getRawMessage(chat, messageId);
    const key: WAMessageKey = stored?.key?.fromMe ? stored.key : { remoteJid: chat, id: messageId, fromMe: true };
    await this.sock!.sendMessage(chat, { text, edit: key });
    this.history.updateMessageBody(chat, messageId, text);
  }

  async deleteMessage(chat: string, messageId: string, scope: WhatsAppDeleteScope): Promise<void> {
    await this.assertAccount();
    const stored = this.history.getRawMessage(chat, messageId);
    const key: WAMessageKey = stored?.key ?? { remoteJid: chat, id: messageId, fromMe: true };
    if (scope === "everyone") {
      await this.sock!.sendMessage(chat, { delete: key });
      return;
    }
    const rawTs = Number(stored?.messageTimestamp ?? Math.floor(Date.now() / 1000));
    const timestamp = rawTs > 1e12 ? Math.floor(rawTs / 1000) : rawTs;
    await this.sock!.chatModify({ deleteForMe: { deleteMedia: false, key, timestamp } }, chat);
  }

  async starMessage(chat: string, messageId: string, star: boolean): Promise<void> {
    await this.assertAccount();
    const stored = this.history.getRawMessage(chat, messageId);
    await this.sock!.star(chat, [{ id: messageId, fromMe: Boolean(stored?.key?.fromMe) }], star);
  }

  async setBlockStatus(chat: string, action: WhatsAppBlockAction): Promise<void> {
    await this.assertAccount();
    await this.sock!.updateBlockStatus(chat, action);
  }

  async blocklist(): Promise<string[]> {
    await this.assertAccount();
    const list = await this.sock!.fetchBlocklist();
    return list.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
  }

  async chatAction(chat: string, action: WhatsAppChatAction): Promise<void> {
    await this.assertAccount();
    if (action.kind === "archive" || action.kind === "unarchive") {
      const lastMessages = this.history.lastMessagesForChat(chat);
      if (!lastMessages.length) throw new Error("No stored messages found for this chat; Baileys requires a message reference to archive or unarchive.");
      await this.sock!.chatModify({ archive: action.kind === "archive", lastMessages }, chat);
      return;
    }
    if (action.kind === "mute") {
      await this.sock!.chatModify({ mute: action.muteEndMs }, chat);
      return;
    }
    if (action.kind === "unmute") {
      await this.sock!.chatModify({ mute: null }, chat);
      return;
    }
    if (action.kind === "pin" || action.kind === "unpin") {
      await this.sock!.chatModify({ pin: action.kind === "pin" }, chat);
      return;
    }
    if (action.kind === "mark-read") {
      if (action.messageId) {
        const stored = this.history.getRawMessage(chat, action.messageId);
        const key: WAMessageKey = stored?.key ?? { remoteJid: chat, id: action.messageId, fromMe: false };
        await this.sock!.readMessages([key]);
        return;
      }
      const lastMessages = this.history.lastMessagesForChat(chat);
      if (!lastMessages.length) throw new Error("No stored messages found for this chat; pass --message MESSAGE_ID or wait for a message in local history.");
      await this.sock!.readMessages(lastMessages.map((m) => m.key));
      await this.sock!.chatModify({ markRead: true, lastMessages }, chat);
      return;
    }
    if (action.kind === "mark-unread") {
      const lastMessages = this.history.lastMessagesForChat(chat);
      if (!lastMessages.length) throw new Error("No stored messages found for this chat; Baileys requires a message reference to mark a chat unread.");
      await this.sock!.chatModify({ markRead: false, lastMessages }, chat);
    }
  }

  async contactInfo(chat: string): Promise<Record<string, unknown>> {
    await this.assertAccount();
    const isGroup = chat.endsWith("@g.us");
    const [existsList, profilePictureUrl, status, disappearingDuration] = await Promise.all([
      isGroup ? Promise.resolve(undefined) : this.sock!.onWhatsApp(chat).catch(() => undefined),
      this.sock!.profilePictureUrl(chat, "image").catch(() => undefined),
      isGroup ? Promise.resolve(undefined) : this.sock!.fetchStatus(chat).catch(() => undefined),
      isGroup ? Promise.resolve(undefined) : this.sock!.fetchDisappearingDuration(chat).catch(() => undefined),
    ]);
    const match = Array.isArray(existsList) ? existsList[0] : undefined;
    return {
      jid: match?.jid ?? chat,
      name: this.history.getChatName(chat) ?? null,
      exists: match ? Boolean(match.exists) : null,
      profilePictureUrl: profilePictureUrl ?? null,
      status: status ?? null,
      disappearingDuration: disappearingDuration ?? null,
    };
  }

  async privacySettings(): Promise<Record<string, string>> {
    await this.assertAccount();
    return await this.sock!.fetchPrivacySettings(true);
  }

  async groups(): Promise<Record<string, unknown>> {
    await this.assertAccount();
    const participating = await this.sock!.groupFetchAllParticipating();
    return {
      data: Object.values(participating).map((group) => ({
        id: group.id,
        subject: group.subject,
        size: group.size ?? group.participants?.length ?? 0,
        owner: group.owner ?? null,
        creation: group.creation ? new Date(group.creation * 1000).toISOString() : null,
        desc: group.desc ?? null,
        announce: Boolean(group.announce),
        restrict: Boolean(group.restrict),
      })),
    };
  }

  async groupInfo(chat: string): Promise<Record<string, unknown>> {
    await this.assertAccount();
    if (!chat.endsWith("@g.us")) throw new Error("Group metadata requires a group JID ending in @g.us.");
    return { data: await this.sock!.groupMetadata(chat) };
  }

  async sendDocument(chat: string, file: WhatsAppAttachment, caption = "", messageId?: string, replyTo?: string): Promise<string> {
    await verifyAttachment(file, this.options.outgoingRoot);
    await this.assertAccount();
    let quoted: WAMessage | undefined;
    if (replyTo) {
      quoted = this.history.getRawMessage(chat, replyTo);
      if (!quoted) throw new Error("Quoted message not found in local Baileys store.");
    }
    const sent = await this.sock!.sendMessage(
      chat,
      {
        document: { url: file.path },
        fileName: file.fileName,
        mimetype: guessMime(file.fileName),
        ...(caption ? { caption } : {}),
      },
      {
        ...(messageId ? { messageId } : {}),
        ...(quoted ? { quoted } : {}),
        mediaUploadTimeoutMs: 120_000,
      },
    );
    const id = sent?.key?.id;
    if (!id) throw new Error("WhatsApp returned no document message ID. Check delivery before retrying.");
    if (messageId && id !== messageId) throw new Error("Baileys returned an unexpected document message ID. Do not retry automatically.");
    if (sent) this.history.upsertMessage(sent, chat);
    return id;
  }

  async presence(type: "available" | "unavailable"): Promise<void> {
    if (!this.sock || !this.connected) return;
    await this.sock.sendPresenceUpdate(type);
  }

  async chatPresence(chat: string, action: "start" | "stop"): Promise<void> {
    if (!this.sock || !this.connected) return;
    await this.sock.sendPresenceUpdate(action === "start" ? "composing" : "paused", chat);
  }

  async react(chat: string, messageId: string, emoji: string): Promise<void> {
    await this.assertAccount();
    const stored = this.history.getRawMessage(chat, messageId);
    const key: WAMessageKey = stored?.key ?? { remoteJid: chat, id: messageId, fromMe: false };
    await this.sock!.sendMessage(chat, { react: { text: emoji, key } });
  }

  async chats(search = "", offset = 0): Promise<Record<string, unknown>> {
    await this.assertAccount();
    return this.history.listChats(search, offset);
  }

  async messages(chat: string, search = "", offset = 0): Promise<Record<string, unknown>> {
    await this.assertAccount();
    return this.history.listMessages(chat, search, offset);
  }

  async download(messageId: string, chat: string): Promise<{ path: string; mediaType: string }> {
    await this.assertAccount();
    const raw = this.history.getRawMessage(chat, messageId);
    if (!raw?.message) throw new Error("WhatsApp message not found in local Baileys store.");
    const { mediaType, fileName } = extractContent(raw);
    const ext = fileName ? path.extname(fileName) : mediaType === "audio" ? ".ogg" : mediaType === "image" ? ".jpg" : mediaType === "video" ? ".mp4" : ".bin";
    const baseName = fileName ? safeFileSegment(path.basename(fileName, ext)) : safeFileSegment(messageId);
    const dest = path.join(this.mediaRoot, `${safeFileSegment(messageId)}-${baseName}${ext}`);

    if (!existsSync(dest)) {
      const stream = await downloadMediaMessage(
        raw,
        "stream",
        {},
        { logger: this.logger, reuploadRequest: this.sock!.updateMediaMessage },
      );
      let bytes = 0;
      const limiter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytes += chunk.length;
          if (bytes > DOCUMENT_LIMIT) { cb(new Error("WhatsApp media exceeded the 2 GB limit.")); return; }
          cb(null, chunk);
        },
      });
      try {
        await pipeline(stream, limiter, createWriteStream(dest, { mode: 0o600 }));
        await chmod(dest, 0o600).catch(() => {});
      } catch (err) {
        await unlink(dest).catch(() => {});
        throw err;
      }
    }
    const stat = statSync(dest);
    if (!stat.isFile() || stat.size <= 0) throw new Error("Downloaded WhatsApp media file is empty.");
    return { path: safeMediaPath(this.mediaRoot, dest), mediaType: mediaType ?? "file" };
  }

  async requestPairingCode(phone: string): Promise<string> {
    if (!this.auth) throw new Error("Baileys transport is not started yet.");
    if (this.connected && this.auth.state.creds.registered) {
      throw new Error("This Baileys slot is already paired and connected. Check status before re-pairing.");
    }
    const digits = phone.replace(/^\+/, "").replace(/\D/g, "");
    if (!/^[1-9]\d{6,14}$/.test(digits)) throw new Error("Valid international phone number required for pairing code.");

    // Always spin up a brand-new unpaired socket right before requesting a code so the user gets
    // the full 6-minute QR/pairing lifetime rather than whatever remained on an older socket.
    this.reopeningForPairing = true;
    try {
      if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
      this.latestQr = undefined;
      try { this.sock?.end(undefined); } catch {}
      this.sock = undefined;
      await this.openSocket();
    } finally {
      this.reopeningForPairing = false;
    }

    if (!this.latestQr) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.qrWaiters = this.qrWaiters.filter((fn) => fn !== onQr);
          reject(new Error("Timed out waiting for WhatsApp pairing handshake."));
        }, 15_000);
        const onQr = () => { clearTimeout(timer); resolve(); };
        this.qrWaiters.push(onQr);
      });
    }
    const sock = this.sock as WASocket | undefined;
    if (!sock) throw new Error("Baileys socket closed before pairing code could be requested.");
    return await sock.requestPairingCode(digits);
  }

  getQr(): string | undefined {
    return this.latestQr;
  }

  async placeVoiceCall(chat: string, options?: VoiceCallOptions): Promise<{ callId: string; chat: string }> {
    await this.assertAccount();
    if (!this.callManager) {
      throw new Error("WhatsApp voice calling (baileys-voip) is not ready yet.");
    }
    const call = await this.callManager.place(chat);
    this.options.onOutgoingCall?.(call, chat, options);
    return { callId: call.id, chat };
  }

  connectionInfo(): Record<string, unknown> {
    return {
      backend: "baileys",
      connected: this.connected,
      registered: Boolean(this.auth?.state.creds.registered),
      hasQr: Boolean(this.latestQr),
      voiceCallsReady: Boolean(this.callManager),
      account: jidNumber(this.sock?.user?.id) ?? null,
    };
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    this.connected = false;
    try { await this.callManager?.destroy(); } catch {}
    this.callManager = undefined;
    try { this.sock?.end(undefined); } catch {}
    this.sock = undefined;
    try { this.auth?.close(); } catch {}
    this.auth = undefined;
    try { this.history.close(); } catch {}
  }
}
