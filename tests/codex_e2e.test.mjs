import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";

import { TelemetryProxy } from "../harness/proxy.mjs";
import { CodexAdapter } from "../harness/adapters.mjs";
import { runAgentInPty } from "../harness/pty.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Fake OpenAI Chat Completions upstream: first turn with tools calls exec_command, then answers. */
function startFakeUpstream(log) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "fake-model", object: "model" }] }));
        return;
      }
      const json = body ? JSON.parse(body) : {};
      log.push({ url: req.url, auth: req.headers.authorization || "", tools: (json.tools || []).length });
      const hasToolResult = (json.messages || []).some((m) => m.role === "tool");
      const toolTurn = (json.tools || []).length > 0 && !hasToolResult;
      const id = `chatcmpl-${log.length}`;
      const chunk = (delta, finish = null) => ({
        id,
        object: "chat.completion.chunk",
        created: 1,
        model: json.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
      if (json.stream === false) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id,
            object: "chat.completion",
            created: 1,
            model: json.model,
            choices: [{ index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
            usage,
          }),
        );
        return;
      }
      const events = toolTurn
        ? [
            chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_fake_1", type: "function", function: { name: "exec_command", arguments: "" } }] }),
            chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ cmd: "printf 'print(\"tetris\")\\n' > ascii_tetris.py" }) } }] }),
            chunk({}, "tool_calls"),
          ]
        : [chunk({ role: "assistant", content: "done" }), chunk({}, "stop")];
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
      res.write(`data: ${JSON.stringify({ ...chunk({}), choices: [], usage })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

test("codex e2e over TUI runner: request reaches upstream, file lands in ws, runner exits (2 runs)", { timeout: 900000 }, async (t) => {
  const adapter = new CodexAdapter();
  let bin = null;
  try {
    bin = adapter.resolveBin();
  } catch {
    bin = null;
  }
  if (!bin) {
    t.skip("codex CLI not installed");
    return;
  }
  const prompt = fs.readFileSync(path.join(ROOT, "tasks", "ascii-tetris", "prompt.md"), "utf8");
  const upLog = [];
  const upstream = await startFakeUpstream(upLog);
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  const proxy = new TelemetryProxy({ upstreamUrl, apiKey: "sk-fake-upstream", upstreamKind: "openai" });
  const proxyUrl = await proxy.start();
  proxy.setTask("e2e");
  const results = [];
  try {
    for (let run = 1; run <= 2; run++) {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), `codex-e2e-${run}-`));
      const runTmp = path.join(base, "tmp");
      const ws = path.join(base, "ws");
      fs.mkdirSync(runTmp, { recursive: true });
      fs.mkdirSync(ws, { recursive: true });
      const ctx = {
        proxyUrl,
        runTmp,
        apiKeyEnv: "BENCH_TEST_REAL_KEY_UNSET",
        model: "fake-model",
        upstreamKind: "openai",
        upstreamUrl,
        effort: null,
      };
      const env = adapter.prepareAgent(ctx);
      assert.equal(env.BENCH_TEST_REAL_KEY_UNSET, undefined);
      const inv = adapter.buildInvocation({ binPath: bin, prompt, ws, ctx });
      const before = upLog.length;
      const proc = await runAgentInPty({
        cmd: inv.cmd,
        args: inv.args,
        cwd: ws,
        env,
        timeoutMs: 600000,
        tuiConfig: { ...inv.tui, workspaceDir: ws, transcriptFile: path.join(base, "pty.log") },
        runTmp,
      });
      const file = path.join(ws, "ascii_tetris.py");
      results.push({ run, exit: proc.exitCode, requests: upLog.length - before, file: fs.existsSync(file) });
      assert.ok(upLog.length - before >= 2, `run ${run}: expected >=2 upstream requests, got ${upLog.length - before}`);
      assert.ok(fs.existsSync(file), `run ${run}: ascii_tetris.py not created in ws`);
      assert.ok(upLog.every((r) => r.auth.includes("sk-fake-upstream")), "real upstream key must be injected by proxy");
      const cfg = fs.readFileSync(path.join(runTmp, "codex_home", "config.toml"), "utf8");
      assert.match(cfg, /trust_level = "trusted"/);
      assert.equal(JSON.stringify(env).includes("sk-fake-upstream"), false);
    }
  } finally {
    await proxy.stop();
    upstream.close();
  }
  console.log(JSON.stringify(results));
});
