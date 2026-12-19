import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { HermesRuntime, type HermesRpc } from "../src/providers/hermes-runtime.js";

describe("Hermes turns started by Hermes itself", () => {
  it("delivers a background helper's follow-up answer once, and never our own or replayed turns", async () => {
    const rpc = Object.assign(new EventEmitter(), { start() {}, drain() {}, kill() {} }) as unknown as HermesRpc & EventEmitter;
    const send = (admission: string, type: string, payload: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
      rpc.emit("event", { type, session_id: "s", admission_id: admission, payload, ...extra });
    (rpc as any).request = async (method: string) => {
      if (method !== "prompt.submit") return {};
      // Our own turn starts streaming before the receipt names it.
      send("mine", "message.start");
      setTimeout(() => { send("mine", "message.complete", { text: "Own answer.", status: "complete" }); }, 5);
      return { admission_id: "mine" };
    };
    const runtime = new HermesRuntime(async () => rpc);
    const followUps: string[] = [];
    runtime.watch("s", (text) => followUps.push(text));
    const own: string[] = [];
    await runtime.prompt("s", "check comments", async (text) => { own.push(text); });
    expect(own).toEqual(["Own answer."]);

    send("bg", "message.start");
    send("bg", "message.complete", { text: "48 open comments.", status: "complete" });
    send("bg", "message.complete", { text: "48 open comments.", status: "complete" });
    send("old", "message.start", {}, { replayed: true });
    send("old", "message.complete", { text: "Replayed.", status: "complete" }, { replayed: true });
    send("other", "message.start", {}, { session_id: "unwatched" });
    send("failed", "message.start");
    send("failed", "message.complete", { status: "error", error: "usage limit" });
    expect(followUps).toEqual(["48 open comments.", "A follow-up turn Hermes started by itself did not finish: usage limit"]);
    await runtime.dispose();
  });
});
