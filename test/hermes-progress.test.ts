import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { AgentSessionManager } from "../src/agent-session-manager.js";
import { HermesController } from "../src/providers/hermes-controller.js";
import { HermesModelNotices } from "../src/providers/hermes-model-notices.js";
import { HermesRuntime, type HermesEvent, type HermesRpc } from "../src/providers/hermes-runtime.js";
import type { SessionRegistry } from "../src/session-registry.js";
import type { ProgressDelivery, TeleCodeConfig } from "../src/config.js";

describe("Hermes model notices", () => {
  const primary = "gpt-6.1-terra", backup = "deepseek/deepseek-v4.1-flash-1214";
  const fallback = { type: "status.update", payload: { kind: "fallback",
    text: `⚠️ Model fallback: ${primary} via custom could not respond (rate limit: HTTP 429: private diagnostics); using ${backup} via custom:openrouter-responses. Primary retry eligible in ~4763 s; recovery is not guaranteed.` } };
  const restored = { type: "status.update", payload: { kind: "lifecycle",
    text: `✅ Primary model restored: ${primary} via custom; fallback ${backup} via custom:openrouter-responses is no longer active.` } };
  const done = (model: string) => ({ type: "message.complete", payload: { text: "Done.", status: "complete", usage: { model } } });
  const usage = { type: "session.usage", payload: { model: backup, fallback_model: backup } };

  it("announces switches once across retries and confirms recovery only after success", () => {
    const notices = new HermesModelNotices();
    const first = notices.turn("a");
    expect(first(fallback)).toBe(`${primary} reached its usage cap. Switched to ${backup}.`);
    expect(first(usage)).toBeUndefined();
    expect(first(done(backup))).toBeUndefined();
    const retry = notices.turn("a");
    expect(retry(restored)).toBeUndefined();
    expect(retry(fallback)).toBeUndefined();
    expect(retry(done(backup))).toBeUndefined();
    const failed = notices.turn("a");
    expect(failed(restored)).toBeUndefined();
    expect(failed({ type: "message.complete", payload: { status: "error" } })).toBeUndefined();
    const back = notices.turn("a");
    expect(back(restored)).toBeUndefined();
    expect(back(done(primary))).toBe(`Back on ${primary}.`);
    expect(notices.turn("a")(done(primary))).toBeUndefined();
    expect(notices.turn("a")(fallback)).toContain(backup);
  });

  it("handles pre-agent switches, silent rebuilds, cooldown joins and independent sessions", () => {
    const notices = new HermesModelNotices();
    const pre = { type: "status.update", payload: { kind: "fallback",
      text: `⚠️ Provider fallback: custom:codex-proxy/${primary} unavailable; using custom:openrouter-responses/${backup} for this response.` } };
    expect(notices.turn("a")(pre)).toBe(`${primary} is unavailable. Switched to ${backup}.`);
    expect(notices.turn("b")(usage)).toBe(`Using fallback model ${backup}.`);
    expect(notices.turn("b")(usage)).toBeUndefined();
    expect(notices.turn("a")(done(primary))).toBe(`Back on ${primary}.`);
    expect(notices.turn("b")(usage)).toBeUndefined();
    const reconnected = notices.turn("b");
    expect(reconnected({ type: "session.usage", payload: { model: primary, fallback_model: null } })).toBeUndefined();
    expect(reconnected(done(primary))).toBe(`Back on ${primary}.`);
    expect(notices.turn("b")(fallback)).toContain(backup);
    notices.reset("b");
    expect(notices.turn("b")(done(primary))).toBeUndefined();
  });

  it.each([true, false])("keeps one coordinated final and restricts notices to the owner (owner=%s)", async owner => {
    const workspace = mkdtempSync(path.join(tmpdir(), "telecode-hermes-notices-"));
    const sessions = new AgentSessionManager();
    const target = sessions.createSession("123", "hermes", { displayName: "Hermes social", workspace, providerSessionId: "native" });
    const reply = vi.fn(async (_ctx: Context, _text: string) => {}), captureProgress = vi.fn(() => true), onFinal = vi.fn();
    const runtime = { available: () => true, external: () => undefined, dispose: async () => {},
      prompt: async (_id: string, _input: string, emit: (text: string, final: boolean, kind?: "model") => Promise<void>) => {
        await emit("Switched to backup.", false, "model");
        await emit("Drafting.", false);
        await emit("Ready.", true);
      } } as unknown as HermesRuntime;
    const registry = { getActiveProvider: () => "hermes", getProgressDelivery: () => "messages" } as unknown as SessionRegistry;
    const controller = new HermesController({ config: { workspace } as TeleCodeConfig, registry, sessions, runtime,
      showModelNotices: () => owner, captureProgress, onFinal, persist: () => {}, reply,
      prompt: (_ctx, text) => text, artifacts: async () => {} });
    const ctx = { chat: { id: 123 } } as unknown as Context;
    try {
      await controller.deliver(ctx, target, "draft");
      await vi.waitFor(() => expect(sessions.getSession(target.id)?.status).toBe("completed"));
      expect(reply).toHaveBeenCalledTimes(1);
      expect(reply).toHaveBeenCalledWith(ctx, owner ? "Hermes social: Switched to backup.\n\nReady." : "Ready.");
      expect(captureProgress).toHaveBeenCalledTimes(owner ? 2 : 1);
      expect(onFinal).toHaveBeenCalledWith(expect.any(String), "Ready.");
    } finally { await controller.dispose(); rmSync(workspace, { recursive: true, force: true }); }
  });

  it("filters by session and admission, drops unrelated diagnostics and keeps notices out of the answer", async () => {
    const listeners = new Set<(event: HermesEvent) => void>();
    const rpc: HermesRpc = {
      request: vi.fn(async () => {
        const events = [
          { ...fallback, session_id: "other" }, { ...fallback, admission_id: "other" },
          { type: "status.update", payload: { kind: "lifecycle", text: "Internal process details" } },
          { type: "status.update", payload: { kind: "fallback", text: "Unexpected private status" } },
          { type: "message.delta", payload: { text: "Working." } }, fallback, usage,
          { type: "message.delta", payload: { text: null } }, done(backup),
        ];
        events.forEach((event, seq) => listeners.forEach(fn => fn({ seq, session_id: "s", admission_id: "a", ...event })));
        return { admission_id: "a" };
      }),
      on: (name, fn) => { if (name === "event") listeners.add(fn); },
      off: (name, fn) => { listeners.delete(fn); },
      start: () => {}, drain: () => {}, kill: () => {},
    };
    const runtime = new HermesRuntime(async () => rpc);
    const emitted: unknown[] = [];
    await runtime.prompt("s", "test", async (text, final, kind) => {
      emitted.push([text, final, kind]);
      if (kind === "model") throw new Error("notice delivery failed");
    });
    expect(emitted).toEqual([
      [`${primary} reached its usage cap. Switched to ${backup}.`, false, "model"],
      ["Working.", false, undefined], ["Done.", true, undefined],
    ]);
  });
});

