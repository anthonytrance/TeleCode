import {
  Codex,
  type ApprovalMode,
  type Input,
  type ModelReasoningEffort,
  type SandboxMode,
  type Thread,
  type ThreadEvent,
  type UserInput,
} from "@openai/codex-sdk";

import { buildCodexMcpOverrideConfig } from "./codex-mcp-toggle.js";
import { readCodexAppServerModels } from "./app-server.js";
import { syncClaudeSkillsIntoCodexHome } from "./skill-sync.js";
import type { TeleCodeConfig } from "./config.js";
import {
  buildVendorCodexConfig,
  buildVendorCodexEnv,
  resolveVendorModel,
  type ResolvedVendorModel,
} from "./model-vendors.js";
import {
  getThread,
  getThreadByPrefix,
  listModels,
  listThreads,
  listWorkspaces,
  type CodexModelRecord,
  type CodexThreadRecord,
} from "./codex-state.js";
import {
  findLaunchProfile,
  formatLaunchProfileBehavior,
  type CodexLaunchProfile,
} from "./codex-launch.js";
import type { CodexReasoningEffort } from "./reasoning-effort.js";

export type CodexTextDeltaMetadata = {
  phase?: string | null;
  delivery?: "async";
  questions?: Array<{ title: string; options?: string[] | null }>;
};

export interface CodexUserInputRequest {
  questions: Array<{ id: string; header?: string; question: string; options?: Array<{ label: string; description?: string }> | null; isSecret?: boolean }>;
  signal: AbortSignal;
}
export type CodexUserInputAnswers = Record<string, { answers: string[] }>;

export interface CodexSessionCallbacks {
  onTextDelta: (delta: string, metadata?: CodexTextDeltaMetadata) => void;
  onToolStart: (toolName: string, toolCallId: string) => void;
  onToolUpdate: (toolCallId: string, partialResult: string) => void;
  onToolEnd: (toolCallId: string, isError: boolean) => void;
  onAgentEnd: () => void;
  onUserInput?: (request: CodexUserInputRequest) => Promise<CodexUserInputAnswers>;
  onChildThreads?: (event: {
    toolCallId: string;
    toolName: string;
    threadIds: string[];
    prompt?: string;
  }) => void;
  onTodoUpdate?: (items: Array<{ text: string; completed: boolean }>) => void;
  onTurnComplete?: (usage: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
  }) => void;
}

export type CodexThreadGoalStatus =
  | "active"
  | "paused"
  | "blocked"
  | "usageLimited"
  | "budgetLimited"
  | "complete"
  | (string & {});

export interface CodexThreadGoal {
  threadId: string;
  objective: string;
  status: CodexThreadGoalStatus;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}

export interface CodexThreadGoalSetParams {
  objective?: string;
  status?: CodexThreadGoalStatus;
  tokenBudget?: number | null;
}

export interface CodexSessionInfo {
  threadId: string | null;
  workspace: string;
  model?: string;
  reasoningEffort?: string;
  launchProfileId: string;
  launchProfileLabel: string;
  launchProfileBehavior: string;
  sandboxMode: string;
  approvalPolicy: string;
  unsafeLaunch: boolean;
  nextLaunchProfileId?: string;
  nextLaunchProfileLabel?: string;
  nextLaunchProfileBehavior?: string;
  nextUnsafeLaunch?: boolean;
  sessionTokens?: {
    input: number;
    cached: number;
    output: number;
  };
}

export interface CreateOptions {
  workspace?: string;
  model?: string;
  reasoningEffort?: string;
  launchProfileId?: string;
  deferThreadStart?: boolean;
  resumeThreadId?: string;
}

export type CodexPromptInput = string | { text?: string; imagePaths?: string[]; stagedFileInstructions?: string };

export class CodexSessionService {
  private codex: Codex | null = null;
  private thread: Thread | null = null;
  private currentWorkspace: string;
  private abortController: AbortController | null = null;
  private currentThreadId: string | null = null;
  private currentModel: string | undefined;
  private currentReasoningEffort: CodexReasoningEffort | undefined;
  private currentLaunchProfile: CodexLaunchProfile;
  private activeThreadLaunchProfile: CodexLaunchProfile | null = null;
  private sessionTokens = { input: 0, cached: 0, output: 0 };
  /** Non-null when the active model is served by an alternative vendor endpoint. */
  private currentVendor: ResolvedVendorModel | null = null;

  private constructor(private readonly config: TeleCodeConfig) {
    this.currentWorkspace = config.workspace;
    this.currentLaunchProfile = getLaunchProfile(config, config.defaultLaunchProfileId);
  }

