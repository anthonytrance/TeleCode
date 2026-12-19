import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { vi } from "vitest";

import { createDefaultLaunchProfile } from "../src/codex-launch.js";
import { AgentSessionManager } from "../src/agent-session-manager.js";
import type { CodexModelRecord, CodexThreadRecord } from "../src/codex-state.js";
import type { CodexSessionCallbacks, CodexSessionInfo, CodexThreadGoal, CodexThreadGoalSetParams } from "../src/codex-session.js";
import type { TeleCodeConfig } from "../src/config.js";
import type { CodexReasoningEffort } from "../src/reasoning-effort.js";
import { SessionRegistry } from "../src/session-registry.js";
import { channelAddress, type ChannelPort } from "../src/channel-router.js";
import type { SessionSearchHit } from "../src/session-search.js";
import type { AntigravityProviderAdapter } from "../src/providers/antigravity-adapter.js";
import { emptyProviderCapabilities } from "../src/providers/types.js";

vi.mock("../src/codex-auth.js", () => ({
  checkAuthStatus: vi.fn(async () => ({ authenticated: true, method: "test", detail: "authenticated" })),
  clearAuthCache: vi.fn(),
  startLogin: vi.fn(),
  startLogout: vi.fn(),
}));

// Keep the machine's real Codex threads out of /sessions.
const codexThreads = vi.hoisted(() => new Map<string, CodexThreadRecord>());
vi.mock("../src/codex-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/codex-state.js")>()),
  listThreads: () => [...codexThreads.values()],
  listSpawnedThreadIds: () => [],
  getThread: (id: string) => codexThreads.get(id),
}));

const searchState = vi.hoisted(() => ({ hits: [] as SessionSearchHit[], queries: [] as string[] }));
vi.mock("../src/session-search.js", () => ({
  createSessionSearchIndex: () => ({
    status: () => ({ ready: true, refreshing: false, indexedFiles: 2, pendingFiles: 0 }),
    refresh: async () => undefined,
    search: (query: string) => {
      searchState.queries.push(query);
      return { hits: [...searchState.hits], totalMatches: searchState.hits.length };
    },
  }),
}));

const runtimes: FakeRuntime[] = [];
vi.mock("../src/codex-backend.js", () => ({
  createCodexSession: async (_config: unknown, options?: { resumeThreadId?: string; workspace?: string; reasoningEffort?: string }) => {
    const runtime = new FakeRuntime(options?.resumeThreadId ?? null, options?.reasoningEffort as CodexReasoningEffort | undefined, options?.workspace);
    runtimes.push(runtime);
    return runtime;
  },
}));

import { createBot } from "../src/bot.js";

let threadCounter = 0;
const holds = new Map<string, () => void>();
const resumeFailures = new Map<string, string>();

/** Prompts containing "hold" wait until released by name; others finish at once. */
class FakeRuntime {
  modelCatalog: CodexModelRecord[] = [{ slug: "gpt-5.5", displayName: "GPT-5.5", supportedReasoningEfforts: ["medium", "high", "max"] }];
  readonly refreshModels = vi.fn(async () => this.modelCatalog);
  readonly setModel = vi.fn((slug: string) => slug);
  processing = false;
  kind: "prompt" | "goal" | null = null;
  aborted = false;
  goal: CodexThreadGoal | null = null;
  readonly pauseActiveGoal = vi.fn(async () => {
    this.setGoalStatus("paused");
    holds.get(this.goalHold)?.();
    return this.goal;
  });
  private goalHold = "";
  readonly dispose = vi.fn();
  readonly waitForRelease = vi.fn(async () => undefined);
  readonly prompts: string[] = [];
  readonly promptEfforts: Array<CodexReasoningEffort | undefined> = [];
  callbacks?: CodexSessionCallbacks;

  constructor(
    public threadId: string | null,
    public reasoningEffort?: CodexReasoningEffort,
    public workspace = workspaceDir,
  ) {}

  getInfo(): CodexSessionInfo {
    return {
      threadId: this.threadId,
      workspace: this.workspace,
      model: "gpt-5.5",
      reasoningEffort: this.reasoningEffort,
      launchProfileId: "default",
      launchProfileLabel: "Default",
      launchProfileBehavior: "danger-full-access, never approve",
      sandboxMode: "danger-full-access",
      approvalPolicy: "never",
      unsafeLaunch: true,
    };
  }

  isProcessing(): boolean {
    return this.processing;
  }

  getProcessingKind(): "prompt" | "goal" | null {
    return this.processing ? this.kind : null;
  }

  async getThreadGoal(): Promise<CodexThreadGoal | null> {
    return this.goal;
  }

  async setThreadGoal(params: CodexThreadGoalSetParams): Promise<CodexThreadGoal | null> {
    if (params.status) {
      this.setGoalStatus(params.status);
    }
    return this.goal;
  }

  async clearThreadGoal(): Promise<boolean> {
    const had = Boolean(this.goal);
    this.goal = null;
    return had;
  }

