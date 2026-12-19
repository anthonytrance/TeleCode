import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AntigravityProviderAdapter, type AntigravityAdapterTiming } from "../src/providers/antigravity-adapter.js";
import { AntigravityAcpClient, type AcpConnection, type AcpObject } from "../src/providers/antigravity-client.js";
import { createDefaultLaunchProfile } from "../src/codex-launch.js";
import type { TeleCodeConfig } from "../src/config.js";
import { SessionRegistry } from "../src/session-registry.js";
import { stripOutputFilesInstruction } from "../src/attachments.js";
import { createCodexSession } from "../src/codex-backend.js";
import { ClaudeProviderAdapter } from "../src/providers/claude-adapter.js";
import type { HermesRuntime } from "../src/providers/hermes-runtime.js";
import type { SessionSearchHit } from "../src/session-search.js";

const mockSearchIndex = vi.hoisted(() => ({
  status: vi.fn(() => ({ ready: true, refreshing: false, indexedFiles: 0, pendingFiles: 0 })),
  refresh: vi.fn(async () => {}),
  search: vi.fn(() => ({ hits: [] as SessionSearchHit[], totalMatches: 0 })),
}));

vi.mock("../src/codex-backend.js", () => ({ createCodexSession: vi.fn(() => { throw new Error("Wrong-provider Codex invocation"); }) }));
vi.mock("../src/startup-safety.js", () => ({ findRunningClaudeTelegramPluginProcesses: vi.fn(async () => []) }));
vi.mock("../src/codex-state.js", async importOriginal => ({ ...await importOriginal<object>(), listThreads: () => [], listSpawnedThreadIds: () => [], getThread: () => undefined }));
vi.mock("../src/session-search.js", () => ({ createSessionSearchIndex: () => mockSearchIndex }));
vi.mock("../src/voice.js", () => ({ getAvailableBackends: () => ["test"], transcribeAudio: async () => ({ text: "voice canary", backend: "test", language: "en" }) }));
import { createBot } from "../src/bot.js";

class FakeAcp implements AcpConnection {
  onUpdate?: AcpConnection["onUpdate"];
  onRequest?: AcpConnection["onRequest"];
  onFailure?: AcpConnection["onFailure"];
  calls: Array<{ method: string; params: AcpObject }> = [];
  closed = false;
  blocked = false;
  permission = false;
  failResume = false;
  failPrompt = false;
  failSteering = false;
  holdHandoff = false;
  id = "native-test";
  pending: Array<(value: AcpObject) => void> = [];
  permissionResult?: AcpObject;
  permissionOptions: AcpObject[] = [{ optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }];
  permissionCall: AcpObject = { title: "Write file", kind: "edit", rawInput: { path: "example.txt", text: "change" } };
  rows: AcpObject[] = [];
  options = [
    { id: "model", name: "Model", currentValue: "gemini-test", options: [{ value: "gemini-test", name: "Gemini Test" }, { value: "gemini-flash", name: "Gemini Flash" }, { value: "claude-test", name: "Restricted" }] },
    { id: "thought_level", name: "Thinking", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
    { id: "mode", name: "Mode", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
  ];
  update(update: AcpObject): void { this.onUpdate?.({ sessionId: this.id, update }); }
  text(text: string): void { this.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }); }
  complete(text = "completed"): void { this.text(text); this.pending.shift()?.({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } }); }
  async request(method: string, params: AcpObject): Promise<AcpObject> {
    this.calls.push({ method, params });
    if (method === "initialize") return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, list: {} } } };
    if (method === "session/new" || method === "session/resume") {
      if (method === "session/resume" && this.failResume) throw new Error("Native conversation missing");
      this.id = params.sessionId ?? this.id;
      setTimeout(() => this.update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }, { name: "web-research", description: "Shared skill" }] }), 0);
      return { sessionId: this.id, configOptions: structuredClone(this.options), models: { currentModelId: "gemini-test", availableModels: [{ modelId: "gemini-test" }] }, _meta: { antigravity: { tier: { name: "Starter Quota", id: "free-tier" } } } };
    }
    if (method === "session/list") return { sessions: this.rows };
    if (method === "session/set_config_option") {
      this.options.find(option => option.id === params.configId)!.currentValue = params.value;
      return { configOptions: structuredClone(this.options) };
    }
    if (method === "session/prompt") {
      if (this.failPrompt) throw new Error("Quota exhausted, please wait");
      if (this.pending.length) {
        if (this.failSteering) throw new Error("Running prompt is waiting for a question answer");
        if (!this.holdHandoff) this.pending.shift()!({ stopReason: "end_turn" });
        this.text("steering received");
        return new Promise(resolve => this.pending.push(resolve));
      }
      if (this.permission) {
        this.permissionResult = await this.onRequest!("session/request_permission", { sessionId: this.id,
          toolCall: this.permissionCall,
          options: this.permissionOptions });
      }
      if (this.blocked) return new Promise(resolve => this.pending.push(resolve));
      const text = stripOutputFilesInstruction(params.prompt[0].text);
      this.text(`reply: ${text}`);
      return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } };
    }
    throw new Error(`Unexpected method ${method}`);
  }
  notify(method: string, params: AcpObject): void {
    this.calls.push({ method, params });
    if (method === "session/cancel") for (const resolve of this.pending.splice(0)) resolve({ stopReason: "cancelled" });
  }
  async close(): Promise<void> { this.closed = true; this.notify("session/cancel", {}); }
}

let folder: string;
let clients: FakeAcp[];
let adapter: AntigravityProviderAdapter;
let nextSetup: ((client: FakeAcp) => void) | undefined;
beforeEach(() => {
  mockSearchIndex.status.mockReset().mockReturnValue({ ready: true, refreshing: false, indexedFiles: 0, pendingFiles: 0 });
  mockSearchIndex.refresh.mockClear();
  mockSearchIndex.search.mockReset().mockReturnValue({ hits: [], totalMatches: 0 });
  folder = mkdtempSync(path.join(tmpdir(), "telecode-agy-test-")); clients = []; nextSetup = undefined;
  adapter = new AntigravityProviderAdapter(path.join(folder, "transcripts"), () => {
    const client = new FakeAcp(); client.id = `native-${clients.length + 1}`; clients.push(client); nextSetup?.(client); nextSetup = undefined; return client;
  });
});
afterEach(async () => { await adapter.dispose(); vi.unstubAllGlobals(); rmSync(folder, { recursive: true, force: true }); });
const collect = async (stream: AsyncIterable<unknown>) => { const events: any[] = []; for await (const event of stream) events.push(event); return events; };
async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error("Condition timed out"); await new Promise(resolve => setTimeout(resolve, 10)); }
}

