# Project coordinator design

Status: draft design, nothing built. Written 2026-11-15 for the owner's review, intended as the build brief for whichever model implements it. It extends `roundtable-design.md`; the decisions recorded there still hold (topics are projects, one voice at a time, seeing is free and waking costs tokens, only the owner approves).

## What the owner asked for

One conversation in Telegram where he describes work once and sessions are started, tracked and reported on for him, across Claude, Codex and any provider added later. His stated requirements:

1. The coordinator must survive its provider running out of usage. Another provider takes over without losing the project.
2. The coordinator's context must not bloat.
3. The coordinator can pick up earlier sessions and continue them.
4. Workers may use their provider's native sub-agents.
5. Low token waste throughout.
6. Free choice of provider and model per job, with no project code that assumes a particular provider.

## The one idea everything follows from

**The project lives in a ledger on disk that TeleCode's code owns. No model's context is ever the only place a fact is stored.**

Every model session in a project, including the coordinator, is therefore disposable. Replacing it means starting a fresh session on any provider and handing it a short briefing built from the ledger. The same mechanism serves three needs:

- **Failover:** provider out of usage, start the seat on another provider.
- **Context control:** seat grown too large, start a fresh seat on the same or another provider.
- **Provider freedom:** nothing in the ledger is provider-specific.

## Three layers

1. **Supervisor: TeleCode code, zero tokens.** Owns the ledger, starts and stops sessions, waits for workers, decides who gets woken, enforces budgets and approvals, detects usage limits, rotates and fails over the seat, answers status commands. Anything that can be decided by a rule is decided here.
2. **Coordinator seat: one model session, cheap and replaceable.** Its only job is judgment: split the owner's request into tasks, write worker briefs, pick a role for each task, read worker reports, decide the next step, talk to the owner. It does no project work itself beyond answering quick questions.
3. **Threads: worker sessions.** Ordinary TeleCode sessions on any provider, each doing one piece of work in its own context and ending with a short report.

"Who manages the coordinator" is answered by layer 1: code does. The model in the seat never manages itself.

## The ledger

Location: `<workspace>/.telecode/projects/<projectId>/`. Plain files, written atomically, no BOM.

- `project.json`: name, goal, standing instructions (capped, about 4,000 characters), role preferences, budgets, the lane it belongs to, current seat (provider, model, effort, provider session ID, seat generation number).
- `threads.json`: one record per thread: number, title, brief, role, provider, model, effort, workspace, write mode, provider session ID, state, last report, artifacts, claimed files, dependencies, token counts, context size, last activity time, origin (new, adopted-resume, adopted-digest, handover-of thread N).
- `log.jsonl`: append-only events. Owner messages verbatim, every seat action with its one-line reason, thread state changes, approvals, rotations, failovers. This is the audit trail and the source for deltas.
- `notes.md`: the seat's working notes: decisions made, constraints learned, what is planned next. Capped at about 6,000 characters; when full the seat must condense before adding.

Thread states: `working`, `waiting-on-owner`, `done`, `failed`, `parked` (limit hit or paused), `resolved`.

The seat changes the ledger only through the project tools below. Each tool call is recorded before it takes effect. That is what makes an unannounced death of the seat harmless: the ledger is already current.

## Project tools for the seat

Delivered as one small command-line helper plus a skill with a one-line description, the same pattern as `skills/peer-review`. Any provider that can run a shell command can use it, so a new provider needs no new integration. The helper talks to the running bridge over a local-only channel (named pipe or loopback) and authenticates with a per-seat token passed in the seat's environment. It must refuse calls from sessions that are not the current seat generation.

Commands (JSON in, JSON out, all outputs size-capped):

- `thread start`: title, brief, role or explicit provider/model/effort, workspace, write mode (`read-only` default, or `write` with a file or folder claim), sub-agents allowed or not, dependencies.
- `thread send`: follow-up to an existing thread.
- `thread list`: one line per open thread: state, provider, context size, idle time, last report headline.
- `thread report`: a thread's last report. A `--detail` option returns a bounded transcript tail.
- `thread stop`, `thread resolve`.
- `session find`: search earlier sessions by text; returns titles, dates, provider, size. No content.
- `session adopt`: bring an earlier session in as a thread (see "Earlier sessions").
- `note`: replace or append to `notes.md`.
- `usage`: current headroom per provider, from the usage readers TeleCode already has.

The seat ends its turn after dispatching. It never waits or polls. Waiting is the supervisor's job.

## Token economy rules

These are requirements, not suggestions. Phase 1 must measure them.

