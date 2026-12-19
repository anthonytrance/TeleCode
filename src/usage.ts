import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

type TokenUsage = {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
};

export type RateLimitWindow = {
  used_percent?: number;
  window_minutes?: number;
  resets_at?: number;
};

type CreditsInfo = unknown;

export type RateLimitResetCredit = {
  id?: string;
  resetType?: string;
  status?: string;
  grantedAt?: number;
  expiresAt?: number | null;
  title?: string | null;
  description?: string | null;
};

export type CodexUsageSnapshot = {
  sessionFile: string;
  timestamp?: string;
  totalTokenUsage?: TokenUsage;
  lastTokenUsage?: TokenUsage;
  modelContextWindow?: number;
  primary?: RateLimitWindow;
  secondary?: RateLimitWindow;
  planType?: string;
  credits?: CreditsInfo;
  ordinaryUsageAllowed?: boolean | null;
  availableResetCredits?: number;
  resetCredits?: RateLimitResetCredit[];
  rateLimitsSource?: "live-app-server" | "cached-session";
};

export function mergeLiveAppServerRateLimits(
  snapshot: CodexUsageSnapshot | null,
  response: unknown,
): CodexUsageSnapshot | null {
  const root = asRecord(response);
  const limits = asRecord(root?.rateLimits);
  if (!limits) {
    return snapshot;
  }

  const resetCredits = asRecord(root?.rateLimitResetCredits);
  const credits = Array.isArray(resetCredits?.credits)
    ? resetCredits.credits.map((credit) => asRecord(credit) ?? {})
    : [];
  const availableCount = asNumber(resetCredits?.availableCount)
    ?? credits.filter((credit) => credit.status === "available").length;
  const ordinaryUsageAllowed = typeof root?.ordinaryUsageAllowed === "boolean"
    ? root.ordinaryUsageAllowed
    : root?.ordinaryUsageAllowed === null
      ? null
      : undefined;

  return {
    sessionFile: snapshot?.sessionFile ?? "app-server",
    timestamp: new Date().toISOString(),
    totalTokenUsage: snapshot?.totalTokenUsage,
    lastTokenUsage: snapshot?.lastTokenUsage,
    modelContextWindow: snapshot?.modelContextWindow,
    primary: normalizeLiveWindow(limits.primary),
    secondary: normalizeLiveWindow(limits.secondary),
    planType: asString(limits.planType),
    credits: limits.credits,
    ordinaryUsageAllowed,
    availableResetCredits: availableCount,
    resetCredits: credits.map((credit) => ({
      id: asString(credit.id),
      resetType: asString(credit.resetType),
      status: asString(credit.status),
      grantedAt: asNumber(credit.grantedAt),
      expiresAt: credit.expiresAt === null ? null : asNumber(credit.expiresAt),
      title: credit.title === null ? null : asString(credit.title),
      description: credit.description === null ? null : asString(credit.description),
    })),
    rateLimitsSource: "live-app-server",
  };
}

export function getCodexRateLimitWindows(snapshot: CodexUsageSnapshot | null): {
  fiveHour?: RateLimitWindow;
  weekly?: RateLimitWindow;
  other: RateLimitWindow[];
} {
  if (!snapshot) {
    return { other: [] };
  }
  const windows = [snapshot.primary, snapshot.secondary]
    .filter((window): window is RateLimitWindow => Boolean(window));
  const fiveHour = windows.find((window) => window.window_minutes === 300);
  const weekly = windows.find((window) => window.window_minutes === 7 * 24 * 60);
  const other = windows.filter((window) => window !== fiveHour && window !== weekly);
  return { fiveHour, weekly, other };
}

