import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceSessionEntry, VoiceSessionsSnapshot } from "../src/bot.js";
import { CoordinatorUnavailableError, type CoordinatorTurnOptions, type CoordinatorTurnResult } from "../src/coordinator.js";
import type { WhatsAppConfig } from "../src/whatsapp/config.js";
import type { WhatsAppCoreAgent } from "../src/whatsapp/core-agent.js";

const OWNER = "32400000002@s.whatsapp.net";

class FakeChannel {
  static latest: FakeChannel;
  sent: Array<{ type: string; channel: string; delegation_item_id?: string; content: Array<{ text: string }> }> = [];
  open = false;
  private opened = () => {};
  private received = (_raw: string) => {};
  constructor() { FakeChannel.latest = this; }
  isOpen() { return this.open; }
  onOpen(fn: () => void) { this.opened = fn; }
  onClosed() {}
  onMessage(fn: (raw: string) => void) { this.received = fn; }
  sendMessage(raw: string) { this.sent.push(JSON.parse(raw)); }
  close() { this.open = false; }
  connect() { this.open = true; this.opened(); }
  receive(event: unknown) { this.received(JSON.stringify(event)); }
  /** What GPT-Live was asked to say, and what it was told silently. */
  texts(channel: "spoken" | "silent") {
    const spoken = (entry: { channel: string }) => entry.channel === "speakable";
    const merged: string[] = [];
    let last = "";
    for (const entry of this.sent as Array<FakeChannel["sent"][number] & { event_id: string }>) {
      if (spoken(entry) !== (channel === "spoken")) continue;
      const base = entry.event_id.split("_").slice(0, 2).join("_");
      if (base === last) merged[merged.length - 1] += entry.content[0].text;
      else merged.push(entry.content[0].text);
      last = base;
    }
    return merged;
  }
}

vi.mock("node-datachannel", () => ({ default: {
  PeerConnection: class {
    addTrack() { return { isOpen: () => false, onMessage() {}, sendMessageBinary() {} }; }
    createDataChannel() { return new FakeChannel(); }
    onGatheringStateChange(fn: (state: string) => void) { setImmediate(() => fn("complete")); }
    setLocalDescription() {}
    setRemoteDescription() {}
    localDescription() { return { sdp: "v=0 offer" }; }
    close() {}
  },
  Audio: class { addOpusCodec() {} addSSRC() {} },
} }));
vi.mock("opusscript", () => ({ default: class { static Application = { VOIP: 1 }; encode() { return Buffer.alloc(2); } decode() { return Buffer.alloc(2); } delete() {} } }));
vi.mock("baileys-voip", async importActual => ({
  ...await importActual<typeof import("baileys-voip")>(),
  entersState: async () => {},
  createAudioPlayer: () => ({ on() {}, play() {}, stop() {} }),
}));

const { WhatsAppVoiceLiveBridge } = await import("../src/whatsapp/voice-live.js");

const wait = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const reply = (text: string, overrides: Partial<CoordinatorTurnResult> = {}): CoordinatorTurnResult =>
  ({ reply: text, toolsExecuted: [], modelUsed: "test", fallbackUsed: false, durationMs: 5, ...overrides });

