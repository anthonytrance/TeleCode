import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDefaultLaunchProfile } from "../src/codex-launch.js";
import type { TeleCodeConfig } from "../src/config.js";
import type { ChannelPort } from "../src/channel-router.js";
import {
  LimitResetCoordinator,
  parseLimitResetArgument,
  type LimitResetDeps,
} from "../src/limit-resets.js";
import {
  formatClaudeUsageReport,
  parseClaudeCedarEmberStatus,
  parseClaudeJuniperTideStatus,
  type ClaudeUsageData,
  type ClaudeUsageResponse,
} from "../src/providers/claude-usage.js";
import { SessionRegistry } from "../src/session-registry.js";
import type { HermesRuntime } from "../src/providers/hermes-runtime.js";

vi.mock("../src/codex-backend.js", () => ({
  createCodexSession: vi.fn(() => {
    throw new Error("Codex session should not be started in limit reset tests");
  }),
}));

vi.mock("../src/startup-safety.js", () => ({
  findRunningClaudeTelegramPluginProcesses: vi.fn(async () => []),
}));

import { createBot } from "../src/bot.js";

function createTestConfig(workspace: string): TeleCodeConfig {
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
    enableClaudeProvider: true,
    claudeBin: "claude",
    claudeConfigDir: path.join(workspace, ".claude-config"),
    claudeStrictMcpConfig: false,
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

function makeClaudeUsageData(usage: ClaudeUsageResponse, now = new Date("2026-12-18T12:00:00Z")): ClaudeUsageData {
  return {
    usage,
    cedarEmber: parseClaudeCedarEmberStatus(usage.cedar_ember),
    juniperTide: parseClaudeJuniperTideStatus(usage.juniper_tide),
    report: formatClaudeUsageReport(usage, now),
  };
}

function makeCodexLivePayload(overrides: {
  fiveHourUsed?: number;
  weeklyUsed?: number;
  ordinaryUsageAllowed?: boolean | null;
  availableCount?: number;
  creditId?: string;
} = {}) {
  const availableCount = overrides.availableCount ?? 1;
  return {
    ordinaryUsageAllowed: overrides.ordinaryUsageAllowed ?? false,
    rateLimits: {
      primary: { usedPercent: overrides.fiveHourUsed ?? 15, windowDurationMins: 300, resetsAt: 1797950000 },
      secondary: { usedPercent: overrides.weeklyUsed ?? 100, windowDurationMins: 10080, resetsAt: 1797998580 },
      planType: "plus",
      credits: { hasCredits: false, unlimited: false, balance: "0" },
    },
    rateLimitResetCredits: {
      availableCount,
      credits: availableCount > 0
        ? [
            {
              id: overrides.creditId ?? "RateLimitResetCredit_test_1",
              resetType: "codexRateLimits",
              status: "available",
              grantedAt: 1795672071,
              expiresAt: 1798264071,
              title: "Full reset (Weekly + 5 hr)",
              description: "One free rate limit reset.",
            },
          ]
        : [],
    },
  };
}

describe("parseLimitResetArgument", () => {
  it("defaults to active provider for Codex/Claude and both providers for Antigravity/Hermes", () => {
    expect(parseLimitResetArgument("", "codex")).toEqual({ kind: "inspect", providers: ["codex"] });
    expect(parseLimitResetArgument("", "claude")).toEqual({ kind: "inspect", providers: ["claude"] });
    expect(parseLimitResetArgument("", "antigravity")).toEqual({ kind: "inspect", providers: ["codex", "claude"] });
    expect(parseLimitResetArgument("", "hermes")).toEqual({ kind: "inspect", providers: ["codex", "claude"] });
  });

  it("parses provider aliases, confirm, cancel, help, and invalid arguments", () => {
    expect(parseLimitResetArgument("chatgpt", "claude")).toEqual({ kind: "inspect", providers: ["codex"] });
    expect(parseLimitResetArgument("anthropic", "codex")).toEqual({ kind: "inspect", providers: ["claude"] });
    expect(parseLimitResetArgument("both", "codex")).toEqual({ kind: "inspect", providers: ["codex", "claude"] });
    expect(parseLimitResetArgument("confirm", "codex")).toEqual({ kind: "confirm", selector: undefined });
    expect(parseLimitResetArgument("confirm codex", "codex")).toEqual({ kind: "confirm", selector: "codex" });
    expect(parseLimitResetArgument("cancel", "codex")).toEqual({ kind: "cancel" });
    expect(parseLimitResetArgument("help", "codex")).toEqual({ kind: "help" });
    expect(parseLimitResetArgument("mystery", "codex")).toEqual({ kind: "invalid", raw: "mystery" });
  });
});

describe("LimitResetCoordinator", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "telecode-limit-reset-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("includes weekly-date-shift warning and early-use warning when Codex weekly quota is not exhausted", async () => {
    const config = createTestConfig(tempDir);
    let idCounter = 1;
    const coordinator = new LimitResetCoordinator(config, {
      readCodexRateLimits: vi.fn(async () => makeCodexLivePayload({
        weeklyUsed: 42,
        ordinaryUsageAllowed: true,
      })),
      createId: () => `offer00${idCounter++}`,
      createUuid: () => "uuid-codex-1",
    });

    const result = await coordinator.inspect("123", ["codex"]);
    expect(result.offers).toHaveLength(1);
    expect(result.text).toContain("moves your weekly reset date to 7 days from now");
    expect(result.text).toContain("42.0% used (58.0% left)");
    expect(result.text).toContain("spend this credit early");
    expect(result.offers[0].spec).toMatchObject({
      provider: "codex",
      creditId: "RateLimitResetCredit_test_1",
      idempotencyKey: "uuid-codex-1",
    });
  });

  it("enforces expiry, wrong-context protection, single-use consumption, and post-reset refresh resilience", async () => {
    const config = createTestConfig(tempDir);
    let nowMs = Date.parse("2026-12-18T12:00:00Z");
    let readCall = 0;
    const consumeCodex = vi.fn(async () => ({ outcome: "reset" as const }));
    const readCodex = vi.fn(async () => {
      readCall += 1;
      if (readCall === 1) {
        return makeCodexLivePayload({ weeklyUsed: 100, ordinaryUsageAllowed: false });
      }
      throw new Error("temporary app-server hiccup");
    });

    const coordinator = new LimitResetCoordinator(config, {
      readCodexRateLimits: readCodex,
      consumeCodexResetCredit: consumeCodex,
      now: () => new Date(nowMs),
      offerTtlMs: 120_000,
      createId: () => "abcdef012345",
      createUuid: () => "idem-key-1",
    });

    const inspected = await coordinator.inspect("123", ["codex"]);
    expect(inspected.offers).toHaveLength(1);
    expect(inspected.text).not.toContain("spend this credit early");

    // Wrong context cannot confirm or cancel
    const wrongContext = await coordinator.confirmOffer("abcdef012345", "999");
    expect(wrongContext.status).toBe("wrong_context");
    expect(consumeCodex).not.toHaveBeenCalled();

    // Valid confirmation executes once and keeps success even when post-reset refresh throws
    const confirmed = await coordinator.confirmOffer("abcdef012345", "123");
    expect(confirmed.ok).toBe(true);
    expect(confirmed.codexOutcome).toBe("reset");
    expect(confirmed.text).toContain("Codex limit reset succeeded");
    expect(confirmed.text).toContain("Could not refresh updated Codex usage right away");
    expect(consumeCodex).toHaveBeenCalledTimes(1);
    expect(consumeCodex).toHaveBeenCalledWith(config, {
      idempotencyKey: "idem-key-1",
      creditId: "RateLimitResetCredit_test_1",
    });

    // Duplicate confirm is rejected and does NOT call Codex again
    const duplicate = await coordinator.confirmOffer("abcdef012345", "123");
    expect(duplicate.ok).toBe(false);
    expect(duplicate.status).toBe("not_found");
    expect(consumeCodex).toHaveBeenCalledTimes(1);

    // Expired offer is rejected
    readCall = 0;
    const second = await coordinator.inspect("123", ["codex"]);
    expect(second.offers).toHaveLength(1);
    nowMs += 120_001;
    const expired = await coordinator.confirmOffer(second.offers[0].id, "123");
    expect(expired.status).toBe("expired");
    expect(consumeCodex).toHaveBeenCalledTimes(1);
  });

  it("blocks concurrent in-flight resets for the same provider", async () => {
    const config = createTestConfig(tempDir);
    let releaseReset: (() => void) | undefined;
    const consumeCodex = vi.fn(
      () => new Promise<{ outcome: "reset" }>((resolve) => {
        releaseReset = () => resolve({ outcome: "reset" });
      }),
    );

    let seq = 1;
    const coordinator = new LimitResetCoordinator(config, {
      readCodexRateLimits: vi.fn(async () => makeCodexLivePayload()),
      consumeCodexResetCredit: consumeCodex,
      createId: () => `offer${seq++}`,
      createUuid: () => `uuid-${seq}`,
    });

    const first = await coordinator.inspect("lane-a", ["codex"]);
    const second = await coordinator.inspect("lane-b", ["codex"]);

    const pendingFirst = coordinator.confirmOffer(first.offers[0].id, "lane-a");
    const blockedSecond = await coordinator.confirmOffer(second.offers[0].id, "lane-b");
    expect(blockedSecond.status).toBe("busy");
    expect(consumeCodex).toHaveBeenCalledTimes(1);

    releaseReset?.();
    const finishedFirst = await pendingFirst;
    expect(finishedFirst.ok).toBe(true);
  });

  it("reports unavailable Claude reasons and redeems both cedar_ember and juniper_tide when available", async () => {
    const config = createTestConfig(tempDir);
    let claudeState = makeClaudeUsageData({
      five_hour: { utilization: 100, resets_at: "2026-12-18T13:10:00Z" },
      seven_day: { utilization: 49, resets_at: "2026-12-23T09:00:00Z" },
      extra_usage: { is_enabled: true },
      cedar_ember: { eligible: false, ineligible_reason: "no_grant", at_limit: true, grants: [] },
      juniper_tide: { eligible: false, ineligible_reason: "extra_usage", available: false, resets_per_week: 1 },
    });

    const claimClaude = vi.fn(async ({ target }: { target: { program: string } }) => ({
      program: target.program as "cedar_ember" | "juniper_tide",
      status: "reset" as const,
      resetsLeft: 0,
      cleared: target.program === "cedar_ember" ? ["five_hour", "seven_day"] : ["five_hour"],
    }));

    let seq = 1;
    const coordinator = new LimitResetCoordinator(config, {
      readClaudeUsageData: vi.fn(async () => claudeState),
      claimClaudeReset: claimClaude,
      createId: () => `cloffer${seq++}`,
      createUuid: () => `req-uuid-${seq}`,
      now: () => new Date("2026-12-18T12:00:00Z"),
    });

    // When unavailable, clearly explain both reasons and produce no offers
    const unavailable = await coordinator.inspect("123", ["claude"]);
    expect(unavailable.offers).toHaveLength(0);
    expect(unavailable.text).toContain("no banked grant on account");
    expect(unavailable.text).toContain("extra usage is enabled on this account");

    // When both cedar_ember and juniper_tide are usable, create two offers and allow disambiguated text confirmation
    claudeState = makeClaudeUsageData({
      five_hour: { utilization: 100, resets_at: "2026-12-18T13:10:00Z" },
      seven_day: { utilization: 80, resets_at: "2026-12-23T09:00:00Z" },
      extra_usage: { is_enabled: false },
      cedar_ember: {
        eligible: true,
        ineligible_reason: null,
        at_limit: true,
        next_grant_id: "promo_full",
        grants: [
          {
            id: "promo_full",
            label: "Promo Full Reset",
            resets_total: 1,
            resets_left: 1,
            ends_at: "2026-12-31T00:00:00Z",
            clears: ["five_hour", "seven_day"],
            paused: false,
            usable_now: true,
            use_requires_limit: true,
            blocking: [],
          },
        ],
      },
      juniper_tide: {
        eligible: true,
        ineligible_reason: null,
        in_experiment: true,
        arm: "reset",
        available: true,
        resets_per_week: 1,
      },
    });

    const available = await coordinator.inspect("123", ["claude"]);
    expect(available.offers).toHaveLength(2);
    expect(available.text).toContain("Option 1:");
    expect(available.text).toContain("Option 2:");

    // Bare confirm without selector asks user to disambiguate
    const ambiguous = await coordinator.confirmByText("123");
    expect(ambiguous.status).toBe("ambiguous");
    expect(claimClaude).not.toHaveBeenCalled();

    // Confirming "session" redeems juniper_tide
    const juniperOutcome = await coordinator.confirmByText("123", "session");
    expect(juniperOutcome.ok).toBe(true);
    expect(juniperOutcome.text).toContain("Claude weekly 5-hour session reset succeeded");
    expect(claimClaude).toHaveBeenCalledWith(expect.objectContaining({
      target: { program: "juniper_tide" },
    }));

    // Confirming remaining banked offer redeems cedar_ember with grantId + requestId
    const cedarOutcome = await coordinator.confirmByText("123");
    expect(cedarOutcome.ok).toBe(true);
    expect(cedarOutcome.text).toContain("Promo Full Reset");
    expect(claimClaude).toHaveBeenCalledWith(expect.objectContaining({
      target: expect.objectContaining({
        program: "cedar_ember",
        grantId: "promo_full",
      }),
    }));
  });
});