export function getAvailableCodexResetCredits(snapshot: CodexUsageSnapshot | null): {
  availableCount: number;
  credits: RateLimitResetCredit[];
  nextCredit?: RateLimitResetCredit;
  earliestExpiry?: number;
} {
  if (!snapshot) {
    return { availableCount: 0, credits: [] };
  }
  const availableCredits = (snapshot.resetCredits ?? [])
    .filter((credit) => credit.status === "available")
    .slice()
    .sort((a, b) => {
      const aExp = typeof a.expiresAt === "number" ? a.expiresAt : Number.POSITIVE_INFINITY;
      const bExp = typeof b.expiresAt === "number" ? b.expiresAt : Number.POSITIVE_INFINITY;
      if (aExp !== bExp) {
        return aExp - bExp;
      }
      const aGrant = typeof a.grantedAt === "number" ? a.grantedAt : Number.POSITIVE_INFINITY;
      const bGrant = typeof b.grantedAt === "number" ? b.grantedAt : Number.POSITIVE_INFINITY;
      return aGrant - bGrant;
    });
  const availableCount = typeof snapshot.availableResetCredits === "number"
    ? Math.max(0, snapshot.availableResetCredits)
    : availableCredits.length;
  const nextCredit = availableCredits[0];
  const earliestExpiry = availableCredits
    .map((credit) => credit.expiresAt)
    .find((expiresAt): expiresAt is number => typeof expiresAt === "number");
  return {
    availableCount,
    credits: availableCredits,
    nextCredit,
    earliestExpiry,
  };
}

export async function readLatestCodexUsage(): Promise<CodexUsageSnapshot | null> {
  const codexHome = process.env.CODEX_HOME || path.join(homedir(), ".codex");
  const sessionsDir = path.join(codexHome, "sessions");
  const files = await listJsonlFiles(sessionsDir);

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const file of files) {
    const snapshot = await readLatestUsageFromFile(file.path);
    if (snapshot) {
      return snapshot;
    }
  }

  return null;
}

export function renderUsagePlain(snapshot: CodexUsageSnapshot | null): string {
  if (!snapshot) {
    return "Usage is not available yet. Run one Codex prompt first, then try /usage again.";
  }

  const lines = ["Codex usage:"];
  const { fiveHour, weekly, other } = getCodexRateLimitWindows(snapshot);
  if (fiveHour) {
    lines.push(formatLimitLine("5-hour limit", fiveHour));
  } else {
    lines.push("5-hour limit: not currently reported by OpenAI");
  }
  lines.push(weekly
    ? formatLimitLine("Weekly limit", weekly)
    : "Weekly limit: not reported");
  for (const window of other) {
    lines.push(formatLimitLine(formatWindowLabel(window.window_minutes), window));
  }

  if (snapshot.planType) {
    lines.push(`Plan: ${snapshot.planType}`);
  }

  lines.push(`Purchased credits: ${formatCredits(snapshot.credits)}`);
  if (typeof snapshot.availableResetCredits === "number") {
    lines.push(`Full limit resets available: ${snapshot.availableResetCredits}`);
    if (snapshot.availableResetCredits > 0) {
      const resetSummary = getAvailableCodexResetCredits(snapshot);
      if (resetSummary.earliestExpiry !== undefined) {
        const titlePrefix = resetSummary.nextCredit?.title?.trim()
          ? `${resetSummary.nextCredit.title.trim()}, `
          : "";
        lines.push(`Next limit reset: ${titlePrefix}expires ${formatEpochSeconds(resetSummary.earliestExpiry)}`);
      }
      lines.push("Use /limit_reset codex to check or redeem a reset.");
    }
  }
  if (snapshot.rateLimitsSource === "live-app-server") {
    lines.push("Source: a fresh OpenAI account/rateLimits/read request.");
  }

  const contextLine = formatContextLine(snapshot.lastTokenUsage, snapshot.modelContextWindow);
  if (contextLine) {
    lines.push("");
    lines.push(contextLine);
  }

  if (snapshot.timestamp) {
    const source = snapshot.rateLimitsSource === "live-app-server" ? "live app-server" : "cached session log";
    lines.push(`Updated: ${formatTimestamp(snapshot.timestamp)} (${source})`);
  }

  return lines.join("\n");
}

