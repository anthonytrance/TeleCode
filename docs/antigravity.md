# Antigravity in TeleCode

Verified on Windows with Antigravity CLI 1.5.20. Initial testing used the personal
Starter Quota (`free-tier`). Google AI Pro was subsequently subscribed on
2026-11-30, at EUR 10.99/month for two months, renewing at EUR 21.99/month from
2027-01-30. API billing and credit overage remain disabled. After rebuilding,
restart through the two-phase TeleCode launcher and verify its later receipt.
The launcher's successful exit confirms scheduling, not replacement startup.

## Command guide

`/verbosity edit`, `/verbosity messages` and `/verbosity none` are shared chat
preferences across Codex, Claude, Antigravity and Hermes. They persist per chat
and topic, independently of the selected provider or native conversation.
WhatsApp has independent preferences and does not reset them on startup.
Questions, permission requests, important errors and final answers bypass
ordinary progress suppression. Native tool calls remain internal.

Antigravity ACP children use native `AGY_CLI_AUTO_COMPACT_OVERRIDE=200000` by
default. An explicit host override takes precedence. This controls the native
checkpoint threshold, without changing the model's advertised context window or
starting replacement conversations. The installed CLI 1.5.20 supports it; Google
added expanded threshold controls in 1.5.15. `/status` reports the configured
threshold. The threshold is not a measured quota multiplier.

Source: https://antigravity.google/docs/changelog

Public narration flushes on both new tool calls and tool updates. Delivery logs
record the session, text length and sent/edited/suppressed status, without copying
message contents. Each turn reminds the agent to send public progress regularly.
The bridge cannot produce a genuine milestone update the model never wrote.

`/antigravity` or `/agy` selects the last Antigravity conversation in this chat.
`/agy your request` selects it and sends the request. Ordinary text, voice notes,
photos, documents and videos then use Antigravity. `/provider antigravity` also
sets the lane's default provider.

`/new antigravity` starts a fresh conversation from any provider. While using
Antigravity, `/new` starts fresh in the default folder and `/new EXISTING_FOLDER`
starts elsewhere. `/new claude`, `/new codex`, `/new hermes` and
`/new hermes:NAME` go directly to the requested provider, including model or
workspace arguments supported by that provider. Existing provider aliases also
work. These commands preserve an Antigravity turn already running in the background.
`/fork` starts fresh in the current folder. ACP does not expose
conversation cloning, so `/fork` explains that it does not copy history. `/clear`
also starts fresh and preserves earlier conversations.

`/sessions` includes saved TeleCode records and Antigravity's native conversations.
`/use 2`, `/switch 2`, `use 2`, `/prev`, `/next` and `/sessionorder` share TeleCode's
numbering and order. Native IDs and folders persist across restarts. A failed
resume never creates a replacement conversation automatically.
Returning with `/claude` or `/codex` (also `/provider claude` or
`/provider codex`) restores that provider's parked or persisted native conversation.
If no provider pointer exists, a previously selected conversation takes priority
over newly refreshed history imports. History discovery never changes this choice.

Switching away leaves a running turn working. Its final answer arrives with its
conversation name. `/stop` stops the selected session; `/stop 2` can stop a
background session by its current number. The default parallel-turn limit is
three. A native conversation cannot work in two chats simultaneously. Idle copies
close before a conversation moves between chats.

Message reactions use the existing shared reaction helpers and enable setting:
eyes while a turn works, thumbs-up after successful completion, and no reaction
after a stop or failure. Queued turns react when they start. Reactions stay on
their originating message if the user changes sessions. Text, voice, photos and
documents share this behavior. A rejected reaction cannot interrupt the reply.

