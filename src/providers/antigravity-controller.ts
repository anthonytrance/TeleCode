import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { modelLine, sessionStartText, SessionSettingError, type SessionStartOptions } from "../session-start.js";
import { InlineKeyboard, type Context } from "grammy";
import type { AgentSessionManager, AgentSessionRecord } from "../agent-session-manager.js";
import type { TeleCodeConfig } from "../config.js";
import { contextKeyFromCtx, deliveryLane } from "../context-key.js";
import type { SessionRegistry } from "../session-registry.js";
import type { AgentPermissionChoice, AgentPromptInput, AgentProviderEvent, AgentSessionDescriptor } from "./types.js";
import { AntigravityProviderAdapter } from "./antigravity-adapter.js";
import { outboxPath, outputFilesInstruction, stripOutputFilesInstruction } from "../attachments.js";
import { ensureOutDir } from "../artifacts.js";
import { antigravityAcpEnv, type AcpObject } from "./antigravity-client.js";
import { resolveAntigravityChoice, type AntigravityChoice } from "./antigravity-controls.js";
import { ProgressDeliveryStream } from "../progress-delivery.js";
import { bridgeLog } from "../bridge-log.js";
import { ModelPicker } from "../model-picker.js";

interface Hooks {
  bindSession?(ctx: Context, id: string): void;
  onFinal?(jobId: string, text: string): void;
  captureProgress?(record: AgentSessionRecord, text: string): boolean;
  config: TeleCodeConfig;
  registry: SessionRegistry;
  sessions: AgentSessionManager;
  adapter: AntigravityProviderAdapter;
  persist(): void;
  reply(ctx: Context, text: string, keyboard?: InlineKeyboard): Promise<unknown>;
  edit?(ctx: Context, id: number, text: string): Promise<unknown>;
  progressReply?(ctx: Context, text: string): Promise<unknown>;
  prompt(ctx: Context, text: string): AgentPromptInput;
  /** Puts a plain message into an open upload batch. True when the batch took it. */
  batch?(ctx: Context, text: string): boolean;
  artifacts(ctx: Context, folder: string): Promise<void>;
  buffer(sessionId: string, text: string): void;
  reaction?(ctx: Context, state: "working" | "done" | "failed"): Promise<void>;
  typing(ctx: Context): Promise<void>;
  clearPicks(lane: string): void;
  beforeSelect(lane: string): Promise<void>;
}
type Pending = { record: AgentSessionRecord; ctx: Context; choices: AgentPermissionChoice[] };
type Input = { ctx: Context; input: AgentPromptInput };
const SHARED = new Set(["provider", "codex", "claude", "hermes", "sessions", "switch", "use", "prev", "previous", "next", "sessionorder", "find", "search", "jobs", "alljobs", "replay", "health", "update", "saxo_approve", "limit_reset", "limitreset", "reset_limit", "resetlimit", "limit-reset", "reset-limit", "reactions", "typing", "voice", "call", "coordinator", "coord", "verbosity", "velocity", "progress"]);

/** Interactive transport controls live here; the Antigravity CLI owns the agent loop. */
export class AntigravityController {
  private readonly modelPicker = new ModelPicker();
  private readonly active = new Map<string, Promise<void>>();
  private readonly queued = new Map<string, Input[]>();
  private readonly origins = new Map<string, Context>();
  private readonly permissions = new Map<string, Pending>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly deliveries = new Map<string, Promise<void>>();
  private readonly progress = new Map<string, ProgressDeliveryStream>();
  private disposed = false;
  private nativeRows?: { at: number; rows: AcpObject[] };