1. **The seat never reads worker transcripts.** Every thread brief ends with a fixed report contract: outcome, evidence, files changed, open questions, at most about 150 words. The supervisor stores the report and that is all the seat receives. Detail stays in the thread and is fetched only on request, bounded.
2. **Waking is decided by code.** The seat is woken only by an owner message addressed to the project, or by a bundle of thread events (finished, failed, needs a decision the seat can make). Events arriving close together are delivered as one bundle. Worker progress never wakes the seat.
3. **No tokens while workers run.** Between dispatch and the next bundle the seat is idle.
4. **Status is free.** `/threads`, opening a thread, stopping one, pausing the project and reading the last report are answered by the supervisor from the ledger without any model turn.
5. **Direct steering bypasses the seat.** A message addressed to a thread goes straight to that worker. It is logged, and the seat sees it in its next delta without being woken for it.
6. **Permission prompts bypass the seat.** A worker's approval request is shown to the owner by the supervisor, labelled with the thread, and the answer goes straight back.
7. **The seat runs on a cheap setting.** Routing and planning do not need the strongest model. Default the seat to a mid-tier model at low or medium effort; spend the strong models in threads that need them.
8. **Briefs do not repeat shared context.** Workers already load `AGENTS.md` and shared memory. A brief carries the task, the constraints specific to it, the project's standing instructions and the report contract.
9. **Reuse a thread only when it is cheap.** `thread list` shows context size and idle time. A large thread idle past the provider's cache lifetime re-reads everything on the next message, so new work in that area starts a fresh thread seeded with the old thread's report.
10. **Budgets stop runaway work.** Per project: maximum concurrent threads (default 2), maximum threads per day, a token budget, and a stall counter (two bundles with no state progress). Hitting any of them pauses the project and asks the owner. Never silently continue.
11. **Small things are answered in place.** A quick question is answered by the seat without starting a thread.

## Seat context control: rotation

The supervisor tracks the seat's live context size from the provider's usage events (`contextTokens` already exists on `usage_updated`).