Messages sent while busy queue for that conversation. `s` or `/qsteer` sends the
latest queued text as guidance, `d` or `/qdrop` discards it. `/steer your guidance`
sends text directly into the running turn. Attachments stay queued for their own
turn. Stop or failure discards queued messages with a notification. Queues do not
replay automatically after restart.
Steering keeps the original TeleCode job, reactions and progress routing alive
until the replacement ACP prompt finishes. An `end_turn` response from the old
prompt is a handoff, not a final answer. Rapid guidance is ordered at each handoff.
Answer a pending approval/question before steering; a rejected handoff preserves
the original turn and queued guidance. Native failures after an accepted handoff
are still reported as failures.

`/status`, `/session`, `/auth` and `/context` show native ID, folder, model, plan,
queue, last-turn tokens and reported context usage. `/usage` or `/quota` instead
runs the official `agy -p /usage` command with a 20-second deadline, reporting
live Gemini weekly and five-hour percentages and local reset times. It does not
send an inference prompt or disturb a running conversation. Placeholder epoch
dates are never shown as real resets. Third-party quota rows are excluded since
those models are unavailable to this custom ACP client. The current CLI emits
tab-separated group, window, percentage and ISO reset timestamp fields.

`/model`, `/effort` and `/mode` list actual server choices. Supply a listed value
or number to change one. `/model neon`, `/model carbon`, `/model argon` and
`/model hydrogen`, or plain `model neon`, resolve only uniquely offered Gemini
choices. Full names and IDs also work, regardless of case or punctuation.
Editor-restricted third-party models are filtered out. Explicit model, thinking
and mode choices carry into fresh sessions. A removed choice produces a clear
warning stating the new session's actual default, rather than preventing `/new`.

## Requested second opinions

The canonical `peer-review` skill is registered in all three providers. Antigravity
can ask Claude or Codex. Codex and Claude can ask Antigravity when the human
explicitly requests its opinion. The helper requires `humanRequested: true` for
that direction. It uses the normal Google CLI login and existing subscription,
never an API key, Cloud billing, automatic overage or provider fallback. It does
not enable unattended, bulk or recursive review loops.

Provide the code, diff or other question and evidence in the request itself.
The Antigravity reviewer uses a separate native session, explicit model and
effort, native sandbox and planning mode, and refuses every requested tool
permission. Native automatically permitted reads can still occur, so this is
not an OS-enforced read-only boundary. Private review IDs are excluded from
ordinary session browsing and are available for explicit helper follow-ups.
Timeout, cancellation and caller loss use the existing process-tree cleanup.

On 2026-11-30 a live helper call through the signed-in subscription passed with
Gemini 4 Hydrogen, low effort and planning mode. It independently identified a
defect in supplied JavaScript, returned the requested canary, and used no tools.
Native review ID: `d508ba2c-3854-42be-9736-0d02d48c8494`.
The workflow implements the user's explicit one-off choice; it does not claim
Google has approved an exception to its published automation guidance.
The final TypeScript build, shared skill validation, and 239 tests across nine
provider, command-routing and peer-review suites passed. The live review worker
exited, and its native ID has a ready receipt in the helper's private registry.

## Approvals and message delivery

`/permissions` reports the current approval mode. `/permissions yolo`, `/yolo`
or `/yolo on` allows every Antigravity tool action automatically across this
TeleCode profile's sessions and workspaces. The choice persists across restarts
in the provider state directory. Anthony explicitly requested YOLO rather than
remembered approvals for individual actions. New native connections use the
official `agy acp --dangerously-skip-permissions` flag. Existing running
connections automatically select each requested native allow option, including
already pending approvals. Routine tool actions no longer need Telegram clicks.

`/permissions ask` or `/yolo off` restores normal native approvals. Idle native
connections launched with permission bypass are closed and later resume the
same conversation without that flag. Running bypass connections must be stopped
or finished before ask can be enabled. A fresh installation defaults to ask.
This provider setting does not change the separate bounded peer-review helper.

