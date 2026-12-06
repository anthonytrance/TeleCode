import { describe, expect, it } from "vitest";
import { formatAntigravityQuota, resolveAntigravityChoice } from "../src/providers/antigravity-controls.js";

describe("Antigravity model aliases", () => {
  const choices = [
    { value: "gemini-4-neon", name: "Gemini 4 Neon" },
    { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
  ];
  it("resolves offered families, names, full IDs and one-based indices", () => {
    for (const alias of ["NeOn", "gemini-4-neon", "Gemini 4 Neon", "4-neon", "1"]) {
      expect(resolveAntigravityChoice(alias, choices, true)).toBe("gemini-4-neon");
    }
    expect(resolveAntigravityChoice("carbon", choices, true)).toBe("gemini-4-carbon");
    expect(resolveAntigravityChoice("hydrogen", choices, true)).toBe("gemini-4-hydrogen");
  });
  it("does not invent models or choose ambiguous aliases", () => {
    for (const alias of ["argon", "ne", "0", "4", "-1", ""]) expect(resolveAntigravityChoice(alias, choices, true)).toBeUndefined();
    expect(resolveAntigravityChoice("neon", [...choices, { value: "gemini-5-neon" }], true)).toBeUndefined();
    expect(resolveAntigravityChoice("high", [{ value: "low" }])).toBeUndefined();
    expect(resolveAntigravityChoice("xhigh", [{ value: "extra" }])).toBe("extra");
    expect(resolveAntigravityChoice("extra", [{ value: "extra-high" }])).toBe("extra-high");
  });
});

describe("Antigravity subscription quota", () => {
  it("reads Gemini windows and converts reset times without advertising third-party quota", () => {
    const report = formatAntigravityQuota([
      "\u001b[32mGemini Models\tWeekly Limit Remaining\t87.5%\t2026-12-07T08:28:11Z\u001b[0m",
      "Gemini Models\tFive Hour Limit Remaining\t50%\t2026-11-30T13:28:11Z",
      "Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
    ].join("\n"), "Europe/Brussels");
    expect(report).toContain("weekly limit: 87.5% remaining");
    expect(report).toContain("five-hour limit: 50% remaining");
    expect(report).toContain("09:28");
    expect(report).toContain("14:28");
    expect(report).not.toContain("1970");
    expect(report).not.toContain("100% remaining");
  });
  it("does not present placeholder reset dates or invalid percentages as real allowance", () => {
    const report = formatAntigravityQuota("Gemini Models\tWeekly Limit Remaining\t0%\t1970-01-01T00:00:00Z");
    expect(report).toContain("0% remaining, reset time not reported");
    for (const output of ["session tokens: 42", "Gemini Models\tWeekly Limit Remaining\t101%\tinvalid", "Claude and GPT models\tWeekly Limit Remaining\t100%\tinvalid"]) {
      expect(() => formatAntigravityQuota(output)).toThrow("no readable Gemini quota");
    }
  });
});
