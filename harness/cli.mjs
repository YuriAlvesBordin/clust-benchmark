#!/usr/bin/env node
/**
 * Main CLI for clust-benchmark: run agents under a configurable single-provider
 * Anthropic standard (default: claude-sonnet-5-5 + claude-haiku-5-5 @ medium effort),
 * publish dedicated agent/* branches, run security audits, and regenerate the leaderboard.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { measureFootprint, percentile, resolveAdapter } from "./adapters.mjs";
import { collectWorkspaceArtifacts } from "./collector.mjs";
import { generateLeaderboard } from "./leaderboard.mjs";
import { TelemetryProxy } from "./proxy.mjs";
import { buildReportMarkdown, publishRunBranch, sanitizeBranchSlug } from "./publisher.mjs";
import { parseYaml, stringifyYaml } from "./yaml.mjs";
import { auditSubmission } from "../evaluators/security_guard.mjs";

const HARNESS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HARNESS_DIR, "..");
const DEFAULT_CONFIG_PATH = path.join(REPO_ROOT, "benchmark.config.yaml");

export function loadBenchmarkConfig(configPath = DEFAULT_CONFIG_PATH) {
  if (!fs.existsSync(configPath)) {
    return {
      schema_version: "1.0.0",
      provider: {
        name: "anthropic",
        upstream: "https://api.anthropic.com",
        api_key_env: "ANTHROPIC_API_KEY",
        enforce_single_provider: true,
      },
      defaults: {
        effort: "medium",
        enforce_effort_in_proxy: true,
        timeout_seconds: 600,
      },
      models: [
        { id: "claude-sonnet-5-5", tier: "sonnet", effort: "medium" },
        { id: "claude-haiku-5-5", tier: "haiku", effort: "medium" },
      ],
    };
  }
  return parseYaml(fs.readFileSync(configPath, "utf8"));
}

function gitHeadSha(repoDir) {
  const r = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: repoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : "unknown";
}

function detectPythonVersion() {
  for (const bin of ["python3", "python"]) {
    const r = spawnSync(bin, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    if (r.status === 0) {
      const out = (r.stdout || r.stderr || "").trim();
      if (out.toLowerCase().includes("python ")) return out;
    }
  }
  return null;
}

function inferUpstreamKind(providerName, url) {
  if (providerName) return providerName.toLowerCase();
  if (!url) return "anthropic";
  const u = url.toLowerCase();
  if (u.includes("anthropic")) return "anthropic";
  if (u.includes("11434") || u.includes("ollama")) return "ollama";
  return "openai";
}

function median(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

function round(n, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function runAgentProcess({ cmd, args, cwd, env, stdinText, timeoutMs }) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const outChunks = [];
    const errChunks = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore
          }
        }, 3000);
      } catch {
        // Ignore
      }
    }, timeoutMs);

    child.stdout.on("data", (c) => outChunks.push(c));
    child.stderr.on("data", (c) => errChunks.push(c));

    if (stdinText !== null && stdinText !== undefined) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();

    child.on("close", (code) => {
      clearTimeout(timer);
      const wallS = round((performance.now() - t0) / 1000, 3);
      resolve({
        exitCode: code,
        timedOut,
        wallS,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      const wallS = round((performance.now() - t0) / 1000, 3);
      resolve({
        exitCode: -1,
        timedOut,
        wallS,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8") + "\n" + err.message,
      });
    });
  });
}

function loadPrices(pricesPath) {
  if (!pricesPath) return {};
  return JSON.parse(fs.readFileSync(path.resolve(pricesPath), "utf8"));
}

function estimateCostUsd(modelName, tokens, pricesMap) {
  const p = pricesMap[modelName];
  if (!p) return null;
  const inRate = Number(p.input_per_1m || 0);
  const cachedRate = Number(p.cached_input_per_1m ?? inRate);
  const outRate = Number(p.output_per_1m || 0);
  const cost =
    (tokens.uncached_prompt_tokens / 1_000_000) * inRate +
    (tokens.cached_tokens / 1_000_000) * cachedRate +
    (tokens.completion_tokens / 1_000_000) * outRate;
  return round(cost, 6);
}

async function runSingleModel({ opts, cfg, modelSpec, outDir, manifest, selectedTasks, adapter, binPath, footprint, pricesMap }) {
  const effectiveEffort = opts.effort || modelSpec.effort || cfg.defaults?.effort || "medium";
  const enforceEffortInProxy =
    opts.enforceEffort !== null
      ? opts.enforceEffort
      : Boolean(cfg.defaults?.enforce_effort_in_proxy ?? true);

  const slug = sanitizeBranchSlug(`${opts.agent}--${modelSpec.id}--${effectiveEffort}`);
  const runId = `${slug}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  fs.mkdirSync(outDir, { recursive: true });
  const runTmp = fs.mkdtempSync(path.join(os.tmpdir(), "clust-bench-run-"));

  const providerName = opts.provider || cfg.provider?.name || "anthropic";
  const upstreamUrl = opts.upstream || cfg.provider?.upstream || "https://api.anthropic.com";
  const apiKeyEnv = opts.apiKeyEnv || cfg.provider?.api_key_env || "ANTHROPIC_API_KEY";

  let proxy = null;
  let proxyUrl = null;
  if (!opts.noProxy && upstreamUrl) {
    const apiKey = apiKeyEnv ? process.env[apiKeyEnv] || "" : "";
    proxy = new TelemetryProxy({
      upstreamUrl,
      apiKey,
      logFile: path.join(outDir, "proxy_usage.jsonl"),
      enforceEffort: enforceEffortInProxy ? effectiveEffort : null,
    });
    proxyUrl = await proxy.start();
  }

  const ctx = {
    agentName: opts.agent,
    binPath,
    provider: providerName,
    upstreamUrl,
    upstreamKind: inferUpstreamKind(providerName, upstreamUrl),
    model: modelSpec.id,
    tier: modelSpec.tier || null,
    effort: effectiveEffort,
    enforceEffort: enforceEffortInProxy,
    subagentModels: opts.subagentModels,
    proxyUrl,
    apiKeyEnv,
    runTmp,
  };

  const baseEnv = adapter.prepareAgent(ctx);
  const benchStartedAt = new Date().toISOString();
  const benchT0 = performance.now();

  const taskReports = [];
  const allLatencies = [];
  const allTtfts = [];
  const modelAgg = new Map();
  const toolAgg = new Map();
  const telemetrySourceSet = new Set();

  try {
    for (const taskDef of selectedTasks) {
      const promptPath = path.join(REPO_ROOT, ...taskDef.promptFile.split("/"));
      const prompt = fs.readFileSync(promptPath, "utf8");
      const promptSha = crypto.createHash("sha256").update(prompt, "utf8").digest("hex");

      const wsDir = path.join(runTmp, `ws_${taskDef.id}`);
      fs.mkdirSync(wsDir, { recursive: true });

      if (proxy) proxy.setTask(taskDef.id);

      const inv = adapter.buildInvocation({ binPath, prompt, ws: wsDir, ctx });
      const timeoutMs =
        (opts.timeout || taskDef.timeoutSeconds || cfg.defaults?.timeout_seconds || 600) * 1000;

      console.log(
        `[bench] Running ${opts.agent} | provider=${providerName} | model=${modelSpec.id} | effort=${effectiveEffort} | task="${taskDef.id}" (timeout ${timeoutMs / 1000}s)...`
      );
      const taskStartedAt = new Date().toISOString();
      const proc = await runAgentProcess({
        cmd: inv.cmd,
        args: inv.args,
        cwd: wsDir,
        env: baseEnv,
        stdinText: inv.stdin,
        timeoutMs,
      });
      const taskFinishedAt = new Date().toISOString();

      const parsedStdout = adapter.parseOutput(proc.stdout, proc.stderr);
      const proxyData = proxy ? proxy.getTaskSummary(taskDef.id) : null;
      const usedProxy = Boolean(proxyData && proxyData.events.length > 0);
      const usedAgentJson = Boolean(parsedStdout && parsedStdout.tokens);

      if (usedProxy && usedAgentJson) telemetrySourceSet.add("hybrid");
      else if (usedProxy) telemetrySourceSet.add("proxy");
      else if (usedAgentJson) telemetrySourceSet.add("agent_json");
      else telemetrySourceSet.add("none");

      const tokens = usedProxy
        ? { ...proxyData.tokens }
        : usedAgentJson
          ? { ...parsedStdout.tokens }
          : {
              prompt_tokens: 0,
              uncached_prompt_tokens: 0,
              cached_tokens: 0,
              completion_tokens: 0,
              reasoning_tokens: 0,
              total_tokens: 0,
            };

      let estCost = null;
      if (Object.keys(pricesMap).length > 0) {
        estCost = estimateCostUsd(modelSpec.id, tokens, pricesMap);
      } else if (typeof parsedStdout.cost_usd === "number" && parsedStdout.cost_usd > 0) {
        estCost = round(parsedStdout.cost_usd, 6);
      }
      tokens.est_cost_usd = estCost;

      const apiWaitS = usedProxy
        ? proxyData.api_wait_s
        : typeof parsedStdout.api_wait_s === "number"
          ? parsedStdout.api_wait_s
          : 0;
      const speedupX = proc.wallS > 0 && apiWaitS > 0 ? round(apiWaitS / proc.wallS, 3) : 1;

      if (usedProxy) {
        for (const ev of proxyData.events) {
          allLatencies.push(ev.latency_ms);
          if (ev.ttft_ms !== null && ev.ttft_ms !== undefined) allTtfts.push(ev.ttft_ms);
        }
        for (const m of proxyData.byModel) {
          if (!modelAgg.has(m.model)) {
            modelAgg.set(m.model, { ...m, est_cost_usd: estCost });
          } else {
            const cur = modelAgg.get(m.model);
            cur.requests += m.requests;
            cur.prompt_tokens += m.prompt_tokens;
            cur.cached_tokens += m.cached_tokens;
            cur.completion_tokens += m.completion_tokens;
            cur.reasoning_tokens += m.reasoning_tokens;
            cur.total_tokens += m.total_tokens;
            cur.api_wait_s += m.api_wait_s;
            if (estCost !== null) cur.est_cost_usd = round((cur.est_cost_usd || 0) + estCost, 6);
          }
        }
      } else if (usedAgentJson) {
        if (typeof parsedStdout.ttft_ms === "number") allTtfts.push(parsedStdout.ttft_ms);
        const mName = parsedStdout.model || modelSpec.id;
        if (!modelAgg.has(mName)) {
          modelAgg.set(mName, {
            model: mName,
            requests: parsedStdout.turns || 1,
            prompt_tokens: tokens.prompt_tokens,
            cached_tokens: tokens.cached_tokens,
            completion_tokens: tokens.completion_tokens,
            reasoning_tokens: tokens.reasoning_tokens,
            total_tokens: tokens.total_tokens,
            api_wait_s: apiWaitS || proc.wallS,
            est_cost_usd: estCost,
          });
        } else {
          const cur = modelAgg.get(mName);
          cur.requests += parsedStdout.turns || 1;
          cur.prompt_tokens += tokens.prompt_tokens;
          cur.cached_tokens += tokens.cached_tokens;
          cur.completion_tokens += tokens.completion_tokens;
          cur.reasoning_tokens += tokens.reasoning_tokens;
          cur.total_tokens += tokens.total_tokens;
          cur.api_wait_s += apiWaitS || proc.wallS;
          if (estCost !== null) cur.est_cost_usd = round((cur.est_cost_usd || 0) + estCost, 6);
        }
      }

      const toolSummary = usedProxy
        ? proxyData.tool_calls
        : {
            emitted: parsedStdout.tool_calls_count || 0,
            executed: parsedStdout.tool_calls_count || 0,
            succeeded: parsedStdout.tool_calls_count || 0,
            failed: 0,
            malformed_json: 0,
            by_tool: [],
          };

      for (const bt of toolSummary.by_tool) {
        if (!toolAgg.has(bt.tool)) {
          toolAgg.set(bt.tool, { ...bt });
        } else {
          const cur = toolAgg.get(bt.tool);
          cur.emitted += bt.emitted;
          cur.succeeded += bt.succeeded;
          cur.failed += bt.failed;
        }
      }

      const destProjectDir = path.join(outDir, "projects", taskDef.outputSubdir);
      const artifacts = collectWorkspaceArtifacts(
        wsDir,
        destProjectDir,
        `projects/${taskDef.outputSubdir}`
      );

      const status = proc.timedOut ? "timeout" : proc.exitCode === 0 ? "completed" : "failed";

      fs.writeFileSync(
        path.join(outDir, `task_${taskDef.id}.exit.json`),
        JSON.stringify(
          {
            exitCode: proc.exitCode,
            timedOut: proc.timedOut,
            wallS: proc.wallS,
            stderrTail: proc.stderr.slice(-1000),
          },
          null,
          2
        )
      );

      console.log(
        `[bench] -> ${taskDef.id}: ${status} in ${proc.wallS}s | tokens=${tokens.total_tokens} | files=${artifacts.file_count} (${artifacts.total_code_lines} LOC)`
      );

      taskReports.push({
        id: taskDef.id,
        title: taskDef.title,
        status,
        prompt_sha256: promptSha,
        timing: {
          started_at: taskStartedAt,
          finished_at: taskFinishedAt,
          wall_s: proc.wallS,
          api_wait_s: apiWaitS,
          parallel_speedup_x: speedupX,
        },
        process: {
          exit_code: proc.exitCode,
          timed_out: proc.timedOut,
          turns: parsedStdout.turns ?? null,
        },
        tokens,
        api_requests: {
          count: usedProxy ? proxyData.events.length : parsedStdout.turns || 0,
          errors: usedProxy ? proxyData.api_errors : 0,
          timeline: usedProxy ? proxyData.timeline : [],
        },
        tool_calls: toolSummary,
        artifacts,
        quality_evaluation: {
          status: "pending_ci",
          score: null,
          max_score: 100,
          evaluated_at: null,
          categories: {},
          checks: [],
          static_analysis: {},
          performance: {},
        },
      });
    }
  } finally {
    if (proxy) await proxy.stop();
    fs.rmSync(runTmp, { recursive: true, force: true });
  }

  const benchFinishedAt = new Date().toISOString();
  const totalDurationS = round((performance.now() - benchT0) / 1000, 3);

  const wallTimes = taskReports.map((t) => t.timing.wall_s);
  const totalWallS = round(wallTimes.reduce((s, x) => s + x, 0), 3);
  const totalApiWaitS = round(taskReports.reduce((s, t) => s + t.timing.api_wait_s, 0), 3);

  const totalTokensObj = {
    prompt_tokens: taskReports.reduce((s, t) => s + t.tokens.prompt_tokens, 0),
    uncached_prompt_tokens: taskReports.reduce((s, t) => s + t.tokens.uncached_prompt_tokens, 0),
    cached_tokens: taskReports.reduce((s, t) => s + t.tokens.cached_tokens, 0),
    completion_tokens: taskReports.reduce((s, t) => s + t.tokens.completion_tokens, 0),
    reasoning_tokens: taskReports.reduce((s, t) => s + t.tokens.reasoning_tokens, 0),
    total_tokens: taskReports.reduce((s, t) => s + t.tokens.total_tokens, 0),
  };

  const sumCost = taskReports.reduce(
    (acc, t) => (typeof t.tokens.est_cost_usd === "number" ? (acc ?? 0) + t.tokens.est_cost_usd : acc),
    null
  );

  const byModelArr = Array.from(modelAgg.values()).map((m) => ({
    ...m,
    api_wait_s: round(m.api_wait_s, 3),
    share_pct:
      totalTokensObj.total_tokens > 0
        ? round((m.total_tokens / totalTokensObj.total_tokens) * 100, 2)
        : 0,
  }));

  const totalToolEmitted = taskReports.reduce((s, t) => s + t.tool_calls.emitted, 0);
  const totalToolExecuted = taskReports.reduce((s, t) => s + t.tool_calls.executed, 0);
  const totalToolSucceeded = taskReports.reduce((s, t) => s + t.tool_calls.succeeded, 0);
  const totalToolFailed = taskReports.reduce((s, t) => s + t.tool_calls.failed, 0);
  const totalMalformed = taskReports.reduce((s, t) => s + t.tool_calls.malformed_json, 0);

  const langTotals = {};
  for (const t of taskReports) {
    for (const f of t.artifacts.files) {
      if (!langTotals[f.language]) {
        langTotals[f.language] = { files: 0, lines: 0, code_lines: 0, bytes: 0 };
      }
      langTotals[f.language].files++;
      langTotals[f.language].lines += f.lines;
      langTotals[f.language].code_lines += f.code_lines;
      langTotals[f.language].bytes += f.bytes;
    }
  }

  const sortedLat = [...allLatencies].sort((a, b) => a - b);
  const sortedTtft = [...allTtfts].sort((a, b) => a - b);
  const telemetrySource =
    telemetrySourceSet.has("hybrid")
      ? "hybrid"
      : telemetrySourceSet.has("proxy")
        ? "proxy"
        : telemetrySourceSet.has("agent_json")
          ? "agent_json"
          : "none";

  const branchSlug = opts.branch || `agent/${slug}`;

  const report = {
    schema_version: "1.0.0",
    benchmark: {
      id: runId,
      suite: manifest.suite,
      suite_version: manifest.version,
      started_at: benchStartedAt,
      finished_at: benchFinishedAt,
      duration_s: totalDurationS,
      harness_git_sha: gitHeadSha(REPO_ROOT),
      branch: branchSlug,
    },
    agent: {
      name: opts.agent,
      version: footprint.version,
      telemetry_source: telemetrySource,
      ...(opts.customCmd ? { command_template: opts.customCmd } : {}),
      model: {
        primary: modelSpec.id,
        tier: modelSpec.tier || null,
        effort: effectiveEffort,
        effort_enforced_by_proxy: Boolean(proxy && enforceEffortInProxy && effectiveEffort !== "off"),
        subagent_models: opts.subagentModels,
        provider: providerName,
      },
      footprint: {
        binary_size_mb: footprint.binary_size_mb,
        install_files: footprint.install_files,
        startup_median_ms: footprint.startup_median_ms,
        startup_p95_ms: footprint.startup_p95_ms,
      },
    },
    environment: {
      os: os.platform(),
      os_release: os.release(),
      arch: os.arch(),
      cpu_model: os.cpus()[0]?.model || "unknown",
      cpu_cores: os.cpus().length,
      ram_gb: round(os.totalmem() / 1024 ** 3, 2),
      node_version: process.version,
      python_version: detectPythonVersion(),
    },
    summary: {
      tasks_total: taskReports.length,
      tasks_completed: taskReports.filter((t) => t.status === "completed").length,
      tasks_passed_ci: 0,
      overall_score: null,
      max_possible_score: taskReports.length * 100,
      score_pct: null,
      tokens_per_quality_point: null,
      timing: {
        total_wall_s: totalWallS,
        median_wall_s: round(median(wallTimes), 3),
        p95_wall_s: round(percentile([...wallTimes].sort((a, b) => a - b), 95) ?? 0, 3),
        total_api_wait_s: totalApiWaitS,
        parallel_speedup_x: totalWallS > 0 && totalApiWaitS > 0 ? round(totalApiWaitS / totalWallS, 3) : 1,
      },
      tokens: {
        ...totalTokensObj,
        est_cost_usd: sumCost !== null ? round(sumCost, 6) : null,
        by_model: byModelArr,
      },
      api_requests: {
        count: taskReports.reduce((s, t) => s + t.api_requests.count, 0),
        errors: taskReports.reduce((s, t) => s + t.api_requests.errors, 0),
        median_latency_ms: sortedLat.length ? round(median(sortedLat), 1) : null,
        p95_latency_ms: sortedLat.length ? round(percentile(sortedLat, 95), 1) : null,
        median_ttft_ms: sortedTtft.length ? round(median(sortedTtft), 1) : null,
        p95_ttft_ms: sortedTtft.length ? round(percentile(sortedTtft, 95), 1) : null,
      },
      tool_calls: {
        emitted: totalToolEmitted,
        executed: totalToolExecuted,
        succeeded: totalToolSucceeded,
        failed: totalToolFailed,
        malformed_json: totalMalformed,
        success_pct: totalToolExecuted > 0 ? round((totalToolSucceeded / totalToolExecuted) * 100, 2) : null,
        by_tool: Array.from(toolAgg.values()),
      },
      artifacts: {
        total_files: taskReports.reduce((s, t) => s + t.artifacts.file_count, 0),
        total_bytes: taskReports.reduce((s, t) => s + t.artifacts.total_bytes, 0),
        total_lines: taskReports.reduce((s, t) => s + t.artifacts.total_lines, 0),
        total_code_lines: taskReports.reduce((s, t) => s + t.artifacts.total_code_lines, 0),
        languages: langTotals,
      },
    },
    tasks: taskReports,
    security_audit: {
      passed: true,
      checked_at: new Date().toISOString(),
      leaked_agent_source_detected: false,
      secrets_detected: false,
      forbidden_files: [],
      hash_mismatches: [],
    },
  };

  const yamlPath = path.join(outDir, "benchmark.yaml");
  fs.writeFileSync(
    yamlPath,
    stringifyYaml(report, "Clust Benchmark Report (validated against schemas/benchmark-report.schema.json)"),
    "utf8"
  );
  const audit = auditSubmission({
    dir: outDir,
    yamlPath,
    verifyHashes: true,
    strictLayout: false,
  });
  report.security_audit = {
    passed: audit.passed,
    checked_at: audit.checked_at,
    leaked_agent_source_detected: audit.leaked_agent_source_detected,
    secrets_detected: audit.secrets_detected,
    forbidden_files: audit.forbidden_files,
    hash_mismatches: audit.hash_mismatches,
  };

  fs.writeFileSync(
    yamlPath,
    stringifyYaml(report, "Clust Benchmark Report (validated against schemas/benchmark-report.schema.json)"),
    "utf8"
  );
  fs.writeFileSync(path.join(outDir, "REPORT.md"), buildReportMarkdown(report), "utf8");

  console.log(`[bench] Wrote ${yamlPath}`);

  if (opts.publish) {
    const pub = publishRunBranch({
      repoDir: REPO_ROOT,
      runDir: outDir,
      branchName: branchSlug,
      push: opts.push,
    });
    console.log(`[bench] Published branch ${pub.branch} (${pub.commit}) pushed=${pub.pushed}`);
  }
}

async function cmdRun(args) {
  const opts = {
    configPath: DEFAULT_CONFIG_PATH,
    agent: "clust",
    provider: null,
    upstream: null,
    apiKeyEnv: null,
    model: null,
    models: null,
    effort: null,
    enforceEffort: null,
    noProxy: false,
    allowNonDefaultProvider: false,
    subagentModels: [],
    tasks: null,
    timeout: null,
    outDir: "",
    branch: null,
    customCmd: null,
    binPath: null,
    prices: null,
    publish: false,
    push: false,
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--config") opts.configPath = path.resolve(args[++i]);
    else if (a === "--agent") opts.agent = args[++i];
    else if (a === "--provider") opts.provider = args[++i];
    else if (a === "--upstream") opts.upstream = args[++i];
    else if (a === "--api-key-env") opts.apiKeyEnv = args[++i];
    else if (a === "--model") opts.model = args[++i];
    else if (a === "--models") opts.models = args[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--effort") opts.effort = args[++i];
    else if (a === "--enforce-effort") opts.enforceEffort = true;
    else if (a === "--no-enforce-effort") opts.enforceEffort = false;
    else if (a === "--no-proxy") opts.noProxy = true;
    else if (a === "--allow-non-default-provider") opts.allowNonDefaultProvider = true;
    else if (a === "--subagent-models") opts.subagentModels = args[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--tasks") opts.tasks = new Set(args[++i].split(",").map((s) => s.trim()).filter(Boolean));
    else if (a === "--timeout") opts.timeout = Number(args[++i]);
    else if (a === "--out-dir") opts.outDir = args[++i];
    else if (a === "--branch") opts.branch = args[++i];
    else if (a === "--custom-cmd") opts.customCmd = args[++i];
    else if (a === "--bin") opts.binPath = args[++i];
    else if (a === "--prices") opts.prices = args[++i];
    else if (a === "--publish") opts.publish = true;
    else if (a === "--push") {
      opts.publish = true;
      opts.push = true;
    }
  }

  const cfg = loadBenchmarkConfig(opts.configPath);
  const cfgProvider = cfg.provider?.name || "anthropic";
  if (cfg.provider?.enforce_single_provider && !opts.allowNonDefaultProvider) {
    if (opts.provider && opts.provider !== cfgProvider) {
      throw new Error(
        `Single-provider policy enforces "${cfgProvider}" (got "${opts.provider}"). Pass --allow-non-default-provider or update benchmark.config.yaml to override.`
      );
    }
    if (opts.upstream && cfg.provider?.upstream && opts.upstream !== cfg.provider.upstream) {
      throw new Error(
        `Single-provider policy enforces upstream "${cfg.provider.upstream}" (got "${opts.upstream}"). Pass --allow-non-default-provider or update benchmark.config.yaml to override.`
      );
    }
  }

  const cfgModelMap = new Map((cfg.models || []).map((m) => [m.id, m]));
  let selectedModels;
  if (opts.model) {
    selectedModels = [cfgModelMap.get(opts.model) || { id: opts.model, tier: null, effort: opts.effort || cfg.defaults?.effort || "medium" }];
  } else if (opts.models && opts.models.length > 0) {
    selectedModels = opts.models.map(
      (id) => cfgModelMap.get(id) || { id, tier: null, effort: opts.effort || cfg.defaults?.effort || "medium" }
    );
  } else {
    selectedModels = cfg.models || [
      { id: "claude-sonnet-5-5", tier: "sonnet", effort: "medium" },
      { id: "claude-haiku-5-5", tier: "haiku", effort: "medium" },
    ];
  }

  if (opts.branch && selectedModels.length > 1) {
    throw new Error("--branch can only be used when running a single --model; multi-model runs auto-name each branch.");
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "tasks", "manifest.json"), "utf8"));
  const selectedTasks = opts.tasks
    ? manifest.tasks.filter((t) => opts.tasks.has(t.id))
    : manifest.tasks;
  if (selectedTasks.length === 0) {
    throw new Error("No matching tasks selected");
  }

  const adapter = resolveAdapter(opts.agent, opts.customCmd);
  const binPath = adapter.resolveBin(opts.binPath);
  if (!binPath) {
    throw new Error(`Executable for agent "${opts.agent}" not found on PATH`);
  }

  const pricesMap = loadPrices(opts.prices);
  const footprint = measureFootprint(binPath);

  for (const modelSpec of selectedModels) {
    const eff = opts.effort || modelSpec.effort || cfg.defaults?.effort || "medium";
    const slug = sanitizeBranchSlug(`${opts.agent}--${modelSpec.id}--${eff}`);
    const modelOutDir =
      selectedModels.length === 1
        ? path.resolve(opts.outDir || path.join(REPO_ROOT, ".tmp", "runs", slug))
        : path.resolve(path.join(opts.outDir || path.join(REPO_ROOT, ".tmp", "runs"), slug));

    await runSingleModel({
      opts,
      cfg,
      modelSpec,
      outDir: modelOutDir,
      manifest,
      selectedTasks,
      adapter,
      binPath,
      footprint,
      pricesMap,
    });
  }
}

function cmdPublish(args) {
  let runDir = "";
  let branch = null;
  let push = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--run-dir") runDir = args[++i];
    else if (args[i] === "--branch") branch = args[++i];
    else if (args[i] === "--push") push = true;
  }
  if (!runDir) throw new Error("--run-dir is required");
  const res = publishRunBranch({ repoDir: REPO_ROOT, runDir, branchName: branch, push });
  console.log(JSON.stringify(res, null, 2));
}

function cmdLeaderboard(args) {
  let inputDir = null;
  let outMd = "LEADERBOARD.md";
  let outYaml = "leaderboard.yaml";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dir") inputDir = args[++i];
    else if (args[i] === "--out-md") outMd = args[++i];
    else if (args[i] === "--out-yaml") outYaml = args[++i];
  }
  const res = generateLeaderboard({ repoDir: REPO_ROOT, inputDir, outMd, outYaml });
  console.log(`Leaderboard generated (${res.count} entries) -> ${res.outMd}`);
}

function cmdGuard(args) {
  let dir = ".";
  let yaml = null;
  let verifyHashes = false;
  let strictLayout = true;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dir") dir = args[++i];
    else if (args[i] === "--yaml") yaml = args[++i];
    else if (args[i] === "--verify-hashes") verifyHashes = true;
    else if (args[i] === "--no-strict-layout") strictLayout = false;
  }
  const res = auditSubmission({ dir, yamlPath: yaml, verifyHashes, strictLayout });
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.passed ? 0 : 1);
}

async function main() {
  const [subcmd, ...rest] = process.argv.slice(2);
  if (!subcmd || subcmd === "--help" || subcmd === "-h") {
    console.log(`clust-benchmark CLI

Commands:
  run         --agent <name> [--model <id> | --models <a,b>] [--effort medium] [--config benchmark.config.yaml] [--out-dir <dir>] [--publish] [--push]
  publish     --run-dir <dir> [--branch <agent/...>] [--push]
  leaderboard [--dir <dir>] [--out-md LEADERBOARD.md] [--out-yaml leaderboard.yaml]
  guard       --dir <dir> [--yaml <file>] [--verify-hashes] [--no-strict-layout]
`);
    process.exit(0);
  }
  if (subcmd === "run") await cmdRun(rest);
  else if (subcmd === "publish") cmdPublish(rest);
  else if (subcmd === "leaderboard") cmdLeaderboard(rest);
  else if (subcmd === "guard") cmdGuard(rest);
  else throw new Error(`Unknown command "${subcmd}"`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error("[clust-benchmark] ERROR:", err.message || err);
    process.exit(1);
  });
}
