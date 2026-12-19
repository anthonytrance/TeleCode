import { randomBytes, randomUUID } from "node:crypto";

import {
  consumeCodexAppServerRateLimitResetCredit,
  readCodexAppServerRateLimits,
  type CodexRateLimitResetOutcome,
  type ConsumeCodexRateLimitResetCreditParams,
  type ConsumeCodexRateLimitResetCreditResponse,
} from "./app-server.js";
import type { TeleCodeConfig } from "./config.js";
import {
  claimClaudeLimitReset,
  fetchClaudeUsageData,
  formatClaudeClearsList,
  formatClaudeResetTimestamp,
  getUsableClaudeResetOptions,
  type ClaudeCedarEmberStatus,
  type ClaudeJuniperTideStatus,
  type ClaudeLimitResetClaimResult,
  type ClaudeLimitResetClaimTarget,
  type ClaudeUsageData,
} from "./providers/claude-usage.js";
import {
  getAvailableCodexResetCredits,
  getCodexRateLimitWindows,
  mergeLiveAppServerRateLimits,
  renderUsagePlain,
  type CodexUsageSnapshot,
} from "./usage.js";

export type LimitResetProvider = "codex" | "claude";

export type LimitResetCommandAction =
  | { kind: "inspect"; providers: LimitResetProvider[] }
  | { kind: "confirm"; selector?: string }
  | { kind: "cancel" }
  | { kind: "help" }
  | { kind: "invalid"; raw: string };

export type LimitResetActionSpec =
  | {
      provider: "codex";
      creditId?: string | null;
      title: string;
      expiresAt?: number | null;
      idempotencyKey: string;
    }
  | {
      provider: "claude";
      program: "cedar_ember";
      grantId: string;
      requestId: string;
      label: string;
      clearsLabel: string;
      endsAt: string | null;
      resetsLeft: number;
    }
  | {
      provider: "claude";
      program: "juniper_tide";
      clearsLabel: string;
      weeklyResetsAt: string | null;
    };

export interface PendingLimitResetOffer {
  id: string;
  contextKey: string;
  createdAt: number;
  expiresAt: number;
  buttonLabel: string;
  summaryLabel: string;
  spec: LimitResetActionSpec;
}

export interface LimitResetInspectResult {
  text: string;
  offers: PendingLimitResetOffer[];
}

export interface LimitResetExecuteResult {
  ok: boolean;
  status:
    | "completed"
    | "not_found"
    | "wrong_context"
    | "expired"
    | "busy"
    | "ambiguous"
    | "failed";
  text: string;
  provider?: LimitResetProvider;
  codexOutcome?: CodexRateLimitResetOutcome;
  claudeResult?: ClaudeLimitResetClaimResult;
}

export interface LimitResetDeps {
  readCodexRateLimits?: (config: TeleCodeConfig) => Promise<unknown>;
  consumeCodexResetCredit?: (
    config: TeleCodeConfig,
    params: ConsumeCodexRateLimitResetCreditParams,
  ) => Promise<ConsumeCodexRateLimitResetCreditResponse>;
  readClaudeUsageData?: (options: { configDir: string; claudeBin?: string; now?: Date }) => Promise<ClaudeUsageData>;
  claimClaudeReset?: (options: {
    configDir: string;
    claudeBin?: string;
    target: ClaudeLimitResetClaimTarget;
  }) => Promise<ClaudeLimitResetClaimResult>;
  resolveClaudeConfigDir?: (config: TeleCodeConfig) => string;
  now?: () => Date;
  offerTtlMs?: number;
  createId?: () => string;
  createUuid?: () => string;
}

export const LIMIT_RESET_OFFER_TTL_MS = 2 * 60 * 1000;

export const LIMIT_RESET_COMMAND_ALIASES = [
  "limit_reset",
  "limitreset",
  "reset_limit",
  "resetlimit",
  "limit-reset",
  "reset-limit",
] as const;

