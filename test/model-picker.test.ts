import { describe, expect, it, vi } from "vitest";
import { ModelPicker } from "../src/model-picker.js";

describe("numbered model catalogues", () => {
  it("keeps the displayed order and isolates chats, providers and sessions", () => {
    const picker = new ModelPicker(), values = ["sol", "astra", "terra"];
    picker.show("whatsapp", "codex:one", values);
    values.reverse();
    expect(picker.resolveNumber("whatsapp", "codex:one", "3")).toBe("terra");
    expect(() => picker.resolveNumber("telegram", "codex:one", "3")).toThrow("Run /model");
    expect(() => picker.resolveNumber("whatsapp", "claude:one", "3")).toThrow("Run /model");
    expect(() => picker.resolveNumber("whatsapp", "codex:two", "3")).toThrow("Run /model");
    expect(picker.resolveNumber("whatsapp", "codex:one", "sol")).toBeUndefined();
    for (const raw of ["0", "4", "9999999999999999999999"]) {
      expect(() => picker.resolveNumber("whatsapp", "codex:one", raw)).toThrow("1 to 3");
    }
  });

  it("replaces a list on refresh and expires old catalogues", () => {
    const picker = new ModelPicker();
    picker.show("chat", "codex", ["old"]);
    picker.show("chat", "codex", ["new"]);
    expect(picker.resolveNumber("chat", "codex", "1")).toBe("new");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 31 * 60_000);
    try { expect(() => picker.resolveNumber("chat", "codex", "1")).toThrow("Run /model"); }
    finally { clock.mockRestore(); }
  });
});
