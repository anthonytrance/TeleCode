import { randomUUID, createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { AntigravityAcpClient, type AcpConnection, type AcpObject } from "./antigravity-client.js";
import { readAntigravityQuota } from "./antigravity-controls.js";
import { getPeerReviewSessionIds } from "../peer-review-sessions.js";
import { bridgeLog } from "../bridge-log.js";
import { AntigravityPermissionSettings, type AntigravityPermissionMode } from "./antigravity-permissions.js";
import { emptyProviderCapabilities, type AgentProviderAdapter, type AgentProviderEvent, type AgentSessionDescriptor, type CreateAgentSessionOptions, type AgentSendPromptOptions } from "./types.js";

class EventQueue {
  private items: AgentProviderEvent[] = [];
  private wake?: () => void;
  private ended = false;
  push(event: AgentProviderEvent): void { this.items.push(event); this.wake?.(); }
  end(): void { this.ended = true; this.wake?.(); }
  async *events(): AsyncGenerator<AgentProviderEvent> {
    while (!this.ended || this.items.length) {
      const event = this.items.shift();
      if (event) yield event;
      else await new Promise<void>(resolve => { this.wake = resolve; });
    }
  }
}
interface Permission { id: string; options: AcpObject[]; resolve(result: AcpObject): void; timer: NodeJS.Timeout }
export interface AntigravityAdapterTiming {
  midTurnFlushMs?: number;
  midTurnIdleFlushMs?: number;
  wakeupFlushMs?: number;
  wakeupIdleFlushMs?: number;
  backgroundHandoffMs?: number;
}
interface ActiveTool { title: string; kind?: string; isDaemon: boolean; startedAt: number }
interface WakeupBuffer { text: string; allText: string; flushTimer?: NodeJS.Timeout }
interface PromptRequest {
  settled: Promise<void>;
  accepted: boolean;
  outcome?: { result: AcpObject } | { error: unknown };
}
interface Turn {
  jobId: string; queue: EventQueue; text: string; allText: string; cancelled: boolean;
  done?: Promise<void>; flushTimer?: NodeJS.Timeout;
  pending: Set<Promise<void>>;
  requests: PromptRequest[];
  steering: Promise<void>;
}
interface Runtime {
  descriptor: AgentSessionDescriptor;
  client: AcpConnection;
  server: AcpObject;
  launchedWithYolo: boolean;
  dead?: boolean;
  permissions: Map<string, Permission>;
  activeTools: Map<string, ActiveTool>;
  backgroundHandoffUntil?: number;
  handoffTimer?: NodeJS.Timeout;
  wakeup?: WakeupBuffer;
  turn?: Turn;
}
export interface AntigravityHistoryMessage { role: "user" | "assistant"; text: string; at: number }

function canonical(file: string): string {
  // ACP locations from this Windows server sometimes carry a leading URI slash.
  const clean = process.platform === "win32" ? file.replace(/^\/(?=[a-z]:[\\/])/i, "") : file;
  try { const real = realpathSync(clean); return process.platform === "win32" ? real.toLowerCase() : real; }
  catch { return ""; }
}
function contextReadAllowed(call: AcpObject): boolean {
  if (call.kind !== "read") return false;
  const files: string[] = call.locations?.map((location: AcpObject) => location.path) ?? [];
  if (!files.length && typeof call.rawInput?.Path === "string") files.push(call.rawInput.Path);
  if (!files.length) return false;
  const home = path.join(homedir(), ".gemini");
  const roots: string[] = [path.join(home, "memory")];
  for (const name of ["rules", "skills"]) {
    try {
      const manifest = JSON.parse(readFileSync(path.join(home, "config", `${name}.json`), "utf8"));
      roots.push(...manifest.entries.map((entry: AcpObject) => entry.path).filter((value: unknown) => typeof value === "string"));
    } catch { /* Missing optional discovery manifests do not grant any access. */ }
  }
  const resolved = roots.map(canonical).filter(Boolean);
  return files.every(file => {
    const real = canonical(file);
    return real && resolved.some(root => { const relative = path.relative(root, real); return !relative.startsWith("..") && !path.isAbsolute(relative); });
  });
}

/** Human-driven ACP UI adapter. No headless agent wrapper, auto-retry, or billing fallback. */
export class AntigravityProviderAdapter implements AgentProviderAdapter {
  readonly id = "antigravity";
  readonly displayName = "Antigravity";
  readonly capabilities = { ...emptyProviderCapabilities, streamingText: true, streamingInput: true, abort: true,
    rename: true, usage: true, context: true, slashCommands: true, permissions: true, artifacts: true };
  private readonly runtimes = new Map<string, Runtime>();
  private readonly permissionSettings: AntigravityPermissionSettings;
  private permissionMode: AntigravityPermissionMode;
  private readonly timing: Required<AntigravityAdapterTiming>;
  onEvent?: (sessionId: string, event: AgentProviderEvent) => void;

  constructor(
    private readonly stateDir: string,
    private readonly connect: (workspace: string, mode: AntigravityPermissionMode) => AcpConnection = (workspace, mode) => new AntigravityAcpClient(workspace, undefined, mode),
    timing: AntigravityAdapterTiming = {},
  ) {
    this.permissionSettings = new AntigravityPermissionSettings(path.join(stateDir, "permissions-mode.json"));
    this.permissionMode = this.permissionSettings.read();
    this.timing = {
      midTurnFlushMs: timing.midTurnFlushMs ?? 500,
      midTurnIdleFlushMs: timing.midTurnIdleFlushMs ?? 2500,
      wakeupFlushMs: timing.wakeupFlushMs ?? 400,
      wakeupIdleFlushMs: timing.wakeupIdleFlushMs ?? 1500,
      backgroundHandoffMs: timing.backgroundHandoffMs ?? 30_000,
    };
  }
  getPermissionMode(): AntigravityPermissionMode { return this.permissionMode; }
  async setPermissionMode(mode: AntigravityPermissionMode): Promise<void> {
    if (mode !== "ask" && mode !== "yolo") throw new Error("Use permissions mode ask or yolo.");
    if (mode === "ask" && [...this.runtimes.values()].some(runtime => runtime.launchedWithYolo && (runtime.turn || this.hasBackgroundTasks(runtime.descriptor.id)))) {
      throw new Error("Stop or finish running Antigravity turns before switching off YOLO mode.");
    }
    this.permissionSettings.write(mode);
    this.permissionMode = mode;
    for (const runtime of this.runtimes.values()) {
      runtime.descriptor.metadata = { ...runtime.descriptor.metadata, permissionMode: mode };
      if (mode === "yolo") for (const pending of [...runtime.permissions.values()]) {
        const allow = pending.options.find(option => option.kind === "allow_once") ?? pending.options.find(option => option.kind === "allow_always");
        this.respondPermission(runtime.descriptor.id, pending.id, allow?.optionId);
      }
      if (!runtime.turn && !this.hasBackgroundTasks(runtime.descriptor.id) && runtime.launchedWithYolo !== (mode === "yolo")) { runtime.dead = true; await runtime.client.close(); }
    }
  }
  hasBackgroundTasks(id: string): boolean {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.dead) return false;
    return runtime.activeTools.size > 0
      || runtime.wakeup !== undefined
      || (runtime.backgroundHandoffUntil !== undefined && Date.now() < runtime.backgroundHandoffUntil);
  }
  backgroundTasks(id: string): Array<{ id: string; title: string; isDaemon: boolean }> {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.dead) return [];
    return [...runtime.activeTools.entries()].map(([toolId, tool]) => ({ id: toolId, title: tool.title, isDaemon: tool.isDaemon }));
  }

  private runtime(id: string): Runtime {
    const runtime = this.runtimes.get(id);
    if (!runtime) throw new Error("Antigravity session is not connected. Reopen it with /sessions.");
    return runtime;
  }
  private emit(runtime: Runtime, event: AgentProviderEvent): void {
    if (runtime.turn) runtime.turn.queue.push(event);
    else this.onEvent?.(runtime.descriptor.id, event);
  }
  private clearTurnFlush(runtime: Runtime): void {
    if (runtime.turn?.flushTimer) { clearTimeout(runtime.turn.flushTimer); runtime.turn.flushTimer = undefined; }
  }
  private flushTurnProgress(runtime: Runtime): void {
    this.clearTurnFlush(runtime);
    const trimmed = runtime.turn?.text.trim();
    if (!runtime.turn || !trimmed) return;
    bridgeLog("provider", `antigravity public boundary session=${runtime.descriptor.id} chars=${trimmed.length}`);
    this.emit(runtime, { type: "status_message", sessionId: runtime.descriptor.id, jobId: runtime.turn.jobId, text: trimmed });
    runtime.turn.text = "";
  }
  private armTurnFlush(runtime: Runtime, delayMs: number): void {
    if (!runtime.turn || !runtime.turn.text.trim() || runtime.activeTools.size === 0) return;
    this.clearTurnFlush(runtime);
    const timer = setTimeout(() => {
      if (runtime.turn?.flushTimer === timer) runtime.turn.flushTimer = undefined;
      this.flushTurnProgress(runtime);
    }, delayMs);
    timer.unref?.();
    runtime.turn.flushTimer = timer;
  }
  private clearHandoff(runtime: Runtime): void {
    runtime.backgroundHandoffUntil = undefined;
    if (runtime.handoffTimer) { clearTimeout(runtime.handoffTimer); runtime.handoffTimer = undefined; }
  }
  private startHandoff(runtime: Runtime): void {
    this.clearHandoff(runtime);
    runtime.backgroundHandoffUntil = Date.now() + this.timing.backgroundHandoffMs;
    const timer = setTimeout(() => {
      if (runtime.handoffTimer === timer) runtime.handoffTimer = undefined;
      runtime.backgroundHandoffUntil = undefined;
      if (!runtime.turn && !runtime.wakeup && runtime.activeTools.size === 0 && !runtime.dead) {
        this.onEvent?.(runtime.descriptor.id, { type: "session_status_changed", sessionId: runtime.descriptor.id, status: "completed" });
      }
    }, this.timing.backgroundHandoffMs);
    timer.unref?.();
    runtime.handoffTimer = timer;
  }
  private flushWakeupFinal(runtime: Runtime): void {
    if (runtime.wakeup?.flushTimer) { clearTimeout(runtime.wakeup.flushTimer); runtime.wakeup.flushTimer = undefined; }
    this.clearHandoff(runtime);
    const wakeup = runtime.wakeup;
    runtime.wakeup = undefined;
    const trimmed = wakeup?.text.trim();
    if (!wakeup || !trimmed) return;
    this.record(runtime, "assistant", wakeup.allText || trimmed);
    runtime.descriptor.updatedAt = Date.now();
    this.onEvent?.(runtime.descriptor.id, { type: "assistant_message_complete", sessionId: runtime.descriptor.id, jobId: "background", text: trimmed });
  }
  private armWakeupFlush(runtime: Runtime, delayMs: number): void {
    if (!runtime.wakeup) return;
    if (runtime.wakeup.flushTimer) clearTimeout(runtime.wakeup.flushTimer);
    const timer = setTimeout(() => {
      if (runtime.wakeup?.flushTimer === timer) runtime.wakeup.flushTimer = undefined;
      this.flushWakeupFinal(runtime);
    }, delayMs);
    timer.unref?.();
    runtime.wakeup.flushTimer = timer;
  }
  private clearRuntimeBackground(runtime: Runtime): void {
    this.clearTurnFlush(runtime);
    if (runtime.wakeup?.flushTimer) { clearTimeout(runtime.wakeup.flushTimer); runtime.wakeup.flushTimer = undefined; }
    runtime.wakeup = undefined;
    this.clearHandoff(runtime);
    runtime.activeTools.clear();
  }
  private metadata(runtime: Runtime, result: AcpObject): void {
    const old = runtime.descriptor.metadata ?? {};
    runtime.descriptor.metadata = { ...old,
      ...(result.configOptions ? { configOptions: result.configOptions } : {}),
      ...(result.models ? { models: result.models, model: result.models.currentModelId } : {}),
      ...(result.modes ? { modes: result.modes } : {}),
      ...(result._meta?.antigravity?.tier ? { tier: result._meta.antigravity.tier } : {}),
    };
    for (const option of result.configOptions ?? []) {
      const key = option.id === "thought_level" ? "effort" : option.id;
      if (["model", "effort", "mode"].includes(key) && typeof option.currentValue === "string") runtime.descriptor.metadata[key] = option.currentValue;
    }
    runtime.descriptor.updatedAt = Date.now();
  }
  private update(runtime: Runtime, params: AcpObject): void {
    if (runtime.descriptor.providerSessionId && params.sessionId !== runtime.descriptor.providerSessionId) return;
    const update = params.update ?? {};
    const id = runtime.descriptor.id;
    const jobId = runtime.turn?.jobId ?? "background";
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        if (update.content?.type !== "text") break;
        const text = String(update.content.text ?? "");
        if (runtime.turn) {
          runtime.turn.text += text;
          runtime.turn.allText += text;
          this.emit(runtime, { type: "assistant_text_delta", sessionId: id, jobId, text });
          if (runtime.activeTools.size > 0) this.armTurnFlush(runtime, this.timing.midTurnIdleFlushMs);
        } else {
          if (!runtime.wakeup) runtime.wakeup = { text: "", allText: "" };
          runtime.wakeup.text += text;
          runtime.wakeup.allText += text;
          this.emit(runtime, { type: "assistant_text_delta", sessionId: id, jobId, text });
          this.armWakeupFlush(runtime, this.timing.wakeupIdleFlushMs);
        }
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        if (runtime.turn) {
          this.flushTurnProgress(runtime);
        } else if (runtime.wakeup?.text.trim()) {
          if (runtime.wakeup.flushTimer) { clearTimeout(runtime.wakeup.flushTimer); runtime.wakeup.flushTimer = undefined; }
          const progress = runtime.wakeup.text.trim();
          bridgeLog("provider", `antigravity wakeup boundary session=${id} chars=${progress.length}`);
          this.onEvent?.(id, { type: "status_message", sessionId: id, jobId: "background", text: progress });
          runtime.wakeup.text = "";
        }
        if (typeof update.toolCallId === "string" && update.toolCallId) {
          if (update.status === "completed" || update.status === "failed" || update.status === "cancelled") {
            const had = runtime.activeTools.delete(update.toolCallId);
            if (had && !runtime.turn && runtime.activeTools.size === 0) this.startHandoff(runtime);
          } else {
            const existing = runtime.activeTools.get(update.toolCallId);
            const isDaemon = Boolean(update.rawInput?.IsDaemon) || existing?.isDaemon || false;
            const title = String(update.title ?? existing?.title ?? update.kind ?? "Antigravity tool");
            runtime.activeTools.set(update.toolCallId, { title, kind: update.kind ?? existing?.kind, isDaemon, startedAt: existing?.startedAt ?? Date.now() });
            this.clearHandoff(runtime);
          }
        }
        if (update.status === "pending") break;
        const type = update.status === "completed" ? "tool_completed" : update.status === "failed" ? "tool_failed" : "tool_started";
        const failureText = update.status === "failed" ? (update.content ?? []).map((block: AcpObject) => block.content?.text ?? "").filter(Boolean).join("\n").slice(0, 3000) : undefined;
        this.emit(runtime, { type, sessionId: id, jobId, toolName: String(update.title ?? update.kind ?? "Antigravity tool"), ...(failureText ? { text: failureText } : {}) });
        break;
      }
      case "available_commands_update":
        runtime.descriptor.metadata = { ...runtime.descriptor.metadata, commands: update.availableCommands ?? [] };
        break;
      case "config_option_update":
        this.metadata(runtime, update);
        break;
      case "session_info_update":
        if (typeof update.title === "string") {
          runtime.descriptor.displayName = update.title;
          this.emit(runtime, { type: "session_title_changed", sessionId: id, title: update.title });
        }
        break;
      case "usage_update":
        runtime.descriptor.metadata = { ...runtime.descriptor.metadata, contextUsage: update };
        if (runtime.turn) {
          if (runtime.turn.text.trim() && runtime.activeTools.size > 0) this.armTurnFlush(runtime, this.timing.midTurnFlushMs);
        } else if (runtime.wakeup?.text.trim()) {
          this.armWakeupFlush(runtime, this.timing.wakeupFlushMs);
        }
        break;
    }
  }
  private async clientRequest(runtime: Runtime, method: string, params: AcpObject): Promise<AcpObject> {
    if (method !== "session/request_permission") throw new Error(`Unsupported ACP client request: ${method}`);
    if (params.sessionId !== runtime.descriptor.providerSessionId) return { outcome: { outcome: "cancelled" } };
    const options: AcpObject[] = [...(params.options ?? [])];
    const once = options.find(option => option.kind === "allow_once");
    if (this.permissionMode === "yolo") {
      const allow = once ?? options.find(option => option.kind === "allow_always");
      if (!allow) throw new Error("Antigravity offered no allow option for this action.");
      return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }
    if (once && contextReadAllowed(params.toolCall ?? {})) return { outcome: { outcome: "selected", optionId: once.optionId } };
    const id = randomUUID().slice(0, 8);
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        runtime.permissions.delete(id);
        resolve({ outcome: { outcome: "cancelled" } });
      }, 10 * 60_000);
      timer.unref?.();
      runtime.permissions.set(id, { id, options, resolve, timer });
      const call = params.toolCall ?? {};
      // Show the concrete operation and diff/command, without logging file-read contents.
      const details = call.kind === "read" ? call.locations?.map((location: AcpObject) => location.path).join("\n")
        : JSON.stringify({ input: call.rawInput, changes: call.content }).slice(0, 6000);
      this.emit(runtime, { type: "permission_requested", sessionId: runtime.descriptor.id, jobId: runtime.turn?.jobId ?? "background",
        requestId: id, prompt: `${call.title ?? call.kind ?? "Antigravity action"}${details ? "\n" + details : ""}`,
        choices: options.map(option => `${option.optionId}: ${option.name ?? option.kind} (${option.kind})`),
        permissionOptions: options.map(option => ({ id: String(option.optionId), label: String(option.name ?? option.kind), kind: String(option.kind) })) });
    });
  }
  respondPermission(sessionId: string, requestId: string, optionId?: string): void {
    const runtime = this.runtime(sessionId);
    const pending = runtime.permissions.get(requestId);
    if (!pending) throw new Error("That approval expired or was cancelled. No action was approved.");
    if (optionId && !pending.options.some(option => option.optionId === optionId)) throw new Error("Unknown permission choice.");
    runtime.permissions.delete(requestId); clearTimeout(pending.timer);
    pending.resolve({ outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } });
  }
  private cancelPermissions(runtime: Runtime): void {
    for (const pending of [...runtime.permissions.values()]) this.respondPermission(runtime.descriptor.id, pending.id);
  }
  private async open(descriptor: AgentSessionDescriptor, resume: boolean): Promise<AgentSessionDescriptor> {
    const existing = this.runtimes.get(descriptor.id);
    if (existing && !existing.dead) return this.getSessionInfo(descriptor.id);
    if (existing) { await existing.client.close(); this.runtimes.delete(descriptor.id); }
    const client = this.connect(descriptor.workspace, this.permissionMode);
    const runtime: Runtime = { descriptor: { ...descriptor, metadata: { ...descriptor.metadata, permissionMode: this.permissionMode } }, client, server: {}, permissions: new Map(), activeTools: new Map(), launchedWithYolo: this.permissionMode === "yolo" };
    this.runtimes.set(descriptor.id, runtime);
    client.onUpdate = params => this.update(runtime, params);
    client.onRequest = (method, params) => this.clientRequest(runtime, method, params);
    client.onFailure = error => {
      runtime.dead = true;
      this.clearRuntimeBackground(runtime);
      this.cancelPermissions(runtime);
      this.emit(runtime, { type: "error", sessionId: descriptor.id, message: error.message });
      runtime.descriptor.status = "failed";
    };
    try {
      runtime.server = await client.request("initialize", { protocolVersion: 1,
        clientInfo: { name: "telecode", title: "TeleCode", version: "0.1.0" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      const session = await client.request(resume ? "session/resume" : "session/new", {
        cwd: descriptor.workspace, mcpServers: [], ...(resume ? { sessionId: descriptor.providerSessionId } : {}),
      });
      runtime.descriptor.providerSessionId = session.sessionId ?? descriptor.providerSessionId;
      if (!runtime.descriptor.providerSessionId) throw new Error("Antigravity returned no session ID");
      this.metadata(runtime, session);
      if (!resume) {
        const warnings: string[] = [];
        for (const [key, configId, chosenKey] of [["model", "model", "chosenModel"], ["effort", "thought_level", "chosenEffort"], ["mode", "mode", "chosenMode"]]) {
          const value = descriptor.metadata?.[key];
          if (typeof value !== "string") continue;
          // Choices can change with the selected model. Re-read after each setting.
          const meta = runtime.descriptor.metadata!;
          const option = (meta.configOptions as AcpObject[] | undefined)?.find(item => item.id === configId);
          const offered = option?.options?.some((item: AcpObject) => item.value === value)
            || key === "model" && (meta.models as AcpObject | undefined)?.availableModels?.some((item: AcpObject) => item.modelId === value);
          if (!offered) {
            delete meta[chosenKey];
            const current = option?.currentValue ?? (key === "model" ? (meta.models as AcpObject | undefined)?.currentModelId : undefined);
            if (current === undefined) delete meta[key]; else meta[key] = current;
            warnings.push(`Saved ${key} ${value} is no longer offered. The new session uses ${current ?? "the server default"}. Use /${key} to choose again.`);
            continue;
          }
          if (key === "model") await this.setModel(descriptor.id, value);
          else await this.setOption(descriptor.id, configId, value);
        }
        if (warnings.length) runtime.descriptor.metadata = { ...runtime.descriptor.metadata, preferenceWarnings: warnings };
      }
      return this.getSessionInfo(descriptor.id);
    } catch (error) { await client.close(); this.runtimes.delete(descriptor.id); throw error; }
  }
  async createSession(options: CreateAgentSessionOptions): Promise<AgentSessionDescriptor> {
    if (options.resumeProviderSessionId) return this.resumeSession({ id: `antigravity-${randomUUID()}`, provider: this.id,
      workspace: options.workspace, providerSessionId: options.resumeProviderSessionId, status: "idle", capabilities: this.capabilities,
      createdAt: Date.now(), updatedAt: Date.now(), metadata: options.metadata });
    return this.open({ id: `antigravity-${randomUUID()}`, provider: this.id, workspace: options.workspace,
      displayName: options.displayName ?? "Antigravity", status: "idle", capabilities: this.capabilities,
      createdAt: Date.now(), updatedAt: Date.now(), metadata: options.metadata }, false);
  }
  resumeSession(session: AgentSessionDescriptor): Promise<AgentSessionDescriptor> {
    if (!session.providerSessionId) throw new Error("Saved Antigravity session has no native ID. Start /new antigravity.");
    return this.open(session, true);
  }
  async getSessionInfo(id: string): Promise<AgentSessionDescriptor> {
    const descriptor = this.runtime(id).descriptor;
    return { ...descriptor, metadata: { ...descriptor.metadata } };
  }
  async listNativeSessions(workspace: string): Promise<AcpObject[]> {
    const existing = [...this.runtimes.values()].find(runtime => !runtime.dead);
    const client = existing?.client ?? this.connect(workspace, this.permissionMode);
    try {
      if (!existing) await client.request("initialize", { protocolVersion: 1,
        clientInfo: { name: "telecode", title: "TeleCode", version: "0.1.0" }, clientCapabilities: {} });
      const sessions: AcpObject[] = [];
      let cursor: string | undefined;
      do {
        const result = await client.request("session/list", cursor ? { cursor } : {});
        sessions.push(...(result.sessions ?? [])); cursor = result.nextCursor;
      } while (cursor && sessions.length < 200);
      const reviewers = getPeerReviewSessionIds();
      return sessions.filter(session => !reviewers.has(session.sessionId));
    } finally { if (!existing) await client.close(); }
  }
  private historyFile(id: string): string { return path.join(this.stateDir, createHash("sha256").update(id).digest("hex") + ".jsonl"); }
  history(id: string): AntigravityHistoryMessage[] {
    const file = this.historyFile(id);
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  }
  private record(runtime: Runtime, role: "user" | "assistant", text: string): void {
    if (!text.trim()) return;
    mkdirSync(this.stateDir, { recursive: true });
    appendFileSync(this.historyFile(runtime.descriptor.providerSessionId!), JSON.stringify({ role, text, at: Date.now() }) + "\n");
  }
  private trackPromptWork(turn: Turn, work: Promise<void>): void {
    turn.pending.add(work);
    void work.then(() => turn.pending.delete(work));
  }
  private startPrompt(runtime: Runtime, turn: Turn, prompt: AcpObject[], accepted: boolean): PromptRequest {
    const request: PromptRequest = { settled: Promise.resolve(), accepted };
    // Register ownership before writing to ACP. A steering prompt can immediately
    // yield the previous RPC while its replacement keeps running in this turn.
    request.settled = Promise.resolve().then(() => runtime.client.request("session/prompt", {
      sessionId: runtime.descriptor.providerSessionId, prompt,
    }, 0)).then(result => { request.outcome = { result }; }, error => { request.outcome = { error }; });
    turn.requests.push(request);
    this.trackPromptWork(turn, request.settled);
    return request;
  }
  async *sendPrompt(options: AgentSendPromptOptions): AsyncIterable<AgentProviderEvent> {
    const runtime = this.runtime(options.sessionId);
    if (runtime.turn) throw new Error("Antigravity session is already working. Use /steer or /stop.");
    if (runtime.wakeup) this.flushWakeupFinal(runtime);
    this.clearHandoff(runtime);
    const turn: Turn = { jobId: options.jobId, queue: new EventQueue(), text: "", allText: "", cancelled: false,
      pending: new Set(), requests: [], steering: Promise.resolve() };
    const text = options.input.text ?? "";
    const prompt: AcpObject[] = [{ type: "text", text }];
    for (const file of options.input.imagePaths ?? []) {
      const ext = path.extname(file).toLowerCase();
      const mimeType = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
      prompt.push({ type: "image", data: readFileSync(file).toString("base64"), mimeType });
    }
    for (const file of options.input.filePaths ?? []) prompt.push({ type: "text", text: `User attachment on this computer: ${file}` });
    runtime.turn = turn; runtime.descriptor.status = "running";
    const abort = () => { void this.abort(options.sessionId).catch(() => {}); };
    options.abortSignal?.addEventListener("abort", abort, { once: true });
    turn.done = (async () => {
      try {
        this.record(runtime, "user", text);
        if (options.abortSignal?.aborted) { turn.cancelled = true; return; }
        this.startPrompt(runtime, turn, prompt, true);
        // Include prompts added during each wait, and pending steering handoffs.
        // Only the last accepted prompt's completion ends the logical job.
        while (turn.pending.size) await Promise.all([...turn.pending]);
        const outcome = turn.requests.filter(request => request.accepted).at(-1)!.outcome!;
        if ("error" in outcome) throw outcome.error;
        const result = outcome.result;
        this.clearTurnFlush(runtime);
        const usage = result.usage;
        if (usage) {
          runtime.descriptor.metadata = { ...runtime.descriptor.metadata, usage };
          turn.queue.push({ type: "usage_updated", sessionId: options.sessionId, jobId: options.jobId,
            inputTokens: usage.inputTokens, cachedInputTokens: usage.cachedReadTokens, outputTokens: usage.outputTokens });
        }
        if (result.stopReason === "cancelled") turn.cancelled = true;
        this.record(runtime, "assistant", turn.allText);
        if (turn.text.trim()) turn.queue.push({ type: "assistant_message_complete", sessionId: options.sessionId, jobId: options.jobId, text: turn.text.trim() });
        runtime.descriptor.status = turn.cancelled ? "aborted" : "completed";
      } catch (error) {
        this.clearTurnFlush(runtime);
        runtime.descriptor.status = turn.cancelled ? "aborted" : "failed";
        if (!turn.cancelled) turn.queue.push({ type: "error", sessionId: options.sessionId, jobId: options.jobId, message: error instanceof Error ? error.message : String(error) });
      } finally {
        this.clearTurnFlush(runtime);
        options.abortSignal?.removeEventListener("abort", abort);
        this.cancelPermissions(runtime);
        if (turn.cancelled) {
          for (const [toolId, tool] of runtime.activeTools) if (!tool.isDaemon) runtime.activeTools.delete(toolId);
          runtime.descriptor.status = "aborted";
        }
        runtime.descriptor.updatedAt = Date.now();
        turn.queue.push({ type: "session_status_changed", sessionId: options.sessionId, status: runtime.descriptor.status });
        runtime.turn = undefined; turn.queue.end();
      }
    })();
    try { yield* turn.queue.events(); } finally { if (runtime.turn === turn) await this.abort(options.sessionId); }
  }
  async streamInput(id: string, input: { text?: string }): Promise<void> {
    const runtime = this.runtime(id);
    const turn = runtime.turn;
    if (!turn || turn.cancelled) throw new Error("No running Antigravity turn to steer. Send a normal message.");
    // Serialize handoffs, not whole turns. This keeps rapid guidance ordered
    // without putting multiple replacement requests on the wire at once.
    const steer = turn.steering.then(async () => {
      if (runtime.turn !== turn || turn.cancelled || runtime.dead) throw new Error("The Antigravity turn stopped before guidance could be sent.");
      if (runtime.permissions.size) throw new Error("Answer the pending Antigravity approval or question before steering. Queued messages are still waiting.");
      const previous = turn.requests.filter(request => request.accepted).at(-1)!;
      this.flushTurnProgress(runtime);
      const request = this.startPrompt(runtime, turn, [{ type: "text", text: input.text ?? "" }], false);
      // The old RPC yielding is ACP's steering acknowledgement. A rejected
      // replacement must leave the original turn and its approvals intact.
      await Promise.race([previous.settled, request.settled]);
      if (request.outcome && "error" in request.outcome) throw request.outcome.error;
      if (turn.cancelled) throw new Error("The Antigravity turn stopped before guidance was accepted.");
      request.accepted = true;
      this.record(runtime, "user", input.text ?? "");
    });
    const settled = steer.then(() => {}, () => {});
    turn.steering = settled;
    this.trackPromptWork(turn, settled);
    return steer;
  }
  async abort(id: string): Promise<void> {
    const runtime = this.runtime(id);
    this.cancelPermissions(runtime);
    runtime.client.notify("session/cancel", { sessionId: runtime.descriptor.providerSessionId });
    if (!runtime.turn) return;
    runtime.turn.cancelled = true;
    const turn = runtime.turn;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([turn.done, new Promise<void>(resolve => { timer = setTimeout(() => { runtime.dead = true; void runtime.client.close().finally(resolve); }, 5000); })]);
    clearTimeout(timer);
  }
  async setModel(id: string, model: string): Promise<void> {
    const runtime = this.runtime(id);
    if (runtime.turn) throw new Error("Stop or finish the turn before changing its model.");
    // This custom interactive ACP client is offered Gemini models, not editor-restricted third-party models.
    if (!model.startsWith("gemini-")) throw new Error("Use a Gemini model offered by /model for this ACP client.");
    const choices: AcpObject[] = (runtime.descriptor.metadata?.models as AcpObject | undefined)?.availableModels ?? [];
    const family = (runtime.descriptor.metadata?.configOptions as AcpObject[] | undefined)?.find(option => option.id === "model");
    if (family?.options?.some((option: AcpObject) => option.value === model)) await this.setOption(id, "model", model);
    else {
      if (!choices.some(choice => choice.modelId === model)) throw new Error("Unknown model. Use /model to list available models.");
      const result = await runtime.client.request("session/set_model", { sessionId: runtime.descriptor.providerSessionId, modelId: model });
      this.metadata(runtime, result);
      runtime.descriptor.metadata = { ...runtime.descriptor.metadata, model };
    }
  }
  async setOption(id: string, configId: string, value: string): Promise<void> {
    const runtime = this.runtime(id);
    if (runtime.turn) throw new Error("Stop or finish the turn before changing session settings.");
    const option = (runtime.descriptor.metadata?.configOptions as AcpObject[] | undefined)?.find(option => option.id === configId);
    if (!option?.options?.some((item: AcpObject) => item.value === value)) throw new Error(`Unsupported ${configId} value. Check the offered choices.`);
    const result = await runtime.client.request("session/set_config_option", { sessionId: runtime.descriptor.providerSessionId, configId, value });
    this.metadata(runtime, result);
    runtime.descriptor.metadata = { ...runtime.descriptor.metadata, ...(configId === "model" ? { model: value } : configId === "thought_level" ? { effort: value } : { mode: value }) };
  }
  async rename(id: string, displayName: string): Promise<AgentSessionDescriptor> { this.runtime(id).descriptor.displayName = displayName; return this.getSessionInfo(id); }
  async getUsage(id: string): Promise<Record<string, unknown>> { return (this.runtime(id).descriptor.metadata?.usage ?? {}) as Record<string, unknown>; }
  getQuotaReport(workspace: string): Promise<string> { return readAntigravityQuota(workspace); }
  async getContext(id: string): Promise<Record<string, unknown>> { return (this.runtime(id).descriptor.metadata?.contextUsage ?? {}) as Record<string, unknown>; }
  async dispose(id?: string): Promise<void> {
    for (const runtime of [...this.runtimes.values()]) {
      if (id && runtime.descriptor.id !== id) continue;
      this.clearRuntimeBackground(runtime);
      this.cancelPermissions(runtime);
      if (runtime.turn) await this.abort(runtime.descriptor.id).catch(() => {});
      await runtime.client.close();
      this.runtimes.delete(runtime.descriptor.id);
    }
  }
}
