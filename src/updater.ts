import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { antigravityExecutable } from "./providers/antigravity-client.js";

export type AutoUpdateMode = "off" | "notify" | "apply";

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface CommandRunOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: CommandRunOptions,
) => Promise<CommandResult>;

export interface UpdaterOptions {
  repoDir?: string;
  remote?: string;
  branch?: string;
  claudeBin?: string;
  antigravityBin?: string;
  runner?: CommandRunner;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
}

export interface RepoUpdateStatus {
  available: boolean;
  repoDir: string;
  branch?: string;
  remote?: string;
  upstreamBranch?: string;
  currentCommit?: string;
  currentFullCommit?: string;
  upstreamCommit?: string;
  upstreamFullCommit?: string;
  ahead: number;
  behind: number;
  dirty: boolean;
  dirtyFiles: string[];
  incomingCommits: string[];
  error?: string;
}

export interface ProviderVersionStatus {
  id: "codex-sdk" | "claude-sdk" | "claude-cli" | "codex-cli" | "antigravity-cli";
  label: string;
  installed?: string;
  latest?: string;
  updateAvailable: boolean;
  note?: string;
}

export interface UpdateCheckReport {
  checkedAt: string;
  repo: RepoUpdateStatus;
  providers: ProviderVersionStatus[];
}

export interface TeleCodeApplyResult {
  status: "updated" | "up-to-date" | "blocked" | "rolled-back" | "failed";
  message: string;
  beforeCommit?: string;
  afterCommit?: string;
  commits: string[];
  installedDependencies: boolean;
  restartNeeded: boolean;
  error?: string;
}

export interface ProviderUpdateEntry {
  label: string;
  status: "updated" | "up-to-date" | "skipped" | "failed" | "rolled-back";
  before?: string;
  after?: string;
  detail?: string;
}

export interface ProviderApplyResult {
  status: "updated" | "up-to-date" | "rolled-back" | "failed";
  message: string;
  entries: ProviderUpdateEntry[];
  sdkChanged: boolean;
  restartNeeded: boolean;
  error?: string;
}

export interface RestartTriggerResult {
  triggered: boolean;
  mode: "none" | "exit" | "command";
  detail: string;
}

export interface UpdateStateSnapshot {
  lastNotifiedCommit?: string;
  lastFailedCommit?: string;
  lastCheckedAt?: string;
}

const DEFAULT_TIMEOUT_MS = 180_000;
const NPM_VIEW_TIMEOUT_MS = 25_000;
const VERSION_PROBE_TIMEOUT_MS = 15_000;
const INSTALL_TIMEOUT_MS = 300_000;

export function resolveRepoDir(explicit?: string): string {
  if (explicit?.trim()) {
    return path.resolve(explicit);
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function npmCommand(platform: NodeJS.Platform): string {
  return platform === "win32" ? "npm.cmd" : "npm";
}

function codexGlobalCommand(platform: NodeJS.Platform): string {
  return platform === "win32" ? "codex.cmd" : "codex";
}

function defaultClaudeCliCommand(platform: NodeJS.Platform, explicit?: string): string {
  if (explicit?.trim()) {
    return explicit.trim();
  }
  const nativePath = path.join(homedir(), ".local", "bin", platform === "win32" ? "claude.exe" : "claude");
  return existsSync(nativePath) ? nativePath : "claude";
}

function defaultAntigravityCliCommand(explicit?: string): string {
  if (explicit?.trim()) {
    return explicit.trim();
  }
  return antigravityExecutable();
}

export const defaultCommandRunner: CommandRunner = (command, args, options = {}) =>
  new Promise((resolve) => {
    const isWindowsBatch = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command);
    const spawnBin = isWindowsBatch ? (process.env.ComSpec || "cmd.exe") : command;
    const spawnArgs = isWindowsBatch ? ["/d", "/s", "/c", command, ...args] : args;
    const child = spawn(spawnBin, spawnArgs, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          try {
            child.kill();
          } catch {
            // Best-effort cleanup on timeout.
          }
          stderr = `${stderr}\nCommand timed out after ${Math.round(timeoutMs / 1000)}s`.trim();
          finish(124);
        }, timeoutMs)
      : undefined;
    timer?.unref?.();

    child.stdout.on("data", (chunk) => {
      stdout = (stdout + String(chunk)).slice(-64_000);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-64_000);
    });
    child.on("error", (error) => {
      stderr = `${stderr}\n${error.message}`.trim();
      finish(1);
    });
    child.on("close", (code) => {
      finish(code ?? 1);
    });
  });

