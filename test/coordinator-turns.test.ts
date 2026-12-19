import { describe, expect, it, vi } from "vitest";
import { followupIntent, matchingTaskGoals, recentMailContext } from "../src/coordinator-followups.js";
import {
  CoordinatorUnavailableError,
  TeleCodeCoordinator,
  asksForHandoff,
  asksToStop,
  describeCoordinatorFailure,
  speaksDutch,
  type CoordinatorActionResult,
  type CoordinatorBackend,
  type CoordinatorLlmInvoker,
  type CoordinatorLlmMessage,
  type CoordinatorSessionSummary,
} from "../src/coordinator.js";

const AGENTS = ["codex", "claude", "antigravity", "hermes", "hermes:social"];
const social: CoordinatorSessionSummary = {
  sessionId: "social-1", provider: "hermes", agent: "hermes:social", title: "Social comments", status: "completed",
  channel: "WhatsApp", updatedAt: Date.now(), lastResult: "Two comments answered, one needs you.",
};

function backendWith(overrides: Partial<CoordinatorBackend> = {}): CoordinatorBackend {
  return {
    getPrincipal: (contextKey) => ({ contextKey, isOwner: true, allowedAgents: AGENTS }),
    listSessions: async () => ({ items: [social] }),
    searchSessions: async () => ({ status: "empty", totalMatches: 0, matches: [], message: "No matches." }),
    readSessionStatus: async () => ({ running: [], recent: [social], message: "None running." }),
    startSession: async (_ctx, { agent }) => ({ ok: true, action: "started", sessionId: "new-1", agent, title: "New task",
      message: `New ${agent} session ready.\nModel: Opus. Reasoning: high. Auto-compact: 400k.` }),
    sendOrSteerSession: async (_ctx, { sessionId }) => ({ ok: true, action: "sent", sessionId, agent: "hermes:social",
      title: social.title, message: "Sent to Social comments." }),
    activateSession: async () => ({ ok: true, action: "activated", message: "Activated." }),
    stopSession: async () => ({ ok: true, action: "stopped", message: "Stopped." }),
    ...overrides,
  };
}

const call = (name: string, args: Record<string, unknown>, callId = name) =>
  ({ callId, name, argumentsJson: JSON.stringify(args) });

/** Replays one scripted answer per model round and records what the model was shown. */
function scripted(...rounds: Array<{ text?: string; calls?: ReturnType<typeof call>[] } | Error>) {
  const seen: Array<{ instructions: string; messages: CoordinatorLlmMessage[]; tools: string[] }> = [];
  const invoker: CoordinatorLlmInvoker = async ({ instructions, messages, tools }) => {
    seen.push({ instructions, messages: structuredClone(messages), tools: tools.map(t => t.name) });
    const next = rounds[seen.length - 1];
    if (!next) throw new Error("Unexpected model round.");
    if (next instanceof Error) throw next;
    return { text: next.text ?? "", toolCalls: next.calls ?? [] };
  };
  return { invoker, seen };
}

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>(r => { resolve = r; }), resolve };
};