describe("Antigravity ACP adapter", () => {
  it("fails promptly and closes cleanly when the CLI is missing", async () => {
    const client = new AntigravityAcpClient(folder, path.join(folder, "missing-antigravity-executable"));
    await expect(client.request("initialize", {})).rejects.toThrow("Cannot start Antigravity");
    await client.close();
  });
  it("keeps native IDs, event ordering, usage and transcripts through cold resume", async () => {
    const session = await adapter.createSession({ workspace: folder });
    const events = await collect(adapter.sendPrompt({ sessionId: session.id, jobId: "job", input: { text: "canary" } }));
    expect(events.find(event => event.type === "assistant_message_complete").text).toBe("reply: canary");
    expect((await adapter.getUsage(session.id)).inputTokens).toBe(10);
    await adapter.dispose();
    await adapter.resumeSession(session);
    expect(clients[1].calls.find(call => call.method === "session/resume")?.params.sessionId).toBe(session.providerSessionId);
    expect(adapter.history(session.providerSessionId!)).toHaveLength(2);
    expect(clients[0].closed).toBe(true);
  });
  it("requires explicit permission, denies unknown choices and cancels pending approvals", async () => {
    const session = await adapter.createSession({ workspace: folder }); clients[0].permission = true;
    const events: any[] = [];
    const turn = (async () => { for await (const event of adapter.sendPrompt({ sessionId: session.id, jobId: "permission", input: { text: "edit" } })) events.push(event); })();
    await until(() => events.some(event => event.type === "permission_requested"));
    const request = events.find(event => event.type === "permission_requested");
    expect(request.prompt).toContain("example.txt");
    expect(() => adapter.respondPermission(session.id, request.requestId, "made-up")).toThrow();
    await adapter.abort(session.id); await turn;
    expect(clients[0].permissionResult?.outcome.outcome).toBe("cancelled");
    expect(() => adapter.respondPermission(session.id, request.requestId, "once")).toThrow("expired");
  });
  it("sends offered permission choice exactly", async () => {
    const session = await adapter.createSession({ workspace: folder }); clients[0].permission = true;
    const events: any[] = [];
    const turn = (async () => { for await (const event of adapter.sendPrompt({ sessionId: session.id, jobId: "permission", input: { text: "edit" } })) {
      events.push(event); if (event.type === "permission_requested") adapter.respondPermission(session.id, event.requestId, "once");
    } })();
    await turn; expect(clients[0].permissionResult).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
  });
  it("steers through ACP and stops without losing the native conversation", async () => {
    const session = await adapter.createSession({ workspace: folder }); clients[0].blocked = true;
    const events = collect(adapter.sendPrompt({ sessionId: session.id, jobId: "block", input: { text: "work" } }));
    await until(() => clients[0].pending.length === 1);
    await adapter.streamInput(session.id, { text: "guidance" }); await adapter.abort(session.id);
    expect((await events).at(-1).status).toBe("aborted");
    expect((await adapter.getSessionInfo(session.id)).providerSessionId).toBe(session.providerSessionId);
    expect(clients[0].calls.filter(call => call.method === "session/prompt")).toHaveLength(2);
  });
  it("keeps one job alive through native prompt handoff and delivers the steered final once", async () => {
    const session = await adapter.createSession({ workspace: folder }); clients[0].blocked = true;
    const events: any[] = [];
    const turn = (async () => { for await (const event of adapter.sendPrompt({ sessionId: session.id, jobId: "handoff", input: { text: "original" } })) events.push(event); })();
    await until(() => clients[0].pending.length === 1);
    await adapter.streamInput(session.id, { text: "changed direction" });
    expect((await adapter.getSessionInfo(session.id)).status).toBe("running");
    expect(events.some(event => event.type === "assistant_message_complete" || event.type === "session_status_changed")).toBe(false);
    expect(clients[0].pending).toHaveLength(1);
    clients[0].complete(" with the changed answer"); await turn;
    expect(events.filter(event => event.type === "assistant_message_complete")).toEqual([
      expect.objectContaining({ jobId: "handoff", text: "steering received with the changed answer" }),
    ]);
    expect(events.at(-1).status).toBe("completed");
    expect(adapter.history(session.providerSessionId!).map(message => message.role)).toEqual(["user", "user", "assistant"]);
  });
  it("serializes rapid steering handoffs while retaining the same job and input order", async () => {
    const session = await adapter.createSession({ workspace: folder });
    clients[0].blocked = true; clients[0].holdHandoff = true;
    const events = collect(adapter.sendPrompt({ sessionId: session.id, jobId: "bursts", input: { text: "original" } }));
    await until(() => clients[0].pending.length === 1);
    const first = adapter.streamInput(session.id, { text: "first steer" });
    const second = adapter.streamInput(session.id, { text: "second steer" });
    await until(() => clients[0].pending.length === 2);
    expect(clients[0].calls.filter(call => call.method === "session/prompt")).toHaveLength(2);
    clients[0].pending.shift()!({ stopReason: "end_turn" }); await first;
    await until(() => clients[0].calls.filter(call => call.method === "session/prompt").length === 3);
    clients[0].pending.shift()!({ stopReason: "end_turn" }); await second;
    expect((await adapter.getSessionInfo(session.id)).status).toBe("running");
    clients[0].complete(" final after both");
    expect((await events).filter(event => event.type === "assistant_message_complete")).toHaveLength(1);
    expect(adapter.history(session.providerSessionId!).filter(message => message.role === "user").map(message => message.text)).toEqual(["original", "first steer", "second steer"]);
  });
  it("waits for both RPCs if the steering response arrives before the original yield", async () => {
    const session = await adapter.createSession({ workspace: folder }); clients[0].blocked = true; clients[0].holdHandoff = true;
    let ended = false;
    const events = collect(adapter.sendPrompt({ sessionId: session.id, jobId: "reordered", input: { text: "original" } })).then(result => { ended = true; return result; });
    await until(() => clients[0].pending.length === 1);
    const steer = adapter.streamInput(session.id, { text: "guidance" });
    await until(() => clients[0].pending.length === 2);
    clients[0].text(" steered final"); clients[0].pending.pop()!({ stopReason: "end_turn" }); await steer;
    expect(ended).toBe(false);
    clients[0].pending.shift()!({ stopReason: "end_turn" });
    expect((await events).at(-1).status).toBe("completed");
  });
  it("rejects failed steering without ending the original work or recording unsent guidance", async () => {
    const session = await adapter.createSession({ workspace: folder }); clients[0].blocked = true; clients[0].failSteering = true;
    const events = collect(adapter.sendPrompt({ sessionId: session.id, jobId: "reject-steer", input: { text: "original" } }));
    await until(() => clients[0].pending.length === 1);
    await expect(adapter.streamInput(session.id, { text: "rejected guidance" })).rejects.toThrow("question answer");
    expect((await adapter.getSessionInfo(session.id)).status).toBe("running");
    clients[0].complete("original completed");
    const result = await events;
    expect(result.some(event => event.type === "error")).toBe(false);
    expect(result.at(-1).status).toBe("completed");
    expect(adapter.history(session.providerSessionId!).filter(message => message.role === "user").map(message => message.text)).toEqual(["original"]);
  });
  it("reports a native failure after an accepted handoff instead of completing successfully", async () => {
    const session = await adapter.createSession({ workspace: folder }); clients[0].blocked = true;
    const events = collect(adapter.sendPrompt({ sessionId: session.id, jobId: "late-failure", input: { text: "original" } }));
    await until(() => clients[0].pending.length === 1);
    let reject!: (error: Error) => void;
    vi.spyOn(clients[0], "request").mockImplementationOnce(async () => {
      clients[0].pending.shift()!({ stopReason: "end_turn" });
      return new Promise((_resolve, fail) => { reject = fail; });
    });
    await adapter.streamInput(session.id, { text: "accepted guidance" });
    expect((await adapter.getSessionInfo(session.id)).status).toBe("running");
    reject(new Error("Native provider failed after handoff"));
    const result = await events;
    expect(result.filter(event => event.type === "error")).toEqual([expect.objectContaining({ message: "Native provider failed after handoff" })]);
    expect(result.at(-1).status).toBe("failed");
  });
  it("persists YOLO through cold resume and reconnects without bypass when ask is restored", async () => {
    const session = await adapter.createSession({ workspace: folder });
    await adapter.setPermissionMode("yolo");
    expect(clients[0].closed).toBe(true);
    await adapter.dispose();
    const modes: string[] = [];
    adapter = new AntigravityProviderAdapter(path.join(folder, "transcripts"), (_workspace, mode) => {
      modes.push(mode);
      const client = new FakeAcp(); client.permission = true; clients.push(client); return client;
    });
    expect(adapter.getPermissionMode()).toBe("yolo");
    await adapter.resumeSession(session);
    const yolo = clients.at(-1)!;
    expect(yolo.calls.find(call => call.method === "session/resume")?.params.sessionId).toBe(session.providerSessionId);
    let events = await collect(adapter.sendPrompt({ sessionId: session.id, jobId: "yolo", input: { text: "all actions" } }));
    expect(events.some(event => event.type === "permission_requested")).toBe(false);
    expect(yolo.permissionResult?.outcome.optionId).toBe("once");
    await adapter.setPermissionMode("ask");
    expect(yolo.closed).toBe(true);
    await adapter.resumeSession(session);
    expect(modes).toEqual(["yolo", "ask"]);
    const ask = clients.at(-1)!;
    expect(ask.calls.find(call => call.method === "session/resume")?.params.sessionId).toBe(session.providerSessionId);
    events = [];
    const turn = (async () => {
      for await (const event of adapter.sendPrompt({ sessionId: session.id, jobId: "ask", input: { text: "ask again" } })) {
        events.push(event);
        if (event.type === "permission_requested") adapter.respondPermission(session.id, event.requestId);
      }
    })();
    await turn;
    expect(events.filter(event => event.type === "permission_requested")).toHaveLength(1);
    expect(ask.permissionResult?.outcome.outcome).toBe("cancelled");
  });
  it("requires stopping a running native YOLO process before reporting that approvals are restored", async () => {
    await adapter.setPermissionMode("yolo");
    const session = await adapter.createSession({ workspace: folder }); clients[0].blocked = true;
    const turn = collect(adapter.sendPrompt({ sessionId: session.id, jobId: "working-yolo", input: { text: "work" } }));
    await until(() => clients[0].pending.length === 1);
    await expect(adapter.setPermissionMode("ask")).rejects.toThrow("Stop or finish");
    expect(adapter.getPermissionMode()).toBe("yolo");
    expect(clients[0].closed).toBe(false);
    await adapter.abort(session.id); await turn;
    await adapter.setPermissionMode("ask");
    expect(adapter.getPermissionMode()).toBe("ask");
    expect(clients[0].closed).toBe(true);
  });
  it("selects only offered Gemini models and validates effort", async () => {
    const session = await adapter.createSession({ workspace: folder });
    await adapter.setModel(session.id, "gemini-flash"); await adapter.setOption(session.id, "thought_level", "low");
    expect((await adapter.getSessionInfo(session.id)).metadata?.effort).toBe("low");
    await expect(adapter.setModel(session.id, "claude-test")).rejects.toThrow("Gemini");
    await expect(adapter.setOption(session.id, "thought_level", "made-up")).rejects.toThrow("Unsupported");
  });
  it("does not silently replace a missing resumed conversation", async () => {
    const session = await adapter.createSession({ workspace: folder }); await adapter.dispose(); nextSetup = client => { client.failResume = true; };
    await expect(adapter.resumeSession(session)).rejects.toThrow("missing");
    expect(clients[1].calls.some(call => call.method === "session/new")).toBe(false);
    expect(clients[1].closed).toBe(true);
  });
  it("encodes images, passes local file paths and reports quota failures once", async () => {
    const session = await adapter.createSession({ workspace: folder }); const image = path.join(folder, "tiny.png"); writeFileSync(image, "image");
    await collect(adapter.sendPrompt({ sessionId: session.id, jobId: "media", input: { text: "image", imagePaths: [image], filePaths: ["document.pdf"] } }));
    const blocks = clients[0].calls.find(call => call.method === "session/prompt")!.params.prompt;
    expect(blocks[1]).toMatchObject({ type: "image", mimeType: "image/png", data: Buffer.from("image").toString("base64") });
    expect(blocks[2].text).toContain("document.pdf");
    clients[0].failPrompt = true;
    const events = await collect(adapter.sendPrompt({ sessionId: session.id, jobId: "quota", input: { text: "again" } }));
    expect(events.filter(event => event.type === "error")).toHaveLength(1);
    expect(events.at(-1).status).toBe("failed");
    expect(clients[0].calls.filter(call => call.method === "session/prompt")).toHaveLength(2);
  });
});

