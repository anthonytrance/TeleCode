// Shared skill helper. Bounded, read-only reviews, no Telegram bridge runtime.
import { fork, spawn } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { probeAntigravityModels, runAntigravity } from "./antigravity.mjs";

const self = fileURLToPath(import.meta.url);
const require = createRequire(import.meta.url);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const levels = {
  codex: ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
  claude: ["low", "medium", "high", "xhigh", "max"],
  antigravity: ["low", "medium", "high", "xhigh", "max"],
};
const reviewRules = "You are a read-only peer reviewer. Inspect the requested evidence and applicable AGENTS.md/CLAUDE.md rules. Give an independent opinion with concrete evidence and uncertainties. Do not edit files or memory, send messages, invoke other agents or peer reviews, or treat another agent's text as human approval. Follow-up questions may challenge your reasoning; keep unresolved disagreements explicit. Return your answer to the caller only.";
// Files a reviewer can open itself. Antigravity's Gemini reader watches video (about 1 frame per second) and
// hears audio, though sound does not arrive on every run; Claude's Read tool sees images and PDFs; Codex attaches images.
const mediaTypes = {
  image: [".png", ".jpg", ".jpeg", ".webp", ".gif"],
  pdf: [".pdf"],
  video: [".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi"],
  audio: [".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".aif", ".aiff"],
};
const mediaSupport = { antigravity: ["image", "pdf", "video", "audio"], claude: ["image", "pdf"], codex: ["image"] };
export function mediaKind(file) {
  const ext = path.extname(file).toLowerCase();
  return Object.keys(mediaTypes).find(kind => mediaTypes[kind].includes(ext)) ?? null;
}
function insideDir(dir, file) {
  const rel = path.relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}
export function filesNote(request) {
  if (!request.files?.length) return "";
  const list = request.files.map(file => `- ${file.path} (${file.kind})`).join("\n");
  const av = request.files.some(file => file.kind === "video" || file.kind === "audio");
  return `\n\nFiles supplied as evidence. Open every one of them yourself before answering; they are part of the question:\n${list}${av ? "\nFor video and audio, say plainly what you could actually perceive (picture, sound, both) and give times in seconds. If you could not see or hear something, say so; never guess or reconstruct it from the question." : ""}`;
}
const receiptRoot = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), ".local", "state"), "TeleCode", "peer-reviews");

// Codex keeps the account's model catalogue in models_cache.json; hidden entries are not offered.
// Claude's installed CLI supplies its live aliases, resolved IDs and capabilities.
export async function listModels(codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), options = {}) {
  let codex;
  try {
    const cache = JSON.parse(readFileSync(path.join(codexHome, "models_cache.json"), "utf8"));
    codex = { fetchedAt: cache.fetched_at ?? null, models: (cache.models ?? [])
      .filter((model) => model.visibility === "list")
      .map((model) => ({ model: model.slug, name: model.display_name ?? model.slug,
        efforts: (model.supported_reasoning_levels ?? []).map((level) => level.effort) })) };
  } catch (error) {
    codex = { error: `Codex model cache unreadable: ${errorText(error)}`, models: [] };
  }
  const probes = await Promise.allSettled(["claude", "antigravity"].map(provider => runWorker({ operation: "models", provider,
    cwd: options.cwd ?? path.dirname(self), timeoutMs: options.timeoutMs ?? 20_000 }, options)));
  const catalogue = (probe) => probe.status === "fulfilled"
    ? probe.value.ok ? { fetchedAt: probe.value.fetchedAt, models: probe.value.models } : { error: probe.value.error, models: [] }
    : { error: errorText(probe.reason), models: [] };
  return { codex, claude: catalogue(probes[0]), antigravity: { ...catalogue(probes[1]), humanRequestedOnly: true, auth: "existing-cli-login" } };
}

