import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { parseJsonFileText } from "../json.js";

const execFileAsync = promisify(execFile);

const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage?at_wall=1&cedar_ember=1";
const CLAUDE_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const CLAUDE_RESET_URL_BASE = "https://api.anthropic.com/api/organizations";
const CLAUDE_OAUTH_BETA_HEADER = "oauth-2025-04-20";
const DEFAULT_CLAUDE_CLI_VERSION = "2.1.348";
const GRANT_ID_PATTERN = /^[a-z0-9_-]{1,40}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ORG_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CEDAR_EMBER_SETTLED_RESULTS = new Set<ClaudeLimitResetClaimStatus>([
  "reset",
  "already_used",
  "not_limited",
  "cooldown",
  "ineligible",
  "unavailable",
]);

const JUNIPER_TIDE_SETTLED_RESULTS = new Set<ClaudeLimitResetClaimStatus>([
  "reset",
  "already_used",
  "not_limited",
  "ineligible",
  "unavailable",
]);

const cachedCliVersions = new Map<string, string>();

interface ClaudeCredentials {
  claudeAiOauth?: {
    accessToken?: string;
  };
}

interface ClaudeUsageLimit {
  kind?: string;
  group?: string;
  percent?: number;
  resets_at?: string | null;
  scope?: {
    model?: {
      display_name?: string | null;
    } | null;
  } | null;
  is_active?: boolean;
}

interface ClaudeUsageWindow {
  utilization?: number;
  resets_at?: string | null;
}

export interface ClaudeUsageResponse {
  five_hour?: ClaudeUsageWindow | null;
  seven_day?: ClaudeUsageWindow | null;
  extra_usage?: {
    is_enabled?: boolean;
    monthly_limit?: number | null;
    used_credits?: number | null;
    currency?: string | null;
  } | null;
  limits?: ClaudeUsageLimit[];
  cedar_ember?: unknown;
  juniper_tide?: unknown;
}

export interface ClaudeResetGrant {
  id: string;
  label: string;
  resetsTotal: number;
  resetsLeft: number;
  startsAt: string | null;
  endsAt: string | null;
  clears: string[];
  paused: boolean;
  usableNow: boolean;
  useRequiresLimit: boolean;
  percentUsed?: Record<string, number>;
  blocking: string[];
}

export interface ClaudeCedarEmberStatus {
  eligible: boolean;
  ineligibleReason: string | null;
  atLimit: boolean;
  exhausted: string[];
  grants: ClaudeResetGrant[];
  nextGrantId: string | null;
  weeklyResetsAt: string | null;
  cooldownUntil: string | null;
  pausedHeld: boolean;
}

export interface ClaudeJuniperTideStatus {
  eligible: boolean;
  ineligibleReason: string | null;
  inExperiment: boolean;
  arm: string | null;
  available: boolean;
  nextAvailableAt: string | null;
  weeklyResetsAt: string | null;
  resetsPerWeek: number;
}

export interface ClaudeUsageData {
  usage: ClaudeUsageResponse;
  cedarEmber: ClaudeCedarEmberStatus | null;
  juniperTide: ClaudeJuniperTideStatus | null;
  report: string;
}

export type ClaudeUsableResetOption =
  | {
      program: "cedar_ember";
      grant: ClaudeResetGrant;
      clearsLabel: string;
    }
  | {
      program: "juniper_tide";
      status: ClaudeJuniperTideStatus;
      clearsLabel: string;
    };

export type ClaudeLimitResetClaimTarget =
  | {
      program: "cedar_ember";
      grantId: string;
      requestId: string;
    }
  | {
      program: "juniper_tide";
    };

export type ClaudeLimitResetClaimStatus =
  | "reset"
  | "already_used"
  | "not_limited"
  | "cooldown"
  | "ineligible"
  | "unavailable"
  | "rate_limited"
  | "auth_error"
  | "unknown";

