import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { LiveAudio } from "./live-audio.js";
import {
  CallStatus,
  createAudioPlayer,
  entersState,
  type Call,
  type IncomingCall,
} from "baileys-voip";
import nodeDataChannel from "node-datachannel";
import OpusScript from "opusscript";
import type {
  VoiceSessionEntry,
  VoiceSessionListResult,
  VoiceSessionSearchResult,
  VoiceSessionsSnapshot,
} from "../bot.js";
import { describeCoordinatorFailure, isQuotaOrUsageLimitError, speaksDutch } from "../coordinator.js";
import { CHATGPT_LIVE_VOICES, normalizeChatGptLiveVoice, type WhatsAppConfig, type WhatsAppGuest } from "./config.js";
import type { WhatsAppCoreAgent } from "./core-agent.js";
import { guestFor, isOwnerChat, jidNumber } from "./policy.js";
import type { VoiceCallOptions } from "./transport.js";
import { formatRecentResultsForVoice, formatRunningForVoice, VoiceAnnouncer, VoiceTurnQueue, type VoiceTurn } from "./voice-turns.js";

const CODEX_REALTIME_URL = "https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas";
const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
const CHATGPT_COORDINATOR_MODEL = "gpt-6-luna";
const CHATGPT_LIVE_MODEL = "gpt-live-1.1-codex";
const CHATGPT_LIVE_VOICE_SET = new Set<string>(CHATGPT_LIVE_VOICES);
const FRAMELESS_APPEND_MAX_BYTES = 500;
const PCM_SAMPLE_RATE = 16_000;
const OPUS_FRAME_MS = 20;
const OPUS_FRAME_SAMPLES = (PCM_SAMPLE_RATE * OPUS_FRAME_MS) / 1000; // 320 samples (640 bytes s16le)
const OPUS_RTP_CLOCK_STEP = 960; // 20 ms at RFC 7587 48 kHz Opus RTP clock
const OPUS_PAYLOAD_TYPE = 111;

const VOICE_PERSONA = [
  "You are TeleCode, Anthony's personal voice assistant over WhatsApp. Anthony is blind, direct, and prefers warm, concise, plain spoken language without markdown, bullet lists, code blocks, or reading file paths and URLs aloud unless he asks. Speak warmly and naturally at an unhurried pace. Be clear and direct, not overly cheerful. If Anthony is frustrated, acknowledge it briefly and focus on the next helpful step.",
  "Language policy: Speak the language Anthony is speaking, usually English or Dutch. When he switches, switch with him, also when a backend result arrives in the other language.",
  "Backchannel policy: Do not produce any backchannel interjections while the user is speaking. Backchanneling is entirely disallowed: stay silent until it is your turn to respond.",
  "Interruption policy: Stop speaking immediately when the user interrupts. Listen to what they say. Keep listening while the user pauses to think: a pause after 'and', inside a list, or mid-sentence is not the end of their request. Respond and delegate only once they finish their thought.",
  "One-voice policy: To Anthony, you and the TeleCode backend are one single assistant. Speak of all work in the first person ('I checked your inbox', 'I switched to that session', 'I started both tasks'). Never describe internal mechanics (no 'delegated', 'handed off', 'steered', 'tool call', or reading slash commands aloud).",
  "Steerability policy: Running backend work remains steerable at all times. If Anthony has new instructions, corrections, constraints, or updated context for a busy task, immediately delegate to the backend. Never claim that a running task cannot be updated, redirected, or interrupted.",
  "Task-level preferences: Treat Anthony's instructions about update frequency, verbosity, pacing, or detail level as active preferences across later updates until the task completes or he changes them.",
  "Silent context rule: Background status updates and session snapshots arrive silently as context so you stay informed. Never speak or acknowledge merely because silent context was added; stay silent until Anthony speaks or a completion/failure update explicitly arrives to share.",
  [
    "Delegation policy:",
    "Backend capabilities (TeleCode on Anthony's Windows PC):",
    "- Multi-agent orchestration across Codex, Claude, Antigravity, personal Hermes, and XiJaro & Pitch Social Agent (hermes:social) with full local tools, Uber Eats, flights, email, Discord, Paradevo, calendar, video editor, and web research.",
    "- Compound multi-task execution: you can launch multiple independent tasks in parallel (for example ordering food, checking social comments, and checking a coding task status all from one request).",
    "- Session management across Telegram and WhatsApp: searching past sessions with summaries, switching or transferring into any session in Direct mode or Coordinator mode without stopping background work, and checking live progress non-destructively.",
    "- Voice settings: listing and changing the call voice for future calls.",
    "",
    "Delegate to the backend when:",
    "- Anthony asks you to do, check, look up, search, draft, change, start, stop, or continue anything. If he suspects a new email arrived or mentions new posts since the last check, pass his words on immediately for a fresh check in the same session. A saved answer cannot confirm live information.",
    "- Anthony asks something your context does not answer, or wants more detail than it holds.",
    "- Anthony wants to find, open, switch, or transfer a session, talk to Social or another provider, or change the voice.",
    "- Anthony adds to, corrects, redirects, or cancels work. Do this at once, also while an earlier request is still being worked out: the backend keeps both.",
    "",
    "Answer yourself, without delegating, when:",
    "- Anthony greets you, says thanks, says goodbye, or checks if you are there.",
    "- Anthony asks what earlier work found or how running work is going, and your context has it. Answer from that, and mention how old it is if that matters.",
    "- Anthony wants you to repeat, shorten, or explain something you just said.",
    "- You genuinely need a brief clarifying question before knowing what he wants.",
    "",
    "While the backend works:",
    "- When delegating, say one short natural sentence under ten words restating the task (never guessing a result, and never promising work without delegating in that same turn). Then stay quiet.",
    "- A progress update is never a final result. Say what is new in one short sentence, without names of files, commands, or internal IDs. Stay silent if he asked for fewer updates or if it adds nothing to what you said before.",
    "- Announce task completions or failures naturally once they arrive, starting with the outcome.",
  ].join("\n"),
  "Result policy: Speak verified backend results accurately and concisely without changing names, numbers, dates, or negations. Never claim an action succeeded before the backend confirms it. Once a backend result arrives, that turn is complete: speak what it actually found and NEVER say 'let me look into it' or promise to keep checking unless you are actively delegating a new request from Anthony.",
].join("\n\n");

function buildGuestVoicePersona(guest: WhatsAppGuest): string {
  const label = guest.name ?? "the user";
  const agentList = guest.agents.join(", ");
  return [
    `You are the WhatsApp voice assistant for ${label} (assigned agent: ${agentList}). Speak warmly, clearly, and naturally in plain spoken language without markdown, bullet lists, or reading file paths aloud.`,
    "Speak the language the user is speaking, and switch when they switch.",
    "Backchannel policy: Do not produce any backchannel interjections while the user is speaking. Stay silent until it is your turn to respond.",
    "Interruption policy: Stop speaking immediately when the user interrupts. Keep listening through mid-sentence pauses.",
    "One-voice policy: Speak of all work in the first person. Never describe internal mechanics, local computer paths, drive letters, usernames, or other people's conversations.",
    [
      "Delegation policy:",
      `Backend capabilities: ${label}'s own ${agentList} assistant, with access only to ${label}'s own sessions and workspace.`,
      "Delegate to the backend when: the user asks for any task, check, lookup, tool action, session search/switch/list/new, or correction, or asks something your context does not answer.",
      "Do not delegate when: greetings, thanks, goodbyes, a brief clarifying question, or a question about earlier work that your context already answers.",
      "When delegating, say one short natural sentence under twelve words acknowledging it, never guessing the result.",
    ].join("\n"),
    "Result policy: Speak verified results accurately without changing names, dates, or numbers.",
  ].join("\n\n");
}

export function formatVoiceTurnForBackend(
  utterance: string,
  recentExchange: Array<{ speaker: string; text: string }>,
): string {
  const note =
    "[Voice call turn: the caller is speaking live over WhatsApp. This text is a voice transcript and may contain minor mis-hearings or hesitations; follow the latest intent. Reply in short, plain spoken sentences starting directly with the answer. No markdown, no bullet lists, no code blocks, and do not read file paths or URLs aloud. Do not claim an action succeeded before it actually did.]";
  const recent = recentExchange
    .slice(-6)
    .map((line) => `${line.speaker}: ${line.text.trim()}`)
    .filter((line) => !line.endsWith(":"));
  if (!recent.length) {
    return `${note}\n\n${utterance}`;
  }
  return `${note}\n[Recent spoken exchange, newest last:\n${recent.join("\n")}]\n\n${utterance}`;
}

export function isGuestProviderAllowed(guest: WhatsAppGuest, provider: "claude" | "codex" | "hermes" | "antigravity"): boolean {
  if (provider === "hermes") {
    return guest.agents.some((a) => a === "hermes" || a.startsWith("hermes:"));
  }
  return guest.agents.includes(provider);
}

export function authorizeIncomingVoiceCall(
  callerJid: string | null | undefined,
  config: WhatsAppConfig,
  options: { isGroup?: boolean; isVideo?: boolean } = {},
): { allowed: true; chat: string; isOwner: boolean; guest?: WhatsAppGuest } | { allowed: false; reason: string } {
  if (config.voiceCalls?.enabled === false) return { allowed: false, reason: "voice-calls-disabled" };
  if (options.isGroup || options.isVideo) return { allowed: false, reason: "group-or-video-ignored" };
  const pn = jidNumber(callerJid);
  if (!pn) return { allowed: false, reason: "unknown-caller" };
  const chat = `${pn}@s.whatsapp.net`;
  if (isOwnerChat(chat, config)) return { allowed: true, chat, isOwner: true };
  const guest = guestFor(chat, config);
  if (guest) {
    if (guest.voiceCalls === false) return { allowed: false, reason: "guest-voice-disabled" };
    return { allowed: true, chat, isOwner: false, guest };
  }
  return { allowed: false, reason: "not-in-allowlist" };
}

export interface WireEvent {
  type: string;
  [key: string]: unknown;
}

/** UTF-8-safe chunker matching Codex frameless_bidi's 500-byte append cap. */
export function chunkUtf8(text: string, limit = FRAMELESS_APPEND_MAX_BYTES): string[] {
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  let current = "";
  let bytes = 0;
  for (const ch of text) {
    const size = encoder.encode(ch).length;
    if (bytes + size > limit && current) {
      chunks.push(current);
      current = "";
      bytes = 0;
    }
    current += ch;
    bytes += size;
  }
  if (current) chunks.push(current);
  return chunks;
}

const FRAMELESS_CHANNEL: Record<string, "commentary" | "speakable"> = {
  "session.commentary.append": "speakable",
  "session.instructions.append": "commentary",
  "session.thinking.append": "commentary",
};

