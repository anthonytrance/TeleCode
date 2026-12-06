import path from "node:path";

import { vi } from "vitest";

import { createDefaultLaunchProfile, createLaunchProfile } from "../src/codex-launch.js";
import type { TeleCodeConfig } from "../src/config.js";

const mockFsState = vi.hoisted(() => {
  const files = new Map<string, string>();
  const directories = new Set<string>();

  return {
    files,
    directories,
    reset: () => {
      files.clear();
      directories.clear();
    },
  };
});

const mockSessionState = vi.hoisted(() => {
  const create = vi.fn();
  const sessions: Array<{
    getInfo: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    isProcessing: ReturnType<typeof vi.fn>;
    setInfo: (next: Partial<{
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
    }>) => void;
  }> = [];

  const reset = () => {
    create.mockReset();
    sessions.length = 0;
  };

  return {
    create,
    sessions,
    reset,
  };
});

vi.mock("node:fs", () => ({
  existsSync: vi.fn((targetPath: string) => mockFsState.files.has(targetPath) || mockFsState.directories.has(targetPath)),
  mkdirSync: vi.fn((targetPath: string) => {
    mockFsState.directories.add(targetPath);
  }),
  readFileSync: vi.fn((targetPath: string) => {
    const content = mockFsState.files.get(targetPath);
    if (content === undefined) {
      throw new Error(`ENOENT: ${targetPath}`);
    }
    return content;
  }),
  writeFileSync: vi.fn((targetPath: string, content: string) => {
    mockFsState.files.set(targetPath, content);
    mockFsState.directories.add(path.dirname(targetPath));
  }),
  renameSync: vi.fn((fromPath: string, toPath: string) => {
    const content = mockFsState.files.get(fromPath);
    if (content === undefined) {
      throw new Error(`ENOENT: ${fromPath}`);
    }
    mockFsState.files.delete(fromPath);
    mockFsState.files.set(toPath, content);
  }),
}));

vi.mock("../src/codex-backend.js", () => ({
  createCodexSession: mockSessionState.create,
}));

import { SessionRegistry } from "../src/session-registry.js";

