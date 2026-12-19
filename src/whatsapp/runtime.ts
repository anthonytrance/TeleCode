import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { TeleCodeConfig } from "../config.js";
import { WhatsAppCoreAgent } from "./core-agent.js";
import type { TeleCodeBot } from "../bot.js";
import type { SessionRegistry } from "../session-registry.js";
import { effectiveWhatsAppBackend, readWhatsAppConfig, whatsappDirectory } from "./config.js";
import { BaileysClient } from "./baileys.js";
import { GowaClient } from "./gowa.js";
import { acquireWhatsAppLock, WhatsAppService } from "./service.js";
import { WhatsAppStore } from "./store.js";
import { ensureNativeWhatsApp } from "./native-runtime.js";
import type { WhatsAppTransport } from "./transport.js";
import { WhatsAppVoiceLiveBridge } from "./voice-live.js";

export async function startWhatsApp(config: TeleCodeConfig, core?: { bot: TeleCodeBot; registry: SessionRegistry }): Promise<{ close(): Promise<void> } | undefined> {
  const directory = whatsappDirectory(config.workspace);
  const whatsapp = readWhatsAppConfig(directory);
  if (!whatsapp?.enabled) return undefined;
  if (!core) throw new Error("WhatsApp requires the main TeleCode command core. Start the normal bridge instead of a standalone agent listener.");
  const release = acquireWhatsAppLock(directory);
  let store: WhatsAppStore | undefined;
  let service: WhatsAppService | undefined;
  let voiceBridge: WhatsAppVoiceLiveBridge | undefined;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const outgoingRoot = path.join(directory, "outgoing");
    const file = path.join(directory, "bridge.db");
    store = new WhatsAppStore(file);
    if (existsSync(file)) chmodSync(file, 0o600);
    const agent = new WhatsAppCoreAgent(core.bot, core.registry, whatsapp, config.workspace);
    const backend = effectiveWhatsAppBackend(whatsapp);

    let transport: WhatsAppTransport;
    if (backend === "gowa") {
      const gowa = new GowaClient(whatsapp, fetch, path.join(directory, "gowa"));
      await ensureNativeWhatsApp(directory, config.workspace, gowa);
      transport = gowa;
    } else {
      voiceBridge = new WhatsAppVoiceLiveBridge(whatsapp, agent, path.join(directory, "baileys", "voice-debug.jsonl"));
      transport = new BaileysClient(whatsapp, {
        directory,
        outgoingRoot,
        onMessage: (message) => { service?.acceptMessage(message); },
        onIncomingCall: (offer, resolvePn) => voiceBridge!.handleIncomingCall(offer, resolvePn),
        onOutgoingCall: (call, targetChat, callOptions) => voiceBridge!.handleOutgoingCall(call, targetChat, callOptions),
      });
    }

    service = new WhatsAppService(whatsapp, store, transport, agent, undefined, outgoingRoot);
    agent.service = service;
    agent.bind();
    if (backend === "baileys" && transport.placeVoiceCall) {
      core.bot.placeWhatsAppCall = async ({ sourceContextKey, message, mode }) => {
        const ownerChat = `${whatsapp.owners[0]}@s.whatsapp.net`;
        if (mode === "coordinator") {
          const placed = await transport.placeVoiceCall!(ownerChat, {
            ...(message ? { message } : {}),
            initialMode: "coordinator",
          });
          return { callId: placed.callId, mode: "coordinator" };
        }
        // Attach directly in place to the source session without aborting or moving running work!
        const attached = agent.describeSessionFromContext(sourceContextKey);
        const initialMode = attached ? "direct" : "coordinator";
        const placed = await transport.placeVoiceCall!(ownerChat, {
          ...(message ? { message } : {}),
          initialMode,
          ...(attached
            ? {
                attachedContextKey: sourceContextKey,
                attachedSessionId: attached.sessionId,
                attachedTitle: attached.title,
                attachedAgent: attached.agent,
              }
            : {}),
        });
        return {
          callId: placed.callId,
          mode: initialMode,
          sessionId: attached?.sessionId,
          sessionTitle: attached?.title,
          provider: attached?.provider,
          agent: attached?.agent,
        };
      };
    }
    await service.listen();
    await transport.start?.();
    console.log(`TeleCode WhatsApp listener ready (backend=${backend}). Linked-device connection is checked separately.`);
    return { close: async () => {
      try {
        core.bot.placeWhatsAppCall = undefined;
        voiceBridge?.close();
        await service!.close();
      } finally { store!.close(); release(); }
    } };
  } catch (error) {
    voiceBridge?.close();
    await service?.close().catch(() => {});
    store?.close(); release(); throw error;
  }
}
