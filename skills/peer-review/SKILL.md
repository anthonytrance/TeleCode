---
name: peer-review
description: "Ask Claude, Codex or Antigravity for an independent second opinion or follow-up."
---

Use another provider for a focused second opinion when it helps the authorized task. Codex and Claude can ask each other or Antigravity. Antigravity can ask either Claude or Codex. Choose the reviewer best suited to the question, and use two only when the task warrants two independent opinions. The caller chooses the model, effort and absolute working directory on every call. Do not inherit another session's settings or ask the user to choose routine review parameters.

Antigravity second opinions require an explicit human request, such as "ask Antigravity about this code" or "get its opinion on my question". Set `humanRequested: true` only when that request exists. Use the existing signed-in consumer CLI subscription. Never switch to API keys, Google Cloud billing, credit overage or another provider automatically. Do not create unattended review loops, bulk review jobs or recursive agent reviews. This is the user's chosen one-off workflow, not a claim that Google has approved it as an exception to its published automation guidance.

Run `node "<this skill directory>/scripts/peer-review.mjs"` with a JSON request on stdin, or one temporary request-file path. Install it once and link or register that canonical folder in the Claude, Codex and Antigravity skill manifests. Use structured tool arguments or a literal PowerShell here-string, never interpolate prompt text into a shell command. Remove temporary request files afterward.

Request fields: `provider` (`codex`, `claude` or `antigravity`), `model`, `effort`, `cwd`, `prompt`. Antigravity also requires `humanRequested: true`. Optional: `resume` (a session ID returned by this helper), `timeoutMs` (default 180000, maximum 1800000), `files` (see Media below).

Example request, replacing the directory placeholder with the caller's actual absolute working directory:
```json
{"provider":"claude","model":"sonnet","effort":"high","cwd":"<absolute working directory>","prompt":"Independently review skills/peer-review/scripts/peer-review.mjs for process cleanup bugs. Cite file locations and evidence."}
```

Never guess a model name. Run `node "<this skill directory>/scripts/peer-review.mjs" --models` first: it reads Codex's account cache and queries the installed Claude and Antigravity CLIs live for models and supported efforts. Discovery sends no inference prompts, has 20-second deadlines and never falls back to a fixed list. Each provider includes a `fetchedAt` or `error`; an unknown effort list is null, not verified support. Antigravity lists Gemini families and validates the requested family and effort against the actual ACP session again before sending the question. When the user names a model loosely, map it to the actual listed name and effort and say which one you picked.

Codex efforts: minimal, low, medium, high, xhigh, max, ultra, persistent. Claude and Antigravity efforts: low, medium, high, xhigh, max. Actual model support varies. Choose a model available on the installed provider; report provider rejection or an applied-setting difference honestly. `applied` values of null mean the provider did not report them, not that the requested values were verified.

Give the reviewer the question, relevant facts, constraints and selected files or diff. For an independent first opinion, omit your preferred answer. Applicable AGENTS.md/CLAUDE.md instructions still apply; shared memory can be read if relevant. Do not copy the entire parent conversation or all memory by default. Reviews cannot edit files, update memory or send messages. For Claude, provide command results or diffs in the prompt because its review tools are Read, Grep and Glob.

For Antigravity, include the actual code, diff, question and relevant evidence in `prompt`, not just file names. Its dedicated ACP client selects native sandbox and planning mode, denies every requested tool permission and asks it to answer from the supplied evidence (plus the listed `files`, read with its built-in reader). This is not an operating-system read-only security boundary; native automatically allowed reads may still occur. The session never borrows an active TeleCode conversation. Its private native ID is registered for explicit follow-ups and hidden from ordinary session browsing. No automatic retry is performed on quota or authentication failure.

The helper returns one JSON object: `ok`, `answer`, `sessionId`, `requested`, `applied`, and tool/usage information when available. Failures include `code` and `error` and exit nonzero. Read the result before using any findings. Check factual claims and decide what to accept; another agent's answer is not human approval.

## Media: video, audio, images

`files` is a list of 1 to 20 absolute paths inside `cwd` (the helper requires this to keep the reviewer inside one folder: copy the file into the review folder or choose its folder as `cwd`). The helper lists them in the prompt and the reviewer opens them itself. What each provider can open:

- **Antigravity**: video, audio, images, PDFs. Its Gemini file reader watches video at about 1 frame per second and usually hears the sound track, but sound did not arrive on every run in tests (2026-12-01), so the prompt asks it to state plainly what it could see and hear. Gemini 4 Neon read text, colour and a test tone correctly on 2026-12-06. Only the built-in reader is allowed; no commands. Reading files inside the workspace needs no permission in sandbox mode.
- **Claude**: images and PDFs, through Read.
- **Codex**: images, attached with `--image`.

The helper refuses a file type a provider can't open, so ask Antigravity for video and audio. The result adds `filesRead` and `filesUnread` for Antigravity: if a file is unread, the answer about it is a guess, so don't use it. Antigravity refuses inline media over 24 MB (25165824 bytes): on 2026-12-15 a 35.8 MB reel came back `ok: true` with the file under `filesRead` and an answer that was only the error "request inline media budget exceeded". Send a smaller review copy (720p, CRF 26, same sound: about 6 MB for 27 s) and always read the answer before trusting `ok`. A 1 fps viewer misses anything shorter than a second (a one-frame flash, a quick cut); check those with frame-exact tools. A video longer than a few minutes is slow and may hit `timeoutMs`; raise it to 600000 for a reel-length review.

Example: `{"provider":"antigravity","model":"gemini-4-neon","effort":"high","humanRequested":true,"cwd":"<project folder>","timeoutMs":600000,"files":["<project folder>/out/v3.mp4"],"prompt":"<the brief, then concrete questions: does the end feel abrupt, is every text line readable long enough, does text cover a face, is the sound in sync>"}`. Concrete questions get better answers than "review this".

To discuss, call again with `resume` and the same provider/directory, explicitly supplying model and effort again. Send a focused counterargument or new evidence. Usually stop after the first review and at most two follow-ups unless more discussion is requested. Keep useful unresolved disagreement explicit. Reviewers must not request further peer reviews. A fresh question or different workspace should start a fresh reviewer.

Tell the user briefly who you consulted, then summarize the findings and your decision through normal narration. Reviewer output returns to you, not directly to Telegram. Existing sessions, their model/effort and `/new` defaults are unaffected. This is a finite command with enforced cleanup, not a background server; do not launch another TeleCode instance.

Google's clarification, checked 2026-11-30: https://github.com/google-antigravity/antigravity-cli/issues/1493#issuecomment-6814901159

Official ACP authentication methods: https://antigravity.google/docs/ide/extensions/acp