In ask mode, approval messages describe the action. Use native buttons, `/allow ID`
for the offered one-time permission, `/allow ID always` for an offered
`allow_always` choice, or `/deny ID`. A plain yes/no or `always` works when exactly
one approval is pending for the selected session. Native option IDs are carried
as structured data, preserving punctuation and avoiding dependence on the
display language. An always request without an offered always option approves
nothing and leaves the request pending. Antigravity controls the selected
option's scope and persistence. Expired, unknown or cancelled approvals cannot
authorize anything. Configured shared skills, rules and memory may be read
within their canonical paths. Other operations retain native permission handling
in ask mode.

Telegram receives public progress narration, approval requests, final answers and
terminal turn errors. Routine tool starts, completions and recoverable tool
failures remain internal and are not added to replay buffers. Native tool
boundaries still flush preceding public narration before the final answer.

Background tasks and `/schedule` wake-ups are supported across ACP. Non-daemon
background `run_command` jobs and one-shot `schedule` timers keep the turn open
until their reactive wake-up completes; while any tool call remains in progress,
mid-run narration and `NotificationTimeoutSeconds` nudges flush via debounced
status messages instead of waiting until final completion. Daemon schedules
(`IsDaemon: true`) return immediately while keeping their tool entry active: the
session stays alive across switches and background completion until active
tasks finish and any autonomous wake-up reply is delivered (with background
context labels, `/verbosity none` bypass, transcript recording, `/status`
reporting, and `/stop` cancellation).

Live verification with CLI 1.5.20 used the same read-only developer-documentation
MCP action that previously requested approval. With native YOLO enabled it
completed one tool call and returned assistant text with zero permission requests.

`/commands` and `/skills` list native commands and skills actually announced by
this CLI. `/compact` forwards the native compaction command. `/help` gives the
Antigravity guide, `/help all` gives the full reference. Unknown commands and old
Codex menu buttons never silently reach Codex.

`/rename NAME` saves a TeleCode title. `/history` shows the last ten saved messages;
`/last`, `/copy` and `/repeat` show the latest answer. `/retry` explicitly resends
the last user prompt. `/find WORDS` searches saved TeleCode Antigravity transcripts
and titles alongside Claude/Codex results. Older bodies of conversations created
outside TeleCode are not imported into history/search, but their native context
still resumes. `/jobs` and `/replay` use existing shared job/output storage.

`/backend`, `/workspace`, `/mcp`, `/login` and `/logout` give provider-specific
information. Account changes use Antigravity's own authentication flow. Codex
launch profiles, child-thread navigation, rollback, summary-based handoffs and
Codex native goal orchestration are not ACP features. Native commands may expose
their own related functions through `/commands`. Hosted OpenAI apps are separate
capabilities. Public progress narration uses messages, without Codex's rolling
edit-mode progress renderer. Antigravity is not enabled as a guest provider.

## Installation and shared context

Install the official `agy` CLI using Google's installer. The Windows installer
uses `%LOCALAPPDATA%/agy/bin/agy.exe`; the probe also accepts
`ANTIGRAVITY_CLI_PATH` or `--agy`. Authenticate through the interactive CLI, or
use `agy acp --login` for the manual browser-code flow. Keep credentials in the
CLI's operating-system credential store, outside the repository.

The prepared local environment uses the CLI's normal `.gemini` home, linked to
the internal agent-storage volume. Its configuration points at existing shared
resources rather than copying their contents:

* `GEMINI.md` provides TeleCode-specific startup instructions and the shared
  memory-index location. A `memory` directory junction reaches the existing
  Claude/Codex memory directory.
* `config/rules.json` has an `entries` array of `{ "path": "..." }` objects
  pointing to the canonical workspace `AGENTS.md`.
* `config/skills.json` uses the same `entries` format for canonical skill sources.
  The directory scanner skipped linked skill directories in this installation,
  so those skill source directories are also listed explicitly. `agy -p /skills`
  discovered all 34 shared personal skills, plus seven CLI built-ins.