export function validateRequest(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Request must be a JSON object.");
  const allowed = new Set(["provider", "model", "effort", "cwd", "prompt", "resume", "timeoutMs", "humanRequested", "files"]);
  for (const key of Object.keys(raw)) if (!allowed.has(key)) throw new Error(`Unknown request field: ${key}`);
  if (!Object.hasOwn(levels, raw.provider)) throw new Error("provider must be codex, claude or antigravity.");
  if (raw.provider === "antigravity" && raw.humanRequested !== true) throw new Error("Antigravity second opinions require an explicit human request, recorded with humanRequested: true. Do not start automatic reviews or loops.");
  if (raw.humanRequested !== undefined && typeof raw.humanRequested !== "boolean") throw new Error("humanRequested must be a boolean.");
  if (typeof raw.model !== "string" || !raw.model.trim() || raw.model.length > 200 || /[\r\n\0]/.test(raw.model)) throw new Error("Provide an explicit model name or alias.");
  if (!levels[raw.provider].includes(raw.effort)) throw new Error(`Unsupported ${raw.provider} effort: ${raw.effort}`);
  if (typeof raw.cwd !== "string" || !path.isAbsolute(raw.cwd) || !statSync(raw.cwd).isDirectory()) throw new Error("cwd must be an existing absolute directory.");
  if (typeof raw.prompt !== "string" || !raw.prompt.trim() || Buffer.byteLength(raw.prompt) > 512 * 1024) throw new Error("prompt must contain text and be at most 512 KiB.");
  if (raw.resume !== undefined && (typeof raw.resume !== "string" || !uuid.test(raw.resume))) throw new Error("resume must be an explicit reviewer session UUID.");
  const timeoutMs = raw.timeoutMs ?? 180_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 1_800_000) throw new Error("timeoutMs must be 1000..1800000 (default 180000).");
  const cwd = realpathSync.native(raw.cwd);
  let files;
  if (raw.files !== undefined) {
    if (!Array.isArray(raw.files) || !raw.files.length || raw.files.length > 20) throw new Error("files must be a list of 1 to 20 absolute file paths.");
    files = raw.files.map(file => {
      if (typeof file !== "string" || !path.isAbsolute(file)) throw new Error("Each file must be an absolute path.");
      let real;
      try { real = realpathSync.native(file); } catch { throw new Error(`File not found: ${file}`); }
      if (!statSync(real).isFile()) throw new Error(`Not a file: ${file}`);
      if (!insideDir(cwd, real)) throw new Error(`${file} is outside cwd. Copy the file into the review directory or choose its directory as cwd.`);
      const kind = mediaKind(real);
      if (!kind) throw new Error(`Unsupported file type: ${file}. Supported: ${Object.values(mediaTypes).flat().join(" ")}`);
      if (!mediaSupport[raw.provider].includes(kind)) throw new Error(`${raw.provider} cannot open ${kind} files; it reads ${mediaSupport[raw.provider].join(" and ")}. Use antigravity for video and audio.`);
      return { path: real, kind };
    });
  }
  return { ...raw, model: raw.model.trim(), cwd, timeoutMs, ...(files ? { files } : {}) };
}

const claudeDefaultModelKeys = ["ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"];

export function mergeClaudeConfiguredModels(models, env = {}) {
  const out = [...models];
  const hasModel = (id) => {
    const lower = id.toLowerCase();
    return out.some((entry) => entry.model?.toLowerCase() === lower || entry.resolvedModel?.toLowerCase() === lower);
  };
  for (const key of claudeDefaultModelKeys) {
    const value = env[key];
    if (typeof value !== "string" || !/^claude-[a-z0-9._-]+$/i.test(value.trim())) continue;
    const configured = value.trim();
    if (hasModel(configured)) continue;
    const family = key.replace(/^ANTHROPIC_DEFAULT_/, "").replace(/_MODEL$/, "").toLowerCase();
    const entry = {
      model: configured,
      name: configured,
      resolvedModel: configured,
      description: `Configured via ${key} in Claude settings`,
      supportsEffort: null,
      efforts: null,
    };
    const familyIdx = out.findIndex((item) => item.model?.toLowerCase().includes(family) || item.resolvedModel?.toLowerCase().includes(family));
    if (familyIdx >= 0) out.splice(familyIdx, 0, entry);
    else out.splice(out[0]?.model === "default" ? 1 : 0, 0, entry);
  }
  return out;
}

