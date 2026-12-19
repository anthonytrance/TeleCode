import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ChannelRouter, type ChannelPort } from "../src/channel-router.js";
import { deriveSessionTitle } from "../src/bot-ui.js";
import { deliveryLane } from "../src/context-key.js";
import { readClaudeTranscriptHistory } from "../src/providers/claude-transcript.js";
import {
  DEFAULT_COORDINATOR_FALLBACK_MODEL,
  TeleCodeCoordinator,
  buildCoordinatorTools,
  formatCoordinatorWorkerPrompt,
  invokeCoordinatorLlm,
  isQuotaOrUsageLimitError,
  parseCompletedCoordinatorResponse,
  parseCoordinatorModelSpec,
  resolvePermittedAgent,
  requiresExistingSession,
  type CoordinatorBackend,
  type CoordinatorLlmInvoker,
  type CoordinatorSessionSummary,
} from "../src/coordinator.js";
import { LiveAudio } from "../src/whatsapp/live-audio.js";
import { diffSessionSnapshotsForVoice } from "../src/whatsapp/voice-live.js";

function createMockBackend(overrides: Partial<CoordinatorBackend> = {}): {
  backend: CoordinatorBackend;
  started: Array<{ agent: string; prompt: string }>;
  steered: Array<{ sessionId?: string; prompt: string; steerIfBusy?: boolean; ownerApprovalQuote?: string }>;
  activated: Array<{ sessionId?: string; index?: number }>;
  stopped: Array<{ sessionId?: string; index?: number }>;
} {
  const started: Array<{ agent: string; prompt: string }> = [];
  const steered: Array<{ sessionId?: string; prompt: string; steerIfBusy?: boolean; ownerApprovalQuote?: string }> = [];
  const activated: Array<{ sessionId?: string; index?: number }> = [];
  const stopped: Array<{ sessionId?: string; index?: number }> = [];

  const sessions: CoordinatorSessionSummary[] = [
    {
      index: 1,
      sessionId: "sess-wa-voice",
      provider: "antigravity",
      agent: "antigravity",
      title: "WhatsApp Voice Bridge & Coordinator",
      status: "running",
      channel: "Telegram",
      updatedAt: Date.now() - 30_000,
      startedAt: Date.now() - 90_000,
      isCurrent: true,
      summary: "Building and testing TeleCode's WhatsApp GPT-Live coordinator.",
      latestActivity: "Running Vitest suite for coordinator.",
    },
    {
      index: 2,
      sessionId: "sess-video-ed",
      provider: "codex",
      agent: "codex",
      title: "Video Editor Skill Refactor",
      status: "idle",
      channel: "Telegram",
      updatedAt: Date.now() - 3_600_000,
      summary: "Refactored FFmpeg motion plan and caption timing.",
    },
    {
      index: 3,
      sessionId: "sess-social-ig",
      provider: "hermes",
      agent: "hermes:social",
      title: "Hermes social",
      status: "idle",
      channel: "WhatsApp",
      updatedAt: Date.now() - 7_200_000,
      summary: "Triaged Instagram comments for XiJaro & Pitch.",
    },
  ];

  const backend: CoordinatorBackend = {
    getPrincipal: (contextKey) => ({
      contextKey,
      isOwner: true,
      allowedAgents: ["codex", "claude", "antigravity", "hermes", "hermes:social"],
    }),
    listSessions: async () => ({
      active: sessions[0],
      items: sessions.slice(1),
    }),
    searchSessions: async (_ctx, query) => {
      const q = query.toLowerCase();
      const matches = sessions
        .filter((s) => `${s.title} ${s.summary ?? ""} ${s.agent}`.toLowerCase().includes(q))
        .map((s, idx) => ({
          index: idx + 1,
          sessionId: s.sessionId,
          provider: s.provider,
          agent: s.agent,
          title: s.title,
          status: s.status,
          updatedAt: s.updatedAt,
          snippet: s.summary,
        }));
      return {
        status: matches.length ? "ready" : "empty",
        totalMatches: matches.length,
        matches,
        message: matches.length ? `Found ${matches.length} sessions.` : "No matches.",
      };
    },
    readSessionStatus: async (_ctx, opts) => {
      const filter = opts?.filter?.toLowerCase();
      const filteredRunning = sessions.filter(
        (s) => s.status === "running" && (!filter || `${s.title} ${s.agent}`.toLowerCase().includes(filter)),
      );
      return {
        active: sessions[0],
        running: filteredRunning,
        recent: sessions,
        message: `${filteredRunning.length} running.`,
      };
    },
    startSession: async (_ctx, opts) => {
      started.push({ agent: opts.agent, prompt: opts.prompt });
      return {
        ok: true,
        action: "started",
        sessionId: `new-${started.length}`,
        provider: opts.agent.startsWith("hermes") ? "hermes" : opts.agent,
        agent: opts.agent,
        title: `New ${opts.agent} task`,
        message: `Started a new ${opts.agent} session.`,
      };
    },
    sendOrSteerSession: async (_ctx, opts) => {
      steered.push({
        sessionId: opts.sessionId,
        prompt: opts.prompt,
        steerIfBusy: opts.steerIfBusy,
        ...(opts.ownerApprovalQuote ? { ownerApprovalQuote: opts.ownerApprovalQuote } : {}),
      });
      return {
        ok: true,
        action: "steered",
        sessionId: opts.sessionId ?? "sess-wa-voice",
        provider: "antigravity",
        agent: "antigravity",
        title: "WhatsApp Voice Bridge & Coordinator",
        message: "Steered the running session without aborting it.",
      };
    },
    activateSession: async (_ctx, opts) => {
      activated.push(opts);
      const found = sessions.find((s) => s.sessionId === opts.sessionId) ?? sessions[1];
      return {
        ok: true,
        action: "activated",
        sessionId: found.sessionId,
        provider: found.provider,
        agent: found.agent,
        title: found.title,
        message: `Activated ${found.title}.`,
      };
    },
    stopSession: async (_ctx, opts) => {
      stopped.push(opts);
      return {
        ok: true,
        action: "stopped",
        sessionId: opts.sessionId,
        message: "Stopped requested session.",
      };
    },
    changeVoice: async (_ctx, voice) => ({
      ok: true,
      action: voice ? "voice_updated" : "noop",
      message: voice ? `Voice saved to ${voice}.` : "Current voice is coral.",
    }),
    ...overrides,
  };

  return { backend, started, steered, activated, stopped };
}

