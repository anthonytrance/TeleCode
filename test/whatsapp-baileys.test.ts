import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import type { WAMessage } from "baileys";
import { effectiveWhatsAppBackend, validateWhatsAppConfig, type WhatsAppConfig } from "../src/whatsapp/config.js";
import { BaileysClient, BaileysHistoryStore, normalizeBaileysMessage, useNodeSqliteAuthState } from "../src/whatsapp/baileys.js";
import {
  authorizeIncomingVoiceCall,
  buildRtpPacket,
  chunkUtf8,
  decodeFramelessServerEvent,
  diffSessionSnapshotsForVoice,
  encodeFramelessClientEvent,
  extractOpusPayloadType,
  formatSearchResultForVoice,
  formatSessionListForVoice,
  formatSessionsSnapshotForVoice,
  isGuestProviderAllowed,
  parseRtpPayload,
  resolveVoiceDelegation,
  routeVoiceUtterance,
} from "../src/whatsapp/voice-live.js";
import type { VoiceSessionsSnapshot } from "../src/bot.js";

function sampleConfig(overrides: Partial<WhatsAppConfig> = {}): WhatsAppConfig {
  return validateWhatsAppConfig({
    version: 1,
    enabled: true,
    number: "32400000001",
    owners: ["32400000002"],
    deviceId: "telecode-test",
    gowaUrl: "http://127.0.0.1:53200",
    gowaAuthorization: "Basic dGVsZWNvZGU6c2VjcmV0",
    port: 53201,
    webhookSecret: "a".repeat(64),
    controlToken: "b".repeat(64),
    provider: "codex",
    guests: [{ number: "32400000003", name: "Luda", agents: ["hermes:social"] }],
    ...overrides,
  });
}

test("WhatsApp backend defaults to baileys while preserving gowa", () => {
  const def = sampleConfig();
  assert.equal(effectiveWhatsAppBackend(def), "baileys");
  const gowa = sampleConfig({ backend: "gowa" });
  assert.equal(effectiveWhatsAppBackend(gowa), "gowa");
  const withVoice = sampleConfig({ backend: "baileys", voiceCalls: { enabled: true, voice: "ember" } });
  assert.equal(withVoice.voiceCalls?.voice, "ember");
});