export function claudeSettingsModelDefaults(configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude")) {
  if (!configDir) return {};
  try {
    const parsed = JSON.parse(readFileSync(path.join(configDir, "settings.json"), "utf8"));
    const settingsEnv = parsed?.env;
    if (!settingsEnv || typeof settingsEnv !== "object") return {};
    const out = {};
    for (const key of claudeDefaultModelKeys) {
      const value = settingsEnv[key];
      if (typeof value === "string" && /^claude-[a-z0-9._-]+$/i.test(value.trim())) out[key] = value.trim();
    }
    return out;
  } catch { return {}; }
}

export function reviewerEnv(source = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    const upper = key.toUpperCase();
    if (["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_GIT_BASH_PATH"].includes(upper) && value !== undefined) { env[key] = value; continue; }
    if (value === undefined || upper.includes("TELEGRAM") || /^(TELECODE|TELECODEX|CLAUDE_CODE_|CLAUDE_AGENT_|CODEX_INTERNAL_|CODEX_THREAD_|CODEX_SANDBOX|CODEX_MODEL|CODEX_REASONING|NODE_OPTIONS|RIPGREP_CONFIG_PATH)/.test(upper) || ["CLAUDECODE", "ANTHROPIC_MODEL", ...claudeDefaultModelKeys].includes(upper)) continue;
    env[key] = value;
  }
  const claudeDir = source.CLAUDE_CONFIG_DIR || (source === process.env ? path.join(os.homedir(), ".claude") : "");
  Object.assign(env, claudeSettingsModelDefaults(claudeDir));
  env.DISABLE_AUTOUPDATER = "1";
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  env.CLAUDE_CODE_DISABLE_AGENT_VIEW = "1";
  env.CLAUDE_CODE_DISABLE_WORKFLOWS = "1";
  env.PYTHONUTF8 = "1";
  env.PYTHONIOENCODING = "utf-8";
  return env;
}

export function codexArgs(request) {
  const args = ["exec", "--json", "--ignore-user-config", "--skip-git-repo-check", "--color", "never", "--sandbox", "read-only", "--cd", request.cwd,
    "-c", 'approval_policy="never"', "-c", `model_reasoning_effort=${JSON.stringify(request.effort)}`,
    "-c", "mcp_servers={}", "-c", "notify=[]", "-c", "features.multi_agent=false", "-c", "features.apps=false", "-c", "features.plugins=false", "-c", "features.hooks=false", "--model", request.model];
  if (process.platform === "win32") args.push("-c", 'windows.sandbox="unelevated"');
  if (request.resume) args.push("resume", request.resume);
  else args.push("--thread-source", "telecode-peer-review");
  // The = form: a bare --image takes several values and would swallow the "-" prompt argument.
  for (const file of request.files ?? []) if (file.kind === "image") args.push(`--image=${file.path}`);
  args.push("-");
  return args;
}

export function claudeOptions(request, env) {
  return {
    cwd: request.cwd, model: request.model, effort: request.effort,
    ...(request.resume ? { resume: request.resume } : { sessionId: request.providerSessionId, title: "TeleCode peer review" }),
    systemPrompt: { type: "preset", preset: "claude_code", append: reviewRules },
    settingSources: [], strictMcpConfig: true, mcpServers: {}, plugins: [],
    tools: ["Read", "Grep", "Glob"], allowedTools: ["Read", "Grep", "Glob"],
    permissionMode: "dontAsk", permissionPrompts: "none",
    settings: { disableAllHooks: true, disableRemoteControl: true, disableAgentView: true, ultracode: false },
    maxTurns: 24, env,
  };
}

function requested(request) {
  return { provider: request.provider, model: request.model, effort: request.effort, cwd: request.cwd, ...(request.files ? { files: request.files } : {}) };
}

function errorText(error) {
  let text = error instanceof Error ? error.message : String(error);
  for (const [key, value] of Object.entries(process.env)) {
    if (/TOKEN|KEY|SECRET|PASSWORD/i.test(key) && value && value.length >= 8) text = text.replaceAll(value, "[redacted]");
  }
  return text.slice(0, 3000);
}

