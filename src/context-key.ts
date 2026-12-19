import type { Context } from "grammy";

export type TelegramContextKey = string;

export function contextKeyFromMessage(chatId: number, messageThreadId?: number): TelegramContextKey {
  if (messageThreadId !== undefined) {
    return `${chatId}:${messageThreadId}`;
  }
  return `${chatId}`;
}

export function contextKeyFromCtx(ctx: Context): TelegramContextKey | null {
  const chatId = ctx.chat?.id;
  if (chatId === undefined) {
    return null;
  }
  const threadId = ctx.message?.message_thread_id ?? ctx.callbackQuery?.message?.message_thread_id;
  return contextKeyFromMessage(chatId, threadId);
}

/** Worker state is private to the job. Only delivery shares the originating chat. */
export function deliveryLane(key: TelegramContextKey): TelegramContextKey {
  return key.replace(/#work-[0-9a-f]{20}$/, "");
}

export function parseContextKey(key: TelegramContextKey): { chatId: number; messageThreadId?: number } {
  const parts = deliveryLane(key).split(":");
  const chatId = Number(parts[0]);
  const messageThreadId = parts[1] ? Number(parts[1]) : undefined;
  return { chatId, messageThreadId };
}

export function isTopicContextKey(key: TelegramContextKey): boolean {
  return key.includes(":");
}