  constructor(private readonly hooks: Hooks) {
    hooks.adapter.onEvent = (id, event) => {
      const record = hooks.sessions.getSession(id), ctx = this.origins.get(id);
      if (!record || !ctx || this.disposed) return;
      if (event.type === "assistant_text_delta") return;
      if (event.type === "assistant_message_complete") {
        this.scheduleDelivery(id, async () => {
          const info = await hooks.adapter.getSessionInfo(id).catch(() => undefined);
          const updated = info ? this.sync(record, info) : (hooks.sessions.getSession(id) ?? record);
          const title = updated.displayName ?? id;
          await this.say(ctx, this.foreground(updated) ? event.text : `Antigravity update in background, ${title}:\n\n${event.text}`);
          await this.retireIfIdle(updated);
        });
        return;
      }
      if (event.type === "session_status_changed") {
        this.scheduleDelivery(id, async () => {
          const current = hooks.sessions.getSession(id) ?? record;
          await this.retireIfIdle(current);
        });
        return;
      }
      this.scheduleDelivery(id, () => this.event(ctx, record, event));
    };
  }
  hasActiveWork(): boolean {
    return this.active.size > 0 || [...this.queued.values()].some((items) => items.length > 0);
  }
  isSessionActive(sessionId: string): boolean {
    return this.active.has(sessionId);
  }
  getHistory(providerSessionId: string) {
    return this.hooks.adapter.history(providerSessionId);
  }
  async steerById(sessionId: string, text: string): Promise<boolean> {
    if (!this.active.has(sessionId)) return false;
    await this.hooks.adapter.streamInput(sessionId, { text });
    return true;
  }
  async stopById(sessionId: string): Promise<boolean> {
    this.queued.delete(sessionId);
    if (this.active.has(sessionId)) {
      await this.hooks.adapter.abort(sessionId);
      return true;
    }
    if (this.hooks.adapter.hasBackgroundTasks(sessionId)) {
      await this.hooks.adapter.dispose(sessionId);
      return true;
    }
    return false;
  }
  private async retireIfIdle(record: AgentSessionRecord): Promise<void> {
    if (!this.foreground(record) && !this.active.has(record.id) && !this.queued.get(record.id)?.length && !this.hooks.adapter.hasBackgroundTasks(record.id)) {
      await this.hooks.adapter.dispose(record.id);
    }
  }
  private scheduleDelivery(id: string, deliver: () => Promise<void>): void {
    const task = (this.deliveries.get(id) ?? Promise.resolve()).then(deliver).catch(error => console.warn("Antigravity delivery failed", error));
    this.deliveries.set(id, task);
    void task.finally(() => { if (this.deliveries.get(id) === task) this.deliveries.delete(id); });
  }
  private async say(ctx: Context, text: string, keyboard?: InlineKeyboard): Promise<void> {
    let rest = text;
    while (rest.length > 3400) {
      const split = rest.lastIndexOf("\n", 3400);
      const end = split > 1500 ? split : 3400;
      await this.hooks.reply(ctx, rest.slice(0, end)); rest = rest.slice(end).trimStart();
    }
    if (rest) await this.hooks.reply(ctx, rest, keyboard);
  }
  private async deliverProgress(ctx: Context, record: AgentSessionRecord, text: string): Promise<void> {
    if (this.hooks.captureProgress?.(record, text)) return;
    if (!this.foreground(record)) { this.hooks.buffer(record.id, text); return; }
    let stream = this.progress.get(record.id);
    if (!stream) {
      stream = new ProgressDeliveryStream({
        mode: () => this.hooks.registry.getProgressDelivery(record.laneKey),
        send: text => (this.hooks.progressReply ?? this.hooks.reply)(ctx, text),
        edit: this.hooks.edit ? (id, text) => this.hooks.edit!(ctx, id, text) : undefined,
        log: text => bridgeLog("deliver", `antigravity lane=${record.laneKey} ${text}`),
      });
      this.progress.set(record.id, stream);
    }
    await stream.deliver(text);
  }
  private record(lane: string): AgentSessionRecord | undefined {
    const selected = this.hooks.sessions.getSelectedSession(lane);
    return selected?.provider === "antigravity" ? selected : this.hooks.sessions.listLaneSessions(lane)
      .filter(record => record.provider === "antigravity")
      .sort((a, b) => Number(b.lastSelectedAt !== undefined) - Number(a.lastSelectedAt !== undefined)
        || (b.lastSelectedAt ?? b.updatedAt) - (a.lastSelectedAt ?? a.updatedAt))[0];
  }
  private foreground(record: AgentSessionRecord): boolean {
    return this.hooks.registry.getActiveProvider(record.laneKey) === "antigravity"
      && this.hooks.sessions.getSelectedSession(record.laneKey)?.id === record.id;
  }
  private descriptor(record: AgentSessionRecord): AgentSessionDescriptor {
    return { ...record, capabilities: this.hooks.adapter.capabilities };
  }
  private sync(record: AgentSessionRecord, info: AgentSessionDescriptor): AgentSessionRecord {
    const current = this.hooks.sessions.getSession(record.id)!;
    const title = typeof current.metadata?.customTitle === "string" ? current.metadata.customTitle : info.displayName;
    if (title) this.hooks.sessions.updateDisplayName(record.id, title);
    this.hooks.sessions.updateMetadata(record.id, { ...current.metadata, ...info.metadata });
    this.hooks.persist(); return this.hooks.sessions.getSession(record.id)!;
  }
  private checkEnabled(): void {
    if (!this.hooks.config.enableAntigravityProvider) throw new Error("Antigravity is disabled. Enable ENABLE_ANTIGRAVITY_PROVIDER on this host first.");
  }
  async refreshSessions(lane: string): Promise<void> {
    if (!this.hooks.config.enableAntigravityProvider) return;
    if (!this.nativeRows || Date.now() - this.nativeRows.at > 30_000) {
      const rows = await this.hooks.adapter.listNativeSessions(this.hooks.config.workspace);
      this.nativeRows = { at: Date.now(), rows };
    }
    const known = new Map(this.hooks.sessions.listLaneSessions(lane)
      .filter(record => record.provider === "antigravity")
      .map(record => [record.providerSessionId, record]));
    let changed = false;
    for (const row of this.nativeRows.rows) {
      if (typeof row.sessionId !== "string") continue;
      const existing = known.get(row.sessionId);
      const updatedAt = Date.parse(row.updatedAt);
      const createdAt = Date.parse(row.createdAt);
      const dates = {
        ...(Number.isFinite(updatedAt) && updatedAt > 0 ? { providerUpdatedAt: updatedAt } : {}),
        ...(Number.isFinite(createdAt) && createdAt > 0 ? { providerCreatedAt: createdAt } : {}),
      };
      if (existing) {
        if (Object.entries(dates).some(([key, value]) => existing.metadata?.[key] !== value)) {
          changed = true;
          this.hooks.sessions.updateMetadata(existing.id, { ...existing.metadata, ...dates });
        }
        continue;
      }
      const workspace = String(row.cwd ?? this.hooks.config.workspace).replace(/^\/(?=[a-z]:[\\/])/i, "");
      changed = true;
      const created = this.hooks.sessions.createSession(lane, "antigravity", { workspace, providerSessionId: row.sessionId,
        displayName: row.title ?? "Antigravity", select: false,
        metadata: { ...dates, providerImported: true } });
      known.set(row.sessionId, created);
    }
    if (changed) this.hooks.persist();
  }
  private async retireIdle(lane: string, keep: string): Promise<void> {
    for (const record of this.hooks.sessions.listLaneSessions(lane)) {
      if (record.provider === "antigravity" && record.id !== keep && !this.active.has(record.id) && !this.hooks.adapter.hasBackgroundTasks(record.id)) {
        await this.hooks.adapter.dispose(record.id);
      }
    }
  }
  async select(lane: string, record?: AgentSessionRecord): Promise<AgentSessionRecord> {
    this.checkEnabled();
    const target = record ?? this.record(lane);
    if (!target) return this.fresh(lane, this.hooks.config.workspace);
    if (target.provider !== "antigravity" || target.laneKey !== lane) throw new Error("That Antigravity session belongs to another chat.");
    for (const id of this.active.keys()) {
      const other = this.hooks.sessions.getSession(id);
      if (other && other.id !== target.id && other.providerSessionId === target.providerSessionId) throw new Error("That conversation is working in another chat. Stop it there first.");
    }
    for (const otherLane of this.hooks.sessions.listLanes()) for (const other of this.hooks.sessions.listLaneSessions(otherLane.laneKey)) {
      if (other.provider === "antigravity" && other.id !== target.id && other.providerSessionId === target.providerSessionId) {
        if (this.hooks.adapter.hasBackgroundTasks(other.id)) throw new Error("That conversation has active background tasks in another chat. Stop it there first.");
        await this.hooks.adapter.dispose(other.id);
      }
    }
    const info = await this.hooks.adapter.resumeSession(this.descriptor(target));
    try { await this.hooks.beforeSelect(lane); }
    catch (error) { if (!this.active.has(target.id)) await this.hooks.adapter.dispose(target.id); throw error; }
    const updated = this.sync(target, info);
    this.hooks.registry.setActiveProvider(lane, "antigravity");
    this.hooks.sessions.selectSession(lane, updated.id); this.hooks.persist();
    await this.retireIdle(lane, updated.id);
    return updated;
  }
  startText(record: AgentSessionRecord): string {
    return sessionStartText("Antigravity", record.metadata?.model, record.metadata?.effort,
      Number(antigravityAcpEnv().AGY_CLI_AUTO_COMPACT_OVERRIDE));
  }
  async fresh(lane: string, workspace: string, settings: SessionStartOptions = {}): Promise<AgentSessionRecord> {
    this.checkEnabled();
    if (!existsSync(workspace) || !statSync(workspace).isDirectory()) throw new Error("Workspace not found. Use /new antigravity EXISTING_FOLDER.");
    if (this.active.size >= (this.hooks.config.antigravityMaxParallelTurns ?? 3)) throw new Error("Antigravity's parallel-turn limit is reached. Stop or finish a turn first.");
    const previous = this.record(lane);
    const model = !settings.model && previous?.metadata?.chosenModel;
    const effort = !settings.reasoningEffort && previous?.metadata?.chosenEffort;
    let info = await this.hooks.adapter.createSession({ workspace,
      metadata: { ...(model ? { model, chosenModel: model } : {}),
        ...(effort ? { effort, chosenEffort: effort } : {}),
        ...(previous?.metadata?.chosenMode ? { mode: previous.metadata.chosenMode, chosenMode: previous.metadata.chosenMode } : {}) } });
    try {
      // The available thought levels can change after choosing the model.
      if (settings.model) {
        const value = resolveAntigravityChoice(settings.model, this.modelChoices(info), true);
        if (!value) throw new SessionSettingError("Unknown Antigravity model. No task was sent.");
        await this.hooks.adapter.setModel(info.id, value);
        info = await this.hooks.adapter.getSessionInfo(info.id);
      }
      if (settings.reasoningEffort) {
        const options = (info.metadata?.configOptions as AcpObject[] | undefined)?.find(o => o.id === "thought_level");
        const value = resolveAntigravityChoice(settings.reasoningEffort, options?.options ?? []);
        if (!value) throw new SessionSettingError("Unsupported Antigravity thought level. No task was sent.");
        await this.hooks.adapter.setOption(info.id, "thought_level", value);
        info = await this.hooks.adapter.getSessionInfo(info.id);
      }
      await this.hooks.beforeSelect(lane);
    }
    catch (error) { await this.hooks.adapter.dispose(info.id); throw error; }
    const record = this.hooks.sessions.createSession(lane, "antigravity", { id: info.id, workspace, displayName: info.displayName,
      providerSessionId: info.providerSessionId, metadata: { ...info.metadata, providerCreatedAt: info.createdAt,
        ...(settings.model ? { chosenModel: info.metadata?.model } : {}),
        ...(settings.reasoningEffort ? { chosenEffort: info.metadata?.effort } : {}) } });
    this.hooks.registry.setActiveProvider(lane, "antigravity");
    this.hooks.clearPicks(lane); this.hooks.persist();
    await this.retireIdle(lane, record.id);
    return record;
  }
  private async serial<T>(lane: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(lane) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(operation);
    this.locks.set(lane, task);
    try { return await task; } finally { if (this.locks.get(lane) === task) this.locks.delete(lane); }
  }
  async submit(ctx: Context, input: AgentPromptInput): Promise<void> {
    const lane = contextKeyFromCtx(ctx); if (!lane) return;
    await this.serial(lane, async () => {
      const record = await this.select(lane);
      this.hooks.clearPicks(lane);
      if (this.active.has(record.id)) {
        const queue = this.queued.get(record.id) ?? []; queue.push({ ctx, input }); this.queued.set(record.id, queue);
        await this.say(ctx, "Queued for this Antigravity session. Send s to steer it into the running turn, d to drop it, or /stop to stop the current turn.");
        return;
      }
      this.run(ctx, record, input);
    });
  }
  private async event(ctx: Context, record: AgentSessionRecord, event: AgentProviderEvent): Promise<void> {
    const current = this.hooks.sessions.getSession(record.id)!;
    const background = this.foreground(record) ? "" : `Antigravity, ${current.displayName ?? record.id}:\n`;
    if (event.type === "permission_requested") {
      // Enabling YOLO can resolve an approval before its queued UI event arrives.
      if (this.hooks.adapter.getPermissionMode() === "yolo") return;
      const choices = event.permissionOptions ?? [];
      this.permissions.set(event.requestId, { record, ctx, choices });
      const keyboard = new InlineKeyboard();
      choices.forEach((choice, index) => keyboard.text(choice.label, `agyperm:${event.requestId}:${index}`).row());
      keyboard.text("Deny", `agyperm:${event.requestId}:deny`);
      const always = choices.some(choice => choice.kind === "allow_always") ? ` /allow ${event.requestId} always selects the offered always-allow option.` : "";
      await this.say(ctx, `${background}Approval ${event.requestId}:\n${event.prompt}\n\nUse a button, /allow ${event.requestId}, or /deny ${event.requestId}.${always}`, keyboard);
    } else if (event.type === "session_title_changed") {
      if (!current.metadata?.customTitle) this.hooks.sessions.updateDisplayName(record.id, event.title);
      this.hooks.persist();
    } else if (event.type === "status_message") {
      if (event.priority) {
        if (!this.hooks.captureProgress?.(record, event.text)) await this.say(ctx, background + event.text);
      }
      else await this.deliverProgress(ctx, record, event.text);
    } else if (event.type === "error") await this.say(ctx, `${background}${event.message}`);
    // Native tool events still drive progress boundaries inside the adapter, but
    // routine calls and recoverable tool failures are not chat messages or replay.
  }
  submitTo(ctx: Context, record: AgentSessionRecord, text: string): void {
    this.checkEnabled();
    if (this.active.has(record.id)) throw new Error("Session is already running.");
    this.run(ctx, record, this.hooks.prompt(ctx, text));
  }

