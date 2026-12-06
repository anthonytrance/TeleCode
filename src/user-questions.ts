import { randomUUID } from "node:crypto";
import { InlineKeyboard, type Context } from "grammy";
import { contextKeyFromCtx } from "./context-key.js";
import type { CodexUserInputAnswers, CodexUserInputRequest } from "./codex-session.js";

type PendingQuestion = { lane: string; options: string[]; messageId?: number; acceptText(): boolean; resolve(text: string): void };

/** Native blocking questions stay pending until a real answer or cancellation. */
export class UserQuestions {
  private readonly pending = new Map<string, PendingQuestion>();

  async ask(lane: string, request: CodexUserInputRequest, send: (text: string, keyboard: InlineKeyboard) => Promise<unknown>, acceptText: () => boolean = () => true): Promise<CodexUserInputAnswers> {
    const answers: CodexUserInputAnswers = {};
    for (const question of request.questions) {
      if (request.signal.aborted) throw new Error("Question cancelled.");
      if (question.isSecret) throw new Error("Secret input cannot be requested through chat.");
      const id = randomUUID().slice(0, 12), options = question.options?.map(option => option.label) ?? [];
      const keyboard = new InlineKeyboard();
      options.forEach((label, index) => keyboard.text(label.slice(0, 64), `tcquestion:${id}:${index}`).row());
      let cancel!: () => void;
      const answer = new Promise<string>((resolve, reject) => {
        cancel = () => reject(new Error("Question cancelled."));
        this.pending.set(id, { lane, options, acceptText, resolve });
        request.signal.addEventListener("abort", cancel, { once: true });
      });
      // Attach rejection handling before sending, since cancellation can arrive
      // while the transport is still awaiting the send receipt.
      void answer.catch(() => {});
      try {
        const descriptions = question.options?.map((option, index) => `${index + 1}. ${option.label}${option.description ? ": " + option.description : ""}`).join("\n");
        const receipt = await send([question.question, descriptions, "Choose a button or reply to this question with your answer. /stop cancels the selected turn."].filter(Boolean).join("\n\n"), keyboard) as { message_id?: number } | undefined;
        const pending = this.pending.get(id);
        if (pending) pending.messageId = receipt?.message_id;
        answers[question.id] = { answers: [await answer] };
      } finally { request.signal.removeEventListener("abort", cancel); this.pending.delete(id); }
    }
    return answers;
  }

  async handle(ctx: Context): Promise<boolean> {
    const lane = contextKeyFromCtx(ctx);
    if (!lane) return false;
    const callback = /^tcquestion:([^:]+):(\d+)$/.exec(ctx.callbackQuery?.data ?? "");
    if (callback) {
      const pending = this.pending.get(callback[1]), selected = pending?.options[Number(callback[2])];
      if (!pending || pending.lane !== lane || selected === undefined) {
        await ctx.answerCallbackQuery({ text: "This question is no longer waiting for an answer." }).catch(() => {});
      } else {
        this.pending.delete(callback[1]); pending.resolve(selected);
        await ctx.answerCallbackQuery({ text: "Answer delivered." }).catch(() => {});
      }
      return true;
    }
    const text = ctx.message?.text?.trim();
    return text ? this.answer(lane, text, ctx.message?.reply_to_message?.message_id) : false;
  }

  answer(lane: string, text: string, replyId?: number): boolean {
    if (!text || text.startsWith("/")) return false;
    const entry = [...this.pending].find(([, pending]) => pending.lane === lane
      && (replyId !== undefined ? pending.messageId === replyId : pending.acceptText()));
    if (!entry) return false;
    const [id, pending] = entry;
    this.pending.delete(id);
    pending.resolve(/^\d+$/.test(text) ? pending.options[Number(text) - 1] ?? text : text);
    return true;
  }
}

export function formatAsyncQuestion(text: string, questions?: Array<{ title: string; options?: string[] | null }>): string {
  const detail = questions?.map(question => [question.title, question.options?.map((option, index) => `${index + 1}. ${option}`).join("\n")].filter(Boolean).join("\n")).join("\n\n");
  return [text.trim(), detail && !text.includes(detail) ? detail : ""].filter(Boolean).join("\n\n");
}
