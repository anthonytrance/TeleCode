import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AntigravityPermissionSettings } from "../src/providers/antigravity-permissions.js";
import { antigravityAcpArgs } from "../src/providers/antigravity-client.js";

let folder: string;
let file: string;
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "telecode-agy-permissions-"));
  file = path.join(folder, "private", "permissions-mode.json");
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

it("persists YOLO and restores ask across settings instances", () => {
  const settings = new AntigravityPermissionSettings(file);
  expect(settings.read()).toBe("ask");
  settings.write("yolo");
  const reloaded = new AntigravityPermissionSettings(file);
  expect(reloaded.read()).toBe("yolo");
  reloaded.write("ask");
  expect(settings.read()).toBe("ask");
});

it.each(["broken JSON", '{"mode":"always"}', '{"mode":null}', 'null'])("keeps normal approvals for an invalid setting: %s", contents => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
  expect(new AntigravityPermissionSettings(file).read()).toBe("ask");
});

it("uses the native permission bypass flag only in YOLO mode", () => {
  expect(antigravityAcpArgs("yolo")).toEqual(["acp", "--disable-telemetry", "--dangerously-skip-permissions"]);
  expect(antigravityAcpArgs("ask")).toEqual(["acp", "--disable-telemetry"]);
});
