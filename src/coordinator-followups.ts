import type { CoordinatorHistoryEntry, CoordinatorSessionSummary, CoordinatorTaskLedgerEntry } from "./coordinator.js";

/** Match topics against task descriptions as well as titles, even for "Hermes social". */
export function topicWords(text: string): string[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.map(w => {
    if (/^(?:comments?|commenta(?:ar|ren)|reacties?|replies)$/.test(w)) return "comment";
    if (/^(?:socials?|sociale|socialmedia)$/.test(w)) return "social";
    if (/^(?:e?mails?|inbox)$/.test(w)) return "mail";
    return w;
  });
}

const SEARCH_NOISE = new Set("the my find search for about session sessions thread conversation chat media de het mijn zoek naar over sessie sessies gesprek".split(" "));

export function matchingTaskGoals(query: string, ledger: CoordinatorTaskLedgerEntry[]): Map<string, string> {
  const terms = topicWords(query).filter(w => !SEARCH_NOISE.has(w));
  const matches = new Map<string, string>();
  if (!terms.length) return matches;
  for (const task of ledger) {
    const words = new Set(topicWords([task.agent, task.title, task.goal].join(" ")));
    if (terms.every(w => words.has(w))) matches.set(task.sessionId, task.goal);
  }
  return matches;
}

export type Followup = "mail" | "findComments" | "refreshComments";

/** Only immediate, read-only follow-ups can bypass planning. Preserve qualifiers,
 * compound requests, explicit starts, quotes and negation for the planner. */
export function followupIntent(raw: string): Followup | undefined {
  const text = raw.toLowerCase().replace(/[.,!?\s]+/g, " ").trim();
  const mail = text.replace(/^(?:are you sure|ben je daar zeker van|weet je dat zeker) /, "")
    .replace(/^(?:want |because )?(?:ik denk dat |i think )?/, "");
  if (/^(?:(?:er )?(?:is )?(?:nog |al )?(?:een |de )?(?:nieuwe? |andere )?(?:e-?)?mail (?:is )?(?:toegekomen|binnengekomen|binnen)|(?:a |an )?(?:new |another )?(?:e-?)?mail (?:just )?(?:came in|arrived)|(?:please )?(?:recheck|check) (?:my |the )?(?:e-?mail|inbox)(?: again| now)?(?: please)?)$/.test(mail)) return "mail";

  const words = topicWords(text);
  if (!words.includes("social") || !words.includes("comment")) return;
  if (/^(?:(?:can|could) you |(?:kan|kun) je |please )?(?:find|look up|search for|zoek|vind)(?: the| my| de| mijn)? social(?: media)? (?:comments?|commentaren|reacties)[ -]?(?:session|thread|chat|sessie)(?: please)?$/.test(text)) return "findComments";
  if (!/\b(?:refresh|update|again|renew|nog eens|opnieuw|vernieuwd|vernieuwen|vernieuw)\b/.test(text)) return;
  if (!/\b(?:check|review|refresh|update|renew|kijken|nakijken|vernieuw|vernieuwen|vernieuwd)\b/.test(text)) return;
  // Forward the complete request only when it is about refreshing the list.
  if (words.every(w => REFRESH_WORDS.has(w))) return "refreshComments";
}

const REFRESH_WORDS = new Set((
  "social media comment posts list new latest refresh update renew review check again please can could you we the our my of on for from since there are have been " +
  "ja ie uh um eh ik wou wil vragen of we nog eens kunnen kijken naar de het daar moet een nieuwe lijst van opgemaakt worden want er zijn geweest ondertussen dus die moeten vernieuwd vernieuw vernieuwen opnieuw nakijken kan kun je even mijn onze"
).split(" "));

export function recentMailContext(last: CoordinatorHistoryEntry | undefined, target: CoordinatorSessionSummary): boolean {
  return !!last && last.role === "assistant" && Date.now() - last.at < 5 * 60_000 &&
    last.sessionIds?.length === 1 && /\b(?:e-?mails?|inbox|mailbox|postvak)\b/i.test([last.content, target.title, target.lastResult].join(" "));
}

/** A profile name alone is not evidence that a session did this particular job. */
export function commentSessions(
  ledger: CoordinatorTaskLedgerEntry[], recent: CoordinatorSessionSummary[],
): Map<string, string> {
  const matches = new Map<string, string>();
  for (const s of [...ledger, ...recent]) {
    if (s.agent !== "hermes:social" || matches.has(s.sessionId)) continue;
    const detail = "goal" in s ? s.goal : s.lastResult || s.summary || "";
    if (topicWords(s.title + " " + detail).includes("comment")) matches.set(s.sessionId, detail || s.title);
  }
  return matches;
}