* `config/mcp_config.json` exposes the local Hermes tools, CUA Driver, and OpenAI
  developer-documentation server. `agy mcp list` confirmed their registration.
  A live ACP `search_openai_docs` call passed with a one-time approval restricted
  to that read-only fixture. Individual Hermes and CUA calls were not exercised
  through Antigravity. Codex's hosted app tools and
  host-specific Node REPL are not supplied by this standalone CLI.
* `antigravity-cli/settings.json` disables credit overage and terminal effects.
  Configured file-read rules did not eliminate ACP permission requests for
  resources outside the workspace. The ACP client must handle those requests.

Resolve machine-specific paths at setup time. Keep one canonical skill and
memory source, and never duplicate credentials into these manifests.

## Communication with TeleCode

Use Google's documented ACP endpoint, `agy acp --disable-telemetry`, with piped
stdin/stdout and hidden windows. It speaks newline-delimited JSON-RPC 2.0.
Reserve stdout for protocol traffic; collect stderr separately.

The verified exchange is:

1. `initialize` with `protocolVersion: 1`, client information, and capabilities.
2. `session/new` with the absolute workspace `cwd` and `mcpServers: []`.
3. `session/prompt` with the returned `sessionId` and text-content blocks.
4. Consume `session/update` notifications while awaiting the prompt response.
5. Answer `session/request_permission` explicitly, selecting an offered option
   or returning a cancelled outcome.

Two prompts returned the same canary in one session, proving replies and
conversation continuity. A third prompt successfully read the shared memory
index and the canonical web-research skill after exact-file approvals. ACP
reported `free-tier`; no subscription, API key, or overage was needed.

The standalone preflight is `scripts/antigravity-acp-smoke.mjs`. It accepts
`--workspace`, `--agy`, `--timeout-ms`, an optional `--read-prompt`, and repeated
`--allow-read-file` arguments. It denies permission requests by default. Explicit
file approvals allow only `kind: read` calls whose paths resolve to the selected
existing files. It does not approve commands or writes, and it bounds shutdown.
Tool logs contain metadata rather than complete file contents.

In TeleCode, launch any live ACP probe or server through the workspace's
`launch_detached.py`, with the configured venv Python and a log outside the
repository. Direct shell backgrounding can keep the Telegram turn open on
Windows. The probe itself never starts the Telegram bot or changes providers.

## Adapter implementation and tests

The implementation is in `src/providers/antigravity-client.ts`,
`antigravity-adapter.ts` and `antigravity-controller.ts`. `bot.ts` registers the
controller after authorization and guest restrictions. The transport owns
NDJSON requests, stderr, child failure and bounded disposal. The adapter owns
native sessions, models, approvals, updates and transcripts. The controller owns
TeleCode commands, queues, job tracking, background delivery and lifecycle.

The executable resolver uses `ANTIGRAVITY_CLI_PATH`, then the standard Windows
installation, then `agy` on PATH. `ENABLE_ANTIGRAVITY_PROVIDER` overrides automatic
installation detection. `ANTIGRAVITY_MAX_PARALLEL_TURNS` defaults to 3. Credentials
remain in the CLI's own operating-system credential store.

`test/antigravity.test.ts` covers native IDs, cold resume, failures, approvals,
cancel, steering, queues, parallel sessions, discovery, search, voice and uploads.
The progress-delivery fixture holds a turn open while emitting two rounds of
public narration and tool activity, verifies that Telegram sends them before
completion, and checks that the final reply arrives once without repeated
narration. Private thought chunks and another native session's text are excluded.
Its Codex factory throws to detect accidental routing. Telegram calls are mocked,
so no test messages reach real chats. Run `npm test -- test/antigravity.test.ts`.
Build with `npm run build`.

