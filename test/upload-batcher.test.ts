import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UploadBatcher } from "../src/upload-batcher.js";

describe("UploadBatcher", () => {
  let flushed: Array<{ key: string; items: string[] }>;
  let batcher: UploadBatcher<string>;

  beforeEach(() => {
    vi.useFakeTimers();
    flushed = [];
    batcher = new UploadBatcher<string>({
      quietMs: 4000,
      maxWaitMs: 60_000,
      flush: (key, items) => flushed.push({ key, items }),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends a single file after the quiet period", () => {
    batcher.hold("lane")!.add("a");
    vi.advanceTimersByTime(3999);
    expect(flushed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(flushed).toEqual([{ key: "lane", items: ["a"] }]);
    expect(batcher.isOpen("lane")).toBe(false);
  });

  it("collects five files that arrive a few seconds apart into one batch", () => {
    for (const name of ["v1", "v2", "v3", "v4", "v5"]) {
      batcher.hold("lane")!.add(name);
      vi.advanceTimersByTime(3000);
    }
    expect(flushed).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(flushed).toEqual([{ key: "lane", items: ["v1", "v2", "v3", "v4", "v5"] }]);
  });

  it("waits for a slow download however long it takes, and keeps send order", () => {
    const first = batcher.hold("lane")!;
    const second = batcher.hold("lane")!;
    second.add("small");
    vi.advanceTimersByTime(30_000);
    expect(flushed).toEqual([]);
    first.add("big video");
    vi.advanceTimersByTime(4000);
    expect(flushed).toEqual([{ key: "lane", items: ["big video", "small"] }]);
  });

  it("sends at once when a message arrives after the files", () => {
    batcher.hold("lane")!.add("video");
    batcher.hold("lane", { onlyIfOpen: true })!.add("make a reel", { flushWhenReady: true });
    expect(flushed).toEqual([{ key: "lane", items: ["video", "make a reel"] }]);
  });

  it("does not delay a message when no files are on their way", () => {
    expect(batcher.hold("lane", { onlyIfOpen: true })).toBeUndefined();
    expect(batcher.isOpen("lane")).toBe(false);
  });

  it("drops released slots and sends nothing for an empty batch", () => {
    const failed = batcher.hold("lane")!;
    batcher.hold("lane")!.add("ok");
    failed.release();
    vi.advanceTimersByTime(4000);
    expect(flushed).toEqual([{ key: "lane", items: ["ok"] }]);

    batcher.hold("other")!.release();
    vi.advanceTimersByTime(4000);
    expect(flushed).toHaveLength(1);
    expect(batcher.isOpen("other")).toBe(false);
  });

  it("ignores a second add or release on the same slot", () => {
    const hold = batcher.hold("lane")!;
    hold.add("a");
    hold.add("b");
    hold.release();
    vi.advanceTimersByTime(4000);
    expect(flushed).toEqual([{ key: "lane", items: ["a"] }]);
  });

  it("keeps lanes apart", () => {
    batcher.hold("telegram")!.add("t");
    batcher.hold("whatsapp")!.add("w");
    vi.advanceTimersByTime(4000);
    expect(flushed).toEqual([
      { key: "telegram", items: ["t"] },
      { key: "whatsapp", items: ["w"] },
    ]);
  });

  it("does not lose a file that finishes after the safety valve fired", () => {
    const stuck = batcher.hold("lane")!;
    batcher.hold("lane")!.add("early");
    vi.advanceTimersByTime(60_000);
    expect(flushed).toEqual([{ key: "lane", items: ["early"] }]);
    stuck.add("late");
    vi.advanceTimersByTime(4000);
    expect(flushed).toEqual([
      { key: "lane", items: ["early"] },
      { key: "lane", items: ["late"] },
    ]);
  });
});

describe("mergeCodexPromptInputs", () => {
  it("keeps both uploads and the channel context once", async () => {
    const { mergeCodexPromptInputs } = await import("../src/bot.js");
    const merged = mergeCodexPromptInputs(
      { text: "first", imagePaths: ["a.jpg"], stagedFileInstructions: "CHANNEL\n\nfile a" },
      { text: "second", imagePaths: ["b.jpg"], stagedFileInstructions: "CHANNEL\n\nfile b" },
    );
    expect(merged).toEqual({
      text: "first\n\nsecond",
      imagePaths: ["a.jpg", "b.jpg"],
      stagedFileInstructions: "CHANNEL\n\nfile a\n\nfile b",
    });
    expect(mergeCodexPromptInputs("just text", { imagePaths: ["c.jpg"] })).toEqual({ text: "just text", imagePaths: ["c.jpg"] });
  });
});
