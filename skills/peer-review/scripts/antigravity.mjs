// Official CLI only. No token extraction, API authentication or billing fallback.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

export function antigravityExecutable(env = process.env) {
  if (env.ANTIGRAVITY_CLI_PATH) return env.ANTIGRAVITY_CLI_PATH;
  const installed = env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "agy", "bin", "agy.exe");
  return process.platform === "win32" && installed && existsSync(installed) ? installed : "agy";
}

export function antigravityEnv(source) {
  const env = { ...source };
  for (const key of Object.keys(env)) {
    if (/^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_GENAI_USE_VERTEXAI|GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_LOCATION|GCLOUD_PROJECT|CLOUDSDK_AUTH_ACCESS_TOKEN)$/i.test(key)) delete env[key];
  }
  return env;
}

export function parseAntigravityModels(output) {
  const groups = new Map();
  for (const line of output.split(/\r?\n/)) {
    const [id, name] = line.trim().split("\t");
    const match = /^(gemini-\d+(?:\.\d+)?-.+)-(low|medium|high|xhigh|max)$/.exec(id);
    if (!match) continue;
    const item = groups.get(match[1]) ?? { model: match[1], name: (name ?? match[1]).replace(/ \([^)]*\)$/, ""), efforts: [] };
    if (!item.efforts.includes(match[2])) item.efforts.push(match[2]);
    groups.set(item.model, item);
  }
  if (!groups.size) throw new Error("Antigravity returned no readable Gemini model catalogue.");
  return [...groups.values()];
}

export async function probeAntigravityModels(request, env) {
  const child = spawn(antigravityExecutable(env), ["models"], { cwd: request.cwd, env: antigravityEnv(env), windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  let output = "";
  child.stdout.on("data", data => { output += data.toString(); if (output.length > 256 * 1024) child.kill(); });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  if (code !== 0) throw new Error("Antigravity model discovery failed. Check the official CLI installation and Google sign-in.");
  return { ok: true, fetchedAt: new Date().toISOString(), models: parseAntigravityModels(output), auth: "existing-cli-login", humanRequestedOnly: true };
}

// Antigravity reports Windows reads as "/C:/dir/file" or file URLs; compare paths in one form.
export function samePathKey(file) {
  let key = String(file).replace(/^file:\/+/i, "/");
  if (/^\/[a-z]:/i.test(key)) key = key.slice(1);
  key = path.normalize(key);
  return process.platform === "win32" ? key.toLowerCase() : key;
}

class ReviewAcpClient {
  constructor(request, env) {
    this.pending = new Map(); this.nextId = 0; this.stopping = false;
    this.child = spawn(antigravityExecutable(env), ["acp", "--disable-telemetry", "--sandbox"], {
      cwd: request.cwd, env: antigravityEnv(env), windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
    this.exited = new Promise(resolve => this.child.once("close", resolve));
    // Don't relay stderr, which may contain private account details.
    this.child.stderr.resume();
    this.child.on("error", () => this.fail(new Error("Cannot start Antigravity CLI. Check its installation and Google sign-in.")));
    this.child.stdin.on("error", error => this.fail(error));
    this.child.on("close", code => { if (!this.stopping) this.fail(new Error(`Antigravity reviewer exited (${code}).`)); });
    const lines = createInterface({ input: this.child.stdout });
    this.child.once("close", () => lines.close());
    lines.on("line", line => {
      if (!line.trim()) return;
      try {
        const message = JSON.parse(line);
        if (message.method) {
          if (message.id !== undefined) {
            // Reviews use supplied evidence. Never grant a tool permission.
            this.send(message.method === "session/request_permission"
              ? { id: message.id, result: { outcome: { outcome: "cancelled" } } }
              : { id: message.id, error: { code: -32601, message: "Reviewer client does not provide this operation." } });
          } else if (message.method === "session/update") this.onUpdate?.(message.params);
        } else {
          const item = this.pending.get(message.id);
          if (item) { this.pending.delete(message.id); message.error ? item.reject(new Error(message.error.message ?? "Antigravity request failed")) : item.resolve(message.result ?? {}); }
        }
      } catch { this.fail(new Error("Invalid JSON from Antigravity reviewer.")); }
    });
  }
  fail(error) { this.failure ??= error; for (const item of this.pending.values()) item.reject(this.failure); this.pending.clear(); }
  send(message) { if (this.failure) throw this.failure; this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); }
  request(method, params) {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); try { this.send({ id, method, params }); } catch (error) { this.pending.delete(id); reject(error); } });
  }
  close() {
    this.stopping = true; this.fail(new Error("Reviewer disposed")); this.child.stdin.end();
    // The outer helper reaps the complete worker tree, including CLI/MCP children.
  }
}

