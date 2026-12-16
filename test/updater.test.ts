import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createBot } from "../src/bot.js";
import type { TeleCodeConfig } from "../src/config.js";
import { createDefaultLaunchProfile } from "../src/codex-launch.js";
import { SessionRegistry } from "../src/session-registry.js";
import {
  applyProviderUpdates,
  applyTeleCodeUpdate,
  checkForUpdates,
  formatProviderUpdateResult,
  formatUpdateCheckReport,
  type CommandResult,
  type CommandRunner,
} from "../src/updater.js";

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "telecode-updater-test-"));
  tempDirs.push(dir);
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "telecodeide",
      version: "0.1.0",
      dependencies: {
        "@openai/codex-sdk": "0.169.0",
        "@anthropic-ai/claude-agent-sdk": "0.3.322",
      },
    }, null, 2),
    "utf8",
  );
  writeFileSync(path.join(dir, "package-lock.json"), '{"lockfileVersion":3,"before":true}\n', "utf8");
  return dir;
}

function ok(stdout = "", stderr = ""): CommandResult {
  return { code: 0, stdout, stderr };
}

function fail(stderr = "boom", code = 1): CommandResult {
  return { code, stdout: "", stderr };
}

function createFakeRunner(handlers: {
  dirty?: string;
  ahead?: number;
  behind?: number;
  incoming?: string[];
  changedFiles?: string[];
  codexLatest?: string;
  claudeSdkLatest?: string;
  claudeCliInstalled?: string;
  claudeCliLatest?: string;
  codexCliInstalled?: string;
  agyBefore?: string;
  agyAfter?: string;
  failBuildOnce?: boolean;
  failProviderBuild?: boolean;
  upstreamFull?: string;
} = {}): { runner: CommandRunner; calls: Array<{ command: string; args: string[] }> } {
  const calls: Array<{ command: string; args: string[] }> = [];
  let currentShort = "1111111";
  let currentFull = "1111111111111111111111111111111111111111";
  const upstreamShort = "2222222";
  const upstreamFull = handlers.upstreamFull ?? "2222222222222222222222222222222222222222";
  let behind = handlers.behind ?? 2;
  const ahead = handlers.ahead ?? 0;
  let buildAttempts = 0;
  let agyUpdated = false;
  let claudeUpdated = false;

  const runner: CommandRunner = async (command, args) => {
    calls.push({ command, args });
    const joined = `${command} ${args.join(" ")}`;

    if (command === "git") {
      if (args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") return ok("true\n");
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref" && args[2] === "HEAD") return ok("main\n");
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref" && args[2] === "--symbolic-full-name") return ok("origin/main\n");
      if (args[0] === "rev-parse" && args[1] === "--short" && args[2] === "HEAD") return ok(`${currentShort}\n`);
      if (args[0] === "rev-parse" && args[1] === "HEAD") return ok(`${currentFull}\n`);
      if (args[0] === "rev-parse" && args[1] === "--short") return ok(`${upstreamShort}\n`);
      if (args[0] === "rev-parse") return ok(`${upstreamFull}\n`);
      if (args[0] === "status") return ok(handlers.dirty ?? "");
      if (args[0] === "fetch") return ok();
      if (args[0] === "rev-list") return ok(`${ahead}\t${behind}\n`);
      if (args[0] === "log") return ok((handlers.incoming ?? ["2222222 Add updater", "1a1a1a1 Fix sessions"]).join("\n") + "\n");
      if (args[0] === "diff") return ok((handlers.changedFiles ?? ["package.json", "src/bot.ts"]).join("\n") + "\n");
      if (args[0] === "merge" && args[1] === "--ff-only") {
        currentShort = upstreamShort;
        currentFull = upstreamFull;
        behind = 0;
        return ok("Fast-forward\n");
      }
      if (args[0] === "reset" && args[1] === "--hard") {
        currentShort = "1111111";
        currentFull = "1111111111111111111111111111111111111111";
        behind = handlers.behind ?? 2;
        return ok();
      }
    }

    if (command === "npm" || command === "npm.cmd") {
      if (args[0] === "view" && args[1] === "@openai/codex-sdk") return ok(`${handlers.codexLatest ?? "0.178.0"}\n`);
      if (args[0] === "view" && args[1] === "@anthropic-ai/claude-agent-sdk") return ok(`${handlers.claudeSdkLatest ?? "0.3.348"}\n`);
      if (args[0] === "view" && args[1] === "@anthropic-ai/claude-code") return ok(`${handlers.claudeCliLatest ?? "2.1.348"}\n`);
      if (args[0] === "install") return ok("installed\n");
      if (args[0] === "run" && args[1] === "build") {
        buildAttempts += 1;
        if ((handlers.failBuildOnce || handlers.failProviderBuild) && buildAttempts === 1) {
          return fail("TS2304: broken build");
        }
        return ok("built\n");
      }
      if (args[0] === "test") return ok("all green\n");
    }

    if (command.includes("claude")) {
      if (args[0] === "--version") {
        const version = claudeUpdated ? (handlers.claudeCliLatest ?? "2.1.348") : (handlers.claudeCliInstalled ?? "2.1.322");
        return ok(`${version} (Claude Code)\n`);
      }
      if (args[0] === "install" || args[0] === "update") {
        claudeUpdated = true;
        return ok("updated\n");
      }
    }

    if (command.includes("codex")) {
      if (args[0] === "--version") return ok(`codex-cli ${handlers.codexCliInstalled ?? "0.164.0"}\n`);
    }

    if (command.includes("agy")) {
      if (args[0] === "--version") {
        return ok(`${agyUpdated ? (handlers.agyAfter ?? "1.5.32") : (handlers.agyBefore ?? "1.5.31")}\n`);
      }
      if (args[0] === "update") {
        agyUpdated = true;
        return ok("updated\n");
      }
    }

    return fail(`Unexpected command: ${joined}`);
  };

  return { runner, calls };
}

function makeBotConfig(workspace: string, overrides: Partial<TeleCodeConfig> = {}): TeleCodeConfig {
  const defaultProfile = createDefaultLaunchProfile("workspace-write", "never");
  return {
    telegramBotToken: "123456:TEST_TOKEN",
    telegramAllowedUserIds: [42],
    telegramAllowedUserIdSet: new Set([42]),
    workspace,
    maxFileSize: 1024 * 1024,
    codexBackend: "app-server",
    codexSandboxMode: "workspace-write",
    codexApprovalPolicy: "never",
    launchProfiles: [defaultProfile],
    defaultLaunchProfileId: defaultProfile.id,
    enableUnsafeLaunchProfiles: false,
    toolVerbosity: "summary",
    streamAssistantText: false,
    progressDelivery: "messages",
    showTurnTokenUsage: false,
    enableTelegramLogin: true,
    enableTelegramReactions: false,
    enableClaudeProvider: false,
    enableAntigravityProvider: false,
    claudeBin: "claude",
    claudeConfigDir: path.join(workspace, ".claude-config"),
    claudeStrictMcpConfig: true,
    claudeDefaultModel: "sonnet",
    claudeWorkspace: workspace,
    claudePermissionMode: "acceptEdits",
    claudeLargeSessionResume: "summary",
    claudeTurnIdleTimeoutSeconds: 60,
    claudeContextWindow: 200000,
    claudeAutoCompactWindow: 200000,
    claudeParkIdleMs: 0,
    claudeBackend: "sdk",
    autoUpdateMode: "off",
    autoUpdateIntervalMinutes: 360,
    ...overrides,
  };
}

function textUpdate(updateId: number, text: string, userId = 42, chatId = 42) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: "private" as const, first_name: "Owner" },
      from: { id: userId, is_bot: false, first_name: "Owner" },
      text,
      entities: text.startsWith("/") ? [{ offset: 0, length: text.split(/\s+/)[0]!.length, type: "bot_command" as const }] : undefined,
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("TeleCode updater engine", () => {
  it("reports incoming commits and available provider upgrades cleanly", async () => {
    const repoDir = makeTempRepo();
    const { runner } = createFakeRunner({ behind: 2, codexLatest: "0.178.0", claudeSdkLatest: "0.3.348" });
    const report = await checkForUpdates({ repoDir, runner, platform: "linux", claudeBin: "claude", antigravityBin: "agy" });
    expect(report.repo.behind).toBe(2);
    expect(report.repo.incomingCommits).toHaveLength(2);
    expect(report.providers.find((p) => p.id === "codex-sdk")?.updateAvailable).toBe(true);
    expect(report.providers.find((p) => p.id === "claude-sdk")?.updateAvailable).toBe(true);

    const formatted = formatUpdateCheckReport(report, { autoUpdateMode: "off", restartConfigured: false });
    expect(formatted).toContain("2 updates available on origin/main");
    expect(formatted).toContain("Codex SDK (bundled): 0.169.0 to 0.178.0 available");
    expect(formatted).toContain("Auto-update mode: off. Restart: manual.");
    expect(formatted).toContain("/update apply");
    expect(formatted).toContain("/update providers");
  });

  it("blocks TeleCode updates when the working tree is dirty or diverged", async () => {
    const repoDir = makeTempRepo();
    const dirty = createFakeRunner({ dirty: " M src/bot.ts\n" });
    const dirtyResult = await applyTeleCodeUpdate({ repoDir, runner: dirty.runner, platform: "linux" });
    expect(dirtyResult.status).toBe("blocked");
    expect(dirtyResult.message).toContain("uncommitted changes");
    expect(dirty.calls.some((call) => call.args[0] === "merge")).toBe(false);

    const diverged = createFakeRunner({ ahead: 1, behind: 2 });
    const divergedResult = await applyTeleCodeUpdate({ repoDir, runner: diverged.runner, platform: "linux" });
    expect(divergedResult.status).toBe("blocked");
    expect(divergedResult.message).toContain("1 local commit ahead");
  });

  it("fast-forwards, installs changed dependencies, and rebuilds on clean update", async () => {
    const repoDir = makeTempRepo();
    const { runner, calls } = createFakeRunner({ behind: 2, changedFiles: ["package.json", "src/bot.ts"] });
    const result = await applyTeleCodeUpdate({ repoDir, runner, platform: "linux" });
    expect(result.status).toBe("updated");
    expect(result.beforeCommit).toBe("1111111");
    expect(result.afterCommit).toBe("2222222");
    expect(result.installedDependencies).toBe(true);
    expect(result.restartNeeded).toBe(true);
    expect(calls.some((call) => call.command === "git" && call.args[0] === "merge" && call.args[1] === "--ff-only")).toBe(true);
    expect(calls.some((call) => call.command === "npm" && call.args[0] === "install")).toBe(true);
    expect(calls.some((call) => call.command === "npm" && call.args[0] === "run" && call.args[1] === "build")).toBe(true);
  });

  it("rolls back git checkout and restores build when npm run build fails", async () => {
    const repoDir = makeTempRepo();
    const { runner, calls } = createFakeRunner({ behind: 1, failBuildOnce: true });
    const result = await applyTeleCodeUpdate({ repoDir, runner, platform: "linux" });
    expect(result.status).toBe("rolled-back");
    expect(result.restartNeeded).toBe(false);
    expect(result.message).toContain("rolled back to 1111111");
    expect(calls.some((call) => call.command === "git" && call.args[0] === "reset" && call.args[1] === "--hard")).toBe(true);
  });

  it("updates provider SDKs and host CLIs and rolls back manifests if SDK build fails", async () => {
    const repoDir = makeTempRepo();
    const happy = createFakeRunner({ codexLatest: "0.178.0", claudeSdkLatest: "0.3.348", agyBefore: "1.5.31", agyAfter: "1.5.32" });
    const okResult = await applyProviderUpdates({ repoDir, runner: happy.runner, platform: "linux", claudeBin: "claude", antigravityBin: "agy" });
    expect(okResult.status).toBe("updated");
    expect(okResult.sdkChanged).toBe(true);
    expect(okResult.restartNeeded).toBe(true);
    const rendered = formatProviderUpdateResult(okResult);
    expect(rendered).toContain("Codex SDK (bundled): 0.169.0 to 0.178.0");
    expect(rendered).toContain("Antigravity CLI (agy): 1.5.31 to 1.5.32");

    const beforePkg = readFileSync(path.join(repoDir, "package.json"), "utf8");
    const broken = createFakeRunner({ codexLatest: "0.178.0", claudeSdkLatest: "0.3.348", failProviderBuild: true });
    const rolledBack = await applyProviderUpdates({ repoDir, runner: broken.runner, platform: "linux", claudeBin: "claude", antigravityBin: "agy" });
    expect(rolledBack.status).toBe("rolled-back");
    expect(rolledBack.restartNeeded).toBe(false);
    expect(readFileSync(path.join(repoDir, "package.json"), "utf8")).toBe(beforePkg);
  });
});