describe("SessionRegistry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const createConfig = (overrides: Partial<TeleCodeConfig> = {}): TeleCodeConfig => ({
    telegramBotToken: "bot-token",
    telegramAllowedUserIds: [123],
    telegramAllowedUserIdSet: new Set([123]),
    workspace: "/workspace/base",
    maxFileSize: 20 * 1024 * 1024,
    codexApiKey: "codex-key",
    codexModel: "o3",
    codexBackend: "sdk",
    codexAppServerPath: undefined,
    codexSandboxMode: "workspace-write",
    codexApprovalPolicy: "never",
    launchProfiles: [
      createDefaultLaunchProfile("workspace-write", "never"),
      createLaunchProfile({
        id: "readonly",
        label: "Read Only",
        sandboxMode: "read-only",
        approvalPolicy: "never",
      }),
    ],
    defaultLaunchProfileId: "default",
    enableUnsafeLaunchProfiles: false,
    toolVerbosity: "summary",
    streamAssistantText: false,
    progressDelivery: "messages",
    showTurnTokenUsage: false,
    enableTelegramLogin: true,
    enableTelegramReactions: false,
    ...overrides,
  });

  const createMockSession = (info: {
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
  }) => {
    let currentInfo = { ...info };
    const session = {
      getInfo: vi.fn(() => ({ ...currentInfo })),
      dispose: vi.fn(),
      isProcessing: vi.fn(() => false),
      setInfo: (next: Partial<typeof currentInfo>) => {
        currentInfo = { ...currentInfo, ...next };
      },
    };
    mockSessionState.sessions.push(session);
    return session;
  };

  beforeEach(() => {
    mockFsState.reset();
    mockSessionState.reset();
    mockSessionState.create.mockImplementation(async (config: TeleCodeConfig, options?: {
      workspace?: string;
      model?: string;
      reasoningEffort?: string;
      launchProfileId?: string;
      resumeThreadId?: string;
    }) =>
      createMockSession({
        threadId: options?.resumeThreadId ?? null,
        workspace: options?.workspace ?? config.workspace,
        model: options?.model ?? config.codexModel,
        reasoningEffort: options?.reasoningEffort,
        launchProfileId: options?.launchProfileId ?? config.defaultLaunchProfileId,
        launchProfileLabel: options?.launchProfileId === "readonly" ? "Read Only" : "Default",
        launchProfileBehavior: options?.launchProfileId === "readonly" ? "read-only / never" : "workspace-write / never",
        sandboxMode: options?.launchProfileId === "readonly" ? "read-only" : "workspace-write",
        approvalPolicy: "never",
        unsafeLaunch: false,
      }),
    );
  });

  it("keeps progress preferences per context across providers, restarts and channel binding", () => {
    const cfg = createConfig();
    const registry = new SessionRegistry(cfg);
    registry.setProgressDelivery("123", "edit");
    registry.initializeProgressDelivery("whatsapp:owner", "messages");
    for (const provider of ["claude", "hermes", "antigravity", "codex"] as const) {
      registry.setActiveProvider("123", provider);
      expect(registry.getProgressDelivery("123")).toBe("edit");
    }
    const restored = new SessionRegistry(cfg);
    restored.initializeProgressDelivery("123", "messages");
    expect(restored.getProgressDelivery("123")).toBe("edit");
    expect(restored.getProgressDelivery("whatsapp:owner")).toBe("messages");
    restored.setProgressDelivery("whatsapp:owner", "edit");
    restored.initializeProgressDelivery("whatsapp:owner", "messages");
    expect(new SessionRegistry(cfg).getProgressDelivery("whatsapp:owner")).toBe("edit");
  });

  it("returns the same session instance for the same context key", async () => {
    const registry = new SessionRegistry(createConfig());

    const first = await registry.getOrCreate("123");
    const second = await registry.getOrCreate("123");

    expect(first).toBe(second);
    expect(mockSessionState.create).toHaveBeenCalledTimes(1);
  });

  it("can replace a persisted thread without resuming it first", async () => {
    const firstRegistry = new SessionRegistry(createConfig());
    const firstSession = await firstRegistry.getOrCreate("123");
    firstSession.setInfo({ threadId: "thread-old" });
    firstRegistry.updateMetadata("123", firstSession as never);

    const replacementRegistry = new SessionRegistry(createConfig());
    await replacementRegistry.getOrCreate("123", {
      deferThreadStart: true,
      skipThreadResume: true,
    });

    expect(mockSessionState.create).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        deferThreadStart: true,
        resumeThreadId: undefined,
      }),
    );
  });

  it("returns different session instances for different context keys", async () => {
    const registry = new SessionRegistry(createConfig());

    const first = await registry.getOrCreate("123");
    const second = await registry.getOrCreate("123:42");

    expect(first).not.toBe(second);
    expect(mockSessionState.create).toHaveBeenCalledTimes(2);
  });

  it("stages a replacement without changing the selection and disposes it on shutdown", async () => {
    const registry = new SessionRegistry(createConfig());
    const selected = await registry.getOrCreate("123");
    selected.setInfo({ threadId: "thread-old" });
    registry.updateMetadata("123", selected as never);
    const staged = await registry.createDetached("123", {
      workspace: "/workspace/target",
      skipThreadResume: true,
      deferThreadStart: true,
    });
    expect(registry.get("123")).toBe(selected);
    expect(registry.listContexts()[0].threadId).toBe("thread-old");
    expect(staged.getInfo()).toMatchObject({ threadId: null, workspace: "/workspace/target" });
    registry.disposeAll();
    expect(selected.dispose).toHaveBeenCalledOnce();
    expect(staged.dispose).toHaveBeenCalledOnce();
  });

  it("two topic contexts in the same chat maintain independent sessions", async () => {
    const registry = new SessionRegistry(createConfig());

    const first = await registry.getOrCreate("67890:1");
    const second = await registry.getOrCreate("67890:2");

    expect(first).not.toBe(second);
    expect(registry.has("67890:1")).toBe(true);
    expect(registry.has("67890:2")).toBe(true);
  });

  it("stores backend per context and uses it when recreating the session", async () => {
    const registry = new SessionRegistry(createConfig());
    const session = await registry.getOrCreate("123");

    registry.setBackend("123", "app-server");

    expect(session.dispose).toHaveBeenCalledTimes(1);
    expect(registry.has("123")).toBe(false);
    expect(registry.getBackend("123")).toBe("app-server");
    expect(registry.listContexts()).toEqual([
      {
        contextKey: "123",
        threadId: null,
        workspace: "/workspace/base",
        model: "o3",
        reasoningEffort: undefined,
        launchProfileId: "default",
        backend: "app-server",
        updatedAt: expect.any(Number),
      },
    ]);

    await registry.getOrCreate("123");

    expect(mockSessionState.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ codexBackend: "app-server" }),
      expect.objectContaining({ workspace: "/workspace/base" }),
    );
  });

  it("stores progress delivery per context without replacing the active session", async () => {
    const registry = new SessionRegistry(createConfig());
    const session = await registry.getOrCreate("123");

    registry.setProgressDelivery("123", "edit");

    expect(session.dispose).not.toHaveBeenCalled();
    expect(registry.has("123")).toBe(true);
    expect(registry.getProgressDelivery("123")).toBe("edit");
    expect(registry.listContexts()[0]).toMatchObject({
      contextKey: "123",
      backend: "sdk",
      progressDelivery: "edit",
    });
  });

  it("removing one topic context does not affect another in the same chat", async () => {
    const registry = new SessionRegistry(createConfig());

    await registry.getOrCreate("67890:1");
    await registry.getOrCreate("67890:2");
    registry.remove("67890:1");

    expect(registry.has("67890:1")).toBe(false);
    expect(registry.has("67890:2")).toBe(true);
  });

  it("restores distinct per-context workspace, model, reasoning effort, and thread ids", async () => {
    const persistPath = path.join("/workspace/base", ".telecode", "contexts.json");
    mockFsState.files.set(
      persistPath,
      JSON.stringify([
        {
          contextKey: "123",
          threadId: "thread-a",
          workspace: "/workspace/a",
          model: "o4-mini",
          reasoningEffort: "low",
          launchProfileId: "readonly",
          updatedAt: 10,
        },
        {
          contextKey: "123:42",
          threadId: "thread-b",
          workspace: "/workspace/b",
          model: "gpt-5.4",
          reasoningEffort: "high",
          launchProfileId: "default",
          updatedAt: 20,
        },
      ]),
    );

    const registry = new SessionRegistry(createConfig());

    const first = await registry.getOrCreate("123");
    const second = await registry.getOrCreate("123:42");

    expect(mockSessionState.create).toHaveBeenNthCalledWith(1, createConfig(), {
      workspace: "/workspace/a",
      model: "o4-mini",
      reasoningEffort: "low",
      launchProfileId: "readonly",
      resumeThreadId: "thread-a",
    });
    expect(mockSessionState.create).toHaveBeenNthCalledWith(2, createConfig(), {
      workspace: "/workspace/b",
      model: "gpt-5.4",
      reasoningEffort: "high",
      launchProfileId: "default",
      resumeThreadId: "thread-b",
    });
    expect(first.getInfo()).toEqual({
      threadId: "thread-a",
      workspace: "/workspace/a",
      model: "o4-mini",
      reasoningEffort: "low",
      launchProfileId: "readonly",
      launchProfileLabel: "Read Only",
      launchProfileBehavior: "read-only / never",
      sandboxMode: "read-only",
      approvalPolicy: "never",
      unsafeLaunch: false,
    });
    expect(second.getInfo()).toEqual({
      threadId: "thread-b",
      workspace: "/workspace/b",
      model: "gpt-5.4",
      reasoningEffort: "high",
      launchProfileId: "default",
      launchProfileLabel: "Default",
      launchProfileBehavior: "workspace-write / never",
      sandboxMode: "workspace-write",
      approvalPolicy: "never",
      unsafeLaunch: false,
    });
  });

  it("loads persisted context metadata with a leading UTF-8 BOM", async () => {
    const persistPath = path.join("/workspace/base", ".telecode", "contexts.json");
    mockFsState.files.set(
      persistPath,
      `\uFEFF${JSON.stringify([
        {
          contextKey: "123",
          threadId: "thread-a",
          workspace: "/workspace/a",
          model: "o4-mini",
          launchProfileId: "default",
          updatedAt: 10,
        },
      ])}`,
    );

    const registry = new SessionRegistry(createConfig());
    await registry.getOrCreate("123");

    expect(mockSessionState.create).toHaveBeenCalledWith(createConfig(), {
      workspace: "/workspace/a",
      model: "o4-mini",
      reasoningEffort: undefined,
      launchProfileId: "default",
      resumeThreadId: "thread-a",
    });
  });

  it("loads legacy wrapped contexts and their preferred model", async () => {
    const persistPath = path.join("/workspace/base", ".telecode", "contexts.json");
    mockFsState.files.set(
      persistPath,
      JSON.stringify({
        version: 1,
        preferredModel: "gpt-5.6-sol",
        contexts: [
          {
            contextKey: "123",
            threadId: "thread-a",
            workspace: "/workspace/a",
            model: "gpt-5.6-sol",
            reasoningEffort: "high",
            launchProfileId: "default",
            updatedAt: 10,
          },
        ],
      }),
    );

    const registry = new SessionRegistry(createConfig());
    expect(registry.getDefaultModel()).toBe("gpt-5.6-sol");
    await registry.getOrCreate("123");

    expect(mockSessionState.create).toHaveBeenCalledWith(createConfig(), {
      workspace: "/workspace/a",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      launchProfileId: "default",
      resumeThreadId: "thread-a",
    });
  });

  it("falls back to the default launch profile when persisted metadata references a missing profile", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const persistPath = path.join("/workspace/base", ".telecode", "contexts.json");
    mockFsState.files.set(
      persistPath,
      JSON.stringify([
        {
          contextKey: "123",
          threadId: "thread-a",
          workspace: "/workspace/a",
          launchProfileId: "missing",
          updatedAt: 10,
        },
      ]),
    );

    const registry = new SessionRegistry(createConfig());
    await registry.getOrCreate("123");

    expect(mockSessionState.create).toHaveBeenCalledWith(createConfig(), {
      workspace: "/workspace/a",
      model: undefined,
      reasoningEffort: undefined,
      launchProfileId: undefined,
      resumeThreadId: "thread-a",
    });
    expect(warnSpy).toHaveBeenCalledWith(
      'Unknown persisted launch profile "missing" for 123. Falling back to default.',
    );
  });

  it("updates metadata and lists contexts sorted by newest first", async () => {
    const registry = new SessionRegistry(createConfig());
    const first = (await registry.getOrCreate("123")) as any;
    const second = (await registry.getOrCreate("123:42")) as any;
    const dateNowSpy = vi.spyOn(Date, "now");

    first.setInfo({
      threadId: "thread-a",
      workspace: "/workspace/a",
      model: "o4-mini",
      launchProfileId: "readonly",
      launchProfileLabel: "Read Only",
      launchProfileBehavior: "read-only / never",
      sandboxMode: "read-only",
      approvalPolicy: "never",
      unsafeLaunch: false,
    });
    dateNowSpy.mockReturnValueOnce(1000);
    registry.updateMetadata("123", first as any);

    second.setInfo({
      threadId: "thread-b",
      workspace: "/workspace/b",
      model: "gpt-5.4",
      reasoningEffort: "high",
      launchProfileId: "default",
      launchProfileLabel: "Default",
      launchProfileBehavior: "workspace-write / never",
      sandboxMode: "workspace-write",
      approvalPolicy: "never",
      unsafeLaunch: false,
    });
    dateNowSpy.mockReturnValueOnce(2000);
    registry.updateMetadata("123:42", second as any);

    expect(registry.listContexts()).toEqual([
      {
        contextKey: "123:42",
        threadId: "thread-b",
        workspace: "/workspace/b",
        model: "gpt-5.4",
        reasoningEffort: "high",
        launchProfileId: "default",
        backend: "sdk",
        updatedAt: 2000,
      },
      {
        contextKey: "123",
        threadId: "thread-a",
        workspace: "/workspace/a",
        model: "o4-mini",
        reasoningEffort: undefined,
        launchProfileId: "readonly",
        backend: "sdk",
        updatedAt: 1000,
      },
    ]);
  });

  it("persists the next selected launch profile when it differs from the active thread profile", async () => {
    const registry = new SessionRegistry(createConfig());
    const session = (await registry.getOrCreate("123")) as any;

    session.setInfo({
      threadId: "thread-a",
      workspace: "/workspace/a",
      launchProfileId: "default",
      launchProfileLabel: "Default",
      launchProfileBehavior: "workspace-write / never",
      sandboxMode: "workspace-write",
      approvalPolicy: "never",
      unsafeLaunch: false,
      nextLaunchProfileId: "readonly",
      nextLaunchProfileLabel: "Read Only",
      nextLaunchProfileBehavior: "read-only / never",
      nextUnsafeLaunch: false,
    });
    registry.updateMetadata("123", session as any);

    expect(registry.listContexts()).toEqual([
      {
        contextKey: "123",
        threadId: "thread-a",
        workspace: "/workspace/a",
        model: "o3",
        reasoningEffort: undefined,
        launchProfileId: "readonly",
        backend: "sdk",
        updatedAt: expect.any(Number),
      },
    ]);
  });

  it("removes a context and disposes its session", async () => {
    const registry = new SessionRegistry(createConfig());
    const session = await registry.getOrCreate("123");

    registry.updateMetadata("123", session as any);
    registry.remove("123");

    expect(session.dispose).toHaveBeenCalledTimes(1);
    expect(registry.has("123")).toBe(false);
    expect(registry.listContexts()).toEqual([]);
  });

  it("persists metadata and reloads it in a new registry", async () => {
    const config = createConfig();
    const persistPath = path.join(config.workspace, ".telecode", "contexts.json");
    const registry = new SessionRegistry(config);
    const session = (await registry.getOrCreate("123")) as any;

    session.setInfo({
      threadId: "thread-a",
      workspace: "/workspace/a",
      model: "o4-mini",
      reasoningEffort: "medium",
      launchProfileId: "default",
      launchProfileLabel: "Default",
      launchProfileBehavior: "workspace-write / never",
      sandboxMode: "workspace-write",
      approvalPolicy: "never",
      unsafeLaunch: false,
    });
    registry.updateMetadata("123", session as any);

    expect(mockFsState.files.get(persistPath)).toContain("thread-a");

    const reloaded = new SessionRegistry(config);
    expect(reloaded.listContexts()).toEqual([
      {
        contextKey: "123",
        threadId: "thread-a",
        workspace: "/workspace/a",
        model: "o4-mini",
        reasoningEffort: "medium",
        launchProfileId: "default",
        backend: "sdk",
        updatedAt: expect.any(Number),
      },
    ]);
  });

  it("persists the selected model and applies it to new contexts", async () => {
    const config = createConfig();
    const preferencesPath = path.join(config.workspace, ".telecode", "preferences.json");
    const registry = new SessionRegistry(config);

    registry.setDefaultModel("gpt-5.6-terra");
    expect(registry.getDefaultModel()).toBe("gpt-5.6-terra");
    expect(mockFsState.files.get(preferencesPath)).toContain("gpt-5.6-terra");

    await registry.getOrCreate("new-context");
    expect(mockSessionState.create).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ model: "gpt-5.6-terra" }),
    );

    const reloaded = new SessionRegistry(config);
    expect(reloaded.getDefaultModel()).toBe("gpt-5.6-terra");
  });

  it("persists the Claude model choice and falls back to CLAUDE_DEFAULT_MODEL when cleared", () => {
    const config = createConfig({ claudeDefaultModel: "opus" });
    const preferencesPath = path.join(config.workspace, ".telecode", "preferences.json");
    const registry = new SessionRegistry(config);

    expect(registry.getClaudeDefaultModel()).toBe("opus");
    registry.setClaudeDefaultModel("claude-opus-5-5");
    expect(registry.getClaudeDefaultModel()).toBe("claude-opus-5-5");
    expect(mockFsState.files.get(preferencesPath)).toContain("claude-opus-5-5");
    expect(new SessionRegistry(config).getClaudeDefaultModel()).toBe("claude-opus-5-5");

    registry.setClaudeDefaultModel(undefined);
    expect(new SessionRegistry(config).getClaudeDefaultModel()).toBe("opus");
  });

  it("disposeAll disposes all sessions and clears the map", async () => {
    const registry = new SessionRegistry(createConfig());

    await registry.getOrCreate("100");
    await registry.getOrCreate("200");

    expect(registry.has("100")).toBe(true);
    expect(registry.has("200")).toBe(true);

    registry.disposeAll();

    expect(registry.has("100")).toBe(false);
    expect(registry.has("200")).toBe(false);
  });

  it("remove fires onRemove callback", async () => {
    const registry = new SessionRegistry(createConfig());

    await registry.getOrCreate("100");
    const removed: string[] = [];
    registry.onRemove((key) => removed.push(key));

    registry.remove("100");

    expect(removed).toEqual(["100"]);
    expect(registry.has("100")).toBe(false);
  });
});
