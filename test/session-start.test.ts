import { describe, expect, it, vi } from "vitest";
import { claudeEffort, codexStartText, hermesDefaults, sessionStartText } from "../src/session-start.js";
import { HermesRuntime, type HermesRpc } from "../src/providers/hermes-runtime.js";

describe("session launch settings", () => {
  it("keeps the settings in a predictable order without invented limits", () => {
    expect(sessionStartText("Claude", "opus", "high", 200000)).toBe(
      "New Claude session ready.\nModel: opus. Reasoning: high. Auto-compact: 200,000 tokens.");
    expect(sessionStartText("Hermes", "test", undefined)).toContain("Reasoning: provider default. Auto-compact: provider managed.");
    expect(codexStartText({ model: "test", reasoningEffort: "medium" }, undefined, "missing-home")).toContain(
      "Model: test. Reasoning: medium. Auto-compact: provider managed.");
    expect(claudeEffort("missing-home", "missing-workspace")).toBeUndefined();
    expect(hermesDefaults("../other")).toEqual({});
  });

  it("sends Hermes overrides on session.create without a global config change", async () => {
    const request = vi.fn(async () => ({ session_id: "one", info: { model: "test", reasoning_effort: "high" } }));
    const runtime = new HermesRuntime(async () => ({ request }) as unknown as HermesRpc);
    await runtime.create("workspace", "test", "high");
    expect(request).toHaveBeenCalledExactlyOnceWith("session.create", {
      cwd: "workspace", model: "test", reasoning: "high",
    });
  });
});
