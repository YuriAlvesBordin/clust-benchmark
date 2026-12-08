#!/usr/bin/env node
/**
 * Main CLI for clust-benchmark:
 * - Single-provider default: NVIDIA NIM (OpenAI-compatible) with Nemotron primary + subagent @ medium effort
 * - Statistical rigor: repeated trials (default repeats=3), median + IQR/stddev dispersion
 * - Interleaved round-robin multi-agent execution to cancel network/API drift
 * - Non-cached+output token accounting & USD cost modeling
 * - Dedicated orphan `agent/*` branch publishing & leaderboard generation
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { isWindowsScript, measureFootprint, percentile, resolveAdapter } from "./adapters.mjs";
import { resolvePythonExecutable, runAgentInPty } from "./pty.mjs";
import { collectWorkspaceArtifacts } from "./collector.mjs";
import { generateLeaderboard } from "./leaderboard.mjs";
import { TelemetryProxy } from "./proxy.mjs";
import { buildReportMarkdown, publishRunBranch, sanitizeBranchSlug } from "./publisher.mjs";
import { parseYaml, stringifyYaml } from "./yaml.mjs";
import { auditSubmission } from "../evaluators/security_guard.mjs";

const HARNESS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HARNESS_DIR, "..");
const DEFAULT_MODEL = "nvidia/nemotron-3-ultra-550b-a55b";
const DEFAULT_SUBAGENT_MODEL = "nvidia/nemotron-3-ultra-550b-a55b";
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/i;
const DEFAULT_CONFIG_PATH = path.join(REPO_ROOT, "benchmark.config.yaml");

export function loadBenchmarkConfig(configPath = DEFAULT_CONFIG_PATH) {
  if (!fs.existsSync(configPath)) {
    return {
      schema_version: "1.0.0",
      provider: {
        name: "openai",
        upstream: "https://integrate.api.nvidia.com/v1",
        api_key_env: "NVIDIA_API_KEY",
        enforce_single_provider: true,
      },
      defaults: {
        effort: "medium",
        enforce_effort_in_proxy: true,
        repeats: 3,
        interleaved: true,
        baseline_agent: "clust",
        timeout_seconds: 600,
      },
      orchestration: {
        enabled: true,
        primary_model: DEFAULT_MODEL,
        primary_effort: "medium",
        subagent_model: DEFAULT_SUBAGENT_MODEL,
        subagent_effort: "medium",
      },
      pricing_usd_per_1m: {
        [DEFAULT_MODEL]: { input: 0, cache_write: 0, cache_read: 0, output: 0 },
        "claude-sonnet-5-5": { input: 3.0, cache_write: 3.75, cache_read: 0.3, output: 15.0 },
        "claude-haiku-5-5": { input: 1.0, cache_write: 1.25, cache_read: 0.1, output: 5.0 },
      },
    };
  }
  return parseYaml(fs.readFileSync(configPath, "utf8"));
}

function round(n, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return sorted[lo] + (sorted[hi] - sorted[lo]) * frac;
}

export function computeStats(rawValues, digits = 3) {
  const vals = rawValues.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (vals.length === 0) {
    return {
      median: null,
      mean: null,
      stddev: null,
      iqr: null,
      p25: null,
      p75: null,
      min: null,
      max: null,
    };
  }
  const s = [...vals].sort((a, b) => a - b);
  const med = quantile(s, 0.5);
  const meanVal = vals.reduce((a, b) => a + b, 0) / vals.length;
  const variance =
    vals.length > 1
      ? vals.reduce((acc, v) => acc + (v - meanVal) ** 2, 0) / (vals.length - 1)
      : 0;
  const p25 = quantile(s, 0.25);
  const p75 = quantile(s, 0.75);
  return {
    median: round(med, digits),
    mean: round(meanVal, digits),
    stddev: round(Math.sqrt(variance), digits),
    iqr: round(p75 - p25, digits),
    p25: round(p25, digits),
    p75: round(p75, digits),
    min: round(s[0], digits),
    max: round(s[s.length - 1], digits),
  };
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
  const candidates = [];
  const py = resolvePythonExecutable();
  if (py) candidates.push(py);
  candidates.push("python3", "python");
  for (const bin of candidates) {
    const r = spawnSync(bin, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    if (r.status === 0) {
      const out = (r.stdout || r.stderr || "").trim();
      if (out.toLowerCase().includes("python ")) return out;
    }
  }
  return null;
}

/** Normalizes provider.name to the proxy upstream protocol. Unknown names (nvidia, openrouter...) => openai. */
export function inferUpstreamKind(providerName, url) {
  const p = String(providerName || "").trim().toLowerCase();
  if (p === "anthropic" || p === "openai" || p === "ollama") return p;
  if (p) return "openai";
  if (!url) return "anthropic";
  const u = url.toLowerCase();
  if (u.includes("anthropic")) return "anthropic";
  if (u.includes("11434") || u.includes("ollama")) return "ollama";
  return "openai";
}

function uniqueModels(list) {
  return [...new Set((list || []).filter(Boolean))];
}

