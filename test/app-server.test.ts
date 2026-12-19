import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CodexAppServerClient,
  DEFAULT_APP_SERVER_NOTIFICATION_OPTOUTS,
  probeCodexAppServer,
  consumeCodexAppServerRateLimitResetCredit,
  readCodexAppServerRateLimits,
  readCodexAppServerModels,
  resolveCodexBinaryPath,
  runCodexAppServerSteeredTurn,
  runCodexAppServerTurn,
  type AppServerProcess,
  type SpawnAppServerProcess,
} from "../src/app-server.js";
import { createDefaultLaunchProfile } from "../src/codex-launch.js";
import type { TeleCodeConfig } from "../src/config.js";

describe("resolveCodexBinaryPath", () => {
  it("prefers Codex 0.133+ bin layout over the legacy codex directory", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "telecode-codex-path-"));
    try {
      const vendorRoot = path.join(tempDir, "vendor");
      const targetTriple = "x86_64-pc-windows-msvc";
      const currentPath = path.join(vendorRoot, targetTriple, "bin", "codex.exe");
      const legacyPath = path.join(vendorRoot, targetTriple, "codex", "codex.exe");
      mkdirSync(path.dirname(currentPath), { recursive: true });
      mkdirSync(path.dirname(legacyPath), { recursive: true });
      writeFileSync(currentPath, "current");
      writeFileSync(legacyPath, "legacy");

      expect(resolveCodexBinaryPath(vendorRoot, targetTriple, "codex.exe")).toBe(currentPath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("falls back to the pre-0.133 legacy codex directory when bin is absent", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "telecode-codex-path-"));
    try {
      const vendorRoot = path.join(tempDir, "vendor");
      const targetTriple = "x86_64-pc-windows-msvc";
      const legacyPath = path.join(vendorRoot, targetTriple, "codex", "codex.exe");
      mkdirSync(path.dirname(legacyPath), { recursive: true });
      writeFileSync(legacyPath, "legacy");

      expect(resolveCodexBinaryPath(vendorRoot, targetTriple, "codex.exe")).toBe(legacyPath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

class FakeAppServerProcess extends EventEmitter implements AppServerProcess {
  readonly stdin: Writable;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 1234;
  private inputBuffer = "";

  constructor(private readonly responder: (message: any, process: FakeAppServerProcess) => void) {
    super();
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        this.acceptInput(String(chunk));
        callback();
      },
    });
    this.stdin.on("finish", () => {
      queueMicrotask(() => this.emit("exit", 0, null));
    });
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    queueMicrotask(() => this.emit("exit", null, signal ?? "SIGTERM"));
    return true;
  }

  send(message: unknown): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  private acceptInput(chunk: string): void {
    this.inputBuffer += chunk;
    while (this.inputBuffer.includes("\n")) {
      const newlineIndex = this.inputBuffer.indexOf("\n");
      const line = this.inputBuffer.slice(0, newlineIndex).trim();
      this.inputBuffer = this.inputBuffer.slice(newlineIndex + 1);
      if (line) {
        this.responder(JSON.parse(line), this);
      }
    }
  }
}

it("reads every page of the live Codex catalogue and closes without starting a thread", async () => {
  const methods: string[] = [];
  const process = new FakeAppServerProcess(message => {
    methods.push(message.method);
    if (message.method === "initialize") process.send({ id: message.id, result: {} });
    if (message.method === "model/list") {
      expect(message.params.includeHidden).toBe(false);
      process.send({ id: message.id, result: message.params.cursor
        ? { data: [{ model: "gpt-6.1-terra", displayName: "Terra" }, { model: "secret", hidden: true }], nextCursor: null }
        : { data: [{ model: "gpt-6.2-sol", displayName: "Sol", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }], nextCursor: "second" } });
    }
  });
  const models = await readCodexAppServerModels({ workspace: os.tmpdir() } as TeleCodeConfig, {
    codexPath: "fake", spawnProcess: () => process,
  });
  expect(models).toEqual([
    { slug: "gpt-6.2-sol", displayName: "Sol", supportedReasoningEfforts: ["high"] },
    { slug: "gpt-6.1-terra", displayName: "Terra", supportedReasoningEfforts: [] },
  ]);
  expect(methods).toEqual(["initialize", "initialized", "model/list", "model/list"]);
  expect(process.stdin.writableEnded).toBe(true);
});

describe("CodexAppServerClient", () => {
  // The spawn args gain `-c mcp_servers.<name>.enabled=false` overrides from the
  // machine's real config.toml unless CODEX_HOME points somewhere empty.
  let savedCodexHome: string | undefined;
  beforeEach(() => {
    savedCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = path.join(os.tmpdir(), `telecode-test-empty-codex-home-${process.pid}`);
  });
  afterEach(() => {
    if (savedCodexHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = savedCodexHome;
    }
  });

  it("sends JSON-line requests and records notifications", async () => {
    const requests: any[] = [];
    const spawnProcess: SpawnAppServerProcess = (command, args) => {
      expect(command).toBe("fake-codex");
      expect(args).toEqual(["app-server", "--listen", "stdio://"]);
      return new FakeAppServerProcess((message, process) => {
        requests.push(message);
        if (message.method === "initialize") {
          process.send({ method: "remoteControl/status/changed", params: { status: "disabled" } });
          process.send({
            id: message.id,
            result: {
              userAgent: "codex-test",
              codexHome: "/home/test/.codex",
              platformFamily: "windows",
              platformOs: "windows",
            },
          });
          process.send({
            id: "server-request-1",
            method: "item/fileChange/requestApproval",
            params: { reason: "test" },
          });
        } else if (message.method === "model/list") {
          process.send({ id: message.id, result: { data: [{ displayName: "GPT Test" }] } });
        }
      });
    };

    const client = new CodexAppServerClient({
      codexPath: "fake-codex",
      spawnProcess,
      requestTimeoutMs: 1000,
    });

    await client.start();
    const initialized = await client.initialize();
    client.notifyInitialized();
    await new Promise((resolve) => setImmediate(resolve));
    const models = await client.request<{ data: Array<{ displayName: string }> }>("model/list", { limit: 1 });
    await client.close();

    expect(initialized.userAgent).toBe("codex-test");
    expect(models.data[0]?.displayName).toBe("GPT Test");
    expect(client.getNotificationMethods()).toEqual(["remoteControl/status/changed"]);
    expect(requests).toContainEqual({
      id: "server-request-1",
      result: { decision: "decline" },
    });
    expect(requests[0]?.params.capabilities.optOutNotificationMethods).toEqual(
      DEFAULT_APP_SERVER_NOTIFICATION_OPTOUTS,
    );
    expect(requests.some((request) => request.method === "initialized")).toBe(true);
  });

  it("passes config overrides as TOML-encoded -c args before the subcommand", async () => {
    let spawnArgs: string[] = [];
    const spawnProcess: SpawnAppServerProcess = (_command, args) => {
      spawnArgs = args;
      return new FakeAppServerProcess(() => undefined);
    };

    const client = new CodexAppServerClient({
      codexPath: "fake-codex",
      spawnProcess,
      requestTimeoutMs: 1000,
      configOverrides: {
        model_provider: "modelstudio",
        // Bare backslashes here make Codex fail config loading outright, so the
        // path has to arrive quoted and escaped.
        model_catalog_json: "C:\\Users\\test\\.codex\\model-catalog.qwen.json",
      },
    });

    await client.start();
    await client.close();

    expect(spawnArgs).toEqual([
      "-c",
      'model_provider="modelstudio"',
      "-c",
      'model_catalog_json="C:\\\\Users\\\\test\\\\.codex\\\\model-catalog.qwen.json"',
      "app-server",
      "--listen",
      "stdio://",
    ]);
  });

  it("waits for process exit after a forced stop before releasing the client", async () => {
    vi.useFakeTimers();
    try {
      const child = new FakeAppServerProcess(() => undefined);
      child.stdin.removeAllListeners("finish");
      const kill = vi.spyOn(child, "kill").mockReturnValue(true);
      const client = new CodexAppServerClient({
        codexPath: "fake-codex",
        spawnProcess: () => child,
      });
      await client.start();
      let closed = false;
      const closing = client.close().then(() => { closed = true; });
      await vi.advanceTimersByTimeAsync(1000);
      expect(kill).toHaveBeenCalledOnce();
      expect(closed).toBe(false);
      child.emit("exit", null, "SIGTERM");
      await closing;
      expect(closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("probeCodexAppServer", () => {
  it("returns model, thread, and notification summary on success", async () => {
    const spawnProcess: SpawnAppServerProcess = () =>
      new FakeAppServerProcess((message, process) => {
        if (message.method === "initialize") {
          process.send({ method: "remoteControl/status/changed", params: { status: "disabled" } });
          process.send({
            id: message.id,
            result: {
              userAgent: "codex-test",
              codexHome: "/home/test/.codex",
              platformFamily: "windows",
              platformOs: "windows",
            },
          });
        } else if (message.method === "model/list") {
          process.send({
            id: message.id,
            result: { data: [{ displayName: "GPT Test" }, { model: "gpt-other" }] },
          });
        } else if (message.method === "thread/list") {
          process.send({
            id: message.id,
            result: { data: [{ id: "thread-a" }, { id: "thread-b" }] },
          });
        }
      });

    const result = await probeCodexAppServer(createConfig(), {
      codexPath: "fake-codex",
      spawnProcess,
      requestTimeoutMs: 1000,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.modelNames).toEqual(["GPT Test", "gpt-other"]);
    expect(result.threadIds).toEqual(["thread-a", "thread-b"]);
    expect(result.notifications).toEqual(["remoteControl/status/changed"]);
  });

  it("returns a failed probe when an app-server request fails", async () => {
    const spawnProcess: SpawnAppServerProcess = () =>
      new FakeAppServerProcess((message, process) => {
        if (message.method === "initialize") {
          process.send({
            id: message.id,
            result: {
              userAgent: "codex-test",
              codexHome: "/home/test/.codex",
              platformFamily: "windows",
              platformOs: "windows",
            },
          });
        } else if (message.method === "model/list") {
          process.send({ id: message.id, error: { code: -1, message: "models unavailable" } });
        }
      });

    const result = await probeCodexAppServer(createConfig(), {
      codexPath: "fake-codex",
      spawnProcess,
      requestTimeoutMs: 1000,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failed probe");
    expect(result.error).toContain("model/list failed (-1): models unavailable");
  });
});

describe("readCodexAppServerRateLimits", () => {
  it("reads limits from a fresh short-lived app-server", async () => {
    const requests: any[] = [];
    const spawnProcess: SpawnAppServerProcess = () =>
      new FakeAppServerProcess((message, process) => {
        requests.push(message);
        if (message.method === "initialize") {
          process.send({
            id: message.id,
            result: {
              userAgent: "codex-test",
              codexHome: "/home/test/.codex",
              platformFamily: "windows",
              platformOs: "windows",
            },
          });
        } else if (message.method === "account/rateLimits/read") {
          process.send({
            id: message.id,
            result: { rateLimits: { planType: "plus", primary: { usedPercent: 62 } } },
          });
        }
      });

    await expect(readCodexAppServerRateLimits(createConfig(), {
      codexPath: "fake-codex",
      spawnProcess,
      requestTimeoutMs: 1000,
    })).resolves.toEqual({
      rateLimits: { planType: "plus", primary: { usedPercent: 62 } },
    });
    expect(requests.some((request) => request.method === "account/rateLimits/read")).toBe(true);
  });
});

describe("consumeCodexAppServerRateLimitResetCredit", () => {
  it("redeems a specific credit idempotently and omits creditId when not provided", async () => {
    const requests: any[] = [];
    const outcomes = ["reset", "nothingToReset", "noCredit", "alreadyRedeemed"] as const;
    let index = 0;

    const spawnProcess: SpawnAppServerProcess = () =>
      new FakeAppServerProcess((message, process) => {
        requests.push(message);
        if (message.method === "initialize") {
          process.send({
            id: message.id,
            result: {
              userAgent: "codex-test",
              codexHome: "/home/test/.codex",
              platformFamily: "windows",
              platformOs: "windows",
            },
          });
        } else if (message.method === "account/rateLimitResetCredit/consume") {
          process.send({
            id: message.id,
            result: { outcome: outcomes[index++] },
          });
        }
      });

    await expect(consumeCodexAppServerRateLimitResetCredit(
      createConfig(),
      { idempotencyKey: "idem-1", creditId: "credit-abc" },
      { codexPath: "fake-codex", spawnProcess, requestTimeoutMs: 1000 },
    )).resolves.toEqual({ outcome: "reset" });

    await expect(consumeCodexAppServerRateLimitResetCredit(
      createConfig(),
      { idempotencyKey: "idem-2" },
      { codexPath: "fake-codex", spawnProcess, requestTimeoutMs: 1000 },
    )).resolves.toEqual({ outcome: "nothingToReset" });

    await expect(consumeCodexAppServerRateLimitResetCredit(
      createConfig(),
      { idempotencyKey: "idem-3", creditId: null },
      { codexPath: "fake-codex", spawnProcess, requestTimeoutMs: 1000 },
    )).resolves.toEqual({ outcome: "noCredit" });

    await expect(consumeCodexAppServerRateLimitResetCredit(
      createConfig(),
      { idempotencyKey: "idem-4", creditId: "credit-abc" },
      { codexPath: "fake-codex", spawnProcess, requestTimeoutMs: 1000 },
    )).resolves.toEqual({ outcome: "alreadyRedeemed" });

    const consumeRequests = requests.filter((r) => r.method === "account/rateLimitResetCredit/consume");
    expect(consumeRequests).toHaveLength(4);
    expect(consumeRequests[0].params).toEqual({ idempotencyKey: "idem-1", creditId: "credit-abc" });
    expect(consumeRequests[1].params).toEqual({ idempotencyKey: "idem-2" });
    expect(consumeRequests[2].params).toEqual({ idempotencyKey: "idem-3" });
  });

  it("rejects unexpected outcomes from app-server", async () => {
    const spawnProcess: SpawnAppServerProcess = () =>
      new FakeAppServerProcess((message, process) => {
        if (message.method === "initialize") {
          process.send({
            id: message.id,
            result: {
              userAgent: "codex-test",
              codexHome: "/home/test/.codex",
              platformFamily: "windows",
              platformOs: "windows",
            },
          });
        } else if (message.method === "account/rateLimitResetCredit/consume") {
          process.send({
            id: message.id,
            result: { outcome: "mystery" },
          });
        }
      });

    await expect(consumeCodexAppServerRateLimitResetCredit(
      createConfig(),
      { idempotencyKey: "idem-bad" },
      { codexPath: "fake-codex", spawnProcess, requestTimeoutMs: 1000 },
    )).rejects.toThrow(/Unexpected Codex limit reset outcome/);
  });
});

describe("runCodexAppServerTurn", () => {
  it("starts an ephemeral thread, runs a turn, and captures final agent text", async () => {
    const requests: any[] = [];
    const spawnProcess: SpawnAppServerProcess = () =>
      new FakeAppServerProcess((message, process) => {
        requests.push(message);
        if (message.method === "initialize") {
          process.send({
            id: message.id,
            result: {
              userAgent: "codex-test",
              codexHome: "/home/test/.codex",
              platformFamily: "windows",
              platformOs: "windows",
            },
          });
        } else if (message.method === "thread/start") {
          process.send({ id: message.id, result: { thread: { id: "thread-1" } } });
        } else if (message.method === "turn/start") {
          process.send({ id: message.id, result: { turn: { id: "turn-1" } } });
          queueMicrotask(() => {
            process.send({
              method: "item/completed",
              params: {
                threadId: "thread-1",
                turnId: "turn-1",
                completedAtMs: Date.now(),
                item: {
                  id: "agent-progress",
                  type: "agentMessage",
                  text: "Checking first",
                  phase: "commentary",
                  memoryCitation: null,
                },
              },
            });
            process.send({
              method: "item/completed",
              params: {
                threadId: "thread-1",
                turnId: "turn-1",
                completedAtMs: Date.now(),
                item: { id: "agent-1", type: "agentMessage", text: "OK", phase: "final_answer", memoryCitation: null },
              },
            });
            process.send({
              method: "turn/completed",
              params: {
                threadId: "thread-1",
                turn: {
                  id: "turn-1",
                  items: [],
                  itemsView: "complete",
                  status: "completed",
                  error: null,
                  startedAt: 1,
                  completedAt: 2,
                  durationMs: 100,
                },
              },
            });
          });
        }
      });

    const result = await runCodexAppServerTurn(createConfig(), "say OK", {
      codexPath: "fake-codex",
      spawnProcess,
      requestTimeoutMs: 1000,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.finalText).toBe("OK");
    expect(result.threadId).toBe("thread-1");
    expect(result.turnId).toBe("turn-1");
    expect(result.itemTypes).toEqual(["agentMessage", "agentMessage"]);
    expect(requests.find((request) => request.method === "thread/start")?.params.ephemeral).toBe(true);
    expect(requests.find((request) => request.method === "turn/start")?.params.input[0].text).toBe("say OK");
  });
});

describe("runCodexAppServerSteeredTurn", () => {
  it("sends turn/steer against the active turn and captures steered final text", async () => {
    const requests: any[] = [];
    const spawnProcess: SpawnAppServerProcess = () =>
      new FakeAppServerProcess((message, process) => {
        requests.push(message);
        if (message.method === "initialize") {
          process.send({
            id: message.id,
            result: {
              userAgent: "codex-test",
              codexHome: "/home/test/.codex",
              platformFamily: "windows",
              platformOs: "windows",
            },
          });
        } else if (message.method === "thread/start") {
          process.send({ id: message.id, result: { thread: { id: "thread-1" } } });
        } else if (message.method === "turn/start") {
          process.send({ id: message.id, result: { turn: { id: "turn-1" } } });
        } else if (message.method === "turn/steer") {
          process.send({ id: message.id, result: { turnId: "turn-1" } });
          queueMicrotask(() => {
            process.send({
              method: "item/completed",
              params: {
                threadId: "thread-1",
                turnId: "turn-1",
                completedAtMs: Date.now(),
                item: { id: "agent-1", type: "agentMessage", text: "STEERED", phase: null, memoryCitation: null },
              },
            });
            process.send({
              method: "turn/completed",
              params: {
                threadId: "thread-1",
                turn: {
                  id: "turn-1",
                  items: [],
                  itemsView: "complete",
                  status: "completed",
                  error: null,
                  startedAt: 1,
                  completedAt: 2,
                  durationMs: 100,
                },
              },
            });
          });
        }
      });

    const result = await runCodexAppServerSteeredTurn(createConfig(), "initial", "steer", {
      codexPath: "fake-codex",
      spawnProcess,
      requestTimeoutMs: 1000,
      steerDelayMs: 1,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.finalText).toBe("STEERED");
    expect(result.steerTurnId).toBe("turn-1");
    expect(requests.find((request) => request.method === "turn/steer")?.params).toMatchObject({
      threadId: "thread-1",
      expectedTurnId: "turn-1",
    });
    expect(requests.find((request) => request.method === "turn/steer")?.params.input[0].text).toBe("steer");
  });
});

function createConfig(): TeleCodeConfig {
  return {
    telegramBotToken: "bot-token",
    telegramAllowedUserIds: [123],
    telegramAllowedUserIdSet: new Set([123]),
    workspace: "/workspace/base",
    maxFileSize: 20 * 1024 * 1024,
    codexApiKey: "codex-key",
    codexModel: "gpt-5.5",
    codexBackend: "sdk",
    codexAppServerPath: undefined,
    codexSandboxMode: "workspace-write",
    codexApprovalPolicy: "never",
    launchProfiles: [createDefaultLaunchProfile("workspace-write", "never")],
    defaultLaunchProfileId: "default",
    enableUnsafeLaunchProfiles: false,
    toolVerbosity: "summary",
    streamAssistantText: false,
    progressDelivery: "messages",
    showTurnTokenUsage: false,
    enableTelegramLogin: true,
    enableTelegramReactions: false,
  };
}
