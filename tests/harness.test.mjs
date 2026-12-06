import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { parseYaml, stringifyYaml } from "../harness/yaml.mjs";
import { TelemetryProxy, classifyToolResult } from "../harness/proxy.mjs";
import { collectWorkspaceArtifacts } from "../harness/collector.mjs";
import { auditSubmission } from "../evaluators/security_guard.mjs";
import { ClaudeCodeAdapter } from "../harness/adapters.mjs";
import { loadBenchmarkConfig } from "../harness/cli.mjs";

test("yaml roundtrip handles nested objects, lists, multiline strings, and special scalars", () => {
  const obj = {
    schema_version: "1.0.0",
    flag: true,
    count: 42,
    empty_list: [],
    empty_obj: {},
    tricky_str: "true",
    colon_str: "hello: world",
    multiline: "line1\nline2\nline3\n",
    tasks: [
      { id: "ascii-tetris", score: 95.5, tags: ["python", "ascii"] },
      { id: "conway-life", score: null, tags: [] },
    ],
  };

  const yamlText = stringifyYaml(obj, "Header comment");
  const parsed = parseYaml(yamlText);
  assert.deepEqual(parsed, obj);
});

test("benchmark.config.yaml defaults to single-provider Anthropic Sonnet + Haiku at medium effort", () => {
  const cfg = loadBenchmarkConfig();
  assert.equal(cfg.provider.name, "anthropic");
  assert.equal(cfg.provider.enforce_single_provider, true);
  assert.equal(cfg.defaults.effort, "medium");
  assert.equal(cfg.defaults.enforce_effort_in_proxy, true);
  assert.deepEqual(
    cfg.models.map((m) => [m.id, m.effort]),
    [
      ["claude-sonnet-5-5", "medium"],
      ["claude-haiku-5-5", "medium"],
    ]
  );
});

test("ClaudeCodeAdapter enforces --effort flag and parses Anthropic JSON telemetry", () => {
  const adapter = new ClaudeCodeAdapter();
  const inv = adapter.buildInvocation({
    binPath: "claude",
    prompt: "Build tetris",
    ctx: { model: "claude-sonnet-5-5", effort: "medium" },
  });
  assert.ok(inv.args.includes("--effort"));
  assert.equal(inv.args[inv.args.indexOf("--effort") + 1], "medium");
  assert.equal(inv.args[inv.args.indexOf("--model") + 1], "claude-sonnet-5-5");

  const parsed = adapter.parseOutput(
    JSON.stringify({
      duration_api_ms: 1500,
      num_turns: 3,
      total_cost_usd: 0.125,
      ttft_ms: 420,
      usage: {
        input_tokens: 100,
        cache_creation_input_tokens: 50,
        cache_read_input_tokens: 200,
        output_tokens: 40,
        output_tokens_details: { thinking_tokens: 15 },
      },
      modelUsage: {
        "claude-sonnet-5-5": { canonicalModel: "claude-sonnet-5-5" },
      },
    })
  );
  assert.equal(parsed.model, "claude-sonnet-5-5");
  assert.equal(parsed.turns, 3);
  assert.equal(parsed.api_wait_s, 1.5);
  assert.equal(parsed.ttft_ms, 420);
  assert.equal(parsed.tokens.prompt_tokens, 350);
  assert.equal(parsed.tokens.cached_tokens, 200);
  assert.equal(parsed.tokens.completion_tokens, 40);
  assert.equal(parsed.tokens.reasoning_tokens, 15);
  assert.equal(parsed.tokens.total_tokens, 390);
});

test("classifyToolResult catches errors while ignoring numbered source listings", () => {
  assert.deepEqual(classifyToolResult("1 | def error():\n2 |   return 'fatal'\n", null), [false, "ok"]);
  assert.deepEqual(classifyToolResult(JSON.stringify({ is_error: true, error: "boom" }), null), [true, "json_is_error"]);
  assert.deepEqual(classifyToolResult("Command exited with code 2", null), [true, "nonzero_exit"]);
  assert.deepEqual(classifyToolResult("Error: permission denied", null), [true, "error_prefix"]);
});

