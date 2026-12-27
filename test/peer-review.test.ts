import { fork, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { codexArgs, filesNote, listModels, mergeClaudeConfiguredModels, reviewerEnv, runPeerReview, validateRequest } from "../skills/peer-review/scripts/peer-review.mjs";

const helper = fileURLToPath(new URL("../skills/peer-review/scripts/peer-review.mjs", import.meta.url));
let workspace: string;
let workerPath: string;
let receiptRoot: string;

beforeAll(() => {
  workspace = mkdtempSync(path.join(os.tmpdir(), "telecode-peer-unit-"));
  receiptRoot = path.join(workspace, "receipts");
  workerPath = path.join(workspace, "worker.mjs");
  writeFileSync(workerPath, `
import {spawn} from "node:child_process";
import {readFileSync,writeFileSync} from "node:fs";
import {randomUUID} from "node:crypto";
import path from "node:path";
import {guardWorker} from ${JSON.stringify(pathToFileURL(helper).href)};
process.once("message", (r) => {
  guardWorker(r.timeoutMs);
  if (r.operation === "models") {
    const catalogue = JSON.parse(readFileSync(path.join(r.cwd, "models.json"), "utf8"));
    if (catalogue.hang) r.prompt = "hang";
    else { process.send({type:"result", result:catalogue}); return; }
  }
  if (r.prompt === "hang") {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {stdio:"ignore", windowsHide:true});
    writeFileSync(path.join(r.cwd, "pids.json"), JSON.stringify({worker:process.pid, child:child.pid}));
    return;
  }
  if (r.prompt === "crash") process.exit(4);
  if (r.prompt === "fail") { process.send({type:"result", result:{ok:false, sessionId:r.providerSessionId, code:"provider_error", error:"unavailable"}}); return; }
  process.send({type:"result", result:{ok:true, sessionId:r.resume ?? r.providerSessionId ?? randomUUID(), answer:r.prompt, applied:{model:r.model,effort:r.effort}}});
});
`);
});

afterAll(() => rmSync(workspace, { recursive: true, force: true }));

function request(overrides = {}) {
  return { provider: "claude", model: "sonnet", effort: "medium", cwd: workspace, prompt: "review", ...overrides };
}
function call(raw = request()) { return runPeerReview(raw, { workerPath, receiptRoot }); }

it("lists cached Codex offerings alongside a fresh Claude catalogue with per-model efforts", async () => {
  const home = path.join(workspace, "codex-home");
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ fetched_at: "t", models: [
    { slug: "visible-model", display_name: "Visible", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "max" }] },
    { slug: "hidden-model", visibility: "hide", supported_reasoning_levels: [] },
  ] }));
  const probeOptions = { workerPath, cwd: workspace };
  const catalogue = { ok: true, fetchedAt: "now", models: [
    { model: "new-alias", resolvedModel: "new-model-id", efforts: ["low", "max"] },
    { model: "no-effort", efforts: [] },
    { model: "unknown-effort", efforts: null },
  ] };
  writeFileSync(path.join(workspace, "models.json"), JSON.stringify(catalogue));
  const listed = await listModels(home, probeOptions);
  expect(listed.codex.models).toEqual([{ model: "visible-model", name: "Visible", efforts: ["low", "max"] }]);
  expect(listed.claude).toEqual({ fetchedAt: catalogue.fetchedAt, models: catalogue.models });
  expect(listed.antigravity.humanRequestedOnly).toBe(true);
  expect(listed.antigravity.auth).toBe("existing-cli-login");
  expect(listed.antigravity.models).toEqual(catalogue.models);
  writeFileSync(path.join(workspace, "models.json"), JSON.stringify({ ok: true, fetchedAt: "later", models: [{ model: "future-model", efforts: ["medium"] }] }));
  const refreshed = await listModels(path.join(workspace, "missing"), probeOptions);
  expect(refreshed.codex.error).toMatch(/unreadable/);
  expect(refreshed.claude.models).toEqual([{ model: "future-model", efforts: ["medium"] }]);
});

it("reports model discovery failures without a stale alias fallback and reaps a hung probe", async () => {
  const modelFile = path.join(workspace, "models.json");
  writeFileSync(modelFile, JSON.stringify({ ok: false, error: "discovery unavailable" }));
  const probeOptions = { workerPath, cwd: workspace, timeoutMs: 1500 };
  expect((await listModels(workspace, probeOptions)).claude).toEqual({ error: "discovery unavailable", models: [] });
  writeFileSync(modelFile, JSON.stringify({ hang: true }));
  const pidFile = path.join(workspace, "pids.json");
  rmSync(pidFile, { force: true });
  const timedOut = await listModels(workspace, probeOptions);
  expect(timedOut.claude.error).toMatch(/exceeded/);
  expect(timedOut.claude.models).toEqual([]);
  const pids = JSON.parse(readFileSync(pidFile, "utf8"));
  for (const pid of [pids.worker, pids.child]) {
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3000 });
  }
}, 10_000);