test("useNodeSqliteAuthState persists creds, binary keys, listIds, and deletions", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tc-baileys-auth-"));
  try {
    const dbPath = path.join(dir, "auth.db");
    const first = useNodeSqliteAuthState(dbPath);
    first.state.creds.me = { id: "32400000001:1@s.whatsapp.net", name: "Test" };
    await first.saveCreds();
    await first.state.keys.set({
      "pre-key": {
        "1": { public: Buffer.from([1, 2, 3]), private: Buffer.from([4, 5, 6]) },
        "2": { public: Buffer.from([7, 8]), private: Buffer.from([9, 10]) },
      },
    } as any);
    first.close();

    const second = useNodeSqliteAuthState(dbPath);
    assert.equal(second.state.creds.me?.id, "32400000001:1@s.whatsapp.net");
    const loaded = await second.state.keys.get("pre-key", ["1", "2"]);
    assert.deepEqual(Buffer.from((loaded["1"] as any).public), Buffer.from([1, 2, 3]));
    const ids: string[] = [];
    for await (const id of second.state.keys.listIds!("pre-key")) ids.push(id);
    assert.deepEqual(ids.sort(), ["1", "2"]);
    await second.state.keys.set({ "pre-key": { "1": null } } as any);
    const idsAfter: string[] = [];
    for await (const id of second.state.keys.listIds!("pre-key")) idsAfter.push(id);
    assert.deepEqual(idsAfter, ["2"]);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BaileysHistoryStore indexes chats, messages, LIDs, and search", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tc-baileys-hist-"));
  const store = new BaileysHistoryStore(path.join(dir, "history.db"));
  try {
    store.recordLid("123456@lid", "32400000002@s.whatsapp.net");
    assert.equal(store.resolvePn("123456@lid"), "32400000002@s.whatsapp.net");

    const msg = {
      key: { id: "MSG1", remoteJid: "32400000002@s.whatsapp.net", fromMe: false },
      pushName: "Anthony",
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { conversation: "hello world" },
    } as unknown as WAMessage;
    store.upsertMessage(msg, "32400000002@s.whatsapp.net");

    const chats = store.listChats("anthony") as { data: Array<{ jid: string }> };
    assert.equal(chats.data.length, 1);
    assert.equal(chats.data[0].jid, "32400000002@s.whatsapp.net");

    const msgs = store.listMessages("32400000002@s.whatsapp.net", "hello") as { data: Array<{ id: string }> };
    assert.equal(msgs.data.length, 1);
    assert.equal(msgs.data[0].id, "MSG1");
    assert.equal(store.getRawMessage("32400000002@s.whatsapp.net", "MSG1")?.key?.id, "MSG1");
    assert.equal(store.getChatName("32400000002@s.whatsapp.net"), "Anthony");
    store.updateMessageBody("32400000002@s.whatsapp.net", "MSG1", "hello edited");
    const edited = store.listMessages("32400000002@s.whatsapp.net", "edited") as { data: Array<{ content: string }> };
    assert.equal(edited.data[0].content, "hello edited");
    const last = store.lastMessagesForChat("32400000002@s.whatsapp.net");
    assert.equal(last.length, 1);
    assert.equal(last[0].key.id, "MSG1");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("BaileysClient forwards block, edit, delete, star, chatAction, lookup, and quoted send to socket", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tc-baileys-client-"));
  const cfg = sampleConfig();
  const client = new BaileysClient(cfg, { directory: dir });
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const target = "32499999999@s.whatsapp.net";
  const ts = Math.floor(Date.now() / 1000);
  const storedMsg = {
    key: { id: "ORIG-1", remoteJid: target, fromMe: false },
    pushName: "Contact",
    messageTimestamp: ts,
    message: { conversation: "hello there" },
  } as unknown as WAMessage;
  (client as unknown as { history: BaileysHistoryStore }).history.upsertMessage(storedMsg, target);

  const mockSock = {
    user: { id: `${cfg.number}:1@s.whatsapp.net` },
    sendMessage: async (jid: string, content: Record<string, unknown>, opts?: Record<string, unknown>) => {
      calls.push({ method: "sendMessage", args: [jid, content, opts] });
      const id = (opts?.messageId as string | undefined) ?? "SENT-1";
      return { key: { id, remoteJid: jid, fromMe: true }, messageTimestamp: ts, message: { conversation: String(content.text ?? "") } };
    },
    updateBlockStatus: async (jid: string, action: string) => { calls.push({ method: "updateBlockStatus", args: [jid, action] }); },
    fetchBlocklist: async () => [target, undefined],
    star: async (jid: string, messages: unknown[], star: boolean) => { calls.push({ method: "star", args: [jid, messages, star] }); },
    chatModify: async (mod: unknown, jid: string) => { calls.push({ method: "chatModify", args: [mod, jid] }); },
    readMessages: async (keys: unknown[]) => { calls.push({ method: "readMessages", args: [keys] }); },
    onWhatsApp: async (jid: string) => [{ jid, exists: true }],
    profilePictureUrl: async () => "https://example.com/pic.jpg",
    fetchStatus: async () => [{ status: { status: "Busy", setAt: new Date(0) } }],
    fetchDisappearingDuration: async () => [{ disappearing_mode: { duration: 86400 } }],
    fetchPrivacySettings: async () => ({ last: "contacts", online: "match_last_seen" }),
    groupFetchAllParticipating: async () => ({
      "123@g.us": { id: "123@g.us", subject: "Crew", participants: [{ id: target }], desc: "Test group" },
    }),
    groupMetadata: async (jid: string) => ({
      id: jid, subject: "Crew", owner: target, desc: "Test group", participants: [{ id: target, admin: "superadmin" }],
    }),
  };
  (client as unknown as { sock: unknown; connected: boolean }).sock = mockSock;
  (client as unknown as { connected: boolean }).connected = true;

  try {
    const sentId = await client.send(target, "Reply body", "3EB0TEST", "ORIG-1");
    assert.equal(sentId, "3EB0TEST");
    assert.equal((calls.at(-1)?.args[2] as { quoted?: WAMessage })?.quoted?.key?.id, "ORIG-1");

    await client.edit(target, "3EB0TEST", "Edited reply");
    const editedList = (await client.messages(target, "Edited reply")) as { data: Array<{ id: string }> };
    assert.equal(editedList.data[0].id, "3EB0TEST");

    await client.deleteMessage(target, "3EB0TEST", "everyone");
    assert.ok((calls.at(-1)?.args[1] as { delete?: unknown })?.delete);

    await client.deleteMessage(target, "ORIG-1", "me");
    assert.ok((calls.at(-1)?.args[0] as { deleteForMe?: unknown })?.deleteForMe);

    await client.starMessage(target, "ORIG-1", true);
    assert.equal(calls.at(-1)?.method, "star");

    await client.setBlockStatus(target, "block");
    assert.deepEqual(calls.at(-1)?.args, [target, "block"]);
    assert.deepEqual(await client.blocklist(), [target]);

    await client.chatAction(target, { kind: "archive" });
    assert.equal((calls.at(-1)?.args[0] as { archive?: boolean })?.archive, true);
    await client.chatAction(target, { kind: "mute", muteEndMs: -1 });
    assert.equal((calls.at(-1)?.args[0] as { mute?: number })?.mute, -1);
    await client.chatAction(target, { kind: "unmute" });
    assert.equal((calls.at(-1)?.args[0] as { mute?: null })?.mute, null);
    await client.chatAction(target, { kind: "pin" });
    assert.equal((calls.at(-1)?.args[0] as { pin?: boolean })?.pin, true);
    await client.chatAction(target, { kind: "mark-read", messageId: "ORIG-1" });
    assert.equal(calls.at(-1)?.method, "readMessages");
    await client.chatAction(target, { kind: "mark-unread" });
    assert.equal((calls.at(-1)?.args[0] as { markRead?: boolean })?.markRead, false);

    const contact = await client.contactInfo(target);
    assert.equal(contact.exists, true);
    assert.equal(contact.name, "Contact");
    assert.equal(contact.profilePictureUrl, "https://example.com/pic.jpg");
    assert.deepEqual(await client.privacySettings(), { last: "contacts", online: "match_last_seen" });
    const groups = await client.groups() as { data: Array<{ id: string }> };
    assert.equal(groups.data[0].id, "123@g.us");
    const group = await client.groupInfo("123@g.us") as { data: { subject: string } };
    assert.equal(group.data.subject, "Crew");
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("normalizeBaileysMessage enforces owner, self-chat, guest, group, and LID rules", () => {
  const cfg = sampleConfig();
  const now = Date.now();
  const ts = Math.floor(now / 1000);
  const resolveLid = (jid?: string | null) => (jid === "999@lid" ? "32400000002@s.whatsapp.net" : undefined);

  // Owner via LID
  const ownerMsg = normalizeBaileysMessage(
    { key: { id: "1", remoteJid: "999@lid", fromMe: false }, messageTimestamp: ts, message: { conversation: "hi" } } as unknown as WAMessage,
    cfg, resolveLid, now,
  );
  assert.equal(ownerMsg?.ownerChat, "32400000002@s.whatsapp.net");
  assert.equal(ownerMsg?.guest, undefined);

  // Guest
  const guestMsg = normalizeBaileysMessage(
    { key: { id: "2", remoteJid: "32400000003@s.whatsapp.net", fromMe: false }, messageTimestamp: ts, message: { conversation: "caption please" } } as unknown as WAMessage,
    cfg, resolveLid, now,
  );
  assert.equal(guestMsg?.ownerChat, "32400000003@s.whatsapp.net");
  assert.equal(guestMsg?.guest, true);

  // Group message must NEVER become ownerChat
  const groupMsg = normalizeBaileysMessage(
    { key: { id: "3", remoteJid: "12345@g.us", participant: "32400000002@s.whatsapp.net", fromMe: false }, messageTimestamp: ts, message: { conversation: "hello group" } } as unknown as WAMessage,
    cfg, resolveLid, now,
  );
  assert.equal(groupMsg?.ownerChat, undefined);

  // Self-chat
  const selfMsg = normalizeBaileysMessage(
    { key: { id: "4", remoteJid: "32400000001@s.whatsapp.net", fromMe: true }, messageTimestamp: ts, message: { conversation: "note to self" } } as unknown as WAMessage,
    cfg, resolveLid, now,
  );
  assert.equal(selfMsg?.ownerChat, "32400000001@s.whatsapp.net");
});

test("GPT-Live frameless_bidi wire codec, RTP round-trip, and voice command router", () => {
  const chunks = chunkUtf8("a".repeat(1200), 500);
  assert.equal(chunks.length, 3);

  const encoded = encodeFramelessClientEvent({
    type: "session.commentary.append",
    event_id: "ev1",
    delegation_id: "del_1",
    content: "Done.",
  });
  assert.equal(encoded.length, 1);
  assert.equal(encoded[0].type, "delegation.context.append");
  assert.equal(encoded[0].channel, "speakable");
  assert.equal(encoded[0].delegation_item_id, "del_1");

  const decDel = decodeFramelessServerEvent({
    type: "delegation.created",
    item: {
      id: "item_42",
      type: "delegation",
      target: "client",
      content: [{ text: "/find video editor", type: "input_text" }],
    },
  });
  assert.equal(decDel.type, "session.delegation.created");
  assert.equal((decDel.delegation as any).id, "item_42");
  assert.equal((decDel.delegation as any).text, "/find video editor");

  // GPT-Live silent delegation agency overrides fuzzy user phrasing cleanly!
  assert.deepEqual(
    resolveVoiceDelegation("actually completely different thing, check trains to Antwerp", "/new Check trains to Antwerp"),
    { kind: "new", commandText: "/new", isControlCommand: false, followUp: "Check trains to Antwerp" },
  );
  assert.deepEqual(
    resolveVoiceDelegation("what was that conversation from Tuesday about Feeld?", "/find Feeld"),
    { kind: "find", commandText: "/find Feeld", isControlCommand: true, query: "Feeld" },
  );
  assert.deepEqual(
    resolveVoiceDelegation("put me back in that other Antigravity one", "/open other antigravity"),
    { kind: "switch_other_session", commandText: "/sessions", isControlCommand: true, provider: "antigravity" },
  );
  assert.deepEqual(
    resolveVoiceDelegation("how are things going on the background stuff", "/allstatus"),
    { kind: "all_status", commandText: "/status", isControlCommand: true },
  );

  const decTx = decodeFramelessServerEvent({
    type: "input_transcript.added",
    item: { text: "switch to claude" },
    start_ms: 0,
    end_ms: 500,
  });
  assert.equal(decTx.type, "session.input_transcript.delta");
  assert.equal(decTx.delta, "switch to claude");

  assert.equal(routeVoiceUtterance("Switch to Claude.").commandText, "/claude");
  assert.equal(routeVoiceUtterance("Switch to Claude.").kind, "switch_provider");
  assert.equal(routeVoiceUtterance("switch to gemini").commandText, "/provider antigravity");
  assert.equal(routeVoiceUtterance("Switch to Antigravity and check my inbox").followUp, "check my inbox");
  assert.equal(routeVoiceUtterance("stop").commandText, "/stop");
  assert.equal(routeVoiceUtterance("Check my inbox please").kind, "prompt");

  // Session search, activation, listing, and multi-session status routing
  assert.deepEqual(routeVoiceUtterance("Find sessions about video editor."), {
    kind: "find", commandText: "/find video editor", isControlCommand: true, query: "video editor",
  });
  assert.deepEqual(routeVoiceUtterance("Search my Feeld sessions"), {
    kind: "find", commandText: "/find Feeld", isControlCommand: true, query: "Feeld",
  });
  assert.deepEqual(routeVoiceUtterance("Open my video editor session."), {
    kind: "find_and_open", commandText: "/find video editor", isControlCommand: true, query: "video editor",
  });
  assert.deepEqual(routeVoiceUtterance("Activate the session about promo processor"), {
    kind: "find_and_open", commandText: "/find promo processor", isControlCommand: true, query: "promo processor",
  });
  assert.deepEqual(routeVoiceUtterance("Open number two"), {
    kind: "use", commandText: "/use 2", isControlCommand: true, selection: "2",
  });
  assert.deepEqual(routeVoiceUtterance("Use the first one"), {
    kind: "use", commandText: "/use 1", isControlCommand: true, selection: "1",
  });
  assert.equal(routeVoiceUtterance("List my sessions").kind, "sessions");
  assert.equal(routeVoiceUtterance("Previous session").commandText, "/prev");
  assert.equal(routeVoiceUtterance("Start a new Claude session").commandText, "/new claude");
  assert.deepEqual(routeVoiceUtterance("Start a new Claude session to review my video script."), {
    kind: "new", commandText: "/new claude", isControlCommand: false, provider: "claude", followUp: "review my video script",
  });
  assert.deepEqual(routeVoiceUtterance("New topic: check flights to Tokyo"), {
    kind: "new", commandText: "/new", isControlCommand: false, followUp: "check flights to Tokyo",
  });
  assert.equal(routeVoiceUtterance("Yes, start a new session for that.").kind, "new_from_last");
  assert.equal(routeVoiceUtterance("What sessions are running?").kind, "all_status");
  assert.equal(routeVoiceUtterance("Check status of all my sessions").kind, "all_status");
  assert.equal(routeVoiceUtterance("Is my Claude session done?").filter, "claude");
  assert.equal(routeVoiceUtterance("What is my Claude session doing right now?").filter, "claude");
  assert.equal(routeVoiceUtterance("Status of the video editor session").filter, "video editor");
  assert.deepEqual(routeVoiceUtterance("Change voice to ember."), {
    kind: "voice", commandText: "/voice ember", isControlCommand: true, voice: "ember",
  });
  assert.equal(routeVoiceUtterance("What voices are available?").kind, "voice");
  assert.deepEqual(routeVoiceUtterance("Can you connect me to the other Antigravity session?"), {
    kind: "switch_other_session", commandText: "/sessions", isControlCommand: true, provider: "antigravity",
  });
  assert.deepEqual(routeVoiceUtterance("Please connect to the video editor session."), {
    kind: "find_and_open", commandText: "/find video editor", isControlCommand: true, query: "video editor",
  });
  assert.equal(routeVoiceUtterance("Could you switch to number two?").commandText, "/use 2");

  const opusPayload = Buffer.from([0xf8, 0xff, 0xfe, 1, 2, 3, 4]);
  const rtp = buildRtpPacket(opusPayload, 42, 9600, 0x11223344);
  const parsed = parseRtpPayload(rtp);
  assert.deepEqual(parsed, opusPayload);

  // Verify RTCP packets (PT 200 SR, 201 RR) and non-Opus PT (e.g. 13 comfort noise) are strictly rejected!
  const fakeRtcpSr = Buffer.alloc(28);
  fakeRtcpSr[0] = 0x80; // V=2
  fakeRtcpSr[1] = 200;  // RTCP Sender Report
  assert.equal(parseRtpPayload(fakeRtcpSr), undefined);
  const fakeRtcpRr = Buffer.alloc(28);
  fakeRtcpRr[0] = 0x80;
  fakeRtcpRr[1] = 201;
  assert.equal(parseRtpPayload(fakeRtcpRr), undefined);
  const comfortNoise = buildRtpPacket(Buffer.from([1, 2, 3]), 43, 9600, 0x11223344, 13);
  assert.equal(parseRtpPayload(comfortNoise, 111), undefined);
  assert.equal(extractOpusPayloadType("m=audio 9 UDP/TLS/RTP/SAVPF 109\r\na=rtpmap:109 opus/48000/2\r\n"), 109);
});

test("Voice multi-session status formatting, search formatting, and background completion diffing", () => {
  const now = 1_750_000_000_000;
  const prev: VoiceSessionsSnapshot = {
    currentChat: "WhatsApp",
    activeProvider: "codex",
    activeSession: {
      id: "wa-1", provider: "codex", title: "TeleCode WhatsApp", status: "running",
      channel: "WhatsApp", isCurrentChat: true, isSelected: true, startedAt: now - 30_000, updatedAt: now - 5_000,
    },
    running: [
      {
        id: "wa-1", provider: "codex", title: "TeleCode WhatsApp", status: "running",
        channel: "WhatsApp", isCurrentChat: true, isSelected: true, startedAt: now - 30_000, updatedAt: now - 5_000,
      },
      {
        id: "bg-2", provider: "claude", title: "Video editor", status: "running",
        channel: "WhatsApp background", isCurrentChat: true, isSelected: false, startedAt: now - 90_000, updatedAt: now - 10_000,
        latestActivity: "Running pytest on video-editor", latestActivityAt: now - 10_000,
      },
      {
        id: "tg-3", provider: "hermes", title: "Social benchmark", status: "running",
        channel: "Telegram", isCurrentChat: false, isSelected: true, startedAt: now - 45_000, updatedAt: now - 10_000,
        latestActivity: "Evaluating run 4 of 12", latestActivityAt: now - 10_000,
      },
    ],
    recent: [],
    searchIndexReady: true,
    indexedFiles: 120,
  };

  const fullText = formatSessionsSnapshotForVoice(prev, { now });
  assert.match(fullText, /Currently running \(3\)/);
  assert.match(fullText, /Video editor/);
  assert.match(fullText, /Running pytest on video-editor/);
  assert.match(fullText, /Telegram/);

  // Mid-turn intermediate progress change produces quiet updates (not spoken unprompted!)
  const midTurn: VoiceSessionsSnapshot = {
    ...prev,
    running: [
      prev.running[0],
      { ...prev.running[1], latestActivity: "Rendering final clip with FFmpeg", latestActivityAt: now },
      prev.running[2],
    ],
  };
  const midDiff = diffSessionSnapshotsForVoice(prev, midTurn, "wa-1");
  assert.equal(midDiff.speakable.length, 0);
  assert.equal(midDiff.quietUpdates.length, 1);
  assert.match(midDiff.quietUpdates[0], /Rendering final clip with FFmpeg/);

  const filteredText = formatSessionsSnapshotForVoice(prev, { filter: "video editor", now });
  assert.match(filteredText, /Video editor/);
  assert.doesNotMatch(filteredText, /Social benchmark/);

  const next: VoiceSessionsSnapshot = {
    ...prev,
    activeSession: { ...prev.activeSession!, status: "completed", updatedAt: now },
    running: [],
    recent: [
      { ...prev.activeSession!, status: "completed", updatedAt: now },
      { ...prev.running[1], status: "completed", updatedAt: now },
      { ...prev.running[2], status: "failed", error: "quota exceeded", updatedAt: now },
    ],
  };

  // Suppress active foreground turn wa-1, but proactively report background bg-2 and Telegram tg-3!
  const diff = diffSessionSnapshotsForVoice(prev, next, "wa-1");
  assert.equal(diff.contextChanged, true);
  assert.equal(diff.speakable.length, 2);
  assert.match(diff.speakable[0], /Video editor.*finished/i);
  assert.match(diff.speakable[1], /Social benchmark.*hit its usage limit.*continue it on another provider/i);

  const searchVoice = formatSearchResultForVoice({
    status: "ready",
    query: "feeld",
    totalMatches: 2,
    message: 'Found 2 sessions matching "feeld".',
    matches: [
      { index: 1, provider: "claude", title: "Feeld profile", status: "idle", updatedAt: now - 120_000, snippet: "bio update" },
      { index: 2, provider: "codex", title: "Feeld login", status: "idle", updatedAt: now - 3_600_000 },
    ],
  }, now);
  assert.match(searchVoice, /Number 1: claude, Feeld profile/);
  assert.match(searchVoice, /open number 1 through 2/);

  const listVoice = formatSessionListForVoice({
    active: { index: 0, provider: "codex", title: "TeleCode WhatsApp", status: "idle", updatedAt: now, isCurrent: true },
    items: [{ index: 1, provider: "claude", title: "Video editor", status: "idle", updatedAt: now - 60_000 }],
    message: "Showing 2 recent sessions.",
  }, now);
  assert.match(listVoice, /Current session: codex, TeleCode WhatsApp/);
  assert.match(listVoice, /Number 1: claude, Video editor/);
});

test("Voice call allowlist permits owners and configured guests only, ignores strangers/group/video, and scopes guest providers", () => {
  const cfg = sampleConfig({
    guests: [
      { number: "32400000003", name: "Luda", agents: ["hermes:social"] },
      { number: "32400000004", name: "TextOnly", agents: ["hermes:social"], voiceCalls: false },
    ],
  });

  const ownerAuth = authorizeIncomingVoiceCall("32400000002@s.whatsapp.net", cfg);
  assert.equal(ownerAuth.allowed, true);
  if (ownerAuth.allowed) assert.equal(ownerAuth.isOwner, true);

  const guestAuth = authorizeIncomingVoiceCall("32400000003@s.whatsapp.net", cfg);
  assert.equal(guestAuth.allowed, true);
  if (guestAuth.allowed) {
    assert.equal(guestAuth.isOwner, false);
    assert.equal(guestAuth.guest?.name, "Luda");
    assert.equal(isGuestProviderAllowed(guestAuth.guest!, "hermes"), true);
    assert.equal(isGuestProviderAllowed(guestAuth.guest!, "claude"), false);
    assert.equal(isGuestProviderAllowed(guestAuth.guest!, "codex"), false);
    assert.equal(isGuestProviderAllowed(guestAuth.guest!, "antigravity"), false);
  }

  const disabledGuest = authorizeIncomingVoiceCall("32400000004@s.whatsapp.net", cfg);
  assert.equal(disabledGuest.allowed, false);

  const stranger = authorizeIncomingVoiceCall("32499999999@s.whatsapp.net", cfg);
  assert.equal(stranger.allowed, false);

  const groupCall = authorizeIncomingVoiceCall("32400000002@s.whatsapp.net", cfg, { isGroup: true });
  assert.equal(groupCall.allowed, false);

  const videoCall = authorizeIncomingVoiceCall("32400000002@s.whatsapp.net", cfg, { isVideo: true });
  assert.equal(videoCall.allowed, false);
});
