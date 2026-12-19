import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { Context } from "grammy";
import type { TeleCodeConfig } from "../config.js";
import { contextKeyFromCtx } from "../context-key.js";
import type { SessionRegistry } from "../session-registry.js";
import type { AgentSessionManager, AgentSessionRecord } from "../agent-session-manager.js";
import { ensureOutDir } from "../artifacts.js";
import { outboxPath, outputFilesInstruction } from "../attachments.js";
import { hermesDefaults, modelLine, sessionStartText, SessionSettingError, type SessionStartOptions } from "../session-start.js";
import { HermesRuntime, hermesProfiles, type HermesSessionRow } from "./hermes-runtime.js";
import { ProgressDeliveryStream } from "../progress-delivery.js";

interface HermesHooks {
  showModelNotices?(lane: string): boolean;
  bindSession?(ctx: Context, id: string): void;
  onFinal?(jobId: string, text: string): void;
  captureProgress?(record: AgentSessionRecord, text: string): boolean;
  config: TeleCodeConfig;
  registry: SessionRegistry;
  sessions: AgentSessionManager;
  runtime: HermesRuntime;
  persist(): void;
  reply(ctx: Context, text: string): Promise<unknown>;
  edit?(ctx: Context, id: number, text: string): Promise<unknown>;
  progressReply?(ctx: Context, text: string): Promise<unknown>;
  prompt(ctx: Context, text: string): string;
  artifacts(ctx: Context, folder: string): Promise<void>;
  reaction?(ctx: Context, state: "working" | "done" | "failed"): Promise<void>;
  typing?(ctx: Context): Promise<void>;
  /** Named Hermes agents installed on this host. Defaults to the profiles folder. */
  profiles?(): string[];
  /** Runtime for a named Hermes agent (profile). Defaults to `new HermesRuntime(undefined, profile)`. */
  runtimeFor?(profile: string): HermesRuntime;
}

const PROFILE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** "hermes" -> undefined (default agent), "hermes:social" -> "social". */
export function hermesProfile(agent: string): string | undefined {
  const match = /^hermes(?::(.+))?$/i.exec(agent.trim());
  if (!match) throw new Error("Not a Hermes agent.");
  const name = match[1]?.toLowerCase();
  if (name === undefined || name === "default") return undefined;
  if (!PROFILE.test(name)) throw new Error("Hermes agent names use lowercase letters, digits, - and _.");
  return name;
}
export const hermesAgentName = (profile?: string) => profile ? `hermes:${profile}` : "hermes";

const within = (parent: string, child: string): boolean => {
  const relative = path.relative(parent, child);
  return !relative.startsWith("..") && !path.isAbsolute(relative);
};

const ATTACHMENTS = /\n\nOriginal (?:owner|guest) attachments on this computer:\n/g;
/** An external agent cannot read this account's files. Copy the attachments TeleCode
 * staged for this turn into the agent's inbox and name the copies in the prompt.
 * Only the attachment list TeleCode itself appended after its channel context is
 * honoured: the list must be the very end of the prompt, so text typed by the
 * sender can never make TeleCode copy a file of its choosing. */
export function importAttachments(prompt: string, inbox: string, turn: string = randomUUID()): string {
  const context = prompt.lastIndexOf("\n\nTeleCode channel context:\n");
  const header = [...prompt.matchAll(ATTACHMENTS)].pop();
  if (context < 0 || !header || header.index < context) return prompt;
  const files: string[] = [];
  for (const line of prompt.slice(header.index + header[0].length).split("\n")) {
    let file: unknown;
    try { file = JSON.parse(line); } catch { return prompt; }
    if (typeof file !== "string" || !path.isAbsolute(file) || !statSync(file, { throwIfNoEntry: false })?.isFile()) return prompt;
    files.push(file);
  }
  const folder = path.join(inbox, turn);
  mkdirSync(folder, { recursive: true });
  const copies = files.map((file, index) => {
    const copy = path.join(folder, (files.length > 1 ? `${index + 1}-` : "") + path.basename(file));
    copyFileSync(file, copy);
    return JSON.stringify(copy);
  });
  return prompt.slice(0, header.index) + "\n\nAttachments from the sender, copied to this computer for you:\n" + copies.join("\n");
}

