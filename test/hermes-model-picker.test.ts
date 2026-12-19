import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HermesRuntime, type HermesRpc } from "../src/providers/hermes-runtime.js";

describe("Hermes model catalogue", () => {
  it("scans configured providers and sends the selected number to the correct native endpoint with revision fences", async () => {
    let providers = [
      { slug: "codex", name: "Codex login", authenticated: true, models: ["same-model", "new-model"] },
      { slug: "openrouter", name: "OpenRouter", authenticated: true, models: ["same-model", "delisted"], unavailable_models: ["delisted"] },
      { slug: "unconfigured", authenticated: false, models: ["no-access"] },
    ];
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "model.options") return { model: "current", provider: "codex", providers };
      if (method === "session.resume") return { revision: 12, execution_generation: 7 };
      if (method === "session.mutate") return { status: "applied", model: params?.payload };
      throw new Error(`Unexpected ${method}`);
    });
    const rpc = Object.assign(new EventEmitter(), { request, start() {}, drain() {}, kill() {} }) as HermesRpc;
    const runtime = new HermesRuntime(async () => rpc);
    try {
      const report = await runtime.command("native", "/model list", "whatsapp");
      expect(request).toHaveBeenCalledWith("model.options", { session_id: "native", include_unconfigured: false, refresh: true }, 60_000);
      expect(report.output).toContain("3. same-model (OpenRouter)");
      expect(report.output).not.toContain("no-access");
      expect(report.output).not.toContain("delisted");
      providers = [...providers].reverse();
      await runtime.command("native", "/model 3", "whatsapp");
      expect(request.mock.calls.filter(call => call[0] === "session.mutate").at(-1)?.[1]).toEqual(expect.objectContaining({ session_id: "native",
        expected_revision: 12, expected_generation: 7, operation: "model", payload: { model: '"same-model" --provider "openrouter"' } }));
      const mutations = request.mock.calls.filter(call => call[0] === "session.mutate").length;
      await expect(runtime.command("native", "/model 0", "whatsapp")).rejects.toThrow("1 to 3");
      await expect(runtime.command("native", "/model 3", "telegram")).rejects.toThrow("Run /model");
      await expect(runtime.command("other-session", "/model 3", "whatsapp")).rejects.toThrow("Run /model");
      expect(request.mock.calls.filter(call => call[0] === "session.mutate")).toHaveLength(mutations);
    } finally { await runtime.dispose(); }
  });

  it("opens plain /model with the session's model and level, then lists only the short names", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "hermes-aliases-"));
    writeFileSync(path.join(home, "config.yaml"), "model:\n  default: x\nmodel_aliases:\n  fast:\n    provider: openrouter\n    model: vendor/fast-1\n  quick:\n    provider: openrouter\n    model: vendor/fast-1\n  deep:\n    provider: zai\n    model: deep-2\nother: 1\n");
    const saved = process.env.HERMES_HOME; process.env.HERMES_HOME = home;
    const request = vi.fn(async (method: string) => {
      if (method === "session.resume") return { revision: 1, execution_generation: 1, info: { model: "deep-2", provider: "zai", reasoning_effort: "high" } };
      throw new Error(`Unexpected ${method}`);
    });
    const rpc = Object.assign(new EventEmitter(), { request, start() {}, drain() {}, kill() {} }) as HermesRpc;
    const runtime = new HermesRuntime(async () => rpc);
    try {
      const lines = (await runtime.command("native", "/model", "chat")).output!.split("\n");
      expect(lines[0]).toBe("Model: deep (deep-2). Reasoning: high.");
      expect(lines.slice(1, 3)).toEqual(["1. fast", "2. deep"]);
      expect(lines).toHaveLength(4);
      expect(request).not.toHaveBeenCalledWith("model.options", expect.anything(), expect.anything());
    } finally {
      await runtime.dispose();
      if (saved === undefined) delete process.env.HERMES_HOME; else process.env.HERMES_HOME = saved;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