export function parseLimitResetArgument(
  rawArg: string,
  activeProvider: string,
): LimitResetCommandAction {
  const trimmed = rawArg.trim();
  const lower = trimmed.toLowerCase();

  if (!lower) {
    if (activeProvider === "codex") {
      return { kind: "inspect", providers: ["codex"] };
    }
    if (activeProvider === "claude") {
      return { kind: "inspect", providers: ["claude"] };
    }
    return { kind: "inspect", providers: ["codex", "claude"] };
  }

  if (lower === "help" || lower === "-h" || lower === "--help") {
    return { kind: "help" };
  }
  if (lower === "cancel" || lower === "abort" || lower === "no") {
    return { kind: "cancel" };
  }
  if (lower === "confirm" || lower.startsWith("confirm ")) {
    const selector = trimmed.slice("confirm".length).trim() || undefined;
    return { kind: "confirm", selector };
  }
  if (lower === "codex" || lower === "chatgpt" || lower === "openai") {
    return { kind: "inspect", providers: ["codex"] };
  }
  if (lower === "claude" || lower === "anthropic") {
    return { kind: "inspect", providers: ["claude"] };
  }
  if (lower === "all" || lower === "both" || lower === "status" || lower === "check") {
    return { kind: "inspect", providers: ["codex", "claude"] };
  }

  return { kind: "invalid", raw: trimmed };
}

export function renderLimitResetHelp(): string {
  return [
    "Limit reset commands:",
    "/limit_reset - check the active provider (or both Codex and Claude from other lanes)",
    "/limit_reset codex - check or redeem a Codex (ChatGPT) limit reset",
    "/limit_reset claude - check or redeem a Claude limit reset",
    "/limit_reset all - check both Codex and Claude limit resets",
    "/limit_reset confirm [choice] - confirm a pending reset offer within 2 minutes",
    "/limit_reset cancel - cancel any pending reset confirmation",
    "",
    "No reset is ever spent until you explicitly confirm via the button or /limit_reset confirm.",
  ].join("\n");
}

export class LimitResetCoordinator {
  private readonly pendingOffers = new Map<string, PendingLimitResetOffer>();
  private readonly inFlightProviders = new Set<LimitResetProvider>();
  private readonly offerTtlMs: number;
  private readonly nowFn: () => Date;
  private readonly createIdFn: () => string;
  private readonly createUuidFn: () => string;

  constructor(
    private readonly config: TeleCodeConfig,
    private readonly deps: LimitResetDeps = {},
  ) {
    this.offerTtlMs = deps.offerTtlMs ?? LIMIT_RESET_OFFER_TTL_MS;
    this.nowFn = deps.now ?? (() => new Date());
    this.createIdFn = deps.createId ?? (() => randomBytes(6).toString("hex"));
    this.createUuidFn = deps.createUuid ?? (() => randomUUID());
  }

  async inspect(
    contextKey: string,
    providers: LimitResetProvider[],
  ): Promise<LimitResetInspectResult> {
    const now = this.nowFn();
    this.pruneExpired(now.getTime());

    const uniqueProviders = Array.from(new Set(providers));
    const sections: string[] = [];
    const createdOffers: PendingLimitResetOffer[] = [];

    for (const provider of uniqueProviders) {
      this.clearContextProviderOffers(contextKey, provider);
      if (provider === "codex") {
        const result = await this.inspectCodex(contextKey, now);
        sections.push(result.text);
        createdOffers.push(...result.offers);
      } else {
        const result = await this.inspectClaude(contextKey, now);
        sections.push(result.text);
        createdOffers.push(...result.offers);
      }
    }

    if (createdOffers.length === 1) {
      sections.push(
        "Tap the confirmation button below or send /limit_reset confirm within 2 minutes to redeem. Send /limit_reset cancel to abort.",
      );
    } else if (createdOffers.length > 1) {
      const optionLines = [
        "Available confirmation options:",
        ...createdOffers.map((offer, index) => `Option ${index + 1}: ${offer.summaryLabel}`),
        "Tap a confirmation button below or send /limit_reset confirm 1 (or 2, codex, claude) within 2 minutes. Send /limit_reset cancel to abort.",
      ];
      sections.push(optionLines.join("\n"));
    } else if (uniqueProviders.length === 1) {
      const other = uniqueProviders[0] === "codex" ? "claude" : "codex";
      sections.push(`Tip: use /limit_reset ${other} or /limit_reset all to check the other provider.`);
    }

    return {
      text: sections.join("\n\n"),
      offers: createdOffers,
    };
  }