describe("a simulated WhatsApp call", () => {
  let dir: string;
  let setupBody: { session: { instructions: string; initial_items: Array<{ content: Array<{ text: string }> }> } };
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "tc-voice-"));
    const claims = Buffer.from(JSON.stringify({ exp: 4_102_444_800 })).toString("base64url");
    writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ tokens: { access_token: `x.${claims}.x`, account_id: "test" } }));
    vi.stubEnv("CODEX_HOME", dir);
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
      setupBody = JSON.parse(init.body);
      return new Response("v=0 answer", { status: 200 });
    }));
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const mail: VoiceSessionEntry = { id: "mail-1", provider: "hermes", title: "Mail", status: "completed", channel: "Telegram",
    isCurrentChat: false, isSelected: false, updatedAt: Date.now() - 3_600_000, lastResult: "Two new messages, one from the dentist." };

  async function startCall(handleTurn: (options: CoordinatorTurnOptions) => Promise<CoordinatorTurnResult>) {
    let snapshot: VoiceSessionsSnapshot = { currentChat: "WhatsApp", activeProvider: "codex", running: [], recent: [mail], searchIndexReady: true, indexedFiles: 1 };
    let onJob: (id: string, text: string) => void = () => {};
    let onProgress: (id: string, text: string) => void = () => {};
    const chat: string[] = [];
    const turns: CoordinatorTurnOptions[] = [];
    const stopSession = vi.fn(async () => ({ ok: true, action: "stopped", message: "Stop requested for Mail." }));
    const agent = {
      getContextKey: () => "900",
      getCoordinator: () => ({ handleTurn: (options: CoordinatorTurnOptions) => { turns.push(options); return handleTurn(options); } }),
      getSessionsSnapshot: () => snapshot,
      getSessionsSnapshotByContextKey: () => snapshot,
      describeActiveSession: () => "none",
      subscribeJobs: (_chat: string, job: typeof onJob, progress: typeof onProgress) => { onJob = job; onProgress = progress; return () => {}; },
      registerVoiceTap: () => () => {},
      stopSession,
      sendText: async (_chat: string, text: string) => { chat.push(text); },
    } as unknown as WhatsAppCoreAgent;
    const log = path.join(dir, "voice-debug.jsonl");
    const bridge = new WhatsAppVoiceLiveBridge({ number: "32400000001", owners: ["32400000002"], guests: [] } as unknown as WhatsAppConfig, agent, log);
    const call = Object.assign(new EventEmitter(), {
      direction: "incoming", subscribe() {}, hangup: async () => {}, stats: () => ({ framesDropped: 0 }),
      receiver: { subscribe: () => Object.assign(new EventEmitter(), { destroy() {} }) },
    });
    await bridge.handleIncomingCall({ callerPn: OWNER, caller: OWNER, isGroup: false, isVideo: false, accept: async () => call } as never, () => undefined);
    const channel = FakeChannel.latest;
    channel.connect();
    let delegation = 0;
    return {
      channel, chat, turns, stopSession, bridge, log,
      setSnapshot: (next: Partial<VoiceSessionsSnapshot>) => { snapshot = { ...snapshot, ...next }; },
      job: (id: string, text: string) => onJob(id, text),
      progress: (id: string, text: string) => onProgress(id, text),
      ask: (text: string) => {
        channel.receive({ type: "input_transcript.added", item: { text } });
        channel.receive({ type: "delegation.created", item: { id: `d${++delegation}`, type: "delegation", target: "client", content: [{ text }] } });
      },
      assistant: (text: string) => channel.receive({ type: "output_transcript.added", item: { text } }),
      hangUp: () => channel.receive({ type: "session.closed" }),
    };
  }

  it("gives GPT-Live the overview once and the earlier results behind it", async () => {
    const call = await startCall(async () => reply("ok"));
    expect(setupBody.session.initial_items[0].content[0].text).toContain("Initial TeleCode state");
    const silent = call.channel.texts("silent");
    expect(silent).toHaveLength(1);
    expect(silent[0]).toContain("Two new messages, one from the dentist.");
    expect(call.channel.texts("spoken")).toEqual([]);
    call.hangUp();
  });

  it("answers a request and passes on what was said without the coordinator", async () => {
    const call = await startCall(async () => reply("The dentist confirmed your appointment."));
    call.channel.receive({ type: "input_transcript.added", item: { text: "Good morning" } });
    call.assistant("Good morning Anthony, the dentist wrote to you.");
    call.ask("What did they say exactly?");
    await wait();
    expect(call.turns[0].utterance).toBe("What did they say exactly?");
    expect(call.turns[0].recentExchange).toBe("Anthony: Good morning\nTeleCode: Good morning Anthony, the dentist wrote to you.");
    expect(call.channel.texts("spoken")).toEqual(["The dentist confirmed your appointment."]);
    call.hangUp();
  });

  it("keeps both requests when the second comes before the first is answered", async () => {
    const call = await startCall(options => new Promise((resolve, reject) => {
      options.signal!.addEventListener("abort", () => reject(new Error("Call ended or changed.")));
      setTimeout(() => resolve(reply(`Answer to: ${options.utterance}`)), 30);
    }));
    call.ask("Check my email.");
    await wait(5);
    call.ask("Also check the social comments.");
    await wait(60);
    expect(call.channel.texts("spoken")).toEqual(["Answer to: Check my email.\nAlso check the social comments."]);
    call.hangUp();
  });

  it("lets a request that was already sent finish before the next one", async () => {
    const call = await startCall(async options => {
      if (call.turns.length === 1) options.onDispatch!();
      await wait(20);
      expect(options.signal!.aborted).toBe(false);
      return reply(`Done: ${options.utterance}`);
    });
    call.ask("Start the mix check.");
    await wait(5);
    call.ask("What is running?");
    await wait(80);
    expect(call.channel.texts("spoken")).toEqual(["Done: Start the mix check.", "Done: What is running?"]);
    call.hangUp();
  });

  it("stop drops an unanswered request, and only then a running worker", async () => {
    const call = await startCall(options => new Promise((_resolve, reject) => {
      options.signal!.addEventListener("abort", () => reject(new Error("Call ended or changed.")));
    }));
    call.ask("Start een nieuwe sessie voor de mix.");
    await wait();
    call.ask("Stop maar.");
    await wait();
    expect(call.stopSession).not.toHaveBeenCalled();
    expect(call.channel.texts("spoken")).toEqual(["Oké, die laatste vraag laat ik vallen. Daarvan is niets verstuurd."]);
    call.ask("Stop.");
    await wait();
    expect(call.stopSession).toHaveBeenCalledOnce();
    expect(call.channel.texts("spoken")[1]).toBe("Stop requested for Mail.");
    call.hangUp();
  });

  it("finishes a request after hanging up and answers in the chat", async () => {
    const call = await startCall(async options => { await wait(20); options.onDispatch!(); return reply("Codex is checking the mix."); });
    call.ask("Let Codex check the mix.");
    call.hangUp();
    await wait(60);
    expect(call.turns[0].signal!.aborted).toBe(false);
    expect(call.chat).toEqual(["Codex is checking the mix."]);
  });

  it("starts nothing new when TeleCode itself shuts down", async () => {
    const call = await startCall(options => new Promise((_resolve, reject) => {
      options.signal!.addEventListener("abort", () => reject(new Error("Call ended or changed.")));
    }));
    call.ask("Let Codex check the mix.");
    await wait();
    call.bridge.close();
    await wait();
    expect(call.turns[0].signal!.aborted).toBe(true);
    expect(call.chat).toEqual([]);
  });

  it("speaks a late failure, and explains an unavailable model in plain words", async () => {
    const call = await startCall(async options => {
      if (call.turns.length === 1) { setTimeout(() => options.onLateFailure!("That did not get through to Mail after all."), 10); return reply("Passing it on."); }
      throw new CoordinatorUnavailableError("network", "No connection: ECONNRESET at 10.0.0.1");
    });
    call.ask("Tell the mail session to continue.");
    await wait(30);
    expect(call.channel.texts("spoken")).toEqual(["Passing it on.", "That did not get through to Mail after all."]);
    call.ask("What is it doing?");
    await wait(10);
    expect(call.channel.texts("spoken").at(-1)).toBe("The coordinator can't reach its model right now. Nothing was sent. Please try again in a moment.");
    call.hangUp();
  });

  it("announces a finished task once and sends session changes instead of full overviews", async () => {
    const call = await startCall(async () => reply("ok"));
    const running: VoiceSessionEntry = { ...mail, id: "w1", title: "Mix", provider: "codex", status: "running", lastResult: undefined, latestActivity: "Reading" };
    const silentBefore = call.channel.texts("silent").length;
    call.setSnapshot({ running: [running] });
    call.progress("w1", "codex, Mix. Reading the project");
    await wait(2_700);
    expect(call.channel.texts("silent").slice(silentBefore)).toEqual(['Running now: codex "Mix".']);
    call.setSnapshot({ running: [], recent: [{ ...running, status: "completed" }, mail] });
    call.job("w1", "codex, Mix, completed. The mix is fine.");
    await wait(2_700);
    expect(call.channel.texts("spoken")).toEqual(["codex, Mix, completed. The mix is fine."]);
    expect(call.channel.texts("silent").slice(silentBefore)).toEqual(['Running now: codex "Mix".', "Nothing is running now."]);
    call.hangUp();
  }, 10_000);

  it("logs timing without anything that was said", async () => {
    const call = await startCall(async () => reply("A private answer."));
    call.ask("A private question");
    await wait();
    call.assistant("A private answer.");
    call.hangUp();
    const text = readFileSync(call.log, "utf8");
    const events = text.trim().split("\n").map(line => JSON.parse(line) as { event: string });
    expect(events.map(entry => entry.event)).toEqual(["media_ready", "delegation", "coordinator_turn", "reply_spoken", "media_end"]);
    expect(text).not.toMatch(/private/i);
  });
});