function extractVersion(text: string): string | undefined {
  const match = text.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
  return match?.[1];
}

function normalizePinnedVersion(spec: string | undefined): string | undefined {
  if (!spec) return undefined;
  return extractVersion(spec.trim());
}

function parseDirtyFiles(porcelain: string): string[] {
  return porcelain
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => line.slice(3).trim() || line.trim());
}

function readPackageManifest(repoDir: string): {
  rawPackageJson?: string;
  rawLockfile?: string;
  dependencies: Record<string, string>;
} {
  const pkgPath = path.join(repoDir, "package.json");
  const lockPath = path.join(repoDir, "package-lock.json");
  const rawPackageJson = existsSync(pkgPath) ? readFileSync(pkgPath, "utf8") : undefined;
  const rawLockfile = existsSync(lockPath) ? readFileSync(lockPath, "utf8") : undefined;
  let dependencies: Record<string, string> = {};
  if (rawPackageJson) {
    try {
      const parsed = JSON.parse(rawPackageJson) as { dependencies?: Record<string, string> };
      dependencies = parsed.dependencies ?? {};
    } catch {
      dependencies = {};
    }
  }
  return { rawPackageJson, rawLockfile, dependencies };
}

function readInstalledPackageVersion(repoDir: string, packageName: string): string | undefined {
  const segments = packageName.split("/");
  const pkgPath = path.join(repoDir, "node_modules", ...segments, "package.json");
  if (!existsSync(pkgPath)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return parsed.version?.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function resolveGitUpstream(
  runner: CommandRunner,
  repoDir: string,
  options: { remote?: string; branch?: string; timeoutMs: number; env?: NodeJS.ProcessEnv },
): Promise<{ remote: string; branch: string }> {
  let remote = options.remote?.trim();
  let branch = options.branch?.trim();
  if (!remote || !branch) {
    const upstream = await runner(
      "git",
      ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
      { cwd: repoDir, timeoutMs: options.timeoutMs, env: options.env },
    );
    if (upstream.code === 0) {
      const ref = upstream.stdout.trim();
      const slash = ref.indexOf("/");
      if (slash > 0) {
        remote = remote || ref.slice(0, slash);
        branch = branch || ref.slice(slash + 1);
      }
    }
  }
  return { remote: remote || "origin", branch: branch || "main" };
}

export async function checkRepoUpdate(options: UpdaterOptions = {}): Promise<RepoUpdateStatus> {
  const repoDir = resolveRepoDir(options.repoDir);
  const runner = options.runner ?? defaultCommandRunner;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const env = options.env;

  const inside = await runner("git", ["rev-parse", "--is-inside-work-tree"], { cwd: repoDir, timeoutMs, env });
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    return {
      available: false,
      repoDir,
      ahead: 0,
      behind: 0,
      dirty: false,
      dirtyFiles: [],
      incomingCommits: [],
      error: "TeleCode directory is not a git checkout, so git updates are unavailable.",
    };
  }

  const branchRes = await runner("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoDir, timeoutMs, env });
  const shortRes = await runner("git", ["rev-parse", "--short", "HEAD"], { cwd: repoDir, timeoutMs, env });
  const fullRes = await runner("git", ["rev-parse", "HEAD"], { cwd: repoDir, timeoutMs, env });
  const statusRes = await runner("git", ["status", "--porcelain"], { cwd: repoDir, timeoutMs, env });
  const dirtyFiles = statusRes.code === 0 ? parseDirtyFiles(statusRes.stdout) : [];
  const { remote, branch: upstreamBranch } = await resolveGitUpstream(runner, repoDir, {
    remote: options.remote,
    branch: options.branch,
    timeoutMs,
    env,
  });

  const fetchRes = await runner("git", ["fetch", "--quiet", remote, upstreamBranch], { cwd: repoDir, timeoutMs, env });
  if (fetchRes.code !== 0) {
    return {
      available: true,
      repoDir,
      branch: branchRes.stdout.trim() || undefined,
      remote,
      upstreamBranch,
      currentCommit: shortRes.stdout.trim() || undefined,
      currentFullCommit: fullRes.stdout.trim() || undefined,
      ahead: 0,
      behind: 0,
      dirty: dirtyFiles.length > 0,
      dirtyFiles,
      incomingCommits: [],
      error: `Failed to fetch ${remote}/${upstreamBranch}: ${(fetchRes.stderr || fetchRes.stdout).trim() || `exit ${fetchRes.code}`}`,
    };
  }

  const targetRef = `${remote}/${upstreamBranch}`;
  const upShort = await runner("git", ["rev-parse", "--short", targetRef], { cwd: repoDir, timeoutMs, env });
  const upFull = await runner("git", ["rev-parse", targetRef], { cwd: repoDir, timeoutMs, env });
  const countsRes = await runner("git", ["rev-list", "--left-right", "--count", `HEAD...${targetRef}`], {
    cwd: repoDir,
    timeoutMs,
    env,
  });
  let ahead = 0;
  let behind = 0;
  if (countsRes.code === 0) {
    const parts = countsRes.stdout.trim().split(/\s+/);
    ahead = Number.parseInt(parts[0] ?? "0", 10) || 0;
    behind = Number.parseInt(parts[1] ?? "0", 10) || 0;
  }

  let incomingCommits: string[] = [];
  if (behind > 0) {
    const logRes = await runner("git", ["log", "--oneline", "-n", "10", `HEAD..${targetRef}`], {
      cwd: repoDir,
      timeoutMs,
      env,
    });
    if (logRes.code === 0) {
      incomingCommits = logRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }
  }

  return {
    available: true,
    repoDir,
    branch: branchRes.stdout.trim() || undefined,
    remote,
    upstreamBranch,
    currentCommit: shortRes.stdout.trim() || undefined,
    currentFullCommit: fullRes.stdout.trim() || undefined,
    upstreamCommit: upShort.stdout.trim() || undefined,
    upstreamFullCommit: upFull.stdout.trim() || undefined,
    ahead,
    behind,
    dirty: dirtyFiles.length > 0,
    dirtyFiles,
    incomingCommits,
  };
}

async function queryNpmLatest(
  runner: CommandRunner,
  platform: NodeJS.Platform,
  pkg: string,
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const res = await runner(npmCommand(platform), ["view", pkg, "dist-tags.latest"], {
    cwd,
    timeoutMs: NPM_VIEW_TIMEOUT_MS,
    env,
  });
  if (res.code !== 0) {
    return undefined;
  }
  return extractVersion(res.stdout);
}

export async function checkProviderUpdates(options: UpdaterOptions = {}): Promise<ProviderVersionStatus[]> {
  const repoDir = resolveRepoDir(options.repoDir);
  const runner = options.runner ?? defaultCommandRunner;
  const platform = options.platform ?? process.platform;
  const env = options.env;
  const { dependencies } = readPackageManifest(repoDir);

  const codexSdkInstalled = readInstalledPackageVersion(repoDir, "@openai/codex-sdk")
    ?? normalizePinnedVersion(dependencies["@openai/codex-sdk"]);
  const claudeSdkInstalled = readInstalledPackageVersion(repoDir, "@anthropic-ai/claude-agent-sdk")
    ?? normalizePinnedVersion(dependencies["@anthropic-ai/claude-agent-sdk"]);

  const claudeCliBin = defaultClaudeCliCommand(platform, options.claudeBin);
  const codexCliBin = codexGlobalCommand(platform);
  const agyBin = defaultAntigravityCliCommand(options.antigravityBin);

  const [
    codexSdkLatest,
    claudeSdkLatest,
    claudeCliLatest,
    claudeCliRes,
    codexCliRes,
    agyRes,
  ] = await Promise.all([
    queryNpmLatest(runner, platform, "@openai/codex-sdk", repoDir, env),
    queryNpmLatest(runner, platform, "@anthropic-ai/claude-agent-sdk", repoDir, env),
    queryNpmLatest(runner, platform, "@anthropic-ai/claude-code", repoDir, env),
    runner(claudeCliBin, ["--version"], { cwd: repoDir, timeoutMs: VERSION_PROBE_TIMEOUT_MS, env }),
    runner(codexCliBin, ["--version"], { cwd: repoDir, timeoutMs: VERSION_PROBE_TIMEOUT_MS, env }),
    runner(agyBin, ["--version"], { cwd: repoDir, timeoutMs: VERSION_PROBE_TIMEOUT_MS, env }),
  ]);

  const claudeCliInstalled = claudeCliRes.code === 0 ? extractVersion(claudeCliRes.stdout + "\n" + claudeCliRes.stderr) : undefined;
  const codexCliInstalled = codexCliRes.code === 0 ? extractVersion(codexCliRes.stdout + "\n" + codexCliRes.stderr) : undefined;
  const agyInstalled = agyRes.code === 0 ? extractVersion(agyRes.stdout + "\n" + agyRes.stderr) : undefined;

  const statuses: ProviderVersionStatus[] = [
    {
      id: "codex-sdk",
      label: "Codex SDK (bundled)",
      installed: codexSdkInstalled,
      latest: codexSdkLatest,
      updateAvailable: Boolean(codexSdkInstalled && codexSdkLatest && codexSdkInstalled !== codexSdkLatest),
    },
    {
      id: "claude-sdk",
      label: "Claude Agent SDK (bundled)",
      installed: claudeSdkInstalled,
      latest: claudeSdkLatest,
      updateAvailable: Boolean(claudeSdkInstalled && claudeSdkLatest && claudeSdkInstalled !== claudeSdkLatest),
    },
  ];

  if (claudeCliInstalled) {
    statuses.push({
      id: "claude-cli",
      label: "Claude Code CLI",
      installed: claudeCliInstalled,
      latest: claudeCliLatest,
      updateAvailable: Boolean(claudeCliLatest && claudeCliInstalled !== claudeCliLatest),
    });
  }

  if (codexCliInstalled) {
    statuses.push({
      id: "codex-cli",
      label: "Codex CLI (global)",
      installed: codexCliInstalled,
      latest: codexSdkLatest,
      updateAvailable: Boolean(codexSdkLatest && codexCliInstalled !== codexSdkLatest),
    });
  }

  if (agyInstalled) {
    statuses.push({
      id: "antigravity-cli",
      label: "Antigravity CLI (agy)",
      installed: agyInstalled,
      updateAvailable: false,
      note: "self-updater runs via agy update during /update providers",
    });
  }

  return statuses;
}

export async function checkForUpdates(
  options: UpdaterOptions & { includeProviders?: boolean } = {},
): Promise<UpdateCheckReport> {
  const includeProviders = options.includeProviders ?? true;
  const [repo, providers] = await Promise.all([
    checkRepoUpdate(options),
    includeProviders ? checkProviderUpdates(options) : Promise.resolve([]),
  ]);
  return {
    checkedAt: new Date().toISOString(),
    repo,
    providers,
  };
}

export function formatUpdateCheckReport(
  report: UpdateCheckReport,
  options: { autoUpdateMode?: AutoUpdateMode; restartConfigured?: boolean } = {},
): string {
  const lines: string[] = [];
  const { repo, providers } = report;

  if (!repo.available) {
    lines.push(`TeleCode: ${repo.error ?? "git status unavailable"}`);
  } else if (repo.error) {
    lines.push(`TeleCode (${repo.branch ?? "HEAD"} @ ${repo.currentCommit ?? "?"}): ${repo.error}`);
  } else if (repo.behind > 0 && repo.ahead === 0) {
    lines.push(
      `TeleCode: ${repo.behind} update${repo.behind === 1 ? "" : "s"} available on ${repo.remote}/${repo.upstreamBranch} (${repo.currentCommit} to ${repo.upstreamCommit}).`,
    );
    for (const commit of repo.incomingCommits.slice(0, 5)) {
      lines.push(`- ${commit}`);
    }
    if (repo.dirty) {
      lines.push(`Working tree has uncommitted changes (${repo.dirtyFiles.length} file${repo.dirtyFiles.length === 1 ? "" : "s"}), so /update apply is blocked until clean.`);
    }
  } else if (repo.behind > 0 && repo.ahead > 0) {
    lines.push(
      `TeleCode: branch ${repo.branch} diverged from ${repo.remote}/${repo.upstreamBranch} (${repo.ahead} ahead, ${repo.behind} behind). Reconcile manually before applying updates.`,
    );
  } else {
    const aheadNote = repo.ahead > 0 ? ` (${repo.ahead} local commit${repo.ahead === 1 ? "" : "s"} ahead)` : "";
    const dirtyNote = repo.dirty ? `, ${repo.dirtyFiles.length} uncommitted change${repo.dirtyFiles.length === 1 ? "" : "s"}` : "";
    lines.push(
      `TeleCode: up to date on ${repo.branch ?? "HEAD"} (${repo.currentCommit ?? "?"})${aheadNote}${dirtyNote}.`,
    );
  }

  if (providers.length > 0) {
    lines.push("");
    lines.push("Providers:");
    for (const provider of providers) {
      const installed = provider.installed ?? "unknown";
      if (provider.updateAvailable && provider.latest) {
        lines.push(`- ${provider.label}: ${installed} to ${provider.latest} available`);
      } else if (provider.latest) {
        lines.push(`- ${provider.label}: ${installed} (latest)`);
      } else if (provider.note) {
        lines.push(`- ${provider.label}: ${installed} (${provider.note})`);
      } else {
        lines.push(`- ${provider.label}: ${installed}`);
      }
    }
  }

  if (options.autoUpdateMode !== undefined) {
    const restartHint = options.restartConfigured ? "configured" : "manual";
    lines.push("");
    lines.push(`Auto-update mode: ${options.autoUpdateMode}. Restart: ${restartHint}.`);
  }

  const hints: string[] = [];
  if (repo.behind > 0 && repo.ahead === 0 && !repo.dirty) {
    hints.push("/update apply");
  }
  if (providers.some((provider) => provider.updateAvailable || provider.id === "antigravity-cli")) {
    hints.push("/update providers");
  }
  if (hints.length > 0) {
    lines.push(`Commands: ${hints.join(", ")}, or /update all.`);
  }

  return lines.join("\n");
}

function summarizeCommandFailure(label: string, result: CommandResult): string {
  const detail = (result.stderr || result.stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-5)
    .join(" | ");
  return detail ? `${label} failed (exit ${result.code}): ${detail}` : `${label} failed (exit ${result.code})`;
}

export async function applyTeleCodeUpdate(
  options: UpdaterOptions & { runTests?: boolean } = {},
): Promise<TeleCodeApplyResult> {
  const repoDir = resolveRepoDir(options.repoDir);
  const runner = options.runner ?? defaultCommandRunner;
  const platform = options.platform ?? process.platform;
  const env = options.env;

  const status = await checkRepoUpdate(options);
  if (!status.available) {
    return {
      status: "blocked",
      message: status.error ?? "Not a git checkout.",
      commits: [],
      installedDependencies: false,
      restartNeeded: false,
    };
  }
  if (status.error) {
    return {
      status: "failed",
      message: status.error,
      commits: [],
      installedDependencies: false,
      restartNeeded: false,
      error: status.error,
    };
  }
  if (status.dirty) {
    return {
      status: "blocked",
      message: `Cannot update TeleCode with uncommitted changes in ${status.dirtyFiles.slice(0, 5).join(", ")}${status.dirtyFiles.length > 5 ? ", ..." : ""}. Commit or stash them first.`,
      beforeCommit: status.currentCommit,
      commits: [],
      installedDependencies: false,
      restartNeeded: false,
    };
  }
  if (status.behind === 0) {
    return {
      status: "up-to-date",
      message: `TeleCode is already up to date on ${status.branch ?? "HEAD"} (${status.currentCommit ?? "?"}).`,
      beforeCommit: status.currentCommit,
      afterCommit: status.currentCommit,
      commits: [],
      installedDependencies: false,
      restartNeeded: false,
    };
  }
  if (status.ahead > 0) {
    return {
      status: "blocked",
      message: `Branch ${status.branch} has ${status.ahead} local commit${status.ahead === 1 ? "" : "s"} ahead of ${status.remote}/${status.upstreamBranch}. Reconcile manually instead of fast-forwarding.`,
      beforeCommit: status.currentCommit,
      commits: [],
      installedDependencies: false,
      restartNeeded: false,
    };
  }

  const beforeFull = status.currentFullCommit!;
  const beforeShort = status.currentCommit!;
  const targetRef = `${status.remote}/${status.upstreamBranch}`;

  const diffFilesRes = await runner("git", ["diff", "--name-only", `${beforeFull}..${targetRef}`], {
    cwd: repoDir,
    timeoutMs: 30_000,
    env,
  });
  const changedFiles = diffFilesRes.code === 0
    ? diffFilesRes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    : [];
  const manifestsChanged = changedFiles.some((file) => file === "package.json" || file === "package-lock.json")
    || !existsSync(path.join(repoDir, "node_modules"));

  const mergeRes = await runner("git", ["merge", "--ff-only", targetRef], {
    cwd: repoDir,
    timeoutMs: 60_000,
    env,
  });
  if (mergeRes.code !== 0) {
    const error = summarizeCommandFailure("git merge --ff-only", mergeRes);
    return {
      status: "failed",
      message: error,
      beforeCommit: beforeShort,
      commits: [],
      installedDependencies: false,
      restartNeeded: false,
      error,
    };
  }

  const rollback = async (reason: string): Promise<TeleCodeApplyResult> => {
    await runner("git", ["reset", "--hard", beforeFull], { cwd: repoDir, timeoutMs: 60_000, env });
    if (manifestsChanged) {
      await runner(npmCommand(platform), ["install"], { cwd: repoDir, timeoutMs: INSTALL_TIMEOUT_MS, env });
    }
    await runner(npmCommand(platform), ["run", "build"], { cwd: repoDir, timeoutMs: DEFAULT_TIMEOUT_MS, env });
    return {
      status: "rolled-back",
      message: `Update failed and was rolled back to ${beforeShort}. ${reason}`,
      beforeCommit: beforeShort,
      afterCommit: beforeShort,
      commits: [],
      installedDependencies: false,
      restartNeeded: false,
      error: reason,
    };
  };

  let installedDependencies = false;
  if (manifestsChanged) {
    const installRes = await runner(npmCommand(platform), ["install"], {
      cwd: repoDir,
      timeoutMs: INSTALL_TIMEOUT_MS,
      env,
    });
    if (installRes.code !== 0) {
      return rollback(summarizeCommandFailure("npm install", installRes));
    }
    installedDependencies = true;
  }

  const buildRes = await runner(npmCommand(platform), ["run", "build"], {
    cwd: repoDir,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    env,
  });
  if (buildRes.code !== 0) {
    return rollback(summarizeCommandFailure("npm run build", buildRes));
  }

  if (options.runTests) {
    const testRes = await runner(npmCommand(platform), ["test"], {
      cwd: repoDir,
      timeoutMs: INSTALL_TIMEOUT_MS,
      env,
    });
    if (testRes.code !== 0) {
      return rollback(summarizeCommandFailure("npm test", testRes));
    }
  }

  const afterShortRes = await runner("git", ["rev-parse", "--short", "HEAD"], {
    cwd: repoDir,
    timeoutMs: 15_000,
    env,
  });
  const afterShort = afterShortRes.stdout.trim() || status.upstreamCommit || "HEAD";
  const count = status.incomingCommits.length || status.behind;
  return {
    status: "updated",
    message: `Updated TeleCode from ${beforeShort} to ${afterShort} (${count} commit${count === 1 ? "" : "s"}) and rebuilt cleanly.`,
    beforeCommit: beforeShort,
    afterCommit: afterShort,
    commits: status.incomingCommits,
    installedDependencies,
    restartNeeded: true,
  };
}

export async function applyProviderUpdates(options: UpdaterOptions = {}): Promise<ProviderApplyResult> {
  const repoDir = resolveRepoDir(options.repoDir);
  const runner = options.runner ?? defaultCommandRunner;
  const platform = options.platform ?? process.platform;
  const env = options.env;

  const statuses = await checkProviderUpdates(options);
  const entries: ProviderUpdateEntry[] = [];
  const manifestBefore = readPackageManifest(repoDir);

  const codexSdk = statuses.find((item) => item.id === "codex-sdk");
  const claudeSdk = statuses.find((item) => item.id === "claude-sdk");
  const sdkSpecs: string[] = [];
  if (codexSdk?.updateAvailable && codexSdk.latest) {
    sdkSpecs.push(`@openai/codex-sdk@${codexSdk.latest}`);
  }
  if (claudeSdk?.updateAvailable && claudeSdk.latest) {
    sdkSpecs.push(`@anthropic-ai/claude-agent-sdk@${claudeSdk.latest}`);
  }

  let sdkChanged = false;
  if (sdkSpecs.length > 0) {
    const installRes = await runner(
      npmCommand(platform),
      ["install", "--save-exact", ...sdkSpecs],
      { cwd: repoDir, timeoutMs: INSTALL_TIMEOUT_MS, env },
    );
    const buildRes = installRes.code === 0
      ? await runner(npmCommand(platform), ["run", "build"], { cwd: repoDir, timeoutMs: DEFAULT_TIMEOUT_MS, env })
      : undefined;

    if (installRes.code !== 0 || (buildRes && buildRes.code !== 0)) {
      const reason = installRes.code !== 0
        ? summarizeCommandFailure("npm install", installRes)
        : summarizeCommandFailure("npm run build", buildRes!);
      if (manifestBefore.rawPackageJson !== undefined) {
        writeFileSync(path.join(repoDir, "package.json"), manifestBefore.rawPackageJson, "utf8");
      }
      if (manifestBefore.rawLockfile !== undefined) {
        writeFileSync(path.join(repoDir, "package-lock.json"), manifestBefore.rawLockfile, "utf8");
      }
      await runner(npmCommand(platform), ["install"], { cwd: repoDir, timeoutMs: INSTALL_TIMEOUT_MS, env });
      await runner(npmCommand(platform), ["run", "build"], { cwd: repoDir, timeoutMs: DEFAULT_TIMEOUT_MS, env });
      return {
        status: "rolled-back",
        message: `Provider SDK upgrade failed build and was rolled back. ${reason}`,
        entries: [
          {
            label: sdkSpecs.join(", "),
            status: "rolled-back",
            detail: reason,
          },
        ],
        sdkChanged: false,
        restartNeeded: false,
        error: reason,
      };
    }

    sdkChanged = true;
    if (codexSdk?.updateAvailable && codexSdk.latest) {
      entries.push({
        label: codexSdk.label,
        status: "updated",
        before: codexSdk.installed,
        after: codexSdk.latest,
      });
    }
    if (claudeSdk?.updateAvailable && claudeSdk.latest) {
      entries.push({
        label: claudeSdk.label,
        status: "updated",
        before: claudeSdk.installed,
        after: claudeSdk.latest,
      });
    }
  } else {
    if (codexSdk) {
      entries.push({ label: codexSdk.label, status: "up-to-date", before: codexSdk.installed, after: codexSdk.installed });
    }
    if (claudeSdk) {
      entries.push({ label: claudeSdk.label, status: "up-to-date", before: claudeSdk.installed, after: claudeSdk.installed });
    }
  }

  const claudeCli = statuses.find((item) => item.id === "claude-cli");
  if (claudeCli) {
    if (claudeCli.updateAvailable && claudeCli.latest) {
      const bin = defaultClaudeCliCommand(platform, options.claudeBin);
      let res = await runner(bin, ["install", claudeCli.latest], { cwd: repoDir, timeoutMs: INSTALL_TIMEOUT_MS, env });
      if (res.code !== 0) {
        res = await runner(bin, ["update"], { cwd: repoDir, timeoutMs: INSTALL_TIMEOUT_MS, env });
      }
      if (res.code === 0) {
        const afterRes = await runner(bin, ["--version"], { cwd: repoDir, timeoutMs: VERSION_PROBE_TIMEOUT_MS, env });
        const after = extractVersion(afterRes.stdout + "\n" + afterRes.stderr) ?? claudeCli.latest;
        entries.push({ label: claudeCli.label, status: after !== claudeCli.installed ? "updated" : "up-to-date", before: claudeCli.installed, after });
      } else {
        entries.push({ label: claudeCli.label, status: "failed", before: claudeCli.installed, detail: summarizeCommandFailure("claude update", res) });
      }
    } else {
      entries.push({ label: claudeCli.label, status: "up-to-date", before: claudeCli.installed, after: claudeCli.installed });
    }
  }

  const codexCli = statuses.find((item) => item.id === "codex-cli");
  if (codexCli) {
    if (codexCli.updateAvailable && codexCli.latest) {
      const res = await runner(
        npmCommand(platform),
        ["install", "-g", `@openai/codex@${codexCli.latest}`],
        { cwd: repoDir, timeoutMs: INSTALL_TIMEOUT_MS, env },
      );
      if (res.code === 0) {
        entries.push({ label: codexCli.label, status: "updated", before: codexCli.installed, after: codexCli.latest });
      } else {
        entries.push({ label: codexCli.label, status: "failed", before: codexCli.installed, detail: summarizeCommandFailure("global codex update", res) });
      }
    } else {
      entries.push({ label: codexCli.label, status: "up-to-date", before: codexCli.installed, after: codexCli.installed });
    }
  }

  const agy = statuses.find((item) => item.id === "antigravity-cli");
  if (agy) {
    const bin = defaultAntigravityCliCommand(options.antigravityBin);
    const res = await runner(bin, ["update"], { cwd: repoDir, timeoutMs: INSTALL_TIMEOUT_MS, env });
    if (res.code === 0) {
      const afterRes = await runner(bin, ["--version"], { cwd: repoDir, timeoutMs: VERSION_PROBE_TIMEOUT_MS, env });
      const after = extractVersion(afterRes.stdout + "\n" + afterRes.stderr) ?? agy.installed;
      entries.push({
        label: agy.label,
        status: after && agy.installed && after !== agy.installed ? "updated" : "up-to-date",
        before: agy.installed,
        after,
      });
    } else {
      entries.push({ label: agy.label, status: "failed", before: agy.installed, detail: summarizeCommandFailure("agy update", res) });
    }
  }

  const anyUpdated = entries.some((entry) => entry.status === "updated");
  const anyFailed = entries.some((entry) => entry.status === "failed");
  const status = anyUpdated ? "updated" : anyFailed ? "failed" : "up-to-date";
  const summaryLines = entries.map((entry) => {
    if (entry.status === "updated") {
      return `- ${entry.label}: ${entry.before ?? "?"} to ${entry.after ?? "?"}`;
    }
    if (entry.status === "failed") {
      return `- ${entry.label}: failed (${entry.detail ?? "unknown error"})`;
    }
    return `- ${entry.label}: ${formatEntryVersion(entry)} (up to date)`;
  });
  const header = anyUpdated
    ? `Provider updates finished${sdkChanged ? " and TeleCode rebuilt cleanly" : ""}.`
    : anyFailed
      ? "Provider update encountered errors."
      : "All detected providers are already up to date.";

  return {
    status,
    message: [header, ...summaryLines].join("\n"),
    entries,
    sdkChanged,
    restartNeeded: sdkChanged || entries.some((entry) => entry.status === "updated" && entry.label.includes("Antigravity")),
    ...(anyFailed ? { error: entries.filter((entry) => entry.status === "failed").map((entry) => entry.detail).join("; ") } : {}),
  };
}

function formatEntryVersion(entry: ProviderUpdateEntry): string {
  return entry.after ?? entry.before ?? "unknown";
}

// Keep internal helper clean without mutating ProviderUpdateEntry shape.
export function formatProviderUpdateResult(result: ProviderApplyResult): string {
  const lines = [result.message.split("\n")[0] ?? result.message];
  for (const entry of result.entries) {
    if (entry.status === "updated") {
      lines.push(`- ${entry.label}: ${entry.before ?? "?"} to ${entry.after ?? "?"}`);
    } else if (entry.status === "failed" || entry.status === "rolled-back") {
      lines.push(`- ${entry.label}: ${entry.status} (${entry.detail ?? "unknown error"})`);
    } else {
      lines.push(`- ${entry.label}: ${formatEntryVersion(entry)} (up to date)`);
    }
  }
  return lines.join("\n");
}

export function loadUpdateState(stateFile: string): UpdateStateSnapshot {
  if (!existsSync(stateFile)) {
    return {};
  }
  try {
    const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as UpdateStateSnapshot;
    return typeof parsed === "object" && parsed ? parsed : {};
  } catch {
    return {};
  }
}

export function saveUpdateState(stateFile: string, state: UpdateStateSnapshot): void {
  mkdirSync(path.dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n", "utf8");
}

export async function triggerConfiguredRestart(
  restartCommand: string | undefined,
  options: {
    cwd?: string;
    onExit?: () => Promise<void> | void;
    delayMs?: number;
    platform?: NodeJS.Platform;
  } = {},
): Promise<RestartTriggerResult> {
  const trimmed = restartCommand?.trim();
  if (!trimmed) {
    return {
      triggered: false,
      mode: "none",
      detail: "No TELECODE_RESTART_CMD configured. Restart TeleCode manually to load the update.",
    };
  }

  const delayMs = options.delayMs ?? 1500;
  if (trimmed.toLowerCase() === "exit") {
    const timer = setTimeout(() => {
      void Promise.resolve(options.onExit?.()).finally(() => {
        process.exit(0);
      });
    }, delayMs);
    timer.unref?.();
    return {
      triggered: true,
      mode: "exit",
      detail: "Exiting shortly so your process manager (systemd, pm2, or Docker) restarts TeleCode.",
    };
  }

  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? resolveRepoDir();
  const launch = () => {
    if (platform === "win32") {
      const psCmd = trimmed.replace(/'/g, "''");
      const psCwd = cwd.replace(/'/g, "''");
      const psScript =
        "$s = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly; " +
        `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'cmd.exe /d /s /c "${psCmd}"'; CurrentDirectory = '${psCwd}'; ProcessStartupInformation = $s }; ` +
        "if ($r.ReturnValue -ne 0) { exit 1 }";
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript], {
        cwd,
        detached: true,
        windowsHide: true,
        stdio: "ignore",
      });
      child.unref();
      return;
    }

    const child = spawn(trimmed, {
      cwd,
      shell: true,
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    child.unref();
  };

  const timer = setTimeout(launch, delayMs);
  timer.unref?.();
  return {
    triggered: true,
    mode: "command",
    detail: "Restart command scheduled via TELECODE_RESTART_CMD.",
  };
}
