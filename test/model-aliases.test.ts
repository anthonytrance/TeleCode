import { describe, expect, it } from "vitest";

import { resolveModelSlug } from "../src/bot.js";

const models = [
  { slug: "gpt-6.3-astra", displayName: "GPT-6.3-Astra" },
  { slug: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
  { slug: "gpt-6.2-astra", displayName: "GPT-6.2-Astra" },
  { slug: "gpt-6.1-terra", displayName: "GPT-6.1 Terra" },
  { slug: "gpt-6.1-sol", displayName: "GPT-6.1-Sol" },
  { slug: "gpt-6-astra", displayName: "GPT-6-Astra" },
  { slug: "gpt-6-sol", displayName: "GPT-6-Sol" },
  { slug: "gpt-6-luna", displayName: "GPT-6-Luna" },
  { slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol" },
  { slug: "gpt-5.6-terra", displayName: "GPT-5.6-Terra" },
  { slug: "gpt-5.6-luna", displayName: "GPT-5.6-Luna" },
];

describe("native model aliases", () => {
  it.each(["sol", "codexsol", "61sol", "codex61sol", "gpt-6.1-sol"])("maps %s to GPT-6.1 Sol", (alias) => {
    expect(resolveModelSlug(alias, models)).toBe("gpt-6.1-sol");
  });

  it.each(["62sol", "codex62sol", "gpt-6.2-sol"])("maps %s to GPT-6.2 Sol", (alias) => {
    expect(resolveModelSlug(alias, models)).toBe("gpt-6.2-sol");
  });

  it.each(["astra", "codexastra", "63astra", "codex63astra", "gpt-6.3-astra"])("maps %s to GPT-6.3 Astra", (alias) => {
    expect(resolveModelSlug(alias, models)).toBe("gpt-6.3-astra");
  });

  it.each(["62astra", "codex62astra", "gpt-6.2-astra"])("keeps explicit GPT-6.2 Astra aliases on GPT-6.2 Astra", (alias) => {
    expect(resolveModelSlug(alias, models)).toBe("gpt-6.2-astra");
  });

  it.each(["terra", "tera", "codexterra", "codextera", "61terra", "61tera", "codex61terra", "codex61tera", "gpt-6.1-terra"])("maps %s to GPT-6.1 Terra", (alias) => {
    expect(resolveModelSlug(alias, models)).toBe("gpt-6.1-terra");
  });

  it.each(["6astra", "codex6astra"])("keeps explicit GPT-6 Astra aliases on GPT-6 Astra", (alias) => {
    expect(resolveModelSlug(alias, models)).toBe("gpt-6-astra");
  });

  it("does not claim aliases are available when their target is absent", () => {
    const olderModels = models.filter((model) => !/^gpt-6\.[123]-/.test(model.slug));
    for (const alias of ["codexsol", "codexastra", "codexterra", "62sol", "62astra", "63astra", "61terra"]) {
      expect(resolveModelSlug(alias, olderModels)).toBeNull();
    }
  });

  it.each(["6sol", "codex6sol"])("keeps explicit GPT-6 Sol aliases on GPT-6 Sol", (alias) => {
    expect(resolveModelSlug(alias, models)).toBe("gpt-6-sol");
  });

  it.each(["luna", "codexluna", "6luna", "codex6luna"])("maps %s to GPT-6 Luna", (alias) => {
    expect(resolveModelSlug(alias, models)).toBe("gpt-6-luna");
  });

  it("keeps explicitly versioned 5.6 aliases on the 5.6 models", () => {
    expect(resolveModelSlug("codex56sol", models)).toBe("gpt-5.6-sol");
    expect(resolveModelSlug("codex56luna", models)).toBe("gpt-5.6-luna");
    expect(resolveModelSlug("codex56terra", models)).toBe("gpt-5.6-terra");
    expect(resolveModelSlug("codex56tera", models)).toBe("gpt-5.6-terra");
  });
});