  static async create(config: TeleCodeConfig, options?: CreateOptions): Promise<CodexSessionService> {
    syncClaudeSkillsIntoCodexHome();
    const service = new CodexSessionService(config);
    service.currentWorkspace = options?.workspace ?? config.workspace;
    service.currentModel = options?.model ?? config.codexModel;
    service.currentVendor = service.currentModel ? resolveVendorModel(service.currentModel) : null;
    service.currentReasoningEffort = options?.reasoningEffort as CodexReasoningEffort | undefined;
    service.currentLaunchProfile = getLaunchProfile(
      config,
      options?.launchProfileId ?? config.defaultLaunchProfileId,
    );
    service.resetCodexClient();

    if (options?.resumeThreadId) {
      await service.resumeThread(options.resumeThreadId);
      return service;
    }

    if (options?.deferThreadStart) {
      return service;
    }

    await service.newThread(service.currentWorkspace, service.currentModel);
    return service;
  }

  getInfo(): CodexSessionInfo {
    const effectiveLaunchProfile = this.activeThreadLaunchProfile ?? this.currentLaunchProfile;
    const info: CodexSessionInfo = {
      threadId: this.thread?.id ?? this.currentThreadId,
      workspace: this.currentWorkspace,
      model: this.currentModel ?? this.config.codexModel,
      launchProfileId: effectiveLaunchProfile.id,
      launchProfileLabel: effectiveLaunchProfile.label,
      launchProfileBehavior: formatLaunchProfileBehavior(effectiveLaunchProfile),
      sandboxMode: effectiveLaunchProfile.sandboxMode,
      approvalPolicy: effectiveLaunchProfile.approvalPolicy,
      unsafeLaunch: effectiveLaunchProfile.unsafe,
    };

    if (this.currentReasoningEffort) {
      info.reasoningEffort = this.currentReasoningEffort;
    }

    if (
      this.activeThreadLaunchProfile &&
      this.activeThreadLaunchProfile.id !== this.currentLaunchProfile.id
    ) {
      info.nextLaunchProfileId = this.currentLaunchProfile.id;
      info.nextLaunchProfileLabel = this.currentLaunchProfile.label;
      info.nextLaunchProfileBehavior = formatLaunchProfileBehavior(this.currentLaunchProfile);
      info.nextUnsafeLaunch = this.currentLaunchProfile.unsafe;
    }

    if (this.sessionTokens.input > 0 || this.sessionTokens.cached > 0 || this.sessionTokens.output > 0) {
      info.sessionTokens = { ...this.sessionTokens };
    }

    return info;
  }

  isProcessing(): boolean {
    return this.abortController !== null;
  }

  hasActiveThread(): boolean {
    return this.thread !== null;
  }

  getCurrentWorkspace(): string {
    return this.currentWorkspace;
  }