  private run(ctx: Context, record: AgentSessionRecord, input: AgentPromptInput): void {
    if (this.active.size >= (this.hooks.config.antigravityMaxParallelTurns ?? 3)) throw new Error("Antigravity's parallel-turn limit is reached.");
    if ([...this.active.keys()].some(id => id !== record.id && this.hooks.sessions.getSession(id)?.providerSessionId === record.providerSessionId)) throw new Error("That conversation is already working in another chat. Stop it there first.");
    this.hooks.bindSession?.(ctx, record.id);
    const job = this.hooks.sessions.startJob(record.id); this.hooks.persist();
    this.progress.delete(record.id);
    this.origins.set(record.id, ctx);
    const task = (async () => {
      let failed = false, aborted = false, final = "";
      const pulse = () => { if (this.foreground(record)) void this.hooks.typing(ctx).catch(() => {}); };
      const typing = setInterval(pulse, 4500); typing.unref?.(); pulse();
      try {
        await this.hooks.reaction?.(ctx, "working").catch(() => {});
        const rawText = (input.text ?? "").trim();
        const isCompactCommand = /^\/compact(?:\s|$)/i.test(rawText) && !input.imagePaths?.length && !input.filePaths?.length;
        const outDir = isCompactCommand ? undefined : outboxPath(record.workspace, job.id);
        if (outDir) await ensureOutDir(outDir);
        const narration = "TeleCode delivery reminder: send a brief public progress update before starting substantial work and about once a minute while working. Report findings and next steps, not private reasoning or routine tool calls. If no new milestone is reached, briefly say what you are still checking. Final replies are delivered separately.";
        const routedInput = isCompactCommand
          ? { ...input, text: rawText }
          : { ...input, text: `${input.text ?? ""}\n\n${narration}\n\n${outputFilesInstruction(outDir!)}` };
        for await (const event of this.hooks.adapter.sendPrompt({ sessionId: record.id, jobId: job.id, input: routedInput })) {
          if (event.type === "assistant_message_complete") final = event.text;
          else if (event.type === "session_status_changed") { aborted = event.status === "aborted"; failed ||= event.status === "failed"; }
          else {
            if (event.type === "error") failed = true;
            await this.event(ctx, record, event);
          }
        }
        this.sync(record, await this.hooks.adapter.getSessionInfo(record.id));
        if (final) {
          this.hooks.onFinal?.(job.id, final);
          const title = this.hooks.sessions.getSession(record.id)?.displayName ?? record.id;
          await this.say(ctx, this.foreground(record) ? final : `Antigravity finished in background, ${title}:\n\n${final}`);
        } else if (!failed) await this.say(ctx, aborted ? "Antigravity stopped." : (isCompactCommand ? "Antigravity compaction completed." : "Antigravity turn completed."));
        if (outDir) await this.hooks.artifacts(ctx, outDir);
        if (aborted) this.hooks.sessions.abortJob(job.id);
        else if (failed) this.hooks.sessions.failJob(job.id, "Antigravity turn failed");
        else this.hooks.sessions.completeJob(job.id);
      } catch (error) {
        failed = true;
        this.hooks.sessions.failJob(job.id, String(error));
        await this.say(ctx, `Antigravity: ${error instanceof Error ? error.message : String(error)}. No automatic retry or provider fallback.`);
      } finally {
        clearInterval(typing);
        await this.hooks.reaction?.(ctx, failed || aborted ? "failed" : "done").catch(() => {});
        this.active.delete(record.id);
        this.progress.delete(record.id);
        for (const [id, pending] of this.permissions) if (pending.record.id === record.id) this.permissions.delete(id);
        this.hooks.persist();
        if (failed || aborted || this.disposed) {
          const waiting = this.queued.get(record.id)?.length ?? 0; this.queued.delete(record.id);
          if (waiting && !this.disposed) await this.say(ctx, `${waiting} queued message(s) were not run after the stop or failure. Send them again when ready.`);
        } else {
          const next = this.queued.get(record.id)?.shift();
          if (next) this.run(next.ctx, this.hooks.sessions.getSession(record.id)!, next.input);
          else if (!this.foreground(record) && !this.hooks.adapter.hasBackgroundTasks(record.id)) await this.hooks.adapter.dispose(record.id);
        }
      }
    })();
    this.active.set(record.id, task);
  }
  async permission(ctx: Context, id: string, selection?: string): Promise<void> {
    const pending = this.permissions.get(id);
    if (!pending || deliveryLane(pending.record.laneKey) !== contextKeyFromCtx(ctx)) throw new Error("No matching approval in this chat. Nothing was approved.");
    const choices = pending.choices;
    const selected = selection === "deny" ? undefined : /^\d+$/.test(selection ?? "") ? choices[Number(selection)]
      : choices.find(choice => choice.kind === (selection === "always" ? "allow_always" : "allow_once"));
    if (selection !== "deny" && !selected) throw new Error(selection === "always"
      ? "Antigravity did not offer always allow for this action. Choose Allow once or Deny. Nothing was approved."
      : "Use an offered permission button for this action. Nothing was approved.");
    this.hooks.adapter.respondPermission(pending.record.id, id, selected?.id);
    this.permissions.delete(id);
    await this.say(ctx, selected ? selected.kind === "allow_always"
      ? `Always-allow choice sent to Antigravity: ${selected.label}. Antigravity controls its scope and persistence.`
      : `Permission choice sent to Antigravity: ${selected.label}.` : "Denied.");
  }
  async callback(ctx: Context, data: string): Promise<boolean> {
    const match = /^agyperm:([a-z0-9-]+):(\d+|deny)$/.exec(data);
    if (!match) return false;
    await ctx.answerCallbackQuery().catch(() => {});
    try { await this.permission(ctx, match[1], match[2]); }
    catch (error) { await this.say(ctx, String(error)); }
    return true;
  }
  async stop(ctx: Context, record: AgentSessionRecord): Promise<void> {
    if (record.laneKey !== contextKeyFromCtx(ctx) || record.provider !== "antigravity") throw new Error("That session is not in this chat.");
    this.queued.delete(record.id);
    if (!this.active.has(record.id)) {
      if (this.hooks.adapter.hasBackgroundTasks(record.id)) {
        await this.hooks.adapter.dispose(record.id);
        this.hooks.persist();
        await this.say(ctx, `Stopped background tasks for Antigravity, ${record.displayName ?? record.id}.`);
        return;
      }
      await this.say(ctx, "That Antigravity session is not working.");
      return;
    }
    await this.hooks.adapter.abort(record.id);
    await this.say(ctx, `Stop sent to Antigravity, ${record.displayName ?? record.id}.`);
  }
  async handle(ctx: Context, text: string): Promise<boolean> {
    const lane = contextKeyFromCtx(ctx); if (!lane) return false;
    const command = /^\/([\w-]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text.trim());
    let name = command?.[1].toLowerCase(), arg = command?.[2]?.trim() ?? "";
    const active = this.hooks.registry.getActiveProvider(lane) === "antigravity";
    if (active && (name === "stop" || name === "abort") && arg) return false;
    // Explicit provider selection belongs to TeleCode, even while Antigravity
    // is active. Return before native command validation or workspace parsing.
    if (name === "new" && /^(?:codex|code|openai|claude|claude-code|claudecode|hermes(?::\S+)?)(?:\s|$)/i.test(arg)) return false;
    const explicitNew = name === "new" && /^(?:antigravity|agy)(?:\s|$)/i.test(arg);
    if (name === "antigravity" || name === "agy" || name === "provider" && /^(?:antigravity|agy)$/i.test(arg)) {
      const record = await this.serial(lane, () => this.select(lane));
      this.hooks.clearPicks(lane);
      if (name === "provider") { this.hooks.sessions.setDefaultProvider(lane, "antigravity"); this.hooks.persist(); }
      await this.say(ctx, `Antigravity: ${record.displayName ?? "new session"}.\n${modelLine(record.metadata?.model, record.metadata?.effort)}`);
      if (name !== "provider" && arg) {
        if (arg.startsWith("/")) await this.handle(ctx, arg);
        else await this.submit(ctx, this.hooks.prompt(ctx, arg));
      }
      return true;
    }
    if (explicitNew || active && (name === "new" || name === "fork" || name === "clear")) {
      const folderArg = explicitNew ? arg.replace(/^(?:antigravity|agy)\s*/i, "") : arg;
      const folder = name === "fork" ? this.record(lane)?.workspace ?? this.hooks.config.workspace
        : !folderArg || folderArg === "default" ? this.hooks.config.workspace : path.resolve(folderArg.replace(/^"(.*)"$/, "$1"));
      const record = await this.serial(lane, () => this.fresh(lane, folder));
      await this.say(ctx, [this.startText(record),
        ...(folder !== this.hooks.config.workspace ? ["Workspace: " + folder] : []),
        ...(name === "fork" ? ["Started fresh without cloning history."] : []),
        ...(record.metadata?.preferenceWarnings as string[] | undefined ?? [])].join("\n"));
      return true;
    }
    if (name === "allow" || name === "deny") {
      const [id, choice, ...extra] = arg.split(/\s+/);
      if (!active && !this.permissions.has(id)) return false;
      if (extra.length || choice && choice !== "always" || name === "deny" && choice) throw new Error("Use /allow ID, /allow ID always, or /deny ID.");
      await this.permission(ctx, id, name === "deny" ? "deny" : choice); return true;
    }
    const pending = [...this.permissions].filter(([, value]) => value.record.laneKey === lane);
    if (active && !name && pending.length === 1 && pending[0][1].record.id === this.record(lane)?.id && /^(?:yes|no|y|n|always|always allow|allow always)$/i.test(text.trim())) {
      const choice = text.trim().toLowerCase();
      await this.permission(ctx, pending[0][0], /^(?:no|n)$/.test(choice) ? "deny" : choice.includes("always") ? "always" : undefined); return true;
    }
    if (!active || name && SHARED.has(name)) return false;
    if (name === "permissions" || name === "yolo") {
      const value = arg.toLowerCase();
      const mode = name === "yolo" ? !value || value === "on" ? "yolo" : value === "off" ? "ask" : value : value;
      if (mode) {
        if (mode !== "yolo" && mode !== "ask") throw new Error("Use /permissions yolo, /permissions ask, or /permissions.");
        await this.hooks.adapter.setPermissionMode(mode);
        if (mode === "yolo") this.permissions.clear();
      }
      await this.say(ctx, this.hooks.adapter.getPermissionMode() === "yolo"
        ? "Antigravity permissions: YOLO. All tool actions are allowed automatically across your Antigravity sessions. This setting survives restarts. /permissions ask restores normal approvals."
        : "Antigravity permissions: ask. Normal approval requests are enabled. /permissions yolo or /yolo allows all tool actions automatically.");
      return true;
    }
    if (name === "usage" || name === "quota") {
      await this.say(ctx, await this.hooks.adapter.getQuotaReport(this.record(lane)?.workspace ?? this.hooks.config.workspace));
      return true;
    }
    if (name === "help") {
      if (arg === "all") return false;
      await this.say(ctx, "/permissions shows the approval mode. /permissions yolo or /yolo allows every tool action automatically across Antigravity sessions and restarts. /permissions ask restores normal approvals.");
      await this.say(ctx, "Antigravity is Google's coding agent, reached here through its official ACP connection. Just send your request.\n\n/new starts fresh. /fork starts fresh in the current workspace. /sessions and /use switch saved conversations. /status shows this session. /usage or /quota reads live subscription allowance and reset times. /model neon, carbon, argon or hydrogen selects a listed model. /effort lists or changes thinking effort. /mode changes edit/planning mode. Your explicit choices carry into new sessions. /stop stops this session. /steer sends guidance while it works. Messages sent while busy queue; s steers the latest queued message, d drops it.\n\n/commands lists the native commands and skills this Antigravity version actually exposes. /compact compacts this conversation. /rename NAME gives it a TeleCode title. /history and /last read its saved TeleCode messages. /help all opens the full TeleCode reference.\n\nCodex-specific controls such as child-thread navigation, launch profiles and rollback are not ACP features. No provider is substituted automatically.");
      return true;
    }
    const record = await this.select(lane);
    this.origins.set(record.id, ctx);
    const shortcut = !name && /^model\s+([\w.-]+)$/i.exec(text.trim());
    if (shortcut) {
      const info = await this.hooks.adapter.getSessionInfo(record.id);
      const choices = this.modelChoices(info);
      if (resolveAntigravityChoice(shortcut[1], choices, true)) { name = "model"; arg = shortcut[1]; }
    }
    if (!name) {
      if (/^(?:s|d)$/i.test(text.trim()) && this.queued.get(record.id)?.length) await this.queueAction(ctx, record, text.trim().toLowerCase() === "s");
      else if (!this.hooks.batch?.(ctx, text)) await this.submit(ctx, this.hooks.prompt(ctx, text));
      return true;
    }
    if (name === "stop" || name === "abort") {
      if (arg) throw new Error("Select the Antigravity session with /use first, then send /stop without an argument.");
      this.queued.delete(record.id);
      if (!this.active.has(record.id) && this.hooks.adapter.hasBackgroundTasks(record.id)) {
        await this.hooks.adapter.dispose(record.id);
        this.hooks.persist();
        await this.say(ctx, "Stopped background tasks for the selected Antigravity session.");
        return true;
      }
      await this.hooks.adapter.abort(record.id);
      await this.say(ctx, "Stop requested for the selected Antigravity session."); return true;
    }
    if (name === "steer") { if (!arg) throw new Error("Usage: /steer your guidance"); await this.hooks.adapter.streamInput(record.id, { text: arg }); await this.say(ctx, "Guidance sent to the running Antigravity turn."); return true; }
    if (["qsteer", "qs", "qdrop", "qd"].includes(name)) { await this.queueAction(ctx, record, name === "qsteer" || name === "qs"); return true; }
    if (["status", "session", "start", "auth", "context", "cost"].includes(name)) {
      const info = await this.hooks.adapter.getSessionInfo(record.id), meta: AcpObject = info.metadata ?? {};
      const options: AcpObject[] = meta.configOptions ?? [];
      const bgTasks = this.hooks.adapter.backgroundTasks(record.id);
      const hasBg = this.hooks.adapter.hasBackgroundTasks(record.id);
      await this.say(ctx, ["Provider: Antigravity (ACP)", `Session: ${record.displayName ?? record.id}`,
        `Native ID: ${record.providerSessionId}`, `Workspace: ${record.workspace}`,
        `State: ${this.active.has(record.id) ? "working" : hasBg ? "waiting (background tasks active)" : info.status}`,
        ...(bgTasks.length > 0 ? [`Background tasks: ${bgTasks.length} active (${bgTasks.map(task => task.title).slice(0, 3).join(", ")})`] : []),
        `Model: ${meta.model ?? "server default"}`, ...options.filter(option => option.id !== "model").map(option => `${option.name}: ${option.currentValue}`),
        `Permissions: ${this.hooks.adapter.getPermissionMode() === "yolo" ? "YOLO, allow all tool actions" : "ask"}`,
        `Plan: ${meta.tier?.name ?? "not reported"}`, `Queued messages: ${this.queued.get(record.id)?.length ?? 0}`,
        meta.usage ? `Last turn tokens: input ${meta.usage.inputTokens ?? "unknown"}, output ${meta.usage.outputTokens ?? "unknown"}.` : "No turn usage reported yet.",
        meta.contextUsage ? `Context: ${Number(meta.contextUsage.used).toLocaleString("en-GB")} of ${Number(meta.contextUsage.size).toLocaleString("en-GB")} tokens (${(100 * Number(meta.contextUsage.used) / Number(meta.contextUsage.size)).toFixed(1)}%).` : "Context capacity has not been reported by ACP.",
        `Native auto-compaction threshold configured: ${antigravityAcpEnv().AGY_CLI_AUTO_COMPACT_OVERRIDE}. The full model context window is unchanged.`,
        "Use /usage or /quota for live subscription allowance and reset times.",
      ].join("\n")); return true;
    }
    if (name === "model" || name === "effort" || name === "mode") {
      const info = await this.hooks.adapter.getSessionInfo(record.id);
      const id = name === "effort" ? "thought_level" : name;
      const option = (info.metadata?.configOptions as AcpObject[] | undefined)?.find(option => option.id === id);
      const choices: AntigravityChoice[] = name === "model" ? this.modelChoices(info) : option?.options ?? [];
      if (!arg) {
        if (name === "model") this.modelPicker.show(lane, record.id, choices.map(choice => choice.value));
        const level = (info.metadata?.configOptions as AcpObject[] | undefined)?.find(option => option.id === "thought_level")?.currentValue;
        await this.say(ctx, [name === "model"
          ? `Model: ${option?.currentValue ?? info.metadata?.model ?? "server default"}. Reasoning: ${level ?? "provider default"}.`
          : `${name}: ${option?.currentValue ?? info.metadata?.model ?? "server default"}`,
        ...choices.map((choice, index) => `${index + 1}. ${choice.name} (${choice.value})`), `Use /${name} VALUE or /${name} NUMBER.${name === "model" ? " Short names such as neon, carbon, argon and hydrogen work when listed." : ""}`].join("\n")); return true; }
      const numberedModel = name === "model" ? this.modelPicker.resolveNumber(lane, record.id, arg) : undefined;
      const value = numberedModel
        ? choices.find(choice => choice.value === numberedModel)?.value
        : resolveAntigravityChoice(arg, choices, name === "model");
      if (!value) throw new Error(`Unknown or ambiguous ${name}. Use /${name} to list the available choices.`);
      if (name === "model") await this.hooks.adapter.setModel(record.id, value);
      else await this.hooks.adapter.setOption(record.id, id, value);
      this.sync(record, await this.hooks.adapter.getSessionInfo(record.id));
      if (name === "model") this.hooks.sessions.updateMetadata(record.id, { ...this.hooks.sessions.getSession(record.id)?.metadata, chosenModel: value });
      if (name === "effort") this.hooks.sessions.updateMetadata(record.id, { ...this.hooks.sessions.getSession(record.id)?.metadata, chosenEffort: value });
      if (name === "mode") this.hooks.sessions.updateMetadata(record.id, { ...this.hooks.sessions.getSession(record.id)?.metadata, chosenMode: value });
      this.hooks.persist(); await this.say(ctx, `Antigravity ${name} set to ${value}.`); return true;
    }
    if (name === "rename" || name === "renamethread") {
      if (!arg) throw new Error("Usage: /rename NAME");
      await this.hooks.adapter.rename(record.id, arg);
      this.hooks.sessions.updateDisplayName(record.id, arg);
      this.hooks.sessions.updateMetadata(record.id, { ...record.metadata, customTitle: arg }); this.hooks.persist();
      await this.say(ctx, `TeleCode session renamed to ${arg}.`); return true;
    }
    if (["history", "last", "copy", "repeat", "retry"].includes(name)) {
      const history = this.hooks.adapter.history(record.providerSessionId!);
      if (name === "retry") {
        const last = history.filter(message => message.role === "user").at(-1);
        if (!last) throw new Error("No saved Antigravity prompt to retry.");
        await this.submit(ctx, { text: stripOutputFilesInstruction(last.text) });
      } else {
        const messages = name === "history" ? history.slice(-10) : history.filter(message => message.role === "assistant").slice(-1);
        await this.say(ctx, messages.map(message => `${message.role}: ${stripOutputFilesInstruction(message.text)}`).join("\n\n") || "No TeleCode transcript saved yet. Older native history stays in Antigravity and still resumes there.");
      }
      return true;
    }
    if (name === "workspace" || name === "workspaces") { await this.say(ctx, `Current workspace: ${record.workspace}\nDefault workspace: ${this.hooks.config.workspace}\nUse /new EXISTING_FOLDER to start elsewhere, or /fork to start fresh here.`); return true; }
    if (name === "backend") { await this.say(ctx, "Antigravity uses its official ACP backend. Codex app-server and Claude SDK/PTY settings do not apply."); return true; }
    if (name === "login" || name === "logout") { await this.say(ctx, "Antigravity uses its own cached Google login. /auth checks this connection. Login and logout must use Antigravity's own authentication flow, never Codex's. Ask me to handle it if you need to change the account."); return true; }
    if (name === "mcp") { await this.say(ctx, "Antigravity loads its own MCP configuration from .gemini/config/mcp_config.json. TeleCode's Codex /mcp toggle does not change it. The shared local skill and memory paths are read from the same Antigravity home."); return true; }
    const commands = ((await this.hooks.adapter.getSessionInfo(record.id)).metadata?.commands ?? []) as AcpObject[];
    if (name === "commands" || name === "skills") {
      await this.say(ctx, commands.map(command => `/${command.name}: ${command.description}`).join("\n") || "Native commands have not arrived from Antigravity yet. Try again shortly."); return true;
    }
    if (commands.some(command => command.name === name)) { await this.submit(ctx, this.hooks.prompt(ctx, text)); return true; }
    await this.say(ctx, `/${name} is not exposed by this Antigravity ACP connection. Use /commands for native commands or /help for TeleCode controls.`);
    return true;
  }
  private modelChoices(info: AgentSessionDescriptor): AntigravityChoice[] {
    const option = (info.metadata?.configOptions as AcpObject[] | undefined)?.find(option => option.id === "model");
    const choices = option?.options ?? (info.metadata?.models as AcpObject | undefined)?.availableModels?.map((choice: AcpObject) => ({ value: choice.modelId, name: choice.name ?? choice.modelId })) ?? [];
    return choices.filter((choice: AcpObject) => typeof choice.value === "string" && choice.value.startsWith("gemini-"))
      .map((choice: AcpObject) => ({ value: choice.value as string, name: choice.name as string | undefined }));
  }
  private async queueAction(ctx: Context, record: AgentSessionRecord, steer: boolean): Promise<void> {
    const queue = this.queued.get(record.id);
    const latest = queue?.at(-1);
    if (!latest) throw new Error("No queued Antigravity message.");
    if (steer) {
      if (latest.input.imagePaths?.length || latest.input.filePaths?.length) throw new Error("Attachments must stay queued for their own turn. Use /steer for text guidance.");
      await this.hooks.adapter.streamInput(record.id, latest.input);
    }
    queue!.pop();
    await this.say(ctx, steer ? "Queued message sent as guidance." : "Queued message dropped.");
  }
  /** Conversation dates must not use the bridge record's metadata-update clock. */
  sessionDates(record: AgentSessionRecord, history = record.providerSessionId ? this.hooks.adapter.history(record.providerSessionId) : []) {
    const times = history.map(message => message.at).filter(at => typeof at === "number" && Number.isFinite(at) && at > 0);
    const providerCreatedAt = record.metadata?.providerCreatedAt;
    const providerUpdatedAt = record.metadata?.providerUpdatedAt;
    const nativeCreatedAt = typeof providerCreatedAt === "number" && Number.isFinite(providerCreatedAt) && providerCreatedAt > 0 ? providerCreatedAt : undefined;
    const nativeUpdatedAt = typeof providerUpdatedAt === "number" && Number.isFinite(providerUpdatedAt) && providerUpdatedAt > 0 ? providerUpdatedAt : undefined;
    // Imported records start at discovery time. An original local creation date
    // is usable only if it does not come after the native conversation activity.
    const localCreatedAt = record.metadata?.providerImported !== true && (nativeUpdatedAt === undefined || record.createdAt <= nativeUpdatedAt)
      ? record.createdAt : undefined;
    const firstMessageAt = times.length ? Math.min(...times) : undefined;
    const earliest = Math.min(nativeCreatedAt ?? Infinity, localCreatedAt ?? Infinity, firstMessageAt ?? Infinity);
    const createdAt = Number.isFinite(earliest) ? earliest : 0;
    const updatedAt = times.length ? Math.max(...times) : nativeUpdatedAt ?? 0;
    return { createdAt, updatedAt };
  }
  search(query: string): Array<{ record: AgentSessionRecord; snippet: string; createdAt: number; updatedAt: number }> {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const results: Array<{ record: AgentSessionRecord; snippet: string; createdAt: number; updatedAt: number }> = [];
    const seen = new Set<string>();
    for (const lane of this.hooks.sessions.listLanes()) for (const record of this.hooks.sessions.listLaneSessions(lane.laneKey)) {
      if (record.provider !== "antigravity" || !record.providerSessionId || seen.has(record.providerSessionId)) continue;
      seen.add(record.providerSessionId);
      const history = this.hooks.adapter.history(record.providerSessionId);
      const text = [record.displayName ?? "", ...history.map(message => stripOutputFilesInstruction(message.text))].join("\n");
      if (!words.every(word => text.toLowerCase().includes(word))) continue;
      const start = Math.max(0, text.toLowerCase().indexOf(words[0]) - 70);
      results.push({ record, ...this.sessionDates(record, history), snippet: text.slice(start, start + 240).replace(/\s+/g, " ") });
    }
    return results.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async dispose(): Promise<void> {
    this.disposed = true; this.queued.clear();
    await this.hooks.adapter.dispose();
    await Promise.allSettled([...this.active.values(), ...this.deliveries.values()]);
    this.permissions.clear();
  }
}
