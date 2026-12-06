/** Bounded, deterministic ACP integration fixtures. Never starts or restarts TeleCode. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AntigravityProviderAdapter } from "../dist/providers/antigravity-adapter.js";
import { AntigravityAcpClient } from "../dist/providers/antigravity-client.js";

const args = process.argv.slice(2);
const progressOnly = args.includes("--progress-only");
const steeringOnly = args.includes("--steering-only");
const mcpOnly = args.includes("--mcp-only") || progressOnly;
const index = args.indexOf("--workspace");
const workspace = path.resolve(index < 0 ? process.cwd() : args[index + 1]);
const temp = mkdtempSync(path.join(tmpdir(), "agy-provider-smoke-"));
const promptResponses = [];
let promptCount = 0;
const adapter = new AntigravityProviderAdapter(path.join(temp, "history"), (cwd, mode) => {
  const client = new AntigravityAcpClient(cwd, undefined, mode);
  const request = client.request.bind(client);
  client.request = (method, params, timeout) => {
    const number = method === "session/prompt" ? ++promptCount : undefined;
    return request(method, params, timeout).then(result => {
      if (number) {
        const response = { number, stopReason: result.stopReason };
        promptResponses.push(response);
        if (steeringOnly) console.log(JSON.stringify({ stage: "prompt-response", ...response }));
      }
      return result;
    });
  };
  return client;
});
const deadline = setTimeout(() => { console.error("Smoke deadline exceeded"); void adapter.dispose().finally(() => process.exit(1)); }, 180_000);
deadline.unref();
let sequence = 0;
const ask = async (session, text, cancelAfterMs = 0) => {
  let answer = "", status, cancelled = false;
  let cancellation;
  const timer = cancelAfterMs ? setTimeout(() => { cancelled = true; cancellation = adapter.abort(session.id); }, cancelAfterMs) : undefined;
  const tools = new Set(), progress = [], order = [];
  for await (const event of adapter.sendPrompt({ sessionId: session.id, jobId: `smoke-${++sequence}`, input: { text } })) {
    if (event.type === "assistant_message_complete") { answer = event.text; order.push("final"); }
    if (event.type === "status_message") { progress.push(event.text); order.push("progress"); }
    if (event.type === "tool_started") order.push("tool");
    if (event.type === "tool_started") tools.add(event.toolName);
    if (event.type === "tool_failed") throw new Error(`Tool failed: ${event.toolName}\n${event.text ?? ""}`);
    if (event.type === "permission_requested") {
      const title = event.prompt.split("\n")[0];
      const readOnlyDocsFixture = (args.includes("--mcp") || mcpOnly) && title === "MCP Tool search_openai_docs";
      const once = readOnlyDocsFixture ? event.choices?.find(choice => choice.endsWith("(allow_once)"))?.split(":")[0] : undefined;
      console.log(JSON.stringify({ stage: "permission", title, approvedReadOnlyDocs: Boolean(once) }));
      adapter.respondPermission(session.id, event.requestId, once);
    }
    if (event.type === "session_status_changed") status = event.status;
    if (event.type === "error") throw new Error(event.message);
  }
  clearTimeout(timer); await cancellation;
  return { answer, status, cancelled, toolCount: tools.size, progress, order };
};
try {
  let session = await adapter.createSession({ workspace });
  const options = session.metadata.configOptions;
  const models = options.find(option => option.id === "model")?.options ?? [];
  const model = models.find(option => option.value.includes("hydrogen")) ?? models.find(option => option.value.includes("flash"));
  if (model) await adapter.setModel(session.id, model.value);
  await adapter.setOption(session.id, "thought_level", "low");
  await adapter.setOption(session.id, "mode", "plan");
  session = await adapter.getSessionInfo(session.id);
  console.log(JSON.stringify({ stage: "connected", nativeId: session.providerSessionId, model: session.metadata.model, tier: session.metadata.tier, config: session.metadata.configOptions.map(option => ({ id: option.id, value: option.currentValue })) }));
  if (steeringOnly) {
    let answer = "", finals = 0, terminal = 0;
    const jobId = `smoke-${++sequence}`;
    const turn = (async () => {
      for await (const event of adapter.sendPrompt({ sessionId: session.id, jobId, input: { text: "Read-only steering fixture. No tools, questions or file changes. Explain inheritance versus composition in 1500 words. Start with TELECODE_ORIGINAL_START." } })) {
        if (event.type === "permission_requested") adapter.respondPermission(session.id, event.requestId);
        if (event.type === "assistant_message_complete") { answer = event.text; finals++; }
        if (event.type === "session_status_changed") { assert.equal(event.status, "completed"); terminal++; }
        if (event.type === "error") throw new Error(event.message);
      }
    })();
    // Keep failures observed even if an earlier assertion aborts this fixture.
    void turn.catch(() => {});
    while (!promptCount) await new Promise(resolve => setTimeout(resolve, 10));
    await new Promise(resolve => setTimeout(resolve, 750));
    await adapter.streamInput(session.id, { text: "Steering change: use database transactions as your 1500-word explanation topic instead. No tools or file changes." });
    assert.equal((await adapter.getSessionInfo(session.id)).status, "running");
    assert.equal(finals, 0); assert.equal(terminal, 0);
    assert.equal(promptResponses.length, 1, "The original RPC must yield while the steered turn remains active");
    await adapter.streamInput(session.id, { text: "Final steering change: stop the explanation. Reply with exactly TELECODE_STEER_FINAL_729. No tools or other text." });
    assert.equal((await adapter.getSessionInfo(session.id)).status, "running");
    assert.equal(finals, 0); assert.equal(terminal, 0);
    await turn;
    assert.match(answer, /TELECODE_STEER_FINAL_729/);
    assert.equal(finals, 1); assert.equal(terminal, 1); assert.equal(promptCount, 3);
    assert.equal(adapter.history(session.providerSessionId).filter(message => message.role === "user").length, 3);
    console.log(JSON.stringify({ stage: "steering", jobId, answer, finals, terminal, promptResponses }));
  }
  if (!mcpOnly && !steeringOnly) {
  const first = await ask(session, "Deterministic read-only connection fixture. No tools or file changes. Remember TELECODE_ACP_RESUME_729. Reply with exactly TELECODE_ACP_RESUME_729.");
  assert.match(first.answer, /TELECODE_ACP_RESUME_729/); assert.equal(first.status, "completed");
  await adapter.dispose(session.id);
  await adapter.resumeSession(session);
  const resumed = await ask(session, "Read-only connection fixture. What exact canary did I give in my previous message? Reply only with that canary, no tools.");
  assert.match(resumed.answer, /TELECODE_ACP_RESUME_729/);
  const commands = (await adapter.getSessionInfo(session.id)).metadata.commands ?? [];
  assert.ok(commands.some(command => command.name === "compact"));
  const compact = await ask(session, "/compact"); assert.equal(compact.status, "completed");
  const stopped = await ask(session, "Deterministic read-only cancellation fixture. No tools or changes. Explain the first ten prime numbers.", 100);
  assert.equal(stopped.cancelled, true); assert.equal(stopped.status, "aborted");
  const recovery = await ask(session, "Read-only recovery fixture. No tools. Reply with exactly TELECODE_ACP_RECOVERED.");
  assert.match(recovery.answer, /TELECODE_ACP_RECOVERED/);
  }
  if (args.includes("--mcp") || mcpOnly) {
    const mcp = await ask(session, "Read-only MCP connection and progress-delivery fixture. Before using any tool, send a brief public progress message containing TELECODE_PROGRESS_START. Then use the openaiDeveloperDocs MCP search tool to search for official Codex documentation. Use no shell or other tools and do not change files. Reply with exactly TELECODE_MCP_OK after the MCP tool succeeds, otherwise report the failure.");
    console.log(JSON.stringify({ stage: "mcp", toolCount: mcp.toolCount, answer: mcp.answer, progress: mcp.progress, order: mcp.order }));
    assert.ok(mcp.toolCount > 0); assert.match(mcp.answer, /TELECODE_MCP_OK/);
    if (progressOnly) {
      assert.ok(mcp.progress.some(text => text.includes("TELECODE_PROGRESS_START")), "The live provider must emit public progress before its tool call");
      assert.ok(mcp.order.indexOf("progress") < mcp.order.indexOf("tool"));
      assert.ok(mcp.order.indexOf("tool") < mcp.order.indexOf("final"));
      assert.equal(mcp.status, "completed");
    }
  }
  console.log(JSON.stringify({ stage: "passed", nativeId: session.providerSessionId, turns: sequence, coldResume: !mcpOnly && !steeringOnly, compact: !mcpOnly && !steeringOnly, cancellation: !mcpOnly && !steeringOnly, recovery: !mcpOnly && !steeringOnly, intermediateProgress: progressOnly, steering: steeringOnly,
    context: await adapter.getContext(session.id), usage: await adapter.getUsage(session.id), transcriptMessages: adapter.history(session.providerSessionId).length }));
} catch (error) { console.error(error instanceof Error ? error.stack : String(error)); process.exitCode = 1; }
finally { clearTimeout(deadline); await adapter.dispose(); rmSync(temp, { recursive: true, force: true }); }