function config(): TeleCodeConfig {
  const launch = createDefaultLaunchProfile("danger-full-access", "never");
  return { telegramBotToken: "123:test", telegramAllowedUserIds: [123], telegramAllowedUserIdSet: new Set([123]), workspace: folder, maxFileSize: 20_000_000,
    codexBackend: "app-server", codexSandboxMode: "danger-full-access", codexApprovalPolicy: "never", launchProfiles: [launch], defaultLaunchProfileId: launch.id,
    enableUnsafeLaunchProfiles: true, toolVerbosity: "summary", streamAssistantText: false, progressDelivery: "messages", showTurnTokenUsage: false,
    enableTelegramLogin: false, enableTelegramReactions: false, enableClaudeProvider: false, enableAntigravityProvider: true, antigravityMaxParallelTurns: 3,
    claudeBin: "claude", claudeConfigDir: path.join(folder, "claude"), claudeStrictMcpConfig: true, claudeDefaultModel: "sonnet", claudeWorkspace: folder,
    claudePermissionMode: "default", claudeLargeSessionResume: "full", claudeTurnIdleTimeoutSeconds: 180, claudeContextWindow: 200000, claudeAutoCompactWindow: 200000, claudeParkIdleMs: 0, claudeBackend: "sdk" };
}
function message(id: number, text: string) {
  return { message_id: id, date: 1, chat: { id: 123, type: "private" as const }, from: { id: 123, is_bot: false, first_name: "Tester" }, text,
    entities: text.startsWith("/") ? [{ type: "bot_command" as const, offset: 0, length: text.split(/\s/)[0].length }] : undefined };
}
async function botFixture(overrides: Partial<TeleCodeConfig> = {}, rejectReactions = false, options: Parameters<typeof createBot>[2] = {}) {
  const cfg = { ...config(), ...overrides }, registry = new SessionRegistry(cfg), bot = createBot(cfg, registry, { ...options, antigravityAdapter: adapter });
  const sent: Array<{ method: string; text: string; markup?: any; messageId?: number; reaction?: Array<{ emoji: string }> }> = [];
  let id = 100;
  bot.botInfo = { id: 999, is_bot: true, first_name: "TeleCode", username: "TeleCodeBot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false };
  bot.api.config.use(async (_previous, method, payload: any) => {
    sent.push({ method, text: payload.text ?? "", markup: payload.reply_markup, messageId: payload.message_id, reaction: payload.reaction });
    if (method === "setMessageReaction" && rejectReactions) return { ok: false, error_code: 400, description: "Reactions unavailable in this chat" };
    if (method === "sendMessage") return { ok: true, result: message(id++, payload.text) };
    if (method === "getFile") return { ok: true, result: { file_id: payload.file_id, file_unique_id: payload.file_id, file_path: payload.file_id.endsWith("png") ? "image.png" : "attachment.bin" } };
    return { ok: true, result: true };
  });
  let updateId = 1;
  const send = async (text: string) => { const n = updateId++; await bot.handleUpdate({ update_id: n, message: message(n, text) }); return n; };
  const state = () => JSON.parse(readFileSync(path.join(folder, ".telecode", "agent-sessions.json"), "utf8"));
  const reactions = () => sent.filter(item => item.method === "setMessageReaction").map(item => ({ messageId: item.messageId, emojis: item.reaction?.map(reaction => reaction.emoji) }));
  return { bot, registry, sent, send, state, reactions };
}

describe("Antigravity TeleCode routing", () => {
  it.each([123, 456])("keeps recorded search dates after startup repairs, imports and selection in chat %s", async (chatId) => {
    let f = await botFixture({ enableClaudeProvider: true });
    try {
      await f.send("/agy");
      await f.send("London social work");
      await until(() => f.state().sessions[0].status === "completed");
      await f.bot.disposeProviders();
      const state = f.state(), record = state.sessions[0];
      const createdAt = Date.parse("2026-12-01T10:00:00Z"), updatedAt = Date.parse("2026-12-01T11:00:00Z");
      // Reproduce a startup metadata repair touching a conversation that last ran a week ago.
      record.createdAt = createdAt;
      record.updatedAt = Date.now(); record.lastSelectedAt = Date.now();
      record.metadata = { ...record.metadata, providerCreatedAt: Date.now(), providerUpdatedAt: Date.now() };
      writeFileSync(path.join(folder, ".telecode", "agent-sessions.json"), JSON.stringify(state));
      const historyName = createHash("sha256").update(record.providerSessionId).digest("hex") + ".jsonl";
      writeFileSync(path.join(folder, "transcripts", historyName), [
        { role: "user", text: "London social work", at: createdAt },
        { role: "assistant", text: "London social answer", at: updatedAt },
      ].map(row => JSON.stringify(row)).join("\n"));
      mockSearchIndex.search.mockReturnValue({ hits: [{ provider: "claude", sessionId: "london-claude", title: "London reel",
        filePath: "london.jsonl", workspace: folder, createdAt: Date.parse("2026-12-05T10:00:00Z"),
        updatedAt: Date.parse("2026-12-07T10:00:00Z"), snippet: "London reel answer" }], totalMatches: 1 });
      f = await botFixture({ enableClaudeProvider: true });
      const search = async () => {
        await f.bot.handleUpdate({ update_id: 100, message: { ...message(100, "/find London"), chat: { id: chatId, type: "private" } } });
        const reply = f.sent.at(-1)!.text;
        expect(reply).toContain("latest messages first");
        expect(reply).toContain("1. Claude");
        const newerLine = reply.split("\n").find(line => /^1\. Claude/.test(line))!;
        expect(newerLine).toContain("started 5 Dec 2026");
        expect(newerLine).toContain("last message 7 Dec 2026");
        const oldLine = reply.split("\n").find(line => /^2\. Antigravity/.test(line))!;
        expect(oldLine).toContain("started 1 Dec 2026");
        expect(oldLine).toContain("last message 1 Dec 2026");
        expect(oldLine).not.toContain("8 Dec 2026");
      };
      await search();
      await f.bot.handleUpdate({ update_id: 101, message: { ...message(101, "/use 2"), chat: { id: chatId, type: "private" } } });
      await search();
      await f.bot.disposeProviders();
      f = await botFixture({ enableClaudeProvider: true });
      await search();
    } finally { await f.bot.disposeProviders(); }
  });

  it.each([true, false])("keeps native dates without inventing timestamps during discovery, native date available=%s", async (hasDate) => {
    const f = await botFixture();
    try {
      await f.send("/agy");
      clients[0].rows = [{ sessionId: "outside-london", cwd: folder, title: "London native conversation", ...(hasDate ? { updatedAt: "2026-12-01T11:00:00Z" } : {}) }];
      await f.send("/sessions");
      await f.send("/find London");
      expect(f.sent.at(-1)?.text).toContain(`started unknown, last message ${hasDate ? "1 Dec 2026" : "unknown"}`);
      await f.send("/find London");
      expect(f.sent.at(-1)?.text).toContain(`started unknown, last message ${hasDate ? "1 Dec 2026" : "unknown"}`);
    } finally { await f.bot.disposeProviders(); }
  });

  it.each([false, true])("reports an incomplete index instead of misleading search results, Antigravity match=%s", async (hasAntigravityMatch) => {
    const f = await botFixture({ enableClaudeProvider: true });
    try {
      if (hasAntigravityMatch) {
        await f.send("/agy");
        await f.send("London Antigravity work");
        await until(() => f.sent.some(item => item.text.includes("reply: London Antigravity work")));
      }
      mockSearchIndex.status.mockReturnValue({ ready: false, refreshing: true, indexedFiles: 200, pendingFiles: 828 });
      await f.send("/find London");
      expect(f.sent.at(-1)?.text).toContain("still rebuilding Claude and Codex");
      expect(f.sent.at(-1)?.text).toContain("200 sessions indexed, 828 still to go");
      expect(f.sent.at(-1)?.text).not.toContain('Sessions matching');
      expect(mockSearchIndex.search).not.toHaveBeenCalled();
      expect(mockSearchIndex.refresh).toHaveBeenCalled();

      mockSearchIndex.status.mockReturnValue({ ready: true, refreshing: false, indexedFiles: 1028, pendingFiles: 0 });
      mockSearchIndex.search.mockReturnValue({ hits: [{ provider: "claude", sessionId: "london-claude", title: "London promo video audio sync",
        filePath: "london.jsonl", workspace: folder, updatedAt: Date.now(), snippet: "The London video is done" }], totalMatches: 1 });
      await f.send("/find London");
      expect(f.sent.at(-1)?.text).toContain("London promo video audio sync");
      expect(f.sent.at(-1)?.text).toContain("Claude");
      if (hasAntigravityMatch) expect(f.sent.at(-1)?.text).toContain("Antigravity");
    } finally { await f.bot.disposeProviders(); }
  });
  it.each([
    ["/claude", true], ["/provider claude", true], ["/claude@TeleCodeBot", true],
    ["/claude", false], ["/provider claude", false],
  ])("returns via %s to the last Claude conversation despite refreshed imports (saved pointer: %s)", async (command, savedPointer) => {
    const catalog = vi.spyOn(ClaudeProviderAdapter.prototype, "listModels").mockResolvedValue([]);
    let f = await botFixture({ enableClaudeProvider: true });
    try {
      await f.send("/agy"); await f.send("/new claude");
      const state = f.state();
      const remembered = state.sessions.find((session: any) => session.provider === "claude");
      const gravity = state.sessions.find((session: any) => session.provider === "antigravity");
      await f.bot.disposeProviders();
      remembered.lastSelectedAt = 100;
      const imported = { ...remembered, id: "claude-imported", providerSessionId: "00000000-0000-4000-8000-000000000001", displayName: "Recently refreshed old conversation", lastSelectedAt: undefined, updatedAt: Date.now() + 100_000 };
      const older = { ...imported, id: "claude-older", providerSessionId: "00000000-0000-4000-8000-000000000002", lastSelectedAt: savedPointer ? 200 : 50 };
      const gravityImport = { ...gravity, id: "antigravity-imported", providerSessionId: "native-imported", lastSelectedAt: undefined, updatedAt: Date.now() + 100_000 };
      state.sessions.push(imported, older, gravityImport);
      state.lanes[0].sessionIds.push(imported.id, older.id, gravityImport.id);
      writeFileSync(path.join(folder, ".telecode", "agent-sessions.json"), JSON.stringify(state));
      if (!savedPointer) writeFileSync(path.join(folder, ".telecode", "provider-state", "claude.json"), JSON.stringify({ version: 1, sessions: [] }));
      f = await botFixture({ enableClaudeProvider: true });
      await f.send("/agy");
      expect(f.state().lanes[0].selectedSessionId).toBe(gravity.id);
      await f.send(command);
      expect(f.registry.getActiveProvider("123")).toBe("claude");
      expect(f.state().lanes[0].selectedSessionId).toBe(remembered.id);
      const pointer = JSON.parse(readFileSync(path.join(folder, ".telecode", "provider-state", "claude.json"), "utf8"));
      expect(pointer.sessions.find((record: any) => record.telegramContextKey === "123").sessionId).toBe(remembered.providerSessionId);
      await f.send("/agy"); await f.send("/claude");
      expect(f.state().lanes[0].selectedSessionId).toBe(remembered.id);
    } finally { await f.bot.disposeProviders(); catalog.mockRestore(); }
  });

  it.each(["/new claude", "/new@TeleCodeBot CLAUDE opus", "/new claude-code", "/new claudecode"])("routes %s to a fresh Claude session without interrupting Antigravity", async command => {
    const catalog = vi.spyOn(ClaudeProviderAdapter.prototype, "listModels").mockResolvedValue([]);
    const f = await botFixture({ enableClaudeProvider: true });
    try {
      await f.send("/agy"); clients[0].blocked = true;
      await f.send("working"); await until(() => clients[0].pending.length === 1);
      const original = f.state().sessions[0].providerSessionId;
      await f.send(command);
      expect(f.registry.getActiveProvider("123")).toBe("claude");
      expect(f.sent.at(-1)?.text).toContain("New Claude session ready");
      const claude = f.state().sessions.find((session: any) => session.provider === "claude");
      expect(claude.providerSessionId).toBeTruthy();
      expect(claude.metadata.model).toBe(command.endsWith("opus") ? "opus" : "sonnet");
      expect(clients[0].pending).toHaveLength(1);
      expect(clients[0].closed).toBe(false);
      clients[0].complete("Original Antigravity finished.");
      await until(() => f.sent.some(item => item.text.includes("Original Antigravity finished.")));
      expect(f.state().sessions.find((session: any) => session.providerSessionId === original)).toBeDefined();
    } finally { await f.bot.disposeProviders(); catalog.mockRestore(); }
  });

  it.each(["codex", "code", "openai"])("routes /new %s to a fresh Codex session", async name => {
    const info = { threadId: null, workspace: folder, model: "gpt-test", launchProfileId: "default", launchProfileLabel: "Default",
      launchProfileBehavior: "danger-full-access, never approve", sandboxMode: "danger-full-access", approvalPolicy: "never", unsafeLaunch: true };
    const prepare = vi.fn(() => info);
    const runtime = { getInfo: () => info, getCurrentWorkspace: () => folder, prepareNewThread: prepare,
      isProcessing: () => false, getProcessingKind: () => null, dispose: vi.fn() };
    vi.mocked(createCodexSession).mockResolvedValueOnce(runtime as any);
    const f = await botFixture();
    try {
      await f.send("/agy"); const original = f.state().sessions[0].providerSessionId;
      await f.send(`/new ${name}`);
      expect(f.registry.getActiveProvider("123")).toBe("codex");
      expect(prepare).toHaveBeenCalledWith(folder);
      expect(f.sent.at(-1)?.text).toContain("New Codex session ready");
      expect(f.state().sessions.some((session: any) => session.providerSessionId === original)).toBe(true);
      expect(clients).toHaveLength(1);
      expect(clients[0].calls.some(call => call.method === "session/prompt")).toBe(false);
    } finally { await f.bot.disposeProviders(); f.registry.disposeAll(); }
  });

  it.each(["hermes", "hermes:social"])("routes /new %s to Hermes with its requested profile", async name => {
    const create = vi.fn(async () => ({ id: "new-hermes", info: { model: "fixture" } }));
    const runtime = { available: () => true, external: () => undefined, create, dispose: async () => {} } as unknown as HermesRuntime;
    const f = await botFixture({}, false, { hermesRuntime: runtime, hermesRuntimeFor: () => runtime });
    try {
      await f.send("/agy"); await f.send(`/new ${name}`);
      expect(f.registry.getActiveProvider("123")).toBe("hermes");
      expect(create).toHaveBeenCalledWith(folder, undefined, undefined);
      const hermes = f.state().sessions.find((session: any) => session.provider === "hermes");
      expect(hermes.metadata.profile).toBe(name.includes(":") ? "social" : undefined);
      expect(f.sent.at(-1)?.text).toContain("New Hermes");
      expect(f.sent.at(-1)?.text).toContain("Model: fixture. Reasoning:");
      expect(f.sent.at(-1)?.text).toContain("Auto-compact:");
      expect(f.sent.at(-1)?.text).not.toContain("Session: ");
      expect(clients).toHaveLength(1);
      await f.send("/new agy");
      expect(f.registry.getActiveProvider("123")).toBe("antigravity");
      expect(clients).toHaveLength(2);
    } finally { await f.bot.disposeProviders(); }
  });

  it("configures Antigravity model aliases and thought level before the coordinator submits the task", async () => {
    const f = await botFixture();
    try {
      const backend = f.bot.coordinator!["backend"];
      const args = { agent: "antigravity", prompt: "Check the build", model: "flash" };
      const bad = await backend.startSession("123", { ...args, reasoningEffort: "bogus" });
      expect(bad.ok).toBe(false);
      expect(clients[0].calls.some(c => c.method === "session/prompt")).toBe(false);
      const result = await backend.startSession("123", { ...args, reasoningEffort: "low" });
      expect(result.ok, result.message).toBe(true);
      expect(result.message).toContain("Model: gemini-flash. Reasoning: low. Auto-compact:");
      await until(() => clients[1].calls.some(c => c.method === "session/prompt"));
      const methods = clients[1].calls.map(c => c.method);
      expect(methods.lastIndexOf("session/set_config_option")).toBeLessThan(methods.indexOf("session/prompt"));
      await until(() => f.state().sessions.some((s: any) => s.status === "completed"));
    } finally { await f.bot.disposeProviders(); }
  });

  it("feeds coordinated Antigravity progress to voice while preserving the chat's edit preference", async () => {
    const f = await botFixture();
    try {
      await f.send("/agy"); await f.send("/verbosity edit");
      clients[0].blocked = true;
      await f.send("check the build");
      await until(() => clients[0].pending.length === 1);
      await f.send("/coord on");
      const progress: string[] = [];
      const unsubscribe = f.bot.voiceSessions!.subscribe("123", () => {}, (_, text) => progress.push(text));
      clients[0].text("AGY_STATUS");
      clients[0].update({ sessionUpdate: "tool_call", status: "in_progress", title: "read" });
      await until(() => progress.length === 1);
      clients[0].complete("AGY_FINAL");
      await until(() => f.state().sessions[0].status === "completed");
      expect(progress[0]).toContain("AGY_STATUS");
      expect(f.sent.some(item => item.text.includes("AGY_STATUS"))).toBe(false);
      expect(f.sent.some(item => item.text === "AGY_FINAL")).toBe(true);
      expect(f.registry.getProgressDelivery("123")).toBe("edit");
      unsubscribe();
    } finally { await f.bot.disposeProviders(); }
  });

  it("shares /verbosity across providers and edits progress while keeping the final answer separate", async () => {
    const f = await botFixture();
    try {
      await f.send("/agy"); await f.send("/verbosity edit");
      expect(f.registry.getProgressDelivery("123")).toBe("edit");
      clients[0].blocked = true;
      await f.send("progress fixture"); await until(() => clients[0].pending.length === 1);
      clients[0].text("Checking first."); clients[0].update({ sessionUpdate: "tool_call_update", status: "in_progress", title: "read" });
      await until(() => f.sent.some(item => item.text.includes("Checking first.")));
      clients[0].text("Found the cause."); clients[0].update({ sessionUpdate: "tool_call", status: "in_progress", title: "read" });
      await until(() => f.sent.some(item => item.method === "editMessageText" && item.text.includes("Found the cause.")));
      expect(f.sent.filter(item => item.method === "sendMessage" && item.text.includes("Checking first."))).toHaveLength(1);
      await f.send("/verbosity none");
      clients[0].text("Do not deliver this progress."); clients[0].update({ sessionUpdate: "tool_call_update", status: "completed", title: "read" });
      clients[0].complete("Separate final.");
      await until(() => f.state().sessions[0].status === "completed");
      expect(f.sent.some(item => item.text.includes("Do not deliver this progress."))).toBe(false);
      expect(f.sent.some(item => item.method === "sendMessage" && item.text === "Separate final.")).toBe(true);
      expect(clients[0].calls.filter(call => call.method === "session/prompt")).toHaveLength(1);
    } finally { await f.bot.disposeProviders(); }
  });

  it("reads live quota while busy without sending a model prompt or changing conversations", async () => {
    const report = vi.spyOn(adapter, "getQuotaReport").mockResolvedValue("Gemini weekly limit: 88% remaining, resets tomorrow.");
    const f = await botFixture();
    try {
      await f.send("/agy"); clients[0].blocked = true;
      await f.send("working"); await until(() => clients[0].pending.length === 1);
      const native = f.state().sessions[0].providerSessionId;
      await f.send("/usage"); await f.send("/quota");
      expect(report).toHaveBeenCalledTimes(2);
      expect(report).toHaveBeenCalledWith(folder);
      expect(f.sent.at(-1)?.text).toContain("88% remaining");
      expect(clients[0].calls.filter(call => call.method === "session/prompt")).toHaveLength(1);
      expect(f.state().sessions[0].providerSessionId).toBe(native);
      report.mockRejectedValueOnce(new Error("Quota unavailable"));
      await f.send("/usage");
      expect(f.sent.at(-1)?.text).toContain("Quota unavailable");
      expect(clients[0].pending).toHaveLength(1);
      await f.send("/stop");
    } finally { await f.bot.disposeProviders(); }
  });
  it("resolves short model choices and carries model, thinking and mode into a fresh session", async () => {
    const setup = (client: FakeAcp) => { client.options[0].options.push({ value: "gemini-4-neon", name: "Gemini 4 Neon" }); };
    nextSetup = setup;
    const f = await botFixture();
    try {
      await f.send("/agy"); await f.send("/model neon"); await f.send("/effort LOW"); await f.send("/mode PLAN");
      expect(f.state().sessions[0].metadata).toMatchObject({ model: "gemini-4-neon", effort: "low", mode: "plan" });
      nextSetup = setup; await f.send("/new");
      expect(clients[1].calls.filter(call => call.method === "session/set_config_option").map(call => [call.params.configId, call.params.value]))
        .toEqual([["model", "gemini-4-neon"], ["thought_level", "low"], ["mode", "plan"]]);
      await f.send("model neon");
      expect(f.sent.at(-1)?.text).toContain("model set to gemini-4-neon");
      await f.send("/model argon");
      expect(f.sent.at(-1)?.text).toContain("Unknown or ambiguous model");
      expect(clients.flatMap(client => client.calls).filter(call => call.method === "session/prompt")).toHaveLength(0);
    } finally { await f.bot.disposeProviders(); }
  });

  it("keeps Antigravity numbers tied to the displayed catalogue across native updates", async () => {
    const f = await botFixture();
    try {
      await f.send("/agy"); await f.send("/model");
      const client = clients[0];
      client.options[0].options.reverse();
      client.update({ sessionUpdate: "config_option_update", configOptions: structuredClone(client.options) });
      await f.send("/model 2");
      expect(client.calls.filter(call => call.method === "session/set_config_option").at(-1)?.params.value).toBe("gemini-flash");
      await f.send("/model 99");
      expect(f.sent.at(-1)?.text).toContain("1 to 2");
      await f.send("/new"); await f.send("/model 2");
      expect(f.sent.at(-1)?.text).toContain("Run /model");
    } finally { await f.bot.disposeProviders(); }
  });
  it("warns about removed preferences without making fresh sessions unusable", async () => {
    nextSetup = client => {
      client.options[0].options.push({ value: "gemini-4-neon", name: "Gemini 4 Neon" });
    };
    const f = await botFixture();
    try {
      await f.send("/agy"); await f.send("/model neon"); await f.send("/effort low"); await f.send("/mode plan");
      nextSetup = client => {
        client.options[1].options = [{ value: "high", name: "High" }];
        client.options[2].options = [{ value: "default", name: "Default" }];
      };
      await f.send("/new");
      expect(f.sent.at(-1)?.text).toContain("Saved model gemini-4-neon is no longer offered");
      expect(f.sent.at(-1)?.text).toContain("Saved effort low is no longer offered");
      expect(f.sent.at(-1)?.text).toContain("Saved mode plan is no longer offered");
      expect(clients[1].calls.filter(call => call.method === "session/set_config_option")).toHaveLength(0);
      await f.send("/status");
      expect(f.sent.at(-1)?.text).toContain("Model: gemini-test");
      await f.send("still usable");
      await until(() => f.sent.some(item => item.text.includes("reply: still usable")));
    } finally { await f.bot.disposeProviders(); }
  });
  it("reacts to the original message while working and after success", async () => {
    const f = await botFixture({ enableTelegramReactions: true });
    try {
      await f.send("/agy"); clients[0].blocked = true;
      const source = await f.send("reaction fixture"); await until(() => clients[0].pending.length === 1);
      expect(f.reactions()).toEqual([{ messageId: source, emojis: ["👀"] }]);
      clients[0].complete("Success.");
      await until(() => f.reactions().length === 2);
      expect(f.reactions()).toEqual([{ messageId: source, emojis: ["👀"] }, { messageId: source, emojis: ["👍"] }]);
      expect(f.state().sessions[0].status).toBe("completed");
    } finally { await f.bot.disposeProviders(); }
  });
  it.each(["quota", "stop", "controller-error"])("clears the working reaction after %s without signalling success", async failure => {
    const f = await botFixture({ enableTelegramReactions: true });
    try {
      await f.send("/agy"); clients[0].failPrompt = failure === "quota"; clients[0].blocked = failure !== "quota";
      const source = await f.send("unsuccessful fixture");
      if (failure !== "quota") {
        await until(() => clients[0].pending.length === 1);
        if (failure === "stop") {
          await f.send("do not run this queued message");
          await f.send("/stop");
        } else {
          vi.spyOn(adapter, "getSessionInfo").mockRejectedValueOnce(new Error("Fixture metadata unavailable"));
          clients[0].complete("Native turn finished.");
        }
      }
      await until(() => f.reactions().length === 2);
      expect(f.reactions()).toEqual([{ messageId: source, emojis: ["👀"] }, { messageId: source, emojis: [] }]);
      expect(f.state().sessions[0].status).toBe(failure === "stop" ? "aborted" : "failed");
    } finally { await f.bot.disposeProviders(); }
  });
  it("keeps reactions attached to each queued or background message", async () => {
    const f = await botFixture({ enableTelegramReactions: true });
    try {
      await f.send("/agy"); clients[0].blocked = true;
      const first = await f.send("first task"); await until(() => clients[0].pending.length === 1);
      const queued = await f.send("queued task");
      expect(f.reactions()).toEqual([{ messageId: first, emojis: ["👀"] }]);
      await f.send("/new");
      const foreground = await f.send("new foreground task");
      await until(() => f.reactions().some(item => item.messageId === foreground && item.emojis?.[0] === "👍"));
      clients[0].complete("Background result.");
      await until(() => clients[0].pending.length === 1);
      expect(f.reactions().filter(item => item.messageId === first)).toEqual([
        { messageId: first, emojis: ["👀"] }, { messageId: first, emojis: ["👍"] },
      ]);
      expect(f.reactions().filter(item => item.messageId === queued)).toEqual([{ messageId: queued, emojis: ["👀"] }]);
      clients[0].complete("Queued result.");
      await until(() => f.reactions().some(item => item.messageId === queued && item.emojis?.[0] === "👍"));
      for (const messageId of [first, queued, foreground]) expect(f.reactions().filter(item => item.messageId === messageId)).toEqual([
        { messageId, emojis: ["👀"] }, { messageId, emojis: ["👍"] },
      ]);
    } finally { await f.bot.disposeProviders(); }
  });
  it("finishes normally when Telegram rejects reactions", async () => {
    const f = await botFixture({ enableTelegramReactions: true }, true);
    try {
      await f.send("/agy"); await f.send("reaction rejection fixture");
      await until(() => f.reactions().length === 2);
      expect(f.state().sessions[0].status).toBe("completed");
      expect(f.sent.some(item => item.text.includes("reply: reaction rejection fixture"))).toBe(true);
    } finally { await f.bot.disposeProviders(); }
  });
  it("delivers progress without tool-call or recoverable tool-failure messages", async () => {
    const f = await botFixture();
    try {
      await f.send("/agy"); clients[0].blocked = true;
      await f.send("check progress delivery"); await until(() => clients[0].pending.length === 1);
      const start = f.sent.length;
      clients[0].text("I am checking "); clients[0].text("the first result.");
      clients[0].update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "private reasoning fixture" } });
      clients[0].onUpdate?.({ sessionId: "another-conversation", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "wrong conversation fixture" } } });
      clients[0].update({ sessionUpdate: "tool_call", toolCallId: "read-first", title: "Read first result", kind: "read", status: "pending" });
      clients[0].update({ sessionUpdate: "tool_call_update", toolCallId: "read-first", title: "Read first result", status: "in_progress" });
      await until(() => f.sent.slice(start).some(item => item.text === "I am checking the first result."));
      expect(f.state().sessions[0].status).toBe("running");
      expect(f.sent.slice(start).filter(item => item.method === "sendMessage").map(item => item.text)).toEqual([
        "I am checking the first result.",
      ]);
      clients[0].update({ sessionUpdate: "tool_call_update", toolCallId: "read-first", title: "Read first result", status: "completed" });
      clients[0].text("The first result is checked. I am verifying the second.");
      clients[0].update({ sessionUpdate: "tool_call", toolCallId: "read-second", title: "Read second result", kind: "read", status: "in_progress" });
      await until(() => f.sent.slice(start).some(item => item.text === "The first result is checked. I am verifying the second."));
      expect(f.state().sessions[0].status).toBe("running");
      clients[0].update({ sessionUpdate: "tool_call_update", toolCallId: "read-second", title: "Read second result", status: "failed", content: [{ content: { text: "temporary native tool error" } }] });
      clients[0].complete("Both results verified.");
      await until(() => f.state().sessions[0].status === "completed");
      expect(f.sent.slice(start).filter(item => item.method === "sendMessage").map(item => item.text)).toEqual([
        "I am checking the first result.",
        "The first result is checked. I am verifying the second.", "Both results verified.",
      ]);
    } finally { await f.bot.disposeProviders(); }
  });
  it("routes prompts, controls, native skills, history and search without invoking Codex", async () => {
    const f = await botFixture();
    try {
      await f.send("/antigravity"); await until(() => Boolean(clients[0].calls.length)); await new Promise(resolve => setTimeout(resolve, 10));
      await f.send("distinctive canary"); await until(() => f.sent.some(item => item.text.includes("reply: distinctive canary")));
      await f.send("/model"); await f.send("/model 2"); await f.send("/effort low"); await f.send("/mode plan"); await f.send("/rename Test conversation");
      for (const text of ["/status", "/help", "/commands", "/history", "/last", "/mcp", "/backend", "/login", "/logout", "/rollback"]) await f.send(text);
      expect(f.sent.some(item => item.text.includes("Starter Quota"))).toBe(true);
      expect(f.sent.some(item => item.text.includes("/rollback is not exposed"))).toBe(true);
      expect(f.sent.some(item => item.text.includes("2. Gemini Flash"))).toBe(true);
      expect(clients[0].calls.some(call => call.method === "session/set_config_option" && call.params.value === "gemini-flash")).toBe(true);
      await f.send("/compact"); await until(() => clients[0].calls.filter(call => call.method === "session/prompt").length === 2);
      const compactCall = clients[0].calls.filter(call => call.method === "session/prompt")[1];
      expect(compactCall?.params.prompt[0].text).toBe("/compact");
      await until(() => f.state().sessions.every((session: any) => session.status !== "running"));
      await f.send("/find distinctive canary"); expect(f.sent.at(-1)?.text).toContain("Test conversation");
      await f.send("/use 1"); expect(f.registry.getActiveProvider("123")).toBe("antigravity");
      const callsPlaced: Array<{ sourceContextKey: string; mode?: string; message?: string }> = [];
      f.bot.placeWhatsAppCall = async (opts) => {
        callsPlaced.push(opts);
        return { callId: `call-${callsPlaced.length}`, mode: opts.mode, sessionTitle: opts.mode === "direct" ? "Test conversation" : undefined, provider: "antigravity" };
      };
      await f.send("/call coordinator");
      await f.send("/call");
      expect(callsPlaced).toEqual([
        { sourceContextKey: "123", mode: "coordinator", message: undefined },
        { sourceContextKey: "123", mode: "direct", message: undefined },
      ]);
      expect(f.sent.some(item => item.text.includes("Calling you on WhatsApp now in Coordinator mode."))).toBe(true);
      expect(f.sent.some(item => item.text.includes("connected directly to this antigravity session"))).toBe(true);
      expect(f.reactions()).toEqual([]);
    } finally { await f.bot.disposeProviders(); }
  });
  it("keeps parallel sessions separate, queues, steers and stops a background session by number", async () => {
    const f = await botFixture();
    try {
      await f.send("/agy"); clients[0].blocked = true;
      await f.send("long original"); await until(() => clients[0].pending.length === 1);
      await f.send("queued guidance"); await f.send("s");
      expect(clients[0].calls.filter(call => call.method === "session/prompt")).toHaveLength(2);
      await f.send("/new"); expect(clients[0].closed).toBe(false);
      await f.send("second conversation"); await until(() => f.sent.some(item => item.text.includes("reply: second conversation")));
      await f.send("/sessions"); const list = f.sent.map(item => item.text).join("\n");
      const number = list.split("\n").find(line => /^\d+\. Antigravity, running/.test(line))?.match(/^\d+/)?.[0];
      expect(number).toBeDefined(); await f.send(`/stop ${number}`);
      await until(() => f.state().sessions.every((session: any) => session.status !== "running"));
      expect(clients[0].calls.some(call => call.method === "session/cancel")).toBe(true);
      expect(f.state().sessions.filter((session: any) => session.provider === "antigravity")).toHaveLength(2);
    } finally { await f.bot.disposeProviders(); }
  });
  it("keeps queued work waiting until the steered turn really finishes", async () => {
    const f = await botFixture();
    try {
      await f.send("/agy"); clients[0].blocked = true;
      await f.send("original work"); await until(() => clients[0].pending.length === 1);
      await f.send("next separate task"); await f.send("/steer changed requirement");
      await f.send("/status"); expect(f.sent.at(-1)?.text).toContain("Queued messages: 1");
      expect(f.state().jobs).toHaveLength(1);
      expect(f.state().jobs[0].status).toBe("running");
      expect(f.sent.some(item => /Antigravity turn completed|Antigravity finished/.test(item.text))).toBe(false);
      clients[0].complete(" steered work finished");
      await until(() => clients[0].calls.filter(call => call.method === "session/prompt").length === 3);
      expect(clients[0].calls.filter(call => call.method === "session/prompt")[2].params.prompt[0].text).toContain("next separate task");
      clients[0].complete("queued work finished");
      await until(() => f.state().jobs.every((job: any) => job.status === "completed"));
    } finally { await f.bot.disposeProviders(); }
  });
  it("does not run queued guidance twice when the steered prompt finishes immediately", async () => {
    const f = await botFixture();
    try {
      await f.send("/agy"); clients[0].blocked = true;
      await f.send("original work"); await until(() => clients[0].pending.length === 1);
      vi.spyOn(clients[0], "request").mockImplementationOnce(async (method, params) => {
        clients[0].calls.push({ method, params });
        clients[0].pending.shift()!({ stopReason: "end_turn" });
        clients[0].text("Immediate steered final");
        return { stopReason: "end_turn" };
      });
      await f.send("queued guidance"); await f.send("s");
      await until(() => f.state().jobs.every((job: any) => job.status === "completed"));
      expect(f.state().jobs).toHaveLength(1);
      expect(clients[0].calls.filter(call => call.method === "session/prompt")).toHaveLength(2);
      expect(f.sent.filter(item => item.text === "Immediate steered final")).toHaveLength(1);
    } finally { await f.bot.disposeProviders(); }
  });
  it("keeps queued guidance and the approval open if steering cannot be accepted", async () => {
    const f = await botFixture();
    try {
      await f.send("/agy"); clients[0].permission = true;
      await f.send("original requiring approval");
      await until(() => f.sent.some(item => item.text.includes("Approval ")));
      const approval = f.sent.find(item => item.text.includes("Approval "))!;
      const callback = approval.markup.inline_keyboard[0][0].callback_data;
      await f.send("keep this queued guidance"); await f.send("s");
      expect(f.sent.at(-1)?.text).toContain("Queued messages are still waiting");
      expect(f.state().jobs[0].status).toBe("running");
      await f.send("/status"); expect(f.sent.at(-1)?.text).toContain("Queued messages: 1");
      expect(clients[0].permissionResult).toBeUndefined();
      expect(clients[0].calls.filter(call => call.method === "session/prompt")).toHaveLength(1);
      clients[0].permission = false;
      await f.bot.handleUpdate({ update_id: 1000, callback_query: { id: "approval", from: message(1, "").from, chat_instance: "test", data: callback, message: message(1, "") } });
      await until(() => f.sent.some(item => item.text.includes("reply: keep this queued guidance")));
      expect(clients[0].permissionResult?.outcome.optionId).toBe("once");
      await until(() => f.state().jobs.every((job: any) => job.status === "completed"));
    } finally { await f.bot.disposeProviders(); }
  });
  it("denies expired approvals and uses permission buttons, with no synthetic retries", async () => {
    const f = await botFixture();
    try {
      await f.send("/agy"); clients[0].permission = true; await f.send("edit fixture");
      await until(() => f.sent.some(item => item.text.includes("Approval ")));
      const item = f.sent.find(item => item.text.includes("Approval "))!;
      const callback = item.markup.inline_keyboard[0][0].callback_data;
      await f.bot.handleUpdate({ update_id: 1000, callback_query: { id: "approval", from: message(1, "").from, chat_instance: "test", data: callback, message: message(1, "") } });
      await until(() => Boolean(clients[0].permissionResult));
      expect(clients[0].permissionResult?.outcome.optionId).toBe("once");
      await until(() => f.state().sessions.every((session: any) => session.status !== "running"));
      await f.send("/allow expired"); expect(f.sent.at(-1)?.text).toContain("Nothing was approved");
      clients[0].failPrompt = true; await f.send("quota fixture"); await until(() => f.sent.some(item => item.text.includes("Quota exhausted")));
      expect(clients[0].calls.filter(call => call.method === "session/prompt")).toHaveLength(2);
    } finally { await f.bot.disposeProviders(); }
  });
  it.each(["button", "command", "plain"])("selects the exact offered always-allow option through %s", async via => {
    const f = await botFixture();
    try {
      await f.send("/agy"); clients[0].permission = true;
      clients[0].permissionOptions = [
        { optionId: "native:always:read", name: "Always allow this path", kind: "allow_always" },
        { optionId: "native:once:read", name: "Allow once", kind: "allow_once" },
        { optionId: "native:reject", name: "Deny", kind: "reject_once" },
      ];
      await f.send("approval choice fixture");
      await until(() => f.sent.some(item => item.text.includes("Approval ")));
      const item = f.sent.find(item => item.text.includes("Approval "))!;
      const id = item.text.match(/Approval ([a-z0-9-]+):/)![1];
      expect(item.text).toContain(`/allow ${id} always`);
      if (via === "button") {
        const button = item.markup.inline_keyboard.flat().find((button: any) => button.text === "Always allow this path");
        await f.bot.handleUpdate({ update_id: 1001, callback_query: { id: "always-choice", from: message(1, "").from, chat_instance: "test", data: button.callback_data, message: message(1, "") } });
      } else await f.send(via === "command" ? `/allow ${id} always` : "always");
      await until(() => Boolean(clients[0].permissionResult));
      expect(clients[0].permissionResult).toEqual({ outcome: { outcome: "selected", optionId: "native:always:read" } });
      expect(f.sent.some(item => item.text.includes("Always-allow choice sent"))).toBe(true);
    } finally { await f.bot.disposeProviders(); }
  });
  it("selects allow-once by its native kind and leaves unsupported always requests unapproved", async () => {
    const f = await botFixture();
    try {
      await f.send("/agy"); clients[0].permission = true;
      clients[0].permissionOptions = [{ optionId: "native:once", name: "Toestaan", kind: "allow_once" }];
      clients[0].permissionCall = { title: "Opaque action", kind: "other" };
      await f.send("once fixture"); await until(() => f.sent.some(item => item.text.includes("Approval ")));
      const id = f.sent.find(item => item.text.includes("Approval "))!.text.match(/Approval ([a-z0-9-]+):/)![1];
      await f.send(`/allow ${id} always`);
      expect(f.sent.at(-1)?.text).toContain("did not offer always allow");
      expect(clients[0].permissionResult).toBeUndefined();
      await f.send(`/allow ${id}`); await until(() => Boolean(clients[0].permissionResult));
      expect(clients[0].permissionResult?.outcome.optionId).toBe("native:once");
    } finally { await f.bot.disposeProviders(); }
  });
  it("enables YOLO for a pending approval and every subsequent action", async () => {
    const f = await botFixture();
    try {
      await f.send("/agy"); clients[0].permission = true;
      await f.send("pending approval fixture"); await until(() => f.sent.some(item => item.text.includes("Approval ")));
      const id = f.sent.find(item => item.text.includes("Approval "))!.text.match(/Approval ([a-z0-9-]+):/)![1];
      await f.send("/permissions YOLO");
      await until(() => f.state().sessions[0].status === "completed");
      expect(clients[0].permissionResult?.outcome.optionId).toBe("once");
      expect(adapter.getPermissionMode()).toBe("yolo");
      await f.send("/permissions"); expect(f.sent.at(-1)?.text).toContain("All tool actions are allowed automatically");
      clients[0].permissionCall = { title: "Entirely different action", kind: "execute", rawInput: { command: "different" } };
      clients[0].permissionOptions = [{ optionId: "different:allow", name: "Toestaan", kind: "allow_once" }];
      await f.send("different action fixture"); await until(() => clients[0].calls.filter(call => call.method === "session/prompt").length === 2 && f.state().sessions[0].status === "completed");
      expect(clients[0].permissionResult?.outcome.optionId).toBe("different:allow");
      expect(f.sent.filter(item => item.text.includes("Approval "))).toHaveLength(1);
      await f.send(`/allow ${id}`); expect(f.sent.at(-1)?.text).toContain("Nothing was approved");
      await f.send("/yolo OFF"); expect(adapter.getPermissionMode()).toBe("ask");
      clients[0].permissionResult = undefined;
      await f.send("ask again"); await until(() => f.sent.filter(item => item.text.includes("Approval ")).length === 2);
      const nextId = f.sent.filter(item => item.text.includes("Approval ")).at(-1)!.text.match(/Approval ([a-z0-9-]+):/)![1];
      await f.send(`/deny ${nextId}`);
      await until(() => f.state().sessions[0].status === "completed");
      expect(clients[0].permissionResult?.outcome.outcome).toBe("cancelled");
    } finally { await f.bot.disposeProviders(); }
  });
  it("applies the YOLO shortcut to new sessions and shows the mode in status", async () => {
    const f = await botFixture();
    try {
      await f.send("/agy"); await f.send("/yolo");
      expect(adapter.getPermissionMode()).toBe("yolo");
      expect(clients[0].closed).toBe(true);
      await f.send("/status"); expect(f.sent.at(-1)?.text).toContain("YOLO, allow all tool actions");
      const native = f.state().sessions[0].providerSessionId;
      expect(clients[1].calls.find(call => call.method === "session/resume")?.params.sessionId).toBe(native);
      nextSetup = client => { client.permission = true; };
      await f.send("/new"); await f.send("new action");
      await until(() => f.state().sessions.some((session: any) => session.providerSessionId === clients[2].id && session.status === "completed"));
      expect(clients[2].permissionResult?.outcome.optionId).toBe("once");
      expect(f.sent.some(item => item.text.includes("Approval "))).toBe(false);
      await f.send("/permissions ask"); await f.send("/status");
      expect(f.sent.at(-1)?.text).toContain("Permissions: ask");
      expect(clients[1].closed).toBe(true); expect(clients[2].closed).toBe(true);
    } finally { await f.bot.disposeProviders(); }
  });
  it("cold-resumes the same conversation and discovers native sessions", async () => {
    const f = await botFixture(); await f.send("/agy"); await f.send("remembered"); await until(() => f.state().sessions[0].status === "completed");
    const nativeId = f.state().sessions[0].providerSessionId; await f.bot.disposeProviders();
    adapter = new AntigravityProviderAdapter(path.join(folder, "transcripts"), () => { const client = new FakeAcp(); client.rows = [{ sessionId: "outside-session", cwd: folder, title: "Outside native conversation", updatedAt: new Date().toISOString() }]; clients.push(client); return client; });
    const resumed = await botFixture();
    try {
      await resumed.send("/status"); expect(clients.at(-1)!.calls.find(call => call.method === "session/resume")?.params.sessionId).toBe(nativeId);
      await resumed.send("/sessions"); expect(resumed.sent.at(-1)?.text).toContain("Outside native conversation");
      await resumed.send("/find remembered"); expect(resumed.sent.at(-1)?.text).toContain("remembered");
    } finally { await resumed.bot.disposeProviders(); }
  });
  it("routes voice notes, photos and documents to Antigravity", async () => {
    const f = await botFixture({ enableTelegramReactions: true }); vi.stubGlobal("fetch", vi.fn(async () => new Response(Buffer.from("attachment"))));
    try {
      await f.send("/agy");
      await f.bot.handleUpdate({ update_id: 50, message: { ...message(50, ""), text: undefined, voice: { file_id: "voice", file_unique_id: "voice", duration: 1 } } });
      await until(() => clients[0].calls.some(call => call.method === "session/prompt" && call.params.prompt[0].text.includes("voice canary")));
      await until(() => f.state().sessions[0].status !== "running");
      await f.bot.handleUpdate({ update_id: 51, message: { ...message(51, ""), text: undefined, photo: [{ file_id: "photo.png", file_unique_id: "photo", width: 10, height: 10 }], caption: "photo canary" } });
      await until(() => clients[0].calls.some(call => call.method === "session/prompt" && call.params.prompt.some((block: any) => block.type === "image")));
      await until(() => f.state().sessions[0].status !== "running");
      await f.bot.handleUpdate({ update_id: 52, message: { ...message(52, ""), text: undefined, document: { file_id: "document", file_unique_id: "document", file_name: "sample.txt", mime_type: "text/plain" }, caption: "document canary" } });
      await until(() => clients[0].calls.some(call => call.method === "session/prompt" && call.params.prompt.some((block: any) => block.text?.includes("sample.txt"))));
      await until(() => f.reactions().filter(item => item.emojis?.[0] === "👍").length === 3);
      for (const messageId of [50, 51, 52]) expect(f.reactions().filter(item => item.messageId === messageId)).toEqual([
        { messageId, emojis: ["👀"] }, { messageId, emojis: ["👍"] },
      ]);
    } finally { await f.bot.disposeProviders(); }
  });
  // Codex creation throws in this file, so any fallback to Codex fails these tests.
  describe("voice notes and uploads while a sandboxed Hermes agent is selected", () => {
    const media = (id: number, extra: object) => ({ update_id: id, message: { ...message(id, ""), text: undefined, ...extra } });
    const voice = { voice: { file_id: "voice", file_unique_id: "voice", duration: 1 } };
    const photo = { photo: [{ file_id: "photo.png", file_unique_id: "photo", width: 10, height: 10 }], caption: "photo canary" };
    const doc = { document: { file_id: "document", file_unique_id: "document", file_name: "sample.txt", mime_type: "text/plain" }, caption: "document canary" };
    const setup = async () => {
      const prompts: Array<{ id: string; text: string }> = [];
      const runtime = {
        available: () => true, external: () => ({ workspace: path.join(folder, "agent", "work"), inbox: path.join(folder, "agent", "inbox"), outbox: path.join(folder, "agent", "outbox") }),
        create: vi.fn(async () => ({ id: "native-social", info: {} })), resume: vi.fn(async () => {}),
        prompt: vi.fn(async (id: string, text: string, emit: (text: string, final: boolean) => Promise<void>) => { prompts.push({ id, text }); await emit("SOCIAL_REPLY", true); }),
        interrupt: vi.fn(async () => {}), dispose: vi.fn(async () => {}),
      };
      mkdirSync(path.join(folder, "agent", "work"), { recursive: true });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(Buffer.from("attachment"))));
      const hermes = runtime as unknown as HermesRuntime;
      const f = await botFixture({}, false, { hermesRuntime: hermes, hermesRuntimeFor: () => hermes, hermesProfiles: () => ["social"] });
      await f.send("/hermes social");
      vi.mocked(createCodexSession).mockClear();
      return { f, runtime, prompts };
    };
    it("delivers each to the selected Hermes conversation, never to Codex", async () => {
      const { f, prompts } = await setup();
      try {
        await f.bot.handleUpdate(media(50, voice));
        await until(() => prompts.length === 1);
        expect(prompts[0]!.text).toContain("voice canary");
        expect(prompts[0]!.text).not.toContain("Voice message audio saved at");
        await until(() => f.state().sessions[0].status !== "running");
        await f.bot.handleUpdate(media(51, photo));
        await until(() => prompts.length === 2);
        await until(() => f.state().sessions[0].status !== "running");
        await f.bot.handleUpdate(media(52, doc));
        await until(() => prompts.length === 3);
        for (const [index, caption] of [[1, "photo canary"], [2, "document canary"]] as const) {
          expect(prompts[index]!.text).toContain(caption);
          const line = prompts[index]!.text.split("\n").find((entry) => entry.startsWith('"'))!;
          const copy = JSON.parse(line) as string;
          expect(copy.startsWith(path.join(folder, "agent", "inbox"))).toBe(true);
          expect(readFileSync(copy, "utf8")).toBe("attachment");
          expect(prompts[index]!.text).not.toContain(".telecode");
        }
        expect(prompts.every((entry) => entry.id === "native-social")).toBe(true);
        expect(createCodexSession).not.toHaveBeenCalled();
      } finally { await f.bot.disposeProviders(); }
    });
    it("reports an unreachable agent instead of handing the message to another one", async () => {
      const { f, runtime, prompts } = await setup();
      try {
        runtime.resume.mockRejectedValue(new Error("has no running gateway"));
        for (const [index, kind] of [voice, photo, doc].entries()) {
          f.sent.length = 0;
          await f.bot.handleUpdate(media(60 + index, kind));
          expect(f.sent.map((item) => item.text).join(" ")).toContain("No automatic provider fallback.");
        }
        expect(prompts).toHaveLength(0);
        expect(createCodexSession).not.toHaveBeenCalled();
      } finally { await f.bot.disposeProviders(); }
    });
  });
  it("hands a burst of files to Antigravity as one prompt, with the message that followed", async () => {
    const f = await botFixture({ uploadBatchQuietMs: 1000 }); vi.stubGlobal("fetch", vi.fn(async () => new Response(Buffer.from("video"))));
    try {
      await f.send("/agy");
      for (const index of [1, 2, 3]) {
        await f.bot.handleUpdate({ update_id: 60 + index, message: { ...message(60 + index, ""), text: undefined, document: { file_id: `clip${index}`, file_unique_id: `clip${index}`, file_name: `clip${index}.mp4`, mime_type: "video/mp4" } } });
      }
      expect(clients[0]?.calls.some(call => call.method === "session/prompt") ?? false).toBe(false);
      await f.send("make a reel from these");
      // The message closes the batch at once, without waiting out the quiet period.
      await until(() => clients[0].calls.some(call => call.method === "session/prompt"));
      const prompts = clients[0].calls.filter(call => call.method === "session/prompt");
      expect(prompts).toHaveLength(1);
      const text = prompts[0].params.prompt.map((block: any) => block.text ?? "").join("\n");
      expect(text).toContain("make a reel from these");
      expect(text.indexOf("clip1.mp4")).toBeLessThan(text.indexOf("clip2.mp4"));
      expect(text.indexOf("clip2.mp4")).toBeLessThan(text.indexOf("clip3.mp4"));
    } finally { vi.unstubAllGlobals(); await f.bot.disposeProviders(); }
  });
  it("blocks stale Codex menus and leaves unsupported commands out of prompts", async () => {
    const f = await botFixture();
    try {
      await f.send("/agy");
      for (const command of ["/goal_status", "/launch_profiles", "/rewind", "/children", "/permissions"]) await f.send(command);
      for (const data of ["model_0", "effort_0", "launch_0", "ws_0", "codex_abort:123"]) await f.bot.handleUpdate({ update_id: Math.floor(Math.random() * 100000), callback_query: { id: data, from: message(1, "").from, chat_instance: "test", data, message: message(1, "") } });
      expect(clients[0].calls.some(call => call.method === "session/prompt")).toBe(false);
      expect(f.sent.filter(item => item.method === "answerCallbackQuery")).toHaveLength(5);
    } finally { await f.bot.disposeProviders(); }
  });
  it("keeps explicit new, plain session shortcuts and queued-message cancellation provider aware", async () => {
    const f = await botFixture();
    try {
      await f.send("/new antigravity"); await f.send("/rename Original"); clients[0].blocked = true;
      await f.send("long task"); await until(() => clients[0].pending.length === 1);
      await f.send("do not run this queued text"); await f.send("/stop");
      await until(() => f.state().sessions[0].status === "aborted");
      expect(clients[0].calls.filter(call => call.method === "session/prompt")).toHaveLength(1);
      await f.send("/fork"); expect(f.sent.at(-1)?.text).toContain("without cloning history");
      await f.send("/sessions"); const number = f.sent.at(-1)!.text.split("\n").find(line => line.includes(": Original"))!.match(/^\d+/)![0];
      await f.send(`use ${number}`); expect(f.state().lanes[0].selectedSessionId).toBe(f.state().sessions[0].id);
      expect(clients.at(-1)!.calls.some(call => call.method === "session/resume")).toBe(true);
    } finally { await f.bot.disposeProviders(); }
  });
});