describe("Hermes shared progress preference", () => {
  it.each(["/new codex", "/new code", "/new openai", "/new claude", "/new claude-code opus", "/new claudecode", "/new agy", "/new antigravity"])("passes %s back to TeleCode while Hermes is active", async command => {
    const runtime = { create: vi.fn(), resume: vi.fn(), command: vi.fn() };
    const reply = vi.fn();
    const controller = new HermesController({ config: {} as TeleCodeConfig, sessions: new AgentSessionManager(),
      registry: { getActiveProvider: () => "hermes" } as unknown as SessionRegistry, runtime: runtime as unknown as HermesRuntime,
      persist: () => {}, reply, prompt: (_ctx, text) => text, artifacts: async () => {} });
    expect(await controller.handle({ chat: { id: 123 } } as unknown as Context, command)).toBe(false);
    expect(runtime.create).not.toHaveBeenCalled();
    expect(runtime.resume).not.toHaveBeenCalled();
    expect(runtime.command).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });

  it.each(["edit", "messages", "none"] as ProgressDelivery[])("honors %s while keeping questions and final answers separate", async mode => {
    const workspace = mkdtempSync(path.join(tmpdir(), "telecode-hermes-progress-"));
    const sessions = new AgentSessionManager();
    const target = sessions.createSession("123", "hermes", { workspace, providerSessionId: "native" });
    const reply = vi.fn(async () => ({ message_id: 7 })), edit = vi.fn(async () => {});
    const runtime = { available: () => true, external: () => undefined, resume: vi.fn(async () => {}),
      prompt: async (_id: string, _text: string, emit: (text: string, final: boolean, kind?: "question" | "model") => Promise<void>) => {
        await emit("Switched to backup.", false, "model");
        await emit("Inspecting.", false); await emit("Found it.", false);
        await emit("Which option?", false, "question"); await emit("Final result.", true);
      }, interrupt: vi.fn(async () => {}), dispose: vi.fn(async () => {}) } as unknown as HermesRuntime;
    const registry = { getActiveProvider: () => "hermes", getProgressDelivery: () => mode, setActiveProvider: () => {} } as unknown as SessionRegistry;
    const controller = new HermesController({ config: { workspace } as TeleCodeConfig, registry, sessions, runtime,
      persist: () => {}, reply, edit, prompt: (_ctx, text) => text, artifacts: async () => {} });
    const ctx = { chat: { id: 123 } } as unknown as Context;
    try {
      expect(await controller.handle(ctx, "/verbosity edit")).toBe(false);
      await controller.handle(ctx, "inspect the fixture");
      await vi.waitFor(() => expect(sessions.getSession(target.id)?.status).toBe("completed"));
      const texts = reply.mock.calls.map(call => String(call[1]));
      expect(texts).toContain("Hermes: Switched to backup.");
      expect(texts.some(text => text.includes("Which option?"))).toBe(true);
      expect(texts).toContain("Final result.");
      if (mode === "edit") {
        expect(texts).toContain("Inspecting."); expect(texts).not.toContain("Found it.");
        expect(edit).toHaveBeenCalledWith(ctx, 7, "Inspecting.\n\nFound it.");
      } else if (mode === "none") {
        expect(texts).not.toContain("Inspecting."); expect(texts).not.toContain("Found it.");
      } else expect(texts).toEqual(expect.arrayContaining(["Inspecting.", "Found it."]));
    } finally { await controller.dispose(); rmSync(workspace, { recursive: true, force: true }); }
  });

  it("flushes streamed message.delta mid-turn commentary on pre-tool null breaks without duplicating the final reply", async () => {
    const listeners = new Map<string, Set<(...args: any[]) => void>>();
    const fire = (name: string, event: HermesEvent) => { for (const fn of listeners.get(name) ?? []) fn(event); };
    const rpc: HermesRpc = {
      request: vi.fn(async (method: string) => {
        if (method === "prompt.submit") {
          queueMicrotask(() => {
            fire("event", { type: "message.delta", session_id: "s1", admission_id: "a1", seq: 1, replay_epoch: "e1", payload: { text: "Checking " } });
            fire("event", { type: "message.delta", session_id: "s1", admission_id: "a1", seq: 2, replay_epoch: "e1", payload: { text: "recent posts." } });
            fire("event", { type: "message.delta", session_id: "s1", admission_id: "a1", seq: 3, replay_epoch: "e1", payload: { text: null } });
            fire("event", { type: "message.delta", session_id: "s1", admission_id: "a1", seq: 4, replay_epoch: "e1", payload: { text: "Found 5 replies." } });
            fire("event", { type: "message.delta", session_id: "s1", admission_id: "a1", seq: 5, replay_epoch: "e1", payload: { text: null } });
            fire("event", { type: "message.delta", session_id: "s1", admission_id: "a1", seq: 6, replay_epoch: "e1", payload: { text: "Final round ready." } });
            fire("event", { type: "message.complete", session_id: "s1", admission_id: "a1", seq: 7, replay_epoch: "e1", payload: { status: "complete", text: "Final round ready." } });
          });
          return { admission_id: "a1" };
        }
        return {};
      }),
      on: (name, fn) => { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name)!.add(fn); },
      off: (name, fn) => { listeners.get(name)?.delete(fn); },
      start: () => {}, drain: () => {}, kill: () => {},
    };
    const runtime = new HermesRuntime(async () => rpc);
    const emitted: Array<{ text: string; final: boolean }> = [];
    await runtime.prompt("s1", "triage", async (text, final) => { emitted.push({ text, final }); });
    expect(emitted).toEqual([
      { text: "Checking recent posts.", final: false },
      { text: "Found 5 replies.", final: false },
      { text: "Final round ready.", final: true },
    ]);
  });

  it("steers a busy Hermes turn via session.redirect with execution_generation and falls back to session.steer when starting up", async () => {
    const listeners = new Map<string, Set<(...args: any[]) => void>>();
    const fire = (name: string, event: HermesEvent) => { for (const fn of listeners.get(name) ?? []) fn(event); };
    const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    let redirectOutcome: Record<string, unknown> = { status: "redirected" };
    const rpc: HermesRpc = {
      request: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        calls.push({ method, params });
        if (method === "prompt.submit") return { admission_id: "a1", execution_generation: 4 };
        if (method === "session.redirect") return redirectOutcome;
        if (method === "session.steer") return { status: "queued" };
        return {};
      }),
      on: (name, fn) => { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name)!.add(fn); },
      off: (name, fn) => { listeners.get(name)?.delete(fn); },
      start: () => {}, drain: () => {}, kill: () => {},
    };
    const runtime = new HermesRuntime(async () => rpc);
    const turn = runtime.prompt("s1", "scan comments", async () => {});
    await vi.waitFor(() => expect(calls.some(c => c.method === "prompt.submit")).toBe(true));

    expect(await runtime.steer("s1", "only Instagram")).toBe("redirected");
    expect(calls[1]).toEqual({ method: "session.redirect", params: { session_id: "s1", text: "only Instagram", execution_generation: 4 } });

    redirectOutcome = { status: "rejected", delivered: false };
    expect(await runtime.steer("s1", "also include TikTok")).toBe("queued");
    expect(calls.at(-1)).toEqual({ method: "session.steer", params: { session_id: "s1", text: "also include TikTok", execution_generation: 4 } });

    fire("event", { type: "message.complete", session_id: "s1", admission_id: "a1", seq: 1, replay_epoch: "e1", payload: { status: "complete", text: "Done." } });
    await turn;
  });

  it("steers a running Hermes session in HermesController instead of rejecting busy input", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "telecode-hermes-steer-"));
    const sessions = new AgentSessionManager();
    const target = sessions.createSession("123", "hermes", { workspace, providerSessionId: "native" });
    const reply = vi.fn(async () => ({ message_id: 1 }));
    let finishTurn!: () => void;
    const promptSpy = vi.fn(async (_id: string, _text: string, emit: (text: string, final: boolean) => Promise<void>) => {
      await new Promise<void>(resolve => { finishTurn = resolve; });
      await emit("Adjusted answer.", true);
    });
    const steerSpy = vi.fn(async () => "redirected" as const);
    const runtime = { available: () => true, external: () => undefined, resume: vi.fn(async () => {}),
      prompt: promptSpy, steer: steerSpy, interrupt: vi.fn(async () => {}), dispose: vi.fn(async () => {}) } as unknown as HermesRuntime;
    const registry = { getActiveProvider: () => "hermes", getProgressDelivery: () => "messages" as ProgressDelivery, setActiveProvider: () => {} } as unknown as SessionRegistry;
    const controller = new HermesController({ config: { workspace } as TeleCodeConfig, registry, sessions, runtime,
      persist: () => {}, reply, prompt: (_ctx, text) => text, artifacts: async () => {} });
    const ctx = { chat: { id: 123 } } as unknown as Context;
    try {
      await controller.handle(ctx, "check all comments");
      await vi.waitFor(() => expect(promptSpy).toHaveBeenCalledTimes(1));
      await controller.handle(ctx, "actually only do Instagram");
      expect(steerSpy).toHaveBeenCalledWith("native", "actually only do Instagram");
      expect(promptSpy).toHaveBeenCalledTimes(1);
      expect(reply.mock.calls.map(c => String(c[1]))).toContain("Got it, steering the current turn.");
      finishTurn();
      await vi.waitFor(() => expect(sessions.getSession(target.id)?.status).toBe("completed"));
    } finally { await controller.dispose(); rmSync(workspace, { recursive: true, force: true }); }
  });
});
