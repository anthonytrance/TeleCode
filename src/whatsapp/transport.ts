import type { WhatsAppAttachment } from "./media.js";
import type { PresenceTransport } from "./presence.js";

export interface VoiceCallOptions {
  message?: string;
  voice?: string;
  initialMode?: "direct" | "coordinator";
  attachedContextKey?: string;
  attachedSessionId?: string;
  attachedTitle?: string;
  attachedAgent?: string;
}

export type WhatsAppBlockAction = "block" | "unblock";
export type WhatsAppDeleteScope = "everyone" | "me";
export type WhatsAppChatAction =
  | { kind: "archive" }
  | { kind: "unarchive" }
  | { kind: "mute"; muteEndMs: number }
  | { kind: "unmute" }
  | { kind: "pin" }
  | { kind: "unpin" }
  | { kind: "mark-read"; messageId?: string }
  | { kind: "mark-unread" };

/** Common transport contract implemented by both GowaClient (whatsmeow) and BaileysClient (Baileys 7.2+). */
export interface WhatsAppTransport extends PresenceTransport {
  assertAccount(): Promise<void>;
  send(chat: string, text: string, messageId?: string, replyTo?: string): Promise<string>;
  edit(chat: string, messageId: string, text: string): Promise<void>;
  sendDocument(chat: string, file: WhatsAppAttachment, caption?: string, messageId?: string, replyTo?: string): Promise<string>;
  react(chat: string, messageId: string, emoji: string): Promise<void>;
  chats(search?: string, offset?: number): Promise<Record<string, unknown>>;
  messages(chat: string, search?: string, offset?: number): Promise<Record<string, unknown>>;
  download(messageId: string, chat: string): Promise<{ path: string; mediaType: string }>;
  deleteMessage?(chat: string, messageId: string, scope: WhatsAppDeleteScope): Promise<void>;
  starMessage?(chat: string, messageId: string, star: boolean): Promise<void>;
  setBlockStatus?(chat: string, action: WhatsAppBlockAction): Promise<void>;
  blocklist?(): Promise<string[]>;
  chatAction?(chat: string, action: WhatsAppChatAction): Promise<void>;
  contactInfo?(chat: string): Promise<Record<string, unknown>>;
  privacySettings?(): Promise<Record<string, string>>;
  groups?(): Promise<Record<string, unknown>>;
  groupInfo?(chat: string): Promise<Record<string, unknown>>;
  start?(): Promise<void>;
  close?(): Promise<void>;
  requestPairingCode?(phone: string): Promise<string>;
  getQr?(): string | undefined;
  connectionInfo?(): Record<string, unknown>;
  placeVoiceCall?(chat: string, options?: VoiceCallOptions): Promise<{ callId: string; chat: string }>;
}