describe("Telegram /update command and opt-in auto-updater", () => {
  async function createTestBotWithUpdater(
    configOverrides: Partial<TeleCodeConfig>,
    runner: CommandRunner,
    repoDir: string,
  ) {
    const workspace = mkdtempSync(path.join(tmpdir(), "telecode-updater-ws-"));
    tempDirs.push(workspace);
    const config = makeBotConfig(workspace, configOverrides);
    const registry = new SessionRegistry(config);
    const bot = createBot(config, registry, {
      updaterRunner: runner,
      updaterRepoDir: repoDir,
      onRestartExit: vi.fn(),
    });
    const sent: string[] = [];
    bot.api.config.use(async (prev, method, payload, signal) => {
      if (method === "sendMessage") {
        const chatId = Number((payload as { chat_id?: number }).chat_id ?? 0);
        if (chatId < 0) {
          return prev(method, payload, signal);
        }
        sent.push(String((payload as { text?: string }).text ?? ""));
        return { ok: true, result: { message_id: sent.length, chat: { id: 42, type: "private" }, date: 0, text: "" } } as never;
      }
      return { ok: true, result: true } as never;
    });
    bot.botInfo = {
      id: 999,
      is_bot: true,
      first_name: "TeleCode",
      username: "telecode_test_bot",
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
    };
    return { bot, sent, registry, workspace };
  }

  it("handles /update check, /update apply, and /update providers from Telegram", async () => {
    const repoDir = makeTempRepo();
    const { runner } = createFakeRunner({ behind: 1, incoming: ["2222222 New release"] });
    const { bot, sent, registry } = await createTestBotWithUpdater({ autoUpdateMode: "off" }, runner, repoDir);
    try {
      await bot.handleUpdate(textUpdate(1, "/update"));
      expect(sent.at(-1)).toContain("1 update available on origin/main");
      expect(sent.at(-1)).toContain("Codex SDK (bundled): 0.169.0 to 0.178.0 available");

      await bot.handleUpdate(textUpdate(2, "/update apply"));
      expect(sent.at(-1)).toContain("Updated TeleCode from 1111111 to 2222222");
      expect(sent.at(-1)).toContain("No TELECODE_RESTART_CMD configured");

      await bot.handleUpdate(textUpdate(3, "/update providers"));
      expect(sent.at(-1)).toContain("Provider updates finished");
      expect(sent.at(-1)).toContain("Codex SDK (bundled): 0.169.0 to 0.178.0");
    } finally {
      await bot.disposeProviders();
      registry.disposeAll();
    }
  });

  it("deduplicates notify auto-updates per upstream commit and stays silent when mode is off", async () => {
    const repoDir = makeTempRepo();
    const { runner } = createFakeRunner({ behind: 2, upstreamFull: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });

    const offBot = await createTestBotWithUpdater({ autoUpdateMode: "off" }, runner, repoDir);
    try {
      await offBot.bot.runAutoUpdateTick();
      expect(offBot.sent).toHaveLength(0);
    } finally {
      await offBot.bot.disposeProviders();
      offBot.registry.disposeAll();
    }

    const notifyBot = await createTestBotWithUpdater({ autoUpdateMode: "notify" }, runner, repoDir);
    try {
      await notifyBot.bot.runAutoUpdateTick();
      expect(notifyBot.sent).toHaveLength(1);
      expect(notifyBot.sent[0]).toContain("TeleCode update available on origin/main");
      await notifyBot.bot.runAutoUpdateTick();
      expect(notifyBot.sent).toHaveLength(1);
    } finally {
      await notifyBot.bot.disposeProviders();
      notifyBot.registry.disposeAll();
    }
  });

  it("applies TeleCode updates when idle in apply mode and does not loop on a failed commit", async () => {
    const repoDir = makeTempRepo();
    const okRun = createFakeRunner({ behind: 1, upstreamFull: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" });
    const applyBot = await createTestBotWithUpdater({ autoUpdateMode: "apply" }, okRun.runner, repoDir);
    try {
      await applyBot.bot.runAutoUpdateTick();
      expect(applyBot.sent).toHaveLength(1);
      expect(applyBot.sent[0]).toContain("Updated TeleCode from 1111111 to 2222222");
    } finally {
      await applyBot.bot.disposeProviders();
      applyBot.registry.disposeAll();
    }

    const failingRun = createFakeRunner({ behind: 1, failBuildOnce: true, upstreamFull: "cccccccccccccccccccccccccccccccccccccccc" });
    const failBot = await createTestBotWithUpdater({ autoUpdateMode: "apply" }, failingRun.runner, repoDir);
    try {
      await failBot.bot.runAutoUpdateTick();
      expect(failBot.sent).toHaveLength(1);
      expect(failBot.sent[0]).toContain("rolled back");
      const callsAfterFirst = failingRun.calls.length;
      await failBot.bot.runAutoUpdateTick();
      expect(failBot.sent).toHaveLength(1);
      // Second tick checked status and skipped retrying the known-failed commit without merging again.
      expect(failingRun.calls.slice(callsAfterFirst).some((call) => call.args[0] === "merge")).toBe(false);
    } finally {
      await failBot.bot.disposeProviders();
      failBot.registry.disposeAll();
    }
  });

  it("blocks WhatsApp guests from running /update", async () => {
    const repoDir = makeTempRepo();
    const { runner, calls } = createFakeRunner({ behind: 1 });
    const { bot, registry, workspace } = await createTestBotWithUpdater({ autoUpdateMode: "off" }, runner, repoDir);
    const guestOutput: string[] = [];
    const guestPort = {
      kind: "whatsapp" as const,
      account: "owner-1",
      chat: "guest-1@s.whatsapp.net",
      label: "WhatsApp",
      documentLimit: 1000,
      authorize: () => true,
      instructions: "",
      grant: {
        name: "Guest",
        workspace,
        agents: ["codex"],
      },
      sendText: async (text: string) => {
        guestOutput.push(text);
        return `WA-${guestOutput.length}`;
      },
      sendDocument: async () => "WA-DOC",
    };
    try {
      await bot.channels.dispatch(bot, guestPort, "/update apply");
      expect(guestOutput.at(-1)).toContain("not available");
      expect(calls).toHaveLength(0);
    } finally {
      await bot.disposeProviders();
      registry.disposeAll();
    }
  });
});
