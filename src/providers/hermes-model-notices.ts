import type { HermesEvent } from "./hermes-runtime.js";

// Local Hermes status text includes arbitrary provider diagnostics. Only keep
// model IDs from the gateway's switch templates, never relay that raw text.
function modelId(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_+.:-]*(?:\/[a-z0-9][a-z0-9_+.:-]*){0,3}$/i.test(value)
    && value.length <= 160 ? value : undefined;
}

function providerModel(route: string): string | undefined {
  return modelId(route.slice(route.indexOf("/") + 1));
}

interface Fallback { primary?: string; active: string }

/** One runtime per profile. A quota cooldown can span many turns of a single session. */
export class HermesModelNotices {
  private readonly fallbacks = new Map<string, Fallback>();

  reset(id: string): void { this.fallbacks.delete(id); }

  turn(id: string): (event: HermesEvent) => string | undefined {
    let restored: string | undefined;
    const switched = (active: string, primary?: string, limited = false) => {
      restored = undefined;
      const previous = this.fallbacks.get(id);
      this.fallbacks.set(id, { active, primary: previous?.primary ?? primary });
      if (previous?.active === active) return;
      const reason = limited ? " reached its usage cap" : " is unavailable";
      return primary ? `${primary}${reason}. Switched to ${active}.` : `Using fallback model ${active}.`;
    };

    return ({ type, payload = {} }) => {
      if (type === "status.update" && typeof payload.text === "string") {
        const line = payload.text.trim();
        if (payload.kind === "fallback") {
          const change = /^(?:⚠️?\s*)?Model fallback: (\S+) via \S+ could not respond \((.*)\); using (\S+) via \S+/i.exec(line);
          if (change) {
            const active = modelId(change[3]);
            if (active) return switched(active, modelId(change[1]), /^(?:upstream model )?rate limit\b|\busage limit\b/i.test(change[2]));
          }
          const pre = /^(?:⚠️?\s*)?Provider fallback: (\S+) unavailable; using (\S+) for this response\./i.exec(line);
          if (pre) {
            const active = providerModel(pre[2]);
            if (active) return switched(active, providerModel(pre[1]));
          }
        } else if (payload.kind === "lifecycle") {
          const recovery = /^(?:✅\s*)?Primary model restored: (\S+) via \S+; fallback /i.exec(line);
          if (recovery) restored = modelId(recovery[1]);
        }
      }

      // Canonical usage ticks cover a reconnect during an existing cooldown.
      if (type === "session.usage") {
        const active = modelId(payload.fallback_model);
        if (active && active === payload.model) return switched(active);
        const last = this.fallbacks.get(id);
        if (last && !last.primary && payload.fallback_model === null && payload.model !== last.active) {
          restored = modelId(payload.model);
        }
      }
      // Hermes announces a restore before trying the primary again. Wait until
      // it actually succeeds. A rebuilt agent can omit the lifecycle line.
      if (type !== "message.complete" || (payload.status && payload.status !== "complete")) return;
      const last = this.fallbacks.get(id);
      const actual = modelId(payload.usage?.model);
      const primary = restored ?? last?.primary;
      if (actual && primary && actual !== primary) return;
      const back = restored ?? (last && actual !== last.active && actual === last.primary ? actual : undefined);
      if (!back) return;
      this.reset(id);
      return `Back on ${back}.`;
    };
  }
}