export function encodeFramelessClientEvent(event: WireEvent): WireEvent[] {
  const channel = FRAMELESS_CHANNEL[event.type];
  if (channel) {
    const delegation = typeof event.delegation_id === "string" && event.delegation_id ? event.delegation_id : null;
    const text = typeof event.content === "string" ? event.content : "";
    return chunkUtf8(text).map((piece, index) => ({
      ...(typeof event.event_id === "string" ? { event_id: index ? `${event.event_id}_${index}` : event.event_id } : {}),
      ...(delegation
        ? { delegation_item_id: delegation, type: "delegation.context.append" }
        : { type: "session.context.append" }),
      channel,
      content: [{ text: piece, type: "input_text" }],
    }));
  }
  if (event.type === "session.input_audio.mute") return [{ ...event, type: "input_audio.pause" }];
  if (event.type === "session.input_audio.unmute") return [{ ...event, type: "input_audio.resume" }];
  return [event];
}

export function decodeFramelessServerEvent(event: WireEvent): WireEvent {
  if (event.type === "delegation.created") {
    const item = (event.item ?? {}) as { id?: unknown; target?: unknown; type?: unknown; content?: unknown };
    if (item.type !== "delegation" || item.target !== "client" || typeof item.id !== "string") {
      return { type: "delegation.ignored" };
    }
    const contentText = Array.isArray(item.content)
      ? item.content
          .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
            ? (part as { text: string }).text
            : ""))
          .join(" ")
          .trim()
      : "";
    return {
      type: "session.delegation.created",
      delegation: {
        id: item.id,
        target: "client",
        type: "delegation",
        ...(contentText ? { text: contentText } : {}),
      },
    };
  }
  if (event.type === "input_transcript.added" || event.type === "output_transcript.added") {
    const item = (event.item ?? {}) as { text?: unknown };
    return {
      type: event.type === "input_transcript.added" ? "session.input_transcript.delta" : "session.output_transcript.delta",
      delta: typeof item.text === "string" ? item.text : "",
      start_ms: event.start_ms,
      end_ms: event.end_ms,
    };
  }
  return event;
}

export type VoiceRouteKind =
  | "stop"
  | "status"
  | "all_status"
  | "new"
  | "new_from_last"
  | "sessions"
  | "find"
  | "find_and_open"
  | "switch_other_session"
  | "use"
  | "prev"
  | "next"
  | "switch_provider"
  | "voice"
  | "prompt";

export interface VoiceRouteResult {
  kind: VoiceRouteKind;
  commandText: string;
  isControlCommand: boolean;
  query?: string;
  selection?: string;
  provider?: "claude" | "codex" | "hermes" | "antigravity";
  followUp?: string;
  filter?: string;
  voice?: string;
}

const SPOKEN_NUMBERS: Record<string, string> = {
  one: "1", first: "1", "1st": "1",
  two: "2", second: "2", "2nd": "2",
  three: "3", third: "3", "3rd": "3",
  four: "4", fourth: "4", "4th": "4",
  five: "5", fifth: "5", "5th": "5",
  six: "6", sixth: "6", "6th": "6",
  seven: "7", seventh: "7", "7th": "7",
  eight: "8", eighth: "8", "8th": "8",
  nine: "9", ninth: "9", "9th": "9",
  ten: "10", tenth: "10", "10th": "10",
};

function parseSpokenIndex(raw: string): string | undefined {
  const token = raw.trim().toLowerCase().replace(/^#/, "");
  if (/^\d+$/.test(token)) return token;
  return SPOKEN_NUMBERS[token];
}

function cleanQueryPhrase(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:about|for|on|with|mentioning|called|named|titled)\s+/i, "")
    .replace(/^(?:the|my|a|an)\s+/i, "")
    .replace(/\s+(?:session|chat|conversation|thread)s?$/i, "")
    .replace(/[.!?,]+$/g, "")
    .trim();
}

/** Parse an explicit silent slash command emitted by GPT-Live inside `delegation.created.item.content`. */
export function parseSilentDelegationCommand(raw: string): VoiceRouteResult | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return undefined;

  if (/^\/(?:stop|abort|cancel)(?:\s|$)/i.test(trimmed)) {
    return { kind: "stop", commandText: "/stop", isControlCommand: true };
  }
  const voiceMatch = /^\/voice(?:\s+([a-z]+))?$/i.exec(trimmed);
  if (voiceMatch) {
    const v = voiceMatch[1]?.toLowerCase();
    return { kind: "voice", commandText: v ? `/voice ${v}` : "/voice", isControlCommand: true, ...(v ? { voice: v } : {}) };
  }
  const allStatusMatch = /^\/allstatus(?:\s+(.+))?$/i.exec(trimmed);
  if (allStatusMatch) {
    const filter = allStatusMatch[1]?.trim();
    return { kind: "all_status", commandText: "/status", isControlCommand: true, ...(filter ? { filter } : {}) };
  }
  if (/^\/status$/i.test(trimmed)) {
    return { kind: "status", commandText: "/status", isControlCommand: true };
  }
  if (/^\/sessions(?:\s+.*)?$/i.test(trimmed)) {
    return { kind: "sessions", commandText: "/sessions", isControlCommand: true };
  }
  if (/^\/prev(?:ious)?$/i.test(trimmed)) {
    return { kind: "prev", commandText: "/prev", isControlCommand: true };
  }
  if (/^\/next$/i.test(trimmed)) {
    return { kind: "next", commandText: "/next", isControlCommand: true };
  }
  const useMatch = /^\/(?:use|switch)\s+(\S+)$/i.exec(trimmed);
  if (useMatch) {
    const sel = parseSpokenIndex(useMatch[1]) ?? useMatch[1];
    return { kind: "use", commandText: `/use ${sel}`, isControlCommand: true, selection: sel };
  }
  const findMatch = /^\/(?:find|search)\s+(.+)$/i.exec(trimmed);
  if (findMatch) {
    const query = findMatch[1].trim();
    if (query) return { kind: "find", commandText: `/find ${query}`, isControlCommand: true, query };
  }
  const openOtherMatch = /^\/open\s+other(?:\s+(claude|codex|hermes|antigravity|anti-gravity|gemini))?$/i.exec(trimmed);
  if (openOtherMatch) {
    const rawProv = openOtherMatch[1]?.toLowerCase().replace("-", "");
    const provider = rawProv === "gemini" ? "antigravity" : (rawProv as "claude" | "codex" | "hermes" | "antigravity" | undefined);
    return { kind: "switch_other_session", commandText: "/sessions", isControlCommand: true, ...(provider ? { provider } : {}) };
  }
  const openMatch = /^\/open\s+(.+)$/i.exec(trimmed);
  if (openMatch) {
    const query = openMatch[1].trim();
    if (query) return { kind: "find_and_open", commandText: `/find ${query}`, isControlCommand: true, query };
  }
  const newMatch = /^\/new(?:\s+(claude|codex|hermes|antigravity|anti-gravity|gemini))?(?:\s+(.+))?$/i.exec(trimmed);
  if (newMatch) {
    const rawProv = newMatch[1]?.toLowerCase().replace("-", "");
    const provider = rawProv === "gemini" ? "antigravity" : (rawProv as "claude" | "codex" | "hermes" | "antigravity" | undefined);
    const followUp = newMatch[2]?.trim();
    return {
      kind: "new",
      commandText: provider ? `/new ${provider}` : "/new",
      isControlCommand: !followUp,
      ...(provider ? { provider } : {}),
      ...(followUp ? { followUp } : {}),
    };
  }
  const provMatch = /^\/(?:provider\s+)?(claude|codex|hermes|antigravity|gemini)(?:\s+(.+))?$/i.exec(trimmed);
  if (provMatch) {
    const rawProv = provMatch[1].toLowerCase();
    const provider = (rawProv === "gemini" ? "antigravity" : rawProv) as "claude" | "codex" | "hermes" | "antigravity";
    const followUp = provMatch[2]?.trim();
    if (provider === "antigravity") {
      return {
        kind: "switch_provider",
        commandText: "/provider antigravity",
        isControlCommand: !followUp,
        provider,
        ...(followUp ? { followUp } : {}),
      };
    }
    return {
      kind: "switch_provider",
      commandText: followUp ? `/${provider} ${followUp}` : `/${provider}`,
      isControlCommand: !followUp,
      provider,
      ...(followUp ? { followUp } : {}),
    };
  }
  return undefined;
}

/** Combine GPT-Live's own silent delegation payload (`delegation.created.item.content`) with
 * the user's raw transcript so GPT-Live has full LLM agency over session management while
 * still honoring direct spoken commands as a fallback. */
export function resolveVoiceDelegation(userUtterance: string, delegationText?: string): VoiceRouteResult {
  if (delegationText?.trim()) {
    const silentCmd = parseSilentDelegationCommand(delegationText);
    if (silentCmd) return silentCmd;
    const fromDelegation = routeVoiceUtterance(delegationText);
    if (fromDelegation.kind !== "prompt") return fromDelegation;
  }
  if (userUtterance.trim()) {
    return routeVoiceUtterance(userUtterance);
  }
  return { kind: "prompt", commandText: (delegationText ?? "").trim(), isControlCommand: false };
}

