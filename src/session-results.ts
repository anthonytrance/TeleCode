import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/** `job` is the job that produced the answer, or "disk" for a copy that newer work may have overtaken. */
export interface SessionResult { job: string; text: string }

const MAX_SAVED = 64;
const MAX_SAVED_CHARS = 4_000;

/** Last answers by session, oldest first. A missing or damaged file just means no saved answers. */
export function loadSessionResults(file: string): Map<string, SessionResult> {
  const results = new Map<string, SessionResult>();
  try {
    const rows: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(rows)) return results;
    for (const row of rows.slice(-MAX_SAVED)) {
      if (typeof row?.id === "string" && typeof row?.text === "string" && row.text) results.set(row.id, { job: "disk", text: row.text });
    }
  } catch { /* Nothing saved yet. */ }
  return results;
}

/** Saving is a convenience: a full disk must never affect the delivery of an answer. */
export function saveSessionResults(file: string, results: Map<string, SessionResult>): void {
  try {
    const rows = [...results].slice(-MAX_SAVED).map(([id, { text }]) => ({ id, text: text.slice(0, MAX_SAVED_CHARS) }));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file + ".tmp", JSON.stringify(rows), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  } catch (error) {
    console.warn("Failed to save session results", String(error));
  }
}
