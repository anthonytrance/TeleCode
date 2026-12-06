/** Read-only ACP readiness probe. Does not start a Telegram bot or change its provider. */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { realpathSync } from "node:fs";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};
const executable = option("--agy", process.env.ANTIGRAVITY_CLI_PATH
  || (process.platform === "win32" ? join(process.env.LOCALAPPDATA || "", "agy", "bin", "agy.exe") : "agy"));
const cwd = resolve(option("--workspace", process.cwd()));
const canonical = path => {
  try {
    const value = realpathSync(path).replaceAll("\\", "/");
    return process.platform === "win32" ? value.toLowerCase() : value;
  } catch { return ""; }
};
const allowedReadFiles = args.flatMap((value, index) => value === "--allow-read-file" ? [canonical(args[index + 1])] : []).filter(Boolean);
const timeoutMs = Number(option("--timeout-ms", "180000"));
if (!(timeoutMs > 0)) throw new Error("--timeout-ms must be positive");
const child = spawn(executable, ["acp", "--disable-telemetry"], {
  cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
});
const closed = new Promise(resolve => child.once("close", resolve));
const pending = new Map();
const updates = [];
let nextId = 0;
let stderr = "";
let stopping = false;
let fatalError;
child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-12000); });
const fail = error => {
  fatalError = error;
  for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); }
  pending.clear();
};
child.on("error", fail);
child.stdin.on("error", fail);
child.on("exit", (code, signal) => {
  if (!stopping) fail(new Error(`Antigravity exited (${code ?? signal}): ${stderr}`));
});
const send = message => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const lines = createInterface({ input: child.stdout });
lines.on("line", line => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { fail(new Error("Non-JSON data on ACP stdout")); return; }
  if (message.method) {
    if (message.method === "session/update") {
      updates.push(message.params);
      const update = message.params.update;
      if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
        process.stderr.write(update.content.text);
      }
    }
    if (message.id !== undefined) {
      // Grant only explicitly selected existing read files, never commands or writes.
      if (message.method === "session/request_permission") {
        const call = message.params?.toolCall;
        const paths = call?.locations?.map(location => location.path) || [];
        if (!paths.length && call?.rawInput?.Path) paths.push(call.rawInput.Path);
        const readOnly = call?.kind === "read" && paths.length > 0
          && paths.every(path => allowedReadFiles.includes(canonical(path)));
        const allow = readOnly && message.params.options?.find(option => option.kind === "allow_once");
        console.log(JSON.stringify({ stage: "permission", kind: call?.kind, paths, granted: Boolean(allow) }));
        send({ id: message.id, result: { outcome: allow
          ? { outcome: "selected", optionId: allow.optionId }
          : { outcome: "cancelled" } } });
      } else {
        send({ id: message.id, error: { code: -32601, message: "Unsupported client method in read-only probe" } });
      }
    }
    return;
  }
  const request = pending.get(message.id);
  if (!request) return;
  clearTimeout(request.timer);
  pending.delete(message.id);
  if (message.error) request.reject(new Error(JSON.stringify(message.error)));
  else request.resolve(message.result);
});
const request = (method, params) => new Promise((resolve, reject) => {
  if (fatalError) { reject(fatalError); return; }
  const id = ++nextId;
  const timer = setTimeout(() => {
    pending.delete(id);
    reject(new Error(`ACP ${method} timed out`));
  }, timeoutMs);
  pending.set(id, { resolve, reject, timer });
  send({ id, method, params });
});
try {
  const initialized = await request("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "telecode", title: "TeleCode", version: "0.1.0" },
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  });
  console.log(JSON.stringify({ stage: "initialize", result: initialized }));
  const session = await request("session/new", { cwd, mcpServers: [] });
  console.log(JSON.stringify({ stage: "session", result: session }));
  const ask = text => request("session/prompt", {
    sessionId: session.sessionId, prompt: [{ type: "text", text }],
  });
  const firstIndex = updates.length;
  const first = await ask("This is a read-only connection test. Do not use tools or change files. Remember the canary TELECODE_AGY_READY_729. Reply with exactly that canary.");
  const textSince = index => updates.slice(index).filter(p => p.update?.sessionUpdate === "agent_message_chunk")
    .map(p => p.update.content?.text || "").join("");
  const firstText = textSince(firstIndex);
  console.log(JSON.stringify({ stage: "first-turn", result: first, text: firstText }));
  if (!firstText.includes("TELECODE_AGY_READY_729")) throw new Error("First-turn canary missing");
  const secondIndex = updates.length;
  const second = await ask("Read-only follow-up. What exact canary did I give you in the previous message? Reply with that canary only, no tools.");
  const secondText = textSince(secondIndex);
  console.log(JSON.stringify({ stage: "second-turn", result: second, text: secondText }));
  if (!secondText.includes("TELECODE_AGY_READY_729")) throw new Error("Conversation continuity failed");
  const extra = option("--read-prompt", "");
  if (extra) {
    const start = updates.length;
    const result = await ask(extra);
    const text = textSince(start);
    const toolUpdates = updates.slice(start).filter(p => ["tool_call", "tool_call_update"].includes(p.update?.sessionUpdate));
    // Avoid putting entire skill files and private memory contents into logs.
    const toolSummary = toolUpdates.map(({ update }) => ({
      sessionUpdate: update.sessionUpdate, toolCallId: update.toolCallId,
      kind: update.kind, status: update.status, locations: update.locations,
    }));
    console.log(JSON.stringify({ stage: "read-prompt", result, text, toolUpdates: toolSummary }));
    if (!text.trim()) throw new Error("Read verification returned no assistant text");
    if (toolUpdates.some(p => p.update?.status === "failed")) throw new Error("Read verification contains failed tools");
  }
  console.log(JSON.stringify({ stage: "passed", sessionId: session.sessionId, updateCount: updates.length }));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  if (stderr) console.error(stderr);
  process.exitCode = 1;
} finally {
  stopping = true;
  fail(new Error("Probe finished"));
  child.stdin.end();
  // ACP is a server: bound shutdown even if EOF doesn't stop the process.
  const timer = setTimeout(() => child.kill(), 3000);
  await closed;
  clearTimeout(timer);
  lines.close();
}