  listPendingOffers(contextKey: string): PendingLimitResetOffer[] {
    const nowMs = this.nowFn().getTime();
    this.pruneExpired(nowMs);
    return Array.from(this.pendingOffers.values())
      .filter((offer) => offer.contextKey === contextKey)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  cancelOffers(contextKey: string, offerId?: string): { cancelled: number; wrongContext: boolean } {
    const nowMs = this.nowFn().getTime();
    this.pruneExpired(nowMs);

    if (offerId) {
      const offer = this.pendingOffers.get(offerId);
      if (!offer) {
        return { cancelled: 0, wrongContext: false };
      }
      if (offer.contextKey !== contextKey) {
        return { cancelled: 0, wrongContext: true };
      }
      this.pendingOffers.delete(offerId);
      return { cancelled: 1, wrongContext: false };
    }

    let cancelled = 0;
    for (const [id, offer] of this.pendingOffers.entries()) {
      if (offer.contextKey === contextKey) {
        this.pendingOffers.delete(id);
        cancelled += 1;
      }
    }
    return { cancelled, wrongContext: false };
  }

  async confirmByText(
    contextKey: string,
    selector?: string,
  ): Promise<LimitResetExecuteResult> {
    const offers = this.listPendingOffers(contextKey);
    if (offers.length === 0) {
      return {
        ok: false,
        status: "not_found",
        text: "No pending limit reset confirmation found. Run /limit_reset first to inspect available resets.",
      };
    }

    let selected: PendingLimitResetOffer | undefined;
    if (!selector) {
      if (offers.length === 1) {
        selected = offers[0];
      } else {
        const list = offers
          .map((offer, index) => `${index + 1}. ${offer.summaryLabel}`)
          .join("\n");
        return {
          ok: false,
          status: "ambiguous",
          text: [
            "More than one reset option is pending. Choose one with /limit_reset confirm <number or provider>:",
            list,
          ].join("\n"),
        };
      }
    } else {
      const normalized = selector.trim().toLowerCase();
      const indexMatch = /^\d+$/.test(normalized) ? Number(normalized) : NaN;
      if (Number.isInteger(indexMatch) && indexMatch >= 1 && indexMatch <= offers.length) {
        selected = offers[indexMatch - 1];
      } else {
        const matches = offers.filter((offer) => matchesOfferSelector(offer, normalized));
        if (matches.length === 1) {
          selected = matches[0];
        } else if (matches.length > 1) {
          const list = matches
            .map((offer) => `${offers.indexOf(offer) + 1}. ${offer.summaryLabel}`)
            .join("\n");
          return {
            ok: false,
            status: "ambiguous",
            text: [
              `Selector "${selector}" matched multiple pending resets. Pick one by number:`,
              list,
            ].join("\n"),
          };
        } else {
          const list = offers
            .map((offer, index) => `${index + 1}. ${offer.summaryLabel}`)
            .join("\n");
          return {
            ok: false,
            status: "not_found",
            text: [
              `No pending reset matched "${selector}". Pending options:`,
              list,
            ].join("\n"),
          };
        }
      }
    }

    return await this.confirmOffer(selected.id, contextKey);
  }

  async confirmOffer(
    offerId: string,
    contextKey: string,
  ): Promise<LimitResetExecuteResult> {
    const nowMs = this.nowFn().getTime();
    const offer = this.pendingOffers.get(offerId);
    if (!offer) {
      return {
        ok: false,
        status: "not_found",
        text: "This limit reset confirmation is no longer active. Run /limit_reset to check fresh availability.",
      };
    }
    if (offer.contextKey !== contextKey) {
      return {
        ok: false,
        status: "wrong_context",
        text: "This limit reset confirmation belongs to a different chat context.",
      };
    }
    if (nowMs > offer.expiresAt) {
      this.pendingOffers.delete(offerId);
      return {
        ok: false,
        status: "expired",
        text: "This limit reset confirmation expired after 2 minutes. Run /limit_reset again for a fresh check.",
      };
    }

    const provider = offer.spec.provider;
    if (this.inFlightProviders.has(provider)) {
      return {
        ok: false,
        status: "busy",
        provider,
        text: `A ${provider === "codex" ? "Codex" : "Claude"} limit reset request is already running. Wait for it to finish.`,
      };
    }

    // Consume the single-use offer immediately before issuing any network/RPC call.
    this.pendingOffers.delete(offerId);
    this.inFlightProviders.add(provider);

    try {
      if (offer.spec.provider === "codex") {
        return await this.executeCodexReset(offer.spec);
      }
      return await this.executeClaudeReset(offer.spec);
    } finally {
      this.inFlightProviders.delete(provider);
    }
  }

  private async inspectCodex(
    contextKey: string,
    now: Date,
  ): Promise<{ text: string; offers: PendingLimitResetOffer[] }> {
    const readLimits = this.deps.readCodexRateLimits
      ?? ((cfg: TeleCodeConfig) => readCodexAppServerRateLimits(cfg));

    let snapshot: CodexUsageSnapshot | null = null;
    try {
      const liveResponse = await readLimits(this.config);
      snapshot = mergeLiveAppServerRateLimits(null, liveResponse);
    } catch (error) {
      return {
        text: [
          "Codex (ChatGPT) limit resets:",
          `Could not fetch live Codex rate limits: ${formatErrorMessage(error)}`,
          "Live verification is required before offering a reset.",
        ].join("\n"),
        offers: [],
      };
    }

    if (!snapshot) {
      return {
        text: [
          "Codex (ChatGPT) limit resets:",
          "OpenAI did not return live rate limit data, so no reset can be offered right now.",
        ].join("\n"),
        offers: [],
      };
    }

    const lines = ["Codex (ChatGPT) limit resets:"];
    const { fiveHour, weekly } = getCodexRateLimitWindows(snapshot);
    lines.push(
      fiveHour
        ? formatCodexWindowLine("5-hour limit", fiveHour)
        : "5-hour limit: not reported.",
    );
    lines.push(
      weekly
        ? formatCodexWindowLine("Weekly limit", weekly)
        : "Weekly limit: not reported.",
    );

    const creditSummary = getAvailableCodexResetCredits(snapshot);
    if (creditSummary.availableCount <= 0) {
      lines.push("Available resets: 0. No Codex limit reset credits are available right now.");
      return { text: lines.join("\n"), offers: [] };
    }

    const nextCredit = creditSummary.nextCredit;
    const title = nextCredit?.title?.trim() || "Full reset (Weekly + 5 hr)";
    lines.push(`Available resets: ${creditSummary.availableCount}.`);
    lines.push(
      creditSummary.earliestExpiry !== undefined
        ? `Next reset credit: ${title}, expires ${formatEpochSeconds(creditSummary.earliestExpiry)}.`
        : `Next reset credit: ${title}.`,
    );
    if (nextCredit?.description?.trim()) {
      lines.push(nextCredit.description.trim());
    }
    lines.push(
      "Warning: redeeming a Codex full reset clears both your 5-hour and weekly limits and moves your weekly reset date to 7 days from now.",
    );
    if (
      typeof weekly?.used_percent === "number"
      && weekly.used_percent < 100
      && snapshot.ordinaryUsageAllowed !== false
    ) {
      const remaining = Math.max(0, 100 - weekly.used_percent).toFixed(1);
      lines.push(
        `Note: your weekly limit is at ${weekly.used_percent.toFixed(1)}% used (${remaining}% left). Only redeem now if you want to spend this credit early.`,
      );
    }

    const offer = this.registerOffer({
      contextKey,
      nowMs: now.getTime(),
      buttonLabel: truncateButtonLabel(`Confirm Codex: ${title}`),
      summaryLabel: `Codex ${title}`,
      spec: {
        provider: "codex",
        creditId: nextCredit?.id ?? null,
        title,
        expiresAt: nextCredit?.expiresAt ?? null,
        idempotencyKey: this.createUuidFn(),
      },
    });

    return {
      text: lines.join("\n"),
      offers: [offer],
    };
  }

  private async inspectClaude(
    contextKey: string,
    now: Date,
  ): Promise<{ text: string; offers: PendingLimitResetOffer[] }> {
    const configDir = this.resolveClaudeDir();
    const readUsage = this.deps.readClaudeUsageData
      ?? ((opts: { configDir: string; claudeBin?: string; now?: Date }) => fetchClaudeUsageData(opts));

    let data: ClaudeUsageData;
    try {
      data = await readUsage({
        configDir,
        claudeBin: this.config.claudeBin,
        now,
      });
    } catch (error) {
      return {
        text: [
          "Claude limit resets:",
          `Could not fetch live Claude usage and reset status: ${formatErrorMessage(error)}`,
          "Live verification is required before offering a reset.",
        ].join("\n"),
        offers: [],
      };
    }

    const lines = ["Claude limit resets:"];
    const sessionLine = formatClaudeWindowFromUsage("Current session", data.usage.limits?.find((l) => l.kind === "session"), data.usage.five_hour, now);
    const weeklyLine = formatClaudeWindowFromUsage("Current week, all models", data.usage.limits?.find((l) => l.kind === "weekly_all"), data.usage.seven_day, now);
    if (sessionLine) {
      lines.push(sessionLine);
    }
    if (weeklyLine) {
      lines.push(weeklyLine);
    }

    const usableOptions = getUsableClaudeResetOptions({
      cedarEmber: data.cedarEmber,
      juniperTide: data.juniperTide,
    });
    const offers: PendingLimitResetOffer[] = [];

    const hasUsableCedar = usableOptions.some((option) => option.program === "cedar_ember");
    const hasUsableJuniper = usableOptions.some((option) => option.program === "juniper_tide");

    for (const option of usableOptions) {
      if (option.program === "cedar_ember") {
        const grant = option.grant;
        const expiry = formatClaudeResetTimestamp(grant.endsAt, now);
        lines.push(
          `Banked reset usable now: ${grant.label} (${grant.resetsLeft} of ${grant.resetsTotal} left, clears ${option.clearsLabel}${expiry ? `, expires ${expiry}` : ""}).`,
        );
        offers.push(this.registerOffer({
          contextKey,
          nowMs: now.getTime(),
          buttonLabel: truncateButtonLabel(`Confirm Claude: ${grant.label}`),
          summaryLabel: `Claude banked reset (${grant.label}, clears ${option.clearsLabel})`,
          spec: {
            provider: "claude",
            program: "cedar_ember",
            grantId: grant.id,
            requestId: this.createUuidFn(),
            label: grant.label,
            clearsLabel: option.clearsLabel,
            endsAt: grant.endsAt,
            resetsLeft: grant.resetsLeft,
          },
        }));
      } else {
        const perWeek = option.status.resetsPerWeek > 0
          ? `${option.status.resetsPerWeek} per week`
          : "weekly allowance";
        lines.push(`Weekly 5-hour session reset: available now (${perWeek}).`);
        lines.push("Note: this resets your 5-hour session window only. Usage after resetting still counts toward your weekly limit.");
        offers.push(this.registerOffer({
          contextKey,
          nowMs: now.getTime(),
          buttonLabel: "Confirm Claude 5-hour reset",
          summaryLabel: "Claude weekly 5-hour session reset",
          spec: {
            provider: "claude",
            program: "juniper_tide",
            clearsLabel: option.clearsLabel,
            weeklyResetsAt: option.status.weeklyResetsAt,
          },
        }));
      }
    }

    if (!hasUsableCedar) {
      lines.push(describeUnavailableCedarEmber(data.cedarEmber, now));
    }
    if (!hasUsableJuniper) {
      lines.push(describeUnavailableJuniperTide(data.juniperTide, now));
    }

    return {
      text: lines.join("\n"),
      offers,
    };
  }

  private async executeCodexReset(
    spec: Extract<LimitResetActionSpec, { provider: "codex" }>,
  ): Promise<LimitResetExecuteResult> {
    const consume = this.deps.consumeCodexResetCredit
      ?? ((cfg: TeleCodeConfig, params: ConsumeCodexRateLimitResetCreditParams) =>
        consumeCodexAppServerRateLimitResetCredit(cfg, params));

    let response: ConsumeCodexRateLimitResetCreditResponse;
    try {
      response = await consume(this.config, {
        idempotencyKey: spec.idempotencyKey,
        ...(spec.creditId ? { creditId: spec.creditId } : {}),
      });
    } catch (error) {
      return {
        ok: false,
        status: "failed",
        provider: "codex",
        text: [
          `Codex limit reset failed: ${formatErrorMessage(error)}`,
          "Because the request outcome is uncertain, run /usage before trying again.",
        ].join("\n"),
      };
    }

    const { outcome } = response;
    if (outcome === "reset") {
      const lines = ["Codex limit reset succeeded. Your 5-hour and weekly limits have been reset."];
      try {
        const readLimits = this.deps.readCodexRateLimits
          ?? ((cfg: TeleCodeConfig) => readCodexAppServerRateLimits(cfg));
        const liveResponse = await readLimits(this.config);
        const refreshed = mergeLiveAppServerRateLimits(null, liveResponse);
        if (refreshed) {
          lines.push("", renderUsagePlain(refreshed));
        }
      } catch (error) {
        lines.push("", `Could not refresh updated Codex usage right away: ${formatErrorMessage(error)}. Run /usage in a moment to verify.`);
      }
      return {
        ok: true,
        status: "completed",
        provider: "codex",
        codexOutcome: outcome,
        text: lines.join("\n"),
      };
    }

    const outcomeText = outcome === "nothingToReset"
      ? "No Codex reset was spent: OpenAI reported there is nothing to reset right now."
      : outcome === "noCredit"
        ? "No Codex reset was applied: OpenAI reported no available reset credit."
        : "OpenAI reported that this Codex reset credit was already redeemed. Run /usage to check your current limits.";

    return {
      ok: false,
      status: "completed",
      provider: "codex",
      codexOutcome: outcome,
      text: outcomeText,
    };
  }

  private async executeClaudeReset(
    spec: Extract<LimitResetActionSpec, { provider: "claude" }>,
  ): Promise<LimitResetExecuteResult> {
    const configDir = this.resolveClaudeDir();
    const claim = this.deps.claimClaudeReset
      ?? ((opts: { configDir: string; claudeBin?: string; target: ClaudeLimitResetClaimTarget }) =>
        claimClaudeLimitReset(opts));

    const target: ClaudeLimitResetClaimTarget = spec.program === "cedar_ember"
      ? {
          program: "cedar_ember",
          grantId: spec.grantId,
          requestId: spec.requestId,
        }
      : {
          program: "juniper_tide",
        };

    let result: ClaudeLimitResetClaimResult;
    try {
      result = await claim({
        configDir,
        claudeBin: this.config.claudeBin,
        target,
      });
    } catch (error) {
      return {
        ok: false,
        status: "failed",
        provider: "claude",
        text: [
          `Claude limit reset failed: ${formatErrorMessage(error)}`,
          "Run /usage before trying again.",
        ].join("\n"),
      };
    }

    const now = this.nowFn();
    if (result.status === "reset") {
      const lines: string[] = [];
      const programTitle = spec.program === "cedar_ember"
        ? `Claude banked limit reset (${spec.label})`
        : "Claude weekly 5-hour session reset";
      lines.push(`${programTitle} succeeded.`);
      if (result.cleared && result.cleared.length > 0) {
        lines.push(`Cleared: ${formatClaudeClearsList(result.cleared)}.`);
      }
      if (typeof result.resetsLeft === "number") {
        lines.push(`Resets remaining on this grant: ${result.resetsLeft}.`);
      }
      if (result.nextAvailableAt) {
        const formatted = formatClaudeResetTimestamp(result.nextAvailableAt, now);
        if (formatted) {
          lines.push(`Next reset available: ${formatted}.`);
        }
      }

      try {
        const readUsage = this.deps.readClaudeUsageData
          ?? ((opts: { configDir: string; claudeBin?: string; now?: Date }) => fetchClaudeUsageData(opts));
        const refreshed = await readUsage({
          configDir,
          claudeBin: this.config.claudeBin,
          now: this.nowFn(),
        });
        lines.push("", "Updated Claude usage:", refreshed.report);
      } catch (error) {
        lines.push("", `Could not refresh updated Claude usage right away: ${formatErrorMessage(error)}. Run /usage in a moment to verify.`);
      }

      return {
        ok: true,
        status: "completed",
        provider: "claude",
        claudeResult: result,
        text: lines.join("\n"),
      };
    }

    return {
      ok: false,
      status: result.status === "unknown" ? "failed" : "completed",
      provider: "claude",
      claudeResult: result,
      text: formatClaudeNonResetOutcome(result, now),
    };
  }

  private resolveClaudeDir(): string {
    if (this.deps.resolveClaudeConfigDir) {
      return this.deps.resolveClaudeConfigDir(this.config);
    }
    return this.config.claudeConfigDir;
  }

  private registerOffer(input: {
    contextKey: string;
    nowMs: number;
    buttonLabel: string;
    summaryLabel: string;
    spec: LimitResetActionSpec;
  }): PendingLimitResetOffer {
    const id = this.createIdFn();
    const offer: PendingLimitResetOffer = {
      id,
      contextKey: input.contextKey,
      createdAt: input.nowMs,
      expiresAt: input.nowMs + this.offerTtlMs,
      buttonLabel: input.buttonLabel,
      summaryLabel: input.summaryLabel,
      spec: input.spec,
    };
    this.pendingOffers.set(id, offer);
    return offer;
  }

  private clearContextProviderOffers(contextKey: string, provider: LimitResetProvider): void {
    for (const [id, offer] of this.pendingOffers.entries()) {
      if (offer.contextKey === contextKey && offer.spec.provider === provider) {
        this.pendingOffers.delete(id);
      }
    }
  }

  private pruneExpired(nowMs: number): void {
    for (const [id, offer] of this.pendingOffers.entries()) {
      if (nowMs > offer.expiresAt) {
        this.pendingOffers.delete(id);
      }
    }
  }
}

function matchesOfferSelector(offer: PendingLimitResetOffer, selector: string): boolean {
  if (selector === offer.id.toLowerCase()) {
    return true;
  }
  if (selector === "codex" || selector === "chatgpt" || selector === "openai") {
    return offer.spec.provider === "codex";
  }
  if (selector === "claude" || selector === "anthropic") {
    return offer.spec.provider === "claude";
  }
  if (selector === "banked" || selector === "grant" || selector === "cedar" || selector === "cedar_ember") {
    return offer.spec.provider === "claude" && offer.spec.program === "cedar_ember";
  }
  if (selector === "session" || selector === "5h" || selector === "5-hour" || selector === "juniper" || selector === "juniper_tide") {
    return offer.spec.provider === "claude" && offer.spec.program === "juniper_tide";
  }
  if (offer.spec.provider === "claude" && offer.spec.program === "cedar_ember") {
    return offer.spec.grantId.toLowerCase() === selector
      || offer.spec.label.toLowerCase().includes(selector);
  }
  return offer.summaryLabel.toLowerCase().includes(selector);
}

function describeUnavailableCedarEmber(status: ClaudeCedarEmberStatus | null, now: Date): string {
  if (!status) {
    return "Banked resets (cedar_ember): not reported by Anthropic.";
  }
  const heldGrants = status.grants.filter((grant) => grant.resetsLeft > 0);
  if (heldGrants.length > 0) {
    const totalLeft = heldGrants.reduce((sum, grant) => sum + grant.resetsLeft, 0);
    const reasons: string[] = [];
    if (!status.eligible && status.ineligibleReason) {
      reasons.push(humanizeClaudeReason(status.ineligibleReason));
    }
    if (status.cooldownUntil) {
      const until = formatClaudeResetTimestamp(status.cooldownUntil, now);
      reasons.push(until ? `cooldown until ${until}` : "on cooldown");
    }
    if (heldGrants.every((grant) => grant.paused)) {
      reasons.push("paused");
    }
    if (heldGrants.some((grant) => grant.useRequiresLimit) && !status.atLimit) {
      reasons.push("only usable after hitting a limit");
    }
    const blocking = Array.from(new Set(heldGrants.flatMap((grant) => grant.blocking)));
    if (blocking.length > 0) {
      reasons.push(blocking.map(humanizeClaudeReason).join(", "));
    }
    const labels = heldGrants.map((grant) => `${grant.label} (${grant.resetsLeft} left)`).join(", ");
    const reasonText = reasons.length > 0 ? reasons.join("; ") : "not currently usable";
    return `Banked resets (cedar_ember): ${totalLeft} remaining (${labels}), cannot redeem right now (${reasonText}).`;
  }

  if (status.ineligibleReason) {
    return `Banked resets (cedar_ember): none available (${humanizeClaudeReason(status.ineligibleReason)}).`;
  }
  return "Banked resets (cedar_ember): none available right now.";
}

function describeUnavailableJuniperTide(status: ClaudeJuniperTideStatus | null, now: Date): string {
  if (!status) {
    return "Weekly 5-hour session reset (juniper_tide): not reported by Anthropic.";
  }
  if (status.eligible && status.arm === "reset" && !status.available) {
    const nextAt = formatClaudeResetTimestamp(status.nextAvailableAt, now);
    return nextAt
      ? `Weekly 5-hour session reset (juniper_tide): already used, next available ${nextAt}.`
      : "Weekly 5-hour session reset (juniper_tide): not available right now.";
  }
  if (status.arm && status.arm !== "reset") {
    return `Weekly 5-hour session reset (juniper_tide): not enabled on this account (${status.arm} arm).`;
  }
  if (status.ineligibleReason) {
    return `Weekly 5-hour session reset (juniper_tide): not eligible (${humanizeClaudeReason(status.ineligibleReason)}).`;
  }
  return "Weekly 5-hour session reset (juniper_tide): not available right now.";
}

function formatClaudeNonResetOutcome(result: ClaudeLimitResetClaimResult, now: Date): string {
  switch (result.status) {
    case "already_used": {
      const nextAt = formatClaudeResetTimestamp(result.nextAvailableAt, now);
      return nextAt
        ? `Claude reported this reset was already used. Next available: ${nextAt}.`
        : "Claude reported this reset was already used. Run /usage to check your limits.";
    }
    case "not_limited":
      return "No Claude reset was spent: Anthropic reported you are not currently at the required usage limit.";
    case "cooldown": {
      const until = formatClaudeResetTimestamp(result.cooldownUntil, now);
      return until
        ? `No Claude reset was spent: Anthropic reported a reset cooldown until ${until}.`
        : "No Claude reset was spent: Anthropic reported a reset cooldown is active.";
    }
    case "ineligible":
      return `No Claude reset was spent: Anthropic reported this account is not eligible${result.reason ? ` (${humanizeClaudeReason(result.reason)})` : ""}.`;
    case "unavailable":
      return `No Claude reset was spent: Anthropic reported no reset is currently available${result.reason ? ` (${humanizeClaudeReason(result.reason)})` : ""}.`;
    case "rate_limited":
      return result.detail || "Anthropic rate-limited the reset request (HTTP 429). Wait briefly and check /usage before retrying.";
    case "auth_error":
      return result.detail || "Claude authentication expired. Run /claude_login and try again.";
    case "unknown":
    default:
      return [
        `Claude limit reset returned an uncertain result${result.detail ? ` (${result.detail})` : ""}.`,
        "Do not assume nothing was spent. Run /usage to check your limits before trying again.",
      ].join("\n");
  }
}

function humanizeClaudeReason(reason: string): string {
  switch (reason.trim().toLowerCase()) {
    case "no_grant":
      return "no banked grant on account";
    case "extra_usage":
      return "extra usage is enabled on this account";
    case "surface":
      return "client surface rejected by Anthropic";
    case "not_at_limit":
    case "not_limited":
      return "account is not at a usage limit yet";
    case "cooldown":
      return "cooldown active";
    case "paused":
      return "grant is paused";
    case "control":
      return "account is in the control group";
    default:
      return reason.replace(/_/g, " ");
  }
}

function formatCodexWindowLine(
  label: string,
  window: { used_percent?: number; resets_at?: number },
): string {
  const percent = typeof window.used_percent === "number"
    ? `${window.used_percent.toFixed(1)}% used`
    : "percentage not reported";
  const reset = typeof window.resets_at === "number"
    ? `, resets ${formatEpochSeconds(window.resets_at)}`
    : "";
  return `${label}: ${percent}${reset}.`;
}

function formatClaudeWindowFromUsage(
  label: string,
  limit: { percent?: number; resets_at?: string | null } | undefined,
  window: { utilization?: number; resets_at?: string | null } | null | undefined,
  now: Date,
): string | undefined {
  const percent = typeof limit?.percent === "number"
    ? limit.percent
    : typeof window?.utilization === "number"
      ? window.utilization
      : undefined;
  if (percent === undefined || !Number.isFinite(percent)) {
    return undefined;
  }
  const resetsAt = limit?.resets_at ?? window?.resets_at;
  const reset = formatClaudeResetTimestamp(resetsAt, now);
  const rounded = Math.round(Math.max(0, Math.min(100, percent)));
  return `${label}: ${rounded}% used${reset ? `, resets ${reset}` : ""}.`;
}

function formatEpochSeconds(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString();
}

function truncateButtonLabel(label: string, maxLength = 42): string {
  const cleaned = label.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return `${cleaned.slice(0, maxLength - 3).trimEnd()}...`;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return String(error);
}