it("requires caller choices rather than filling them from another session", () => {
  for (const key of ["provider", "model", "effort", "cwd"]) {
    const raw = request();
    delete raw[key as keyof typeof raw];
    expect(() => validateRequest(raw)).toThrow();
  }
  expect(() => validateRequest(request({ effort: "ultra" }))).toThrow();
  expect(() => validateRequest(request({ timeoutMs: 0 }))).toThrow();
  expect(() => validateRequest(request({ permissionMode: "bypassPermissions" }))).toThrow();
});

it("requires an explicit human request for Antigravity, then uses the normal bounded reviewer path", async () => {
  const untouched = path.join(workspace, "blocked-antigravity-receipts");
  const result = await runPeerReview(request({ provider: "antigravity", model: "gemini-example", effort: "high" }), {
    workerPath: path.join(workspace, "must-not-start.mjs"), receiptRoot: untouched,
  });
  expect(result.ok).toBe(false);
  expect(result.code).toBe("invalid_request");
  expect(result.error).toContain("explicit human request");
  expect(existsSync(untouched)).toBe(false);
  const first = await call(request({ provider: "antigravity", model: "gemini-4-neon", effort: "high", humanRequested: true }));
  expect(first.ok).toBe(true);
  expect(first.requested.provider).toBe("antigravity");
  const second = await call(request({ provider: "antigravity", model: "gemini-4-neon", effort: "medium", humanRequested: true, resume: first.sessionId, prompt: "one requested follow-up" }));
  expect(second.ok).toBe(true);
  expect(second.sessionId).toBe(first.sessionId);
});

it("keeps authentication while removing competing bridge and inherited effort settings", () => {
  const claudeDir = path.join(workspace, "claude-settings-home");
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(path.join(claudeDir, "settings.json"), JSON.stringify({
    env: {
      ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-6",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-6",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "third-party/not-claude",
    },
  }));
  const env = reviewerEnv({ PATH: "path", ANTHROPIC_API_KEY: "auth", CODEX_HOME: "codex-auth", CLAUDE_CONFIG_DIR: claudeDir, CLAUDE_CODE_OAUTH_TOKEN: "oauth-auth", CLAUDE_CODE_USE_VERTEX: "1", CLAUDE_CODE_GIT_BASH_PATH: "bash-path", CLAUDECODE: "1", CLAUDE_CODE_EFFORT_LEVEL: "max", CLAUDE_CODE_SESSION_ID: "busy", ANTHROPIC_MODEL: "old", ANTHROPIC_DEFAULT_OPUS_MODEL: "vendor/hijack", TELEGRAM_BOT_TOKEN: "bot", telegram_other_token: "other", TELECODE_MODEL: "old", NODE_OPTIONS: "--require dangerous" });
  expect(env.ANTHROPIC_API_KEY).toBe("auth");
  expect(env.CODEX_HOME).toBe("codex-auth");
  expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("oauth-auth");
  expect(env.CLAUDE_CODE_USE_VERTEX).toBe("1");
  expect(env.CLAUDE_CODE_GIT_BASH_PATH).toBe("bash-path");
  expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("claude-opus-5-6");
  expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("claude-sonnet-5-6");
  expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
  expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
  expect(env.CLAUDECODE).toBeUndefined();
  expect(env.ANTHROPIC_MODEL).toBeUndefined();
  expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
  expect(env.telegram_other_token).toBeUndefined();
  expect(env.TELECODE_MODEL).toBeUndefined();
  expect(env.NODE_OPTIONS).toBeUndefined();
});

it("surfaces configured Claude settings default models omitted by supportedModels", () => {
  const merged = mergeClaudeConfiguredModels([
    { model: "default", name: "Default", resolvedModel: "claude-opus-5-6", description: null, supportsEffort: true, efforts: ["low", "high"] },
    { model: "claude-opus-5-5", name: "Opus 5.5", resolvedModel: "claude-opus-5-5", description: null, supportsEffort: true, efforts: ["low", "high"] },
    { model: "claude-sonnet-5-5", name: "Sonnet 5.5", resolvedModel: "claude-sonnet-5-5", description: null, supportsEffort: true, efforts: ["low", "high"] },
  ], {
    ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-6",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-6",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: "third-party/not-claude",
  });
  expect(merged.map((m) => m.model)).toEqual(["default", "claude-opus-5-5", "claude-sonnet-5-6", "claude-sonnet-5-5"]);
  const sonnet56 = merged.find((m) => m.model === "claude-sonnet-5-6");
  expect(sonnet56?.resolvedModel).toBe("claude-sonnet-5-6");
  expect(sonnet56?.supportsEffort).toBeNull();
  expect(sonnet56?.efforts).toBeNull();
});

it("round-trips literal prompt text and explicitly resumes only its own reviewer", async () => {
  const prompt = "Belgian café, $(), `backticks`, quotes \" and ' remain text.";
  const first = await call(request({ prompt }));
  expect(first.ok).toBe(true);
  expect(first.answer).toBe(prompt);
  const second = await call(request({ resume: first.sessionId, model: "opus", effort: "high", prompt: "counterargument" }));
  expect(second.ok).toBe(true);
  expect(second.sessionId).toBe(first.sessionId);
  expect(second.requested.model).toBe("opus");
  expect(second.requested.effort).toBe("high");
  expect((await call(request({ resume: "11111111-1111-4111-8111-111111111111" }))).ok).toBe(false);
  expect((await call(request({ resume: first.sessionId, provider: "codex" }))).ok).toBe(false);
  expect((await call(request({ resume: first.sessionId, cwd: os.tmpdir() }))).ok).toBe(false);
});

