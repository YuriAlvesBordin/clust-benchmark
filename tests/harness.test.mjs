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
import {
  BUILTIN_ADAPTERS,
  ClaudeCodeAdapter,
  parseClaudeSessionTranscripts,
  pickWindowsExecutable,
  resolveAdapter,
} from "../harness/adapters.mjs";
import { runAgentInPty } from "../harness/pty.mjs";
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

test("benchmark.config.yaml defaults to NVIDIA NIM (openai) with Nemotron primary and subagent at medium effort, repeats=3", () => {
  const cfg = loadBenchmarkConfig();
  const NEMO = "nvidia/nemotron-3-ultra-550b-a55b";
  assert.equal(cfg.provider.name, "openai");
  assert.equal(cfg.provider.upstream, "https://integrate.api.nvidia.com/v1");
  assert.equal(cfg.provider.api_key_env, "NVIDIA_API_KEY");
  assert.equal(cfg.provider.enforce_single_provider, true);
  assert.equal(cfg.defaults.effort, "medium");
  assert.equal(cfg.defaults.enforce_effort_in_proxy, true);
  assert.equal(cfg.defaults.repeats, 3);
  assert.equal(cfg.defaults.interleaved, true);
  assert.equal(cfg.defaults.baseline_agent, "clust");
  assert.equal(cfg.orchestration.enabled, true);
  assert.equal(cfg.orchestration.primary_model, NEMO);
  assert.equal(cfg.orchestration.primary_effort, "medium");
  assert.equal(cfg.orchestration.subagent_model, NEMO);
  assert.equal(cfg.orchestration.subagent_effort, "medium");
  assert.equal(cfg.pricing_usd_per_1m[NEMO].output, 0);
  assert.equal(cfg.pricing_usd_per_1m["claude-sonnet-5-5"].output, 15.0);
  assert.equal(cfg.pricing_usd_per_1m["claude-haiku-5-5"].output, 5.0);
});