describe("TeleCode bot /limit_reset and /usage integration", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "telecode-limit-reset-bot-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function createHarness(deps: LimitResetDeps, hermesRuntime?: HermesRuntime) {
    const config = createTestConfig(tempDir);
    const registry = new SessionRegistry(config);
    const bot = createBot(config, registry, {
      limitResetDeps: deps,
      hermesRuntime,
    });
    const sent: Array<{
      method: string;
      text?: string;
      replyMarkup?: { inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>> };
      callbackText?: string;
    }> = [];
    let nextMessageId = 10;

    bot.api.config.use(async (prev, method, payload: Record<string, unknown>, signal) => {
      if (
        Number(payload.chat_id) <= -8_000_000_000_000_000
        || String(payload.callback_query_id ?? "").startsWith("telecode-channel:")
      ) {
        return prev(method, payload, signal);
      }
      if (method === "sendMessage") {
        sent.push({
          method,
          text: String(payload.text ?? ""),
          replyMarkup: payload.reply_markup as typeof sent[number]["replyMarkup"],
        });
        return {
          ok: true,
          result: {
            message_id: nextMessageId++,
            date: 1,
            chat: { id: 123, type: "private" },
            from: { id: 999, is_bot: true, first_name: "TeleCode" },
            text: String(payload.text ?? ""),
          },
        };
      }
      if (method === "editMessageText") {
        sent.push({
          method,
          text: String(payload.text ?? ""),
          replyMarkup: payload.reply_markup as typeof sent[number]["replyMarkup"],
        });
        return { ok: true, result: true };
      }
      if (method === "answerCallbackQuery") {
        sent.push({ method, callbackText: payload.text ? String(payload.text) : undefined });
        return { ok: true, result: true };
      }
      if (method === "sendChatAction" || method === "setMessageReaction") {
        return { ok: true, result: true };
      }
      throw new Error(`Unhandled Telegram API method in limit-reset test: ${method}`);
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

    return { bot, registry, sent };
  }

  function makeTextUpdate(updateId: number, text: string) {
    const commandMatch = /^\/[a-zA-Z0-9_]+(?:@\w+)?(?=\s|$)/.exec(text);
    return {
      update_id: updateId,
      message: {
        message_id: updateId,
        date: 1,
        chat: { id: 123, type: "private" as const },
        from: { id: 123, is_bot: false, first_name: "Anthony" },
        text,
        entities: commandMatch
          ? [{ type: "bot_command" as const, offset: 0, length: commandMatch[0].length }]
          : undefined,
      },
    };
  }

  function makeCallbackUpdate(updateId: number, data: string, messageId = 10) {
    return {
      update_id: updateId,
      callback_query: {
        id: `cb-${updateId}`,
        from: { id: 123, is_bot: false, first_name: "Anthony" },
        chat_instance: "chat-123",
        data,
        message: {
          message_id: messageId,
          date: 1,
          chat: { id: 123, type: "private" as const },
          text: "confirm message",
        },
      },
    };
  }

  it("attaches a 2-step reset button on Codex /usage and redeems only after explicit button confirmation", async () => {
    let redeemed = false;
    const consumeCodex = vi.fn(async () => {
      redeemed = true;
      return { outcome: "reset" as const };
    });
    const readCodex = vi.fn(async () => makeCodexLivePayload({
      weeklyUsed: redeemed ? 0 : 100,
      fiveHourUsed: redeemed ? 0 : 15,
      ordinaryUsageAllowed: redeemed,
      availableCount: redeemed ? 0 : 1,
    }));

    const { bot, registry, sent } = createHarness({
      readCodexRateLimits: readCodex,
      consumeCodexResetCredit: consumeCodex,
      createId: () => "aabbcc112233",
      createUuid: () => "idem-bot-1",
    });

    try {
      // Step 1: /usage reports available reset and attaches limitreset_open:codex button (does NOT redeem)
      await bot.handleUpdate(makeTextUpdate(1, "/usage"));
      const usageMsg = sent.at(-1);
      expect(usageMsg?.text).toContain("Full limit resets available: 1");
      const openButton = usageMsg?.replyMarkup?.inline_keyboard?.flat()[0];
      expect(openButton?.callback_data).toBe("limitreset_open:codex");
      expect(consumeCodex).not.toHaveBeenCalled();

      // Step 2: tapping the /usage button opens the 2-step confirmation (still does NOT redeem)
      await bot.handleUpdate(makeCallbackUpdate(2, "limitreset_open:codex"));
      const confirmMsg = sent.at(-1);
      expect(confirmMsg?.text).toContain("moves your weekly reset date to 7 days from now");
      const buttons = confirmMsg?.replyMarkup?.inline_keyboard?.flat() ?? [];
      expect(buttons.map((b) => b.callback_data)).toEqual([
        "limitreset_go:aabbcc112233",
        "limitreset_no:aabbcc112233",
      ]);
      expect(consumeCodex).not.toHaveBeenCalled();

      // Step 3: tapping confirm redeems once and edits message with refreshed limits
      await bot.handleUpdate(makeCallbackUpdate(3, "limitreset_go:aabbcc112233", 11));
      expect(consumeCodex).toHaveBeenCalledTimes(1);
      const editMsg = sent.at(-1);
      expect(editMsg?.method).toBe("editMessageText");
      expect(editMsg?.text).toContain("Codex limit reset succeeded");
      expect(editMsg?.text).toContain("Weekly limit: 0.0% used");
      expect(editMsg?.replyMarkup).toBeUndefined();

      // Step 4: duplicate tap does not redeem again
      await bot.handleUpdate(makeCallbackUpdate(4, "limitreset_go:aabbcc112233", 11));
      expect(consumeCodex).toHaveBeenCalledTimes(1);
      expect(sent.at(-1)?.text).toContain("no longer active");

      // Step 5: opening confirmation and tapping Cancel aborts without redeeming
      redeemed = false;
      await bot.handleUpdate(makeTextUpdate(5, "/limit_reset codex"));
      await bot.handleUpdate(makeCallbackUpdate(6, "limitreset_no:aabbcc112233", 12));
      expect(consumeCodex).toHaveBeenCalledTimes(1);
      expect(sent.at(-1)?.text).toContain("Limit reset cancelled");
    } finally {
      await bot.disposeProviders();
      registry.disposeAll();
    }
  });

  it("routes /limit_reset and hyphenated /limit-reset from Claude, Antigravity, and Hermes lanes", async () => {
    const readCodex = vi.fn(async () => makeCodexLivePayload({ availableCount: 0, weeklyUsed: 20, ordinaryUsageAllowed: true }));
    const readClaude = vi.fn(async () => makeClaudeUsageData({
      five_hour: { utilization: 100, resets_at: "2026-12-18T13:10:00Z" },
      seven_day: { utilization: 49, resets_at: "2026-12-23T09:00:00Z" },
      cedar_ember: { eligible: false, ineligible_reason: "no_grant", at_limit: true, grants: [] },
      juniper_tide: { eligible: false, ineligible_reason: "extra_usage", available: false, resets_per_week: 1 },
    }));
    const hermesCommand = vi.fn(async () => ({ type: "reply" as const, output: "should not reach Hermes" }));
    const hermesRuntime = {
      external: () => undefined,
      command: hermesCommand,
      dispose: vi.fn(async () => {}),
    } as unknown as HermesRuntime;

    const { bot, registry, sent } = createHarness({
      readCodexRateLimits: readCodex,
      readClaudeUsageData: readClaude,
    }, hermesRuntime);

    try {
      // Claude lane: /limit-reset (hyphenated) reaches TeleCode directly
      registry.setActiveProvider("123", "claude");
      await bot.handleUpdate(makeTextUpdate(1, "/limit-reset"));
      expect(sent.at(-1)?.text).toContain("Claude limit resets:");
      expect(sent.at(-1)?.text).toContain("no banked grant on account");

      // Antigravity lane: bare /limit_reset checks both Codex and Claude
      registry.setActiveProvider("123", "antigravity");
      await bot.handleUpdate(makeTextUpdate(2, "/limit_reset"));
      expect(sent.at(-1)?.text).toContain("Codex (ChatGPT) limit resets:");
      expect(sent.at(-1)?.text).toContain("Claude limit resets:");

      // Hermes lane: /limit_reset bypasses Hermes native command dispatch
      registry.setActiveProvider("123", "hermes");
      await bot.handleUpdate(makeTextUpdate(3, "/limit_reset codex"));
      expect(sent.at(-1)?.text).toContain("Codex (ChatGPT) limit resets:");
      expect(hermesCommand).not.toHaveBeenCalled();
    } finally {
      await bot.disposeProviders();
      registry.disposeAll();
    }
  });

  it("supports text-only WhatsApp owner confirmation and blocks guests completely", async () => {
    const consumeCodex = vi.fn(async () => ({ outcome: "reset" as const }));
    const readCodex = vi.fn(async () => makeCodexLivePayload());
    const hermesRuntime = {
      available: () => true,
      external: () => undefined,
      create: vi.fn(async () => ({
        session_id: "hermes-guest-1",
        info: { model: "gpt", reasoning_effort: "" },
      })),
      dispose: vi.fn(async () => {}),
    } as unknown as HermesRuntime;

    const { bot, registry } = createHarness({
      readCodexRateLimits: readCodex,
      consumeCodexResetCredit: consumeCodex,
    }, hermesRuntime);

    const ownerOut: string[] = [];
    const ownerPort: ChannelPort = {
      kind: "whatsapp",
      account: "owner-acc",
      chat: "owner@s.whatsapp.net",
      label: "WhatsApp",
      documentLimit: 10_000_000,
      authorize: () => true,
      sendText: async (text) => {
        ownerOut.push(text);
        return `msg-${ownerOut.length}`;
      },
      sendDocument: async () => "doc-1",
    };

    const guestOut: string[] = [];
    const guestPort: ChannelPort = {
      kind: "whatsapp",
      account: "owner-acc",
      chat: "guest@s.whatsapp.net",
      label: "WhatsApp",
      documentLimit: 10_000_000,
      authorize: () => true,
      grant: {
        name: "Guest",
        workspace: tempDir,
        agents: ["hermes"],
      },
      sendText: async (text) => {
        guestOut.push(text);
        return `guest-${guestOut.length}`;
      },
      sendDocument: async () => "doc-2",
    };

    try {
      // Guest cannot inspect or redeem limit resets
      await bot.channels.dispatch(bot, guestPort, "/limit_reset codex");
      expect(readCodex).not.toHaveBeenCalled();
      expect(consumeCodex).not.toHaveBeenCalled();
      expect(guestOut.join("\n")).toMatch(/not available to you|owner/i);

      // Owner can inspect and confirm via plain text on WhatsApp
      await bot.channels.dispatch(bot, ownerPort, "/limit_reset codex");
      expect(ownerOut.at(-1)).toContain("/limit_reset confirm");
      expect(consumeCodex).not.toHaveBeenCalled();

      await bot.channels.dispatch(bot, ownerPort, "/limit_reset confirm");
      expect(consumeCodex).toHaveBeenCalledTimes(1);
      expect(ownerOut.at(-1)).toContain("Codex limit reset succeeded");
    } finally {
      await bot.disposeProviders();
      registry.disposeAll();
    }
  });
});