  async prompt(input: CodexPromptInput, callbacks: CodexSessionCallbacks): Promise<void> {
    syncClaudeSkillsIntoCodexHome();
    if (!this.thread) {
      throw new Error("Codex thread is not initialized");
    }

    if (this.abortController) {
      throw new Error("A Codex turn is already in progress");
    }

    const controller = new AbortController();
    this.abortController = controller;
    let lastAgentText = "";

    // Track cumulative aggregated_output per command item to compute deltas.
    const lastCommandOutput = new Map<string, string>();

    try {
      const { events } = await this.thread.runStreamed(this.buildSdkInput(input), { signal: controller.signal });

      for await (const event of events) {
        this.handleThreadEvent(event);

        switch (event.type) {
          case "item.started":
          case "item.updated": {
            const item = event.item;
            if (item.type === "agent_message") {
              const delta = computeTextDelta(lastAgentText, item.text);
              if (delta) {
                lastAgentText = item.text;
                callbacks.onTextDelta(delta);
              } else {
                lastAgentText = item.text;
              }
            } else if (item.type === "command_execution") {
              if (event.type === "item.started") {
                // Record baseline so the first item.updated delta is computed correctly.
                lastCommandOutput.set(item.id, item.aggregated_output);
                callbacks.onToolStart(item.command, item.id);
              } else {
                // aggregated_output grows monotonically; pass only the new portion.
                const prev = lastCommandOutput.get(item.id) ?? "";
                const delta = computeTextDelta(prev, item.aggregated_output);
                lastCommandOutput.set(item.id, item.aggregated_output);
                if (delta) {
                  callbacks.onToolUpdate(item.id, delta);
                }
              }
            } else if (item.type === "web_search") {
              if (event.type === "item.started") {
                const label = truncate(item.query, 60);
                callbacks.onToolStart(`🔍 ${label}`, item.id);
                callbacks.onToolUpdate(item.id, item.query);
              }
            } else if (item.type === "todo_list") {
              callbacks.onTodoUpdate?.(item.items);
            }
            break;
          }
          case "item.completed": {
            const item = event.item;
            if (item.type === "agent_message") {
              const delta = computeTextDelta(lastAgentText, item.text);
              if (delta) {
                callbacks.onTextDelta(delta);
              }
              lastAgentText = item.text;
            } else if (item.type === "command_execution") {
              // Pass any output that arrived only in the completion event (e.g. fast
              // commands that never fired item.updated).
              const prev = lastCommandOutput.get(item.id) ?? "";
              const delta = computeTextDelta(prev, item.aggregated_output);
              if (delta) {
                callbacks.onToolUpdate(item.id, delta);
              }
              callbacks.onToolEnd(item.id, item.status === "failed");
            } else if (item.type === "file_change") {
              const toolId = item.id;
              const summary = item.changes.map((change) => `${change.kind} ${change.path}`).join(", ");
              callbacks.onToolStart("file_change", toolId);
              callbacks.onToolUpdate(toolId, summary);
              callbacks.onToolEnd(toolId, item.status === "failed");
            } else if (item.type === "mcp_tool_call") {
              callbacks.onToolStart(`mcp:${item.server}/${item.tool}`, item.id);
              if (item.error) {
                callbacks.onToolUpdate(item.id, item.error.message);
              }
              callbacks.onToolEnd(item.id, item.status === "failed");
            } else if (item.type === "web_search") {
              callbacks.onToolEnd(item.id, false);
            } else if (item.type === "error") {
              callbacks.onToolStart("⚠️ error", item.id);
              callbacks.onToolUpdate(item.id, item.message);
              callbacks.onToolEnd(item.id, true);
            } else if (item.type === "todo_list") {
              callbacks.onTodoUpdate?.(item.items);
            }
            break;
          }
          case "turn.completed": {
            // Accumulate and deliver usage BEFORE onAgentEnd so that
            // finalizeResponse() can read lastTurnUsage when building the
            // final message text.
            const u = event.usage;
            this.sessionTokens.input += u.input_tokens;
            this.sessionTokens.cached += u.cached_input_tokens;
            this.sessionTokens.output += u.output_tokens;
            callbacks.onTurnComplete?.({
              inputTokens: u.input_tokens,
              cachedInputTokens: u.cached_input_tokens,
              outputTokens: u.output_tokens,
            });
            callbacks.onAgentEnd();
            break;
          }
          case "turn.failed":
            throw new Error(event.error.message);
          case "error":
            throw new Error(event.message);
          default:
            break;
        }
      }
    } finally {
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }

  async abort(): Promise<void> {
    this.abortController?.abort();
  }

  prepareNewThread(workspace?: string, model?: string): CodexSessionInfo {
    this.ensureIdle("prepare a new thread");
    this.thread = null;
    this.currentThreadId = null;
    this.activeThreadLaunchProfile = null;
    this.currentWorkspace = workspace ?? this.currentWorkspace;
    if (model) {
      this.applyModel(model);
    }
    this.resetSessionTokens();
    return this.getInfo();
  }

  async newThread(workspace?: string, model?: string): Promise<CodexSessionInfo> {
    this.ensureIdle("start a new thread");

    const effectiveWorkspace = workspace ?? this.currentWorkspace;
    const effectiveModel = model ?? this.currentModel;
    // Applied before the client is used, so a vendor model starts its thread on the
    // vendor endpoint rather than on the previous one.
    this.applyModel(effectiveModel);
    this.thread = this.getCodex().startThread(this.buildThreadOptions(effectiveWorkspace, effectiveModel));
    this.resetSessionTokens();
    this.activeThreadLaunchProfile = this.currentLaunchProfile;
    this.currentWorkspace = effectiveWorkspace;
    this.currentThreadId = this.thread.id ?? null;
    return this.getInfo();
  }

  async resumeThread(threadId: string): Promise<CodexSessionInfo> {
    this.ensureIdle("resume a thread");

    this.thread = this.getCodex().resumeThread(
      threadId,
      this.buildThreadOptions(this.currentWorkspace, this.currentModel),
    );
    this.resetSessionTokens();
    this.activeThreadLaunchProfile = this.currentLaunchProfile;
    this.currentThreadId = threadId;
    return this.getInfo();
  }

  async switchSession(threadId: string): Promise<CodexSessionInfo> {
    this.ensureIdle("switch session");

    const record = this.resolveThread(threadId);
    const resolvedThreadId = record?.id ?? threadId;
    const workspace = record?.cwd ?? this.currentWorkspace;
    const model = record?.model || undefined;

    // A stored thread can carry a vendor model, so the endpoint has to follow the
    // thread rather than stay on whatever the session was last using.
    if (model) {
      this.applyModel(model);
    }
    this.thread = this.getCodex().resumeThread(resolvedThreadId, this.buildThreadOptions(workspace, model));
    this.resetSessionTokens();
    this.activeThreadLaunchProfile = this.currentLaunchProfile;
    this.currentWorkspace = workspace;
    this.currentThreadId = resolvedThreadId;
    return this.getInfo();
  }

  listAllSessions(limit?: number): CodexThreadRecord[] {
    return listThreads(limit ?? 20);
  }

  listWorkspaces(): string[] {
    return uniqueWorkspaces([this.currentWorkspace, this.config.workspace, ...listWorkspaces()]);
  }

  listModels(): CodexModelRecord[] {
    return listModels();
  }

  refreshModels(): Promise<CodexModelRecord[]> {
    return readCodexAppServerModels(this.config);
  }

  setModel(slug: string): string {
    this.ensureIdle("change model");
    this.applyModel(slug);
    if (this.currentThreadId) {
      this.thread = this.getCodex().resumeThread(
        this.currentThreadId,
        this.buildThreadOptions(this.currentWorkspace, this.currentModel),
      );
    }
    return slug;
  }

  async runText(input: CodexPromptInput): Promise<string> {
    syncClaudeSkillsIntoCodexHome();
    if (!this.thread) {
      throw new Error("Codex thread is not initialized");
    }

    if (this.abortController) {
      throw new Error("A Codex turn is already in progress");
    }

    const controller = new AbortController();
    this.abortController = controller;
    try {
      const result = await this.thread.run(this.buildSdkInput(input), { signal: controller.signal });
      if (result.usage) {
        this.sessionTokens.input += result.usage.input_tokens;
        this.sessionTokens.cached += result.usage.cached_input_tokens;
        this.sessionTokens.output += result.usage.output_tokens;
      }
      return result.finalResponse;
    } finally {
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }

  setReasoningEffort(effort: CodexReasoningEffort): void {
    this.ensureIdle("change reasoning effort");
    this.currentReasoningEffort = effort;
    if (this.currentThreadId) {
      this.thread = this.getCodex().resumeThread(
        this.currentThreadId,
        this.buildThreadOptions(this.currentWorkspace, this.currentModel),
      );
    }
  }

  setLaunchProfile(profileId: string): CodexLaunchProfile {
    this.currentLaunchProfile = getLaunchProfile(this.config, profileId);
    this.resetCodexClient();
    return this.currentLaunchProfile;
  }

  /** Rebuild the Codex client so config overrides (e.g. the /mcp toggle) apply from the next turn. */
  resetBackendClient(): void {
    this.ensureIdle("apply the MCP toggle");
    this.resetCodexClient();
    if (this.currentThreadId) {
      this.thread = this.getCodex().resumeThread(
        this.currentThreadId,
        this.buildThreadOptions(this.currentWorkspace, this.currentModel),
      );
    }
  }

  getSelectedLaunchProfile(): CodexLaunchProfile {
    return this.currentLaunchProfile;
  }

  handback(): { threadId: string | null; workspace: string } {
    const info = { threadId: this.currentThreadId, workspace: this.currentWorkspace };
    this.abortController?.abort();
    this.abortController = null;
    this.thread = null;
    this.currentThreadId = null;
    this.activeThreadLaunchProfile = null;
    return info;
  }

  dispose(): void {
    this.abortController?.abort();
    this.abortController = null;
    this.thread = null;
    this.currentThreadId = null;
    this.activeThreadLaunchProfile = null;
  }

  private buildSdkInput(input: CodexPromptInput): Input {
    if (typeof input === "string") {
      return input;
    }

    const parts: UserInput[] = [];
    const textParts: string[] = [];

    // User text first: Codex titles threads from the start of the first message,
    // so the staged-file/output instructions must not lead the prompt.
    if (input.text) {
      textParts.push(input.text);
    }
    if (input.stagedFileInstructions) {
      textParts.push(input.stagedFileInstructions);
    }
    if (textParts.length > 0) {
      parts.push({ type: "text", text: textParts.join("\n\n") });
    }

    for (const imagePath of input.imagePaths ?? []) {
      parts.push({ type: "local_image", path: imagePath });
    }

    if (parts.length === 0) {
      return "";
    }
    if (parts.length === 1 && parts[0]?.type === "text") {
      return parts[0].text;
    }
    return parts;
  }

  private buildThreadOptions(workspace: string, model?: string): {
    model?: string;
    sandboxMode: SandboxMode;
    workingDirectory: string;
    approvalPolicy: ApprovalMode;
    skipGitRepoCheck: true;
    modelReasoningEffort?: ModelReasoningEffort;
  } {
    const effectiveModel = model ?? this.currentModel ?? this.config.codexModel;
    const options = {
      model: effectiveModel,
      sandboxMode: this.currentLaunchProfile.sandboxMode,
      workingDirectory: workspace,
      approvalPolicy: this.currentLaunchProfile.approvalPolicy,
      skipGitRepoCheck: true as const,
    };

    if (this.currentReasoningEffort) {
      return {
        ...options,
        // The installed SDK's declaration can lag the CLI model catalog. The CLI
        // accepts newer catalog-advertised levels such as max and ultra.
        modelReasoningEffort: this.currentReasoningEffort as ModelReasoningEffort,
      };
    }

    return options;
  }

  private ensureIdle(action: string): void {
    if (this.abortController) {
      throw new Error(`Cannot ${action} while a turn is in progress`);
    }
  }

  private resetSessionTokens(): void {
    this.sessionTokens = { input: 0, cached: 0, output: 0 };
  }

  private resolveThread(threadIdOrPrefix: string): CodexThreadRecord | null {
    const value = threadIdOrPrefix.trim();
    if (value.toLowerCase() === "latest") {
      return listThreads(1)[0] ?? null;
    }
    if (/^(?:previous|prev)$/i.test(value)) {
      return listThreads(10).find((thread) => thread.id !== this.currentThreadId) ?? null;
    }

    return getThread(value) ?? getThreadByPrefix(value);
  }

  private handleThreadEvent(event: ThreadEvent): void {
    if (event.type === "thread.started") {
      this.currentThreadId = event.thread_id;
    }
  }

  private getCodex(): Codex {
    if (!this.codex) {
      this.resetCodexClient();
    }

    return this.codex!;
  }

  /**
   * Point the session at a model, and at the vendor endpoint that serves it.
   * Rebuilding the client is what actually moves the endpoint: the Codex SDK reads
   * its config and env once, when the client is constructed.
   */
  private applyModel(slug: string | undefined): void {
    const previousVendorId = this.currentVendor?.vendor.id ?? null;
    this.currentModel = slug;
    this.currentVendor = slug ? resolveVendorModel(slug) : null;
    if ((this.currentVendor?.vendor.id ?? null) !== previousVendorId) {
      this.resetCodexClient();
    }
  }

  private resetCodexClient(): void {
    const vendor = this.currentVendor;
    this.codex = new Codex({
      apiKey: this.config.codexApiKey,
      config: {
        approval_policy: this.currentLaunchProfile.approvalPolicy,
        ...buildCodexMcpOverrideConfig(),
        ...(vendor ? buildVendorCodexConfig(vendor) : {}),
      },
      env: {
        ...buildCodexEnv(this.config.codexApiKey),
        ...(vendor ? buildVendorCodexEnv(vendor, { workspace: this.config.workspace }) : {}),
      },
    });
  }
}

function getLaunchProfile(config: TeleCodeConfig, profileId: string): CodexLaunchProfile {
  const profile = findLaunchProfile(config.launchProfiles, profileId);
  if (!profile) {
    throw new Error(`Unknown launch profile: ${profileId}`);
  }
  return profile;
}

function buildCodexEnv(apiKey?: string): Record<string, string> {
  const env: Record<string, string> = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }

  if (apiKey) {
    env.CODEX_API_KEY = apiKey;
  }

  return env;
}

function uniqueWorkspaces(workspaces: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const workspace of workspaces) {
    const trimmed = workspace.trim();
    if (!trimmed) {
      continue;
    }

    const key = process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    result.push(trimmed);
  }

  return result;
}

function computeTextDelta(previousText: string, nextText: string): string {
  return nextText.startsWith(previousText) ? nextText.slice(previousText.length) : nextText;
}

function truncate(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}
