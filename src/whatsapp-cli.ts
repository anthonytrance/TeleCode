import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.js";
import {
  CHATGPT_LIVE_VOICES,
  DEFAULT_CHATGPT_LIVE_VOICE,
  effectiveWhatsAppBackend,
  initializeWhatsApp,
  normalizeChatGptLiveVoice,
  readWhatsAppConfig,
  validateWhatsAppConfig,
  whatsappDirectory,
} from "./whatsapp/config.js";
import { GowaClient } from "./whatsapp/gowa.js";
import { localJsonRequest } from "./whatsapp/http.js";

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      workspace: { type: "string" }, number: { type: "string" }, owner: { type: "string" },
      "owner-chat": { type: "string" }, to: { type: "string" }, "text-file": { type: "string" },
      text: { type: "string" }, "reply-to": { type: "string" },
      file: { type: "string", multiple: true }, caption: { type: "string" }, requested: { type: "boolean" },
      chat: { type: "string" }, message: { type: "string" }, "message-file": { type: "string" },
      emoji: { type: "string" }, for: { type: "string" }, duration: { type: "string" },
      voice: { type: "string" }, search: { type: "string" }, offset: { type: "string" },
      approved: { type: "boolean" }, help: { type: "boolean" },
    },
  });
  const command = positionals[0];
  if (!command || values.help) {
    console.log("TeleCode WhatsApp: init --number TEST --owner ACTUAL; backend baileys|gowa; voice [NAME]; call [--to NUMBER] [--message TEXT | --message-file FILE] [--voice NAME]; configure-gowa; pair-code; pair-qr; status; chats; messages --chat JID; download --chat JID --message ID; contact --chat JID; privacy; groups; group --chat GROUP_JID; blocklist; block --chat JID --approved; unblock --chat JID --approved; draft --to NUMBER (--text-file FILE | --file FILE [--file FILE]) [--caption TEXT] [--reply-to MSG_ID] [--owner-chat JID]; deliver --owner-chat JID --file FILE --requested; confirm DRAFT_ID --approved; edit --chat JID --message ID (--text TEXT | --text-file FILE) --approved; delete --chat JID --message ID [--for everyone|me] --approved; react --chat JID --message ID --emoji EMOJI --approved; star|unstar --chat JID --message ID --approved; archive|unarchive|unmute|pin-chat|unpin-chat|mark-unread --chat JID --approved; mute --chat JID [--duration forever|8h|1w|SECONDS] --approved; mark-read --chat JID [--message ID] --approved. All commands accept --workspace DIR. The normal TeleCode bridge starts the listener and connector once configured.");
    return;
  }
  const workspace = path.resolve(values.workspace ?? loadConfig().workspace);
  const directory = whatsappDirectory(workspace);
  if (command === "init") {
    if (!values.number || !values.owner) throw new Error("Both --number TEST_NUMBER and --owner ACTUAL_NUMBER are required.");
    // Reserve two different ephemeral ports together, then persist their numbers.
    const servers = [createServer(), createServer()];
    try {
      const ports = await Promise.all(servers.map((s) => new Promise<number>((resolve, reject) => {
        s.once("error", reject); s.listen(0, "127.0.0.1", () => resolve((s.address() as { port: number }).port));
      })));
      initializeWhatsApp(directory, values.number, values.owner, ports[0], ports[1]);
    } finally { for (const server of servers) server.close(); }
    console.log("WhatsApp configuration created with two trusted owner routes. No account has been paired and no message has been sent.");
    return;
  }
  const config = readWhatsAppConfig(directory);
  if (!config) throw new Error("Run WhatsApp init first.");
  if (command === "backend") {
    const target = positionals[1];
    if (target !== "baileys" && target !== "gowa") throw new Error("Use: backend baileys | backend gowa");
    const next = validateWhatsAppConfig({ ...config, backend: target });
    writeFileSync(path.join(directory, "config.json"), JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    console.log(`WhatsApp backend set to ${target}. Restart TeleCode to apply (existing paired session files for the other backend are preserved).`);
    return;
  }
  if (command === "voice") {
    const target = positionals[1];
    if (!target) {
      const current = normalizeChatGptLiveVoice(config.voiceCalls?.voice) ?? DEFAULT_CHATGPT_LIVE_VOICE;
      console.log(JSON.stringify({ voice: current, available: [...CHATGPT_LIVE_VOICES] }, null, 2));
      return;
    }
    const chosen = normalizeChatGptLiveVoice(target);
    if (!chosen) throw new Error(`Unknown voice "${target}". Available: ${CHATGPT_LIVE_VOICES.join(", ")}.`);
    // Update live service if running (zero restart needed), and always persist to config.json.
    try {
      const live = await localJsonRequest(`http://127.0.0.1:${config.port}/voice`, "POST",
        { Authorization: `Bearer ${config.controlToken}`, "Content-Type": "application/json" }, { voice: chosen });
      if (live.status >= 200 && live.status < 300) {
        console.log(JSON.stringify(live.data, null, 2));
        return;
      }
    } catch {
      // Service may be stopped; fall back to direct config.json update below.
    }
    const next = validateWhatsAppConfig({ ...config, voiceCalls: { ...(config.voiceCalls ?? {}), voice: chosen } });
    writeFileSync(path.join(directory, "config.json"), JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    console.log(JSON.stringify({ voice: chosen, available: [...CHATGPT_LIVE_VOICES], restartRequired: false }, null, 2));
    return;
  }
  const gowa = new GowaClient(config);
  if (command === "configure-gowa") {
    const runtime = path.join(directory, "gowa");
    mkdirSync(runtime, { recursive: true, mode: 0o700 });
    const basic = Buffer.from(config.gowaAuthorization.slice(6), "base64").toString("utf8");
    const env = {
      APP_HOST: "127.0.0.1", APP_PORT: new URL(config.gowaUrl).port,
      APP_BASIC_AUTH: basic, APP_UI_ENABLED: "false", APP_UI_AUTO_UPDATE: "false", MCP_ENABLED: "false",
      WHATSAPP_AUTO_REPLY: "", WHATSAPP_AUTO_MARK_READ: "false", WHATSAPP_AUTO_DOWNLOAD_MEDIA: "false",
      WHATSAPP_PRESENCE_ON_CONNECT: "unavailable", WHATSAPP_PRESENCE_PULSE_ENABLED: "false",
      WHATSAPP_WEBHOOK: `http://127.0.0.1:${config.port}/webhook`, WHATSAPP_WEBHOOK_SECRET: config.webhookSecret,
      WHATSAPP_WEBHOOK_EVENTS: "message", WHATSAPP_WEBHOOK_IGNORE_JIDS: "@g.us",
      TELECODE_DOCUMENT_ROOT: path.join(directory, "outgoing"),
    };
    writeFileSync(path.join(runtime, ".env"), Object.entries(env).map(([key, value]) => `${key}=${value}`).join("\n") + "\n", { mode: 0o600 });
    console.log("Private GOWA configuration prepared. API is loopback-only; auto-replies, dashboard, presence pulses and public MCP are disabled.");
    return;
  }
  if (command === "pair-code" || command === "pair-qr") {
    if (effectiveWhatsAppBackend(config) === "baileys") {
      const route = command === "pair-code" ? "/pair-code" : "/pair-qr";
      const method = command === "pair-code" ? "POST" : "GET";
      const response = await localJsonRequest(`http://127.0.0.1:${config.port}${route}`, method,
        { Authorization: `Bearer ${config.controlToken}`, "Content-Type": "application/json" });
      if (response.status < 200 || response.status >= 300) {
        throw new Error((response.data as { error?: string }).error ?? `WhatsApp pairing failed (${response.status}).`);
      }
      console.log(JSON.stringify(response.data, null, 2));
      return;
    }
    const devices = await gowa.request<Array<{ id: string; jid?: string; phone_number?: string }> | null>("/devices");
    const existing = (devices ?? []).find((d) => d.id === config.deviceId);
    if (existing?.jid || existing?.phone_number) throw new Error("This slot is already paired. Check status before considering a re-pair.");
    if (!existing) await gowa.request("/devices", "POST", { device_id: config.deviceId });
    const result = command === "pair-code"
      ? await gowa.request(`/devices/${config.deviceId}/login/code?phone=${config.number}`, "POST")
      : await gowa.request(`/devices/${config.deviceId}/login`);
    // Pairing credentials are displayed only when this explicit command is run.
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  let route: string; let method = "GET"; let body: unknown;
  if (command === "status") route = "/status";
  else if (command === "call") {
    route = "/call";
    method = "POST";
    const opening = values["message-file"]
      ? readFileSync(values["message-file"], "utf8").trim()
      : values.message?.trim();
    body = {
      ...(values.to ? { to: values.to } : {}),
      ...(opening ? { message: opening } : {}),
      ...(values.voice ? { voice: values.voice } : {}),
    };
  }
  else if (command === "chats") route = `/chats?search=${encodeURIComponent(values.search ?? "")}&offset=${values.offset ?? "0"}`;
  else if (command === "messages") {
    if (!values.chat) throw new Error("--chat is required.");
    route = `/messages?chat=${encodeURIComponent(values.chat)}&search=${encodeURIComponent(values.search ?? "")}&offset=${values.offset ?? "0"}`;
  } else if (command === "download") {
    if (!values.chat || !values.message) throw new Error("Use --chat EXACT_JID --message MESSAGE_ID.");
    route = "/download"; method = "POST"; body = { chat: values.chat, messageId: values.message };
  } else if (command === "draft") {
    if (!values.to || (!values["text-file"] && !values.file?.length)) throw new Error("Use --to and --text-file or --file. Drafting sends nothing to the recipient.");
    route = "/draft"; method = "POST";
    body = {
      ownerChat: values["owner-chat"] ?? "telegram",
      to: values.to,
      text: values["text-file"] ? readFileSync(values["text-file"], "utf8") : values.caption ?? "",
      files: values.file,
      ...(values["reply-to"] ? { replyTo: values["reply-to"] } : {}),
    };
  } else if (command === "deliver") {
    if (!values["owner-chat"] || !values.file?.length || values.requested !== true) throw new Error("Use --owner-chat OWNER_JID --file LOCAL_FILE --requested only for attachments the owner explicitly asked to receive.");
    route = "/deliver"; method = "POST";
    body = { ownerChat: values["owner-chat"], files: values.file, caption: values.caption, requested: true };
  } else if (command === "apply-approval") {
    if (!values["owner-chat"] || !values.message) throw new Error("Use --owner-chat OWNER_JID --message ACTUAL_SIGNED_OWNER_MESSAGE_ID. This cannot create an approval.");
    route = "/apply-approval"; method = "POST"; body = { ownerChat: values["owner-chat"], messageId: values.message };
  } else if (command === "confirm") {
    if (values.approved !== true || !positionals[1]) throw new Error("Confirm only after the owner approves the exact recipient and final text. Supply DRAFT_ID --approved.");
    route = "/confirm"; method = "POST"; body = { id: positionals[1], approved: true };
  } else if (command === "blocklist") {
    route = "/blocklist";
  } else if (command === "block" || command === "unblock") {
    const target = values.chat ?? values.to ?? positionals[1];
    if (!target || values.approved !== true) throw new Error(`Use ${command} --chat NUMBER_OR_JID --approved after explicit owner approval.`);
    route = "/block"; method = "POST"; body = { chat: target, action: command, approved: true };
  } else if (command === "edit") {
    const editedText = values["text-file"] ? readFileSync(values["text-file"], "utf8") : values.text;
    if (!values.chat || !values.message || !editedText || values.approved !== true) {
      throw new Error("Use edit --chat EXACT_JID --message MESSAGE_ID (--text TEXT | --text-file FILE) --approved after explicit owner approval.");
    }
    route = "/edit"; method = "POST"; body = { chat: values.chat, messageId: values.message, text: editedText, approved: true };
  } else if (command === "delete") {
    const scope = values.for ?? "everyone";
    if (!values.chat || !values.message || (scope !== "everyone" && scope !== "me") || values.approved !== true) {
      throw new Error("Use delete --chat EXACT_JID --message MESSAGE_ID [--for everyone|me] --approved after explicit owner approval.");
    }
    route = "/delete"; method = "POST"; body = { chat: values.chat, messageId: values.message, scope, approved: true };
  } else if (command === "react") {
    if (!values.chat || !values.message || values.emoji === undefined || values.approved !== true) {
      throw new Error("Use react --chat EXACT_JID --message MESSAGE_ID --emoji EMOJI --approved (empty --emoji removes a reaction).");
    }
    route = "/react"; method = "POST"; body = { chat: values.chat, messageId: values.message, emoji: values.emoji, approved: true };
  } else if (command === "star" || command === "unstar") {
    if (!values.chat || !values.message || values.approved !== true) {
      throw new Error(`Use ${command} --chat EXACT_JID --message MESSAGE_ID --approved after explicit owner approval.`);
    }
    route = "/star"; method = "POST"; body = { chat: values.chat, messageId: values.message, star: command === "star", approved: true };
  } else if (command === "archive" || command === "unarchive" || command === "unmute" || command === "pin-chat" || command === "unpin-chat" || command === "mark-unread") {
    const target = values.chat ?? positionals[1];
    if (!target || values.approved !== true) {
      throw new Error(`Use ${command} --chat EXACT_JID --approved after explicit owner approval.`);
    }
    const kind = command === "pin-chat" ? "pin" : command === "unpin-chat" ? "unpin" : command;
    route = "/chat-action"; method = "POST"; body = { chat: target, kind, approved: true };
  } else if (command === "mute") {
    const target = values.chat ?? positionals[1];
    if (!target || values.approved !== true) {
      throw new Error("Use mute --chat EXACT_JID [--duration forever|8h|1w|SECONDS] --approved after explicit owner approval.");
    }
    const muteEndMs = parseMuteDuration(values.duration ?? "forever");
    route = "/chat-action"; method = "POST"; body = { chat: target, kind: "mute", muteEndMs, approved: true };
  } else if (command === "mark-read") {
    const target = values.chat ?? positionals[1];
    if (!target || values.approved !== true) {
      throw new Error("Use mark-read --chat EXACT_JID [--message MESSAGE_ID] --approved after explicit owner approval.");
    }
    route = "/chat-action"; method = "POST";
    body = { chat: target, kind: "mark-read", ...(values.message ? { messageId: values.message } : {}), approved: true };
  } else if (command === "contact") {
    const target = values.chat ?? values.to ?? positionals[1];
    if (!target) throw new Error("Use contact --chat NUMBER_OR_JID.");
    route = `/contact?chat=${encodeURIComponent(target)}`;
  } else if (command === "privacy") {
    route = "/privacy";
  } else if (command === "groups") {
    route = "/groups";
  } else if (command === "group") {
    const target = values.chat ?? positionals[1];
    if (!target) throw new Error("Use group --chat GROUP_JID.");
    route = `/group?chat=${encodeURIComponent(target)}`;
  } else throw new Error("Unknown WhatsApp command. Use --help.");
  const response = await localJsonRequest(`http://127.0.0.1:${config.port}${route}`, method,
    { Authorization: `Bearer ${config.controlToken}`, "Content-Type": "application/json" }, body);
  const result = response.data;
  if (response.status < 200 || response.status >= 300) throw new Error((result as { error?: string }).error ?? `WhatsApp request failed (${response.status}).`);
  console.log(JSON.stringify(result, null, 2));
}

function parseMuteDuration(raw: string): number {
  const value = raw.trim().toLowerCase();
  if (value === "forever" || value === "indefinite" || value === "-1") return -1;
  const unitMatch = /^(\d+)([smhdw])$/.exec(value);
  if (unitMatch) {
    const amount = Number(unitMatch[1]);
    const multipliers: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error("Invalid mute duration.");
    return Date.now() + amount * multipliers[unitMatch[2]];
  }
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new Error("Invalid mute duration.");
    return Date.now() + seconds * 1000;
  }
  throw new Error("Invalid --duration. Use forever, 8h, 1w, <N><s|m|h|d|w>, or positive seconds.");
}

main().catch((error) => { console.error(error instanceof Error ? error.message : "WhatsApp command failed."); process.exitCode = 1; });
