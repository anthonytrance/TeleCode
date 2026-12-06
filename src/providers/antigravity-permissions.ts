import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export type AntigravityPermissionMode = "ask" | "yolo";
export class AntigravityPermissionSettings {
  constructor(private readonly file: string) {}
  read(): AntigravityPermissionMode {
    if (!existsSync(this.file)) return "ask";
    try { return JSON.parse(readFileSync(this.file, "utf8")).mode === "yolo" ? "yolo" : "ask"; }
    catch { return "ask"; }
  }
  write(mode: AntigravityPermissionMode): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify({ mode }), { mode: 0o600 });
  }
}