export async function runAntigravity(request, env, rules, options = {}) {
  const client = options.client ?? new ReviewAcpClient(request, env);
  let sessionId;
  const result = { ok: false, sessionId: null, answer: "", applied: { model: null, effort: null, mode: null }, tools: [], filesRead: [] };
  client.onUpdate = params => {
    if (params.sessionId !== sessionId) return;
    const update = params.update ?? {};
    if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") result.answer += update.content.text ?? "";
    if (update.sessionUpdate === "tool_call") {
      result.tools.push(update.title ?? update.kind ?? "tool");
      if (update.kind === "read") for (const location of update.locations ?? []) if (location?.path && !result.filesRead.includes(location.path)) result.filesRead.push(location.path);
    }
  };
  try {
    await client.request("initialize", { protocolVersion: 1, clientInfo: { name: "telecode-peer-review", title: "TeleCode requested second opinion", version: "0.1.0" },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    let info = await client.request(request.resume ? "session/resume" : "session/new", { cwd: request.cwd, mcpServers: [], ...(request.resume ? { sessionId: request.resume } : {}) });
    sessionId = info.sessionId ?? request.resume;
    if (!sessionId) throw new Error("Antigravity returned no reviewer session ID.");
    if (request.resume && sessionId !== request.resume) throw new Error("Antigravity resumed a different session. The review was not sent.");
    result.sessionId = sessionId;
    options.onSession?.(sessionId);
    if (!options.onSession && process.connected) process.send({ type: "session", sessionId });
    for (const [id, value] of [["model", request.model], ["thought_level", request.effort], ["mode", "plan"]]) {
      const option = info.configOptions?.find(item => item.id === id);
      if (!option?.options?.some(item => item.value === value)) throw new Error(`Antigravity does not offer requested ${id} ${value}. Run --models again. No setting was substituted.`);
      const changed = await client.request("session/set_config_option", { sessionId, configId: id, value });
      info = { ...info, ...changed };
      const applied = info.configOptions?.find(item => item.id === id)?.currentValue;
      if (applied !== value) throw new Error(`Antigravity did not confirm requested ${id} ${value}.`);
      result.applied[id === "thought_level" ? "effort" : id] = applied;
    }
    const reply = await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: `${rules}\n\nThis is a single second opinion explicitly requested by the human user. ${request.files?.length ? "Use only the evidence provided below, including the listed files. Open the listed files with your built-in file reader; that is the only tool use permitted. Do not run commands, open other files, change files, update memory or ask other agents." : "Use only the evidence provided below. Do not use tools, change files, update memory or ask other agents."} If evidence is missing, state that limitation.\n\nQuestion and evidence:\n${request.prompt}${options.filesNote ?? ""}` }] });
    if (reply.stopReason === "cancelled") throw new Error("Antigravity review was cancelled.");
    if (!result.answer.trim()) throw new Error("Antigravity returned no review answer.");
    result.ok = true; result.usage = reply.usage ?? null;
    // Lets the caller see whether the reviewer really opened the media rather than answering from the question.
    const opened = new Set(result.filesRead.map(samePathKey));
    result.filesUnread = (request.files ?? []).map(file => file.path).filter(file => !opened.has(samePathKey(file)));
    return result;
  } finally { client.close(); }
}
