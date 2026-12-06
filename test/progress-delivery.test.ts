import { describe, expect, it, vi } from "vitest";
import { Bot } from "grammy";
import { ProgressDeliveryStream } from "../src/progress-delivery.js";
import { ChannelRouter, channelAddress, type ChannelPort } from "../src/channel-router.js";
import { antigravityAcpEnv } from "../src/providers/antigravity-client.js";
import type { ProgressDelivery } from "../src/config.js";

describe("shared progress delivery", () => {
  it("reads preference changes while serializing rolling edits", async () => {
    let mode: ProgressDelivery = "edit";
    const send = vi.fn(async () => ({ message_id: 17 })), edit = vi.fn(async () => {});
    const stream = new ProgressDeliveryStream({ mode: () => mode, send, edit });
    await Promise.all([stream.deliver("Inspecting."), stream.deliver("Found the cause.")]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledWith(17, "Inspecting.\n\nFound the cause.");
    mode = "none"; await stream.deliver("Hidden.");
    expect(edit).toHaveBeenCalledTimes(1);
    mode = "messages"; await stream.deliver("Separate.");
    mode = "edit"; await stream.deliver("Fresh rolling message.");
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenLastCalledWith("Fresh rolling message.");
  });

  it("keeps all oversized content and recovers from an edit failure", async () => {
    const sent: string[] = [];
    const send = vi.fn(async (text: string) => { sent.push(text); return { message_id: sent.length }; });
    const edit = vi.fn(async () => { throw new Error("message deleted"); });
    const stream = new ProgressDeliveryStream({ mode: () => "edit", send, edit });
    const large = "a".repeat(7100);
    await stream.deliver("First."); await stream.deliver(large);
    expect(sent.slice(1).join("")).toBe(large);
    await stream.deliver("New page."); await stream.deliver("Update.");
    expect(edit).toHaveBeenCalledOnce();
    expect(sent.at(-1)).toBe("New page.\n\nUpdate.");
  });

  it("uses native compaction without reducing the model window or overriding an explicit threshold", () => {
    expect(antigravityAcpEnv({ CUSTOM: "kept" })).toMatchObject({ CUSTOM: "kept", AGY_CLI_AUTO_COMPACT_OVERRIDE: "200000" });
    expect(antigravityAcpEnv({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "80%" }).AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("80%");
  });
});

describe("channel message edits", () => {
  const make = () => {
    const router = new ChannelRouter(), bot = new Bot("123:fixture");
    const sendText = vi.fn(async () => "native-" + sendText.mock.calls.length), editText = vi.fn(async () => {});
    const port: ChannelPort = { kind: "whatsapp", account: "test", chat: "owner", label: "WhatsApp", documentLimit: 1,
      authorize: () => true, instructions: "", sendText, editText, sendDocument: async () => "file" };
    router.install(bot); const id = router.bind(port);
    return { bot, id, port, sendText, editText };
  };

  it("edits the original native message and isolates destinations", async () => {
    const f = make();
    const first = await f.bot.api.sendMessage(f.id, "Checking.");
    await f.bot.api.editMessageText(f.id, first.message_id, "Found it.");
    expect(f.sendText).toHaveBeenCalledTimes(1);
    expect(f.editText).toHaveBeenCalledWith("native-1", "Found it.");
    await expect(f.bot.api.editMessageText(channelAddress("whatsapp", "test", "other"), first.message_id, "x")).rejects.toThrow(/not authorized/);
  });

  it("rotates a WhatsApp rolling message before the edit deadline", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      const f = make(), first = await f.bot.api.sendMessage(f.id, "Initial.");
      clock.mockReturnValue(1000 + 14 * 60_000);
      await f.bot.api.editMessageText(f.id, first.message_id, "New rolling page.");
      await f.bot.api.editMessageText(f.id, first.message_id, "Latest.");
      expect(f.sendText).toHaveBeenCalledTimes(2);
      expect(f.editText).toHaveBeenCalledWith("native-2", "Latest.");
    } finally { clock.mockRestore(); }
  });
});