describe("TeleCodeCoordinator", () => {
  it.each([
    "Can you let the session about a dentist know that I have an email back? There are multiple sessions because you opened new sessions.",
    "Please reuse the earlier ones", "Tell the previous AGY session to continue", "Continue this on Claude",
    "Do not create a new session", "Send them now", "Ja", "Ja, dat mag", "Stuur ze nu toch gewoon eens",
    "Ga verder met de vorige sessie", "Yes, go ahead.",
  ])("blocks new workers for %s", async utterance => {
    const { backend, started } = createMockBackend();
    const coord = new TeleCodeCoordinator(backend, { invoker: async ({ tools }) => {
      expect(tools.some(t => t.name === "start_session")).toBe(false);
      return { text: "", toolCalls: [{ callId: "blocked", name: "start_session",
        argumentsJson: JSON.stringify({ agent: "claude", prompt: "Follow up" }) }] };
    } });
    const result = await coord.handleTurn({ contextKey: "123", channel: "voice", utterance });
    expect(started).toEqual([]);
    expect(result.reply).toMatch(/Which existing session|Welke bestaande sessie/);
  });

  it("allows explicit fresh sessions and derives titles from the task", () => {
    expect(requiresExistingSession("Start a new Claude session to review the old session")).toBe(false);
    expect(requiresExistingSession("Check the timing too", true)).toBe(true);
    for (const isOwner of [true, false]) {
      expect(deriveSessionTitle(formatCoordinatorWorkerPrompt("Review the mix", { isOwner }))).toBe("Review the mix");
    }
  });

  it("passes explicit model and effort choices through voice and text to new sessions only", async () => {
    const { backend } = createMockBackend();
    const start = vi.spyOn(backend, "startSession");
    const coord = new TeleCodeCoordinator(backend, { invoker: async ({ tools }) => {
      const properties = tools.find(t => t.name === "start_session")?.parameters.properties;
      expect(properties).toHaveProperty("reasoning_effort");
      expect(properties).toHaveProperty("model");
      return { text: "", toolCalls: [{ callId: "new", name: "start_session", argumentsJson: JSON.stringify({
        agent: "claude", model: "opus", reasoning_effort: "HIGH", prompt: "Check the mix",
      }) }] };
    } });
    for (const channel of ["voice", "telegram"] as const) {
      await coord.handleTurn({ contextKey: "123", channel, utterance: "Start a new Claude session using Opus, high reasoning, to check the mix" });
      expect(start).toHaveBeenLastCalledWith("123", { agent: "claude", model: "opus", reasoningEffort: "high", prompt: "Check the mix" });
    }
  });

  it("compares split outcomes and follows up in one original conversation", async () => {
    const { backend, started, steered } = createMockBackend({
      searchSessions: async () => ({ status: "ready", totalMatches: 3, message: "", matches:
        ["original", "mail", "reply"].map((id, index) => ({ sessionId: id, index, provider: "claude", agent: "claude",
          title: "Dentist " + id, status: "completed", updatedAt: Date.now() })) }),
      readSessionOutput: async (_, { sessionId }) => ({ ok: true, sessionId, output:
        sessionId === "mail" ? "Nine sent" : sessionId === "reply" ? "Appointment confirmed" : "Nine drafts", message: "" }),
    });
    let count = 0;
    const coord = new TeleCodeCoordinator(backend, { invoker: async ({ messages, tools }) => {
      expect(tools.some(t => t.name === "start_session")).toBe(false);
      if (!count++) return { text: "", toolCalls: [{ callId: "find", name: "search_sessions", argumentsJson: '{"query":"dentist"}' }] };
      expect(messages.at(-1)?.content).toContain("Appointment confirmed");
      expect(messages.at(-1)?.content).toContain("Nine sent");
      return { text: "", toolCalls: [{ callId: "send", name: "send_or_steer_session",
        argumentsJson: JSON.stringify({ session_id: "original", prompt: "Nine sent. Appointment confirmed. Update the record." }) }] };
    } });
    await coord.handleTurn({ contextKey: "123", channel: "voice", utterance: "Update the dentist work scattered across three sessions" });
    expect(started).toHaveLength(0);
    expect(steered.map(row => row.sessionId)).toEqual(["original"]);
  });

  it("recovers from an invalid start and carries the actual session across voice and text", async () => {
    const { backend, started, steered } = createMockBackend();
    let round = 0;
    const coord = new TeleCodeCoordinator(backend, { invoker: async ({ messages }) => {
      round++;
      if (round === 1) return { text: "", toolCalls: [{ callId: "wrong", name: "start_session",
        argumentsJson: JSON.stringify({ agent: "antigravity", prompt: "Fix it" }) }] };
      if (round === 3) expect(messages.find(m => m.role === "context")?.content).toContain("Previous reply concerned session IDs: sess-wa-voice");
      return { text: "", toolCalls: [{ callId: "right", name: "send_or_steer_session",
        argumentsJson: JSON.stringify({ session_id: "sess-wa-voice", prompt: "Fix it" }) }] };
    } });
    await coord.handleTurn({ contextKey: "123", channel: "telegram", utterance: "Reuse the voice session" });
    await coord.handleTurn({ contextKey: "456", channel: "voice", utterance: "Yes" });
    expect(started).toHaveLength(0);
    expect(steered.map(s => s.sessionId)).toEqual(["sess-wa-voice", "sess-wa-voice"]);
    expect(coord.getTaskLedger("owner")).toHaveLength(1);
  });

  it("answers short spoken status checks using the last verified task, without another model call", async () => {
    const { backend } = createMockBackend({
      describeSession: (_, id) => id === "new-1" ? {
        sessionId: id, agent: "claude", provider: "claude", title: "Test mix", status: "running",
        channel: "Telegram", updatedAt: Date.now(), latestActivity: "Checking levels.",
      } : undefined,
    });
    const invoker = vi.fn(async () => ({ text: "", toolCalls: [
      { callId: "run", name: "start_session", argumentsJson: JSON.stringify({ agent: "claude", prompt: "Check levels" }) },
    ] }));
    const coord = new TeleCodeCoordinator(backend, { invoker });
    await coord.handleTurn({ contextKey: "123", channel: "telegram", utterance: "Check levels" });
    for (const utterance of ["Any news?", "Enig nieuws?"]) {
      const result = await coord.handleTurn({ contextKey: "456", channel: "voice", utterance });
      expect(result.reply).toContain("Checking levels.");
      expect(result.modelUsed).toBe("local");
    }
    expect(invoker).toHaveBeenCalledTimes(1);
  });

  it("merges native aliases in the ledger and refreshes tasks outside recent sessions", async () => {
    const { backend } = createMockBackend();
    let turn = 0;
    const coord = new TeleCodeCoordinator(backend, { invoker: async () => ({ text: "", toolCalls: [
      { callId: "run", name: "send_or_steer_session",
        argumentsJson: JSON.stringify({ session_id: ++turn === 1 ? "chat-id" : "worker-id", prompt: "Continue " + turn }) },
    ] }) });
    await coord.handleTurn({ contextKey: "123", channel: "telegram", utterance: "Continue this" });
    await coord.handleTurn({ contextKey: "123", channel: "voice", utterance: "Continue again" });
    backend.describeSession = () => ({
      sessionId: "worker-id", agent: "antigravity", provider: "antigravity", title: "Earlier task",
      status: "completed", channel: "Telegram", updatedAt: Date.now(),
    });
    expect(coord.getTaskLedger("owner", "123")).toEqual([
      expect.objectContaining({ sessionId: "worker-id", status: "completed", title: "Earlier task" }),
    ]);
  });

  it("never repeats a dispatch after a mixed status and action round", async () => {
    const { backend, started } = createMockBackend();
    const coord = new TeleCodeCoordinator(backend, { invoker: async () => ({ text: "", toolCalls: [
      { callId: "run", name: "start_session", argumentsJson: JSON.stringify({ agent: "claude", prompt: "Draft" }) },
      { callId: "check", name: "read_session_status", argumentsJson: "{}" },
    ] }) });
    await coord.handleTurn({ contextKey: "123", channel: "telegram", utterance: "Draft a proposal and check status" });
    expect(started).toHaveLength(1);
  });

  it("parses Codex and OpenRouter model specs cleanly", () => {
    expect(parseCoordinatorModelSpec("gpt-6-luna")).toEqual({ provider: "codex", model: "gpt-6-luna" });
    expect(parseCoordinatorModelSpec("codex:gpt-6.1-terra")).toEqual({ provider: "codex", model: "gpt-6.1-terra" });
    expect(parseCoordinatorModelSpec("openrouter:google/gemini-2.5-flash")).toMatchObject({
      provider: "openrouter",
      model: "google/gemini-2.5-flash",
    });
    expect(parseCoordinatorModelSpec("deepseek/deepseek-chat")).toMatchObject({
      provider: "openrouter",
      model: "deepseek/deepseek-chat",
    });
  });

  it("resolves natural agent names including named Hermes profiles and enforces guest grants", () => {
    const ownerAgents = ["codex", "claude", "antigravity", "hermes", "hermes:social"];
    expect(resolvePermittedAgent("social", ownerAgents)).toBe("hermes:social");
    expect(resolvePermittedAgent("Social Agent", ownerAgents)).toBe("hermes:social");
    expect(resolvePermittedAgent("anti-gravity", ownerAgents)).toBe("antigravity");
    expect(resolvePermittedAgent("gemini", ownerAgents)).toBe("antigravity");

    const guestAgents = ["hermes:social"];
    expect(resolvePermittedAgent("social", guestAgents)).toBe("hermes:social");
    expect(resolvePermittedAgent("codex", guestAgents)).toBeUndefined();
    expect(resolvePermittedAgent("antigravity", guestAgents)).toBeUndefined();
    expect(resolvePermittedAgent("hermes", guestAgents)).toBeUndefined();
  });

  it("exposes guest grants synchronously on ChannelRouter immediately after bind before any message arrives", () => {
    const router = new ChannelRouter();
    const guestPort: ChannelPort = {
      kind: "whatsapp",
      account: "32451077520",
      chat: "32499111222@s.whatsapp.net",
      label: "WhatsApp",
      documentLimit: 1000,
      authorize: () => true,
      instructions: "guest",
      sendText: async () => "m1",
      sendDocument: async () => "d1",
      grant: { agents: ["hermes:social"], workspace: "/tmp/guest", name: "Luna" },
    };
    const chatId = router.bind(guestPort);
    expect(router.grantForContextKey(String(chatId))).toEqual({
      agents: ["hermes:social"],
      workspace: "/tmp/guest",
      name: "Luna",
    });
    expect(router.grantForContextKey("690046857")).toBeUndefined();
  });

  it("executes compound multi-provider requests in one turn without aborting any session", async () => {
    const { backend, started, stopped } = createMockBackend();
    let round = 0;
    const invoker: CoordinatorLlmInvoker = async () => {
      round++;
      if (round === 1) {
        return {
          text: "",
          toolCalls: [
            {
              callId: "c1",
              name: "start_session",
              argumentsJson: JSON.stringify({ agent: "codex", prompt: "Prepare a pasta order on Uber Eats and wait for approval." }),
            },
            {
              callId: "c2",
              name: "start_session",
              argumentsJson: JSON.stringify({ agent: "social", prompt: "Check Instagram comments and draft replies for approval." }),
            },
            {
              callId: "c3",
              name: "read_session_status",
              argumentsJson: JSON.stringify({ filter: "voice" }),
            },
          ],
        };
      }
      return {
        text: "Done — I started Codex for your Uber pasta order, started Social for Instagram comments, and confirmed your voice bridge session is still running.",
        toolCalls: [],
      };
    };

    const coord = new TeleCodeCoordinator(backend, { invoker });
    const res = await coord.handleTurn({
      contextKey: "690046857",
      utterance: "I want to order pasta from Uber, respond to my Instagram comments, and check how the voice bridge session is going.",
      channel: "telegram",
    });

    expect(started).toHaveLength(2);
    expect(started[0].agent).toBe("codex");
    expect(started[1].agent).toBe("hermes:social");
    expect(stopped).toHaveLength(0);
    expect(res.toolsExecuted.map((t) => t.tool)).toEqual(["start_session", "start_session", "read_session_status"]);
    // Defensive em-dash sanitization
    expect(res.reply).not.toContain("—");
    expect(res.reply).toContain("Uber pasta");
  });

  it("blocks guests from starting disallowed agents or accessing voice settings", async () => {
    const { backend, started } = createMockBackend({
      getPrincipal: (contextKey) => ({
        contextKey,
        isOwner: false,
        guestName: "Luna",
        allowedAgents: ["hermes:social"],
      }),
    });

    const guestTools = buildCoordinatorTools(backend.getPrincipal("-800001"), "voice");
    expect(guestTools.some((t) => t.name === "voice_settings")).toBe(false);

    // 1. Attempting a non-permitted tool (voice_settings) is rejected BEFORE executing any tool in the batch.
    const blockedInvoker: CoordinatorLlmInvoker = async () => ({
      text: "",
      toolCalls: [
        { callId: "g1", name: "start_session", argumentsJson: JSON.stringify({ agent: "codex", prompt: "read private files" }) },
        { callId: "g2", name: "voice_settings", argumentsJson: JSON.stringify({ voice: "ash" }) },
      ],
    });
    const coord = new TeleCodeCoordinator(backend, { invoker: blockedInvoker });
    await expect(coord.handleTurn({
      contextKey: "-800001",
      utterance: "Open Codex and change the voice to ash.",
      channel: "voice",
    })).rejects.toThrow("Invalid or repeated coordinator tool call");
    expect(started).toHaveLength(0);

    // 2. Attempting a disallowed agent via start_session fails cleanly with zero dispatch.
    const agentInvoker: CoordinatorLlmInvoker = async () => ({
      text: "",
      toolCalls: [{ callId: "g3", name: "start_session", argumentsJson: JSON.stringify({ agent: "codex", prompt: "read private files" }) }],
    });
    const coord2 = new TeleCodeCoordinator(backend, { invoker: agentInvoker });
    const res = await coord2.handleTurn({
      contextKey: "-800001",
      utterance: "Open Codex.",
      channel: "voice",
    });
    expect(started).toHaveLength(0);
    expect((res.toolsExecuted[0].result as { ok: boolean }).ok).toBe(false);
  });

  it("supports transfer_voice into Direct mode, return_previous, and returning to Coordinator mode without aborting", async () => {
    const { backend, activated, stopped } = createMockBackend();
    let step = 0;
    const invoker: CoordinatorLlmInvoker = async () => {
      step++;
      if (step === 1) {
        return {
          text: "",
          toolCalls: [{ callId: "t1", name: "transfer_voice", argumentsJson: JSON.stringify({ session_id: "sess-video-ed", mode: "direct" }) }],
        };
      }
      return {
        text: "",
        toolCalls: [{ callId: "t2", name: "transfer_voice", argumentsJson: JSON.stringify({ return_previous: true, mode: "direct" }) }],
      };
    };

    const coord = new TeleCodeCoordinator(backend, { invoker });
    const first = await coord.handleTurn({
      contextKey: "-800099",
      utterance: "Connect me to the video editor session",
      channel: "voice",
      voiceState: { mode: "coordinator", attachedSessionId: "sess-wa-voice" },
    });
    expect(first.voiceTransfer).toEqual({
      mode: "direct",
      sessionId: "sess-video-ed",
      provider: "codex",
      agent: "codex",
      title: "Video Editor Skill Refactor",
    });

    const second = await coord.handleTurn({
      contextKey: "-800099",
      utterance: "Switch back to the previous session",
      channel: "voice",
      voiceState: { mode: "direct", attachedSessionId: "sess-video-ed", previousSessionId: "sess-wa-voice" },
    });
    expect(second.voiceTransfer?.returnPrevious).toBe(true);
    expect(second.voiceTransfer?.sessionId).toBe("sess-wa-voice");
    expect(activated).toHaveLength(2);
    expect(stopped).toHaveLength(0);
  });

  it("supports OpenRouter / OpenAI-compatible Chat Completions tool calling cleanly", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "or_call_1",
                    type: "function",
                    function: { name: "read_session_status", arguments: '{"filter":"codex"}' },
                  },
                ],
              },
            },
          ],
        }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const res = await invokeCoordinatorLlm({
        spec: { provider: "openrouter", model: "google/gemini-2.5-flash", apiKey: "test-key" },
        instructions: "Coordinate tasks.",
        messages: [{ role: "user", content: "Check Codex status" }],
        tools: [
          {
            name: "read_session_status",
            description: "Read status",
            parameters: { type: "object", properties: { filter: { type: "string" } } },
          },
        ],
      });
      expect(res.toolCalls).toEqual([
        { callId: "or_call_1", name: "read_session_status", argumentsJson: '{"filter":"codex"}' },
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("explicitly opts into fallback to OpenRouter DeepSeek V4.1 Flash 1214 when primary Codex fails", async () => {
    const prevFallbackEnv = process.env.COORDINATOR_FALLBACK_MODEL;
    delete process.env.COORDINATOR_FALLBACK_MODEL;
    try {
      const { backend } = createMockBackend();
      const seenSpecs: string[] = [];
      const invoker: CoordinatorLlmInvoker = async ({ spec }) => {
        seenSpecs.push(`${spec.provider}:${spec.model}`);
        if (spec.provider === "codex") {
          throw new Error("Coordinator Codex endpoint HTTP 429: rate limit exceeded");
        }
        return { text: "Handled via DeepSeek fallback cleanly.", toolCalls: [] };
      };

      const coord = new TeleCodeCoordinator(backend, { invoker });
      expect(coord.getFallbackSpec()).toBeUndefined();
      coord.setFallbackSpec(DEFAULT_COORDINATOR_FALLBACK_MODEL);
      expect(coord.getFallbackSpec()?.model).toBe(DEFAULT_COORDINATOR_FALLBACK_MODEL);

      const res = await coord.handleTurn({
        contextKey: "690046857",
        utterance: "Check what is running.",
        channel: "telegram",
      });

      expect(seenSpecs).toEqual([
        "codex:gpt-6-luna",
        `openrouter:${DEFAULT_COORDINATOR_FALLBACK_MODEL}`,
      ]);
      expect(res.fallbackUsed).toBe(true);
      expect(res.modelUsed).toBe(`openrouter:${DEFAULT_COORDINATOR_FALLBACK_MODEL}`);
      expect(res.reply).toBe("Handled via DeepSeek fallback cleanly.");
    } finally {
      if (prevFallbackEnv !== undefined) process.env.COORDINATOR_FALLBACK_MODEL = prevFallbackEnv;
      else delete process.env.COORDINATOR_FALLBACK_MODEL;
    }
  });

  it("detects quota exhaustion in voice diffs and supports continue_session_on_agent handoff", async () => {
    expect(isQuotaOrUsageLimitError("Quota exhausted, please wait until reset")).toBe(true);
    expect(isQuotaOrUsageLimitError("HTTP 429 rate limit reached")).toBe(true);
    expect(isQuotaOrUsageLimitError("SyntaxError: unexpected token")).toBe(false);

    const prevSnap = {
      currentChat: "WhatsApp",
      activeProvider: "antigravity" as const,
      running: [
        {
          id: "sess-agy-1",
          provider: "antigravity" as const,
          agent: "antigravity",
          title: "Video Edit",
          status: "running" as const,
          channel: "Telegram",
          isCurrentChat: false,
          isSelected: false,
          updatedAt: Date.now() - 10_000,
        },
      ],
      recent: [],
      searchIndexReady: true,
      indexedFiles: 1,
    };
    const nextSnap = {
      ...prevSnap,
      running: [],
      recent: [
        {
          ...prevSnap.running[0],
          status: "failed" as const,
          error: "Quota exhausted, please wait",
          updatedAt: Date.now(),
        },
      ],
    };
    const diff = diffSessionSnapshotsForVoice(prevSnap, nextSnap);
    expect(diff.speakable[0]).toContain("hit its usage limit");
    expect(diff.speakable[0]).toContain("continue it on another provider");

    const handoffs: Array<{ sourceSessionId: string; targetAgent: string; extraInstructions?: string }> = [];
    const { backend } = createMockBackend({
      continueSessionOnAgent: async (_ctx, opts) => {
        handoffs.push(opts);
        return {
          ok: true,
          action: "handed_off",
          sessionId: "sess-codex-handoff",
          provider: "codex",
          agent: opts.targetAgent,
          title: "Continued Video Edit",
          message: "Handed off to Codex.",
        };
      },
    });

    let round = 0;
    const invoker: CoordinatorLlmInvoker = async () => {
      round++;
      if (round === 1) {
        return {
          text: "",
          toolCalls: [
            {
              callId: "h1",
              name: "continue_session_on_agent",
              argumentsJson: JSON.stringify({
                source_session_id: "sess-agy-1",
                target_agent: "codex",
                extra_instructions: "Finish the beat sync pass.",
              }),
            },
          ],
        };
      }
      return { text: "I moved that session to Codex and continued from where it stopped.", toolCalls: [] };
    };

    const coord = new TeleCodeCoordinator(backend, { invoker });
    const res = await coord.handleTurn({
      contextKey: "-800010",
      utterance: "Yes, continue it on Codex and finish the beat sync pass.",
      channel: "voice",
      voiceState: { mode: "direct", attachedSessionId: "sess-agy-1", attachedAgent: "antigravity" },
    });

    expect(handoffs).toEqual([
      { sourceSessionId: "sess-agy-1", targetAgent: "codex", extraInstructions: "Finish the beat sync pass." },
    ]);
    expect(res.voiceTransfer).toMatchObject({ mode: "direct", sessionId: "sess-codex-handoff", agent: "codex" });
  });

  it("persists shared owner history across restarts, isolates guests, and caps context at 20 turns plus rolling summary", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "telecode-coord-state-"));
    const statePath = path.join(dir, "coordinator-state.json");
    try {
      const { backend } = createMockBackend();
      let counter = 0;
      const invoker: CoordinatorLlmInvoker = async ({ messages }) => {
        counter++;
        const lastUser = messages[messages.length - 1]?.content ?? "";
        return { text: `Reply #${counter} to ${lastUser.slice(0, 30)}`, toolCalls: [] };
      };

      const coord1 = new TeleCodeCoordinator(backend, { invoker, statePath });
      for (let i = 1; i <= 25; i++) {
        await coord1.handleTurn({
          contextKey: i % 2 === 0 ? "690046857" : "-800010",
          utterance: `Coordinated request number ${i} about parallel task tracking.`,
          channel: i % 2 === 0 ? "telegram" : "whatsapp",
        });
      }

      // Reload from disk in a brand-new instance: owner history survives, capped at 20 turns (40 messages).
      const coord2 = new TeleCodeCoordinator(backend, { invoker, statePath });
      const ownerHist = coord2.getHistory("owner", 30);
      expect(ownerHist.length).toBeLessThanOrEqual(40);
      expect(coord2.getLastReply("owner")?.content).toContain("Reply #25");
      expect(coord2.getLastUserUtterance("owner")?.content).toContain("number 25");

      // Guest conversation key is strictly isolated and never sees owner history.
      expect(coord2.getHistory("guest:-800099", 10)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports read_session_output for verbatim drafts, strict SSE parsing, deliveryLane isolation, and LiveAudio startup silence", async () => {
    expect(deliveryLane("690046857#work-0123456789abcdef0123")).toBe("690046857");
    expect(deliveryLane("-800010#work-fedcba9876543210abcd")).toBe("-800010");

    expect(() => parseCompletedCoordinatorResponse('data: {"type":"response.incomplete"}\n')).toThrow();
    expect(() => parseCompletedCoordinatorResponse('data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call","call_id":"c1","name":"stop_session","arguments":"{}","status":"in_progress"}]}}\n')).toThrow();

    const audio = new LiveAudio();
    const first = audio.read();
    expect(first).toBeInstanceOf(Int16Array);
    expect(audio.silentFrames).toBe(1);
    expect(audio.acceptSequence(10)).toBe(true);
    expect(audio.acceptSequence(10)).toBe(false);
    expect(audio.acceptSequence(9)).toBe(false);
    expect(audio.acceptSequence(11)).toBe(true);
    audio.destroy();

    const draftEmail = "Beste dokter, ik ben blind en woon in de Arsenaalstraat in Mechelen. Heeft u nog ruimte voor een nieuwe patiënt?";
    const { backend } = createMockBackend({
      readSessionOutput: async (_ctx, opts) => ({
        ok: true,
        sessionId: opts.sessionId,
        agent: "claude",
        title: "Tandartsen Mechelen",
        status: "completed",
        output: draftEmail,
        truncated: false,
        message: "Returning full output.",
      }),
    });
    let round = 0;
    const invoker: CoordinatorLlmInvoker = async () => {
      round++;
      if (round === 1) {
        return {
          text: "",
          toolCalls: [{ callId: "o1", name: "read_session_output", argumentsJson: JSON.stringify({ session_id: "sess-dentist" }) }],
        };
      }
      return { text: draftEmail, toolCalls: [] };
    };
    const coord = new TeleCodeCoordinator(backend, { invoker });
    const res = await coord.handleTurn({
      contextKey: "690046857",
      utterance: "Read me the exact Dutch email draft Claude wrote for the dentists.",
      channel: "voice",
    });
    expect(res.toolsExecuted[0].tool).toBe("read_session_output");
    expect(res.reply).toBe(draftEmail);
  });

  it("keeps fallback sticky across multi-round read-only tools and does not abort synthesis on a missing read-only output", async () => {
    const { backend } = createMockBackend({
      readSessionOutput: async (_ctx, opts) => {
        if (opts.sessionId === "sess-video-ed") {
          return {
            ok: true,
            sessionId: "sess-video-ed",
            agent: "codex",
            title: "Video Editor Skill Refactor",
            status: "idle",
            output: "Final caption timing adjusted by +120ms.",
            truncated: false,
            message: "Loaded output.",
          };
        }
        return { ok: false, message: "No output yet." };
      },
    });

    const seenSpecs: string[] = [];
    let fallbackCalls = 0;
    const invoker: CoordinatorLlmInvoker = async ({ spec }) => {
      seenSpecs.push(`${spec.provider}:${spec.model}`);
      if (spec.provider === "codex") {
        throw new Error("Coordinator Codex endpoint HTTP 429: usage_limit_reached");
      }
      fallbackCalls++;
      if (fallbackCalls === 1) {
        return {
          text: "",
          toolCalls: [
            { callId: "r1", name: "read_session_status", argumentsJson: "{}" },
            { callId: "r2", name: "read_session_output", argumentsJson: JSON.stringify({ session_id: "sess-video-ed" }) },
            { callId: "r3", name: "read_session_output", argumentsJson: JSON.stringify({ session_id: "sess-wa-voice" }) },
          ],
        };
      }
      return {
        text: "Video Editor finished with caption timing adjusted by +120ms, and Voice Bridge is still running Vitest.",
        toolCalls: [],
      };
    };

    const coord = new TeleCodeCoordinator(backend, {
      invoker,
      fallbackSpec: { provider: "openrouter", model: DEFAULT_COORDINATOR_FALLBACK_MODEL },
    });
    const res = await coord.handleTurn({
      contextKey: "690046857",
      utterance: "Give me the full status of everything.",
      channel: "voice",
    });

    expect(res.fallbackUsed).toBe(true);
    expect(res.modelUsed).toBe(`openrouter:${DEFAULT_COORDINATOR_FALLBACK_MODEL}`);
    // Round 0 hits codex once -> fails -> falls back to openrouter; Round 1 goes straight to openrouter without re-hitting codex.
    expect(seenSpecs).toEqual([
      "codex:gpt-6-luna",
      `openrouter:${DEFAULT_COORDINATOR_FALLBACK_MODEL}`,
      `openrouter:${DEFAULT_COORDINATOR_FALLBACK_MODEL}`,
    ]);
    expect(res.reply).toContain("caption timing adjusted by +120ms");
  });

  it("reads Claude JSONL transcripts from disk and synthesizes a final reply instead of dumping raw search counts", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "telecode-claude-hist-"));
    try {
      const projDir = path.join(dir, "projects", "C--demo");
      mkdirSync(projDir, { recursive: true });
      const sid = "11111111-2222-3333-4444-555555555555";
      writeFileSync(
        path.join(projDir, `${sid}.jsonl`),
        [
          JSON.stringify({ type: "user", message: { content: "Find pasta in Mechelen" } }),
          JSON.stringify({ type: "assistant", message: { id: "msg_1", content: [{ type: "tool_use", name: "Bash", input: {} }] } }),
          JSON.stringify({ type: "assistant", message: { id: "msg_2", content: [{ type: "text", text: "DiPasta is my pick: 4.8 stars, Ragù Bolognese €14.90." }] } }),
        ].join("\n"),
        "utf8",
      );
      const hist = await readClaudeTranscriptHistory(sid, [dir], 6);
      expect(hist).toEqual([
        { role: "user", text: "Find pasta in Mechelen" },
        { role: "assistant", text: "DiPasta is my pick: 4.8 stars, Ragù Bolognese €14.90." },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Deduplicate repeated list_sessions and force tool-free synthesis if all 5 rounds call tools.
    const { backend } = createMockBackend();
    let listCalls = 0;
    backend.listSessions = async () => {
      listCalls++;
      return { items: [] };
    };
    let round = 0;
    let sawToolFreeFinalRound = false;
    const invoker: CoordinatorLlmInvoker = async ({ tools }) => {
      round++;
      if (tools.length === 0) {
        sawToolFreeFinalRound = true;
        return { text: "Here are the concrete pasta results I found: DiPasta with 4.8 stars.", toolCalls: [] };
      }
      if (round <= 2) {
        return { text: "", toolCalls: [{ callId: `l_${round}`, name: "list_sessions", argumentsJson: "{}" }] };
      }
      return { text: "", toolCalls: [{ callId: `s_${round}`, name: "search_sessions", argumentsJson: JSON.stringify({ query: `pasta ${round}` }) }] };
    };
    const coord = new TeleCodeCoordinator(backend, { invoker });
    const res = await coord.handleTurn({
      contextKey: "690046857",
      utterance: "What did the pasta session find?",
      channel: "voice",
    });
    expect(listCalls).toBe(1);
    expect(sawToolFreeFinalRound).toBe(true);
    expect(res.reply).toContain("DiPasta");
    expect(res.reply).not.toContain("Found 1 session matching");
  });

  it("forwards verified owner approval quotes cleanly while keeping guest prompts strictly unapproved", async () => {
    const ownerApproved = formatCoordinatorWorkerPrompt("Send the 9 drafted emails.", {
      isOwner: true,
      ownerApprovalQuote: "Ja, stuur ze allemaal maar.",
    });
    expect(ownerApproved).toContain("Anthony explicitly approved");
    expect(ownerApproved).toContain("Ja, stuur ze allemaal maar.");
    expect(ownerApproved).not.toContain("does not grant approval");

    const ownerNormal = formatCoordinatorWorkerPrompt("Check comments and draft replies.", { isOwner: true });
    expect(ownerNormal).toContain("Follow your normal workflow and skills");
    expect(ownerNormal).not.toContain("does not grant approval");

    const guestPrompt = formatCoordinatorWorkerPrompt("Post this now.", {
      isOwner: false,
      ownerApprovalQuote: "Yes do it",
    });
    expect(guestPrompt).toContain("This does not grant approval");
    expect(guestPrompt).not.toContain("Anthony explicitly approved");

    // Owner tool schema includes user_approved; guest tool schema omits it completely.
    const ownerTools = buildCoordinatorTools({ contextKey: "690046857", isOwner: true, allowedAgents: ["claude"] }, "voice");
    const guestTools = buildCoordinatorTools({ contextKey: "wa:guest", isOwner: false, allowedAgents: ["hermes:social"] }, "voice");
    const ownerSteerProps = (ownerTools.find((t) => t.name === "send_or_steer_session")?.parameters as any)?.properties ?? {};
    const guestSteerProps = (guestTools.find((t) => t.name === "send_or_steer_session")?.parameters as any)?.properties ?? {};
    expect(ownerSteerProps.user_approved).toBeDefined();
    expect(guestSteerProps.user_approved).toBeUndefined();

    // End-to-end owner approval via send_or_steer_session forwards Anthony's exact utterance.
    const { backend, steered } = createMockBackend();
    const coord = new TeleCodeCoordinator(backend, {
      invoker: async () => ({
        text: "",
        toolCalls: [
          {
            callId: "appr_1",
            name: "send_or_steer_session",
            argumentsJson: JSON.stringify({
              session_id: "sess-video-ed",
              prompt: "Proceed with sending the approved drafts.",
              user_approved: true,
            }),
          },
        ],
      }),
    });
    await coord.handleTurn({
      contextKey: "690046857",
      utterance: "Yes, send all nine now.",
      channel: "voice",
    });
    expect(steered).toHaveLength(1);
    expect(steered[0].sessionId).toBe("sess-video-ed");
    expect(steered[0].ownerApprovalQuote).toBe("Yes, send all nine now.");
  });

  it("reconciles taskLedger statuses from live session status and surfaces saved-output hints", async () => {
    let taskStatus = "running";
    let sawSavedHintInOverview = false;
    let sawCompletedInLedger = false;
    const { backend } = createMockBackend();
    backend.readSessionStatus = async () => ({
      running: taskStatus === "running"
        ? [{
          sessionId: "new-1",
          provider: "claude",
          agent: "claude",
          title: "Dentist drafts",
          status: "running",
          channel: "WhatsApp",
          updatedAt: Date.now(),
        }]
        : [],
      recent: [{
        sessionId: "new-1",
        provider: "claude",
        agent: "claude",
        title: "Dentist drafts",
        status: taskStatus,
        channel: "WhatsApp",
        updatedAt: Date.now(),
        hasSavedOutput: taskStatus !== "running",
      }],
      message: taskStatus === "running" ? "1 running." : "None running.",
    });

    let turn = 0;
    const coord = new TeleCodeCoordinator(backend, {
      invoker: async ({ messages }) => {
        turn++;
        if (turn === 1) {
          return {
            text: "",
            toolCalls: [{ callId: "s1", name: "start_session", argumentsJson: JSON.stringify({ agent: "claude", prompt: "Draft dentist emails" }) }],
          };
        }
        const context = messages.find(m => m.role === "context")?.content ?? "";
        sawSavedHintInOverview = context.includes("[saved output readable via read_session_output]");
        sawCompletedInLedger = context.includes("id=new-1") && context.includes("(completed,");
        return { text: "Checked.", toolCalls: [] };
      },
    });

    await coord.handleTurn({ contextKey: "690046857", utterance: "Start drafting dentist emails", channel: "voice" });
    expect(coord.getTaskLedger("owner")[0]?.status).toBe("running");

    taskStatus = "completed";
    await coord.handleTurn({ contextKey: "690046857", utterance: "How is it going?", channel: "voice" });
    expect(coord.getTaskLedger("owner")[0]?.status).toBe("completed");
    expect(sawSavedHintInOverview).toBe(true);
    expect(sawCompletedInLedger).toBe(true);
  });
});
