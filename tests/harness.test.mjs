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

test("classifyToolResult catches errors while ignoring numbered source listings", () => {
  assert.deepEqual(classifyToolResult("1 | def error():\n2 |   return 'fatal'\n", null), [false, "ok"]);
  assert.deepEqual(classifyToolResult(JSON.stringify({ is_error: true, error: "boom" }), null), [true, "json_is_error"]);
  assert.deepEqual(classifyToolResult("Command exited with code 2", null), [true, "nonzero_exit"]);
  assert.deepEqual(classifyToolResult("Error: permission denied", null), [true, "error_prefix"]);
});

test("TelemetryProxy captures OpenAI SSE usage, tool calls, and redacts auth", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-proxy-test-"));
  const logFile = path.join(tmpDir, "proxy_usage.jsonl");
  let sawIncludeUsage = false;

  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (body.stream_options?.include_usage === true) sawIncludeUsage = true;

      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        'data: {"id":"1","model":"mock-model","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"fs_write","arguments":"{\\"path\\":\\"a.py\\"}"}}]}}]}\n\n'
      );
      res.write(
        'data: {"id":"1","model":"mock-model","choices":[],"usage":{"prompt_tokens":120,"completion_tokens":35,"total_tokens":155,"prompt_tokens_details":{"cached_tokens":20}}}\n\n'
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
  const upPort = mockUpstream.address().port;

  const proxy = new TelemetryProxy({
    upstreamUrl: `http://127.0.0.1:${upPort}/v1`,
    apiKey: "nvapi-secret-test-key-1234567890",
    logFile,
  });
  const proxyUrl = await proxy.start();
  proxy.setTask("ascii-tetris");

  try {
    const resp = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock-model",
        stream: true,
        messages: [
          { role: "assistant", tool_calls: [{ id: "call_0", function: { name: "bash" } }] },
          { role: "tool", tool_call_id: "call_0", content: "ok" },
          { role: "user", content: "continue" },
        ],
      }),
    });
    await resp.text();

    assert.equal(sawIncludeUsage, true);
    const summary = proxy.getTaskSummary("ascii-tetris");
    assert.equal(summary.events.length, 1);
    assert.equal(summary.tokens.prompt_tokens, 120);
    assert.equal(summary.tokens.cached_tokens, 20);
    assert.equal(summary.tokens.completion_tokens, 35);
    assert.equal(summary.tokens.total_tokens, 155);
    assert.equal(summary.tool_calls.emitted, 1);
    assert.equal(summary.tool_calls.succeeded, 1);

    const logContent = fs.readFileSync(logFile, "utf8");
    assert.equal(logContent.includes("nvapi-secret"), false);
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
    fs.writeFileSync(path.join(ws, ".env"), "OPENAI_API_KEY=sk-proj-12345678901234567890\n");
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

    // Tamper file hash
    fs.writeFileSync(path.join(sub, "projects", "ascii-tetris", "engine.py"), "# tampered\n");
    const tamperAudit = auditSubmission({ dir: sub, yamlPath, verifyHashes: true, strictLayout: true });
    assert.equal(tamperAudit.passed, false);
    assert.equal(tamperAudit.hash_mismatches.length > 0, true);

    // Restore file and inject leaked Rust file + API key
    fs.writeFileSync(path.join(sub, "projects", "ascii-tetris", "engine.py"), "# comment\ndef ok():\n    return 1\n");
    fs.writeFileSync(path.join(sub, "projects", "ascii-tetris", "leak.rs"), "fn main() {}\n");
    fs.writeFileSync(path.join(sub, "projects", "ascii-tetris", "secret.txt"), "nvapi-abcdefghijklmnopqrstuvwxyz12345\n");
    const leakAudit = auditSubmission({ dir: sub, yamlPath, verifyHashes: false, strictLayout: true });
    assert.equal(leakAudit.passed, false);
    assert.equal(leakAudit.leaked_agent_source_detected, true);
    assert.equal(leakAudit.secrets_detected, true);
    assert.equal(crypto.createHash("sha256").update("a").digest("hex").length, 64);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
