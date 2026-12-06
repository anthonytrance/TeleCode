import { execFile } from "node:child_process";
import { promisify, stripVTControlCharacters } from "node:util";
import { antigravityExecutable } from "./antigravity-client.js";

export interface AntigravityChoice { value: string; name?: string }
const normalize = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Resolve only choices actually advertised by this session, never a fixed model catalogue. */
export function resolveAntigravityChoice(raw: string, choices: AntigravityChoice[], model = false): string | undefined {
  const wanted = normalize(raw);
  if (!wanted) return undefined;
  if (/^\d+$/.test(raw.trim())) return choices[Number(raw.trim()) - 1]?.value;
  const exact = choices.filter(choice => normalize(choice.value) === wanted || normalize(choice.name ?? "") === wanted);
  if (exact.length === 1) return exact[0].value;
  if (model) {
    const matches = choices.filter(choice => {
      const family = choice.value.replace(/^gemini-\d+(?:\.\d+)?-/, "");
      return normalize(family) === wanted || normalize(choice.value.replace(/^gemini-/, "")) === wanted;
    });
    if (matches.length === 1) return matches[0].value;
  } else if (["extra", "xhigh", "extrahigh"].includes(wanted)) {
    const matches = choices.filter(choice => ["extra", "xhigh", "extrahigh"].includes(normalize(choice.value)));
    if (matches.length === 1) return matches[0].value;
  }
  return undefined;
}

export function formatAntigravityQuota(output: string, timeZone?: string): string {
  const rows = stripVTControlCharacters(output).split(/\r?\n/).map(line => line.trim().split("\t"));
  const lines: string[] = [];
  for (const [group, window, remaining, reset] of rows) {
    // Third-party quota rows do not imply those models are available in a custom ACP client.
    if (!/^Gemini Models$/i.test(group ?? "") || !/^(?:Weekly|Five Hour) Limit Remaining$/i.test(window ?? "")) continue;
    if (!/^\d+(?:\.\d+)?%$/.test(remaining ?? "") || Number(remaining.slice(0, -1)) > 100) continue;
    const date = new Date(reset ?? "");
    const resetText = Number.isFinite(date.getTime()) && date.getUTCFullYear() > 2000
      ? new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short", ...(timeZone ? { timeZone } : {}) }).format(date)
      : undefined;
    lines.push(`Gemini ${/^Weekly/i.test(window) ? "weekly" : "five-hour"} limit: ${remaining} remaining, ${resetText ? `resets ${resetText}` : "reset time not reported"}.`);
  }
  if (!lines.length) throw new Error("Antigravity returned no readable Gemini quota. No allowance was inferred from session tokens.");
  return ["Antigravity subscription usage", ...lines, "Read live from the official CLI. Third-party models are not offered to this ACP client."].join("\n");
}

const execute = promisify(execFile);
export async function readAntigravityQuota(workspace: string): Promise<string> {
  try {
    const { stdout } = await execute(antigravityExecutable(), ["-p", "/usage"], {
      cwd: workspace, windowsHide: true, timeout: 20_000, maxBuffer: 256 * 1024,
      env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
    });
    return formatAntigravityQuota(stdout);
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { killed?: boolean };
    if (failure.killed) throw new Error("Antigravity quota check timed out. Your conversation is unchanged.");
    if (failure.code === "ENOENT") throw new Error("Antigravity CLI was not found. Check its installation or ANTIGRAVITY_CLI_PATH.");
    // Do not echo command stderr, which may contain account or authentication data.
    throw new Error("Could not read Antigravity subscription usage. The CLI may need sign-in, or its quota format may have changed. Your conversation is unchanged.");
  }
}