/** Strip Windows drive or UNC paths from external-agent replies so local host layout never leaks. */
export function scrubLocalPaths(text: string): string {
  return text.replace(/(?<![A-Za-z0-9_])(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+\\)[^\s"'`<>|),;]+/g, (match) => {
    const cleaned = match.replace(/[.:!?]+$/, "");
    const tail = match.slice(cleaned.length);
    const leaf = cleaned.split(/[\\/]/).filter(Boolean).pop() ?? "";
    return (/\.[A-Za-z0-9]{1,8}$/.test(leaf) ? leaf : "the working folder") + tail;
  });
}

/** Files an external agent left for the user are sent by this account, so the folder
 * must be exactly the one TeleCode made: a link planted in its place, or a linked
 * file, would make TeleCode send this account's own files. */
export function assertPlainOutbox(folder: string, root: string): void {
  const real = realpathSync.native(folder);
  if (path.relative(real, folder) !== "" || !within(realpathSync.native(root), real)) throw new Error("The agent's output folder was replaced by a link. Nothing was sent.");
  for (const entry of readdirSync(folder)) {
    const info = lstatSync(path.join(folder, entry));
    if (!info.isFile() || info.nlink > 1) throw new Error("The agent's output folder contains a link or a folder. Nothing was sent.");
  }
}

/** Hermes uses the same lane/session/job registry as Codex and Claude. Native
 * commands go to command.dispatch, never to a model pretending to execute them. */