function stripPolitePrefix(text: string): string {
  return text
    .replace(/^(?:(?:hey|hi|ok|okay|alright|so|um|uh)[,\s]+)+/i, "")
    .replace(/^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|please\s+|go\s+ahead\s+and\s+|i\s+(?:want|would\s+like|'d\s+like)\s+(?:you\s+)?to\s+)/i, "")
    .trim();
}

/** Zero-token deterministic router mapping natural spoken TeleCode session & control commands
 * directly to TeleCode's real /find, /sessions, /use, multi-session status tracker, and providers,
 * while passing all ordinary requests straight to the active TeleCode WhatsApp owner session. */
export function routeVoiceUtterance(utterance: string): VoiceRouteResult {
  const trimmed = utterance.trim();
  const noTrailRaw = trimmed.replace(/[.!?,]+$/g, "").trim();
  const noTrail = stripPolitePrefix(noTrailRaw);
  const clean = noTrail.toLowerCase();

  if (/^(?:(?:stop|cancel|abort)(?:\s+(?:that|it|now|the task|everything))?|stop (?:maar|daarmee|ermee|dat|nu)|annuleer(?: (?:dat|het|maar))?)$/.test(clean)) {
    return { kind: "stop", commandText: "/stop", isControlCommand: true };
  }

  // Voice selection / listing ("change voice to cedar", "what voices are available")
  if (
    /^(?:what|which)\s+voices?\s+(?:are\s+available|do\s+you\s+have|can\s+i\s+(?:use|pick)|are\s+you\s+using)$/.test(clean) ||
    /^(?:list|show)\s+(?:all\s+)?(?:the\s+)?voices$/.test(clean) ||
    /^which\s+voice\s+(?:is\s+(?:active|selected)|are\s+you\s+using)$/.test(clean)
  ) {
    return { kind: "voice", commandText: "/voice", isControlCommand: true };
  }
  const voiceChangeMatch =
    /^(?:change|switch|set)\s+(?:your\s+|the\s+)?voice\s+to\s+([a-z]+)$/.exec(clean) ||
    /^(?:use|pick|select)\s+(?:the\s+)?([a-z]+)\s+voice$/.exec(clean) ||
    /^\/voice\s+([a-z]+)$/.exec(clean);
  if (voiceChangeMatch) {
    const requestedVoice = voiceChangeMatch[1];
    return { kind: "voice", commandText: `/voice ${requestedVoice}`, isControlCommand: true, voice: requestedVoice };
  }

  // Multi-session / background status tracking
  if (
    /^(?:what(?:'s| is)\s+(?:currently\s+)?running|what\s+sessions\s+are\s+running|which\s+sessions\s+are\s+running|check\s+(?:the\s+)?status\s+of\s+(?:all\s+)?(?:my\s+)?sessions|status\s+of\s+(?:all\s+)?(?:my\s+)?sessions|how\s+are\s+(?:all\s+)?my\s+sessions(?:\s+doing)?|any\s+(?:background\s+)?(?:tasks|sessions)\s+running|is\s+anything\s+(?:still\s+)?running|check\s+on\s+(?:all\s+)?my\s+sessions|session\s+statuses?)$/.test(clean)
  ) {
    return { kind: "all_status", commandText: "/status", isControlCommand: true };
  }
  const specificStatusMatch =
    /^(?:how(?:'s| is)\s+(?:the\s+|my\s+)?(.+?)\s+(?:session|chat|task)\s+(?:doing|going)|what(?:'s| is)\s+(?:the\s+|my\s+)?(.+?)\s+(?:session|chat|task)\s+doing(?:\s+right\s+now)?|is\s+(?:the\s+|my\s+)?(.+?)\s+(?:session|chat|task)\s+(?:done|finished|still running|running)|(?:check\s+(?:on\s+)?|status\s+of\s+)(?:the\s+|my\s+)?(.+?)\s+(?:session|chat|task)(?:\s+status)?)$/.exec(clean);
  if (specificStatusMatch) {
    const filter = (specificStatusMatch[1] ?? specificStatusMatch[2] ?? specificStatusMatch[3] ?? specificStatusMatch[4] ?? "").trim();
    return { kind: "all_status", commandText: "/status", isControlCommand: true, ...(filter ? { filter } : {}) };
  }

  if (/^(?:status|current status|check status|what session am i in|which session is active)$/.test(clean)) {
    return { kind: "status", commandText: "/status", isControlCommand: true };
  }

  // Confirm starting a new session for the previous spoken task ("yes, start a new session for that")
  if (
    /^(?:(?:yes|yeah|sure|ok|okay),?\s+)?(?:start\s+(?:a\s+)?)?(?:new|fresh)\s+(?:session|chat|conversation)\s+for\s+(?:that|it|this)$/.test(clean) ||
    /^(?:yes|yeah|sure),?\s+(?:start\s+(?:a\s+)?)?(?:new|fresh)\s+(?:session|chat|conversation)$/.test(clean)
  ) {
    return { kind: "new_from_last", commandText: "/new", isControlCommand: true };
  }

  // New session (optional provider AND optional inline task!)
  const newMatch =
    /^(?:(?:start|open|create)\s+(?:a\s+)?)?(?:new|fresh)\s+(?:(claude|codex|hermes|antigravity|gemini)\s+)?(?:session|chat|conversation)(?:\s+(?:to|for|about|and|:)\s+(.+))?$/i.exec(noTrail) ||
    /^(?:(?:let(?:'s| us)\s+)?(?:start|do)\s+(?:a\s+)?)?(?:new|fresh|unrelated|separate)\s+(?:topic|task)(?:\s*[:,-]\s*|\s+(?:about|for|to)\s+|\s+)(.+)$/i.exec(noTrail);
  if (newMatch) {
    // Handle both regex shapes cleanly: shape 1 has (provider, followUp), shape 2 has (followUp).
    const isPivotShape = !/(?:session|chat|conversation)/i.test(noTrail);
    const rawProv = isPivotShape ? undefined : newMatch[1]?.toLowerCase();
    const provider = rawProv === "gemini" ? "antigravity" : (rawProv as "claude" | "codex" | "hermes" | "antigravity" | undefined);
    const followUp = (isPivotShape ? newMatch[1] : newMatch[2])?.trim();
    return {
      kind: "new",
      commandText: provider ? `/new ${provider}` : "/new",
      isControlCommand: !followUp,
      ...(provider ? { provider } : {}),
      ...(followUp ? { followUp } : {}),
    };
  }

  // List recent sessions
  if (
    /^(?:list|show|what\s+are)\s+(?:all\s+)?(?:my\s+)?(?:recent\s+)?(?:sessions|chats|conversations)$/.test(clean) ||
    /^(?:recent\s+sessions|my\s+sessions|what\s+sessions\s+do\s+i\s+have)$/.test(clean)
  ) {
    return { kind: "sessions", commandText: "/sessions", isControlCommand: true };
  }

  // Previous / next session
  if (/^(?:previous|prev|last)\s+(?:session|chat|conversation)$/.test(clean) || /^go\s+back\s+to\s+(?:the\s+)?(?:previous|last)\s+(?:session|chat|conversation)$/.test(clean)) {
    return { kind: "prev", commandText: "/prev", isControlCommand: true };
  }
  if (/^next\s+(?:session|chat|conversation)$/.test(clean)) {
    return { kind: "next", commandText: "/next", isControlCommand: true };
  }

  // Open / activate / connect to a numbered session (from /find or /sessions)
  const useIndexMatch =
    /^(?:open|use|activate|switch\s+to|connect(?:\s+me)?\s+to|go\s+to|jump\s+to|move\s+to|put\s+me\s+in|select|resume)\s+(?:the\s+)?(?:(?:session|result|number|option)\s+)?(#?\d+|one|two|three|four|five|six|seven|eight|nine|ten|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|1st|2nd|3rd|4th|5th|6th|7th|8th|9th|10th)(?:\s+(?:one|session|result))?$/.exec(clean);
  if (useIndexMatch) {
    const idx = parseSpokenIndex(useIndexMatch[1]);
    if (idx) {
      return { kind: "use", commandText: `/use ${idx}`, isControlCommand: true, selection: idx };
    }
  }
  if (/^(?:open|use|activate|switch\s+to|connect(?:\s+me)?\s+to)\s+(?:the\s+)?current\s+(?:session|one)$/.test(clean)) {
    return { kind: "use", commandText: "/use current", isControlCommand: true, selection: "current" };
  }

  // "connect to the other antigravity session" / "switch to my other session" / "open the latest claude session"
  const otherSessionMatch =
    /^(?:open|activate|switch\s+to|connect(?:\s+me)?\s+to|go\s+to|jump\s+to|move\s+to|put\s+me\s+in|resume)\s+(?:the\s+|my\s+)?(?:other|latest|newest|most\s+recent|recent)\s+(?:(claude|codex|hermes|antigravity|anti-gravity|gemini)\s+)?(?:session|chat|conversation)$/.exec(clean);
  if (otherSessionMatch) {
    const rawProv = otherSessionMatch[1]?.replace("-", "");
    const provider = rawProv === "gemini" ? "antigravity" : (rawProv as "claude" | "codex" | "hermes" | "antigravity" | undefined);
    return {
      kind: "switch_other_session",
      commandText: "/sessions",
      isControlCommand: true,
      ...(provider ? { provider } : {}),
    };
  }

  // Explicit search / find sessions
  const findMatch =
    /^(?:find|search|look\s+for|look\s+up)\s+(?:for\s+)?(?:(?:a|my|the|all)\s+)?(?:sessions?|chats?|conversations?)\s+(?:about|for|on|with|where|mentioning|called|named|titled)\s+(.+)$/i.exec(noTrail) ||
    /^(?:find|search)\s+(?:the\s+|my\s+)?(.+?)\s+(?:sessions?|chats?|conversations?)$/i.exec(noTrail) ||
    /^\/(?:find|search)\s+(.+)$/i.exec(noTrail);
  if (findMatch) {
    const query = cleanQueryPhrase(findMatch[1]);
    if (query) {
      return { kind: "find", commandText: `/find ${query}`, isControlCommand: true, query };
    }
  }

  // Provider switch (before find_and_open so "switch to claude" stays a provider switch!)
  const switchProviderMatch = /^(?:switch\s+to|connect(?:\s+me)?\s+to|use|change\s+to)\s+(claude|codex|hermes|antigravity|anti-gravity|gemini)(?:\s+(?:and\s+)?(.+))?$/i.exec(noTrail);
  if (switchProviderMatch) {
    const rawTarget = switchProviderMatch[1].toLowerCase().replace("-", "");
    const provider = (rawTarget === "gemini" ? "antigravity" : rawTarget) as "claude" | "codex" | "hermes" | "antigravity";
    const followUp = switchProviderMatch[2]?.trim();
    if (provider === "antigravity") {
      return {
        kind: "switch_provider",
        commandText: "/provider antigravity",
        isControlCommand: !followUp,
        provider,
        ...(followUp ? { followUp } : {}),
      };
    }
    return {
      kind: "switch_provider",
      commandText: followUp ? `/${provider} ${followUp}` : `/${provider}`,
      isControlCommand: !followUp,
      provider,
      ...(followUp ? { followUp } : {}),
    };
  }

  // One-step find + activate ("open my video editor session", "connect to the session about feeld")
  const findAndOpenMatch =
    /^(?:open|activate|switch\s+to|connect(?:\s+me)?\s+to|go\s+to|jump\s+to|move\s+to|pull\s+up|put\s+me\s+in|take\s+me\s+to|resume|load)\s+(?:the\s+|my\s+)?(?:session|chat|conversation)\s+(?:about|for|on|with|where|called|named|titled)\s+(.+)$/i.exec(noTrail) ||
    /^(?:open|activate|switch\s+to|connect(?:\s+me)?\s+to|go\s+to|jump\s+to|move\s+to|pull\s+up|put\s+me\s+in|take\s+me\s+to|resume|load)\s+(?:the\s+|my\s+)?(.+?)\s+(?:session|chat|conversation)$/i.exec(noTrail);
  if (findAndOpenMatch) {
    const query = cleanQueryPhrase(findAndOpenMatch[1]);
    if (query && !/^(?:claude|codex|hermes|antigravity|anti-gravity|gemini|new|previous|prev|last|next|current)$/i.test(query)) {
      return { kind: "find_and_open", commandText: `/find ${query}`, isControlCommand: true, query };
    }
  }

  return { kind: "prompt", commandText: trimmed, isControlCommand: false };
}

function formatAgeSeconds(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec} seconds`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} minute${min === 1 ? "" : "s"}`;
  const hrs = Math.round(min / 60);
  if (hrs < 24) return `${hrs} hour${hrs === 1 ? "" : "s"}`;
  const days = Math.round(hrs / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}

export function formatSessionsSnapshotForVoice(
  snapshot: VoiceSessionsSnapshot,
  options: { filter?: string; now?: number } = {},
): string {
  const now = options.now ?? Date.now();
  const filter = options.filter?.trim().toLowerCase();
  const matchesFilter = (entry: VoiceSessionEntry): boolean => {
    if (!filter) return true;
    const hay = `${entry.provider} ${entry.title} ${entry.channel} ${entry.model ?? ""}`.toLowerCase();
    return filter.split(/\s+/).every((term) => hay.includes(term));
  };

  const parts: string[] = [];
  if (!filter) {
    if (snapshot.activeSession) {
      parts.push(
        `Current WhatsApp session is ${snapshot.activeSession.provider}, ${snapshot.activeSession.title}, status ${snapshot.activeSession.status}.`,
      );
    } else {
      parts.push(`Current WhatsApp provider is ${snapshot.activeProvider}, no active session selected yet.`);
    }
  }

  const running = snapshot.running.filter(matchesFilter);
  if (running.length) {
    const items = running.map((s) => {
      const elapsed = s.startedAt ? ` running for ${formatAgeSeconds(now - s.startedAt)}` : " running";
      const actAge = s.latestActivityAt ? ` (${formatAgeSeconds(now - s.latestActivityAt)} ago)` : "";
      const act = s.latestActivity ? `, latest update${actAge}: ${s.latestActivity}` : "";
      return `${s.provider} session "${s.title}" in ${s.channel},${elapsed}${act}`;
    });
    parts.push(`Currently running (${running.length}): ${items.join(". ")}.`);
  } else if (filter) {
    parts.push(`No running sessions matched "${options.filter}".`);
  } else {
    parts.push("No sessions are currently running.");
  }

  const recentFinished = snapshot.recent
    .filter((s) => s.status !== "running" && matchesFilter(s))
    .slice(0, filter ? 5 : 4);
  if (recentFinished.length) {
    const items = recentFinished.map((s) => {
      const ago = s.updatedAt ? ` ${formatAgeSeconds(now - s.updatedAt)} ago` : "";
      const errNote = s.status === "failed" && s.error ? ` (${s.error.slice(0, 80)})` : "";
      const actNote = s.latestActivity ? `, last note: ${s.latestActivity.slice(0, 120)}` : "";
      return `${s.provider} "${s.title}" is ${s.status}${errNote}${ago}${actNote}`;
    });
    parts.push(`Recent sessions: ${items.join(". ")}.`);
  }

  return parts.join(" ");
}

export function formatSearchResultForVoice(result: VoiceSessionSearchResult, now = Date.now()): string {
  if (result.status !== "ready" || result.matches.length === 0) {
    return result.message;
  }
  const shown = result.matches.slice(0, 5);
  const lines = shown.map((m) => {
    const ago = m.updatedAt ? `, updated ${formatAgeSeconds(now - m.updatedAt)} ago` : "";
    const snippet = m.snippet ? ` Snippet: ${m.snippet}` : "";
    return `Number ${m.index}: ${m.provider}, ${m.title}${ago}.${snippet}`;
  });
  return `${result.message} ${lines.join(" ")} Say open number 1 through ${shown.length} to activate one.`;
}

export function formatSessionListForVoice(list: VoiceSessionListResult, now = Date.now()): string {
  const parts: string[] = [];
  if (list.active) {
    parts.push(`Current session: ${list.active.provider}, ${list.active.title}.`);
  }
  const shown = list.items.slice(0, 6);
  if (shown.length) {
    const lines = shown.map((m) => {
      const ago = m.updatedAt ? ` (${formatAgeSeconds(now - m.updatedAt)} ago)` : "";
      return `Number ${m.index}: ${m.provider}, ${m.title}${ago}`;
    });
    parts.push(`Other recent sessions: ${lines.join(". ")}. Say open number 1 through ${shown.length} to switch.`);
  } else if (!list.active) {
    return list.message;
  }
  return parts.join(" ");
}

/** Compares two live session snapshots to generate proactive speakable alerts when
 * background or other-chat sessions finish, fail, or abort, plus quiet commentary updates
 * whenever any running session reports new intermediate progress. */
export function diffSessionSnapshotsForVoice(
  prev: VoiceSessionsSnapshot | undefined,
  next: VoiceSessionsSnapshot,
  suppressForegroundId?: string,
): {
  speakable: string[];
  quietUpdates: string[];
  contextChanged: boolean;
  /** The same texts with their session, so one that was already announced can be skipped. */
  finished: Array<{ sessionId: string; text: string }>;
  activity: Array<{ sessionId: string; text: string }>;
} {
  if (!prev) return { speakable: [], quietUpdates: [], contextChanged: true, finished: [], activity: [] };
  const finished: Array<{ sessionId: string; text: string }> = [];
  const activity: Array<{ sessionId: string; text: string }> = [];
  const prevRunningById = new Map(prev.running.map((s) => [s.id, s]));
  const nextRunningIds = new Set(next.running.map((s) => s.id));
  const nextRecentById = new Map(next.recent.map((s) => [s.id, s]));

  for (const wasRunning of prev.running) {
    if (nextRunningIds.has(wasRunning.id)) continue;
    // Skip the active foreground WhatsApp session currently being streamed by the voice tap.
    if (suppressForegroundId && wasRunning.id === suppressForegroundId && wasRunning.isCurrentChat && wasRunning.isSelected) {
      continue;
    }
    const latest = nextRecentById.get(wasRunning.id);
    const name = `your ${wasRunning.agent ?? wasRunning.provider} session "${wasRunning.title}"`;
    let outcome = `${name} in ${wasRunning.channel} finished.`;
    if (latest?.status === "failed") {
      outcome = isQuotaOrUsageLimitError(latest.error) || isQuotaOrUsageLimitError(latest.latestActivity)
        ? `${name} in ${wasRunning.channel} hit its usage limit. Say if you want me to continue it on another provider.`
        : `${name} in ${wasRunning.channel} failed${latest.error ? `: ${latest.error.slice(0, 100)}` : ""}.`;
    } else if (latest?.status === "aborted") {
      outcome = `${name} was stopped.`;
    }
    finished.push({ sessionId: wasRunning.id, text: `Session update: ${outcome}` });
  }

  // Quietly feed intermediate progress from every running session (background & Telegram)
  // so GPT-Live can see what each session is doing without speaking unprompted.
  for (const running of next.running) {
    if (!running.latestActivity) continue;
    if (suppressForegroundId && running.id === suppressForegroundId && running.isCurrentChat && running.isSelected) {
      continue;
    }
    const before = prevRunningById.get(running.id);
    if (!before || before.latestActivity !== running.latestActivity) {
      activity.push({
        sessionId: running.id,
        text: `Intermediate progress (${running.provider} "${running.title}" in ${running.channel}): ${running.latestActivity}`,
      });
    }
  }

  const prevSig = `${prev.activeSession?.id ?? ""}|${prev.running.map((s) => `${s.id}:${s.latestActivity ?? ""}`).sort().join(",")}`;
  const nextSig = `${next.activeSession?.id ?? ""}|${next.running.map((s) => `${s.id}:${s.latestActivity ?? ""}`).sort().join(",")}`;
  return {
    speakable: finished.map(entry => entry.text),
    quietUpdates: activity.map(entry => entry.text),
    contextChanged: prevSig !== nextSig,
    finished,
    activity,
  };
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  try {
    const parts = token.split(".");
    if (parts.length < 2) return {};
    const b64 = parts[1] + "=".repeat((4 - (parts[1].length % 4)) % 4);
    return JSON.parse(Buffer.from(b64, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Read the freshest non-expired Codex/ChatGPT OAuth access token without rotating refresh tokens. */
export function resolveCodexSubscriptionToken(): { token: string; accountId?: string; residency?: string } | undefined {
  const candidates = [
    process.env.CODEX_HOME ? path.join(process.env.CODEX_HOME, "auth.json") : "",
    path.join(os.homedir(), ".codex", "auth.json"),
    process.env.HERMES_HOME ? path.join(process.env.HERMES_HOME, "auth.json") : "",
    path.join(os.homedir(), ".hermes", "auth.json"),
  ].filter(Boolean);

  let bestToken = "";
  let bestExp = -1;
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
      let access = "";
      if (typeof data?.tokens?.access_token === "string") access = data.tokens.access_token.trim();
      else if (typeof data?.providers?.["openai-codex"]?.tokens?.access_token === "string") {
        access = data.providers["openai-codex"].tokens.access_token.trim();
      }
      if (!access) continue;
      const payload = decodeJwtPayload(access);
      const exp = typeof payload.exp === "number" ? payload.exp : 0;
      if (exp > bestExp) { bestToken = access; bestExp = exp; }
    } catch {
      continue;
    }
  }
  if (!bestToken) return undefined;
  const payload = decodeJwtPayload(bestToken);
  const auth = (payload["https://api.openai.com/auth"] ?? {}) as Record<string, unknown>;
  return {
    token: bestToken,
    accountId: typeof auth.chatgpt_account_id === "string" ? auth.chatgpt_account_id : undefined,
    residency: typeof auth.chatgpt_data_residency === "string"
      ? auth.chatgpt_data_residency
      : typeof auth.chatgpt_compute_residency === "string" ? auth.chatgpt_compute_residency : undefined,
  };
}

/** Build a standard 12-byte RFC 3550 RTP packet carrying one Opus payload. */
export function buildRtpPacket(payload: Buffer, seq: number, timestamp: number, ssrc: number, payloadType = OPUS_PAYLOAD_TYPE): Buffer {
  const header = Buffer.allocUnsafe(12);
  header[0] = 0x80; // V=2, P=0, X=0, CC=0
  header[1] = payloadType & 0x7f;
  header.writeUInt16BE(seq & 0xffff, 2);
  header.writeUInt32BE(timestamp >>> 0, 4);
  header.writeUInt32BE(ssrc >>> 0, 8);
  return Buffer.concat([header, payload]);
}

export function extractOpusPayloadType(sdp: string): number {
  const match = /a=rtpmap:(\d+)\s+opus\/48000/i.exec(sdp);
  if (!match) return OPUS_PAYLOAD_TYPE;
  const pt = Number(match[1]);
  return Number.isInteger(pt) && pt >= 96 && pt <= 127 ? pt : OPUS_PAYLOAD_TYPE;
}

/** Extract the raw Opus payload from an incoming RFC 3550 RTP packet, strictly rejecting
 * RTCP packets (RFC 5761 PT 192-223 multiplexed on rtcp-mux tracks) and non-Opus payloads. */
export function parseRtpPayload(packet: Buffer, expectedPayloadType = OPUS_PAYLOAD_TYPE): Buffer | undefined {
  if (packet.length < 12) return undefined;
  if ((packet[0] >> 6) !== 2) return undefined;
  // RFC 5761: RTCP packets (SR=200, RR=201, SDES=202, BYE=203, APP=204, RTPFB=205, PSFB=206)
  // share the WebRTC media track under a=rtcp-mux. Feeding them to Opus causes a ~1s click!
  if (packet[1] >= 192 && packet[1] <= 223) return undefined;
  const payloadType = packet[1] & 0x7f;
  if (payloadType !== expectedPayloadType) return undefined;
  const csrcCount = packet[0] & 0x0f;
  const hasExtension = (packet[0] & 0x10) !== 0;
  const hasPadding = (packet[0] & 0x20) !== 0;
  let offset = 12 + csrcCount * 4;
  if (hasExtension) {
    if (packet.length < offset + 4) return undefined;
    const extLenWords = packet.readUInt16BE(offset + 2);
    offset += 4 + extLenWords * 4;
  }
  let end = packet.length;
  if (hasPadding && end > offset) {
    const padLen = packet[end - 1];
    if (padLen === 0 || padLen > end - offset) return undefined;
    end -= padLen;
  }
  if (offset >= end) return undefined;
  return packet.subarray(offset, end);
}

export function needsCoordinatorClassification(utterance: string): boolean {
  return /\b(session|sessions|chat|chats|conversation|conversations|thread|threads|switch|connect|transfer|return|coordinator|direct mode|open|pull up|jump|move|find|search|look up|earlier|previous|other|coding|telegram|whatsapp|claude|codex|hermes|antigravity|anti-gravity|gemini|social|instagram|facebook|tiktok|running|background|status|progress|how is .* going|how's .* going|done|finished|new topic|different topic|different task|separate|unrelated|fresh|start a new|meanwhile|also .* (?:want|need|ask|tell|check|order|respond)|voice|voices|stop|cancel|abort)\b/i.test(utterance);
}

/** Fast LLM session coordinator on the user's existing ChatGPT subscription ($0 extra API cost).
 * Resolves natural conversational phrasing ("Hey audio sounds great, maybe connect me to that coding
 * session from earlier") into exact TeleCode actions using the live session list and context. */
export async function classifyVoiceIntentWithCodex(params: {
  utterance: string;
  activeSession?: string;
  recentSessions: Array<{ index: number; provider: string; title: string }>;
  runningSessions: Array<{ provider: string; title: string; channel: string }>;
  recentExchange: Array<{ speaker: string; text: string }>;
  isOwner: boolean;
  allowedGuestAgents?: string[];
}): Promise<VoiceRouteResult | undefined> {
  const creds = resolveCodexSubscriptionToken();
  if (!creds) return undefined;

  const listLines = params.recentSessions.length
    ? params.recentSessions.slice(0, 12).map((s) => `${s.index}: [${s.provider}] ${s.title}`).join("\n")
    : "(none)";
  const runLines = params.runningSessions.length
    ? params.runningSessions.slice(0, 8).map((s) => `[${s.provider}] ${s.title} (${s.channel})`).join("\n")
    : "(none)";
  const exchangeLines = params.recentExchange.length
    ? params.recentExchange.slice(-4).map((e) => `${e.speaker}: ${e.text}`).join("\n")
    : "(none)";

  const instructions = [
    "You are TeleCode's fast voice intent router. Return ONLY one compact JSON object with NO markdown and NO extra text.",
    'Schema: {"action":"prompt"|"use_index"|"find"|"open_session"|"list_sessions"|"all_status"|"new_session"|"switch_provider"|"stop"|"voice","index":number|null,"query":string|null,"provider":"claude"|"codex"|"hermes"|"antigravity"|null,"prompt":string|null,"filter":string|null,"voice":string|null}',
    "Rules:",
    "- If the user wants to switch to, connect to, open, or continue one of the numbered recent sessions listed below (even after a casual intro!), return action='use_index' with its exact integer index.",
    "- If the user wants to find or open a past session NOT clearly in the numbered list, return action='open_session' (to open directly) or action='find' (to search & list) with clean search keywords in 'query'.",
    "- If the user wants to hear what sessions exist, return action='list_sessions'.",
    "- If the user asks what is running, how background/other sessions are doing, or whether a session finished, return action='all_status' with optional 'filter'.",
    "- If the user explicitly asks for a new/fresh session OR clearly pivots to a brand-new unrelated task that does not belong in the active session, return action='new_session' with optional 'provider' and the clean task text in 'prompt'.",
    "- If the user asks to switch AI provider (claude, codex, hermes, antigravity), return action='switch_provider' with 'provider' and optional 'prompt'.",
    "- If the user wants to stop/cancel the running task, return action='stop'.",
    "- If the user asks to list or change the call voice, return action='voice' with optional 'voice' name.",
    "- For any normal question, task, or continuation belonging in the current active session, return action='prompt'.",
    params.isOwner ? "" : `Guest restriction: allowed agents are ${(params.allowedGuestAgents ?? []).join(", ")}; never return voice changes.`,
  ].filter(Boolean).join("\n");

  const userInput = [
    `Active session: ${params.activeSession || "(none)"}`,
    `Numbered recent sessions:\n${listLines}`,
    `Currently running sessions:\n${runLines}`,
    `Recent spoken exchange:\n${exchangeLines}`,
    `User just said: ${params.utterance}`,
  ].join("\n\n");

  const headers: Record<string, string> = {
    Authorization: `Bearer ${creds.token}`,
    "Content-Type": "application/json",
    originator: "codex_cli_rs",
  };
  if (creds.accountId) headers["ChatGPT-Account-ID"] = creds.accountId;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4_500);
  try {
    const res = await fetch(CODEX_RESPONSES_URL, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: CHATGPT_COORDINATOR_MODEL,
        store: false,
        stream: true,
        reasoning: { effort: "none" },
        instructions,
        input: [{ role: "user", content: userInput }],
      }),
    });
    if (!res.ok) return undefined;
    const raw = await res.text();
    let out = "";
    for (const line of raw.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      try {
        const ev = JSON.parse(line.slice(6)) as { type?: string; delta?: string };
        if (ev.type === "response.output_text.delta" && typeof ev.delta === "string") out += ev.delta;
      } catch {}
    }
    const jsonMatch = /\{[\s\S]*\}/.exec(out);
    if (!jsonMatch) return undefined;
    const parsed = JSON.parse(jsonMatch[0]) as {
      action?: string;
      index?: number | null;
      query?: string | null;
      provider?: string | null;
      prompt?: string | null;
      filter?: string | null;
      voice?: string | null;
    };
    const prov = parsed.provider && ["claude", "codex", "hermes", "antigravity"].includes(parsed.provider)
      ? (parsed.provider as "claude" | "codex" | "hermes" | "antigravity")
      : undefined;
    const followUp = typeof parsed.prompt === "string" && parsed.prompt.trim() ? parsed.prompt.trim() : undefined;
    const query = typeof parsed.query === "string" && parsed.query.trim() ? parsed.query.trim() : undefined;
    const filter = typeof parsed.filter === "string" && parsed.filter.trim() ? parsed.filter.trim() : undefined;

    switch (parsed.action) {
      case "use_index":
        if (typeof parsed.index === "number" && Number.isInteger(parsed.index) && parsed.index >= 1) {
          return {
            kind: "use",
            commandText: `/use ${parsed.index}`,
            isControlCommand: !followUp,
            selection: String(parsed.index),
            ...(followUp ? { followUp } : {}),
          };
        }
        return undefined;
      case "find":
        return query ? { kind: "find", commandText: `/find ${query}`, isControlCommand: true, query } : undefined;
      case "open_session":
        return query ? { kind: "find_and_open", commandText: `/find ${query}`, isControlCommand: true, query } : undefined;
      case "list_sessions":
        return { kind: "sessions", commandText: "/sessions", isControlCommand: true };
      case "all_status":
        return { kind: "all_status", commandText: "/status", isControlCommand: true, ...(filter ? { filter } : {}) };
      case "new_session":
        return {
          kind: "new",
          commandText: prov ? `/new ${prov}` : "/new",
          isControlCommand: !followUp,
          ...(prov ? { provider: prov } : {}),
          ...(followUp ? { followUp } : {}),
        };
      case "switch_provider":
        if (!prov) return undefined;
        return {
          kind: "switch_provider",
          commandText: prov === "antigravity" ? "/provider antigravity" : (followUp ? `/${prov} ${followUp}` : `/${prov}`),
          isControlCommand: !followUp,
          provider: prov,
          ...(followUp ? { followUp } : {}),
        };
      case "stop":
        return { kind: "stop", commandText: "/stop", isControlCommand: true };
      case "voice": {
        const v = typeof parsed.voice === "string" && parsed.voice.trim() ? parsed.voice.trim().toLowerCase() : undefined;
        return { kind: "voice", commandText: v ? `/voice ${v}` : "/voice", isControlCommand: true, ...(v ? { voice: v } : {}) };
      }
      case "prompt":
      default:
        return undefined;
    }
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

export async function openGptLiveWebRtc(
  sdpOffer: string,
  instructions: string,
  voiceName?: string,
  initialContext?: string,
  signal?: AbortSignal,
): Promise<{ sdpAnswer: string; callId: string }> {
  const creds = resolveCodexSubscriptionToken();
  if (!creds) throw new Error("No ChatGPT/Codex OAuth token found for GPT-Live.");
  const callId = randomUUID();
  const session: Record<string, unknown> = {
    model: CHATGPT_LIVE_MODEL,
    instructions,
    delegation: { type: "client" },
  };
  if (initialContext?.trim()) {
    session.initial_items = [
      {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: initialContext.trim().slice(0, 2000) }],
      },
    ];
  }
  const v = voiceName?.trim().toLowerCase();
  if (v && CHATGPT_LIVE_VOICE_SET.has(v)) {
    session.audio = { output: { voice: v } };
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${creds.token}`,
    "Content-Type": "application/json",
    "User-Agent": "HermesAgent/1.0.4",
    originator: "hermes-agent",
    "OpenAI-Alpha": "quicksilver=v2",
    "session-id": callId,
    "thread-id": callId,
    "x-session-id": callId,
  };
  if (creds.accountId) headers["ChatGPT-Account-ID"] = creds.accountId;
  if (creds.residency) headers["x-openai-internal-codex-residency"] = creds.residency;

  const response = await fetch(CODEX_REALTIME_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({ sdp: sdpOffer, session }),
    signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
  });
  const answer = await response.text();
  if (!response.ok || !answer.startsWith("v=0")) {
    throw new Error(`GPT-Live call setup failed (HTTP ${response.status}): ${answer.slice(0, 240)}`);
  }
  return { sdpAnswer: answer, callId };
}

/** Bridges incoming owner 1:1 WhatsApp voice calls (baileys-voip) directly to GPT-Live
 * (gpt-live-1.1-codex on the owner's ChatGPT subscription) and delegates straight into the
 * owner's currently active TeleCode WhatsApp session (Codex, Claude, Antigravity, or Hermes). */
export class WhatsAppVoiceLiveBridge {
  private disposed = false;
  private readonly activeCalls = new Map<string, { close(): void }>();

  constructor(
    private readonly config: WhatsAppConfig,
    private readonly coreAgent: WhatsAppCoreAgent,
    private readonly debugLogPath?: string,
  ) {}

  /** Times, lengths and tool names only, never what was said. Always on, so lag can be traced afterwards. */
  private logVoiceDebug(entry: Record<string, unknown>): void {
    if (!this.debugLogPath || this.config.voiceCalls?.diagnostics === false) return;
    try {
      mkdirSync(path.dirname(this.debugLogPath), { recursive: true, mode: 0o700 });
      if (existsSync(this.debugLogPath) && statSync(this.debugLogPath).size > 1_000_000) {
        renameSync(this.debugLogPath, this.debugLogPath + ".1");
      }
      appendFileSync(this.debugLogPath, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 });
    } catch {}
  }

  async handleIncomingCall(
    offer: IncomingCall,
    resolvePn: (jid?: string | null) => string | undefined,
  ): Promise<void> {
    const callerCandidate = offer.callerPn ?? resolvePn(offer.caller) ?? offer.caller;
    const auth = authorizeIncomingVoiceCall(callerCandidate, this.config, {
      isGroup: offer.isGroup,
      isVideo: offer.isVideo,
    });
    if (!auth.allowed) {
      // Do NOT reject non-allowed, group, or video calls; leave them untouched so
      // ordinary personal calls continue ringing the phone normally without answering.
      console.log(`Ignored WhatsApp voice call from ${offer.callerPn ?? offer.caller} (${auth.reason}).`);
      return;
    }

    const existing = this.activeCalls.get(auth.chat);
    if (existing) {
      existing.close();
      this.activeCalls.delete(auth.chat);
    }

    console.log(
      `Accepting authorized ${auth.isOwner ? "owner" : `guest (${auth.guest?.name ?? auth.guest?.number})`} WhatsApp voice call from +${jidNumber(auth.chat)}...`,
    );
    const call = await offer.accept();
    await this.bridgeCall(call, auth.chat, auth.isOwner, auth.guest);
  }

  /** Attach an outbound 1:1 WhatsApp voice call (ringing an authorized owner/guest) to GPT-Live once answered. */
  handleOutgoingCall(call: Call, targetChat: string, options?: VoiceCallOptions): void {
    const auth = authorizeIncomingVoiceCall(targetChat, this.config);
    if (!auth.allowed) {
      console.warn(`Refused outbound WhatsApp voice call to unauthorized target ${targetChat} (${auth.reason}).`);
      void call.hangup().catch(() => {});
      return;
    }
    const existing = this.activeCalls.get(auth.chat);
    if (existing) {
      existing.close();
      this.activeCalls.delete(auth.chat);
    }
    console.log(`Placing outbound WhatsApp voice call to +${jidNumber(auth.chat)} (callId=${call.id})...`);
    void this.bridgeCall(call, auth.chat, auth.isOwner, auth.guest, options)
      .catch((err) => {
        console.warn(`Outbound WhatsApp voice call to +${jidNumber(auth.chat)} did not connect: ${err instanceof Error ? err.message : String(err)}`);
        void call.hangup().catch(() => {});
      });
  }

  private async bridgeCall(
    call: Call,
    callerChat: string,
    isOwner: boolean,
    guest?: WhatsAppGuest,
    callOptions?: VoiceCallOptions,
  ): Promise<void> {
    const callerContextKey = this.coreAgent.getContextKey(callerChat) ?? "";
    const coordinator = this.coreAgent.getCoordinator();
    // Owner shares the persistent unified "owner" Coordinator timeline across Telegram, WhatsApp, and Voice.
    // Guests are strictly isolated to their own per-guest key.
    const callConvKey = isOwner ? "owner" : `guest:${callerContextKey}`;
    const initialSnap = callOptions?.attachedContextKey
      ? this.coreAgent.getSessionsSnapshotByContextKey(callOptions.attachedContextKey)
      : this.coreAgent.getSessionsSnapshot(callerChat);

    let callMode: "direct" | "coordinator" = callOptions?.initialMode ?? (isOwner ? "coordinator" : "direct");
    let attachedContextKey = callOptions?.attachedContextKey ?? callerContextKey;
    let attachedSessionId = callMode === "direct" ? (callOptions?.attachedSessionId ?? initialSnap?.activeSession?.id) : undefined;
    let attachedTitle = callMode === "direct" ? (callOptions?.attachedTitle ?? initialSnap?.activeSession?.title) : undefined;
    let attachedAgent = callMode === "direct" ? (callOptions?.attachedAgent ?? initialSnap?.activeSession?.agent ?? initialSnap?.activeSession?.provider) : undefined;
    let previousSessionId: string | undefined;

    const activeInfo = callMode === "coordinator"
      ? "Coordinator mode (session-agnostic across all permitted agents and sessions)"
      : attachedTitle
        ? `Direct mode attached to ${attachedAgent ?? "active"} session "${attachedTitle}"`
        : this.coreAgent.describeActiveSession(callerChat);
    const openingMessage = callOptions?.message?.trim().slice(0, 2000) || "";
    const persona = isOwner
      ? [
          VOICE_PERSONA,
          `Active call mode: ${callMode}. Active session context: ${activeInfo}.`,
          this.config.voiceCalls?.instructions?.trim() || "",
        ].filter(Boolean).join("\n\n")
      : [
          buildGuestVoicePersona(guest!),
          `Active session context: ${activeInfo}`,
        ].filter(Boolean).join("\n\n");

    const setupStarted = Date.now();
    const abort = new AbortController();
    const pc = new nodeDataChannel.PeerConnection("telecode-gpt-live", {
      iceServers: ["stun:stun.l.google.com:19302"],
    });
    const ssrc = randomBytes(4).readUInt32BE(0) || 0x12345678;
    const audioDesc = new nodeDataChannel.Audio("audio", "SendRecv");
    audioDesc.addOpusCodec(OPUS_PAYLOAD_TYPE);
    audioDesc.addSSRC(ssrc, "telecode-voice");
    const audioTrack = pc.addTrack(audioDesc);
    const dc = pc.createDataChannel("oai-events");

    // Gather candidates during ringing. Do not send credentials, user audio or
    // session information to GPT until the authorized call really is active.
    let iceTimer: NodeJS.Timeout | undefined;
    let finishIce: () => void = () => {};
    const gathered = new Promise<void>((resolve) => {
      finishIce = () => { clearTimeout(iceTimer); resolve(); };
      iceTimer = setTimeout(finishIce, 3_000);
      pc.onGatheringStateChange(state => { if (state === "complete") finishIce(); });
    });
    try {
      pc.setLocalDescription();
      await entersState(call, CallStatus.Active, call.direction === "outgoing" ? 45_000 : 30_000);
      const current = authorizeIncomingVoiceCall(callerChat, this.config);
      if (!current.allowed || current.isOwner !== isOwner || !callerContextKey ||
          this.coreAgent.getContextKey(callerChat) !== callerContextKey || this.disposed) {
        throw new Error("The call is no longer authorized.");
      }
    } catch (error) {
      finishIce();
      pc.close();
      void call.hangup().catch(() => {});
      throw error;
    }
    const answered = Date.now();
    const audio = new LiveAudio();
    const player = createAudioPlayer();
    call.subscribe(player);
    player.play(audio);
    const opusEnc = new OpusScript(PCM_SAMPLE_RATE, 1, OpusScript.Application.VOIP);
    const opusDec = new OpusScript(PCM_SAMPLE_RATE, 1, OpusScript.Application.VOIP);
    const inPcm = call.receiver.subscribe();
    let decodeErrors = 0;
    let inputErrors = 0;
    let readyMs: number | undefined;
    let startupWatch: NodeJS.Timeout | undefined;
    let seq = randomBytes(2).readUInt16BE(0);
    let rtpTs = randomBytes(4).readUInt32BE(0);
    let negotiatedOpusPt = OPUS_PAYLOAD_TYPE;
    let pcmRemainder = Buffer.alloc(0);
    let closed = false;
    let eventCounter = 0;
    let transcriptBuffer = "";
    const handledDelegations = new Set<string>();
    let activeDelegationId: string | null = null;
    let activeDelegationStartedAt = 0;
    let unsubTap: (() => void) | undefined;
    let unsubJobs: (() => void) | undefined;
    const announcedAt = new Map<string, number>();
    let runningLine = "";
    let watchTicks = 0;
    let callerSpokeAt = 0;
    let replySentAt = 0;
    let sessionWatchTimer: NodeJS.Timeout | undefined;
    let settleTimer: NodeJS.Timeout | undefined;
    let heldDelegation: { id: string | null; text?: string; firstAt: number } | undefined;
    let greetingSent = false;
    let lastSnapshot = this.coreAgent.getSessionsSnapshot(callerChat);
    let foregroundTurnRunning = false;
    let turnGen = 0;
    let activeTurnGen = 0;
    let assistantTranscriptBuffer = "";
    const callerName = isOwner ? "Anthony" : (guest?.name ?? "Caller");
    const recentExchange: Array<{ speaker: string; text: string }> = [];
    const recordExchange = (speaker: string, text: string): void => {
      const clean = text.trim().slice(0, 350);
      if (!clean) return;
      const last = recentExchange.at(-1);
      if (last && last.speaker === speaker) {
        last.text = `${last.text} ${clean}`.trim().slice(-400);
      } else {
        recentExchange.push({ speaker, text: clean });
        if (recentExchange.length > 8) recentExchange.splice(0, recentExchange.length - 8);
      }
    };

    const sendWire = (event: WireEvent): void => {
      if (closed || !dc.isOpen()) return;
      for (const frame of encodeFramelessClientEvent(event)) {
        try { dc.sendMessage(JSON.stringify(frame)); } catch {}
      }
    };

    const sendSpeakable = (content: string, delegationId: string | null): void => {
      if (!content.trim()) return;
      sendWire({
        type: "session.commentary.append",
        event_id: `tc_${++eventCounter}`,
        ...(delegationId ? { delegation_id: delegationId } : {}),
        content: content.slice(0, 4000),
      });
    };

    const sendQuietContext = (content: string, delegationId: string | null = null): void => {
      if (!content.trim()) return;
      sendWire({
        type: "session.instructions.append",
        event_id: `ctx_${++eventCounter}`,
        ...(delegationId ? { delegation_id: delegationId } : {}),
        content: content.slice(0, 2000),
      });
    };

    /** Reaches the caller either way: spoken during the call, as a chat message once it ended. */
    const tell = (text: string, delegationId: string | null): void => {
      if (!closed) return sendSpeakable(text, delegationId);
      void this.coreAgent.sendText(callerChat, text).catch((err) => {
        console.warn(`Could not deliver a voice reply after the call: ${err instanceof Error ? err.message : String(err)}`);
      });
    };

    const announcer = new VoiceAnnouncer({
      say: (text) => sendSpeakable(text, null),
      note: (text) => sendQuietContext(text),
      busy: () => turns.busy,
    });

    const cleanup = () => {
      if (closed) return;
      closed = true;
      // A request spoken just before hanging up is still carried out, unless TeleCode itself stops.
      if (this.disposed) turns.cancel();
      if (sessionWatchTimer) { clearInterval(sessionWatchTimer); sessionWatchTimer = undefined; }
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = undefined; }
      unsubTap?.();
      unsubJobs?.();
      try { inPcm.destroy(); } catch {}
      abort.abort();
      finishIce();
      clearTimeout(startupWatch);
      this.logVoiceDebug({ event: "media_end", readyMs, durationMs: Date.now() - answered,
        firstAudioMs: audio.firstAudioAt && audio.firstAudioAt - answered, silentFrames: audio.silentFrames,
        peakQueueMs: audio.peakMs, overflows: audio.overflows, stalePackets: audio.stalePackets,
        decodeErrors, inputErrors, dropped: call.stats?.().framesDropped });
      try { player.stop(); } catch {}
      try { dc.close(); } catch {}
      try { pc.close(); } catch {}
      try { opusEnc.delete(); } catch {}
      try { opusDec.delete(); } catch {}
      try { void call.hangup().catch(() => {}); } catch {}
      if (this.activeCalls.get(callerChat)?.close === cleanup) this.activeCalls.delete(callerChat);
      console.log(`WhatsApp GPT-Live voice call ended (${callerChat}).`);
    };
    this.activeCalls.set(callerChat, { close: cleanup });

    startupWatch = setTimeout(cleanup, 40_000);
    player.on("error", cleanup);
    dc.onClosed(cleanup);
    dc.onOpen(() => {
      if (closed) return;
      clearTimeout(startupWatch);
      readyMs = Date.now() - answered;
      this.logVoiceDebug({ event: "media_ready", readyMs, ringingMs: answered - setupStarted });
      // The overview already went along with the call setup. This adds what the sessions found.
      const snap = this.coreAgent.getSessionsSnapshot(callerChat);
      if (snap) {
        lastSnapshot = snap;
        runningLine = formatRunningForVoice(snap);
        for (const result of formatRecentResultsForVoice(snap)) sendQuietContext(result);
      }
    });

    // Event-driven job completions (covers Telegram, WhatsApp, AND private #work-* Coordinator lanes!)
    // Delivers the actual concrete outcome immediately instead of waiting for the 2.5s poller.
    unsubJobs = this.coreAgent.subscribeJobs(callerChat, (sessionId, text) => {
      if (closed || !dc.isOpen() || !text.trim()) return;
      if (foregroundTurnRunning && lastSnapshot?.activeSession?.id === sessionId && lastSnapshot.activeSession.isCurrentChat) {
        return;
      }
      announcedAt.set(sessionId, Date.now());
      announcer.result(sessionId, text);
    }, (sessionId, text) => {
      if (!closed && dc.isOpen()) announcer.update(sessionId, text);
    });

    sessionWatchTimer = setInterval(() => {
      if (closed || !dc.isOpen()) return;
      announcer.tick();
      if (++watchTicks % 5) return;
      const nextSnap = this.coreAgent.getSessionsSnapshot(callerChat);
      if (!nextSnap) return;
      const suppressId = foregroundTurnRunning ? nextSnap.activeSession?.id : undefined;
      const { finished, activity } = diffSessionSnapshotsForVoice(lastSnapshot, nextSnap, suppressId);
      lastSnapshot = nextSnap;
      for (const { sessionId, text } of finished) {
        if (Date.now() - (announcedAt.get(sessionId) ?? 0) < 15_000) continue;
        announcedAt.set(sessionId, Date.now());
        announcer.result(sessionId, text);
      }
      for (const { sessionId, text } of activity) announcer.background(sessionId, text);
      const line = formatRunningForVoice(nextSnap);
      if (line !== runningLine) {
        runningLine = line;
        sendQuietContext(line);
      }
    }, 500);
    sessionWatchTimer.unref?.();

    call.on("stateChange", (_oldState, newState) => {
      if (newState?.status === CallStatus.Ended) cleanup();
    });

    // Forward incoming WhatsApp 16 kHz mono s16le PCM -> Opus RTP -> OpenAI WebRTC track
    inPcm.on("data", (chunk: Buffer) => {
      if (closed) return;
      const combined = pcmRemainder.length ? Buffer.concat([pcmRemainder, chunk]) : chunk;
      const frameBytes = OPUS_FRAME_SAMPLES * 2;
      let offset = 0;
      while (offset + frameBytes <= combined.length) {
        const frame = combined.subarray(offset, offset + frameBytes);
        offset += frameBytes;
        try {
          const encoded = Buffer.from(opusEnc.encode(frame, OPUS_FRAME_SAMPLES));
          const rtp = buildRtpPacket(encoded, seq, rtpTs, ssrc, negotiatedOpusPt);
          seq = (seq + 1) & 0xffff;
          rtpTs = (rtpTs + OPUS_RTP_CLOCK_STEP) >>> 0;
          if (audioTrack.isOpen()) audioTrack.sendMessageBinary(rtp);
        } catch { inputErrors++; }
      }
      pcmRemainder = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
    });

    // Receive OpenAI WebRTC Opus RTP (filtering RTCP & non-Opus PT!) -> 16 kHz mono s16le PCM -> WhatsApp call
    audioTrack.onMessage((msg: string | Buffer | ArrayBuffer) => {
      if (closed) return;
      const raw = Buffer.isBuffer(msg) ? msg : msg instanceof ArrayBuffer ? Buffer.from(msg) : undefined;
      if (!raw) return;
      const payload = parseRtpPayload(raw, negotiatedOpusPt);
      if (!payload) return;
      const pktSeq = raw.readUInt16BE(2);
      if (!audio.acceptSequence(pktSeq)) return;
      try {
        const previous = audio.overflows;
        audio.pushAudio(Buffer.from(opusDec.decode(payload)));
        if (audio.overflows !== previous) {
          sendSpeakable("Audio playback fell behind. Ask me to repeat the last reply.", null);
        }
      } catch { decodeErrors++; }
    });

    // Tap replies produced by the caller's active TeleCode session and feed them back to GPT-Live
    unsubTap = this.coreAgent.registerVoiceTap(callerChat, (text, kind) => {
      if (closed || !text.trim()) return;
      // Ignore stale output from an aborted or superseded turn.
      if (!foregroundTurnRunning || activeTurnGen !== turnGen) return;
      const delegationId = activeDelegationId;
      if (kind === "progress") {
        // Hold quiet thinking updates for 2.5s so GPT-Live never clips its initial acknowledgement.
        if (Date.now() - activeDelegationStartedAt < 2_500) return;
        sendQuietContext(text, delegationId);
        return;
      }
      sendSpeakable(text, delegationId);
    });

    // Handles both Coordinator and Direct mode. In Direct mode `voiceState` names the focused session,
    // so follow-ups go there while unrelated requests branch off without aborting it.
    const runCoordinatorTurn = async (turn: VoiceTurn): Promise<void> => {
      // Silence on the phone sounds like a dropped line.
      const slow = setTimeout(() => {
        if (!closed && !turn.signal.aborted) sendSpeakable("Still working on that request, there is no result yet.", turn.id);
      }, 10_000);
      const earlier = [...recentExchange];
      while (earlier.at(-1)?.speaker === callerName) earlier.pop();
      try {
        const result = await coordinator!.handleTurn({
          contextKey: callerContextKey,
          utterance: turn.text,
          channel: "voice",
          conversationKey: callConvKey,
          signal: turn.signal,
          onDispatch: () => turn.commit(),
          onLateFailure: (message) => tell(message, null),
          ...(earlier.length ? { recentExchange: earlier.slice(-6).map((line) => `${line.speaker}: ${line.text}`).join("\n") } : {}),
          voiceState: {
            mode: callMode,
            ...(attachedSessionId ? { attachedSessionId } : {}),
            ...(attachedTitle ? { attachedTitle } : {}),
            ...(attachedAgent ? { attachedAgent } : {}),
            ...(previousSessionId ? { previousSessionId } : {}),
          },
        });
        if (turn.signal.aborted) return;

        const tr = result.voiceTransfer;
        if (tr?.mode === "coordinator") {
          callMode = "coordinator";
          if (attachedSessionId) previousSessionId = attachedSessionId;
          attachedContextKey = callerContextKey;
          attachedSessionId = undefined;
          attachedTitle = undefined;
          attachedAgent = undefined;
          sendQuietContext("Switched call to Coordinator mode. Background sessions continue running.");
        } else if (tr?.mode === "direct") {
          if (tr.returnPrevious || (attachedSessionId && attachedSessionId !== tr.sessionId)) {
            previousSessionId = attachedSessionId;
          }
          callMode = "direct";
          attachedContextKey = callerContextKey;
          attachedSessionId = tr.sessionId ?? attachedSessionId;
          attachedTitle = tr.title ?? attachedTitle;
          attachedAgent = tr.agent ?? tr.provider ?? attachedAgent;
          sendQuietContext(`Connected in Direct mode to ${attachedAgent ?? "session"} "${attachedTitle ?? attachedSessionId}".`);
        }

        this.logVoiceDebug({
          event: "coordinator_turn",
          callMode,
          chars: turn.text.length,
          modelUsed: result.modelUsed,
          fallbackUsed: result.fallbackUsed,
          durationMs: result.durationMs,
          tools: result.toolsExecuted.map((t) => t.tool),
          transfer: tr?.mode,
          ...(closed ? { afterCall: true } : {}),
        });
        replySentAt = Date.now();
        tell(result.reply, turn.id);
      } finally {
        clearTimeout(slow);
      }
    };
    const turns = new VoiceTurnQueue(runCoordinatorTurn, (error, turn) => {
      this.logVoiceDebug({ event: "coordinator_failed", error: error instanceof Error ? error.name : "unknown" });
      tell(describeCoordinatorFailure(error, turn.text), turn.id);
    });

    const dispatchSettledDelegation = (id: string | null, utterance: string, delegationText?: string): void => {
      const handleDelegation = async (): Promise<void> => {
        // Prefer OpenAI's single-turn transcript (delegationText), unless the current-turn
        // transcriptBuffer clearly captured the unclipped start of the same utterance.
        const rawUtt = utterance.trim();
        const rawDel = delegationText?.trim() ?? "";
        const cleanUtterance = (
          rawUtt &&
          rawDel &&
          rawUtt.length > rawDel.length &&
          rawUtt.toLowerCase().includes(rawDel.slice(0, Math.min(24, rawDel.length)).toLowerCase())
        )
          ? rawUtt
          : (rawDel || rawUtt);
        const quickRoute = resolveVoiceDelegation(cleanUtterance, delegationText);

        // Explicit bare stop: stop ONLY the currently attached session (never called on switch or steer).
        if (quickRoute.kind === "stop") {
          // "Stop" right after a request means that request, not a worker that was already busy.
          if (turns.cancel()) {
            const dutch = speaksDutch(recentExchange.filter((line) => line.speaker === callerName).map((line) => line.text).join(" "));
            sendSpeakable(dutch ? "Oké, die laatste vraag laat ik vallen. Daarvan is niets verstuurd."
              : "Okay, I dropped that last request. Nothing was sent for it.", id);
            return;
          }
          turnGen++;
          foregroundTurnRunning = false;
          const stopCtx = attachedContextKey || callerContextKey;
          if (stopCtx) {
            const stopped = await this.coreAgent.stopSession(stopCtx, { sessionId: attachedSessionId }).catch(() => undefined);
            sendSpeakable(stopped?.message || "I could not confirm a stop.", id);
          } else {
            await this.coreAgent.abort(callerChat).catch(() => {});
            sendSpeakable("Stopped.", id);
          }
          return;
        }

        if (
          coordinator &&
          callerContextKey &&
          (this.config.voiceCalls as { useCodexCoordinator?: boolean } | undefined)?.useCodexCoordinator !== false
        ) {
          if (assistantTranscriptBuffer.trim()) {
            recordExchange("TeleCode", assistantTranscriptBuffer);
            assistantTranscriptBuffer = "";
          }
          recordExchange(callerName, cleanUtterance);
          turns.add(id, cleanUtterance);
          return;
        }

        // Without a coordinator the attached session gets every request itself.
        activeDelegationId = id;
        activeDelegationStartedAt = Date.now();
        const myGen = ++turnGen;

        // Direct mode ordinary follow-up/instruction for the attached session:
        // gracefully STEER if the attached session is currently busy (NEVER abort it!), or send normally if idle.
        const finalPrompt = cleanUtterance || quickRoute.commandText;
        recordExchange(callerName, finalPrompt);
        const formattedPrompt = formatVoiceTurnForBackend(finalPrompt, recentExchange.slice(0, -1));

        if (attachedContextKey) {
          const isWhatsAppLane = attachedContextKey === callerContextKey;
          if (isWhatsAppLane) {
            activeTurnGen = myGen;
            foregroundTurnRunning = true;
          }
          try {
            const res = await this.coreAgent.sendOrSteerSession(attachedContextKey, {
              sessionId: attachedSessionId,
              prompt: formattedPrompt,
              steerIfBusy: true,
            });
            this.logVoiceDebug({
              event: "direct_dispatch",
                action: res?.action ?? null,
              ok: res?.ok ?? false,
            });
            if (res && !res.ok && turnGen === myGen) {
              sendSpeakable(res.message, id);
            } else if (res?.action === "steered" || res?.action === "queued") {
              sendQuietContext(res.message, id);
            }
          } finally {
            if (isWhatsAppLane && activeTurnGen === myGen) foregroundTurnRunning = false;
          }
          return;
        }

        activeTurnGen = myGen;
        foregroundTurnRunning = true;
        try {
          await this.coreAgent.run(
            callerChat,
            formattedPrompt,
            async (errText) => { if (turnGen === myGen) sendSpeakable(errText, id); },
            undefined,
            `voice:${id ?? randomUUID()}`,
          );
        } finally {
          if (activeTurnGen === myGen) foregroundTurnRunning = false;
        }
      };

      void handleDelegation().catch((err) => {
        sendSpeakable(`TeleCode hit an error: ${err instanceof Error ? err.message : "unknown error"}`, id);
      });
    };

    const flushHeldDelegation = (): void => {
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = undefined; }
      const held = heldDelegation;
      heldDelegation = undefined;
      const utterance = transcriptBuffer.trim();
      transcriptBuffer = "";
      if (!held || (!utterance && !held.text)) return;
      dispatchSettledDelegation(held.id, utterance, held.text);
    };

    const scheduleHeldFlush = (): void => {
      if (!heldDelegation) return;
      if (settleTimer) clearTimeout(settleTimer);
      const elapsed = Date.now() - heldDelegation.firstAt;
      const waitMs = Math.max(0, Math.min(300, 1_500 - elapsed));
      settleTimer = setTimeout(flushHeldDelegation, waitMs);
    };

    // Handle GPT-Live oai-events data channel
    dc.onMessage((raw: string | Buffer | ArrayBuffer) => {
      if (closed) return;
      const str = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : Buffer.from(raw).toString("utf8");
      let decoded: WireEvent;
      try { decoded = decodeFramelessServerEvent(JSON.parse(str) as WireEvent); } catch { return; }

      if (decoded.type === "input_audio_buffer.speech_started" || decoded.type === "response.cancelled") {
        audio.clearAudio();
        if (decoded.type === "input_audio_buffer.speech_started") announcer.callerSpoke();
      } else if (decoded.type === "session.started") {
        // Send the opening greeting cleanly ONCE on session.started (matching Hermes v1.0.4)
        // so GPT-Live speaks it in its natural voice instead of a stilted pre-start recitation.
        if (!greetingSent && openingMessage) {
          greetingSent = true;
          sendSpeakable(openingMessage, null);
        }
      } else if (decoded.type === "session.input_transcript.delta" && typeof decoded.delta === "string") {
        callerSpokeAt = Date.now();
        announcer.callerSpoke();
        if (assistantTranscriptBuffer.trim()) {
          recordExchange("TeleCode", assistantTranscriptBuffer);
          assistantTranscriptBuffer = "";
        }
        transcriptBuffer += (transcriptBuffer && !transcriptBuffer.endsWith(" ") && !decoded.delta.startsWith(" ") ? " " : "") + decoded.delta;
        if (transcriptBuffer.length > 4000) transcriptBuffer = transcriptBuffer.slice(-4000);
        // If user says a bare "stop" while a turn is running, don't wait 1.2s — flush immediately on delegation!
        if (heldDelegation) scheduleHeldFlush();
      } else if (decoded.type === "session.output_transcript.delta" && typeof decoded.delta === "string") {
        announcer.assistantSpoke();
        if (replySentAt) {
          this.logVoiceDebug({ event: "reply_spoken", afterMs: Date.now() - replySentAt });
          replySentAt = 0;
        }
        // Clear old greeting/small-talk user transcript once the assistant replies to it without delegating.
        if (!heldDelegation && transcriptBuffer.trim()) {
          recordExchange(callerName, transcriptBuffer);
          transcriptBuffer = "";
        }
        assistantTranscriptBuffer += (assistantTranscriptBuffer && !assistantTranscriptBuffer.endsWith(" ") && !decoded.delta.startsWith(" ") ? " " : "") + decoded.delta;
        if (assistantTranscriptBuffer.length > 2000) assistantTranscriptBuffer = assistantTranscriptBuffer.slice(-2000);
      } else if (decoded.type === "session.delegation.created") {
        const delObj = decoded.delegation as { id?: string; text?: string } | undefined;
        const id = delObj?.id ?? null;
        // A retransmitted event is not a second request or a fresh approval.
        if (id && handledDelegations.has(id)) return;
        if (id) handledDelegations.add(id);
        const delText = typeof delObj?.text === "string" ? delObj.text.trim() : undefined;
        this.logVoiceDebug({ event: "delegation", chars: delText?.length ?? transcriptBuffer.length,
          ...(callerSpokeAt ? { sinceSpeechMs: Date.now() - callerSpokeAt } : {}) });
        // OpenAI already includes the complete single-turn utterance in `delegation.created.item.content`.
        // Dispatch immediately (0ms delay!) whenever delText is present instead of waiting 1.2s.
        if (delText) {
          heldDelegation = { id, text: delText, firstAt: Date.now() };
          flushHeldDelegation();
          return;
        }
        heldDelegation = { id, text: heldDelegation?.text, firstAt: heldDelegation?.firstAt ?? Date.now() };
        scheduleHeldFlush();
      } else if (decoded.type === "session.closed") {
        cleanup();
      }
    });

    try {
      await gathered;
      if (closed) return;
      const offerSdp = pc.localDescription()?.sdp;
      if (!offerSdp) throw new Error("Missing local SDP after ICE gathering.");
      const callVoice = normalizeChatGptLiveVoice(callOptions?.voice) ?? this.config.voiceCalls?.voice;
      // The phone may have rung for a while, so describe the state of this moment.
      lastSnapshot = this.coreAgent.getSessionsSnapshot(callerChat) ?? lastSnapshot;
      const initialCtx = lastSnapshot ? `Initial TeleCode state: ${formatSessionsSnapshotForVoice(lastSnapshot)}` : undefined;
      const { sdpAnswer } = await openGptLiveWebRtc(offerSdp, persona, callVoice, initialCtx, abort.signal);
      if (closed) return;
      negotiatedOpusPt = extractOpusPayloadType(sdpAnswer);
      pc.setRemoteDescription(sdpAnswer, "answer");
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  close(): void {
    this.disposed = true;
    for (const active of this.activeCalls.values()) active.close();
    this.activeCalls.clear();
  }
}
