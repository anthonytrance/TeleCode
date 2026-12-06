import { describe, expect, it } from "vitest";
import path from "node:path";
import { antigravityEnv, parseAntigravityModels, runAntigravity } from "../skills/peer-review/scripts/antigravity.mjs";

class Client {
  onUpdate?: (params: any) => void;
  calls: Array<{ method: string; params: any }> = [];
  closed = false;
  options = [
    { id: "model", currentValue: "gemini-4-hydrogen", options: [{ value: "gemini-4-neon" }] },
    { id: "thought_level", currentValue: "medium", options: [{ value: "low" }, { value: "high" }] },
    { id: "mode", currentValue: "default", options: [{ value: "plan" }] },
  ];
  async request(method: string, params: any) {
    this.calls.push({ method, params });
    if (method === "initialize") return {};
    if (method === "session/new" || method === "session/resume") return { sessionId: params.sessionId ?? "reviewer", configOptions: structuredClone(this.options) };
    if (method === "session/set_config_option") {
      this.options.find(option => option.id === params.configId)!.currentValue = params.value;
      return { configOptions: structuredClone(this.options) };
    }
    if (method === "session/prompt") {
      this.onUpdate?.({ sessionId: "unrelated", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "private other session" } } });
      for (const text of ["Independent ", "opinion"]) this.onUpdate?.({ sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
      return { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 2 } };
    }
    throw new Error("unexpected method");
  }
  close() { this.closed = true; }
}

describe("Antigravity requested second opinions", () => {
  it("discovers actual Gemini families and efforts, excluding editor-restricted models", () => {
    expect(parseAntigravityModels("Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\nclaude-opus-5-5-high\tClaude Opus\ngemini-pro-orchestrator\tOrchestrator"))
      .toEqual([{ model: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["high", "low"] }]);
    expect(() => parseAntigravityModels("unknown output")).toThrow("no readable Gemini");
  });
  it("removes API billing routes while preserving the user's normal CLI environment", () => {
    expect(antigravityEnv({ PATH: "path", LOCALAPPDATA: "local", GEMINI_API_KEY: "secret", GOOGLE_API_KEY: "secret", GOOGLE_APPLICATION_CREDENTIALS: "file", GOOGLE_GENAI_USE_VERTEXAI: "true", GOOGLE_CLOUD_PROJECT: "paid-project" }))
      .toEqual({ PATH: "path", LOCALAPPDATA: "local" });
  });
  it("sets explicit model, effort and plan mode, isolates the answer and records the private session", async () => {
    const client = new Client(), ids: string[] = [];
    const result = await runAntigravity({ cwd: process.cwd(), model: "gemini-4-neon", effort: "high", prompt: "const answer = 42;" }, {}, "Review only", { client, onSession: (id: string) => ids.push(id) });
    expect(result).toMatchObject({ ok: true, sessionId: "reviewer", answer: "Independent opinion", applied: { model: "gemini-4-neon", effort: "high", mode: "plan" } });
    expect(ids).toEqual(["reviewer"]);
    expect(client.calls.find(call => call.method === "session/prompt")?.params.prompt[0].text).toContain("const answer = 42;");
    expect(client.closed).toBe(true);
  });
  it("does not send a prompt if an exact setting is unavailable", async () => {
    const client = new Client();
    await expect(runAntigravity({ cwd: process.cwd(), model: "gemini-missing", effort: "high", prompt: "question" }, {}, "Review", { client, onSession: () => {} })).rejects.toThrow("No setting was substituted");
    expect(client.calls.some(call => call.method === "session/prompt")).toBe(false);
    expect(client.closed).toBe(true);
  });
});

describe("Antigravity media reviews", () => {
  it("allows the built-in reader for listed files and reports which ones it really opened", async () => {
    const watched = path.join(process.cwd(), "reel.mp4"), skipped = path.join(process.cwd(), "song.wav");
    const reported = process.platform === "win32" ? `/${watched.replaceAll("\\", "/")}` : watched;
    const client = new Client();
    const prompt = client.request.bind(client);
    client.request = async (method: string, params: any) => {
      if (method === "session/prompt") client.onUpdate?.({ sessionId: params.sessionId, update: { sessionUpdate: "tool_call", kind: "read", title: "File reel.mp4", locations: [{ path: reported }] } });
      return prompt(method, params);
    };
    const result = await runAntigravity({ cwd: process.cwd(), model: "gemini-4-neon", effort: "high", prompt: "Is the end abrupt?",
      files: [{ path: watched, kind: "video" }, { path: skipped, kind: "audio" }] }, {}, "Review only", { client, onSession: () => {}, filesNote: "\n\nFiles supplied: reel.mp4, song.wav" });
    const text = client.calls.find(call => call.method === "session/prompt")?.params.prompt[0].text;
    expect(text).toContain("Open the listed files with your built-in file reader");
    expect(text).not.toContain("Do not use tools");
    expect(text).toContain("Files supplied: reel.mp4");
    expect(result.filesRead).toEqual([reported]);
    expect(result.filesUnread).toEqual([skipped]);
  });
  it("still forbids tools when no files are supplied", async () => {
    const client = new Client();
    await runAntigravity({ cwd: process.cwd(), model: "gemini-4-neon", effort: "high", prompt: "q" }, {}, "Review", { client, onSession: () => {} });
    expect(client.calls.find(call => call.method === "session/prompt")?.params.prompt[0].text).toContain("Do not use tools");
  });
});
