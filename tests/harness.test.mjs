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
import { BUILTIN_ADAPTERS, ClaudeCodeAdapter, pickWindowsExecutable, resolveAdapter } from "../harness/adapters.mjs";
import { computeStats, estimateCostUsd, loadBenchmarkConfig } from "../harness/cli.mjs";
import { generateLeaderboard } from "../harness/leaderboard.mjs";

test("yaml roundtrip handles nested objects, lists, multiline strings, timestamps, and special scalars", () => {
  const obj = {
    schema_version: "1.0.0",
    flag: true,
    count: 42,
    ts: "2026-12-06T21:53:28.268Z",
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

test("benchmark.config.yaml defaults to Anthropic Sonnet orchestrating Haiku at medium effort, repeats=3", () => {
  const cfg = loadBenchmarkConfig();
  assert.equal(cfg.provider.name, "anthropic");
  assert.equal(cfg.provider.enforce_single_provider, true);
  assert.equal(cfg.defaults.effort, "medium");
  assert.equal(cfg.defaults.enforce_effort_in_proxy, true);
  assert.equal(cfg.defaults.repeats, 3);
  assert.equal(cfg.defaults.interleaved, true);
  assert.equal(cfg.defaults.baseline_agent, "clust");
  assert.equal(cfg.orchestration.enabled, true);
  assert.equal(cfg.orchestration.primary_model, "claude-sonnet-5-5");
  assert.equal(cfg.orchestration.primary_effort, "medium");
  assert.equal(cfg.orchestration.subagent_model, "claude-haiku-5-5");
  assert.equal(cfg.orchestration.subagent_effort, "medium");
  assert.equal(cfg.pricing_usd_per_1m["claude-sonnet-5-5"].output, 15.0);
  assert.equal(cfg.pricing_usd_per_1m["claude-haiku-5-5"].output, 5.0);
});

test("all built-in adapters resolve and build valid invocations", () => {
  const expected = ["clust", "claude-code", "antigravity", "agy", "hermes", "opencode", "goose"];
  for (const name of expected) {
    assert.ok(BUILTIN_ADAPTERS[name], `Missing adapter ${name}`);
    const adapter = resolveAdapter(name);
    const inv = adapter.buildInvocation({
      binPath: name,
      prompt: "Build tetris",
      ws: "/tmp/ws",
      ctx: {
        model: "claude-sonnet-5-5",
        subagentModel: "claude-haiku-5-5",
        effort: "medium",
        provider: "anthropic",
      },
    });
    assert.ok(inv.cmd);
    assert.ok(Array.isArray(inv.args));
  }

  const agy = resolveAdapter("agy");
  assert.equal(agy.supportsOrchestrator, false);
  const agyInv = agy.buildInvocation({
    binPath: "agy",
    prompt: "Build tetris",
    ctx: { model: "claude-sonnet-5-5", effort: "medium" },
  });
  assert.equal(agyInv.args[agyInv.args.indexOf("--model") + 1], "claude-sonnet-5-5-medium");
  assert.equal(agyInv.args[agyInv.args.indexOf("--effort") + 1], "medium");

  const opencodeInv = resolveAdapter("opencode").buildInvocation({
    binPath: "opencode.cmd",
    prompt: "Build tetris",
    ws: "/tmp/ws",
    ctx: { model: "claude-sonnet-5-5", effort: "medium", provider: "anthropic" },
  });
  assert.ok(opencodeInv.args.includes("--auto"));
  assert.equal(opencodeInv.args[opencodeInv.args.indexOf("--format") + 1], "json");
  assert.equal(opencodeInv.args[opencodeInv.args.indexOf("--variant") + 1], "medium");

  const gooseInv = resolveAdapter("goose").buildInvocation({
    binPath: "goose.exe",
    prompt: "Build tetris",
    ctx: { model: "claude-sonnet-5-5", effort: "medium" },
  });
  assert.equal(gooseInv.stdin, "Build tetris");
  assert.ok(gooseInv.args.includes("-i"));
  assert.ok(gooseInv.args.includes("-"));

  const tmpPick = fs.mkdtempSync(path.join(os.tmpdir(), "bench-pick-"));
  try {
    const shim = path.join(tmpPick, "opencode");
    const cmd = path.join(tmpPick, "opencode.cmd");
    fs.writeFileSync(shim, "#!/bin/sh\n");
    fs.writeFileSync(cmd, "@echo off\n");
    assert.equal(pickWindowsExecutable([shim, cmd]), cmd);
  } finally {
    fs.rmSync(tmpPick, { recursive: true, force: true });
  }
});

test("computeStats and estimateCostUsd compute accurate dispersion and USD cost", () => {
  const stats = computeStats([10, 20, 30, 40]);
  assert.equal(stats.median, 25);
  assert.equal(stats.mean, 25);
  assert.equal(stats.min, 10);
  assert.equal(stats.max, 40);
  assert.equal(stats.p25, 17.5);
  assert.equal(stats.p75, 32.5);
  assert.equal(stats.iqr, 15);
  assert.ok(Math.abs(stats.stddev - 12.91) < 0.01);

  const cfg = loadBenchmarkConfig();
  const cost = estimateCostUsd(
    "claude-sonnet-5-5",
    {
      uncached_prompt_tokens: 1_000_000,
      cache_creation_tokens: 500_000,
      cached_tokens: 1_000_000,
      completion_tokens: 100_000,
    },
    cfg.pricing_usd_per_1m
  );
  assert.equal(cost, 5.175);
});

test("ClaudeCodeAdapter configures subagent Haiku env, --effort flag, and multi-model usage parsing", () => {
  const adapter = new ClaudeCodeAdapter();
  const env = adapter.prepareAgent({
    model: "claude-sonnet-5-5",
    subagentModel: "claude-haiku-5-5",
    effort: "medium",
  });
  assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, "claude-haiku-5-5");
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, "claude-sonnet-5-5");
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "claude-haiku-5-5");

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
        "claude-sonnet-5-5": { canonicalModel: "claude-sonnet-5-5", inputTokens: 80, outputTokens: 25, costUSD: 0.10 },
        "claude-haiku-5-5": { canonicalModel: "claude-haiku-5-5", inputTokens: 20, outputTokens: 15, costUSD: 0.025 },
      },
    })
  );
  assert.equal(parsed.model, "claude-sonnet-5-5");
  assert.equal(parsed.by_model.length, 2);
  assert.equal(parsed.by_model[1].model, "claude-haiku-5-5");
  assert.equal(parsed.tokens.billable_non_cached_tokens, 190);
});

