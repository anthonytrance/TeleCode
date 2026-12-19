import type { VoiceSessionsSnapshot } from "../bot.js";

/** One or more spoken requests that are answered together. */
export interface VoiceTurn {
  /** The newest delegation, which is the one GPT-Live is waiting for. */
  readonly id: string | null;
  readonly text: string;
  readonly signal: AbortSignal;
  /** Call this right before the first action. The turn then always runs to its end. */
  commit(): void;
}

interface RunningTurn {
  parts: string[];
  abort: AbortController;
  committed: boolean;
}

/** After this many additions the answer comes first, so talking on cannot postpone it forever. */
const MAX_MERGED_REQUESTS = 4;

/**
 * Keeps spoken requests in order without losing any.
 * A request that arrives before the running one did anything joins it, so a correction or
 * an afterthought counts. Once something was sent, the new request waits for its turn.
 */
export class VoiceTurnQueue {
  private running?: RunningTurn;
  private waiting?: { id: string | null; parts: string[] };

  constructor(
    private readonly run: (turn: VoiceTurn) => Promise<void>,
    private readonly onError: (error: unknown, turn: VoiceTurn) => void,
  ) {}

  get busy(): boolean { return Boolean(this.running); }

  add(id: string | null, text: string): void {
    const request = text.trim();
    if (!request) return;
    const current = this.running;
    if (!current) return this.start(id, [request]);
    if (this.waiting || current.committed || current.parts.length >= MAX_MERGED_REQUESTS) {
      this.waiting = { id, parts: [...(this.waiting?.parts ?? []), request] };
      return;
    }
    current.abort.abort();
    this.start(id, [...current.parts, request]);
  }

  /** Drop everything that was not sent yet. Returns false when there was nothing to drop. */
  cancel(): boolean {
    const open = this.running && !this.running.committed ? this.running : undefined;
    const dropped = Boolean(open || this.waiting);
    this.waiting = undefined;
    if (open) {
      this.running = undefined;
      open.abort.abort();
    }
    return dropped;
  }

  private start(id: string | null, parts: string[]): void {
    const state: RunningTurn = { parts, abort: new AbortController(), committed: false };
    this.running = state;
    const turn: VoiceTurn = {
      id, text: parts.join("\n"), signal: state.abort.signal,
      commit: () => { state.committed = true; },
    };
    void (async () => {
      try {
        await this.run(turn);
      } catch (error) {
        if (!turn.signal.aborted) this.onError(error, turn);
      } finally {
        // A turn that was joined by a newer one no longer owns the queue.
        if (this.running === state) {
          this.running = undefined;
          const next = this.waiting;
          this.waiting = undefined;
          if (next) this.start(next.id, next.parts);
        }
      }
    })();
  }
}

export interface VoiceAnnouncerOptions {
  /** Say something out loud. */
  say(text: string): void;
  /** Tell GPT-Live something without having it speak. */
  note(text: string): void;
  /** True while a request of the caller is being worked out. */
  busy(): boolean;
  now?: () => number;
}

/** The caller is taken to be talking until this long after the last sign of speech. */
const CALLER_PAUSE_MS = 1_500;
const ASSISTANT_PAUSE_MS = 2_500;
const FIRST_PROGRESS_MS = 8_000;
const PROGRESS_PER_SESSION_MS = 20_000;
const PROGRESS_GAP_MS = 8_000;
const NOTE_PER_SESSION_MS = 30_000;

/**
 * Decides when background news may be spoken. Results are never dropped, they only wait
 * until the caller pauses. Progress is paced, and only the newest line of a session counts.
 */
export class VoiceAnnouncer {
  private readonly now: () => number;
  private results: string[] = [];
  private readonly progress = new Map<string, { text?: string; due: number }>();
  private readonly notes = new Map<string, { text?: string; due: number }>();
  private callerAt = 0;
  private assistantAt = 0;
  private progressAt = 0;

  constructor(private readonly options: VoiceAnnouncerOptions) {
    this.now = options.now ?? Date.now;
  }

  callerSpoke(): void { this.callerAt = this.now(); }
  assistantSpoke(): void { this.assistantAt = this.now(); }

  /** A worker finished or failed. */
  result(sessionId: string, text: string): void {
    this.progress.delete(sessionId);
    this.notes.delete(sessionId);
    if (text.trim()) this.results.push(text.trim());
    this.tick();
  }

  /** A worker that the coordinator started or steered reports where it is. */
  update(sessionId: string, text: string): void {
    if (!text.trim()) return;
    this.notes.delete(sessionId);
    const known = this.progress.get(sessionId);
    this.progress.set(sessionId, { text: text.trim(), due: known?.due ?? this.now() + FIRST_PROGRESS_MS });
    this.tick();
  }

  /** Activity in a session the caller did not ask about on this call. Kept silent. */
  background(sessionId: string, text: string): void {
    if (!text.trim() || this.progress.has(sessionId)) return;
    this.notes.set(sessionId, { text: text.trim(), due: this.notes.get(sessionId)?.due ?? 0 });
    this.tick();
  }

  /** Call regularly. */
  tick(): void {
    const now = this.now();
    for (const entry of this.notes.values()) {
      if (!entry.text || entry.due > now) continue;
      this.options.note(entry.text);
      entry.text = undefined;
      entry.due = now + NOTE_PER_SESSION_MS;
    }
    if (now - this.callerAt < CALLER_PAUSE_MS) return;
    if (this.results.length) {
      for (const text of this.results.splice(0)) this.options.say(text);
      this.assistantAt = now;
      return;
    }
    if (this.options.busy() || now - this.assistantAt < ASSISTANT_PAUSE_MS || now - this.progressAt < PROGRESS_GAP_MS) return;
    let next: { text?: string; due: number } | undefined;
    for (const entry of this.progress.values()) {
      if (entry.text && entry.due <= now && (!next || entry.due < next.due)) next = entry;
    }
    if (!next) return;
    this.options.say("Progress update, still working. " + next.text);
    next.text = undefined;
    next.due = now + PROGRESS_PER_SESSION_MS;
    this.progressAt = this.assistantAt = now;
  }
}

function describeAge(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return minutes + (minutes === 1 ? " minute ago" : " minutes ago");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + (hours === 1 ? " hour ago" : " hours ago");
  const days = Math.round(hours / 24);
  return days + (days === 1 ? " day ago" : " days ago");
}

/** What recent sessions actually found, so a question about it needs no lookup. */
export function formatRecentResultsForVoice(snapshot: VoiceSessionsSnapshot, now = Date.now()): string[] {
  return snapshot.recent
    .filter(entry => entry.status !== "running" && entry.lastResult?.trim())
    .slice(0, 4)
    .map(entry => {
      const text = entry.lastResult!.replace(/\s+/g, " ").trim();
      const short = text.length > 900 ? text.slice(0, 900).trimEnd() + " (there is more, ask the backend)" : text;
      return `Earlier result, ${entry.agent ?? entry.provider} session "${entry.title}", ${describeAge(now - entry.updatedAt)}: ${short}`;
    });
}

/** One line about what runs now, sent only when a session starts or stops. */
export function formatRunningForVoice(snapshot: VoiceSessionsSnapshot): string {
  if (!snapshot.running.length) return "Nothing is running now.";
  return "Running now: " + snapshot.running.map(entry => `${entry.agent ?? entry.provider} "${entry.title}"`).join(", ") + ".";
}