export interface ClaudeLimitResetClaimResult {
  program: "cedar_ember" | "juniper_tide";
  status: ClaudeLimitResetClaimStatus;
  httpStatus?: number;
  reason?: string | null;
  resetsLeft?: number | null;
  cleared?: string[];
  nextAvailableAt?: string | null;
  weeklyResetsAt?: string | null;
  cooldownUntil?: string | null;
  detail?: string;
}

export interface ClaudeOAuthRequestOptions {
  configDir: string;
  fetchFn?: typeof fetch;
  claudeBin?: string;
  claudeCliVersion?: string;
}

export async function resolveClaudeCliVersion(claudeBin = "claude"): Promise<string> {
  const key = claudeBin.trim() || "claude";
  const cached = cachedCliVersions.get(key);
  if (cached) {
    return cached;
  }

  try {
    const isWindowsCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(key);
    const command = isWindowsCmd ? (process.env.ComSpec || "cmd.exe") : key;
    const args = isWindowsCmd ? ["/d", "/s", "/c", key, "--version"] : ["--version"];
    const { stdout } = await execFileAsync(command, args, {
      timeout: 3000,
      windowsHide: true,
    });
    const match = String(stdout).match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
    const version = match?.[1] || DEFAULT_CLAUDE_CLI_VERSION;
    cachedCliVersions.set(key, version);
    return version;
  } catch {
    cachedCliVersions.set(key, DEFAULT_CLAUDE_CLI_VERSION);
    return DEFAULT_CLAUDE_CLI_VERSION;
  }
}

async function readClaudeOAuthAccessToken(configDir: string): Promise<string> {
  const credentialsPath = path.join(configDir, ".credentials.json");
  let credentials: ClaudeCredentials;
  try {
    credentials = parseJsonFileText<ClaudeCredentials>(await readFile(credentialsPath, "utf8"));
  } catch {
    throw new Error("Claude credentials could not be read. Run /claude_login and try again.");
  }
  const accessToken = credentials.claudeAiOauth?.accessToken?.trim();
  if (!accessToken) {
    throw new Error("Claude OAuth credentials are missing. Run /claude_login and try again.");
  }
  return accessToken;
}

async function buildClaudeOAuthHeaders(
  accessToken: string,
  options: Pick<ClaudeOAuthRequestOptions, "claudeBin" | "claudeCliVersion">,
): Promise<Record<string, string>> {
  const version = options.claudeCliVersion?.trim()
    || await resolveClaudeCliVersion(options.claudeBin);
  return {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "anthropic-beta": CLAUDE_OAUTH_BETA_HEADER,
    "User-Agent": `claude-cli/${version} (external, cli)`,
  };
}