test("all built-in adapters resolve and build valid interactive TUI invocations", () => {
  const expected = ["clust", "claude-code", "antigravity", "agy", "hermes", "opencode", "goose"];
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bench-adapters-tui-"));
  const headlessFlags = new Set(["-p", "--print", "--oneshot", "run", "--output-format"]);

  try {
    for (const name of expected) {
      assert.ok(BUILTIN_ADAPTERS[name], `Missing adapter ${name}`);
      const adapter = resolveAdapter(name);
      const inv = adapter.buildInvocation({
        binPath: name,
        prompt: "Build tetris",
        ws: tmpRoot,
        ctx: {
          model: "claude-sonnet-5-5",
          subagentModel: "claude-haiku-5-5",
          effort: "medium",
          provider: "anthropic",
          runTmp: tmpRoot,
        },
      });
      assert.ok(inv.cmd);
      assert.equal(inv.mode, "tui", `${name} must run in TUI mode`);
      assert.equal(inv.stdin, null, `${name} must not pass piped stdin in TUI mode`);
      assert.ok(Array.isArray(inv.args));
      for (const flag of inv.args) {
        assert.equal(headlessFlags.has(flag), false, `${name} must not pass headless flag "${flag}"`);
      }
    }

    const clustInv = resolveAdapter("clust").buildInvocation({
      binPath: "clust",
      prompt: "Build tetris",
      ws: tmpRoot,
      ctx: { model: "claude-sonnet-5-5", effort: "medium", runTmp: tmpRoot, clustHome: tmpRoot },
    });
    assert.equal(clustInv.tui.promptPaste, "Build tetris");
    assert.equal(clustInv.tui.sessionWatch.kind, "clust_session");

    const agy = resolveAdapter("agy");
    assert.equal(agy.supportsOrchestrator, false);
    const agyInv = agy.buildInvocation({
      binPath: "agy",
      prompt: "Build tetris",
      ctx: { model: "claude-sonnet-5-5", effort: "medium", runTmp: tmpRoot },
    });
    assert.equal(agyInv.args[agyInv.args.indexOf("--prompt-interactive") + 1], "Build tetris");
    assert.equal(agyInv.args[agyInv.args.indexOf("--model") + 1], "claude-sonnet-5-5-medium");
    assert.equal(agyInv.args[agyInv.args.indexOf("--effort") + 1], "medium");
    assert.ok(agyInv.args.includes("--log-file"));

    const hermesInv = resolveAdapter("hermes").buildInvocation({
      binPath: "hermes",
      prompt: "Build tetris",
      ws: tmpRoot,
      ctx: { model: "claude-sonnet-5-5", effort: "medium", provider: "anthropic", runTmp: tmpRoot },
    });
    assert.equal(hermesInv.args[0], "chat");
    assert.ok(hermesInv.args.includes("--tui"));
    const qFile = hermesInv.args[hermesInv.args.indexOf("--query-file") + 1];
    assert.equal(fs.readFileSync(qFile, "utf8"), "Build tetris");

    const opencodeInv = resolveAdapter("opencode").buildInvocation({
      binPath: "opencode.cmd",
      prompt: "Build tetris",
      ws: tmpRoot,
      ctx: { model: "claude-sonnet-5-5", effort: "medium", provider: "anthropic", runTmp: tmpRoot },
    });
    assert.ok(opencodeInv.args.includes("--auto"));
    assert.equal(opencodeInv.tui.promptPaste, "Build tetris");

    const gooseInv = resolveAdapter("goose").buildInvocation({
      binPath: "goose.exe",
      prompt: "Build tetris",
      ctx: { model: "claude-sonnet-5-5", effort: "medium", runTmp: tmpRoot },
    });
    assert.equal(gooseInv.args[0], "session");
    assert.equal(gooseInv.tui.promptPaste, "Build tetris");

    const tmpPick = fs.mkdtempSync(path.join(tmpRoot, "pick-"));
    const shim = path.join(tmpPick, "opencode");
    const cmd = path.join(tmpPick, "opencode.cmd");
    fs.writeFileSync(shim, "#!/bin/sh\n");
    fs.writeFileSync(cmd, "@echo off\n");
    assert.equal(pickWindowsExecutable([shim, cmd]), cmd);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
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

test("ClaudeCodeAdapter configures TUI Stop hook, subagent Haiku env, --effort flag, and multi-model usage parsing", () => {
  const adapter = new ClaudeCodeAdapter();
  const env = adapter.prepareAgent({
    upstreamKind: "anthropic",
    model: "claude-sonnet-5-5",
    subagentModel: "claude-haiku-5-5",
    effort: "medium",
  });
  assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, "claude-haiku-5-5");
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, "claude-sonnet-5-5");
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "claude-haiku-5-5");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-claude-inv-"));
  try {
    const inv = adapter.buildInvocation({
      binPath: "claude",
      prompt: "Build tetris",
      ctx: { model: "claude-sonnet-5-5", effort: "medium", runTmp: tmpDir },
    });
    assert.equal(inv.mode, "tui");
    assert.ok(inv.args.includes("--effort"));
    assert.equal(inv.args[inv.args.indexOf("--effort") + 1], "medium");
    assert.equal(inv.args[inv.args.indexOf("--model") + 1], "claude-sonnet-5-5");
    assert.ok(inv.args.includes("--session-id"));
    assert.ok(inv.args.includes("--settings"));
    assert.equal(inv.args.at(-1), "Build tetris");
    const hookCfg = JSON.parse(fs.readFileSync(inv.meta.hookSettingsPath, "utf8"));
    assert.ok(Array.isArray(hookCfg.hooks.Stop));
    assert.ok(inv.tui.doneFile);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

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

test("parseClaudeSessionTranscripts deduplicates streaming chunks and aggregates subagents and tool calls", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-claude-jsonl-"));
  try {
    const mainJsonl = path.join(tmpDir, "sess.jsonl");
    const subJsonl = path.join(tmpDir, "sub1.jsonl");
    fs.writeFileSync(
      mainJsonl,
      [
        JSON.stringify({
          type: "assistant",
          message: {
            id: "msg_1",
            model: "claude-sonnet-5-5",
            content: [{ type: "tool_use", id: "tu_1", name: "Write" }],
            usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 200, output_tokens: 5 },
          },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            id: "msg_1",
            model: "claude-sonnet-5-5",
            content: [
              { type: "tool_use", id: "tu_1", name: "Write" },
              { type: "tool_use", id: "tu_2", name: "Bash" },
            ],
            usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 200, output_tokens: 40 },
          },
        }),
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "tu_1", is_error: false },
              { type: "tool_result", tool_use_id: "tu_2", is_error: true },
            ],
          },
        }),
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      subJsonl,
      [
        JSON.stringify({
          type: "assistant",
          message: {
            id: "msg_sub_1",
            model: "claude-haiku-5-5",
            content: [{ type: "tool_use", id: "tu_3", name: "Read" }],
            usage: { input_tokens: 30, cache_creation_input_tokens: 0, cache_read_input_tokens: 50, output_tokens: 10 },
          },
        }),
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tu_3", is_error: false }],
          },
        }),
      ].join("\n"),
      "utf8"
    );

    const res = parseClaudeSessionTranscripts([mainJsonl, subJsonl]);
    assert.equal(res.source, "session_log");
    assert.equal(res.model, "claude-sonnet-5-5");
    assert.equal(res.turns, 2);
    assert.equal(res.by_model.length, 2);
    assert.equal(res.tokens.billable_non_cached_tokens, 200);
    assert.equal(res.tokens.total_tokens, 450);
    assert.equal(res.tool_calls.emitted, 3);
    assert.equal(res.tool_calls.executed, 3);
    assert.equal(res.tool_calls.succeeded, 2);
    assert.equal(res.tool_calls.failed, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runAgentInPty drives a real interactive TUI over ConPTY/PTY with DSR, trust prompt, multiline paste, and doneFile", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-real-pty-"));
  try {
    const mockScript = path.join(tmpDir, "mock_tui.mjs");
    const doneFile = path.join(tmpDir, "done.json");
    const receivedFile = path.join(tmpDir, "received.txt");
    const multilinePrompt = "Line 1: build tetris\nLine 2: keep ASCII only";

    fs.writeFileSync(
      mockScript,
      `
import fs from "node:fs";
const doneFile = ${JSON.stringify(doneFile)};
const receivedFile = ${JSON.stringify(receivedFile)};

if (process.stdin.setRawMode) process.stdin.setRawMode(true);
process.stdin.resume();

let buf = "";
let stage = "dsr";
process.stdout.write("\\x1b[32mMock TUI Ready\\x1b[0m\\r\\n\\x1b[6n");

process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  if (stage === "dsr" && /\\x1b\\[\\d+;\\d+R/.test(buf)) {
    stage = "trust";
    buf = "";
    process.stdout.write("\\r\\nDo you trust this folder? Press Enter to confirm\\r\\n");
    return;
  }
  if (stage === "trust" && buf.includes("\\r")) {
    stage = "prompt";
    buf = "";
    process.stdout.write("\\r\\nReady> ");
    return;
  }
  if (stage === "prompt" && buf.includes("\\x1b[200~") && buf.includes("\\x1b[201~") && buf.endsWith("\\r")) {
    const start = buf.indexOf("\\x1b[200~") + 6;
    const end = buf.indexOf("\\x1b[201~");
    const pasted = buf.slice(start, end);
    fs.writeFileSync(receivedFile, pasted, "utf8");
    fs.writeFileSync(doneFile, JSON.stringify({ ok: true }), "utf8");
    stage = "wait_exit";
    buf = "";
    process.stdout.write("\\r\\nDone building project!\\r\\n");
    return;
  }
  if (stage === "wait_exit" && buf.includes("/exit")) {
    process.exit(0);
  }
});
`,
      "utf8"
    );

    const res = await runAgentInPty({
      cmd: process.execPath,
      args: [mockScript],
      cwd: tmpDir,
      env: {},
      timeoutMs: 20000,
      tuiConfig: {
        promptPaste: multilinePrompt,
        bracketedPaste: true,
        promptDelayS: 1.0,
        autoTrust: true,
        doneFile,
        idleSeconds: 15,
        exitSequences: ["/exit\r"],
      },
      runTmp: tmpDir,
    });

    assert.equal(res.completed, true, `Expected completion, got stderr=${res.stderr} reason=${res.completionReason}`);
    assert.equal(res.exitCode, 0);
    assert.equal(res.completionReason, "done_file");
    assert.ok(res.firstRenderMs >= 0);
    assert.ok(res.ptyBytes > 0);
    assert.equal(fs.readFileSync(receivedFile, "utf8"), multilinePrompt);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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
