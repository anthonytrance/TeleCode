import { describe, expect, it } from "vitest";
import type { VoiceSessionEntry, VoiceSessionsSnapshot } from "../src/bot.js";
import {
  formatRecentResultsForVoice,
  formatRunningForVoice,
  VoiceAnnouncer,
  VoiceTurnQueue,
  type VoiceTurn,
} from "../src/whatsapp/voice-turns.js";

const settle = () => new Promise(resolve => setImmediate(resolve));

/** Records every turn and lets the test decide when it finishes. */
function queueWithManualTurns() {
  const started: Array<VoiceTurn & { finish(): void; fail(error: Error): void }> = [];
  const errors: Array<{ error: unknown; text: string }> = [];
  const queue = new VoiceTurnQueue(turn => new Promise<void>((resolve, reject) => {
    started.push(Object.assign(Object.create(turn) as VoiceTurn, { finish: resolve, fail: reject }));
  }), (error, turn) => errors.push({ error, text: turn.text }));
  return { queue, started, errors };
}

describe("spoken requests", () => {
  it("joins a request that arrives before anything was sent", () => {
    const { queue, started } = queueWithManualTurns();
    queue.add("a", "Check my email.");
    queue.add("b", "And the social comments.");
    expect(started.map(turn => turn.text)).toEqual(["Check my email.", "Check my email.\nAnd the social comments."]);
    expect(started[0].signal.aborted).toBe(true);
    expect(started[1].signal.aborted).toBe(false);
    expect(started[1].id).toBe("b");
  });

  it("never repeats a request that was already sent, and runs the next one after it", async () => {
    const { queue, started } = queueWithManualTurns();
    queue.add("a", "Start the mix check.");
    started[0].commit();
    queue.add("b", "What runs now?");
    queue.add("c", "And what did the mail say?");
    expect(started).toHaveLength(1);
    expect(started[0].signal.aborted).toBe(false);
    started[0].finish();
    await settle();
    expect(started.map(turn => turn.text)).toEqual(["Start the mix check.", "What runs now?\nAnd what did the mail say?"]);
    started[1].finish();
    await settle();
    expect(queue.busy).toBe(false);
  });

  it("a late ending of a joined turn does not disturb the newer one", async () => {
    const { queue, started, errors } = queueWithManualTurns();
    queue.add("a", "One");
    queue.add("b", "Two");
    started[0].fail(new Error("Call ended or changed."));
    await settle();
    expect(errors).toEqual([]);
    expect(queue.busy).toBe(true);
    started[1].commit();
    queue.add("c", "Three");
    expect(started).toHaveLength(2);
  });

  it("answers first when the caller keeps adding", () => {
    const { queue, started } = queueWithManualTurns();
    for (const word of ["one", "two", "three", "four", "five"]) queue.add(word, word);
    expect(started).toHaveLength(4);
    expect(started[3].signal.aborted).toBe(false);
  });

  it("cancels only what was not sent", async () => {
    const { queue, started } = queueWithManualTurns();
    expect(queue.cancel()).toBe(false);
    queue.add("a", "Start something");
    expect(queue.cancel()).toBe(true);
    expect(started[0].signal.aborted).toBe(true);
    expect(queue.busy).toBe(false);

    queue.add("b", "Start something else");
    started[1].commit();
    expect(queue.cancel()).toBe(false);
    queue.add("c", "And this");
    expect(queue.cancel()).toBe(true);
    expect(started[1].signal.aborted).toBe(false);
    started[1].finish();
    await settle();
    expect(started).toHaveLength(2);
  });

  it("reports a failure once and continues with the next request", async () => {
    const { queue, started, errors } = queueWithManualTurns();
    queue.add("a", "First");
    started[0].commit();
    queue.add("b", "Second");
    started[0].fail(new Error("no model"));
    await settle();
    expect(errors).toHaveLength(1);
    expect(errors[0].text).toBe("First");
    expect(started[1].text).toBe("Second");
  });
});

