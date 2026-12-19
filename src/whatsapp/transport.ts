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

/** Common transport contract implemented by both GowaClient (whatsmeow) and BaileysClient (Baileys 7.2+). */
export interface WhatsAppTransport extends PresenceTransport {
  assertAccount(): Promise<void>;
  send(chat: string, text: string, messageId?: string): Promise<string>;
  edit(chat: string, messageId: string, text: string): Promise<void>;
  sendDocument(chat: string, file: WhatsAppAttachment, caption?: string, messageId?: string): Promise<string>;
  react(chat: string, messageId: string, emoji: string): Promise<void>;
  chats(search?: string, offset?: number): Promise<Record<string, unknown>>;
  messages(chat: string, search?: string, offset?: number): Promise<Record<string, unknown>>;
  download(messageId: string, chat: string): Promise<{ path: string; mediaType: string }>;
  start?(): Promise<void>;
  close?(): Promise<void>;
  requestPairingCode?(phone: string): Promise<string>;
  getQr?(): string | undefined;
  connectionInfo?(): Record<string, unknown>;
  placeVoiceCall?(chat: string, options?: VoiceCallOptions): Promise<{ callId: string; chat: string }>;
}
