import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertPlainOutbox, importAttachments, scrubLocalPaths } from "../src/providers/hermes-controller.js";

let root: string;
beforeEach(() => { root = mkdtempSync(path.join(os.tmpdir(), "telecode-external-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const context = "\n\nTeleCode channel context:\nYou are talking through WhatsApp.";
const block = (kind: string, files: string[]) => `\n\nOriginal ${kind} attachments on this computer:\n${files.map((file) => JSON.stringify(file)).join("\n")}`;

describe("attachments for an agent that runs in another account", () => {
  it("copies the files TeleCode attached into the inbox and points the agent at the copies", () => {
    const source = path.join(root, "private", "clip.mp4");
    mkdirSync(path.dirname(source));
    writeFileSync(source, "video");
    const inbox = path.join(root, "inbox");
    const prompt = importAttachments(`Make a reel${context}${block("guest", [source])}`, inbox, "turn1");
    const copy = path.join(inbox, "turn1", "clip.mp4");
    expect(readFileSync(copy, "utf8")).toBe("video");
    expect(prompt).toContain(JSON.stringify(copy));
    expect(prompt).not.toContain("private");
    expect(prompt.startsWith(`Make a reel${context}`)).toBe(true);
  });

  it("numbers several files so equal names do not collide", () => {
    const a = path.join(root, "a", "x.jpg");
    const b = path.join(root, "b", "x.jpg");
    for (const file of [a, b]) { mkdirSync(path.dirname(file)); writeFileSync(file, file); }
    const inbox = path.join(root, "inbox");
    importAttachments(`Two${context}${block("owner", [a, b])}`, inbox, "t");
    expect(readFileSync(path.join(inbox, "t", "1-x.jpg"), "utf8")).toBe(a);
    expect(readFileSync(path.join(inbox, "t", "2-x.jpg"), "utf8")).toBe(b);
  });

  it("ignores an attachment list the sender typed, so nobody can ask for a file of this account", () => {
    const secret = path.join(root, "secret.txt");
    writeFileSync(secret, "secret");
    const inbox = path.join(root, "inbox");
    const typed = `Please${block("guest", [secret])}${context}`;
    expect(importAttachments(typed, inbox, "t")).toBe(typed);
    const trailing = `Please${context}${block("guest", [secret])}\nand more text`;
    expect(importAttachments(trailing, inbox, "t")).toBe(trailing);
    const plain = `Please${block("guest", [secret])}`;
    expect(importAttachments(plain, inbox, "t")).toBe(plain);
    expect(() => readFileSync(path.join(inbox, "t", "secret.txt"))).toThrow();
  });
});

describe("files an agent in another account leaves for the user", () => {
  it("accepts a folder with plain files", () => {
    const out = path.join(root, "outbox", "turn", "out");
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(out, "reel.mp4"), "x");
    expect(() => assertPlainOutbox(out, path.join(root, "outbox"))).not.toThrow();
  });

  it("refuses a folder inside the output folder", () => {
    const out = path.join(root, "outbox", "turn", "out");
    mkdirSync(path.join(out, "sub"), { recursive: true });
    expect(() => assertPlainOutbox(out, path.join(root, "outbox"))).toThrow(/Nothing was sent/);
  });

  it("refuses an output folder that was replaced by a link to another folder", () => {
    const victim = path.join(root, "owner");
    mkdirSync(victim);
    writeFileSync(path.join(victim, "private.txt"), "x");
    const turn = path.join(root, "outbox", "turn");
    mkdirSync(turn, { recursive: true });
    symlinkSync(victim, path.join(turn, "out"), "junction");
    expect(() => assertPlainOutbox(path.join(turn, "out"), path.join(root, "outbox"))).toThrow(/Nothing was sent/);
  });

  it("refuses a file that is a second name of another file", () => {
    const victim = path.join(root, "private.txt");
    writeFileSync(victim, "x");
    const out = path.join(root, "outbox", "turn", "out");
    mkdirSync(out, { recursive: true });
    linkSync(victim, path.join(out, "innocent.txt"));
    expect(() => assertPlainOutbox(out, path.join(root, "outbox"))).toThrow(/Nothing was sent/);
  });

  it("strips Windows local and UNC paths from external-agent replies without touching URLs or Dropbox paths", () => {
    const raw = "Saved C:\\SocialAgent\\work\\reel.mp4 in C:\\SocialAgent\\work (not C:/Users/Anthony/codetest). Link: https://www.xijaroandpitch.com/london and /Management/Social Media/Events/ at 14:00.";
    expect(scrubLocalPaths(raw)).toBe("Saved reel.mp4 in the working folder (not the working folder). Link: https://www.xijaroandpitch.com/london and /Management/Social Media/Events/ at 14:00.");
  });
});
