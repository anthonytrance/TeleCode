#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);

if (args.includes("--help") || args.includes("-h")) {
  console.log([
    "TeleCode updater",
    "",
    "Usage: npm run update -- [options]",
    "",
    "Options:",
    "  --check            Check TeleCode and provider versions without modifying anything",
    "  --providers        Update Codex, Claude, and Antigravity SDKs/CLIs and rebuild",
    "  --all              Update both TeleCode (git fast-forward) and provider SDKs/CLIs",
    "  --test             Run the full test suite before accepting a TeleCode update",
    "  --restart          Run TELECODE_RESTART_CMD after an update succeeds",
    "  --remote <name>    Override git remote (defaults to tracked upstream or origin)",
    "  --branch <name>    Override git branch (defaults to tracked upstream or main)",
    "  -h, --help         Show this help message",
  ].join("\n"));
  process.exit(0);
}

function loadDotEnvIfPresent(envPath) {
  if (!existsSync(envPath)) return;
  for (const raw of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadDotEnvIfPresent(path.join(repoDir, ".env"));

const distUpdater = path.join(repoDir, "dist", "updater.js");
if (!existsSync(distUpdater)) {
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const build = spawnSync(npmBin, ["run", "build"], {
    cwd: repoDir,
    stdio: "inherit",
    shell: process.platform === "win32",
    windowsHide: true,
  });
  if (build.status !== 0) {
    process.exit(build.status ?? 1);
  }
}

const updater = await import(pathToFileURL(distUpdater).href);

function flagValue(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

const checkOnly = args.includes("--check");
const doAll = args.includes("--all");
const doProviders = doAll || args.includes("--providers");
const doTeleCode = doAll || (!checkOnly && !args.includes("--providers"));
const runTests = args.includes("--test");
const doRestart = args.includes("--restart");

const commonOptions = {
  repoDir,
  remote: flagValue("--remote") || process.env.TELECODE_UPDATE_REMOTE || undefined,
  branch: flagValue("--branch") || process.env.TELECODE_UPDATE_BRANCH || undefined,
  claudeBin: process.env.CLAUDE_BIN || undefined,
  antigravityBin: process.env.ANTIGRAVITY_CLI_PATH || undefined,
};

if (checkOnly) {
  const report = await updater.checkForUpdates({ ...commonOptions, includeProviders: true });
  console.log(updater.formatUpdateCheckReport(report, {
    autoUpdateMode: process.env.TELECODE_AUTO_UPDATE || "off",
    restartConfigured: Boolean(process.env.TELECODE_RESTART_CMD?.trim()),
  }));
  process.exit(0);
}

let restartNeeded = false;
let failed = false;

if (doTeleCode) {
  const result = await updater.applyTeleCodeUpdate({ ...commonOptions, runTests });
  console.log(result.message);
  if (result.commits?.length) {
    for (const commit of result.commits.slice(0, 10)) {
      console.log(`- ${commit}`);
    }
  }
  if (result.restartNeeded) restartNeeded = true;
  if (result.status === "failed" || result.status === "rolled-back" || result.status === "blocked") {
    failed = true;
  }
}

if (doProviders && !failed) {
  const result = await updater.applyProviderUpdates(commonOptions);
  console.log(updater.formatProviderUpdateResult(result));
  if (result.restartNeeded) restartNeeded = true;
  if (result.status === "failed" || result.status === "rolled-back") {
    failed = true;
  }
}

if (failed) {
  process.exit(1);
}

if (restartNeeded) {
  if (doRestart) {
    const restart = await updater.triggerConfiguredRestart(process.env.TELECODE_RESTART_CMD, {
      cwd: repoDir,
      delayMs: 200,
    });
    console.log(restart.detail);
  } else {
    console.log("Restart TeleCode to load the updated build (or re-run with --restart and TELECODE_RESTART_CMD set).");
  }
}
