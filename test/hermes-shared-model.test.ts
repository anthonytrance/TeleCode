import { describe, expect, it } from "vitest";
import { HermesRuntime, type HermesRpc } from "../src/providers/hermes-runtime.js";

const sandbox = { attach: ["attach"], workspace: "C:\\agent\\work", inbox: "C:\\agent\\inbox", outbox: "C:\\agent\\outbox" };

function fake(sessions: Record<string, Record<string, any>>) {
  const calls: Array<{ method: string; params: any }> = [];
  const rpc: HermesRpc = {
    async request(method: string, params: any = {}) {
      calls.push({ method, params });
      if (method === "session.create") return { session_id: "new", info: { model: params.model ?? "terra", reasoning_effort: params.reasoning } };
      if (method === "session.resume") return { revision: 1, execution_generation: 1, info: sessions[params.session_id] };
      if (method === "session.mutate") {
        if (params.session_id === "stuck") throw new Error("launch_credentials_unavailable");
        if (params.session_id === "long" && !params.payload.confirm) return { status: "confirmation_required", confirm: "token", confirm_message: "!!! LARGE CONTEXT MODEL SWITCH !!!" };
        return { model: "meta/muse-ember-1.1" };
      }
      if (method === "command.dispatch") return { type: "exec", output: "ok" };
      throw new Error("unexpected " + method);
    },
    on() { return undefined; }, off() { return undefined; }, start() {}, drain() {}, kill() {},
  };
  return { rpc, calls };
}

describe("shared model setting of an external Hermes agent", () => {
  it("creates sessions that follow the agent's config and sends the level as Hermes' reasoning field", async () => {
    const { rpc, calls } = fake({});
    const runtime = new HermesRuntime(async () => rpc, "social", sandbox);
    await runtime.create("C:\\agent\\work", "astra", "low");
    expect(calls[0].params).toEqual({ cwd: "C:\\agent\\work", model: "astra", reasoning: "low", follow_profile_config: true });
  });

  it("does not make the owner's own Hermes sessions follow a config", async () => {
    const { rpc, calls } = fake({});
    await new HermesRuntime(async () => rpc).create("C:\\work");
    expect(calls[0].params).toEqual({ cwd: "C:\\work" });
  });

  it("moves frozen sessions, leaves following and already matching ones alone", async () => {
    const target = { alias: "muse", model: "meta/muse-ember-1.1", provider: "custom:openrouter-muse-xhigh", effort: "xhigh" };
    const { rpc, calls } = fake({
      frozen: { model: "gpt-6.1-terra", provider: "custom:codex-proxy", reasoning_effort: "high" },
      follows: { model: "gpt-6.1-terra", launch_request: { follow_profile_config: true } },
      same: { model: target.model, provider: target.provider, reasoning_effort: "xhigh" },
      level: { model: target.model, provider: target.provider, reasoning_effort: "low" },
    });
    const result = await new HermesRuntime(async () => rpc, "social", sandbox).moveSessions(["frozen", "follows", "same", "level"], target);
    expect(result).toEqual({ moved: 2, following: 1, unchanged: 1, stuck: [], failed: [] });
    const writes = calls.filter((call) => call.method !== "session.resume").map((call) => [call.method, call.params.session_id, call.params.payload?.model ?? call.params.arg]);
    expect(writes.sort()).toEqual([["session.mutate", "frozen", "muse"], ["command.dispatch", "frozen", "xhigh"], ["command.dispatch", "level", "xhigh"]].sort());
  });

  it("confirms Hermes' switch warning and reports sessions whose launch key is gone", async () => {
    const target = { alias: "muse", model: "meta/muse-ember-1.1", provider: "custom:openrouter-muse-xhigh" };
    const old = { model: "gpt-6.1-terra", provider: "custom:codex-proxy" };
    const { rpc, calls } = fake({ long: old, stuck: old });
    const result = await new HermesRuntime(async () => rpc, "social", sandbox).moveSessions(["long", "stuck"], target);
    expect(result).toEqual({ moved: 1, following: 0, unchanged: 0, stuck: ["stuck"], failed: [] });
    expect(calls.filter((call) => call.method === "session.mutate" && call.params.session_id === "long").map((call) => call.params.payload.confirm)).toEqual([undefined, "token"]);
  });

  it("refuses /model everyone for an agent without a shared setting", async () => {
    const { rpc } = fake({});
    await expect(new HermesRuntime(async () => rpc, "social", sandbox).everyone("muse")).rejects.toThrow(/shared model setting/);
  });
});

describe("/new everyone", () => {
  it("gives every chat that used the agent a fresh conversation and leaves chats on other providers where they are", async () => {
    const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = (await import("node:path")).default;
    const { AgentSessionManager } = await import("../src/agent-session-manager.js");
    const { HermesController } = await import("../src/providers/hermes-controller.js");
    const root = mkdtempSync(path.join(tmpdir(), "telecode-new-everyone-"));
    const guestFolder = path.join(root, "people", "guest");
    mkdirSync(guestFolder, { recursive: true });
    try {
      const sessions = new AgentSessionManager();
      const meta = { profile: "social" };
      sessions.createSession("owner", "hermes", { workspace: root, providerSessionId: "o1", metadata: meta });
      sessions.createSession("guest", "hermes", { workspace: guestFolder, providerSessionId: "g1", metadata: meta });
      const codexRecord = sessions.createSession("away", "codex", { workspace: root });
      sessions.createSession("away", "hermes", { workspace: root, providerSessionId: "a1", metadata: meta, select: false } as any);
      sessions.createSession("other", "codex", { workspace: root });
      const active: Record<string, string> = { owner: "hermes", guest: "hermes", away: "codex", other: "codex" };
      const registry = { getActiveProvider: (lane: string) => active[lane], setActiveProvider: (lane: string, provider: string) => { active[lane] = provider; } } as any;
      let n = 0;
      const created: string[] = [];
      const runtime = { available: () => true, external: () => ({ workspace: root, inbox: root, outbox: root, attach: ["x"] }),
        create: async (workspace: string) => { created.push(workspace); return { id: `new${++n}`, info: { model: "m" } }; }, dispose: async () => {} } as any;
      const controller = new HermesController({ config: { workspace: path.join(root, "owner-home") } as any, registry, sessions, runtime,
        runtimeFor: () => runtime, persist: () => {}, reply: async () => {}, prompt: (_ctx: any, text: string) => text, artifacts: async () => {} });
      const text = await controller.freshForEveryone("social");
      expect(text).toContain("3 chats");
      expect(created.sort()).toEqual([root, root, guestFolder].sort());
      expect(sessions.getSelectedSession("guest")?.providerSessionId).toMatch(/^new/);
      expect(sessions.getSelectedSession("away")?.id).toBe(codexRecord.id);
      expect(active.away).toBe("codex");
      expect(sessions.getSelectedSession("other")?.provider).toBe("codex");
      await controller.dispose();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
