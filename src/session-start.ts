import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface SessionStartOptions {
  model?: string;
  reasoningEffort?: string;
}

export class SessionSettingError extends Error {}

export function sessionStartText(provider: string, model: unknown, effort: unknown, compact?: number | string, heading?: string): string {
  const name = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : "provider default";
  const threshold = typeof compact === "number" && compact > 0
    ? compact.toLocaleString("en-US") + " tokens"
    : typeof compact === "string" && compact ? compact : "provider managed";
  return (heading ?? "New " + provider + " session ready.") + "\n" + modelLine(model, effort) + " Auto-compact: " + threshold + ".";
}

/** "Model: X. Reasoning: Y." The line every provider uses when a session starts or is switched to. */
export function modelLine(model: unknown, effort: unknown): string {
  const name = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : "provider default";
  return "Model: " + name(model) + ". Reasoning: " + name(effort) + ".";
}

// Only read the few scalar settings the runtimes omit from session creation.
// A missing, nonstandard or remote config must never block a launch.
function configText(file: string): string {
  try { return readFileSync(file, "utf8").replace(/^\uFEFF/, ""); }
  catch { return ""; }
}

/** A Codex session's model and level, falling back to Codex's config defaults. */
export function codexModelLine(info: SessionStartOptions, home = process.env.CODEX_HOME || path.join(homedir(), ".codex")): string {
  const root = configText(path.join(home, "config.toml")).split(/^[ \t]*\[/m, 1)[0];
  return modelLine(info.model || /^[ \t]*model\s*=\s*['"]([^'"\r\n]+)['"]/m.exec(root)?.[1], info.reasoningEffort || codexEffort(home));
}

export function codexStartText(info: SessionStartOptions & { unsafeLaunch?: boolean }, heading?: string, home = process.env.CODEX_HOME || path.join(homedir(), ".codex")): string {
  const root = configText(path.join(home, "config.toml")).split(/^[ \t]*\[/m, 1)[0];
  const model = info.model || /^[ \t]*model\s*=\s*['"]([^'"\r\n]+)['"]/m.exec(root)?.[1];
  const effort = info.reasoningEffort || /^[ \t]*model_reasoning_effort\s*=\s*['"](\w+)['"]/m.exec(root)?.[1];
  const limit = /^[ \t]*model_auto_compact_token_limit\s*=\s*([\d_]+)\s*(?:#.*)?$/m.exec(root)?.[1];
  return sessionStartText("Codex", model, effort, Number(limit?.replaceAll("_", "")), heading)
    + (info.unsafeLaunch ? "\nUnsafe launch profile." : "");
}

/** Codex's configured default reasoning level, for a session that has not set its own. */
export function codexEffort(home = process.env.CODEX_HOME || path.join(homedir(), ".codex")): string | undefined {
  const root = configText(path.join(home, "config.toml")).split(/^[ \t]*\[/m, 1)[0];
  return /^[ \t]*model_reasoning_effort\s*=\s*['"](\w+)['"]/m.exec(root)?.[1];
}

export function claudeEffort(home: string, workspace: string): string | undefined {
  for (const dir of [path.join(workspace, ".claude"), home]) {
    try {
      const value = JSON.parse(configText(path.join(dir, "settings.json"))).effortLevel;
      if (typeof value === "string" && /^(low|medium|high|xhigh|max)$/i.test(value)) return value;
    } catch { /* no configured effort */ }
  }
  return undefined;
}

export function hermesDefaults(profile?: string, home = process.env.HERMES_HOME || path.join(homedir(), ".hermes")) {
  if (profile && !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(profile)) return {};
  const yaml = configText(path.join(profile ? path.join(home, "profiles", profile) : home, "config.yaml"));
  const compression = /^compression:[ \t]*\r?\n((?:[ \t]+[^\n]*\n?)*)/m.exec(yaml)?.[1] ?? "";
  const disabled = /^ +enabled: +false\b/m.test(compression);
  const tokens = Number(/^ +threshold_tokens: +(\d+)\b/m.exec(compression)?.[1]);
  const ratio = Number(/^ +threshold: +([\d.]+)/m.exec(compression)?.[1]);
  const percent = ratio > 0 && ratio <= 1 ? Math.round(ratio * 100) + "%" : "";
  const compact = disabled ? "off" : tokens > 0 ? (percent ? percent + ", " : "") + tokens.toLocaleString("en-US") + " token cap" : percent;
  const effort = /^agent:[ \t]*\r?\n(?:[ \t]+[^\n]*\n)*? +reasoning_effort: +['"]?(\w+)/m.exec(yaml)?.[1];
  return { compact, effort: effort === "false" ? "off" : effort };
}

/** The short model names (`model_aliases`) of a Hermes agent's config, one per model, in config order.
 * Read as plain text like the settings above; an unreadable config gives an empty list. */
export function hermesAliases(profile?: string, home = process.env.HERMES_HOME || path.join(homedir(), ".hermes")): Array<{ alias: string; model: string; provider?: string }> {
  if (profile && !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(profile)) return [];
  const yaml = configText(path.join(profile ? path.join(home, "profiles", profile) : home, "config.yaml"));
  const block = /^model_aliases:[ \t]*\r?\n((?:(?:[ \t]+[^\n]*|[ \t]*)\r?\n?)*)/m.exec(yaml)?.[1] ?? "";
  const out: Array<{ alias: string; model: string; provider?: string }> = [];
  for (const entry of block.split(/^(?=  [^\s#][^:\n]*:[ \t]*\r?$)/m)) {
    const alias = /^  ([^\s#][^:\n]*):/.exec(entry)?.[1]?.trim().replace(/^['"]|['"]$/g, "");
    const field = (key: string) => new RegExp(`^    ${key}:[ \\t]*['"]?([^'"\\r\\n#]+?)['"]?[ \\t]*(?:#.*)?$`, "m").exec(entry)?.[1];
    const model = field("model"), provider = field("provider");
    if (alias && model && !out.some((seen) => seen.model === model && seen.provider === provider)) out.push({ alias, model, ...(provider ? { provider } : {}) });
  }
  return out;
}
