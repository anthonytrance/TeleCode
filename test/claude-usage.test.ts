import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  claimClaudeLimitReset,
  fetchClaudeOrganizationUuid,
  fetchClaudeUsageData,
  fetchClaudeUsageReport,
  formatClaudeUsageReport,
  getUsableClaudeResetOptions,
  parseClaudeCedarEmberStatus,
  parseClaudeJuniperTideStatus,
} from "../src/providers/claude-usage.js";

describe("Claude OAuth usage", () => {
  it("formats session, weekly, scoped-model, reset, and credit statistics", () => {
    const report = formatClaudeUsageReport({
      limits: [
        { kind: "session", percent: 0, resets_at: null },
        { kind: "weekly_all", percent: 17, resets_at: "2026-07-14T01:00:00Z" },
        {
          kind: "weekly_scoped",
          percent: 30,
          resets_at: "2026-07-14T01:00:00Z",
          scope: { model: { display_name: "Fable" } },
          is_active: true,
        },
      ],
      extra_usage: { is_enabled: false },
    }, new Date("2026-07-13T18:00:00Z"));

    expect(report).toContain("Current session: 0% used.");
    expect(report).toContain("Current week, all models: 17% used");
    expect(report).toContain("Current week, Fable, active: 30% used");
    expect(report).toContain("Extra usage credits: off.");
  });

  it("reads credentials and returns the authenticated endpoint response without exposing the token", async () => {
    const configDir = mkdtempSync(path.join(tmpdir(), "telecode-claude-usage-"));
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { accessToken: "secret-token" },
    }), "utf8");
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer secret-token");
      return new Response(JSON.stringify({
        five_hour: { utilization: 12, resets_at: null },
        seven_day: { utilization: 34, resets_at: null },
        extra_usage: { is_enabled: false },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    try {
      const report = await fetchClaudeUsageReport({ configDir, fetchFn });
      expect(report).toContain("Current session: 12% used.");
      expect(report).toContain("Current week, all models: 34% used.");
      expect(report).not.toContain("secret-token");
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("queries at_wall and cedar_ember with claude-cli User-Agent and parses usable resets", async () => {
    const configDir = mkdtempSync(path.join(tmpdir(), "telecode-claude-usage-"));
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { accessToken: "secret-token" },
    }), "utf8");

    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.anthropic.com/api/oauth/usage?at_wall=1&cedar_ember=1");
      const headers = init?.headers as Record<string, string>;
      expect(headers["User-Agent"]).toBe("claude-cli/2.1.348 (external, cli)");
      expect(headers["anthropic-beta"]).toBe("oauth-2025-04-20");
      return new Response(JSON.stringify({
        five_hour: { utilization: 100, resets_at: "2026-12-18T14:00:00Z" },
        seven_day: { utilization: 49, resets_at: "2026-12-23T09:00:00Z" },
        extra_usage: { is_enabled: false },
        cedar_ember: {
          eligible: true,
          ineligible_reason: null,
          at_limit: true,
          exhausted: ["five_hour"],
          next_grant_id: "promo_primary",
          grants: [
            {
              id: "invalid grant id!!",
              label: "Bad",
              resets_total: 1,
              resets_left: 1,
              usable_now: true,
              use_requires_limit: false,
              paused: false,
              clears: ["five_hour"],
            },
            {
              id: "later_grant",
              label: "Later Reset",
              resets_total: 2,
              resets_left: 1,
              ends_at: "2027-01-10T00:00:00Z",
              clears: ["five_hour", "seven_day"],
              paused: false,
              usable_now: true,
              use_requires_limit: true,
              blocking: [],
            },
            {
              id: "promo_primary",
              label: "Full Reset",
              resets_total: 1,
              resets_left: 1,
              ends_at: "2027-02-01T00:00:00Z",
              clears: ["five_hour", "seven_day"],
              paused: false,
              usable_now: true,
              use_requires_limit: true,
              blocking: [],
            },
            {
              id: "paused_grant",
              label: "Paused Reset",
              resets_total: 1,
              resets_left: 1,
              clears: ["seven_day"],
              paused: true,
              usable_now: true,
              use_requires_limit: false,
              blocking: [],
            },
          ],
        },
        juniper_tide: {
          eligible: true,
          ineligible_reason: null,
          in_experiment: true,
          arm: "reset",
          available: true,
          next_available_at: null,
          weekly_resets_at: "2026-12-23T09:00:00Z",
          resets_per_week: 1,
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    try {
      const data = await fetchClaudeUsageData({
        configDir,
        fetchFn,
        claudeCliVersion: "2.1.348",
        now: new Date("2026-12-18T12:00:00Z"),
      });

      expect(data.cedarEmber?.grants.map((g) => g.id)).toEqual(["later_grant", "promo_primary", "paused_grant"]);
      const usable = getUsableClaudeResetOptions(data);
      expect(usable).toHaveLength(3);
      expect(usable[0]).toMatchObject({
        program: "cedar_ember",
        grant: { id: "promo_primary" },
        clearsLabel: "5-hour session, weekly limit",
      });
      expect(usable[1]).toMatchObject({
        program: "cedar_ember",
        grant: { id: "later_grant" },
      });
      expect(usable[2]).toMatchObject({
        program: "juniper_tide",
      });
      expect(data.report).toContain("Banked limit resets usable now: 2 (Full Reset");
      expect(data.report).toContain("Weekly 5-hour session reset: available now.");
      expect(data.report).toContain("/limit_reset claude");
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("excludes cedar_ember grants requiring limit when not at limit and excludes juniper control arm", () => {
    const cedarEmber = parseClaudeCedarEmberStatus({
      eligible: true,
      ineligible_reason: null,
      at_limit: false,
      grants: [
        {
          id: "needs_limit",
          label: "At-limit Reset",
          resets_total: 1,
          resets_left: 1,
          clears: ["five_hour"],
          paused: false,
          usable_now: true,
          use_requires_limit: true,
          blocking: [],
        },
        {
          id: "blocked_grant",
          label: "Blocked Reset",
          resets_total: 1,
          resets_left: 1,
          clears: ["five_hour"],
          paused: false,
          usable_now: true,
          use_requires_limit: false,
          blocking: ["cooldown"],
        },
      ],
    });
    const juniperTide = parseClaudeJuniperTideStatus({
      eligible: true,
      ineligible_reason: null,
      in_experiment: true,
      arm: "control",
      available: true,
      resets_per_week: 1,
    });

    expect(getUsableClaudeResetOptions({ cedarEmber, juniperTide })).toEqual([]);
  });

  it("looks up organization UUID and claims cedar_ember and juniper_tide resets safely", async () => {
    const configDir = mkdtempSync(path.join(tmpdir(), "telecode-claude-claim-"));
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { accessToken: "oauth-token" },
    }), "utf8");

    const orgUuid = "11111111-2222-3333-4444-555555555555";
    const calls: Array<{ url: string; method: string; body?: unknown; userAgent?: string }> = [];

    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      const urlStr = String(url);
      calls.push({
        url: urlStr,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        userAgent: headers["User-Agent"],
      });

      if (urlStr === "https://api.anthropic.com/api/oauth/profile") {
        return new Response(JSON.stringify({
          organization: { uuid: orgUuid, organization_type: "claude_pro" },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (urlStr === `https://api.anthropic.com/api/organizations/${orgUuid}/reset_rate_limits`) {
        const parsed = JSON.parse(String(init?.body ?? "{}"));
        if (parsed.program === "cedar_ember") {
          return new Response(JSON.stringify({
            result: "reset",
            resets_left: 0,
            cleared: ["five_hour", "seven_day"],
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({
          result: "reset",
          next_available_at: "2026-12-25T12:00:00Z",
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("Not found", { status: 404 });
    });

    try {
      const resolvedOrg = await fetchClaudeOrganizationUuid({
        configDir,
        fetchFn,
        claudeCliVersion: "2.1.348",
      });
      expect(resolvedOrg).toBe(orgUuid);

      const cedarResult = await claimClaudeLimitReset({
        configDir,
        fetchFn,
        claudeCliVersion: "2.1.348",
        target: {
          program: "cedar_ember",
          grantId: "promo_grant_1",
          requestId: "req-1234",
        },
      });
      expect(cedarResult).toMatchObject({
        program: "cedar_ember",
        status: "reset",
        resetsLeft: 0,
        cleared: ["five_hour", "seven_day"],
      });

      const juniperResult = await claimClaudeLimitReset({
        configDir,
        fetchFn,
        claudeCliVersion: "2.1.348",
        organizationUuid: orgUuid,
        target: { program: "juniper_tide" },
      });
      expect(juniperResult).toMatchObject({
        program: "juniper_tide",
        status: "reset",
        nextAvailableAt: "2026-12-25T12:00:00Z",
      });

      const postCalls = calls.filter((c) => c.method === "POST");
      expect(postCalls[0].body).toEqual({
        program: "cedar_ember",
        grant_id: "promo_grant_1",
        request_id: "req-1234",
      });
      expect(postCalls[1].body).toEqual({
        program: "juniper_tide",
      });
      expect(postCalls[0].userAgent).toBe("claude-cli/2.1.348 (external, cli)");
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("maps HTTP 429, HTTP 401, malformed responses, and network errors to safe non-reset outcomes", async () => {
    const configDir = mkdtempSync(path.join(tmpdir(), "telecode-claude-errors-"));
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { accessToken: "oauth-token" },
    }), "utf8");
    const orgUuid = "11111111-2222-3333-4444-555555555555";

    try {
      const rateLimited = await claimClaudeLimitReset({
        configDir,
        claudeCliVersion: "2.1.348",
        organizationUuid: orgUuid,
        target: { program: "juniper_tide" },
        fetchFn: vi.fn(async () => new Response("Too Many Requests", { status: 429 })),
      });
      expect(rateLimited.status).toBe("rate_limited");

      const authError = await claimClaudeLimitReset({
        configDir,
        claudeCliVersion: "2.1.348",
        organizationUuid: orgUuid,
        target: { program: "juniper_tide" },
        fetchFn: vi.fn(async () => new Response("Unauthorized", { status: 401 })),
      });
      expect(authError.status).toBe("auth_error");

      const unknownBody = await claimClaudeLimitReset({
        configDir,
        claudeCliVersion: "2.1.348",
        organizationUuid: orgUuid,
        target: { program: "juniper_tide" },
        fetchFn: vi.fn(async () => new Response(JSON.stringify({ result: "cooldown" }), { status: 200 })),
      });
      // juniper_tide settled set does not include "cooldown" -> treated as unknown
      expect(unknownBody.status).toBe("unknown");

      const networkError = await claimClaudeLimitReset({
        configDir,
        claudeCliVersion: "2.1.348",
        organizationUuid: orgUuid,
        target: { program: "cedar_ember", grantId: "grant_1", requestId: "req_1" },
        fetchFn: vi.fn(async () => {
          throw new Error("socket hang up");
        }),
      });
      expect(networkError.status).toBe("unknown");
      expect(networkError.detail).toContain("socket hang up");
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
