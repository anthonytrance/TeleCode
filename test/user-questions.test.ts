import { describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { UserQuestions, formatAsyncQuestion } from "../src/user-questions.js";

describe("native user questions", () => {
  it("delivers before answering, waits for real input, and isolates chats", async () => {
    const broker = new UserQuestions(), controller = new AbortController();
    const send = vi.fn(async () => {}), settled = vi.fn();
    const result = broker.ask("123", { signal: controller.signal, questions: [{ id: "size", question: "Which size?", options: [{ label: "Small" }, { label: "Large" }] }] }, send);
    void result.then(settled);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(settled).not.toHaveBeenCalled();
    expect(broker.answer("456", "Large")).toBe(false);
    expect(broker.answer("123", "2")).toBe(true);
    await expect(result).resolves.toEqual({ size: { answers: ["Large"] } });
  });

  it("routes actual button choices and rejects stale or cross-chat buttons", async () => {
    const broker = new UserQuestions(); let data = "";
    const result = broker.ask("123", { signal: new AbortController().signal, questions: [{ id: "x", question: "Choice?", options: [{ label: "One" }] }] }, async (_, keyboard) => { data = (keyboard.inline_keyboard[0][0] as { callback_data: string }).callback_data; });
    await vi.waitFor(() => expect(data).not.toBe(""));
    const callback = (lane: number) => ({ chat: { id: lane }, callbackQuery: { data }, answerCallbackQuery: vi.fn(async () => {}) }) as unknown as Context;
    const wrong = callback(456); await broker.handle(wrong);
    expect(wrong.answerCallbackQuery).toHaveBeenCalledWith({ text: expect.stringContaining("no longer") });
    const correct = callback(123); await broker.handle(correct);
    await expect(result).resolves.toEqual({ x: { answers: ["One"] } });
    await broker.handle(correct);
    expect(correct.answerCallbackQuery).toHaveBeenLastCalledWith({ text: expect.stringContaining("no longer") });
  });

  it("cancels without inventing answers and accepts spoken transcripts", async () => {
    const broker = new UserQuestions(), controller = new AbortController();
    const result = broker.ask("123", { signal: controller.signal, questions: [{ id: "x", question: "Your preference?" }] }, async () => {});
    controller.abort();
    await expect(result).rejects.toThrow("cancelled");
    expect(broker.answer("123", "Late answer")).toBe(false);
    const spoken = broker.ask("123", { signal: new AbortController().signal, questions: [{ id: "x", question: "Your preference?" }] }, async () => {});
    expect(broker.answer("123", "The second option please")).toBe(true);
    await expect(spoken).resolves.toEqual({ x: { answers: ["The second option please"] } });
  });

  it("renders asynchronous question titles and options even when native text is empty", () => {
    expect(formatAsyncQuestion("", [{ title: "Which provider?", options: ["Codex", "Claude"] }])).toBe("Which provider?\n1. Codex\n2. Claude");
  });

  it("does not consume foreground text for a background question but accepts an explicit reply", async () => {
    const broker = new UserQuestions();
    const result = broker.ask("123", { signal: new AbortController().signal,
      questions: [{ id: "x", question: "Background preference?" }] }, async () => ({ message_id: 42 }), () => false);
    await Promise.resolve();
    expect(broker.answer("123", "Ordinary foreground request")).toBe(false);
    expect(broker.answer("123", "Unrelated reply", 41)).toBe(false);
    expect(broker.answer("456", "Wrong chat", 42)).toBe(false);
    expect(broker.answer("123", "The background answer", 42)).toBe(true);
    await expect(result).resolves.toEqual({ x: { answers: ["The background answer"] } });
  });
});