async function listJsonlFiles(root: string): Promise<Array<{ path: string; mtimeMs: number }>> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const files: Array<{ path: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listJsonlFiles(entryPath)));
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      const info = await stat(entryPath);
      files.push({ path: entryPath, mtimeMs: info.mtimeMs });
    }
  }

  return files;
}

async function readLatestUsageFromFile(filePath: string): Promise<CodexUsageSnapshot | null> {
  let contents: string;
  try {
    contents = await readFile(filePath, "utf8");
  } catch {
    return null;
  }

  const lines = contents.trimEnd().split(/\r?\n/).reverse();
  for (const line of lines) {
    if (!line.includes('"token_count"')) {
      continue;
    }

    try {
      const event = JSON.parse(line);
      const payload = event?.payload;
      if (payload?.type !== "token_count") {
        continue;
      }

      return {
        sessionFile: filePath,
        timestamp: event.timestamp,
        totalTokenUsage: payload.info?.total_token_usage,
        lastTokenUsage: payload.info?.last_token_usage,
        modelContextWindow: payload.info?.model_context_window,
        primary: payload.rate_limits?.primary,
        secondary: payload.rate_limits?.secondary,
        planType: payload.rate_limits?.plan_type,
        credits: payload.rate_limits?.credits,
        rateLimitsSource: "cached-session",
      };
    } catch {
      continue;
    }
  }

  return null;
}

function formatLimitLine(label: string, window: RateLimitWindow): string {
  const percent = typeof window.used_percent === "number"
    ? `${window.used_percent.toFixed(1)}% used`
    : "percentage not reported";
  const reset = typeof window.resets_at === "number"
    ? `resets ${formatEpochSeconds(window.resets_at)}`
    : "reset time not reported";
  return `${label}: ${percent}, ${reset}`;
}

function formatContextLine(lastUsage?: TokenUsage, contextWindow?: number): string | null {
  if (!lastUsage?.total_tokens || !contextWindow) {
    return null;
  }

  const percent = (lastUsage.total_tokens / contextWindow) * 100;
  return `Context last turn: ${formatNumber(lastUsage.total_tokens)} / ${formatNumber(contextWindow)} tokens (${percent.toFixed(1)}%)`;
}

function formatCredits(credits: CreditsInfo): string {
  if (credits === null || credits === undefined) {
    return "not reported";
  }

  if (typeof credits === "string" || typeof credits === "number" || typeof credits === "boolean") {
    return String(credits);
  }

  const record = asRecord(credits);
  if (record) {
    if (record.unlimited === true) {
      return "unlimited";
    }
    const balance = asString(record.balance);
    if (balance !== undefined) {
      return balance === "0" ? "none" : balance;
    }
    if (record.hasCredits === false || record.has_credits === false) {
      return "none";
    }
  }

  try {
    return JSON.stringify(credits);
  } catch {
    return "reported, but could not format";
  }
}

function formatEpochSeconds(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString();
}

function formatTimestamp(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return timestamp;
  }

  return date.toLocaleString();
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat().format(value);
}

function formatWindowLabel(minutes?: number): string {
  return minutes === undefined
    ? "Unspecified window"
    : `${formatWindowDuration(minutes)} window`;
}

function formatWindowDuration(minutes: number): string {
  if (minutes % (24 * 60) === 0) {
    const days = minutes / (24 * 60);
    return `${days} ${days === 1 ? "day" : "days"}`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

function normalizeLiveWindow(value: unknown): RateLimitWindow | undefined {
  const window = asRecord(value);
  if (!window) {
    return undefined;
  }
  return {
    used_percent: asNumber(window.usedPercent),
    window_minutes: asNumber(window.windowDurationMins),
    resets_at: asNumber(window.resetsAt),
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