export async function fetchClaudeUsageData(
  options: ClaudeOAuthRequestOptions & { now?: Date },
): Promise<ClaudeUsageData> {
  const accessToken = await readClaudeOAuthAccessToken(options.configDir);
  const headers = await buildClaudeOAuthHeaders(accessToken, options);
  const fetchFn = options.fetchFn ?? fetch;

  let response: Response;
  try {
    response = await fetchFn(CLAUDE_USAGE_URL, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    throw new Error(`Claude usage request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error("Claude usage authentication expired. Run /claude_login and try again.");
    }
    throw new Error(`Claude usage request failed with HTTP ${response.status}.`);
  }

  const usage = await response.json() as ClaudeUsageResponse;
  const cedarEmber = parseClaudeCedarEmberStatus(usage.cedar_ember);
  const juniperTide = parseClaudeJuniperTideStatus(usage.juniper_tide);
  const report = formatClaudeUsageReport(usage, options.now);
  return {
    usage,
    cedarEmber,
    juniperTide,
    report,
  };
}

export async function fetchClaudeUsageReport(
  options: ClaudeOAuthRequestOptions & { now?: Date },
): Promise<string> {
  const data = await fetchClaudeUsageData(options);
  return data.report;
}

export async function fetchClaudeOrganizationUuid(
  options: ClaudeOAuthRequestOptions,
): Promise<string> {
  const accessToken = await readClaudeOAuthAccessToken(options.configDir);
  const headers = await buildClaudeOAuthHeaders(accessToken, options);
  const fetchFn = options.fetchFn ?? fetch;

  let response: Response;
  try {
    response = await fetchFn(CLAUDE_PROFILE_URL, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    throw new Error(`Claude profile request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error("Claude authentication expired. Run /claude_login and try again.");
    }
    throw new Error(`Claude profile request failed with HTTP ${response.status}.`);
  }

  const profile = await response.json() as { organization?: { uuid?: unknown } | null };
  const uuid = typeof profile?.organization?.uuid === "string"
    ? profile.organization.uuid.trim()
    : "";
  if (!ORG_UUID_PATTERN.test(uuid)) {
    throw new Error("Claude profile response did not contain a valid organization UUID.");
  }
  return uuid;
}

export async function claimClaudeLimitReset(
  options: ClaudeOAuthRequestOptions & {
    target: ClaudeLimitResetClaimTarget;
    organizationUuid?: string;
  },
): Promise<ClaudeLimitResetClaimResult> {
  const { target } = options;
  if (target.program === "cedar_ember") {
    if (!GRANT_ID_PATTERN.test(target.grantId)) {
      throw new Error(`Invalid Claude reset grant ID: ${target.grantId}`);
    }
    if (!REQUEST_ID_PATTERN.test(target.requestId)) {
      throw new Error(`Invalid Claude reset request ID: ${target.requestId}`);
    }
  }

  const orgUuid = options.organizationUuid?.trim()
    || await fetchClaudeOrganizationUuid(options);
  if (!ORG_UUID_PATTERN.test(orgUuid)) {
    throw new Error("Invalid Claude organization UUID.");
  }

  const accessToken = await readClaudeOAuthAccessToken(options.configDir);
  const headers = await buildClaudeOAuthHeaders(accessToken, options);
  const fetchFn = options.fetchFn ?? fetch;
  const body = target.program === "cedar_ember"
    ? {
        program: "cedar_ember",
        grant_id: target.grantId,
        request_id: target.requestId,
      }
    : {
        program: "juniper_tide",
      };

  let response: Response;
  try {
    response = await fetchFn(`${CLAUDE_RESET_URL_BASE}/${encodeURIComponent(orgUuid)}/reset_rate_limits`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(25000),
    });
  } catch (error) {
    return {
      program: target.program,
      status: "unknown",
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  if (response.status === 401 || response.status === 403) {
    return {
      program: target.program,
      status: "auth_error",
      httpStatus: response.status,
      detail: "Claude authentication expired. Run /claude_login and try again.",
    };
  }
  if (response.status === 429) {
    return {
      program: target.program,
      status: "rate_limited",
      httpStatus: 429,
      detail: "Anthropic rate-limited the reset request. Wait briefly and check /usage before retrying.",
    };
  }

  let rawText = "";
  let payload: Record<string, unknown> | undefined;
  try {
    rawText = await response.text();
    if (rawText.trim()) {
      const parsed = JSON.parse(rawText);
      payload = asRecord(parsed);
    }
  } catch {
    payload = undefined;
  }

  if (!response.ok) {
    const errorRecord = asRecord(payload?.error);
    const reason = asString(payload?.reason) ?? asString(errorRecord?.message) ?? null;
    return {
      program: target.program,
      status: "unknown",
      httpStatus: response.status,
      reason,
      detail: `HTTP ${response.status}${reason ? `: ${reason}` : ""}`,
    };
  }

  const result = asString(payload?.result);
  const allowed = target.program === "cedar_ember"
    ? CEDAR_EMBER_SETTLED_RESULTS
    : JUNIPER_TIDE_SETTLED_RESULTS;

  if (!result || !allowed.has(result as ClaudeLimitResetClaimStatus)) {
    return {
      program: target.program,
      status: "unknown",
      httpStatus: response.status,
      detail: result
        ? `Unexpected Claude reset result: ${result}`
        : `Unexpected Claude reset response body${rawText ? "" : " (empty)"}`,
    };
  }

  return {
    program: target.program,
    status: result as ClaudeLimitResetClaimStatus,
    httpStatus: response.status,
    reason: asNullableString(payload?.reason),
    resetsLeft: asNullableNumber(payload?.resets_left),
    cleared: asStringArray(payload?.cleared),
    nextAvailableAt: asNullableString(payload?.next_available_at),
    weeklyResetsAt: asNullableString(payload?.weekly_resets_at),
    cooldownUntil: asNullableString(payload?.cooldown_until),
  };
}

export function parseClaudeCedarEmberStatus(value: unknown): ClaudeCedarEmberStatus | null {
  const record = asRecord(value);
  if (!record) {
    return null;
  }
  if (typeof record.eligible !== "boolean") {
    return null;
  }

  const grants: ClaudeResetGrant[] = [];
  if (Array.isArray(record.grants)) {
    for (const item of record.grants) {
      const parsed = parseClaudeResetGrant(item);
      if (parsed) {
        grants.push(parsed);
      }
    }
  }

  const nextGrantId = asNullableString(record.next_grant_id);
  return {
    eligible: record.eligible,
    ineligibleReason: asNullableString(record.ineligible_reason),
    atLimit: Boolean(record.at_limit),
    exhausted: asStringArray(record.exhausted),
    grants,
    nextGrantId: nextGrantId && GRANT_ID_PATTERN.test(nextGrantId) ? nextGrantId : null,
    weeklyResetsAt: asNullableString(record.weekly_resets_at),
    cooldownUntil: asNullableString(record.cooldown_until),
    pausedHeld: Boolean(record.paused_held),
  };
}

function parseClaudeResetGrant(value: unknown): ClaudeResetGrant | null {
  const record = asRecord(value);
  if (!record) {
    return null;
  }
  const id = asString(record.id)?.trim();
  if (!id || !GRANT_ID_PATTERN.test(id)) {
    return null;
  }
  const resetsLeft = asNumber(record.resets_left);
  const resetsTotal = asNumber(record.resets_total) ?? resetsLeft;
  if (resetsLeft === undefined || resetsTotal === undefined) {
    return null;
  }

  const percentUsedRecord = asRecord(record.percent_used);
  let percentUsed: Record<string, number> | undefined;
  if (percentUsedRecord) {
    const cleaned: Record<string, number> = {};
    for (const [key, val] of Object.entries(percentUsedRecord)) {
      if (typeof val === "number" && Number.isFinite(val)) {
        cleaned[key] = val;
      }
    }
    if (Object.keys(cleaned).length > 0) {
      percentUsed = cleaned;
    }
  }

  return {
    id,
    label: asString(record.label)?.trim() || id,
    resetsTotal: Math.max(0, Math.floor(resetsTotal)),
    resetsLeft: Math.max(0, Math.floor(resetsLeft)),
    startsAt: asNullableString(record.starts_at),
    endsAt: asNullableString(record.ends_at),
    clears: asStringArray(record.clears),
    paused: Boolean(record.paused),
    usableNow: Boolean(record.usable_now),
    useRequiresLimit: Boolean(record.use_requires_limit),
    percentUsed,
    blocking: asStringArray(record.blocking),
  };
}

export function parseClaudeJuniperTideStatus(value: unknown): ClaudeJuniperTideStatus | null {
  const record = asRecord(value);
  if (!record) {
    return null;
  }
  if (typeof record.eligible !== "boolean") {
    return null;
  }
  return {
    eligible: record.eligible,
    ineligibleReason: asNullableString(record.ineligible_reason),
    inExperiment: Boolean(record.in_experiment),
    arm: asNullableString(record.arm),
    available: Boolean(record.available),
    nextAvailableAt: asNullableString(record.next_available_at),
    weeklyResetsAt: asNullableString(record.weekly_resets_at),
    resetsPerWeek: Math.max(0, Math.floor(asNumber(record.resets_per_week) ?? 0)),
  };
}

export function getUsableClaudeResetOptions(data: {
  cedarEmber: ClaudeCedarEmberStatus | null;
  juniperTide: ClaudeJuniperTideStatus | null;
}): ClaudeUsableResetOption[] {
  const options: ClaudeUsableResetOption[] = [];

  if (data.cedarEmber?.eligible) {
    const cedar = data.cedarEmber;
    const usableGrants = cedar.grants
      .filter((grant) =>
        !grant.paused
        && grant.usableNow
        && grant.resetsLeft > 0
        && (!grant.useRequiresLimit || cedar.atLimit)
        && grant.blocking.length === 0,
      )
      .slice()
      .sort((a, b) => {
        if (cedar.nextGrantId) {
          if (a.id === cedar.nextGrantId && b.id !== cedar.nextGrantId) {
            return -1;
          }
          if (b.id === cedar.nextGrantId && a.id !== cedar.nextGrantId) {
            return 1;
          }
        }
        const aEnd = parseIsoMillis(a.endsAt);
        const bEnd = parseIsoMillis(b.endsAt);
        if (aEnd !== bEnd) {
          return aEnd - bEnd;
        }
        return 0;
      });

    for (const grant of usableGrants) {
      options.push({
        program: "cedar_ember",
        grant,
        clearsLabel: formatClaudeClearsList(grant.clears),
      });
    }
  }

  if (
    data.juniperTide
    && data.juniperTide.eligible
    && data.juniperTide.arm === "reset"
    && data.juniperTide.available
  ) {
    options.push({
      program: "juniper_tide",
      status: data.juniperTide,
      clearsLabel: "5-hour session limit (still counts toward weekly limit)",
    });
  }

  return options;
}

export function formatClaudeClearsList(clears: string[]): string {
  if (clears.length === 0) {
    return "rate limits";
  }
  const mapped = clears.map((entry) => {
    const normalized = entry.trim().toLowerCase();
    switch (normalized) {
      case "five_hour":
      case "session":
        return "5-hour session";
      case "seven_day":
      case "weekly":
      case "weekly_all":
        return "weekly limit";
      case "seven_day_opus":
        return "weekly Opus";
      case "seven_day_sonnet":
        return "weekly Sonnet";
      default:
        return normalized.replace(/_/g, " ");
    }
  });
  return Array.from(new Set(mapped)).join(", ");
}

export function formatClaudeResetTimestamp(value: string | null | undefined, now = new Date()): string | undefined {
  return formatReset(value, now);
}

export function formatClaudeUsageReport(usage: ClaudeUsageResponse, now = new Date()): string {
  const limits = usage.limits ?? [];
  const lines: string[] = [];
  const session = limits.find((limit) => limit.kind === "session") ??
    windowAsLimit("session", usage.five_hour);
  const weekly = limits.find((limit) => limit.kind === "weekly_all") ??
    windowAsLimit("weekly_all", usage.seven_day);
  if (session) {
    lines.push(formatLimit("Current session", session, now));
  }
  if (weekly) {
    lines.push(formatLimit("Current week, all models", weekly, now));
  }

  for (const limit of limits.filter((entry) => entry.kind === "weekly_scoped")) {
    const model = limit.scope?.model?.display_name?.trim() || "Model-specific";
    const active = limit.is_active ? ", active" : "";
    lines.push(formatLimit(`Current week, ${model}${active}`, limit, now));
  }

  const extraUsage = usage.extra_usage;
  if (!extraUsage?.is_enabled) {
    lines.push("Extra usage credits: off.");
  } else {
    const used = formatMoney(extraUsage.used_credits, extraUsage.currency);
    const limit = formatMoney(extraUsage.monthly_limit, extraUsage.currency);
    lines.push(used && limit
      ? `Extra usage credits: ${used} used of ${limit}.`
      : "Extra usage credits: on.");
  }

  const cedarEmber = parseClaudeCedarEmberStatus(usage.cedar_ember);
  const juniperTide = parseClaudeJuniperTideStatus(usage.juniper_tide);
  const usableOptions = getUsableClaudeResetOptions({ cedarEmber, juniperTide });
  const usableCedar = usableOptions.filter(
    (option): option is Extract<ClaudeUsableResetOption, { program: "cedar_ember" }> =>
      option.program === "cedar_ember",
  );
  const usableJuniper = usableOptions.some((option) => option.program === "juniper_tide");

  if (usableCedar.length > 0) {
    const totalResetsLeft = usableCedar.reduce((sum, entry) => sum + entry.grant.resetsLeft, 0);
    const first = usableCedar[0];
    const expiry = formatReset(first.grant.endsAt, now);
    const detail = `${first.grant.label}, clears ${first.clearsLabel}${expiry ? `, expires ${expiry}` : ""}`;
    lines.push(`Banked limit resets usable now: ${totalResetsLeft} (${detail}).`);
  } else if (cedarEmber) {
    const heldGrants = cedarEmber.grants.filter((grant) => grant.resetsLeft > 0);
    if (heldGrants.length > 0) {
      const totalHeld = heldGrants.reduce((sum, grant) => sum + grant.resetsLeft, 0);
      const reasons: string[] = [];
      if (cedarEmber.cooldownUntil) {
        const until = formatReset(cedarEmber.cooldownUntil, now);
        reasons.push(until ? `cooldown until ${until}` : "on cooldown");
      }
      if (heldGrants.every((grant) => grant.paused)) {
        reasons.push("paused");
      } else if (heldGrants.some((grant) => grant.useRequiresLimit) && !cedarEmber.atLimit) {
        reasons.push("only usable after hitting a limit");
      }
      const suffix = reasons.length > 0 ? ` (${reasons.join(", ")})` : "";
      lines.push(`Banked limit resets: ${totalHeld} remaining${suffix}.`);
    }
  }

  if (usableJuniper) {
    lines.push("Weekly 5-hour session reset: available now.");
  } else if (juniperTide && juniperTide.eligible && juniperTide.arm === "reset" && juniperTide.nextAvailableAt) {
    const nextAt = formatReset(juniperTide.nextAvailableAt, now);
    if (nextAt) {
      lines.push(`Weekly 5-hour session reset: next available ${nextAt}.`);
    }
  }

  if (usableOptions.length > 0) {
    lines.push("Use /limit_reset claude to check or redeem a reset.");
  }

  return lines.length > 0 ? lines.join("\n") : "Claude returned no usage limits for this account.";
}

function windowAsLimit(kind: string, window: ClaudeUsageWindow | null | undefined): ClaudeUsageLimit | undefined {
  if (!window || typeof window.utilization !== "number") {
    return undefined;
  }
  return { kind, percent: window.utilization, resets_at: window.resets_at };
}

function formatLimit(label: string, limit: ClaudeUsageLimit, now: Date): string {
  const percent = clampPercent(limit.percent);
  const reset = formatReset(limit.resets_at, now);
  return `${label}: ${percent}% used${reset ? `, resets ${reset}` : ""}.`;
}

function clampPercent(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  return Math.round(Math.max(0, Math.min(100, value)));
}

function formatReset(value: string | null | undefined, now: Date): string | undefined {
  if (!value) {
    return undefined;
  }
  const reset = new Date(value);
  if (Number.isNaN(reset.getTime())) {
    return undefined;
  }
  const sameDate = reset.getFullYear() === now.getFullYear() &&
    reset.getMonth() === now.getMonth() &&
    reset.getDate() === now.getDate();
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const isTomorrow = reset.getFullYear() === tomorrow.getFullYear() &&
    reset.getMonth() === tomorrow.getMonth() &&
    reset.getDate() === tomorrow.getDate();
  const time = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(reset);
  if (sameDate) {
    return `today at ${time}`;
  }
  if (isTomorrow) {
    return `tomorrow at ${time}`;
  }
  const date = new Intl.DateTimeFormat("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(reset);
  return date;
}

function formatMoney(value: number | null | undefined, currency: string | null | undefined): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || !currency) {
    return undefined;
  }
  return new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(value);
}

function parseIsoMillis(value: string | null | undefined): number {
  if (!value) {
    return Number.POSITIVE_INFINITY;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim());
}