`scripts/antigravity-provider-smoke.mjs` tests the compiled adapter against the
installed CLI. A live five-turn run passed model/effort/mode changes, exact canary
responses, cold resume of the same native ID, native compaction, in-flight cancel
and recovery. Session `722ff4c9-9165-4693-bcfb-b065fdc76263` passed on the free
Starter Quota. Reported context was 18,387 of 1,048,576 tokens. Optional `--mcp`
adds a read-only developer-documentation MCP fixture. Launch live probes through
`launch_detached.py`, never directly through the Telegram session's shell.
The MCP-only run passed in session `fbd2f75a-be76-45a6-b5d8-a8acd959b6a7`.
On 2026-11-30, `--progress-only` passed on Gemini 4 Hydrogen (Low), session
`26151d4e-7b58-41e5-944a-9440a71e4699`: public progress preceded the read-only MCP
search, which preceded the final reply. This exercises the real ACP provider;
the separate routing fixture mocks Telegram's API, so no test messages were
sent to real chats. The smoke probe now prefers Hydrogen over the retiring
Flash model. The build and 218 tests across seven provider/routing suites passed.
The later reaction fix passed the build and 203 tests across six suites,
including start/success, quota failure, cancellation, controller failure, queued
and background messages, disabled reactions, rejected Telegram reactions, and
voice/photo/document inputs. Reaction API requests were mocked.

On 2026-11-30, `--steering-only` passed against the compiled adapter and CLI 1.5.20
on Google AI Pro / Gemini 4 Hydrogen (Low), native session
`376025a8-af19-49f9-b5fb-735bd54b220f`. Two steering changes produced three native
prompt responses but one logical job, one final canary answer and one terminal
status, with no premature completion. The fixture uses no tools or file changes
and no real Telegram messages. Routing fixtures additionally cover cold return
to Claude with refreshed imports, rapid/reordered handoffs, rejected guidance,
pending approvals, queue retention and cancellation.
The build and 60 Antigravity provider/routing tests passed. The full 845-test run
had four timing failures in unrelated Claude/Codex suites; all 52 tests in those
three suites passed on an isolated rerun. Two further Antigravity regressions
for fast completion and late native failure passed in the 60-test provider run.

Google's [official ACP documentation](https://antigravity.google/docs/ide/extensions/acp)
supports custom clients. A [Google collaborator's clarification](https://github.com/google-antigravity/antigravity-cli/issues/1493)
distinguishes human-driven chat UIs from another agent or unattended orchestrator
generating prompts with consumer OAuth. TeleCode sends the human's prompts and
guidance to the unmodified official agent. It does not extract tokens, use an
undocumented consumer API, synthesize agent continuation prompts, retry failures
automatically or fall back to paid billing.

## Primary references

Retrieved 2026-11-29. Installed behavior above was also checked locally.

* https://github.com/google-antigravity/antigravity-cli/issues/1493
* https://antigravity.google/docs/cli-reference?hl=en
* https://antigravity.google/docs/cli/reference
* https://antigravity.google/docs/commands/compact

* https://antigravity.google/docs/getting-started?tab=cli
* https://antigravity.google/docs/install?tab=cli
* https://antigravity.google/docs/features?tab=cli
* https://antigravity.google/docs/settings
* https://antigravity.google/docs/changelog?ide=vscode&tab=extensions
* https://antigravity.google/docs/cli/using/
* https://antigravity.google/docs/customization-discovery/
* https://antigravity.google/docs/skills/
* https://antigravity.google/docs/rules/
* https://antigravity.google/docs/mcp/
* https://antigravity.google/docs/permissions
* https://antigravity.google/docs/cli/headless/
* https://antigravity.google/docs/cli/acp/
* https://antigravity.google/docs/ide/extensions/acp
* https://antigravity.google/docs/faq/
* https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/

Subscription research used the signed-in Google One offer pages. Offers are
account-specific and should be checked again before any purchase:

* https://one.google.com/about/google-ai-plans/
* https://one.google.com/ai?hl=en
* https://one.google.com/plans?authuser=0
* https://discuss.ai.google.dev/t/google-ai-pro-black-friday-2026/204406