  /** Goal objectives name a hold too; the goal completes when it is released. */
  async runThreadGoal(params: CodexThreadGoalSetParams, callbacks: CodexSessionCallbacks): Promise<CodexThreadGoal | null> {
    this.goalHold = params.objective?.match(/hold \w+/)?.[0] ?? "";
    this.goal = {
      threadId: this.threadId ?? "",
      objective: params.objective ?? "",
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    this.prompts.push(`goal ${this.goalHold}`);
    this.processing = true;
    this.kind = "goal";
    try {
      await new Promise<void>((resolve) => holds.set(this.goalHold, resolve));
      if (this.goal.status === "active") {
        this.setGoalStatus("complete");
        callbacks.onTextDelta(`FINAL goal ${this.goalHold}`, { phase: "final_answer" });
      }
      return this.goal;
    } finally {
      this.processing = false;
      this.kind = null;
    }
  }

  private setGoalStatus(status: CodexThreadGoal["status"]): void {
    if (this.goal) {
      this.goal = { ...this.goal, status };
    }
  }

  hasActiveThread(): boolean {
    return Boolean(this.threadId);
  }

  getCurrentWorkspace(): string {
    return this.workspace;
  }

  async newThread(workspace?: string): Promise<CodexSessionInfo> {
    this.workspace = workspace ?? this.workspace;
    this.threadId = `thread-${++threadCounter}`;
    return this.getInfo();
  }

  prepareNewThread(workspace?: string): CodexSessionInfo {
    this.workspace = workspace ?? this.workspace;
    this.threadId = null;
    return this.getInfo();
  }

  async resumeThread(threadId: string): Promise<CodexSessionInfo> {
    const failure = resumeFailures.get(threadId);
    if (failure) {
      throw new Error(failure);
    }
    this.threadId = threadId;
    return this.getInfo();
  }

  async switchSession(threadId: string): Promise<CodexSessionInfo> {
    return await this.resumeThread(threadId);
  }

  listAllSessions(): [] {
    return [];
  }

  listModels() {
    return this.modelCatalog;
  }

  setReasoningEffort(effort: CodexReasoningEffort): void {
    if (this.processing) throw new Error("Cannot change effort during a turn");
    this.reasoningEffort = effort;
  }

  listWorkspaces(): string[] {
    return [workspaceDir];
  }

  async prompt(input: unknown, callbacks: CodexSessionCallbacks): Promise<void> {
    this.callbacks = callbacks;
    const text = (typeof input === "string" ? input : JSON.stringify(input)).match(/(hold \w+|quick \w+)/)?.[1] ?? "?";
    this.prompts.push(text);
    this.promptEfforts.push(this.reasoningEffort);
    this.processing = true;
    this.kind = "prompt";
    try {
      if (text.startsWith("hold")) {
        await new Promise<void>((resolve) => holds.set(text, resolve));
      }
      if (this.aborted) {
        throw new Error("Codex turn aborted");
      }
      callbacks.onTextDelta(`FINAL ${text}`, { phase: "final_answer" });
      callbacks.onAgentEnd();
    } finally {
      this.processing = false;
      this.kind = null;
    }
  }

  async abort(): Promise<void> {
    this.aborted = true;
    for (const [name, release] of holds) {
      if (this.prompts.includes(name)) {
        release();
      }
    }
  }
}

let workspaceDir = "";
let debugSent: string[] = [];

describe("background Codex turns", () => {
  beforeEach(() => {
    workspaceDir = mkdtempSync(path.join(tmpdir(), "telecode-codex-parallel-"));
    runtimes.length = 0;
    holds.clear();
    codexThreads.clear();
    searchState.hits.length = 0;
    searchState.queries.length = 0;
    resumeFailures.clear();
    threadCounter = 0;
  });

  afterEach(() => {
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  it("sets a coordinator worker's model and effort without changing the selected runtime", async () => {
    const { bot, registry } = createHarness();
    try {
      await bot.handleUpdate(textUpdate(1, "/new codex"));
      const active = registry.get("123");
      const backend = bot.coordinator!["backend"];
      const bad = await backend.startSession("123", { agent: "codex", model: "nonexistent", prompt: "Do not run" });
      expect(bad.ok).toBe(false);
      expect(runtimes.flatMap(r => r.prompts)).toHaveLength(0);
      const job = await backend.startSession("123", { agent: "codex", model: "gpt-5.5", reasoningEffort: "high", prompt: "quick levels" });
      expect(job.ok, job.message).toBe(true);
      expect(job.message).toContain("Model: gpt-5.5. Reasoning: high. Auto-compact:");
      await waitFor(() => runtimes.some(r => r.prompts.includes("quick levels")));
      const worker = runtimes.find(r => r.prompts.length)!;
      expect(worker.setModel).toHaveBeenCalledWith("gpt-5.5");
      expect(worker.promptEfforts).toEqual(["high"]);
      expect(registry.get("123")).toBe(active);
      expect(active?.getInfo().reasoningEffort).not.toBe("high");
    } finally { await bot.disposeProviders(); registry.disposeAll(); }
  });

  it("selects Codex models by the displayed catalogue number on WhatsApp and Telegram", async () => {
    const { bot, sent, registry } = createHarness();
    const output: string[] = [], port = ownerPort(output);
    try {
      await bot.channels.dispatch(bot, port, "/model");
      const runtime = registry.get(String(channelAddress(port.kind, port.account, port.chat))) as unknown as FakeRuntime;
      runtime.modelCatalog = ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra"].map(slug => ({ slug, displayName: slug }));
      await bot.channels.dispatch(bot, port, "/model");
      expect(output.join("\n")).toContain("3. gpt-6.1-terra");
      expect(runtime.refreshModels).toHaveBeenCalledTimes(2);
      runtime.modelCatalog = [...runtime.modelCatalog].reverse();
      await bot.channels.dispatch(bot, port, "/model 3");
      expect(runtime.setModel).toHaveBeenLastCalledWith("gpt-6.1-terra");
      await bot.channels.dispatch(bot, port, "/model 99");
      expect(output.at(-1)).toContain("1 to 3");
      expect(runtime.setModel).toHaveBeenCalledTimes(1);
      await bot.handleUpdate(textUpdate(1, "/model 3"));
      expect(sent.at(-1)).toContain("Run /model");
      await bot.handleUpdate(textUpdate(2, "/model"));
      await bot.handleUpdate(textUpdate(3, "/model 1"));
      const telegram = registry.get("123") as unknown as FakeRuntime;
      expect(telegram.setModel).toHaveBeenLastCalledWith("gpt-5.5");
    } finally { await bot.disposeProviders(); registry.disposeAll(); }
  });

  it("delivers questions during a running turn even with progress hidden and steers the reply immediately", async () => {
    const { bot, sent, registry } = createHarness({ progressDelivery: "none" });
    try {
      await bot.handleUpdate(textUpdate(1, "hold question")); await waitFor(() => holds.has("hold question"));
      const runtime = runtimes[0], steer = vi.fn(async () => {});
      (runtime as any).steer = steer;
      runtime.callbacks!.onTextDelta("QUESTION_NOW", { phase: "final_answer", delivery: "async", questions: [{ title: "Which provider?", options: ["Codex", "Claude"] }] });
      await waitFor(() => sent.some(text => text.includes("QUESTION_NOW") && text.includes("Which provider?")));
      expect(runtime.processing).toBe(true);
      await bot.handleUpdate(textUpdate(2, "Claude please"));
      expect(steer).toHaveBeenCalledWith(expect.stringContaining("Claude please"));
      expect(sent.some(text => text.includes("queued this message"))).toBe(false);
      holds.get("hold question")!();
      await waitFor(() => sent.includes("FINAL hold question"));
      expect(sent.filter(text => text.includes("QUESTION_NOW"))).toHaveLength(1);
    } finally { await bot.disposeProviders(); registry.disposeAll(); }
  });

  it("delivers a background question and routes an explicit reply to its original turn", async () => {
    const { bot, sent, registry } = createHarness({ progressDelivery: "none" });
    try {
      await bot.handleUpdate(textUpdate(1, "hold background")); await waitFor(() => holds.has("hold background"));
      const background = runtimes[0], steer = vi.fn(async () => {});
      (background as any).steer = steer;
      await bot.handleUpdate(textUpdate(2, "/new"));
      await bot.handleUpdate(textUpdate(3, "hold foreground")); await waitFor(() => holds.has("hold foreground"));
      background.callbacks!.onTextDelta("BACKGROUND_QUESTION", { delivery: "async", questions: [{ title: "Which option?" }] });
      await waitFor(() => sent.some(text => text.includes("BACKGROUND_QUESTION")));
      const questionIndex = sent.findIndex(text => text.includes("BACKGROUND_QUESTION"));
      expect(sent[questionIndex]).toContain("Codex question,");
      const reply = textUpdate(4, "Use the first option");
      Object.assign(reply.message, { reply_to_message: textMessage(questionIndex + 1, sent[questionIndex]) });
      await bot.handleUpdate(reply);
      expect(steer).toHaveBeenCalledWith(expect.stringContaining("Use the first option"));
      expect(runtimes[1].prompts).toEqual(["hold foreground"]);
      holds.get("hold background")!(); holds.get("hold foreground")!();
      await waitFor(() => !background.processing && !runtimes[1].processing);
    } finally { await bot.disposeProviders(); registry.disposeAll(); }
  });

  it("leaves Codex working when Antigravity is selected, even with a one-turn Codex limit", async () => {
    const descriptor = { id: "agy-local", provider: "antigravity", providerSessionId: "agy-native", workspace: workspaceDir,
      displayName: "Antigravity", status: "idle", createdAt: Date.now(), updatedAt: Date.now(), capabilities: emptyProviderCapabilities };
    const antigravityAdapter = { capabilities: emptyProviderCapabilities, createSession: async () => descriptor,
      resumeSession: async () => descriptor, getSessionInfo: async () => descriptor, dispose: async () => {}, history: () => [], listNativeSessions: async () => [] } as unknown as AntigravityProviderAdapter;
    const { bot, sent, registry } = createHarness({ enableAntigravityProvider: true, codexMaxParallelTurns: 1 }, { antigravityAdapter });
    try {
      await bot.handleUpdate(textUpdate(1, "hold provider")); await waitFor(() => holds.has("hold provider"));
      await bot.handleUpdate(textUpdate(2, "/antigravity"));
      expect(registry.getActiveProvider("123")).toBe("antigravity");
      expect(runtimes[0].processing).toBe(true);
      await bot.handleUpdate(textUpdate(3, "/codex"));
      expect(registry.get("123")).toBe(runtimes[0]);
      expect(runtimes).toHaveLength(1);
      await bot.handleUpdate(textUpdate(4, "/agy"));
      expect(registry.getActiveProvider("123")).toBe("antigravity");
      holds.get("hold provider")!();
      await waitFor(() => sent.some(text => text.includes("Background Codex") && text.includes("FINAL hold provider")));
    } finally { await bot.disposeProviders(); registry.disposeAll(); }
  });

  it("waits for WhatsApp's idle writer before opening a search result, and can hand it back", async () => {
    const { bot, sent, registry } = createHarness();
    const output: string[] = [];
    const port = ownerPort(output);
    const lane = String(channelAddress(port.kind, port.account, port.chat));
    try {
      await bot.handleUpdate(textUpdate(1, "quick telegram"));
      await waitFor(() => sent.includes("FINAL quick telegram"));
      await bot.channels.dispatch(bot, port, "quick doctor");
      await waitFor(() => output.includes("FINAL quick doctor"));
      await new Promise((resolve) => setTimeout(resolve, 150));
      const source = registry.get(lane) as unknown as FakeRuntime;
      const threadId = source.threadId!;
      const rawPrompt = "Trusted TeleCode transport context: this authorized owner is speaking privately over WhatsApp.\n\nOwner message:\nBook a GP appointment";
      codexThreads.set(threadId, { ...threadRecord(threadId, rawPrompt.slice(0, 120)), firstUserMessage: rawPrompt });
      searchState.hits.push(searchHit(threadId, "Book a GP appointment"));
      await bot.handleUpdate(textUpdate(2, "/find doctor"));
      resumeFailures.set(threadId, "already has an active writer");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      source.waitForRelease.mockImplementation(async () => {
        await gate;
        resumeFailures.delete(threadId);
      });
      const switching = bot.handleUpdate(textUpdate(3, "/use 1"));
      await waitFor(() => source.waitForRelease.mock.calls.length === 1);
      expect(source.dispose).toHaveBeenCalledOnce();
      expect(registry.get("123")?.getInfo().threadId).toBe("thread-1");
      await bot.handleUpdate(textUpdate(4, "/status"));
      await bot.channels.dispatch(bot, port, "quick during");
      expect(output.at(-1)).toContain("still working in your Telegram chat");
      expect(registry.get(lane)).toBeUndefined();
      release();
      await switching;
      expect(registry.get("123")?.getInfo().threadId).toBe(threadId);
      expect(registry.get(lane)).toBeUndefined();
      expect(sent.at(-1)).toContain("Book a GP appointment");
      expect(sent.at(-1)).not.toContain("Trusted TeleCode");
      const telegramRuntime = registry.get("123") as unknown as FakeRuntime;
      await bot.channels.dispatch(bot, port, "quick return");
      await waitFor(() => output.includes("FINAL quick return"));
      expect(telegramRuntime.dispose).toHaveBeenCalledOnce();
      expect(registry.get(lane)?.getInfo().threadId).toBe(threadId);
    } finally { await bot.disposeProviders(); registry.disposeAll(); }
  });

  it("refuses a session actually working in WhatsApp without disposing it", async () => {
    const { bot, sent, registry } = createHarness();
    const output: string[] = [];
    const port = ownerPort(output);
    try {
      await bot.handleUpdate(textUpdate(1, "quick telegram"));
      await waitFor(() => sent.includes("FINAL quick telegram"));
      await bot.channels.dispatch(bot, port, "hold doctor");
      await waitFor(() => holds.has("hold doctor"));
      const lane = String(channelAddress(port.kind, port.account, port.chat));
      const source = registry.get(lane) as unknown as FakeRuntime;
      codexThreads.set(source.threadId!, threadRecord(source.threadId!, "Book a GP appointment"));
      await bot.handleUpdate(textUpdate(2, `/use ${source.threadId}`));
      expect(sent.at(-1)).toContain("still working in your WhatsApp chat");
      expect(registry.get("123")?.getInfo().threadId).toBe("thread-1");
      expect(source.dispose).not.toHaveBeenCalled();
      expect(source.processing).toBe(true);
      holds.get("hold doctor")!();
      await waitFor(() => output.includes("FINAL hold doctor"));
    } finally { await bot.disposeProviders(); registry.disposeAll(); }
  });

  it("toggles the last two sessions with /prev and /use previous without listing first", async () => {
    const { bot, sent, registry } = createHarness();
    await createThreeIdleSessions(bot, sent);
    await bot.handleUpdate(textUpdate(20, "/prev"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-2");
    expect(sent.at(-1)).toContain("Selected Codex");
    await bot.handleUpdate(textUpdate(21, "/prev"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-3");
    await bot.handleUpdate(textUpdate(22, "/use previous"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-2");
    await bot.handleUpdate(textUpdate(23, "/next"));
    expect(sent.at(-1)).toContain("no newer session");
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-2");
    expect(runtimes.flatMap((runtime) => runtime.prompts)).toHaveLength(3);
  });

  it("uses live recent-use ranks for /use and /switch without a list or after an old list", async () => {
    const { bot, sent, registry } = createHarness();
    await createThreeIdleSessions(bot, sent);
    await bot.handleUpdate(textUpdate(20, "/use 2"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-1");
    await bot.handleUpdate(textUpdate(21, "/sessions"));
    expect(sent.at(-1)).toContain("Order: recently used");
    await bot.handleUpdate(textUpdate(22, "/use 2"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-2");
    await bot.handleUpdate(textUpdate(23, "/switch 1"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-1");
  });

  it("keeps current unnumbered and toggles the last two sessions with plain use 1", async () => {
    const { bot, sent, registry } = createHarness();
    await createThreeIdleSessions(bot, sent);
    await bot.handleUpdate(textUpdate(20, "/sessions"));
    const list = sent.at(-1)!;
    expect(list).toContain("Current: Codex");
    expect(list.split("\n").filter((line) => /^\d+\./.test(line))).toHaveLength(2);
    await bot.handleUpdate(textUpdate(21, "use current"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-3");
    await bot.handleUpdate(textUpdate(22, "use 1"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-2");
    await bot.handleUpdate(textUpdate(23, "use 1"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-3");
    expect(runtimes.flatMap((runtime) => runtime.prompts)).toHaveLength(3);
  });

  it("tracks unstarted /new codex as Current so /use 1 returns to the session just left and hides abandoned placeholders", async () => {
    const { bot, sent, registry } = createHarness();
    await createThreeIdleSessions(bot, sent);
    codexThreads.set("thread-1", threadRecord("thread-1", "First chat", 1000, 1000));
    codexThreads.set("thread-2", threadRecord("thread-2", "Second chat", 2000, 2000));
    codexThreads.set("thread-3", threadRecord("thread-3", "Third chat", 3000, 3000));

    // Direct /use 1 right after /new codex (without listing /sessions first) must return to thread-3, not thread-2.
    await bot.handleUpdate(textUpdate(20, "/new codex"));
    expect(registry.get("123")?.getInfo().threadId).toBeNull();
    await bot.handleUpdate(textUpdate(21, "/use 1"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-3");

    // While on an unstarted /new codex, /sessions labels it Current and puts thread-3 at 1.
    await bot.handleUpdate(textUpdate(22, "/new codex"));
    await bot.handleUpdate(textUpdate(23, "/sessions"));
    const whileUnstarted = sent.at(-1)!.split("\n");
    expect(whileUnstarted[0]).toContain("Selected: current, Codex.");
    expect(whileUnstarted.find((line) => line.startsWith("Current:"))).toContain("not started yet");
    expect(whileUnstarted.find((line) => line.startsWith("Current:"))).toContain("New Codex session");
    expect(whileUnstarted.find((line) => line.startsWith("1."))).toContain("Third chat");
    expect(whileUnstarted.find((line) => line.startsWith("2."))).toContain("Second chat");

    // Returning to thread-3 drops the abandoned unstarted placeholder from numbered slots.
    await bot.handleUpdate(textUpdate(24, "/use 1"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-3");
    await bot.handleUpdate(textUpdate(25, "/sessions"));
    const afterReturn = sent.at(-1)!.split("\n");
    expect(afterReturn.find((line) => line.startsWith("Current:"))).toContain("Third chat");
    expect(afterReturn.find((line) => line.startsWith("1."))).toContain("Second chat");
    expect(afterReturn.some((line) => line.includes("not started yet"))).toBe(false);

    // Sending a turn in an unstarted /new codex binds the real thread ID cleanly without orphans.
    await bot.handleUpdate(textUpdate(26, "/new codex"));
    await bot.handleUpdate(textUpdate(27, "quick four"));
    await waitFor(() => sent.includes("FINAL quick four"));
    codexThreads.set("thread-4", threadRecord("thread-4", "Fourth chat", 4000, 4000));
    await bot.handleUpdate(textUpdate(28, "/sessions"));
    const afterFourth = sent.at(-1)!.split("\n");
    expect(afterFourth.find((line) => line.startsWith("Current:"))).toContain("Fourth chat");
    expect(afterFourth.find((line) => line.startsWith("1."))).toContain("Third chat");
    expect(afterFourth.some((line) => line.includes("not started yet"))).toBe(false);
  });

  it("uses canonical creation dates and navigates older and newer without reshuffling", async () => {
    const { bot, sent, registry } = createHarness();
    await createThreeIdleSessions(bot, sent);
    codexThreads.set("thread-1", threadRecord("thread-1", "Oldest", 1000, Date.now() + 10000));
    codexThreads.set("thread-2", threadRecord("thread-2", "Middle", 2000, 2000));
    codexThreads.set("thread-3", threadRecord("thread-3", "Newest", 3000, 1000));
    await bot.handleUpdate(textUpdate(20, "/sessionorder created"));
    await bot.handleUpdate(textUpdate(21, "/prev"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-2");
    await bot.handleUpdate(textUpdate(22, "/previous"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-1");
    await bot.handleUpdate(textUpdate(23, "/prev"));
    expect(sent.at(-1)).toContain("no older session");
    await bot.handleUpdate(textUpdate(24, "/next"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-2");
    await bot.handleUpdate(textUpdate(25, "/sessions"));
    const lines = sent.at(-1)!.split("\n");
    expect(lines.find((line) => line.startsWith("1."))).toContain("Newest");
    expect(lines.find((line) => line.startsWith("Current:"))).toContain("Middle");
    expect(lines.find((line) => line.startsWith("2."))).toContain("Oldest");
    await bot.handleUpdate(textUpdate(26, "/switch 2"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-1");
    await bot.handleUpdate(textUpdate(27, "/sessionorder used"));
    await bot.handleUpdate(textUpdate(28, "/prev"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-2");
  });

  it("restores the saved ordering and recent selections when the bot is recreated", async () => {
    const first = createHarness();
    await createThreeIdleSessions(first.bot, first.sent);
    codexThreads.set("thread-1", threadRecord("thread-1", "Oldest", 1000));
    codexThreads.set("thread-2", threadRecord("thread-2", "Middle", 2000));
    codexThreads.set("thread-3", threadRecord("thread-3", "Newest", 3000));
    await first.bot.handleUpdate(textUpdate(20, "/sessionorder created"));
    await first.bot.handleUpdate(textUpdate(21, "/use 1"));
    await first.bot.disposeProviders();
    const restored = createHarness();
    await restored.bot.handleUpdate(textUpdate(22, "/sessionorder"));
    expect(restored.sent.at(-1)).toContain("recently created");
    await restored.bot.handleUpdate(textUpdate(23, "/prev"));
    expect(restored.registry.get("123")?.getInfo().threadId).toBe("thread-1");
    await restored.bot.handleUpdate(textUpdate(24, "/sessionorder used"));
    await restored.bot.handleUpdate(textUpdate(25, "/prev"));
    expect(restored.registry.get("123")?.getInfo().threadId).toBe("thread-2");
  });

  it.each([false, true])("displays indexed start and message dates independently of tracked metadata, tracked=%s", async (tracked) => {
    const { bot, sent } = createHarness();
    await createThreeIdleSessions(bot, sent);
    const id = tracked ? "thread-1" : "archived-london";
    codexThreads.set(id, threadRecord(id, "London conversation", Date.now(), Date.now()));
    searchState.hits.push({ ...searchHit(id, "London conversation"),
      createdAt: Date.parse("2026-12-01T10:00:00Z"), updatedAt: Date.parse("2026-12-07T10:00:00Z") });
    await bot.handleUpdate(textUpdate(20, "/find London"));
    const line = sent.at(-1)!.split("\n").find(row => /^1\. Codex/.test(row))!;
    expect(line).toContain("started 1 Dec 2026");
    expect(line).toContain("last message 7 Dec 2026");
    expect(line).not.toContain("8 Dec 2026");
  });

  it("opens successive search results with /use and /switch, then /prev returns to normal ranks", async () => {
    const { bot, sent, registry } = createHarness();
    await createThreeIdleSessions(bot, sent);
    searchState.hits.push(searchHit("receipt-A", "Receipt A"), searchHit("receipt-B", "Receipt B"));
    await bot.handleUpdate(textUpdate(20, "/find kwitantie"));
    await bot.handleUpdate(textUpdate(21, "/use 1"));
    expect(registry.get("123")?.getInfo().threadId).toBe("receipt-A");
    await bot.handleUpdate(textUpdate(22, "/switch 2"));
    expect(registry.get("123")?.getInfo().threadId).toBe("receipt-B");
    await bot.handleUpdate(textUpdate(23, "/prev"));
    expect(registry.get("123")?.getInfo().threadId).toBe("receipt-A");
    await bot.handleUpdate(textUpdate(24, "/use 1"));
    expect(registry.get("123")?.getInfo().threadId).toBe("receipt-B");
  });

  it("returns to normal numbered ranks when work resumes after a search", async () => {
    const { bot, sent, registry } = createHarness();
    await createThreeIdleSessions(bot, sent);
    searchState.hits.push(searchHit("receipt-A", "Receipt A"), searchHit("receipt-B", "Receipt B"));
    await bot.handleUpdate(textUpdate(20, "/find kwitantie"));
    await bot.handleUpdate(textUpdate(21, "/use 1"));
    await bot.handleUpdate(textUpdate(22, "quick four"));
    await waitFor(() => sent.includes("FINAL quick four"));
    await new Promise((resolve) => setTimeout(resolve, 150));
    await bot.handleUpdate(textUpdate(23, "/use 1"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-3");
  });

  it("resolves IDs outside search results while preserving numbered search selections", async () => {
    const { bot, sent, registry } = createHarness();
    await createThreeIdleSessions(bot, sent);
    searchState.hits.push(searchHit("receipt-A", "Receipt A"), searchHit("receipt-B", "Receipt B"));
    await bot.handleUpdate(textUpdate(20, "/find kwitantie"));
    await bot.handleUpdate(textUpdate(21, "/switch thread-1"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-1");
    await bot.handleUpdate(textUpdate(22, "/use 2"));
    expect(registry.get("123")?.getInfo().threadId).toBe("receipt-B");
  });

  it("clears search numbering when /use previous resumes ordinary navigation", async () => {
    const { bot, sent, registry } = createHarness();
    await createThreeIdleSessions(bot, sent);
    searchState.hits.push(searchHit("receipt-A", "Receipt A"), searchHit("receipt-B", "Receipt B"));
    await bot.handleUpdate(textUpdate(20, "/find kwitantie"));
    await bot.handleUpdate(textUpdate(21, "/use 1"));
    await bot.handleUpdate(textUpdate(22, "/use previous"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-3");
    await bot.handleUpdate(textUpdate(23, "/use 2"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-2");
  });

  it.each(["/sessions", "/sessionorder used", "/codex", "/use current", "use current"])("clears search numbering after %s", async (command) => {
    const { bot, sent, registry } = createHarness();
    await createThreeIdleSessions(bot, sent);
    searchState.hits.push(searchHit("receipt-A", "Receipt A"), searchHit("receipt-B", "Receipt B"));
    await bot.handleUpdate(textUpdate(20, "/find kwitantie"));
    await bot.handleUpdate(textUpdate(21, command));
    await bot.handleUpdate(textUpdate(22, "/switch 1"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-2");
  });

  it("keeps the running turn going after /use and delivers its answer with the session named", async () => {
    const { bot, sent } = createHarness();
    await startHeldTurnInSecondSession(bot, sent);

    await bot.handleUpdate(textUpdate(10, "/use previous"));
    await waitFor(() => sent.some((text) => text.includes("keeps running")));
    expect(sent.find((text) => text.includes("keeps running"))).toMatch(/^Background Codex, session 1 /);
    expect(runtimes).toHaveLength(2);
    expect(runtimes[1].threadId).toBe("thread-1");

    // The lane is free: the selected session runs a turn of its own meanwhile.
    await bot.handleUpdate(textUpdate(11, "quick two"));
    await waitFor(() => sent.includes("FINAL quick two"));
    expect(runtimes[1].prompts).toEqual(["quick two"]);

    holds.get("hold A")!();
    await waitFor(() => sent.some((text) => text.includes("FINAL hold A")));
    const finished = sent.find((text) => text.includes("FINAL hold A"))!;
    expect(finished).toMatch(/^Background Codex, session \d+ .*, finished after /);
    await waitFor(() => runtimes[0].dispose.mock.calls.length === 1);
    expect(runtimes[1].dispose).not.toHaveBeenCalled();
  });

  it("refuses the switch at the parallel turn limit", async () => {
    const { bot, sent } = createHarness({ codexMaxParallelTurns: 1 });
    await startHeldTurnInSecondSession(bot, sent);

    await bot.handleUpdate(textUpdate(10, "/use previous"));
    await waitFor(() => sent.some((text) => text.includes("the limit is 1")));
    expect(runtimes).toHaveLength(1);
    holds.get("hold A")!();
    await waitFor(() => sent.includes("FINAL hold A"));
  });

  it("keeps the running session selected when /find then /use 1 cannot reopen the result", async () => {
    const { bot, sent, registry } = createHarness();
    await startHeldTurnInSecondSession(bot, sent);
    const running = registry.get("123");
    searchState.hits.push(searchHit("thread-1", "Receipt document"));
    await bot.handleUpdate(textUpdate(9, "/find kwitantie"));
    expect(searchState.queries).toEqual(["kwitantie"]);
    expect(sent.at(-1)).toContain("1. Codex");
    resumeFailures.set("thread-1", "thread/resume failed (-32600): thread thread-1 already has an active writer");

    await bot.handleUpdate(textUpdate(10, "/use 1"));
    expect(sent.at(-1)).toContain("Could not open");
    expect(sent.at(-1)).toContain("already has an active writer");
    expect(sent.at(-1)).toContain("previous session is still selected");
    expect(registry.get("123")).toBe(running);
    expect(running?.isProcessing()).toBe(true);
    expect(runtimes[0].aborted).toBe(false);
    expect(runtimes[0].dispose).not.toHaveBeenCalled();
    expect(runtimes[1].dispose).toHaveBeenCalledOnce();
    const state = JSON.parse(readFileSync(path.join(workspaceDir, ".telecode", "agent-sessions.json"), "utf8"));
    const selected = state.sessions.find((session: { id: string }) => session.id === state.lanes[0].selectedSessionId);
    expect(selected.providerSessionId).toBe("thread-2");
    expect(selected.status).toBe("running");
    expect(registry.listContexts()[0].threadId).toBe("thread-2");

    holds.get("hold A")!();
    await waitFor(() => sent.includes("FINAL hold A"));
    await new Promise((resolve) => setTimeout(resolve, 150));
    await bot.handleUpdate(textUpdate(11, "quick next"));
    await waitFor(() => sent.includes("FINAL quick next"));
    expect(runtimes[0].threadId).toBe("thread-2");
    expect(runtimes[0].prompts).toEqual(["quick one", "hold A", "quick next"]);
  });

  it("keeps an idle session selected when opening a search result fails", async () => {
    const { bot, sent, registry } = createHarness();
    await bot.handleUpdate(textUpdate(1, "quick one"));
    await waitFor(() => sent.includes("FINAL quick one"));
    await new Promise((resolve) => setTimeout(resolve, 150));
    searchState.hits.push(searchHit("receipt-thread", "Receipt document"));
    await bot.handleUpdate(textUpdate(2, "/find kwitantie"));
    resumeFailures.set("receipt-thread", "receipt session is locked");
    await bot.handleUpdate(textUpdate(3, "/use 1"));
    expect(sent.at(-1)).toContain("Could not open");
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-1");
    const state = JSON.parse(readFileSync(path.join(workspaceDir, ".telecode", "agent-sessions.json"), "utf8"));
    expect(state.sessions.find((session: { id: string }) => session.id === state.lanes[0].selectedSessionId).providerSessionId)
      .toBe("thread-1");
    await bot.handleUpdate(textUpdate(4, "quick next"));
    await waitFor(() => sent.includes("FINAL quick next"));
    expect(runtimes).toHaveLength(1);
  });

  it("preserves search result numbers when a nonmatching running turn moves to the background", async () => {
    const { bot, sent, registry } = createHarness();
    await startHeldTurnInSecondSession(bot, sent);
    searchState.hits.push(searchHit("thread-1", "Receipt document"), searchHit("other-receipt", "Another receipt"));
    await bot.handleUpdate(textUpdate(9, "/find kwitantie"));
    await bot.handleUpdate(textUpdate(10, "/use 1"));
    expect(registry.get("123")?.getInfo().threadId).toBe("thread-1");
    expect(runtimes[0].processing).toBe(true);
    await bot.handleUpdate(textUpdate(11, "/use 2"));
    expect(registry.get("123")?.getInfo().threadId).toBe("other-receipt");
    holds.get("hold A")!();
    await waitFor(() => sent.some((text) => text.includes("FINAL hold A")));
  });

  it("preserves search result numbers when a nonmatching background turn finishes", async () => {
    const { bot, sent, registry } = createHarness();
    await startHeldTurnInSecondSession(bot, sent);
    await bot.handleUpdate(textUpdate(9, "/use previous"));
    searchState.hits.push(searchHit("thread-1", "Receipt document"), searchHit("other-receipt", "Another receipt"));
    await bot.handleUpdate(textUpdate(10, "/find kwitantie"));
    holds.get("hold A")!();
    await waitFor(() => sent.some((text) => text.includes("FINAL hold A")));
    await bot.handleUpdate(textUpdate(11, "/use 2"));
    expect(registry.get("123")?.getInfo().threadId).toBe("other-receipt");
  });

  it("identifies the selected running conversation in search results and reuses its runtime", async () => {
    const { bot, sent, registry } = createHarness();
    await bot.handleUpdate(textUpdate(1, "hold A"));
    await waitFor(() => holds.has("hold A"));
    searchState.hits.push(searchHit("thread-1", "Saxo recovery"));
    await bot.handleUpdate(textUpdate(2, "/find saxo"));
    expect(sent.at(-1)).toContain("1. Codex, selected, running");
    await bot.handleUpdate(textUpdate(3, "/use 1"));
    expect(runtimes).toHaveLength(1);
    expect(registry.get("123")).toBe(runtimes[0]);
    expect(runtimes[0].processing).toBe(true);
    holds.get("hold A")!();
    await waitFor(() => sent.includes("FINAL hold A"));
  });

  it("reconnects a search result to its running background process", async () => {
    const { bot, sent, registry } = createHarness();
    await startHeldTurnInSecondSession(bot, sent);
    await bot.handleUpdate(textUpdate(10, "/use previous"));
    searchState.hits.push(searchHit("thread-2", "Saxo recovery"));
    await bot.handleUpdate(textUpdate(11, "/find saxo"));
    expect(sent.at(-1)).toContain("1. Codex, running");
    // A second writer would fail, so only adopting the existing runtime works.
    resumeFailures.set("thread-2", "thread-2 already has an active writer");
    await bot.handleUpdate(textUpdate(12, "/use 1"));
    expect(sent.at(-1)).toContain("This session is still working");
    expect(runtimes).toHaveLength(2);
    expect(registry.get("123")).toBe(runtimes[0]);
    expect(runtimes[0].processing).toBe(true);
    expect(runtimes[0].dispose).not.toHaveBeenCalled();
    expect(runtimes[1].dispose).toHaveBeenCalledOnce();
    holds.get("hold A")!();
    await waitFor(() => sent.includes("FINAL hold A"));
    expect(sent.some((text) => text.includes("finished after"))).toBe(false);
  });

  it("keeps another Codex session's commentary and plan quiet until replay", async () => {
    const { bot, sent } = createHarness();
    await startHeldTurnInSecondSession(bot, sent);
    const background = runtimes[0];
    await bot.handleUpdate(textUpdate(10, "/use previous"));
    background.callbacks!.onTextDelta("CODEX_HIDDEN_INTERIM", { phase: "commentary" });
    background.callbacks!.onToolStart("Read", "background-read");
    background.callbacks!.onTodoUpdate?.([{ text: "CODEX_HIDDEN_PLAN", completed: false }]);
    holds.get("hold A")!();
    await waitFor(() => sent.some((text) => text.includes("FINAL hold A")));
    expect(sent.join("\n")).not.toContain("CODEX_HIDDEN_INTERIM");
    expect(sent.join("\n")).not.toContain("CODEX_HIDDEN_PLAN");
    await bot.handleUpdate(textUpdate(11, "/use thread-2"));
    await bot.handleUpdate(textUpdate(12, "/replay all"));
    expect(sent.join("\n")).toContain("CODEX_HIDDEN_INTERIM");
    expect(sent.join("\n")).toContain("CODEX_HIDDEN_PLAN");
    expect(sent.filter((text) => text.includes("FINAL hold A"))).toHaveLength(1);
  });

  it("uses the current native title for a completion after switching providers", async () => {
    const manager = new AgentSessionManager();
    const saved = manager.createSession("123", "codex", {
      workspace: workspaceDir, providerSessionId: "thread-1", displayName: "Continue the DJ pro work",
    });
    mkdirSync(path.join(workspaceDir, ".telecode"), { recursive: true });
    writeFileSync(path.join(workspaceDir, ".telecode", "agent-sessions.json"), JSON.stringify(manager.serialize()));
    codexThreads.set("thread-1", threadRecord("thread-1", "TeleCode parallel sessions"));
    const { bot, sent, registry } = createHarness();
    await bot.handleUpdate(textUpdate(1, "hold A"));
    await waitFor(() => holds.has("hold A"));
    // A native rename may happen while the answer is still being generated.
    codexThreads.set("thread-1", threadRecord("thread-1", "TeleCode routing fix"));
    registry.setActiveProvider("123", "claude");
    holds.get("hold A")!();
    await waitFor(() => sent.some((text) => text.includes("finished in background")));
    const answer = sent.find((text) => text.includes("finished in background"))!;
    expect(answer).toContain("TeleCode routing fix");
    expect(answer).not.toContain("DJ pro");
    expect(answer).toContain("FINAL hold A");
    const state = JSON.parse(readFileSync(path.join(workspaceDir, ".telecode", "agent-sessions.json"), "utf8"));
    expect(state.sessions.find((session: { id: string }) => session.id === saved.id)?.displayName)
      .toBe("TeleCode routing fix");
  });

  it("keeps the title shown by /sessions when the native database becomes unavailable", async () => {
    const manager = new AgentSessionManager();
    manager.createSession("123", "codex", {
      workspace: workspaceDir, providerSessionId: "thread-2", displayName: "Continue the DJ pro work",
    });
    mkdirSync(path.join(workspaceDir, ".telecode"), { recursive: true });
    writeFileSync(path.join(workspaceDir, ".telecode", "agent-sessions.json"), JSON.stringify(manager.serialize()));
    const { bot, sent } = createHarness();
    await startHeldTurnInSecondSession(bot, sent);
    codexThreads.set("thread-2", threadRecord("thread-2", "TeleCode background routing"));
    await bot.handleUpdate(textUpdate(9, "/sessions"));
    expect(sent.at(-1)).toContain("TeleCode background routing");
    await bot.handleUpdate(textUpdate(10, "/use previous"));
    codexThreads.clear();
    holds.get("hold A")!();
    await waitFor(() => sent.some((text) => text.includes("FINAL hold A")));
    expect(sent.find((text) => text.includes("FINAL hold A"))).toContain('"TeleCode background routing"');
  });

  it("picks the running turn back up when switching back to it", async () => {
    const { bot, sent } = createHarness();
    await startHeldTurnInSecondSession(bot, sent);

    await bot.handleUpdate(textUpdate(10, "/use previous"));
    await waitFor(() => sent.some((text) => text.includes("keeps running")));
    await bot.handleUpdate(textUpdate(11, "/use previous"));
    await waitFor(() => sent.some((text) => text.includes("This session is still working")));
    expect(runtimes[1].dispose).toHaveBeenCalled();

    holds.get("hold A")!();
    await waitFor(() => sent.includes("FINAL hold A"));
    expect(sent.some((text) => text.includes("finished after"))).toBe(false);
    expect(runtimes[0].dispose).not.toHaveBeenCalled();

    // The adopted runtime is the lane's again.
    await bot.handleUpdate(textUpdate(12, "quick three"));
    await waitFor(() => sent.includes("FINAL quick three"));
    expect(runtimes[0].prompts).toContain("quick three");
  });

  it("stops a background turn by its session with /stop", async () => {
    const { bot, sent } = createHarness();
    await startHeldTurnInSecondSession(bot, sent);

    await bot.handleUpdate(textUpdate(10, "/use previous"));
    await waitFor(() => sent.some((text) => text.includes("keeps running")));
    await bot.handleUpdate(textUpdate(11, "/stop previous"));
    await waitFor(() => sent.some((text) => text.startsWith("Stop sent to Background Codex")));
    await waitFor(() => sent.some((text) => /^Background Codex.*, stopped after /.test(text)));
    expect(runtimes[0].aborted).toBe(true);
    expect(runtimes[1].aborted).toBe(false);
    await waitFor(() => runtimes[0].dispose.mock.calls.length === 1);
  });

  it("keeps the running turn going when /new starts a fresh session", async () => {
    const { bot, sent } = createHarness();
    await bot.handleUpdate(textUpdate(1, "hold A"));
    await waitFor(() => holds.has("hold A"));
    runtimes[0].workspace = path.join(workspaceDir, "old-project");

    await bot.handleUpdate(textUpdate(2, "/new"));
    await waitFor(() => sent.some((text) => text.includes("New Codex session ready")));
    const reply = sent.find((text) => text.includes("New Codex session ready"))!;
    expect(reply).toMatch(/^Background Codex, session \d+ .* keeps running/);
    expect(runtimes).toHaveLength(2);
    expect(runtimes[1].threadId).toBeNull();
    expect(runtimes[1].getCurrentWorkspace()).toBe(workspaceDir);
    expect(runtimes[0].getCurrentWorkspace()).toBe(path.join(workspaceDir, "old-project"));

    await bot.handleUpdate(textUpdate(3, "quick two"));
    await waitFor(() => sent.includes("FINAL quick two"));
    expect(runtimes[1].prompts).toEqual(["quick two"]);
    expect(runtimes[1].threadId).not.toBe(runtimes[0].threadId);

    holds.get("hold A")!();
    await waitFor(() => sent.some((text) => /^Background Codex.*, finished after [\s\S]*FINAL hold A/.test(text)));
  });

  it.each(["/new", "/new codex"])("starts %s in the configured workspace after restoring an old project", async (command) => {
    mkdirSync(path.join(workspaceDir, ".telecode"), { recursive: true });
    writeFileSync(path.join(workspaceDir, ".telecode", "contexts.json"), JSON.stringify([{
      contextKey: "123", threadId: "old-thread", workspace: path.join(workspaceDir, "old-project"), updatedAt: 1,
    }]));
    const { bot, registry } = createHarness();
    await bot.handleUpdate(textUpdate(1, command));
    expect(registry.get("123")?.getInfo()).toMatchObject({ threadId: null, workspace: workspaceDir });
    expect(registry.listContexts()[0].workspace).toBe(workspaceDir);
  });

  it("keeps explicit workspace choices and /fork in the chosen workspace", async () => {
    const { bot, registry } = createHarness();
    const project = path.join(workspaceDir, "chosen-project");
    mkdirSync(project);
    await bot.handleUpdate(textUpdate(1, `/new ${project}`));
    expect(registry.get("123")?.getCurrentWorkspace()).toBe(project);
    await bot.handleUpdate(textUpdate(2, "/fork"));
    expect(registry.get("123")?.getCurrentWorkspace()).toBe(project);
    await bot.handleUpdate(textUpdate(3, "/new"));
    expect(registry.get("123")?.getCurrentWorkspace()).toBe(workspaceDir);
  });

  it("isolates parallel efforts and inherits the selected runtime rather than the last background completion", async () => {
    const { bot, sent, registry } = createHarness();
    await bot.handleUpdate(textUpdate(1, "/effort max"));
    await bot.handleUpdate(textUpdate(2, "hold A"));
    await waitFor(() => holds.has("hold A"));
    await bot.handleUpdate(textUpdate(3, "/new"));
    expect(runtimes[1].reasoningEffort).toBe("max");
    await bot.handleUpdate(textUpdate(4, "/effort medium"));
    await bot.handleUpdate(textUpdate(5, "hold B"));
    await waitFor(() => holds.has("hold B"));
    expect(runtimes[0].promptEfforts).toEqual(["max"]);
    expect(runtimes[1].promptEfforts).toEqual(["medium"]);

    await bot.handleUpdate(textUpdate(6, "/effort high"));
    expect(sent.at(-1)).toContain("Cannot change effort while a prompt is running");
    expect(runtimes[1].reasoningEffort).toBe("medium");
    await bot.handleUpdate(textUpdate(7, "/use thread-1"));
    expect(registry.get("123")).toBe(runtimes[0]);
    await bot.handleUpdate(textUpdate(8, "/new"));
    expect(runtimes[2].reasoningEffort).toBe("max");
    await bot.handleUpdate(textUpdate(9, "/effort high"));
    expect(runtimes.map((runtime) => runtime.reasoningEffort)).toEqual(["max", "medium", "high"]);

    holds.get("hold B")!();
    await waitFor(() => sent.some((text) => text.includes("FINAL hold B")));
    holds.get("hold A")!();
    await waitFor(() => sent.some((text) => text.includes("FINAL hold A")));
    await waitFor(() => runtimes[0].dispose.mock.calls.length === 1 && runtimes[1].dispose.mock.calls.length === 1);
    expect(registry.listContexts()[0].reasoningEffort).toBe("high");
    await bot.handleUpdate(textUpdate(10, "/new"));
    expect(registry.get("123")?.getInfo().reasoningEffort).toBe("high");
  });

  it("moves a running goal to the background and reports it when the goal completes", async () => {
    const { bot, sent } = createHarness();
    await startHeldGoalInSecondSession(bot, sent);

    await bot.handleUpdate(textUpdate(10, "/use previous"));
    await waitFor(() => sent.some((text) => text.includes("keeps running")));
    expect(runtimes).toHaveLength(2);

    holds.get("hold G")!();
    await waitFor(() => sent.some((text) => text.includes("FINAL goal hold G")));
    const finished = sent.find((text) => text.includes("FINAL goal hold G"))!;
    expect(finished).toMatch(/^Background Codex, session \d+ .*, finished after /);
    await waitFor(() => runtimes[0].dispose.mock.calls.length === 1);
  });

  it("brings a background goal back with /use, where /goal status sees it running", async () => {
    const { bot, sent } = createHarness();
    await startHeldGoalInSecondSession(bot, sent);

    await bot.handleUpdate(textUpdate(10, "/use previous"));
    await waitFor(() => sent.some((text) => text.includes("keeps running")));
    await bot.handleUpdate(textUpdate(11, "/use previous"));
    await waitFor(() => sent.some((text) => text.includes("This session is still working")));

    const before = sent.length;
    await bot.handleUpdate(textUpdate(12, "/goal"));
    await waitFor(() => sent.length > before);
    expect(sent.at(-1)).not.toContain("not currently attached");
    expect(sent.at(-1)).toContain("hold G");

    holds.get("hold G")!();
    await waitFor(() => sent.some((text) => text.includes("FINAL goal hold G")));
    expect(sent.some((text) => text.includes("finished after"))).toBe(false);
  });

  it("pauses a background goal with /stop and reports it stopped", async () => {
    const { bot, sent } = createHarness();
    await startHeldGoalInSecondSession(bot, sent);

    await bot.handleUpdate(textUpdate(10, "/use previous"));
    await waitFor(() => sent.some((text) => text.includes("keeps running")));
    await bot.handleUpdate(textUpdate(11, "/stop previous"));
    await waitFor(() => sent.some((text) => text.startsWith("Stop sent to Background Codex")));
    await waitFor(() => sent.some((text) => /^Background Codex.*, stopped after /.test(text)));
    expect(runtimes[0].pauseActiveGoal).toHaveBeenCalled();
    expect(runtimes[0].aborted).toBe(false);
    expect(runtimes[0].goal?.status).toBe("paused");
    await waitFor(() => runtimes[0].dispose.mock.calls.length === 1);
  });
});

function threadRecord(id: string, title: string, createdAt = 1000, updatedAt = 2000): CodexThreadRecord {
  return {
    id, title, cwd: workspaceDir, model: "gpt-5.5",
    createdAt: new Date(createdAt), updatedAt: new Date(updatedAt), firstUserMessage: "Continue the DJ pro work",
  };
}

function ownerPort(output: string[]): ChannelPort {
  return {
    kind: "whatsapp", account: "15550000001", chat: "15550000002@s.whatsapp.net", label: "WhatsApp", documentLimit: 1000,
    authorize: () => true, instructions: "Trusted TeleCode transport context: owner rules",
    sendText: async (text) => { output.push(text); return `WA-${output.length}`; },
    sendDocument: async () => "WA-DOCUMENT",
  };
}

function searchHit(sessionId: string, title: string): SessionSearchHit {
  return {
    provider: "codex", sessionId, title, workspace: workspaceDir,
    filePath: path.join(workspaceDir, `${sessionId}.jsonl`),
    updatedAt: Date.now(), snippet: "kwitantie, receipt document",
  };
}

async function createThreeIdleSessions(bot: ReturnType<typeof createBot>, sent: string[]): Promise<void> {
  for (const [index, word] of ["one", "two", "three"].entries()) {
    if (index > 0) {
      await bot.handleUpdate(textUpdate(index * 2, "/new"));
    }
    await bot.handleUpdate(textUpdate(index * 2 + 1, `quick ${word}`));
    await waitFor(() => sent.includes(`FINAL quick ${word}`));
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** Like startHeldTurnInSecondSession, but session 2 runs a goal that holds. */
async function startHeldGoalInSecondSession(bot: ReturnType<typeof createBot>, sent: string[]): Promise<void> {
  await bot.handleUpdate(textUpdate(1, "quick one"));
  await waitFor(() => sent.includes("FINAL quick one"));
  await new Promise((resolve) => setTimeout(resolve, 150));
  const beforeNew = sent.length;
  await bot.handleUpdate(textUpdate(2, "/new"));
  await waitFor(() => sent.length > beforeNew);
  await bot.handleUpdate(textUpdate(3, "/goal hold G"));
  await waitFor(() => holds.has("hold G"));
}

/**
 * Session 1 ("thread-1") runs a quick turn, /new opens session 2, and session 2
 * starts a turn that holds until released. /use previous then targets session 1.
 */
async function startHeldTurnInSecondSession(bot: ReturnType<typeof createBot>, sent: string[]): Promise<void> {
  await bot.handleUpdate(textUpdate(1, "quick one"));
  await waitFor(() => sent.includes("FINAL quick one"));
  // Let the finished turn release the lane before /new.
  await new Promise((resolve) => setTimeout(resolve, 150));
  const beforeNew = sent.length;
  await bot.handleUpdate(textUpdate(2, "/new"));
  await waitFor(() => sent.length > beforeNew);
  await bot.handleUpdate(textUpdate(3, "hold A"));
  await waitFor(() => holds.has("hold A"));
}

function createHarness(overrides: Partial<TeleCodeConfig> = {}, options: Parameters<typeof createBot>[2] = {}) {
  const config = { ...createConfig(workspaceDir), ...overrides };
  const registry = new SessionRegistry(config);
  const bot = createBot(config, registry, options);
  const sent: string[] = [];
  debugSent = sent;
  let messageId = 1;
  bot.api.config.use(async (_prev, method, payload: { text?: string }) => {
    if (Number((payload as { chat_id?: number | string }).chat_id) <= -8_000_000_000_000_000) {
      return _prev(method, payload as never);
    }
    if (method === "sendMessage") {
      sent.push(payload.text ?? "");
      return { ok: true, result: textMessage(messageId++, payload.text ?? "") };
    }
    if (
      method === "sendChatAction" ||
      method === "setMessageReaction" ||
      method === "editMessageText" ||
      method === "editMessageReplyMarkup"
    ) {
      return { ok: true, result: true };
    }
    throw new Error(`Unhandled Telegram API method in test: ${method}`);
  });
  bot.botInfo = {
    id: 999,
    is_bot: true,
    first_name: "TeleCode",
    username: "TeleCodeBot",
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  };
  return { bot, sent, registry };
}

function createConfig(workspace: string): TeleCodeConfig {
  const launchProfile = createDefaultLaunchProfile("danger-full-access", "never");
  return {
    telegramBotToken: "123:abc",
    telegramAllowedUserIds: [123],
    telegramAllowedUserIdSet: new Set([123]),
    workspace,
    maxFileSize: 20 * 1024 * 1024,
    codexApiKey: undefined,
    codexModel: "gpt-5.5",
    codexBackend: "app-server",
    codexAppServerPath: undefined,
    codexSandboxMode: "danger-full-access",
    codexApprovalPolicy: "never",
    launchProfiles: [launchProfile],
    defaultLaunchProfileId: launchProfile.id,
    enableUnsafeLaunchProfiles: true,
    toolVerbosity: "summary",
    streamAssistantText: false,
    progressDelivery: "messages",
    showTurnTokenUsage: false,
    enableTelegramLogin: false,
    enableTelegramReactions: false,
    enableClaudeProvider: false,
    claudeBin: "claude.exe",
    claudeConfigDir: path.join(workspace, ".claude-config"),
    claudeStrictMcpConfig: true,
    claudeDefaultModel: "sonnet",
    claudeWorkspace: workspace,
    claudePermissionMode: "acceptEdits",
    claudeLargeSessionResume: "summary",
    claudeTurnIdleTimeoutSeconds: 180,
    claudeContextWindow: 200000,
    claudeAutoCompactWindow: 200000,
    claudeBackend: "pty",
  };
}

function textUpdate(updateId: number, text: string) {
  return {
    update_id: updateId,
    message: textMessage(updateId, text),
  };
}

function textMessage(messageId: number, text: string) {
  const commandMatch = text.match(/^\/\S+/u);
  return {
    message_id: messageId,
    date: 1,
    chat: { id: 123, type: "private" },
    from: { id: 123, is_bot: false, first_name: "Tester" },
    text,
    entities: commandMatch
      ? [{ type: "bot_command", offset: 0, length: commandMatch[0].length }]
      : undefined,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for condition. Sent: ${JSON.stringify(debugSent)}`);
}