it("keeps parallel callers' model and effort separate", async () => {
  const [max, medium] = await Promise.all([
    call(request({ model: "opus", effort: "max", prompt: "A" })),
    call(request({ provider: "codex", model: "gpt-6.1-sol", effort: "medium", prompt: "B" })),
  ]);
  expect(max.ok && medium.ok).toBe(true);
  expect(max.sessionId).not.toBe(medium.sessionId);
  expect(max.requested.effort).toBe("max");
  expect(medium.requested.effort).toBe("medium");
  expect(max.applied).toEqual({ model: "opus", effort: "max" });
  expect(medium.applied).toEqual({ model: "gpt-6.1-sol", effort: "medium" });
});

it("settles provider failures and crashes, without allowing an incomplete review to resume", async () => {
  const failed = await call(request({ prompt: "fail" }));
  expect(failed.code).toBe("provider_error");
  const resumed = await call(request({ resume: failed.sessionId }));
  expect(resumed.ok).toBe(false);
  expect(resumed.error).toMatch(/not completed/);
  const crashed = await call(request({ prompt: "crash" }));
  expect(crashed.code).toBe("provider_error");
  expect(crashed.error).toContain("exited before");
});

it("kills both the worker and its descendant on timeout", async () => {
  const result = await call(request({ prompt: "hang", timeoutMs: 1500 }));
  expect(result.code).toBe("timeout");
  expect(existsSync(path.join(workspace, "pids.json"))).toBe(true);
  const pids = JSON.parse(readFileSync(path.join(workspace, "pids.json"), "utf8"));
  for (const pid of [pids.worker, pids.child]) {
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3000 });
  }
}, 10_000);

it("reaps the reviewer tree when its caller disappears abruptly", async () => {
  const worker = fork(workerPath, [], { windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const pidFile = path.join(workspace, "pids.json");
  rmSync(pidFile, { force: true });
  worker.send(request({ prompt: "hang", timeoutMs: 10_000 }));
  await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
  const pids = JSON.parse(readFileSync(pidFile, "utf8"));
  worker.disconnect();
  for (const pid of [pids.worker, pids.child]) {
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 });
  }
}, 10_000);

it("runs through an installed skill junction and returns a structured CLI failure", async () => {
  const installed = path.join(workspace, "installed-skill");
  symlinkSync(path.dirname(helper), installed, process.platform === "win32" ? "junction" : "dir");
  const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(installed, "peer-review.mjs")], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (data) => { output += data.toString(); });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output }));
    child.stdin.end("{malformed}");
  });
  expect(result.code).toBe(1);
  expect(JSON.parse(result.output).code).toBe("invalid_request");
});

it("passes media files only to reviewers that can open them, and only from inside cwd", () => {
  const media = path.join(workspace, "media");
  mkdirSync(media, { recursive: true });
  for (const name of ["clip.mp4", "song.wav", "frame.png", "notes.txt"]) writeFileSync(path.join(media, name), "x");
  const outside = mkdtempSync(path.join(os.tmpdir(), "telecode-peer-outside-"));
  writeFileSync(path.join(outside, "far.mp4"), "x");
  const clip = path.join(media, "clip.mp4"), song = path.join(media, "song.wav"), frame = path.join(media, "frame.png");

  const agy = validateRequest(request({ provider: "antigravity", model: "gemini-4-neon", effort: "high", humanRequested: true, files: [clip, song, frame] }));
  expect(agy.files.map((file: any) => file.kind)).toEqual(["video", "audio", "image"]);
  expect(filesNote(agy)).toContain("clip.mp4 (video)");
  expect(filesNote(agy)).toContain("never guess");
  expect(filesNote(request())).toBe("");

  expect(() => validateRequest(request({ files: [clip] }))).toThrow("claude cannot open video");
  expect(() => validateRequest(request({ provider: "codex", files: [song] }))).toThrow("codex cannot open audio");
  expect(() => validateRequest(request({ files: [path.join(media, "notes.txt")] }))).toThrow("Unsupported file type");
  expect(() => validateRequest(request({ files: [path.join(outside, "far.mp4")] }))).toThrow("outside cwd");
  expect(() => validateRequest(request({ files: [path.join(media, "missing.png")] }))).toThrow("File not found");
  expect(() => validateRequest(request({ files: [] }))).toThrow("1 to 20");
  expect(() => validateRequest(request({ files: ["media/frame.png"] }))).toThrow("absolute");

  const args = codexArgs(validateRequest(request({ provider: "codex", model: "gpt-5", effort: "high", files: [frame] })));
  expect(args.slice(-2)).toEqual([`--image=${frame}`, "-"]);
  rmSync(outside, { recursive: true, force: true });
});