describe("spoken background news", () => {
  function announcer() {
    let now = 1_000_000;
    let busy = false;
    const said: string[] = [];
    const notes: string[] = [];
    const subject = new VoiceAnnouncer({ say: text => said.push(text), note: text => notes.push(text), busy: () => busy, now: () => now });
    return { subject, said, notes, setBusy: (value: boolean) => { busy = value; }, pass: (ms: number) => { now += ms; subject.tick(); } };
  }

  it("paces progress and says only the newest line", () => {
    const { subject, said, pass } = announcer();
    subject.update("a", "Opening the inbox");
    expect(said).toEqual([]);
    pass(4_000);
    subject.update("a", "Reading 12 messages");
    pass(4_000);
    expect(said).toEqual(["Progress update, still working. Reading 12 messages"]);
    subject.update("a", "Reading the third message");
    pass(10_000);
    subject.update("a", "Writing the summary");
    expect(said).toHaveLength(1);
    pass(10_000);
    expect(said).toEqual(["Progress update, still working. Reading 12 messages", "Progress update, still working. Writing the summary"]);
    pass(60_000);
    expect(said).toHaveLength(2);
  });

  it("does not talk over the caller, a running request or its own voice", () => {
    const { subject, said, pass, setBusy } = announcer();
    subject.update("a", "Halfway");
    pass(7_900);
    subject.callerSpoke();
    pass(200);
    expect(said).toEqual([]);
    setBusy(true);
    pass(5_000);
    expect(said).toEqual([]);
    setBusy(false);
    subject.assistantSpoke();
    pass(1_000);
    expect(said).toEqual([]);
    pass(2_000);
    expect(said).toHaveLength(1);
  });

  it("gives a result at the first pause, also during a running request, and drops older progress", () => {
    const { subject, said, pass, setBusy } = announcer();
    setBusy(true);
    subject.update("a", "Halfway");
    subject.callerSpoke();
    subject.result("a", "Mail checked. Two new messages.");
    expect(said).toEqual([]);
    pass(1_600);
    expect(said).toEqual(["Mail checked. Two new messages."]);
    setBusy(false);
    pass(60_000);
    expect(said).toHaveLength(1);
  });

  it("spreads progress over several sessions", () => {
    const { subject, said, pass } = announcer();
    subject.update("a", "A");
    subject.update("b", "B");
    pass(8_000);
    expect(said).toHaveLength(1);
    pass(4_000);
    expect(said).toHaveLength(1);
    pass(4_000);
    expect(said.map(text => text.at(-1))).toEqual(["A", "B"]);
  });

  it("keeps other sessions silent and limits their notes", () => {
    const { subject, said, notes, pass } = announcer();
    subject.background("x", "Compiling");
    subject.background("x", "Testing");
    subject.background("x", "Packaging");
    expect(notes).toEqual(["Compiling"]);
    pass(30_000);
    expect(notes).toEqual(["Compiling", "Packaging"]);
    expect(said).toEqual([]);
  });
});

describe("what GPT-Live knows without asking", () => {
  const now = 1_750_000_000_000;
  const entry = (overrides: Partial<VoiceSessionEntry>): VoiceSessionEntry => ({
    id: "s", provider: "codex", title: "Mix", status: "completed", channel: "Telegram", isCurrentChat: false, isSelected: false,
    updatedAt: now - 7_200_000, ...overrides,
  });
  const snapshot = (overrides: Partial<VoiceSessionsSnapshot>): VoiceSessionsSnapshot => ({
    currentChat: "WhatsApp", activeProvider: "codex", running: [], recent: [], searchIndexReady: true, indexedFiles: 1, ...overrides,
  });

  it("gives the actual result of recent sessions with its age", () => {
    const lines = formatRecentResultsForVoice(snapshot({ recent: [
      entry({ title: "Mail", agent: "hermes", lastResult: "Two new messages.\n\nOne from the dentist." }),
      entry({ title: "Busy", status: "running", lastResult: "Old" }),
      entry({ title: "Empty" }),
      entry({ title: "Long", lastResult: "x".repeat(2_000) }),
    ] }), now);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('Earlier result, hermes session "Mail", 2 hours ago: Two new messages. One from the dentist.');
    expect(lines[1].length).toBeLessThan(1_100);
    expect(lines[1]).toContain("there is more");
  });

  it("names what runs in one line", () => {
    expect(formatRunningForVoice(snapshot({}))).toBe("Nothing is running now.");
    expect(formatRunningForVoice(snapshot({ running: [entry({ status: "running" }), entry({ id: "t", agent: "hermes:social", title: "Comments", status: "running" })] })))
      .toBe('Running now: codex "Mix", hermes:social "Comments".');
  });
});

