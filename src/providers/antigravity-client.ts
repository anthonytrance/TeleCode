import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AntigravityPermissionMode } from "./antigravity-permissions.js";

export function antigravityAcpArgs(mode: AntigravityPermissionMode): string[] {
  return ["acp", "--disable-telemetry", ...(mode === "yolo" ? ["--dangerously-skip-permissions"] : [])];
}

export function antigravityAcpEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8",
    AGY_CLI_AUTO_COMPACT_OVERRIDE: env.AGY_CLI_AUTO_COMPACT_OVERRIDE || "200000" };
}

/** ACP's extensible wire objects are deliberately kept at the transport boundary. */
export type AcpObject = Record<string, any>;
export interface AcpConnection {
  request(method: string, params: AcpObject, timeoutMs?: number): Promise<AcpObject>;
  notify(method: string, params: AcpObject): void;
  close(): Promise<void>;
  onUpdate?: (params: AcpObject) => void;
  onRequest?: (method: string, params: AcpObject) => Promise<AcpObject>;
  onFailure?: (error: Error) => void;
}

export function antigravityExecutable(): string {
  if (process.env.ANTIGRAVITY_CLI_PATH) return process.env.ANTIGRAVITY_CLI_PATH;
  const local = process.env.LOCALAPPDATA;
  const installed = local && join(local, "agy", "bin", "agy.exe");
  return process.platform === "win32" && installed && existsSync(installed) ? installed : "agy";
}

export class AntigravityAcpClient implements AcpConnection {
  onUpdate?: AcpConnection["onUpdate"];
  onRequest?: AcpConnection["onRequest"];
  onFailure?: AcpConnection["onFailure"];
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<void>;
  private readonly pending = new Map<number, { resolve(value: AcpObject): void; reject(error: Error): void; timer?: NodeJS.Timeout }>();
  private nextId = 0;
  private failure?: Error;
  private stopping = false;
  private stderr = "";

  constructor(workspace: string, executable = antigravityExecutable(), permissionMode: AntigravityPermissionMode = "ask") {
    this.child = spawn(executable, antigravityAcpArgs(permissionMode), {
      cwd: workspace, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      env: antigravityAcpEnv(),
    });
    this.exited = new Promise(resolve => this.child.once("close", () => resolve()));
    this.child.stderr.on("data", chunk => { this.stderr = (this.stderr + String(chunk)).slice(-8000); });
    this.child.on("error", error => this.fail(new Error(`Cannot start Antigravity: ${error.message}`)));
    this.child.stdin.on("error", error => this.fail(error));
    this.child.on("close", code => {
      if (!this.stopping) this.fail(new Error(`Antigravity connection closed (${code}). ${this.stderr}`));
    });
    const lines = createInterface({ input: this.child.stdout });
    lines.on("line", line => {
      if (!line.trim()) return;
      try { this.receive(JSON.parse(line)); }
      catch { this.fail(new Error("Invalid JSON from Antigravity ACP")); }
    });
    this.child.once("close", () => lines.close());
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
    this.pending.clear();
    if (!this.stopping) this.onFailure?.(error);
  }
  private send(message: AcpObject): void {
    if (this.failure) throw this.failure;
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }
  private receive(message: AcpObject): void {
    if (typeof message.method === "string") {
      if (message.id === undefined) {
        if (message.method === "session/update") this.onUpdate?.(message.params ?? {});
      } else {
        const response = this.onRequest
          ? this.onRequest(message.method, message.params ?? {})
          : Promise.reject(new Error(`Unsupported ACP client method: ${message.method}`));
        void response.then(
          result => this.send({ id: message.id, result }),
          error => this.send({ id: message.id, error: { code: -32601, message: String(error) } }),
        ).catch(() => {});
      }
      return;
    }
    const item = this.pending.get(message.id);
    if (!item) return;
    clearTimeout(item.timer);
    this.pending.delete(message.id);
    if (message.error) item.reject(new Error(`Antigravity: ${message.error.message ?? JSON.stringify(message.error)} (${message.error.code})`));
    else item.resolve(message.result ?? {});
  }
  request(method: string, params: AcpObject, timeoutMs = 30_000): Promise<AcpObject> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Antigravity ${method} timed out`));
      }, timeoutMs) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  notify(method: string, params: AcpObject): void { this.send({ method, params }); }
  async close(): Promise<void> {
    this.stopping = true;
    this.fail(new Error("Antigravity connection disposed"));
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 3000);
    try { await this.exited; } finally { clearTimeout(timer); }
  }
}