- At a turn boundary, when the seat exceeds a threshold (default 50,000 tokens, configurable, and never more than 40% of the model's window), the supervisor rotates.
- Planned rotation: one short final turn asks the outgoing seat to bring `notes.md` up to date. Then a new session starts with the briefing. The old session is kept on disk, never deleted, but not used again.
- Provider compaction is not relied on. It differs per provider, cannot move between providers and is not inspectable.

The briefing, built by code, target under 3,000 tokens:

1. Project goal and standing instructions.
2. `notes.md`.
3. Open threads, one line each. Resolved threads as a count plus the last five headlines.
4. Items waiting on the owner.
5. The last ten owner messages verbatim (each truncated if very long).
6. The tool reference, a few lines.

Rotation also happens when the owner asks for a different seat (`/project seat codex`) or when the seat has been idle long enough that its cache is cold and its context is large: a fresh seat is then cheaper than waking the old one.

## Failover when a provider runs out of usage

All providers must report a limit hit in one normalized form: provider, which limit, and when it resets if known. This is a new adapter requirement (see "Provider contract").

Seat failover:

1. A seat turn fails with a limit signal, or the usage reader shows the seat's provider above a threshold (default 95%) before a turn starts.
2. The supervisor picks the next entry in the `coordinator` role preference list whose provider has headroom.
3. It starts a fresh seat there with the briefing, re-delivers the message or bundle that was in flight, and tells the owner in one line what happened and when the first provider resets.
4. No final turn is possible on the dead seat. This is why notes and log are written as the seat works, not at the end.

Recommended default: seat failover is automatic and announced, because the seat is cheap and its state is on disk.

Thread failover is different, because a worker holds real work in its context:

1. The thread is marked `parked` with the reset time.
2. The supervisor asks the owner, with buttons: wait for the reset; hand the thread to another provider; use a banked limit reset if one is available (the `/resets` feature).
3. A handover builds a new thread on the chosen provider from: the original brief, the parked thread's last report if any, a bounded transcript tail of its own narration, and the state of its files (for git folders, status and diff summary). No model turn is needed to build it. The new thread's first instruction is to verify the file state before continuing.

Recommended default: ask the owner for thread failover. A per-project setting may allow automatic handover for read-only threads.

Proactive routing: before starting any thread the supervisor checks headroom. If the preferred provider for that role is nearly out, it uses the next one and says so.

## Provider freedom

Project code never names a provider. It uses roles.

- Roles: `coordinator`, `builder`, `reviewer`, `researcher`, `quick`. More can be added in config.
- Each role maps to an ordered list of provider, model and effort entries, in a config file. Example shape: `builder: [codex strong-model high, claude strong-model high, other-provider ...]`.
- The seat asks for a role. The supervisor resolves it to the first entry with headroom. The seat may name an explicit provider and model when it has a reason, and records the reason.
- The owner overrides everything: per message ("use Codex for this"), per thread, or per project.
- Model names are never guessed. Resolve them through the same live discovery the peer-review helper uses.

### Provider contract

A provider can take part once its adapter offers, beyond today's `AgentProviderAdapter`:

1. Session creation with explicit model and effort.
2. The normalized limit signal described above.
3. Live context size reporting, or a declared absence so the supervisor falls back to counting turns.
4. A bounded transcript tail reader (for handovers and adoption digests).
5. Session listing with size, for adoption.
6. A headroom reader, or a declared absence (then the provider is only chosen when named or when others are exhausted).

Capabilities a provider lacks must be declared, and the supervisor must degrade with a clear message instead of failing.

## Sub-agents

- A thread may use its provider's native sub-agents for side tasks inside its own work when its brief allows it. That keeps search noise out of the thread's context and is usually a saving. Default: allowed for read-only side tasks.
- The seat must not use sub-agents for project work. They would be invisible to the ledger and die with the seat.
- Anything that must survive, be visible in `/threads`, cross providers, or be steered by the owner is a thread, not a sub-agent.

## Earlier sessions

The seat can find and bring in sessions from before the project existed, from any provider. TeleCode already has cross-provider session search.

- `session find` returns candidates with size. The seat or the owner picks one.
- **Adopt by resume:** the session becomes a thread and continues in its own context. Same provider only. The supervisor shows the size first, because a large cold session re-reads everything on its first turn. A session that is busy in another topic cannot be adopted until it is idle; adoption links it to the project and blocks double use.
- **Adopt by digest:** a fresh thread on any provider is seeded with a digest of the old session. The digest is built by code first: opening request, the latest compaction summary if one exists, the last few assistant messages, files touched. If that is too thin, one summary pass on a cheap model is allowed and its cost is reported.
- Default: digest when the session is large or the target provider differs, resume when it is small and warm.

## Telegram surface

One topic is one project. Only the seat speaks by default; workers stay quiet except for protocol messages.

- `/project new <name>`: start a project in this topic. The next message is the goal.
- `/project`: status in one message: seat provider, open threads, items waiting on the owner, usage spent.
- `/project seat <provider or role>`: move the seat.
- `/project pause`, `/project resume`, `/project close`.
- `/threads`: threads grouped by state, read out as plain sentences, each with its number.
- `/thread <n>`: last report of that thread. `/thread <n> <text>` or a reply to one of its messages steers it directly.
- `/thread <n> listen`: hear that worker's progress live until turned off.
- Messages from workers are prefixed with the thread number and title. Questions and approval requests always come through; progress follows the topic's verbosity setting.
- Everything is plain text. No tables, nothing that requires looking at a layout.

## Approvals and outward actions

- Only the owner approves. The seat cannot approve anything on his behalf, and a worker's or the seat's message is never approval.
- A worker that prepares a message, post or email stops in `waiting-on-owner` with the draft. The draft is shown to the owner in full. His answer goes to the worker holding the draft.
- The existing rule stays: nothing is sent outward without an explicit ok for that specific item.

## Parallel writing

Taken from the roundtable design:

- Threads are read-only unless started with `write` and a claim.
- One writer per folder. A second writer in the same git repository gets its own worktree. In a folder without git, writers run one after another.
- Claims expire, so a dead thread does not lock files forever.
- Splitting work between parallel writers needs the owner's ok first.

## Restart and failure behaviour

- On bridge start, the supervisor reloads every open project from its ledger. Threads that were `working` are marked `parked: interrupted`. The owner gets one line per project. No model is woken until he says so.
- A seat that ends a turn without dispatching, answering or noting anything counts toward the stall counter.
- A worker that ends without a report gets one automatic request for the report; after that the thread is `failed` with a transcript tail attached.
- Thread sessions are hidden from the normal session lists, the same way peer-review sessions are, so `latest` and `previous` never select a worker.

## Build order

Each phase ends with tests and a measured token figure, and needs the owner's go before the next.

1. **Foundations, no model involved.** Ledger module, role resolution, normalized limit signal for Claude and Codex, headroom check, briefing builder. Unit tests only.
2. **One seat, serial read-only threads.** `/project new`, the helper with `thread start`, `list`, `report`, `send`, `note`, the report contract, bundled wake-ups, hidden worker sessions. Measure seat tokens per dispatch-and-report cycle and record the number here.
3. **Rotation and failover.** Context threshold rotation, seat failover on a simulated limit, thread parking with the three-way question. The acceptance test: kill the seat mid-project, start it on the other provider, and it continues correctly from the ledger alone.
4. **Owner controls.** `/threads`, `/thread`, direct steering, permission pass-through, budgets and stall stop.
5. **Earlier sessions.** `session find`, adopt by resume, adopt by digest.
6. **Parallel writing.** Claims, worktrees, write threads.

## Open decisions for the owner

1. Seat failover automatic and announced (recommended), or ask first?
2. Thread failover: always ask (recommended), or automatic for read-only threads?
3. Default seat: the provider with the most headroom at that moment (recommended), or a fixed favourite?
4. Default concurrency of 2 threads: right starting point?

## To verify during the build

- Whether each provider's limit error can be told apart reliably from other failures, and whether it carries a reset time.
- Whether Claude reports live context size in every backend TeleCode supports.
- Real token cost of one seat cycle, and whether provider caching behaves as assumed for an idle seat.
- Whether a mid-turn limit hit on a worker leaves its files in a state a handover can trust.