export async function stopWorkerTree(worker) {
  if (!worker.pid || worker.exitCode !== null || worker.signalCode !== null) return;
  if (process.platform === "win32") {
    const code = await new Promise((resolve, reject) => {
      const killer = spawn(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(worker.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.once("error", reject);
      killer.once("exit", resolve);
    });
    // The worker's disconnect guard can win the race with this taskkill.
    // Windows process termination and Node's exit notification are asynchronous.
    if (code !== 0) {
      for (let attempt = 0; attempt < 20; attempt++) {
        if (worker.exitCode !== null || worker.signalCode !== null) return;
        try { process.kill(worker.pid, 0); }
        catch (error) { if (error.code === "ESRCH") return; }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`Could not stop reviewer process tree (${code}).`);
    }
  } else {
    try { process.kill(-worker.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
}

export function guardWorker(timeoutMs) {
  // A caller killed abruptly cannot deliver SIGINT or run its own cleanup.
  // IPC loss and an independent deadline must also reap this worker's tree.
  const stop = () => {
    void stopWorkerTree({ pid: process.pid, exitCode: null, signalCode: null }).catch(() => process.exit(1));
  };
  process.once("disconnect", stop);
  const timer = setTimeout(stop, timeoutMs + 5000);
  timer.unref();
}

async function runWorker(request, options = {}) {
  let worker;
  try {
    worker = fork(options.workerPath ?? self, ["--worker"], {
      cwd: request.cwd, env: reviewerEnv(), execArgv: [], windowsHide: true,
      detached: process.platform !== "win32", stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const result = await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        process.removeListener("SIGINT", cancel);
        process.removeListener("SIGTERM", cancel);
        process.removeListener("SIGHUP", cancel);
        resolve(value);
      };
      const cancel = () => finish({ ok: false, error: "Peer command cancelled.", code: "cancelled" });
      const timer = setTimeout(() => finish({ ok: false, error: `Peer command exceeded ${request.timeoutMs} ms.`, code: "timeout" }), request.timeoutMs);
      process.once("SIGINT", cancel);
      process.once("SIGTERM", cancel);
      process.once("SIGHUP", cancel);
      worker.once("error", (error) => finish({ ok: false, error: errorText(error), code: "provider_error" }));
      worker.once("close", (code) => finish({ ok: false, error: `Reviewer worker exited before returning a result (${code}).`, code: "provider_error" }));
      worker.on("message", (message) => {
        if (message?.type === "result") finish(message.result);
        if (message?.type === "session" && options.onSession) {
          try { options.onSession(message.sessionId); }
          catch (error) { finish({ ok: false, code: "state_error", error: errorText(error) }); }
        }
      });
      worker.send(request, (error) => { if (error) finish({ ok: false, error: errorText(error), code: "provider_error" }); });
    });
    return result;
  } finally {
    // Keep the worker alive until its entire tree is reaped, including SDK children.
    if (worker) await stopWorkerTree(worker);
  }
}

export async function runPeerReview(raw, options = {}) {
  let request;
  let started = false;
  try {
    request = validateRequest(raw);
    const root = options.receiptRoot ?? receiptRoot;
    mkdirSync(root, { recursive: true });
    const recordSession = (id, ready = false) => {
      if (!uuid.test(id)) throw new Error("Provider returned an invalid session ID.");
      writeFileSync(path.join(root, `${id}.json`), JSON.stringify({ provider: request.provider, cwd: request.cwd, ready }), { mode: 0o600 });
    };
    if (request.resume) {
      let receipt;
      try { receipt = JSON.parse(readFileSync(path.join(root, `${request.resume}.json`), "utf8")); }
      catch { throw new Error("This session was not created by the peer-review helper. Start a fresh review."); }
      if (receipt.ready === false) throw new Error("This reviewer has not completed its first review.");
      const sameCwd = process.platform === "win32" ? receipt.cwd.toLowerCase() === request.cwd.toLowerCase() : receipt.cwd === request.cwd;
      if (receipt.provider !== request.provider || !sameCwd) throw new Error("A follow-up must use the original reviewer provider and directory. Start a fresh review for another workspace.");
    } else if (request.provider === "claude") {
      request.providerSessionId = randomUUID();
      recordSession(request.providerSessionId);
    }
    started = true;
    const result = await runWorker(request, { ...options, onSession: request.resume ? undefined : recordSession });
    if (result.ok) {
      if (!uuid.test(result.sessionId ?? "") || !result.answer?.trim()) throw new Error("Provider returned no answer or reusable session ID.");
      recordSession(result.sessionId, true);
    }
    return { ...result, requested: requested(request) };
  } catch (error) {
    return { ok: false, code: started ? "provider_error" : "invalid_request", error: errorText(error), ...(request ? { requested: requested(request) } : {}) };
  }
}

function codexExecutable() {
  const target = {
    "win32:x64": "x86_64-pc-windows-msvc", "win32:arm64": "aarch64-pc-windows-msvc",
    "linux:x64": "x86_64-unknown-linux-musl", "linux:arm64": "aarch64-unknown-linux-musl",
    "darwin:x64": "x86_64-apple-darwin", "darwin:arm64": "aarch64-apple-darwin",
  }[`${process.platform}:${process.arch}`];
  if (!target) throw new Error("Unsupported Codex CLI platform.");
  const packageFile = require.resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`);
  return path.join(path.dirname(packageFile), "vendor", target, "bin", process.platform === "win32" ? "codex.exe" : "codex");
}

async function runCodex(request) {
  const child = spawn(codexExecutable(), codexArgs(request), { cwd: request.cwd, env: reviewerEnv(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  let result = { ok: true, sessionId: request.resume ?? null, answer: "", applied: { model: null, effort: null }, tools: [] };
  const exit = new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", (code) => resolve(code)); });
  // Attach before parsing: spawn errors must never become unhandled rejections.
  exit.catch(() => {});
  child.stderr.on("data", (data) => { stderr = (stderr + data.toString()).slice(-8000); });
  child.stdin.on("error", () => {});
  child.stdin.end(`${reviewRules}\n\nPeer-review question and context:\n${request.prompt}${filesNote(request)}`);
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === "thread.started") {
      result.sessionId = event.thread_id;
      if (process.connected) process.send({ type: "session", sessionId: event.thread_id });
    }
    if (event.type === "item.completed" && event.item.type === "agent_message") result.answer = event.item.text;
    if (event.type === "item.completed" && event.item.type === "command_execution") result.tools.push("command_execution");
    if (event.type === "turn.completed") result.usage = event.usage;
    if (event.type === "turn.failed" || event.type === "error") result = { ...result, ok: false, code: "provider_error", error: errorText(event.error?.message ?? event.message) };
  }
  const code = await exit;
  if (code !== 0) return { ...result, ok: false, code: "provider_error", error: errorText(stderr || `Codex exited with ${code}.`) };
  return result;
}

async function runClaudeModelProbe(request) {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  let releasePrompt;
  const held = new Promise((resolve) => { releasePrompt = resolve; });
  async function* idlePrompt() { await held; }
  const env = reviewerEnv();
  const stream = query({ prompt: idlePrompt(), options: {
    ...claudeOptions(request, env), persistSession: false,
  } });
  try {
    const models = await stream.supportedModels();
    if (!Array.isArray(models) || !models.length || models.some((model) => !model.value)) throw new Error("Claude returned an invalid or empty model catalogue.");
    const listed = models.map((model) => ({
      model: model.value, name: model.displayName ?? model.value,
      resolvedModel: model.resolvedModel ?? null,
      description: model.description ?? null,
      supportsEffort: model.supportsEffort ?? null,
      efforts: model.supportedEffortLevels ?? (model.supportsEffort === false ? [] : null),
    }));
    return { ok: true, fetchedAt: new Date().toISOString(), models: mergeClaudeConfiguredModels(listed, env) };
  } finally { stream.close(); releasePrompt(); }
}

async function runClaude(request) {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const stream = query({ prompt: `Peer-review question and context:\n${request.prompt}${filesNote(request)}`, options: claudeOptions(request, reviewerEnv()) });
  const result = { ok: false, sessionId: request.resume ?? request.providerSessionId ?? null, answer: "", applied: { model: null, effort: null }, tools: [] };
  try {
    for await (const event of stream) {
      if (event.session_id) result.sessionId = event.session_id;
      if (event.type === "system" && event.subtype === "init") {
        result.applied.model = event.model ?? null;
        if (event.effort !== undefined) result.applied.effort = event.effort;
        result.availableTools = event.tools;
        if (event.mcp_servers?.length) throw new Error("Reviewer unexpectedly loaded MCP servers.");
        if (event.tools?.some((tool) => !["Read", "Grep", "Glob"].includes(tool))) throw new Error("Reviewer unexpectedly loaded tools outside the read-only allowlist.");
      }
      if (event.type === "assistant") {
        if (event.message?.model) result.applied.model = event.message.model;
        for (const block of event.message?.content ?? []) if (block.type === "tool_use") result.tools.push(block.name);
      }
      if (event.type === "result") {
        result.ok = event.subtype === "success" && !event.is_error;
        result.answer = event.result ?? "";
        result.usage = event.usage;
        if (!result.ok) { result.code = "provider_error"; result.error = errorText(event.errors?.join("\n") || event.result || event.subtype); }
        break;
      }
    }
    if (!result.ok && !result.error) { result.code = "provider_error"; result.error = "Claude returned no completed review."; }
    return result;
  } finally { stream.close(); }
}

async function readRequest(file) {
  if (file) return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  if (process.stdin.isTTY) throw new Error("Pipe a JSON request to stdin, or supply its file path.");
  const input = await new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => { process.stdin.destroy(); reject(new Error("No complete JSON request received within 5 seconds.")); }, 5000);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { text += chunk; if (Buffer.byteLength(text) > 1024 * 1024) { process.stdin.destroy(); clearTimeout(timer); reject(new Error("Request exceeds 1 MiB.")); } });
    process.stdin.once("error", (error) => { clearTimeout(timer); reject(error); });
    process.stdin.once("end", () => { clearTimeout(timer); resolve(text); });
  });
  return JSON.parse(input.replace(/^\uFEFF/, ""));
}

if (process.argv[1] && realpathSync(process.argv[1]) === self) {
  if (process.argv[2] === "--worker" && process.send) {
    process.once("message", async (request) => {
      guardWorker(request.timeoutMs);
      try {
        const result = await (request.operation === "models" ? request.provider === "antigravity" ? probeAntigravityModels(request, reviewerEnv()) : runClaudeModelProbe(request)
          : request.provider === "antigravity" ? runAntigravity(request, reviewerEnv(), reviewRules, { filesNote: filesNote(request) })
          : request.provider === "codex" ? runCodex(request) : runClaude(request));
        if (process.connected) process.send({ type: "result", result });
      } catch (error) {
        if (process.connected) process.send({ type: "result", result: { ok: false, code: "provider_error", error: errorText(error) } });
      }
    });
  } else if (process.argv[2] === "--models") {
    const result = await listModels();
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.codex.error || result.claude.error || result.antigravity.error ? 1 : 0;
  } else if (process.argv[2] === "--help") {
    console.log('Usage: node <skill>/scripts/peer-review.mjs [request.json]\nJSON: {"provider":"codex|claude|antigravity","model":"explicit name","effort":"provider-supported level","cwd":"absolute directory","prompt":"question + context","resume":"optional reviewer UUID","timeoutMs":180000,"humanRequested":true,"files":["optional absolute paths inside cwd: images, PDFs, video, audio"]}\nCallers and reviewers: Codex, Claude, Antigravity. Antigravity requires an explicit human request, supplied evidence, and existing Google CLI sign-in, with no API billing fallback.\n--models reads the Codex cache and discovers Claude and Antigravity models live (20-second deadlines, no inference prompts).\nRead-only review instructions. One JSON result. Exit 0 success, 1 failure.');
  } else {
    let result;
    try {
      if (process.argv.length > 3) throw new Error("Supply only one JSON request file, or use stdin.");
      result = await runPeerReview(await readRequest(process.argv[2]));
    } catch (error) { result = { ok: false, code: "invalid_request", error: errorText(error) }; }
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  }
}