test("TelemetryProxy injects Anthropic medium effort, parses Anthropic SSE, and redacts keys", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-proxy-anth-"));
  const logFile = path.join(tmpDir, "proxy_usage.jsonl");
  let capturedEffort = null;

  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      capturedEffort = body.output_config?.effort ?? null;

      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-5-5","usage":{"input_tokens":50,"cache_read_input_tokens":100,"cache_creation_input_tokens":20,"output_tokens":1}}}\n\n'
      );
      res.write(
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"Write"}}\n\n'
      );
      res.write(
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":30,"output_tokens_details":{"thinking_tokens":12}}}\n\n'
      );
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      res.end();
    });
  });

  await new Promise((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
  const upPort = mockUpstream.address().port;

  const proxy = new TelemetryProxy({
    upstreamUrl: `http://127.0.0.1:${upPort}`,
    apiKey: "sk-ant-secret-test-key-1234567890",
    logFile,
    enforceEffort: "medium",
  });
  const proxyUrl = await proxy.start();
  proxy.setTask("ascii-tetris");

  try {
    const resp = await fetch(`${proxyUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-5-5",
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    await resp.text();

    assert.equal(capturedEffort, "medium");
    const summary = proxy.getTaskSummary("ascii-tetris");
    assert.equal(summary.effort_enforced, true);
    assert.equal(summary.events[0].effective_effort, "medium");
    assert.equal(summary.tokens.prompt_tokens, 170);
    assert.equal(summary.tokens.cached_tokens, 100);
    assert.equal(summary.tokens.completion_tokens, 30);
    assert.equal(summary.tokens.reasoning_tokens, 12);
    assert.equal(summary.tokens.total_tokens, 200);
    assert.equal(summary.tool_calls.emitted, 1);

    const logContent = fs.readFileSync(logFile, "utf8");
    assert.equal(logContent.includes("sk-ant-secret"), false);
  } finally {
    await proxy.stop();
    await new Promise((resolve) => mockUpstream.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("collector excludes agent internals and security_guard blocks leaks and hash tampering", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-sec-test-"));
  try {
    const ws = path.join(tmpDir, "ws");
    const sub = path.join(tmpDir, "sub");
    fs.mkdirSync(path.join(ws, ".clust"), { recursive: true });
    fs.mkdirSync(path.join(ws, "__pycache__"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".clust", "config.toml"), "secret = true\n");
    fs.writeFileSync(path.join(ws, ".env"), "ANTHROPIC_API_KEY=sk-ant-12345678901234567890\n");
    fs.writeFileSync(path.join(ws, "Cargo.toml"), "[package]\nname='clust'\n");
    fs.writeFileSync(path.join(ws, "engine.py"), "# comment\ndef ok():\n    return 1\n");

    const artifacts = collectWorkspaceArtifacts(
      ws,
      path.join(sub, "projects", "ascii-tetris"),
      "projects/ascii-tetris"
    );
    assert.equal(artifacts.file_count, 1);
    assert.equal(artifacts.files[0].path, "projects/ascii-tetris/engine.py");
    assert.equal(artifacts.files[0].code_lines, 2);
    assert.equal(artifacts.files[0].comment_lines, 1);

    fs.mkdirSync(path.join(sub, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(sub, ".github", "workflows", "evaluate.yml"), "name: Eval\n");
    fs.writeFileSync(path.join(sub, "REPORT.md"), "# Report\n");
    const yamlPath = path.join(sub, "benchmark.yaml");
    fs.writeFileSync(yamlPath, stringifyYaml({ tasks: [{ id: "ascii-tetris", artifacts }] }));

    const cleanAudit = auditSubmission({ dir: sub, yamlPath, verifyHashes: true, strictLayout: true });
    assert.equal(cleanAudit.passed, true);

    fs.writeFileSync(path.join(sub, "projects", "ascii-tetris", "engine.py"), "# tampered\n");
    const tamperAudit = auditSubmission({ dir: sub, yamlPath, verifyHashes: true, strictLayout: true });
    assert.equal(tamperAudit.passed, false);
    assert.equal(tamperAudit.hash_mismatches.length > 0, true);

    fs.writeFileSync(path.join(sub, "projects", "ascii-tetris", "engine.py"), "# comment\ndef ok():\n    return 1\n");
    fs.writeFileSync(path.join(sub, "projects", "ascii-tetris", "leak.rs"), "fn main() {}\n");
    fs.writeFileSync(path.join(sub, "projects", "ascii-tetris", "secret.txt"), "sk-ant-abcdefghijklmnopqrstuvwxyz12345\n");
    const leakAudit = auditSubmission({ dir: sub, yamlPath, verifyHashes: false, strictLayout: true });
    assert.equal(leakAudit.passed, false);
    assert.equal(leakAudit.leaked_agent_source_detected, true);
    assert.equal(leakAudit.secrets_detected, true);
    assert.equal(crypto.createHash("sha256").update("a").digest("hex").length, 64);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