describe("coordinator turns", () => {
  it("drops the empty optional fields that broke the social comments request", async () => {
    const backend = backendWith();
    const start = vi.spyOn(backend, "startSession");
    const { invoker, seen } = scripted({ calls: [call("start_session", {
      agent: "social", prompt: "Check the new comments", model: "", reasoning_effort: "default", confirmation: "I've asked the social agent.",
    })] });
    const result = await new TeleCodeCoordinator(backend, { invoker })
      .handleTurn({ contextKey: "1", channel: "voice", utterance: "Check the new social comments" });
    expect(start).toHaveBeenCalledWith("1", { agent: "hermes:social", prompt: "Check the new comments" });
    expect(result.reply).toBe("I've asked the social agent.");
    expect(seen).toHaveLength(1);
  });

  it("keeps a real Hermes reasoning level of none", async () => {
    const backend = backendWith();
    const start = vi.spyOn(backend, "startSession");
    const { invoker } = scripted({ calls: [call("start_session", { agent: "hermes", prompt: "Quick check", reasoning_effort: "none" })] });
    await new TeleCodeCoordinator(backend, { invoker }).handleTurn({ contextKey: "1", channel: "voice", utterance: "Quick check with Hermes, no reasoning" });
    expect(start).toHaveBeenCalledWith("1", { agent: "hermes", prompt: "Quick check", reasoningEffort: "none" });
  });

  it("confirms in the model's own words and shows the new session's settings only in text", async () => {
    const start = call("start_session", { agent: "claude", prompt: "Check the mix", confirmation: "Claude bekijkt de mix." });
    const run = async (channel: "voice" | "telegram", extra: Record<string, unknown> = {}) => (await new TeleCodeCoordinator(backendWith(), {
      invoker: scripted({ calls: [{ ...start, argumentsJson: JSON.stringify({ ...JSON.parse(start.argumentsJson), ...extra }) }] }).invoker,
    }).handleTurn({ contextKey: "1", channel, utterance: "Laat Claude de mix bekijken" })).reply;
    expect(await run("telegram")).toBe("Claude bekijkt de mix.\nModel: Opus. Reasoning: high. Auto-compact: 400k.");
    expect(await run("voice")).toBe("Claude bekijkt de mix.");
    expect(await run("voice", { model: "opus" })).toBe("Claude bekijkt de mix. Model: Opus. Reasoning: high.");
  });

  it("repairs an unusable call once and says plainly when nothing was sent", async () => {
    const backend = backendWith();
    const send = vi.spyOn(backend, "sendOrSteerSession");
    const bad = { callId: "bad", name: "send_or_steer_session", argumentsJson: "{not json" };
    const fixed = scripted({ calls: [bad] }, { calls: [call("send_or_steer_session", { session_id: "social-1", prompt: "Check again", confirmation: "Done." })] });
    await new TeleCodeCoordinator(backend, { invoker: fixed.invoker })
      .handleTurn({ contextKey: "1", channel: "voice", utterance: "Check the comments again" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(fixed.seen[1].messages.at(-1)?.content).toContain("not valid JSON");

    send.mockClear();
    const result = await new TeleCodeCoordinator(backend, { invoker: scripted({ calls: [bad] }, { calls: [bad] }).invoker })
      .handleTurn({ contextKey: "1", channel: "voice", utterance: "Check the comments again" });
    expect(send).not.toHaveBeenCalled();
    expect(result.reply).toContain("Nothing was sent");
  });

  it("gets one corrected attempt after a clean refusal, and none after a failure that may have gone through", async () => {
    const refusal: CoordinatorActionResult = { ok: false, retryable: true, message: "No such session." };
    const send = vi.fn<CoordinatorBackend["sendOrSteerSession"]>().mockResolvedValueOnce(refusal)
      .mockResolvedValue({ ok: true, action: "sent", sessionId: "social-1", message: "Sent." });
    const attempt = (id: string) => ({ calls: [call("send_or_steer_session", { session_id: id, prompt: "Check", confirmation: "Passed on." })] });
    const retry = scripted(attempt("wrong"), attempt("social-1"));
    const ok = await new TeleCodeCoordinator(backendWith({ sendOrSteerSession: send }), { invoker: retry.invoker })
      .handleTurn({ contextKey: "1", channel: "voice", utterance: "Check the comments" });
    expect(ok.reply).toBe("Passed on.");
    expect(retry.seen[1].tools).not.toContain("start_session");

    const lost = vi.fn<CoordinatorBackend["sendOrSteerSession"]>().mockResolvedValue({ ok: false, message: "The worker did not confirm." });
    const once = scripted(attempt("social-1"), new Error("offline"));
    const failed = await new TeleCodeCoordinator(backendWith({ sendOrSteerSession: lost }), { invoker: once.invoker })
      .handleTurn({ contextKey: "1", channel: "voice", utterance: "Check the comments" });
    expect(lost).toHaveBeenCalledTimes(1);
    expect(once.seen[1].tools).toEqual([]);
    expect(failed.reply).toBe("The worker did not confirm.");
  });

  it("reports what was sent when the model fails after the dispatch", async () => {
    const { invoker } = scripted({ calls: [
      call("read_session_output", { session_id: "social-1" }),
      call("send_or_steer_session", { session_id: "social-1", prompt: "Check", confirmation: "The social agent is checking." }),
    ] }, new Error("offline"));
    const result = await new TeleCodeCoordinator(backendWith(), { invoker })
      .handleTurn({ contextKey: "1", channel: "voice", utterance: "Check the comments" });
    expect(result.reply).toBe("The social agent is checking.");
  });

  it("answers before a slow worker has opened, then remembers the session", async () => {
    vi.useFakeTimers();
    try {
      const opening = deferred<CoordinatorActionResult>();
      const { invoker, seen } = scripted(
        { calls: [call("start_session", { agent: "codex", prompt: "Check the mix", confirmation: "Codex is on it." })] },
        { text: "Still opening." },
        { text: "Done." },
      );
      const coord = new TeleCodeCoordinator(backendWith({ startSession: () => opening.promise }), { invoker });
      const onLateFailure = vi.fn();
      const ask = (utterance: string) => coord.handleTurn({ contextKey: "1", channel: "voice", utterance, onLateFailure });
      const first = ask("Let Codex check the mix");
      await vi.advanceTimersByTimeAsync(1_300);
      expect((await first).reply).toBe("I'm starting a new codex session.");
      expect(coord.getTaskLedger("owner")).toEqual([]);

      await ask("What else is there?");
      expect(seen[1].messages.at(-2)?.content).toContain("worker still opening");

      const follow = ask("Tell that session to check the bass too");
      opening.resolve({ ok: true, action: "started", sessionId: "mix-1", agent: "codex", title: "Mix", message: "Started." });
      await vi.advanceTimersByTimeAsync(10);
      await follow;
      expect(coord.getTaskLedger("owner")[0]).toMatchObject({ sessionId: "mix-1", title: "Mix" });
      expect(seen[2].messages.at(-2)?.content).not.toContain("worker still opening");
      expect(coord.getHistory("owner")[1].sessionIds).toEqual(["mix-1"]);
      expect(onLateFailure).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a late failure once and keeps it in the conversation", async () => {
    vi.useFakeTimers();
    try {
      const opening = deferred<CoordinatorActionResult>();
      const { invoker } = scripted({ calls: [call("send_or_steer_session", { session_id: "social-1", prompt: "Check", confirmation: "Doorgegeven." })] });
      const coord = new TeleCodeCoordinator(backendWith({ sendOrSteerSession: () => opening.promise }), { invoker });
      const onLateFailure = vi.fn();
      const turn = coord.handleTurn({ contextKey: "1", channel: "voice", utterance: "Laat de social agent nog eens kijken", onLateFailure });
      await vi.advanceTimersByTimeAsync(1_300);
      expect((await turn).reply).toContain("Ik geef het door");
      opening.resolve({ ok: false, message: "Hermes is offline." });
      await vi.advanceTimersByTimeAsync(10);
      expect(onLateFailure).toHaveBeenCalledTimes(1);
      expect(onLateFailure.mock.calls[0][0]).toContain("Hermes is offline.");
      expect(coord.getLastReply("owner")?.content).toContain("Hermes is offline.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves no trace of a turn cancelled before it dispatched, and finishes one that did", async () => {
    const controller = new AbortController();
    const backend = backendWith();
    const send = vi.spyOn(backend, "sendOrSteerSession");
    const sendCall = call("send_or_steer_session", { session_id: "social-1", prompt: "Check", confirmation: "Done." });
    const early = new TeleCodeCoordinator(backend, { invoker: async () => {
      controller.abort();
      return { text: "", toolCalls: [sendCall] };
    } });
    await expect(early.handleTurn({ contextKey: "1", channel: "voice", utterance: "Check", signal: controller.signal })).rejects.toThrow("Call ended");
    expect(send).not.toHaveBeenCalled();
    expect(early.getHistory("owner")).toEqual([]);

    const late = new AbortController();
    const onDispatch = vi.fn(() => late.abort());
    const coord = new TeleCodeCoordinator(backend, { invoker: scripted({ calls: [sendCall] }).invoker });
    const result = await coord.handleTurn({ contextKey: "1", channel: "voice", utterance: "Check", signal: late.signal, onDispatch });
    expect(result.reply).toBe("Done.");
    expect(onDispatch).toHaveBeenCalledTimes(1);
    expect(coord.getHistory("owner")).toHaveLength(2);
  });

  it("keeps the instructions stable and puts everything that changes behind the history", async () => {
    const { invoker, seen } = scripted({ text: "One." }, { text: "Two." });
    const coord = new TeleCodeCoordinator(backendWith(), { invoker });
    await coord.handleTurn({ contextKey: "1", channel: "voice", utterance: "Hello there" });
    await coord.handleTurn({ contextKey: "1", channel: "voice", utterance: "And now?", recentExchange: "Anthony: hello\nVoice: hi" });
    expect(seen[1].instructions).toBe(seen[0].instructions);
    expect(seen[1].messages.map(m => m.role)).toEqual(["user", "assistant", "context", "user"]);
    expect(seen[1].messages[2].content).toContain("Two comments answered, one needs you.");
    expect(seen[1].messages[2].content).toContain("Voice: hi");
    expect(seen[1].messages[3].content).toBe("And now?");
  });

  it("keeps the latest long answers whole for follow-up questions", async () => {
    const long = "word ".repeat(600).trim();
    const { invoker } = scripted({ text: long }, { text: long }, { text: long });
    const coord = new TeleCodeCoordinator(backendWith(), { invoker });
    for (const utterance of ["First question", "Second question", "Third question"]) {
      await coord.handleTurn({ contextKey: "1", channel: "telegram", utterance });
    }
    const replies = coord.getHistory("owner").filter(m => m.role === "assistant").map(m => m.content.length);
    expect(replies[0]).toBeLessThanOrEqual(900);
    expect(replies.slice(1)).toEqual([long.length, long.length]);
  });

  it("answers Dutch status questions locally in Dutch", async () => {
    const { invoker, seen } = scripted();
    const result = await new TeleCodeCoordinator(backendWith(), { invoker })
      .handleTurn({ contextKey: "1", channel: "voice", utterance: "Wat loopt er nu?" });
    expect(result.reply).toBe("Er is nu niets bezig. Laatste resultaten: hermes:social, Social comments, klaar, Two comments answered, one needs you.");
    expect(seen).toHaveLength(0);
  });
});

describe("fast existing-session follow-ups", () => {
  const mail = { ...social, agent: "claude", provider: "claude", title: "Dentists", sessionId: "dentist",
    lastResult: "Nine e-mails sent. No new replies." };
  const socialRequest = "Ja. Ie. Um. Ja, ik wou vragen of we nog eens kunnen kijken naar de uh social media commentaren. Uh daar moet een nieuwe lijst van opgemaakt worden, want er zijn nieuwe posts geweest ondertussen, dus die commentaren die moeten vernieuwd worden";
  const question = "Ben je daar zeker van? Want ik denk dat er nog een mail is toegekomen";

  it("uses the last verified mail conversation for a fresh read without a planner or approval", async () => {
    const backend = backendWith({
      describeSession: (_, id) => id === mail.sessionId ? mail : undefined,
      readSessionStatus: async () => ({ active: mail, recent: [mail], running: [], message: "" }),
    });
    const send = vi.spyOn(backend, "sendOrSteerSession");
    const { invoker, seen } = scripted();
    const coord = new TeleCodeCoordinator(backend, { invoker });
    const ask = (utterance: string) => coord.handleTurn({ contextKey: "1", channel: "voice", utterance });
    await ask("Welke sessie is actief?");
    expect((await ask(question)).reply).toContain("mail nu");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toEqual({ sessionId: mail.sessionId, steerIfBusy: true, prompt: expect.stringContaining("live inbox") });
    expect((await ask("Nog altijd niks nieuws")).reply).toContain("Nine e-mails");
    expect(seen).toHaveLength(0);
  });

  it("finds the older comments task, then refreshes it without creating or searching", async () => {
    const old = { ...social, title: "Hermes social", lastResult: undefined };
    const newer = { ...old, sessionId: "other", lastResult: "Reel edited." };
    const backend = backendWith({
      describeSession: (_, id) => [old, newer].find(s => s.sessionId === id),
      readSessionStatus: async () => ({ recent: [newer], running: [], message: "" }),
    });
    const send = vi.spyOn(backend, "sendOrSteerSession");
    const search = vi.spyOn(backend, "searchSessions");
    const { invoker, seen } = scripted({ calls: [call("send_or_steer_session",
      { session_id: old.sessionId, prompt: "Review comments on posts from last week." })] });
    const coord = new TeleCodeCoordinator(backend, { invoker });
    const ask = (utterance: string) => coord.handleTurn({ contextKey: "1", channel: "voice", utterance });
    await ask("Review last week's posts");
    send.mockClear();
    expect((await ask("Find the social comment session")).reply).toContain("last week");
    expect(send).not.toHaveBeenCalled();
    expect((await ask(socialRequest)).modelUsed).toBe("local");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toEqual({ sessionId: old.sessionId, steerIfBusy: true, prompt: expect.stringContaining("new posts") });
    expect(search).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
    expect([...matchingTaskGoals("social media commentaren", coord.getTaskLedger("owner")).keys()]).toEqual([old.sessionId]);
  });

  it("leaves ambiguous comment threads to the planner without offering a new start", async () => {
    const other = { ...social, sessionId: "other" };
    const backend = backendWith({ describeSession: (_, id) => id === social.sessionId ? social : other,
      readSessionStatus: async () => ({ recent: [social, other], running: [], message: "" }) });
    const send = vi.spyOn(backend, "sendOrSteerSession");
    const { invoker, seen } = scripted({ text: "Which post?" });
    const coord = new TeleCodeCoordinator(backend, { invoker });
    expect((await coord.handleTurn({ channel: "telegram", contextKey: "1", utterance: "Refresh the social comments list" })).reply).toBe("Which post?");
    expect(seen[0].tools).not.toContain("start_session");
    expect(send).not.toHaveBeenCalled();
  });

  it("does not interpret denials, extra instructions, stale mail or explicit starts as a direct check", () => {
    for (const text of ["Don't check my email", "Niet opnieuw naar de social media commentaren kijken",
      "Check my inbox and reply to everyone", "Refresh social comments about the giveaway",
      "Start a new social comments session", "Find my social comment session and post the drafts"]) {
      expect(followupIntent(text)).toBeUndefined();
    }
    expect(recentMailContext({ role: "assistant", at: Date.now() - 3_600_000, content: "Mail", sessionIds: ["dentist"] }, mail)).toBe(false);
  });
});

describe("coordinator gates", () => {
  it.each(["Stop the mail session", "Kill it", "Please cancel that one", "Breek de mailsessie af", "Annuleer dat", "Zet die sessie stop"])(
    "accepts %s as a stop", (text) => expect(asksToStop(text)).toBe(true));
  it.each(["Don't stop the mail session", "Niet stoppen", "How is the mail session doing?", "Ja"])(
    "does not read %s as a stop", (text) => expect(asksToStop(text)).toBe(false));
  it("accepts a yes only for what was just proposed", () => {
    expect(asksToStop("Yes please", "Shall I stop the mail session?")).toBe(true);
    expect(asksToStop("Yes please", "Shall I check the mail session?")).toBe(false);
    expect(asksForHandoff("Ja, doe maar", "codex", AGENTS, "Claude zit aan de limiet. Zal ik Codex laten overnemen?")).toBe(true);
    expect(asksForHandoff("Ja, doe maar", "antigravity", AGENTS, "Claude zit aan de limiet. Zal ik Codex laten overnemen?")).toBe(false);
  });
  it.each(["Laat Codex dit overnemen", "Ga hiermee verder op Codex", "Continue this on Codex", "Claude is not working, let Codex take over"])(
    "accepts %s as a handoff", (text) => expect(asksForHandoff(text, "codex", AGENTS)).toBe(true));
  it.each(["Don't let Codex take over", "Laat Codex dit niet overnemen", "What did Codex say?"])(
    "does not read %s as a handoff", (text) => expect(asksForHandoff(text, "codex", AGENTS)).toBe(false));
});

describe("coordinator failures", () => {
  it("explains a usage limit in the user's language, with the time it ends", () => {
    const reset = new Date();
    reset.setDate(reset.getDate() + 1);
    reset.setHours(13, 38, 0, 0);
    const error = new CoordinatorUnavailableError("usage_limit", "429 usage_limit_reached", reset.getTime());
    expect(describeCoordinatorFailure(error, "Check my mail please")).toContain("13:38");
    expect(describeCoordinatorFailure(error, "Kun je mijn mail nakijken?")).toContain("13:38");
    expect(describeCoordinatorFailure(error, "Kun je mijn mail nakijken?")).not.toContain("429");
  });
  it("recognises Dutch without mistaking English for it", () => {
    for (const text of ["Kun je mijn mail nakijken?", "Wat loopt er nu?", "Doe maar", "Is er al nieuws over de tandarts?"]) expect(speaksDutch(text)).toBe(true);
    for (const text of ["Check my email again", "What is running?", "Open the social session", "Is he in that one?"]) expect(speaksDutch(text)).toBe(false);
  });
});