function runAgentProcess({ cmd, args, cwd, env, stdinText, timeoutMs, proxy = null }) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: isWindowsScript(cmd),
    });

    const outChunks = [];
    const errChunks = [];
    let timedOut = false;

    const kill = () => {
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
    };
    // With a proxy, the deadline is extended by API time and never fires while a request is in flight.
    const timer = proxy ? null : setTimeout(kill, timeoutMs);
    const poll = proxy
      ? setInterval(() => {
          if (timedOut) return;
          const { in_flight: inFlight, excluded_s: excludedS } = proxy.apiState();
          const activeS = (performance.now() - t0) / 1000 - excludedS;
          if (inFlight === 0 && activeS >= timeoutMs / 1000) kill();
        }, 500)
      : null;
    const clearTimers = () => {
      clearTimeout(timer);
      clearInterval(poll);
    };

    child.stdout.on("data", (c) => outChunks.push(c));
    child.stderr.on("data", (c) => errChunks.push(c));

    if (stdinText !== null && stdinText !== undefined) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();

    child.on("close", (code) => {
      clearTimers();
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
      clearTimers();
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

function loadPrices(cfg, pricesPath) {
  const base = { ...(cfg.pricing_usd_per_1m || {}) };
  if (pricesPath) {
    const custom = JSON.parse(fs.readFileSync(path.resolve(pricesPath), "utf8"));
    Object.assign(base, custom);
  }
  return base;
}

export function estimateCostUsd(modelName, tokens, pricesMap) {
  const p = pricesMap?.[modelName];
  if (!p) return null;
  const inRate = Number(p.input ?? p.input_per_1m ?? 0);
  const cacheWriteRate = Number(p.cache_write ?? p.cache_write_per_1m ?? inRate);
  const cacheReadRate = Number(p.cache_read ?? p.cached_input_per_1m ?? inRate);
  const outRate = Number(p.output ?? p.output_per_1m ?? 0);

  const cacheCreate = Number(tokens.cache_creation_tokens || 0);
  const pureInput = Math.max(0, Number(tokens.uncached_prompt_tokens || 0) - cacheCreate);
  const cachedRead = Number(tokens.cached_tokens || 0);
  const completion = Number(tokens.completion_tokens || 0);

  const cost =
    (pureInput / 1_000_000) * inRate +
    (cacheCreate / 1_000_000) * cacheWriteRate +
    (cachedRead / 1_000_000) * cacheReadRate +
    (completion / 1_000_000) * outRate;
  return round(cost, 6);
}

function emptyTokenObj() {
  return {
    prompt_tokens: 0,
    uncached_prompt_tokens: 0,
    cache_creation_tokens: 0,
    cached_tokens: 0,
    completion_tokens: 0,
    reasoning_tokens: 0,
    billable_non_cached_tokens: 0,
    total_tokens: 0,
    cache_hit_pct: 0,
    est_cost_usd: null,
  };
}

function enrichTokens(rawTokens, modelId, pricesMap, reportedCostUsd) {
  const prompt = Number(rawTokens.prompt_tokens || 0);
  const cacheCreate = Number(rawTokens.cache_creation_tokens || 0);
  const cached = Number(rawTokens.cached_tokens || 0);
  const uncached = Number(rawTokens.uncached_prompt_tokens ?? Math.max(0, prompt - cached));
  const completion = Number(rawTokens.completion_tokens || 0);
  const reasoning = Number(rawTokens.reasoning_tokens || 0);
  const billable = Number(rawTokens.billable_non_cached_tokens ?? (uncached + completion));
  const total = Number(rawTokens.total_tokens ?? (prompt + completion));
  const cacheHitPct = prompt > 0 ? round((cached / prompt) * 100, 2) : 0;

  let estCost = null;
  if (typeof reportedCostUsd === "number" && reportedCostUsd > 0) {
    estCost = round(reportedCostUsd, 6);
  } else {
    estCost = estimateCostUsd(
      modelId,
      {
        uncached_prompt_tokens: uncached,
        cache_creation_tokens: cacheCreate,
        cached_tokens: cached,
        completion_tokens: completion,
      },
      pricesMap
    );
  }

  return {
    prompt_tokens: prompt,
    uncached_prompt_tokens: uncached,
    cache_creation_tokens: cacheCreate,
    cached_tokens: cached,
    completion_tokens: completion,
    reasoning_tokens: reasoning,
    billable_non_cached_tokens: billable,
    total_tokens: total,
    cache_hit_pct: cacheHitPct,
    est_cost_usd: estCost,
  };
}

function pickRepresentativeTrial(trials) {
  const completed = trials.filter((t) => t.status === "completed");
  const pool = completed.length > 0 ? completed : trials;
  const trialWall = (t) => (typeof t.wallS === "number" ? t.wallS : t.wall_s);
  const medWall = computeStats(pool.map(trialWall)).median ?? 0;
  let best = pool[0];
  let bestDist = Infinity;
  for (const t of pool) {
    const w = trialWall(t);
    const dist = Math.abs((typeof w === "number" ? w : 0) - medWall);
    if (dist < bestDist) {
      bestDist = dist;
      best = t;
    }
  }
  return best;
}

async function runCohortForModel({
  opts,
  cfg,
  modelSpec,
  agentSpecs,
  selectedTasks,
  manifest,
  pricesMap,
}) {
  const effectiveEffort = opts.effort || modelSpec.effort || cfg.orchestration?.primary_effort || cfg.defaults?.effort || "medium";
  const orchestratorEnabled =
    opts.orchestratorEnabled !== null
      ? opts.orchestratorEnabled
      : Boolean(cfg.orchestration?.enabled ?? true);
  const subagentModel = orchestratorEnabled
    ? (opts.subagentModel || cfg.orchestration?.subagent_model || null)
    : null;
  const subagentEffort = orchestratorEnabled
    ? (opts.subagentEffort || cfg.orchestration?.subagent_effort || effectiveEffort)
    : null;
  const repeats = Math.max(1, Number(opts.repeats ?? cfg.defaults?.repeats ?? 3));
  const interleaved =
    opts.interleaved !== null
      ? opts.interleaved
      : agentSpecs.length > 1
        ? Boolean(cfg.defaults?.interleaved ?? true)
        : false;
  const enforceEffortInProxy =
    opts.enforceEffort !== null
      ? opts.enforceEffort
      : Boolean(cfg.defaults?.enforce_effort_in_proxy ?? true);

  const providerName = opts.provider || cfg.provider?.name || "anthropic";
  const upstreamUrl = opts.upstream || cfg.provider?.upstream || "https://api.anthropic.com";
  const apiKeyEnv = opts.apiKeyEnv ?? cfg.provider?.api_key_env ?? "ANTHROPIC_API_KEY";
  const upstreamKind = inferUpstreamKind(providerName, upstreamUrl);
  const extraBody = cfg.provider?.extra_body && typeof cfg.provider.extra_body === "object" ? cfg.provider.extra_body : null;
  const baselineAgent = opts.baselineAgent || cfg.defaults?.baseline_agent || "clust";

  const cohortId = `${sanitizeBranchSlug(modelSpec.id)}-${effectiveEffort}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const runTmp = fs.mkdtempSync(path.join(os.tmpdir(), "clust-bench-cohort-"));

  // Per-agent setup
  const agentStates = new Map();
  for (const spec of agentSpecs) {
    const slug = sanitizeBranchSlug(`${spec.name}--${modelSpec.id}--${effectiveEffort}`);
    const outDir =
      agentSpecs.length === 1 && opts.singleModelOutDir
        ? path.resolve(opts.singleModelOutDir)
        : path.resolve(path.join(opts.baseOutDir, slug));
    fs.mkdirSync(outDir, { recursive: true });

    let proxy = null;
    let proxyUrl = null;
    if (!opts.noProxy && upstreamUrl) {
      const apiKey = apiKeyEnv ? process.env[apiKeyEnv] || "" : "";
      proxy = new TelemetryProxy({
        upstreamUrl,
        apiKey,
        logFile: path.join(outDir, "proxy_usage.jsonl"),
        stateFile: path.join(outDir, "proxy_state.json"),
        enforceEffort: enforceEffortInProxy && upstreamKind === "anthropic" ? effectiveEffort : null,
        upstreamKind,
        modelMap: {
          primary: modelSpec.id,
          subagent: subagentModel || modelSpec.id,
        },
        extraBody,
      });
      proxyUrl = await proxy.start();
    }

    const agentTmp = path.join(runTmp, `agent_${spec.name}`);
    fs.mkdirSync(agentTmp, { recursive: true });

    const agentOrchEnabled = orchestratorEnabled && spec.adapter.supportsOrchestrator !== false;
    const agentSubModel = agentOrchEnabled ? subagentModel : null;
    const agentSubEffort = agentOrchEnabled ? subagentEffort : null;

    const ctx = {
      agentName: spec.name,
      binPath: spec.binPath,
      provider: providerName,
      upstreamUrl,
      upstreamKind: inferUpstreamKind(providerName, upstreamUrl),
      model: modelSpec.id,
      tier: modelSpec.tier || null,
      effort: effectiveEffort,
      enforceEffort: enforceEffortInProxy,
      orchestratorEnabled: agentOrchEnabled,
      subagentModel: agentSubModel,
      subagentEffort: agentSubEffort,
      forceProxy: opts.forceProxy,
      subagentModels: uniqueModels(agentSubModel ? [agentSubModel, ...opts.subagentModels] : opts.subagentModels),
      proxyUrl,
      apiKeyEnv,
      runTmp: agentTmp,
    };

    const baseEnv = spec.adapter.prepareAgent(ctx);
    agentStates.set(spec.name, {
      spec,
      slug,
      outDir,
      proxy,
      proxyUrl,
      ctx,
      baseEnv,
      orchestratorEnabled: agentOrchEnabled,
      subagentModel: agentSubModel,
      subagentEffort: agentSubEffort,
      startedAt: new Date().toISOString(),
      t0: performance.now(),
      trialsByTask: new Map(selectedTasks.map((t) => [t.id, []])),
    });
  }

  try {
    // Build execution schedule: interleaved rotates agents per (trial, task) round
    const schedule = [];
    if (interleaved && agentSpecs.length > 1) {
      for (let trial = 1; trial <= repeats; trial++) {
        for (let tIdx = 0; tIdx < selectedTasks.length; tIdx++) {
          const taskDef = selectedTasks[tIdx];
          for (let aOffset = 0; aOffset < agentSpecs.length; aOffset++) {
            const aIdx = (trial - 1 + tIdx + aOffset) % agentSpecs.length;
            schedule.push({ agentName: agentSpecs[aIdx].name, taskDef, trial });
          }
        }
      }
    } else {
      for (const spec of agentSpecs) {
        for (const taskDef of selectedTasks) {
          for (let trial = 1; trial <= repeats; trial++) {
            schedule.push({ agentName: spec.name, taskDef, trial });
          }
        }
      }
    }

    const promptCache = new Map();
    for (const taskDef of selectedTasks) {
      const promptPath = path.join(REPO_ROOT, ...taskDef.promptFile.split("/"));
      const text = fs.readFileSync(promptPath, "utf8");
      const sha = crypto.createHash("sha256").update(text, "utf8").digest("hex");
      promptCache.set(taskDef.id, { text, sha });
    }

    for (const step of schedule) {
      const st = agentStates.get(step.agentName);
      const { taskDef, trial } = step;
      const { text: prompt, sha: promptSha } = promptCache.get(taskDef.id);
      const wsDir = path.join(runTmp, `ws_${st.spec.name}_${taskDef.id}_t${trial}`);
      fs.mkdirSync(wsDir, { recursive: true });

      const proxyKey = `${taskDef.id}#${trial}`;
      if (st.proxy) st.proxy.setTask(proxyKey);

      const startedAtMs = Date.now();
      const trialCtx = { ...st.ctx, startedAtMs };
      const inv = st.spec.adapter.buildInvocation({
        binPath: st.spec.binPath,
        prompt,
        ws: wsDir,
        ctx: trialCtx,
      });
      const timeoutMs =
        (opts.timeout || taskDef.timeoutSeconds || cfg.defaults?.timeout_seconds || 600) * 1000;

      const orchLabel = st.subagentModel ? `${modelSpec.id}->${st.subagentModel}` : modelSpec.id;
      const modeLabel = inv.mode === "tui" ? "tui" : "headless";
      console.log(
        `[bench] [${interleaved && agentSpecs.length > 1 ? "interleaved" : "seq"}:${modeLabel}] ${st.spec.name} | ${orchLabel}@${effectiveEffort} | task=${taskDef.id} | trial ${trial}/${repeats}...`
      );

      const startedAt = new Date().toISOString();
      const proc =
        inv.mode === "tui"
          ? await runAgentInPty({
              cmd: inv.cmd,
              args: inv.args,
              cwd: wsDir,
              env: st.baseEnv,
              timeoutMs,
              tuiConfig: {
                ...(inv.tui || {}),
                workspaceDir: wsDir,
                transcriptFile: path.join(st.outDir, `pty_${taskDef.id}_t${trial}.log`),
                proxyStateFile: st.proxy ? path.join(st.outDir, "proxy_state.json") : null,
              },
              runTmp: st.ctx.runTmp,
            })
          : await runAgentProcess({
              cmd: inv.cmd,
              args: inv.args,
              cwd: wsDir,
              env: st.baseEnv,
              stdinText: inv.stdin,
              timeoutMs,
              proxy: st.proxy,
            });
      const finishedAt = new Date().toISOString();

      const parsedTelemetry = st.spec.adapter.collectTelemetry({
        ws: wsDir,
        ctx: trialCtx,
        inv,
        startedAtMs,
        stdout: proc.stdout,
        stderr: proc.stderr,
      });
      const proxyData = st.proxy ? st.proxy.getTaskSummary(proxyKey) : null;
      const usedProxy = Boolean(proxyData && proxyData.events.length > 0);
      const usedSessionLog = parsedTelemetry?.source === "session_log" && Boolean(parsedTelemetry?.tokens);
      const usedAgentJson = Boolean(parsedTelemetry && parsedTelemetry.tokens);

      let reportedCost = parsedTelemetry.cost_usd;
      if (
        typeof reportedCost !== "number" &&
        Array.isArray(parsedTelemetry.by_model) &&
        parsedTelemetry.by_model.length > 0
      ) {
        let sumModelCost = 0;
        let anyPriced = false;
        for (const bm of parsedTelemetry.by_model) {
          const c =
            typeof bm.est_cost_usd === "number" ? bm.est_cost_usd : estimateCostUsd(bm.model, bm, pricesMap);
          if (typeof c === "number") {
            bm.est_cost_usd = c;
            sumModelCost += c;
            anyPriced = true;
          }
        }
        if (anyPriced) reportedCost = round(sumModelCost, 6);
      }

      const rawTokens = usedProxy
        ? proxyData.tokens
        : usedAgentJson
          ? parsedTelemetry.tokens
          : emptyTokenObj();

      const tokens = enrichTokens(
        rawTokens,
        modelSpec.id,
        pricesMap,
        reportedCost
      );

      const apiWaitS = usedProxy
        ? proxyData.api_wait_s
        : typeof parsedTelemetry.api_wait_s === "number"
          ? parsedTelemetry.api_wait_s
          : 0;
      // Wall ajustado: tempo de API (união dos intervalos de requisições em voo) não conta no wall do trial.
      const wallRawS = proc.wallS;
      const apiTimeExcludedS = proxyData ? proxyData.api_time_s : 0;
      const wallS = round(Math.max(0, wallRawS - apiTimeExcludedS), 3);
      const speedupX = wallRawS > 0 && apiWaitS > 0 ? round(apiWaitS / wallRawS, 3) : 1;

      const toolCalls = usedProxy
        ? proxyData.tool_calls
        : parsedTelemetry.tool_calls || {
            emitted: parsedTelemetry.tool_calls_count || 0,
            executed: parsedTelemetry.tool_calls_count || 0,
            succeeded: parsedTelemetry.tool_calls_count || 0,
            failed: 0,
            malformed_json: 0,
            by_tool: [],
          };

      const stagedTrialDir = path.join(runTmp, `staged_${st.spec.name}_${taskDef.id}_t${trial}`);
      const artifacts = collectWorkspaceArtifacts(
        wsDir,
        stagedTrialDir,
        `projects/${taskDef.outputSubdir}`
      );

      const isCompleted = inv.mode === "tui" ? Boolean(proc.completed) : proc.exitCode === 0;
      // Proxy ativo sem nenhuma requisição ao modelo e sem arquivos gerados: nada foi feito, não é sucesso.
      const noActivity = Boolean(proxyData) && !usedProxy && artifacts.file_count === 0;
      const status = proc.timedOut ? "timeout" : isCompleted && !noActivity ? "completed" : "failed";

      const renderInfo =
        typeof proc.firstRenderMs === "number"
          ? ` | render=${proc.firstRenderMs}ms (${proc.completionReason || "done"})`
          : "";
      console.log(
        `[bench] -> ${st.spec.name}/${taskDef.id} t${trial}: ${status} in ${wallS}s${renderInfo} | billable=${tokens.billable_non_cached_tokens} | total=${tokens.total_tokens} | $${tokens.est_cost_usd ?? "?"} | files=${artifacts.file_count}`
      );

      st.trialsByTask.get(taskDef.id).push({
        trial,
        prompt_sha256: promptSha,
        status,
        exitCode: proc.exitCode,
        timedOut: proc.timedOut,
        turns: parsedTelemetry.turns ?? null,
        startedAt,
        finishedAt,
        wallS,
        wallRawS,
        apiTimeExcludedS,
        apiWaitS,
        speedupX,
        firstRenderMs: typeof proc.firstRenderMs === "number" ? proc.firstRenderMs : null,
        ptyBytes: typeof proc.ptyBytes === "number" ? proc.ptyBytes : null,
        completionReason: proc.completionReason || null,
        ttftMs: parsedTelemetry.ttft_ms ?? null,
        parsedModel: parsedTelemetry.model || modelSpec.id,
        parsedByModel: parsedTelemetry.by_model || [],
        usedProxy,
        usedSessionLog,
        usedAgentJson,
        proxyData,
        tokens,
        toolCalls,
        artifacts,
        stagedTrialDir,
        stderrTail: (proc.stderr || "").slice(-800),
      });
    }

    // Finalize each agent's benchmark.yaml + REPORT.md
    for (const st of agentStates.values()) {
      const benchFinishedAt = new Date().toISOString();
      const totalDurationS = round((performance.now() - st.t0) / 1000, 3);

      const taskReports = [];
      const allLatencies = [];
      const allTtfts = [];
      const allTrialWalls = [];
      const allFirstRenders = [];
      const modelAgg = new Map();
      const toolAgg = new Map();
      const telemetrySourceSet = new Set();

      for (const taskDef of selectedTasks) {
        const trials = st.trialsByTask.get(taskDef.id) || [];
        const rep = pickRepresentativeTrial(trials);

        // Copy representative trial's generated files into outDir/projects/<taskDef.outputSubdir>
        const finalProjectDir = path.join(st.outDir, "projects", taskDef.outputSubdir);
        fs.rmSync(finalProjectDir, { recursive: true, force: true });
        fs.mkdirSync(finalProjectDir, { recursive: true });
        if (rep && fs.existsSync(rep.stagedTrialDir)) {
          fs.cpSync(rep.stagedTrialDir, finalProjectDir, { recursive: true });
        }

        // Compute statistical dispersion across all trials for this task
        const wallStats = computeStats(trials.map((t) => t.wallS), 3);
        const apiWaitStats = computeStats(trials.map((t) => t.apiWaitS), 3);
        const billableStats = computeStats(trials.map((t) => t.tokens.billable_non_cached_tokens), 1);
        const totalTokStats = computeStats(trials.map((t) => t.tokens.total_tokens), 1);
        const costStats = computeStats(
          trials.map((t) => t.tokens.est_cost_usd).filter((c) => typeof c === "number"),
          6
        );

        const medPrompt = Math.round(computeStats(trials.map((t) => t.tokens.prompt_tokens), 1).median ?? 0);
        const medUncached = Math.round(computeStats(trials.map((t) => t.tokens.uncached_prompt_tokens), 1).median ?? 0);
        const medCacheCreate = Math.round(computeStats(trials.map((t) => t.tokens.cache_creation_tokens), 1).median ?? 0);
        const medCached = Math.round(computeStats(trials.map((t) => t.tokens.cached_tokens), 1).median ?? 0);
        const medComp = Math.round(computeStats(trials.map((t) => t.tokens.completion_tokens), 1).median ?? 0);
        const medReason = Math.round(computeStats(trials.map((t) => t.tokens.reasoning_tokens), 1).median ?? 0);
        const medBillable = Math.round(billableStats.median ?? 0);
        const medTotalTok = Math.round(totalTokStats.median ?? 0);
        const medWall = wallStats.median ?? 0;
        const medApiWait = apiWaitStats.median ?? 0;

        for (const tr of trials) {
          allTrialWalls.push(tr.wallS);
          if (typeof tr.firstRenderMs === "number") allFirstRenders.push(tr.firstRenderMs);
          if (tr.usedProxy && tr.usedAgentJson) telemetrySourceSet.add("hybrid");
          else if (tr.usedProxy) telemetrySourceSet.add("proxy");
          else if (tr.usedSessionLog) telemetrySourceSet.add("session_log");
          else if (tr.usedAgentJson) telemetrySourceSet.add("agent_json");
          else telemetrySourceSet.add("none");

          if (tr.usedProxy && tr.proxyData) {
            for (const ev of tr.proxyData.events) {
              allLatencies.push(ev.latency_ms);
              if (ev.ttft_ms !== null && ev.ttft_ms !== undefined) allTtfts.push(ev.ttft_ms);
            }
          } else if (typeof tr.ttftMs === "number") {
            allTtfts.push(tr.ttftMs);
          }
        }

        // Aggregate per-model breakdown (orchestrator + subagent models when reported)
        const addModelRow = (mRow) => {
          const mCost =
            typeof mRow.est_cost_usd === "number"
              ? mRow.est_cost_usd
              : estimateCostUsd(mRow.model, mRow, pricesMap);
          if (!modelAgg.has(mRow.model)) {
            modelAgg.set(mRow.model, {
              model: mRow.model,
              requests: mRow.requests || 1,
              prompt_tokens: mRow.prompt_tokens || 0,
              cache_creation_tokens: mRow.cache_creation_tokens || 0,
              cached_tokens: mRow.cached_tokens || 0,
              completion_tokens: mRow.completion_tokens || 0,
              reasoning_tokens: mRow.reasoning_tokens || 0,
              billable_non_cached_tokens: mRow.billable_non_cached_tokens || 0,
              total_tokens: mRow.total_tokens || 0,
              api_wait_s: mRow.api_wait_s || 0,
              est_cost_usd: mCost,
            });
          } else {
            const cur = modelAgg.get(mRow.model);
            cur.requests += mRow.requests || 1;
            cur.prompt_tokens += mRow.prompt_tokens || 0;
            cur.cache_creation_tokens += mRow.cache_creation_tokens || 0;
            cur.cached_tokens += mRow.cached_tokens || 0;
            cur.completion_tokens += mRow.completion_tokens || 0;
            cur.reasoning_tokens += mRow.reasoning_tokens || 0;
            cur.billable_non_cached_tokens += mRow.billable_non_cached_tokens || 0;
            cur.total_tokens += mRow.total_tokens || 0;
            cur.api_wait_s += mRow.api_wait_s || 0;
            if (typeof mCost === "number") {
              cur.est_cost_usd = round((cur.est_cost_usd || 0) + mCost, 6);
            }
          }
        };

        if (rep.usedProxy && rep.proxyData?.byModel?.length > 0) {
          for (const pm of rep.proxyData.byModel) addModelRow(pm);
        } else if (rep.parsedByModel && rep.parsedByModel.length > 0) {
          for (const am of rep.parsedByModel) addModelRow({ ...am, api_wait_s: medApiWait || medWall });
        } else {
          addModelRow({
            model: rep.parsedModel || modelSpec.id,
            requests: rep.turns || 1,
            prompt_tokens: medPrompt,
            cache_creation_tokens: medCacheCreate,
            cached_tokens: medCached,
            completion_tokens: medComp,
            reasoning_tokens: medReason,
            billable_non_cached_tokens: medBillable,
            total_tokens: medTotalTok,
            api_wait_s: medApiWait || medWall,
            est_cost_usd: costStats.median,
          });
        }

        for (const bt of rep.toolCalls.by_tool) {
          if (!toolAgg.has(bt.tool)) toolAgg.set(bt.tool, { ...bt });
          else {
            const cur = toolAgg.get(bt.tool);
            cur.emitted += bt.emitted;
            cur.succeeded += bt.succeeded;
            cur.failed += bt.failed;
          }
        }

        fs.writeFileSync(
          path.join(st.outDir, `task_${taskDef.id}.exit.json`),
          JSON.stringify(
            trials.map((t) => ({
              trial: t.trial,
              status: t.status,
              exitCode: t.exitCode,
              wallS: t.wallS,
              stderrTail: t.stderrTail,
            })),
            null,
            2
          )
        );

        const firstRenderStats = computeStats(
          trials.map((t) => t.firstRenderMs).filter((v) => typeof v === "number"),
          1
        );
        const ptyBytesStats = computeStats(
          trials.map((t) => t.ptyBytes).filter((v) => typeof v === "number"),
          0
        );

        taskReports.push({
          id: taskDef.id,
          title: taskDef.title,
          status: rep.status,
          prompt_sha256: rep.prompt_sha256,
          repeats: trials.length,
          representative_trial: rep.trial,
          timing: {
            started_at: trials[0].startedAt,
            finished_at: trials[trials.length - 1].finishedAt,
            wall_s: medWall,
            api_wait_s: medApiWait,
            parallel_speedup_x: computeStats(trials.map((t) => t.speedupX), 3).median ?? 1,
            tui_first_render_ms: firstRenderStats.median,
            tui_pty_bytes: ptyBytesStats.median !== null ? Math.round(ptyBytesStats.median) : null,
          },
          process: {
            exit_code: rep.exitCode,
            timed_out: rep.timedOut,
            turns: rep.turns,
          },
          tokens: {
            prompt_tokens: medPrompt,
            uncached_prompt_tokens: medUncached,
            cache_creation_tokens: medCacheCreate,
            cached_tokens: medCached,
            completion_tokens: medComp,
            reasoning_tokens: medReason,
            billable_non_cached_tokens: medBillable,
            total_tokens: medTotalTok,
            cache_hit_pct: medPrompt > 0 ? round((medCached / medPrompt) * 100, 2) : 0,
            est_cost_usd: costStats.median,
          },
          statistics: {
            wall_s: wallStats,
            api_wait_s: apiWaitStats,
            billable_non_cached_tokens: billableStats,
            total_tokens: totalTokStats,
            est_cost_usd: costStats,
          },
          trials: trials.map((t) => ({
            trial: t.trial,
            status: t.status,
            exit_code: t.exitCode,
            timed_out: t.timedOut,
            turns: t.turns,
            wall_s: t.wallS,
            wall_raw_s: t.wallRawS,
            api_time_excluded_s: t.apiTimeExcludedS,
            api_wait_s: t.apiWaitS,
            tui_first_render_ms: t.firstRenderMs,
            tui_pty_bytes: t.ptyBytes,
            tokens: t.tokens,
            tool_calls: t.toolCalls,
            file_count: t.artifacts.file_count,
            code_lines: t.artifacts.total_code_lines,
          })),
          api_requests: {
            count: rep.usedProxy ? rep.proxyData.events.length : rep.turns || 0,
            errors: rep.usedProxy ? rep.proxyData.api_errors : 0,
            timeline: rep.usedProxy ? rep.proxyData.timeline : [],
          },
          tool_calls: rep.toolCalls,
          artifacts: rep.artifacts,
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

      const wallMedians = taskReports.map((t) => t.timing.wall_s);
      const totalWallMedianS = round(wallMedians.reduce((s, x) => s + x, 0), 3);
      const totalApiWaitS = round(taskReports.reduce((s, t) => s + t.timing.api_wait_s, 0), 3);

      const totalTokensObj = {
        prompt_tokens: taskReports.reduce((s, t) => s + t.tokens.prompt_tokens, 0),
        uncached_prompt_tokens: taskReports.reduce((s, t) => s + t.tokens.uncached_prompt_tokens, 0),
        cache_creation_tokens: taskReports.reduce((s, t) => s + t.tokens.cache_creation_tokens, 0),
        cached_tokens: taskReports.reduce((s, t) => s + t.tokens.cached_tokens, 0),
        completion_tokens: taskReports.reduce((s, t) => s + t.tokens.completion_tokens, 0),
        reasoning_tokens: taskReports.reduce((s, t) => s + t.tokens.reasoning_tokens, 0),
        billable_non_cached_tokens: taskReports.reduce((s, t) => s + t.tokens.billable_non_cached_tokens, 0),
        total_tokens: taskReports.reduce((s, t) => s + t.tokens.total_tokens, 0),
      };
      totalTokensObj.cache_hit_pct =
        totalTokensObj.prompt_tokens > 0
          ? round((totalTokensObj.cached_tokens / totalTokensObj.prompt_tokens) * 100, 2)
          : 0;

      const sumCost = taskReports.reduce(
        (acc, t) => (typeof t.tokens.est_cost_usd === "number" ? (acc ?? 0) + t.tokens.est_cost_usd : acc),
        null
      );

      const byModelValues = Array.from(modelAgg.values());
      const byModelTotalTokens = byModelValues.reduce((s, m) => s + (m.total_tokens || 0), 0);
      const shareDenom = byModelTotalTokens > 0 ? byModelTotalTokens : totalTokensObj.total_tokens;
      const byModelArr = byModelValues.map((m) => ({
        ...m,
        api_wait_s: round(m.api_wait_s, 3),
        share_pct:
          shareDenom > 0
            ? Math.min(100, round((m.total_tokens / shareDenom) * 100, 2))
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
      const telemetrySource = telemetrySourceSet.has("hybrid")
        ? "hybrid"
        : telemetrySourceSet.has("proxy") && telemetrySourceSet.has("session_log")
          ? "hybrid"
          : telemetrySourceSet.has("proxy")
            ? "proxy"
            : telemetrySourceSet.has("session_log")
              ? "session_log"
              : telemetrySourceSet.has("agent_json")
                ? "agent_json"
                : "none";

      const branchSlug = opts.branch || sanitizeBranchSlug(st.spec.name);
      const overallWallStats = computeStats(allTrialWalls, 3);

      const report = {
        schema_version: "1.0.0",
        benchmark: {
          id: `${st.slug}-${new Date().toISOString().replace(/[:.]/g, "-")}`,
          suite: manifest.suite,
          suite_version: manifest.version,
          execution_mode: cfg.defaults?.execution_mode || "tui",
          started_at: st.startedAt,
          finished_at: benchFinishedAt,
          duration_s: totalDurationS,
          harness_git_sha: gitHeadSha(REPO_ROOT),
          branch: branchSlug,
          repeats,
          execution_order: interleaved && agentSpecs.length > 1 ? "interleaved" : "sequential",
          interleave_cohort_id: interleaved && agentSpecs.length > 1 ? cohortId : null,
          baseline_agent: baselineAgent,
        },
        agent: {
          name: st.spec.name,
          version: st.spec.footprint.version,
          telemetry_source: telemetrySource,
          ...(opts.customCmd ? { command_template: opts.customCmd } : {}),
          model: {
            primary: modelSpec.id,
            tier: modelSpec.tier || "sonnet",
            effort: effectiveEffort,
            effort_enforced_by_proxy: Boolean((telemetrySource === "proxy" || telemetrySource === "hybrid") && st.proxy && enforceEffortInProxy && upstreamKind === "anthropic" && effectiveEffort !== "off"),
            orchestrator_enabled: st.orchestratorEnabled,
            subagent_model: st.subagentModel,
            subagent_effort: st.subagentEffort,
            subagent_models: uniqueModels(st.subagentModel ? [st.subagentModel, ...opts.subagentModels] : opts.subagentModels),
            provider: providerName,
          },
          footprint: {
            binary_size_mb: st.spec.footprint.binary_size_mb,
            install_files: st.spec.footprint.install_files,
            startup_median_ms: st.spec.footprint.startup_median_ms,
            startup_p95_ms: st.spec.footprint.startup_p95_ms,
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
          billable_tokens_per_quality_point: null,
          timing: {
            total_wall_s: totalWallMedianS,
            total_wall_s_median: totalWallMedianS,
            median_wall_s: overallWallStats.median ?? 0,
            p95_wall_s: round(percentile([...allTrialWalls].sort((a, b) => a - b), 95) ?? 0, 3),
            total_api_wait_s: totalApiWaitS,
            parallel_speedup_x:
              totalWallMedianS > 0 && totalApiWaitS > 0
                ? round(totalApiWaitS / totalWallMedianS, 3)
                : 1,
            tui_first_render_ms: allFirstRenders.length
              ? round(computeStats(allFirstRenders, 1).median, 1)
              : null,
            wall_s_stats: overallWallStats,
          },
          tokens: {
            ...totalTokensObj,
            est_cost_usd: sumCost !== null ? round(sumCost, 6) : null,
            by_model: byModelArr,
          },
          api_requests: {
            count: taskReports.reduce((s, t) => s + t.api_requests.count, 0),
            errors: taskReports.reduce((s, t) => s + t.api_requests.errors, 0),
            median_latency_ms: sortedLat.length ? round(computeStats(sortedLat, 1).median, 1) : null,
            p95_latency_ms: sortedLat.length ? round(percentile(sortedLat, 95), 1) : null,
            median_ttft_ms: sortedTtft.length ? round(computeStats(sortedTtft, 1).median, 1) : null,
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

      const yamlPath = path.join(st.outDir, "benchmark.yaml");
      fs.writeFileSync(
        yamlPath,
        stringifyYaml(report, "Clust Benchmark Report (validated against schemas/benchmark-report.schema.json)"),
        "utf8"
      );
      const audit = auditSubmission({
        dir: st.outDir,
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
      fs.writeFileSync(path.join(st.outDir, "REPORT.md"), buildReportMarkdown(report), "utf8");
      console.log(`[bench] Wrote ${yamlPath}`);

      if (opts.publish) {
        const pub = publishRunBranch({
          repoDir: REPO_ROOT,
          runDir: st.outDir,
          branchName: branchSlug,
          push: opts.push,
        });
        console.log(`[bench] Published branch ${pub.branch} (${pub.commit}) pushed=${pub.pushed}`);
      }
    }
  } finally {
    for (const st of agentStates.values()) {
      if (st.proxy) await st.proxy.stop();
    }
    fs.rmSync(runTmp, { recursive: true, force: true });
  }
}

async function cmdRun(args) {
  const opts = {
    configPath: DEFAULT_CONFIG_PATH,
    agents: null,
    agent: null,
    provider: null,
    upstream: null,
    apiKeyEnv: null,
    model: null,
    models: null,
    effort: null,
    orchestratorEnabled: null,
    subagentModel: null,
    subagentEffort: null,
    repeats: null,
    interleaved: null,
    enforceEffort: null,
    forceProxy: false,
    noProxy: false,
    allowNonDefaultProvider: false,
    baselineAgent: null,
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
    else if (a === "--agents") opts.agents = args[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--agent") opts.agent = args[++i];
    else if (a === "--provider") opts.provider = args[++i];
    else if (a === "--upstream") opts.upstream = args[++i];
    else if (a === "--api-key-env") opts.apiKeyEnv = args[++i];
    else if (a === "--model") opts.model = args[++i];
    else if (a === "--models") opts.models = args[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--effort") opts.effort = args[++i];
    else if (a === "--subagent-model") opts.subagentModel = args[++i];
    else if (a === "--subagent-effort") opts.subagentEffort = args[++i];
    else if (a === "--no-orchestrator") opts.orchestratorEnabled = false;
    else if (a === "--repeats") opts.repeats = Number(args[++i]);
    else if (a === "--interleaved") opts.interleaved = true;
    else if (a === "--no-interleaved") opts.interleaved = false;
    else if (a === "--enforce-effort") opts.enforceEffort = true;
    else if (a === "--no-enforce-effort") opts.enforceEffort = false;
    else if (a === "--force-proxy") opts.forceProxy = true;
    else if (a === "--no-proxy") opts.noProxy = true;
    else if (a === "--allow-non-default-provider") opts.allowNonDefaultProvider = true;
    else if (a === "--baseline") opts.baselineAgent = args[++i];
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

  // Gateway mode (non-anthropic upstream): the proxy is mandatory and must hold a real key.
  const gwProviderName = opts.provider || cfgProvider;
  const gwUpstream = opts.upstream || cfg.provider?.upstream || "";
  if (inferUpstreamKind(gwProviderName, gwUpstream) !== "anthropic") {
    if (opts.noProxy) {
      throw new Error("Modo gateway (provider não-anthropic) exige o proxy: remova --no-proxy.");
    }
    let host = "";
    try {
      host = new URL(gwUpstream).hostname;
    } catch {
      // Invalid upstream URL is reported by the proxy when it starts
    }
    const gwKeyEnv = opts.apiKeyEnv ?? cfg.provider?.api_key_env ?? "";
    if (!LOCAL_HOST_RE.test(host)) {
      if (!gwKeyEnv) {
        throw new Error(`Provider "${gwProviderName}" (${gwUpstream}) precisa de provider.api_key_env ou --api-key-env.`);
      }
      if (!process.env[gwKeyEnv]) {
        throw new Error(`Variável de ambiente ${gwKeyEnv} vazia. Exporte a chave antes de rodar (ex.: export ${gwKeyEnv}=...).`);
      }
    }
  }

  const agentList = opts.agents?.length ? opts.agents : [opts.agent || "clust"];
  const defaultPrimary = cfg.orchestration?.primary_model || DEFAULT_MODEL;
  const defaultEffort = cfg.orchestration?.primary_effort || cfg.defaults?.effort || "medium";
  let selectedModels;
  if (opts.model) {
    selectedModels = [{ id: opts.model, tier: null, effort: opts.effort || defaultEffort }];
  } else if (opts.models && opts.models.length > 0) {
    selectedModels = opts.models.map((id) => ({ id, tier: null, effort: opts.effort || defaultEffort }));
  } else {
    selectedModels = [{ id: defaultPrimary, tier: "sonnet", effort: opts.effort || defaultEffort }];
  }

  if (opts.branch && agentList.length > 1) {
    throw new Error("--branch can only be used for a single-agent run.");
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "tasks", "manifest.json"), "utf8"));
  const selectedTasks = opts.tasks
    ? manifest.tasks.filter((t) => opts.tasks.has(t.id))
    : manifest.tasks;
  if (selectedTasks.length === 0) {
    throw new Error("No matching tasks selected");
  }

  const agentSpecs = agentList.map((name) => {
    const adapter = resolveAdapter(name, agentList.length === 1 ? opts.customCmd : null);
    const binPath = adapter.resolveBin(agentList.length === 1 ? opts.binPath : null);
    if (!binPath) {
      throw new Error(`Executable for agent "${name}" not found on PATH`);
    }
    return {
      name,
      adapter,
      binPath,
      footprint: measureFootprint(binPath),
    };
  });

  const pricesMap = loadPrices(cfg, opts.prices);
  const baseOutDir = path.resolve(opts.outDir || path.join(REPO_ROOT, ".tmp", "runs"));

  for (const modelSpec of selectedModels) {
    await runCohortForModel({
      opts: {
        ...opts,
        baseOutDir,
        singleModelOutDir: selectedModels.length === 1 && agentSpecs.length === 1 ? opts.outDir : null,
      },
      cfg,
      modelSpec,
      agentSpecs,
      selectedTasks,
      manifest,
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
  let baseline = "clust";
  let sortBy = "score";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dir") inputDir = args[++i];
    else if (args[i] === "--out-md") outMd = args[++i];
    else if (args[i] === "--out-yaml") outYaml = args[++i];
    else if (args[i] === "--baseline") baseline = args[++i];
    else if (args[i] === "--sort-by") sortBy = args[++i];
  }
  const res = generateLeaderboard({ repoDir: REPO_ROOT, inputDir, outMd, outYaml, baseline, sortBy });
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
  run         --agents <a,b,c> [--model nvidia/nemotron-3-ultra-550b-a55b] [--subagent-model <id>] [--provider openai|anthropic|ollama] [--upstream <url>] [--api-key-env NVIDIA_API_KEY] [--allow-non-default-provider] [--effort medium] [--repeats 3] [--interleaved] [--publish] [--push]
  publish     --run-dir <dir> [--branch <agent/...>] [--push]
  leaderboard [--dir <dir>] [--baseline clust] [--sort-by score|cost|billable_tokens|time] [--out-md LEADERBOARD.md] [--out-yaml leaderboard.yaml]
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