export class HermesController {
  private readonly active = new Map<string, Promise<void>>();
  private readonly runtimes = new Map<string, HermesRuntime>();
  constructor(private readonly hooks: HermesHooks) {}
  static profileOf(record?: AgentSessionRecord): string | undefined {
    const profile = record?.metadata?.profile;
    return typeof profile === "string" && profile ? profile : undefined;
  }
  profiles(): string[] { return this.hooks.profiles?.() ?? hermesProfiles(); }
  /** Stored sessions of the default Hermes agent and of every named agent TeleCode
   * has used, for /sessions. An agent that does not answer within a few seconds
   * is left out of the list rather than delaying it. */
  async listSessions(limit = 50): Promise<Array<HermesSessionRow & { profile?: string }>> {
    if (!this.hooks.runtime.available()) return [];
    // Only once Hermes is in use here: a host that never selected Hermes is not
    // made to wait for (or start talking to) a Hermes gateway on every /sessions.
    let inUse = this.runtimes.size > 0 || this.hooks.runtime.connected?.() === true;
    const used = new Set<string>(this.runtimes.keys());
    for (const lane of this.hooks.sessions.listLanes()) {
      for (const record of this.hooks.sessions.listLaneSessions(lane.laneKey)) {
        if (record.provider !== "hermes") continue;
        inUse = true;
        const profile = HermesController.profileOf(record);
        if (profile) used.add(profile);
      }
    }
    if (!inUse) return [];
    const lists = await Promise.all([undefined, ...used].map(async (profile) => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), 3_000); timer.unref?.(); });
      try { return (await Promise.race([this.runtime(profile).listSessions(limit), timeout])).map((row) => ({ ...row, ...(profile ? { profile } : {}) })); }
      catch { return []; }
      finally { clearTimeout(timer); }
    }));
    return lists.flat();
  }
  /** Read recent user/assistant messages from a stored Hermes session without blocking indefinitely. */
  async getHistory(
    providerSessionId: string,
    profile?: string,
    limit = 10,
    timeoutMs = 4_000,
  ): Promise<Array<{ role: "user" | "assistant"; text: string }>> {
    if (!providerSessionId || !this.hooks.runtime.available()) return [];
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      timer.unref?.();
    });
    try {
      const rt = this.runtime(profile);
      return await Promise.race([rt.sessionMessages(providerSessionId, limit, timeoutMs), timeout]);
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }
  private runtime(profile?: string): HermesRuntime {
    if (!profile) return this.hooks.runtime;
    let runtime = this.runtimes.get(profile);
    if (!runtime) { runtime = this.hooks.runtimeFor?.(profile) ?? new HermesRuntime(undefined, profile); this.runtimes.set(profile, runtime); }
    return runtime;
  }
  private runtimeOf(record: AgentSessionRecord): HermesRuntime { return this.runtime(HermesController.profileOf(record)); }
  /** Most recent Hermes session in the lane, optionally only for one agent (profile). */
  private record(lane: string, only?: { profile?: string }): AgentSessionRecord | undefined {
    const selected = this.hooks.sessions.getLane(lane)?.selectedSessionId;
    return this.hooks.sessions.listLaneSessions(lane).filter((s) => s.provider === "hermes" && (!only || HermesController.profileOf(s) === only.profile))
      .sort((a, b) => Number(b.id === selected) - Number(a.id === selected) || (b.lastSelectedAt ?? b.updatedAt) - (a.lastSelectedAt ?? a.updatedAt))[0];
  }
  /** The agent ("hermes" or "hermes:NAME") the lane is using, if Hermes is active. */
  currentAgent(lane: string): string | undefined {
    if (this.hooks.registry.getActiveProvider(lane) !== "hermes") return undefined;
    const record = this.record(lane);
    return hermesAgentName(HermesController.profileOf(record));
  }
  /** Select (or create) a session of one specific Hermes agent. */
  async selectAgent(lane: string, profile: string | undefined, workspace = this.hooks.config.workspace): Promise<AgentSessionRecord> {
    const existing = this.record(lane, { profile });
    return existing ? this.select(lane, existing) : this.select(lane, await this.fresh(lane, workspace, profile));
  }
  async select(lane: string, record?: AgentSessionRecord): Promise<AgentSessionRecord> {
    if (!this.hooks.runtime.available()) throw new Error("Hermes is not configured on this TeleCode host.");
    let target = record ?? this.record(lane);
    if (!target) target = await this.fresh(lane, this.hooks.config.workspace);
    else if (target.providerSessionId) await this.runtimeOf(target).resume(target.providerSessionId);
    this.hooks.registry.setActiveProvider(lane, "hermes");
    this.hooks.sessions.selectSession(lane, target.id);
    this.hooks.persist();
    return target;
  }
  /** "Hermes social: SESSION TITLE." Hermes names a conversation after its first exchange. */
  async switchLineOf(target: AgentSessionRecord, listNumber?: number): Promise<string> {
    const runtime = this.runtimeOf(target);
    const now = target.providerSessionId && runtime.current ? await runtime.current(target.providerSessionId).catch(() => undefined) : undefined;
    const agent = target.displayName || "Hermes";
    const title = now?.title || (target.displayName && target.displayName !== agent ? target.displayName : "new session");
    return `${listNumber ? `Selected #${listNumber} ` : ""}${agent}: ${title}.${this.active.has(target.id) ? " Still working." : ""}`;
  }
  /** What a session runs on now, as the shared "Model: X. Reasoning: Y." line. */
  async modelLineOf(target: AgentSessionRecord): Promise<string> {
    const runtime = this.runtimeOf(target);
    const now = target.providerSessionId && runtime.current ? await runtime.current(target.providerSessionId).catch(() => undefined) : undefined;
    await runtime.aliases?.().catch(() => []);
    const profile = HermesController.profileOf(target);
    const model = now?.model ?? target.metadata?.model;
    return modelLine(runtime.describe?.(model, now?.provider) ?? model,
      now?.effort ?? target.metadata?.reasoningEffort ?? (runtime.external() ? undefined : hermesDefaults(profile).effort));
  }
  startText(target: AgentSessionRecord, heading?: string): string {
    const profile = HermesController.profileOf(target);
    const runtime = this.runtime(profile);
    const defaults = runtime.external() ? {} : hermesDefaults(profile);
    const model = target.metadata?.model;
    return sessionStartText(profile ? "Hermes " + profile : "Hermes", runtime.describe?.(model) ?? model,
      target.metadata?.reasoningEffort || defaults.effort, defaults.compact, heading);
  }
  async fresh(lane: string, workspace: string, profile?: string, settings: SessionStartOptions = {}): Promise<AgentSessionRecord> {
    const external = this.runtime(profile).external();
    if (external && !within(external.workspace, path.resolve(workspace))) {
      // The agent works in its own area: the owner in its root, each guest in a folder of their own.
      const guest = path.resolve(workspace) !== path.resolve(this.hooks.config.workspace);
      workspace = guest ? path.join(external.workspace, "people", path.basename(workspace).replace(/[^a-zA-Z0-9_-]/g, "_") || "guest") : external.workspace;
      // The agent can write in its own area, so a folder there may have been swapped for a link.
      // Make each level separately and stop when one of them leads outside.
      const root = realpathSync.native(external.workspace);
      for (const folder of guest ? [path.dirname(workspace), workspace] : [workspace]) {
        mkdirSync(folder, { recursive: true });
        if (!within(root, realpathSync.native(folder))) throw new Error("The agent's work folder was replaced by a link. Nothing was started.");
      }
    }
    const native = await this.runtime(profile).create(workspace, settings.model, settings.reasoningEffort);
    const reasoningEffort = native.info.reasoning_effort_wire || native.info.reasoning_effort;
    if ((settings.model && native.info.model !== settings.model) ||
        (settings.reasoningEffort && reasoningEffort !== settings.reasoningEffort)) {
      throw new SessionSettingError("Hermes did not confirm the requested model or reasoning level. No task was sent.");
    }
    const record = this.hooks.sessions.createSession(lane, "hermes", { workspace, displayName: profile ? `Hermes ${profile}` : "Hermes", providerSessionId: native.id,
      metadata: { model: native.info.model, ...(reasoningEffort ? { reasoningEffort } : {}), nativeProtocol: "hermes-gateway-v1", ...(profile ? { profile } : {}) } });
    this.hooks.registry.setActiveProvider(lane, "hermes"); this.hooks.persist();
    // Its start notice names the model by its short name; an external agent's names come from its setting.
    if (this.runtime(profile).external()) await this.runtime(profile).aliases?.().catch(() => []);
    return record;
  }
  /** The owner's `/new everyone`: every chat that has used this agent gets a fresh conversation with
   * it, in that person's own folder, so their next message starts clean. A chat that is on another
   * provider or agent right now stays there; the fresh conversation waits for when it comes back.
   * A turn running now still finishes and is delivered. Old conversations stay in /sessions. */
  async freshForEveryone(profile: string | undefined): Promise<string> {
    let started = 0, sample: AgentSessionRecord | undefined;
    const failed: string[] = [];
    for (const { laneKey: lane } of this.hooks.sessions.listLanes()) {
      const current = this.record(lane, { profile });
      if (!current) continue;
      const provider = this.hooks.registry.getActiveProvider(lane);
      const selected = this.hooks.sessions.getLane(lane)?.selectedSessionId;
      const elsewhere = provider !== "hermes" || HermesController.profileOf(this.record(lane)) !== profile;
      try {
        const record = await this.fresh(lane, current.workspace ?? this.hooks.config.workspace, profile);
        sample ??= record;
        if (elsewhere) {
          this.hooks.registry.setActiveProvider(lane, provider);
          if (selected) this.hooks.sessions.selectSession(lane, selected);
        }
        started++;
      } catch (error: any) {
        failed.push(`${lane}: ${String(error?.message ?? error).split("\n")[0].slice(0, 120)}`);
      }
    }
    this.hooks.persist();
    const heading = `New conversation for ${started} ${started === 1 ? "chat" : "chats"}, yours included.`;
    return [sample ? this.startText(sample, heading) : heading,
      ...(failed.length ? [`${failed.length} failed: ${failed.join("; ")}.`] : []),
      "Answers already running still arrive. Old conversations stay in /sessions."].join("\n");
  }
  async handle(ctx: Context, text: string): Promise<boolean> {
    const lane = contextKeyFromCtx(ctx);
    if (!lane) return false;
    const command = /^\/([\w-]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text.trim());
    const name = command?.[1].toLowerCase(), argument = command?.[2]?.trim() ?? "";
    const active = this.hooks.registry.getActiveProvider(lane) === "hermes";
    if (name === "new" && /^(?:codex|code|openai|claude|claude-code|claudecode|antigravity|agy)(?:\s|$)/i.test(argument)) return false;
    const choose = name === "hermes" || name === "provider" && /^hermes(?::\S+)?$/i.test(argument);
    const explicitNew = name === "new" && /^hermes(?::\S+)?(?:\s|$)/i.test(argument);
    if (choose) {
      // "/hermes social" picks the named agent, like "/provider hermes:social".
      // Any other text after /hermes is a prompt for the current Hermes agent.
      const named = name === "hermes" && /^[a-z0-9][a-z0-9_-]*$/i.test(argument) &&
        (argument.toLowerCase() === "default" || this.profiles().includes(argument.toLowerCase()));
      const agent = name === "provider" ? argument : named ? `hermes:${argument.toLowerCase()}` : "hermes";
      const target = agent.includes(":") ? await this.selectAgent(lane, hermesProfile(agent)) : await this.select(lane);
      if (name === "provider") this.hooks.sessions.setDefaultProvider(lane, "hermes");
      this.hooks.persist();
      await this.hooks.reply(ctx, `${await this.switchLineOf(target)}\n${await this.modelLineOf(target)}`);
      if (name === "hermes" && argument && !named) await this.run(ctx, target, argument);
      return true;
    }
    if (name === "new" && /^(?:everyone|all)$/i.test(argument)) {
      // Owner only: a guest's /new is answered in bot.ts and never reaches this controller.
      const own = active ? this.record(lane) : undefined;
      const profile = HermesController.profileOf(own);
      if (!own || !this.runtime(profile).external()) throw new Error("Switch to the social agent first, then send /new everyone.");
      await this.hooks.reply(ctx, await this.freshForEveryone(profile));
      return true;
    }
    if (explicitNew || active && name === "new") {
      const agent = explicitNew ? /^hermes(?::\S+)?/i.exec(argument)![0] : undefined;
      // A bare /new keeps the agent the lane is using; /new hermes:NAME picks one.
      const profile = agent ? hermesProfile(agent) : HermesController.profileOf(this.record(lane));
      let folder = explicitNew ? argument.slice(agent!.length).trim() : argument;
      folder = !folder || folder === "default" ? this.hooks.config.workspace : path.resolve(folder);
      if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error("Workspace not found. Use /new, /new default, or /new hermes EXISTING_FOLDER.");
      const target = await this.fresh(lane, folder, profile);
      const external = this.runtime(profile).external();
      await this.hooks.reply(ctx, this.startText(target)
        + (!external && folder !== this.hooks.config.workspace ? "\nWorkspace: " + folder : ""));
      return true;
    }
    if (!active) return false;
    // These are TeleCode's shared navigation, policy and provider controls.
    if (name && ["provider", "codex", "claude", "new", "help", "health", "update", "sessions", "switch", "use", "prev", "previous", "next", "sessionorder", "find", "search", "jobs", "alljobs", "replay", "saxo_approve", "limit_reset", "limitreset", "reset_limit", "resetlimit", "limit-reset", "reset-limit", "reactions", "typing", "voice", "call", "coordinator", "coord", "verbosity", "velocity", "progress"].includes(name)) return false;
    const target = await this.select(lane);
    if (name === "abort" || name === "stop") {
      if (argument) return false;
      await this.runtimeOf(target).interrupt(target.providerSessionId!);
      await this.hooks.reply(ctx, "Stop requested for the selected Hermes session.");
      return true;
    }
    if (name === "steer") {
      if (!argument) throw new Error("Usage: /steer your guidance");
      await this.run(ctx, target, argument);
      return true;
    }
    if (name === "model" && /^(?:everyone|all)(?:\s|$)/i.test(argument)) {
      // Owner only: guests never reach /model (bot.ts refuses it before any provider sees it).
      const runtime = this.runtimeOf(target);
      await this.hooks.reply(ctx, await runtime.everyone(argument.replace(/^\S+\s*/, ""), (text) => this.hooks.reply(ctx, text)));
      return true;
    }
    if (name) {
      const nativeName = name === "session" || name === "start" ? "status" : name;
      const result = await this.runtimeOf(target).command(target.providerSessionId!, `/${nativeName}${argument ? " " + argument : ""}`, lane);
      if (result.notice) await this.hooks.reply(ctx, result.notice);
      if (result.type === "send" && result.message) await this.run(ctx, target, result.message);
      else await this.hooks.reply(ctx, result.output?.trim() || "Hermes command completed.");
      return true;
    }
    await this.run(ctx, target, text);
    return true;
  }

  /** The session a voice note or upload belongs to, fixed before its download or transcription.
   * Undefined when the lane is not on Hermes. Throws when Hermes cannot be reached, so the
   * caller reports that instead of handing the message to another provider. */
  async intakeTarget(lane: string): Promise<AgentSessionRecord | undefined> {
    return this.hooks.registry.getActiveProvider(lane) === "hermes" ? this.select(lane) : undefined;
  }
  isExternal(target: AgentSessionRecord): boolean { return Boolean(this.runtimeOf(target).external?.()); }
  /** Deliver a voice note or upload to its session. A running turn is steered, like typed text. */
  async deliver(ctx: Context, target: AgentSessionRecord, text: string): Promise<void> { await this.run(ctx, target, text); }

  async submitTo(ctx: Context, target: AgentSessionRecord, text: string): Promise<void> {
    if (this.active.has(target.id)) throw new Error("Session is already running.");
    await this.run(ctx, target, text);
  }

  private async run(ctx: Context, target: AgentSessionRecord, text: string): Promise<void> {
    if (this.active.has(target.id)) {
      const runtime = this.runtimeOf(target);
      const external = runtime.external();
      const prompt = this.hooks.prompt(ctx, text);
      const input = external ? importAttachments(prompt, external.inbox) : prompt;
      const outcome = runtime.steer ? await runtime.steer(target.providerSessionId!, input).catch(() => "rejected" as const) : "rejected";
      if (outcome === "redirected" || outcome === "queued") {
        await this.hooks.reply(ctx, "Got it, steering the current turn.");
        return;
      }
      if (this.active.has(target.id)) {
        await this.hooks.reply(ctx, "This Hermes session is still working. Use /stop, or /new to work in another session.");
        return;
      }
    }
    // The same Hermes conversation may be open in another chat (Telegram and
    // WhatsApp). It runs in one chat at a time; Hermes itself holds the history.
    for (const id of this.active.keys()) {
      const other = this.hooks.sessions.getSession(id);
      if (other && other.laneKey !== target.laneKey && other.providerSessionId === target.providerSessionId) {
        await this.hooks.reply(ctx, "This conversation is still working in your other chat. Wait until it finishes there, or stop it there with /stop, then try again.");
        return;
      }
    }
    this.hooks.bindSession?.(ctx, target.id);
    this.followUps(ctx, target);
    const job = this.hooks.sessions.startJob(target.id); this.hooks.persist();
    const foreground = () => this.hooks.registry.getActiveProvider(target.laneKey) === "hermes" && this.record(target.laneKey)?.id === target.id;
    const progress = new ProgressDeliveryStream({
      mode: () => this.hooks.registry.getProgressDelivery(target.laneKey),
      send: text => (this.hooks.progressReply ?? this.hooks.reply)(ctx, text),
      edit: this.hooks.edit ? (id, text) => this.hooks.edit!(ctx, id, text) : undefined,
    });
    const pulse = () => { if (foreground()) void this.hooks.typing?.(ctx).catch(() => {}); };
    const typing = setInterval(pulse, 4_500);
    typing.unref?.();
    pulse();
    const task = (async () => {
      const external = this.runtimeOf(target).external();
      const folder = external ? path.join(external.outbox, randomUUID(), "out") : outboxPath(target.workspace || this.hooks.config.workspace, randomUUID());
      const pendingNotices: string[] = [];
      const withNotices = (text: string) => [...pendingNotices, text].join("\n\n");
      try {
        await this.hooks.reaction?.(ctx, "working");
        await ensureOutDir(folder);
        const prompt = this.hooks.prompt(ctx, text);
        const input = (external ? importAttachments(prompt, external.inbox) : prompt) + "\n\n" + outputFilesInstruction(folder);
        await this.runtimeOf(target).prompt(target.providerSessionId!, input, async (raw, final, kind) => {
          const message = external ? scrubLocalPaths(raw) : raw;
          if (kind === "model") {
            if (this.hooks.showModelNotices?.(target.laneKey) === false) return;
            const notice = `${target.displayName || "Hermes"}: ${message}`;
            // Coordinated work keeps its single text reply and live voice stream.
            if (this.hooks.captureProgress?.(target, notice)) pendingNotices.push(notice);
            else await this.hooks.reply(ctx, notice);
            return;
          }
          if (final && kind !== "question") this.hooks.onFinal?.(job.id, message);
          if (kind === "question") await this.hooks.reply(ctx, `Hermes question, ${target.displayName ?? target.id}:\n\n${message}`);
          else if (!final && this.hooks.captureProgress?.(target, message)) return;
          else if (foreground()) {
            if (final) await this.hooks.reply(ctx, withNotices(message));
            else await progress.deliver(message);
          }
          else if (final) await this.hooks.reply(ctx, `Hermes finished in background: ${target.displayName ?? target.id}\n\n${withNotices(message)}`);
        }, job.id);
        if (external) assertPlainOutbox(folder, external.outbox);
        await this.hooks.artifacts(ctx, folder);
        this.hooks.sessions.completeJob(job.id);
        await this.hooks.reaction?.(ctx, "done");
      } catch (error) {
        this.hooks.sessions.failJob(job.id, error instanceof Error ? error.message : "Hermes failed");
        await this.hooks.reaction?.(ctx, "failed");
        await this.hooks.reply(ctx, withNotices(`Hermes: ${error instanceof Error ? error.message : "the turn failed"} TeleCode did not resubmit the turn.`));
      } finally { clearInterval(typing); this.hooks.persist(); this.active.delete(target.id); }
    })();
    this.active.set(target.id, task);
  }
  /** Hermes answers on its own when background helpers (delegate_task) finish or a wake fires.
   * No prompt of ours waits for that turn, so send its answer to the chat that last used the session. */
  private followUps(ctx: Context, target: AgentSessionRecord): void {
    const runtime = this.runtimeOf(target);
    if (!target.providerSessionId || !runtime.watch) return;
    const external = runtime.external();
    runtime.watch(target.providerSessionId, (raw) => {
      const message = external ? scrubLocalPaths(raw) : raw;
      const current = this.hooks.registry.getActiveProvider(target.laneKey) === "hermes" && this.record(target.laneKey)?.id === target.id;
      void this.hooks.reply(ctx, current ? message : `Hermes follow-up, ${target.displayName ?? target.id}:\n\n${message}`).catch(() => {});
    });
  }
  hasActiveWork(): boolean {
    return this.active.size > 0;
  }
  isSessionActive(sessionId: string): boolean {
    return this.active.has(sessionId);
  }
  async steerById(sessionId: string, text: string): Promise<"redirected" | "queued" | "idle" | "rejected"> {
    if (!this.active.has(sessionId)) return "idle";
    const record = this.hooks.sessions.getSession(sessionId);
    if (!record?.providerSessionId) return "rejected";
    const runtime = this.runtimeOf(record);
    if (!runtime.steer) return "rejected";
    return await runtime.steer(record.providerSessionId, text).catch(() => "rejected" as const);
  }
  async stopById(sessionId: string): Promise<boolean> {
    if (!this.active.has(sessionId)) return false;
    const record = this.hooks.sessions.getSession(sessionId);
    if (!record?.providerSessionId) return false;
    await this.runtimeOf(record).interrupt(record.providerSessionId);
    return true;
  }
  async dispose(): Promise<void> {
    for (const id of this.active.keys()) {
      const record = this.hooks.sessions.getSession(id);
      if (record?.providerSessionId) await this.runtimeOf(record).interrupt(record.providerSessionId).catch(() => {});
    }
    await this.hooks.runtime.dispose();
    for (const runtime of this.runtimes.values()) await runtime.dispose();
  }
}