test("generateLeaderboard computes Clust-relative percentages across orchestrated cohorts", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-lb-test-"));
  try {
    const makeReport = (agent, subModel, score, wallS, billable, total, cost) => ({
      benchmark: { branch: agent, repeats: 3, execution_order: "interleaved" },
      agent: {
        name: agent,
        model: { primary: "claude-sonnet-5-5", subagent_model: subModel, provider: "anthropic", effort: "medium" },
      },
      summary: {
        overall_score: score,
        max_possible_score: 300,
        timing: { total_wall_s: wallS, total_wall_s_median: wallS, wall_s_stats: { iqr: 1.2 } },
        tokens: {
          prompt_tokens: total - 1000,
          uncached_prompt_tokens: billable - 1000,
          cached_tokens: total - billable,
          completion_tokens: 1000,
          billable_non_cached_tokens: billable,
          total_tokens: total,
          cache_hit_pct: 50,
          est_cost_usd: cost,
        },
        tool_calls: { success_pct: 98 },
      },
      tasks: [
        { id: "ascii-tetris", quality_evaluation: { score: score / 3 } },
        { id: "conway-life", quality_evaluation: { score: score / 3 } },
        { id: "liquid-sim", quality_evaluation: { score: score / 3 } },
      ],
    });

    fs.writeFileSync(path.join(tmpDir, "clust.yaml"), stringifyYaml(makeReport("clust", "claude-haiku-5-5", 270, 100, 10000, 20000, 0.2)));
    fs.writeFileSync(path.join(tmpDir, "claude.yaml"), stringifyYaml(makeReport("claude-code", "claude-haiku-5-5", 270, 140, 15000, 40000, 0.3)));

    const res = generateLeaderboard({
      repoDir: tmpDir,
      inputDir: tmpDir,
      outMd: "LB.md",
      outYaml: "LB.yaml",
      baseline: "clust",
    });

    const claudeRow = res.rows.find((r) => r.agent === "claude-code");
    assert.equal(claudeRow.time_vs_baseline_pct, 40);
    assert.equal(claudeRow.billable_tokens_vs_baseline_pct, 50);
    assert.equal(claudeRow.cost_vs_baseline_pct, 50);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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
    assert.equal(summary.tokens.billable_non_cached_tokens, 100);
    assert.equal(summary.tokens.reasoning_tokens, 12);
    assert.equal(summary.tokens.total_tokens, 200);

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