describe("Antigravity background tasks and wake-ups", () => {
  const fastTiming: AntigravityAdapterTiming = {
    midTurnFlushMs: 40,
    midTurnIdleFlushMs: 120,
    wakeupFlushMs: 40,
    wakeupIdleFlushMs: 120,
    backgroundHandoffMs: 250,
  };
  function fastAdapter(setup?: (client: FakeAcp, index: number) => void) {
    const localClients: FakeAcp[] = [];
    const localAdapter = new AntigravityProviderAdapter(path.join(folder, "fast-transcripts"), () => {
      const client = new FakeAcp();
      client.id = `fast-native-${localClients.length + 1}`;
      localClients.push(client);
      setup?.(client, localClients.length - 1);
      return client;
    }, fastTiming);
    return { localClients, localAdapter };
  }

  it("flushes mid-turn background status updates before completion without stealing final reply", async () => {
    const { localClients, localAdapter } = fastAdapter();
    adapter = localAdapter;
    const f = await botFixture();
    try {
      await f.send("/agy");
      localClients[0].blocked = true;
      await f.send("run long bg job");
      await until(() => localClients[0].pending.length === 1);
      const start = f.sent.length;
      localClients[0].update({ sessionUpdate: "tool_call", toolCallId: "bg-1", title: "Long script", kind: "execute", status: "in_progress" });
      localClients[0].text("Started background job.");
      localClients[0].update({ sessionUpdate: "usage_update", used: 100, size: 1000 });
      await until(() => f.sent.slice(start).some(item => item.text === "Started background job."));
      expect(f.state().sessions[0].status).toBe("running");

      localClients[0].text("\n\nStill running, half done.");
      localClients[0].update({ sessionUpdate: "usage_update", used: 200, size: 1000 });
      await until(() => f.sent.slice(start).some(item => item.text === "Still running, half done."));
      expect(f.state().sessions[0].status).toBe("running");

      await f.send("/verbosity none");
      localClients[0].update({ sessionUpdate: "tool_call_update", toolCallId: "bg-1", title: "Long script", kind: "execute", status: "completed" });
      localClients[0].complete("\n\nAll done.");
      await until(() => f.state().sessions[0].status === "completed");

      const sentTexts = f.sent.slice(start).filter(item => item.method === "sendMessage").map(item => item.text);
      expect(sentTexts).toEqual([
        "Started background job.",
        "Still running, half done.",
        "Progress delivery set to none.\nI will send only the final answer unless there is an error.",
        "All done.",
      ]);
      expect(localAdapter.hasBackgroundTasks(f.state().sessions[0].id)).toBe(false);
    } finally { await f.bot.disposeProviders(); }
  });

  it("does not steal fast IsDaemon replies into status_message when session/prompt returns promptly", async () => {
    const { localClients, localAdapter } = fastAdapter();
    adapter = localAdapter;
    const f = await botFixture();
    try {
      await f.send("/agy");
      await f.send("/verbosity none");
      localClients[0].blocked = true;
      await f.send("schedule daemon cron");
      await until(() => localClients[0].pending.length === 1);
      const start = f.sent.length;
      localClients[0].update({
        sessionUpdate: "tool_call",
        toolCallId: "cron-1",
        title: "Run schedule",
        kind: "other",
        status: "in_progress",
        rawInput: { CronExpression: "12 15 * * *", IsDaemon: true },
      });
      localClients[0].text("Cron scheduled.");
      localClients[0].update({ sessionUpdate: "usage_update", used: 150, size: 1000 });
      await new Promise(resolve => setTimeout(resolve, 10));
      localClients[0].complete("");
      await until(() => f.state().sessions[0].status === "completed");
      const sentTexts = f.sent.slice(start).filter(item => item.method === "sendMessage").map(item => item.text);
      expect(sentTexts).toEqual(["Cron scheduled."]);
      expect(localAdapter.hasBackgroundTasks(f.state().sessions[0].id)).toBe(true);
    } finally { await f.bot.disposeProviders(); }
  });

  it("retains background daemon sessions across switches, delivers wake-ups under verbosity none, saves history and retires cleanly", async () => {
    const { localClients, localAdapter } = fastAdapter();
    adapter = localAdapter;
    const f = await botFixture();
    try {
      await f.send("/agy");
      await f.send("/rename Watcher");
      localClients[0].blocked = true;
      await f.send("watch in background");
      await until(() => localClients[0].pending.length === 1);
      localClients[0].update({
        sessionUpdate: "tool_call",
        toolCallId: "cron-1",
        title: "Run schedule",
        kind: "other",
        status: "in_progress",
        rawInput: { CronExpression: "*/5 * * * *", IsDaemon: true },
      });
      localClients[0].complete("Scheduled watcher.");
      await until(() => f.state().sessions[0].status === "completed");
      const session1Id = f.state().sessions[0].id;

      await f.send("/new");
      expect(localClients[0].closed).toBe(false);
      await f.send("/verbosity none");
      const start = f.sent.length;

      localClients[0].update({ sessionUpdate: "tool_call_update", toolCallId: "cron-1", title: "Run schedule", kind: "other", status: "completed" });
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(localClients[0].closed).toBe(false);

      localClients[0].text("Checking log...");
      localClients[0].update({ sessionUpdate: "tool_call", toolCallId: "read-1", title: "Read log", kind: "read", status: "in_progress" });
      localClients[0].update({ sessionUpdate: "tool_call_update", toolCallId: "read-1", title: "Read log", kind: "read", status: "completed" });
      localClients[0].text("\n\nDaemon check finished.");
      localClients[0].update({ sessionUpdate: "usage_update", used: 300, size: 1000 });

      await until(() => f.sent.slice(start).some(item => item.text.includes("Daemon check finished.")));
      await until(() => localClients[0].closed === true);

      const sentTexts = f.sent.slice(start).filter(item => item.method === "sendMessage").map(item => item.text);
      expect(sentTexts).toEqual(["Antigravity update in background, Watcher:\n\nDaemon check finished."]);
      expect(sentTexts.some(text => text.includes("Checking log..."))).toBe(false);
      expect(localAdapter.hasBackgroundTasks(session1Id)).toBe(false);

      await f.send("/sessions");
      const watcherNum = f.sent.at(-1)!.text.split("\n").find(line => line.includes(": Watcher"))!.match(/^\d+/)![0];
      await f.send(`/use ${watcherNum}`);
      await f.send("/last");
      expect(f.sent.at(-1)?.text).toContain("Daemon check finished.");
      await f.send("/history");
      expect(f.sent.at(-1)?.text).toContain("Daemon check finished.");
      await f.send("/find Daemon check finished");
      expect(f.sent.at(-1)?.text).toContain("Watcher");
    } finally { await f.bot.disposeProviders(); }
  });

  it("shows background task status, blocks YOLO downgrade while active, and stops idle background tasks via /stop", async () => {
    const { localClients, localAdapter } = fastAdapter();
    adapter = localAdapter;
    const f = await botFixture();
    try {
      await f.send("/agy");
      await f.send("/yolo");
      await f.send("start daemon");
      await until(() => localClients[1]?.calls.some(call => call.method === "session/prompt"));
      // Re-run with blocked enabled before the next prompt so we control when the turn resolves.
      localClients[1].blocked = true;
      await f.send("arm monitor");
      await until(() => localClients[1].pending.length === 1);
      localClients[1].update({
        sessionUpdate: "tool_call",
        toolCallId: "cron-2",
        title: "Daily monitor",
        kind: "other",
        status: "in_progress",
        rawInput: { CronExpression: "0 9 * * *", IsDaemon: true },
      });
      localClients[1].complete("Monitor armed.");
      await until(() => f.state().sessions[0].status === "completed");

      await f.send("/status");
      const statusText = f.sent.at(-1)?.text ?? "";
      expect(statusText).toContain("State: waiting (background tasks active)");
      expect(statusText).toContain("Background tasks: 1 active (Daily monitor)");

      await f.send("/permissions ask");
      expect(f.sent.at(-1)?.text).toContain("Stop or finish running Antigravity turns");
      expect(localAdapter.getPermissionMode()).toBe("yolo");

      await f.send("/stop");
      expect(f.sent.at(-1)?.text).toContain("Stopped background tasks for the selected Antigravity session");
      expect(localClients[1].closed).toBe(true);

      await f.send("/permissions ask");
      expect(f.sent.at(-1)?.text).toContain("Antigravity permissions: ask");
      expect(localAdapter.getPermissionMode()).toBe("ask");
    } finally { await f.bot.disposeProviders(); }
  });
});
