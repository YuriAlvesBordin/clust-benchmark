/**
 * Pluggable agent adapters for running Clust and competing CLI coding agents
 * under a configurable single-provider Anthropic standard (default: Claude Sonnet
 * and Claude Haiku at `medium` effort).
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export function isWindowsScript(binPath) {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(String(binPath || ""));
}

export function pickWindowsExecutable(candidates) {
  const rank = (p) => {
    const ext = path.extname(p).toLowerCase();
    if (ext === ".exe") return 0;
    if (ext === ".cmd") return 1;
    if (ext === ".bat") return 2;
    if (ext === ".com") return 3;
    return 4;
  };
  const existing = candidates.filter((p) => p && fs.existsSync(p));
  if (existing.length === 0) return null;
  existing.sort((a, b) => rank(a) - rank(b));
  return existing[0];
}

export function resolveExecutable(name) {
  if (!name) return null;
  if (fs.existsSync(name) && fs.statSync(name).isFile()) return path.resolve(name);
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  const r = spawnSync(cmd, [name], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (r.status === 0 && r.stdout) {
    const matches = r.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (process.platform === "win32") {
      return pickWindowsExecutable(matches);
    }
    const first = matches.find((p) => fs.existsSync(p));
    if (first) return first;
  }
  return null;
}

export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function measureFootprint(binPath, versionArgs = ["--version"]) {
  if (!binPath || !fs.existsSync(binPath)) {
    return {
      binary_size_mb: null,
      install_files: null,
      startup_median_ms: null,
      startup_p95_ms: null,
      version: "unknown",
    };
  }
  const sizeMb = Math.round((fs.statSync(binPath).size / (1024 * 1024)) * 100) / 100;
  const times = [];
  let version = "unknown";
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const r = spawnSync(binPath, versionArgs, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15000,
      shell: isWindowsScript(binPath),
    });
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    times.push(ms);
    if (i === 0) {
      const out = ((r.stdout || "") + "\n" + (r.stderr || "")).trim();
      const firstLine = out.split(/\r?\n/).find((ln) => ln.trim().length > 0);
      if (firstLine) version = firstLine.trim().slice(0, 120);
    }
  }
  const sorted = [...times].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return {
    binary_size_mb: sizeMb,
    install_files: 1,
    startup_median_ms: median,
    startup_p95_ms: percentile(sorted, 95),
    version,
  };
}

function buildTokenBreakdown({ input = 0, cacheCreate = 0, cacheRead = 0, output = 0, thinking = 0 }) {
  const promptTokens = input + cacheCreate + cacheRead;
  const uncachedPrompt = input + cacheCreate;
  return {
    prompt_tokens: promptTokens,
    uncached_prompt_tokens: uncachedPrompt,
    cache_creation_tokens: cacheCreate,
    cached_tokens: cacheRead,
    completion_tokens: output,
    reasoning_tokens: thinking,
    billable_non_cached_tokens: uncachedPrompt + output,
    total_tokens: promptTokens + output,
  };
}

class BaseAdapter {
  constructor(name, binaryHint) {
    this.name = name;
    this.binaryHint = binaryHint;
    this.supportsOrchestrator = true;
  }

  resolveBin(explicitBin) {
    return resolveExecutable(explicitBin || this.binaryHint);
  }

  prepareAgent(_ctx) {
    return { ...process.env };
  }

  buildInvocation({ binPath, prompt, ctx }) {
    throw new Error(`buildInvocation not implemented for ${this.name}`);
  }

  parseOutput(_stdout, _stderr) {
    return {};
  }
}

export class ClustAdapter extends BaseAdapter {
  constructor() {
    super("clust", "clust");
  }

  prepareAgent(ctx) {
    const env = { ...process.env };
    const hasApiKey = Boolean(ctx.apiKeyEnv && process.env[ctx.apiKeyEnv]);
    const isAnthropic = ctx.provider === "anthropic" || ctx.upstreamKind === "anthropic";

    if (isAnthropic && !hasApiKey) {
      if (ctx.proxyUrl && ctx.forceProxy) env.ANTHROPIC_BASE_URL = ctx.proxyUrl;
      return env;
    }

    if (!ctx.proxyUrl && !hasApiKey) {
      return env;
    }

    const binPath = this.resolveBin(ctx.binPath);
    if (!binPath) throw new Error("clust binary not found");

    const clustHome = path.join(ctx.runTmp, "clust_home");
    fs.rmSync(clustHome, { recursive: true, force: true });
    fs.mkdirSync(clustHome, { recursive: true });
    env.CLUST_HOME = clustHome;

    if (isAnthropic) {
      const apiBase = ctx.proxyUrl || ctx.upstreamUrl || "https://api.anthropic.com";
      env.ANTHROPIC_BASE_URL = apiBase;
      if (hasApiKey) env.ANTHROPIC_API_KEY = process.env[ctx.apiKeyEnv];
      spawnSync(binPath, ["config", "model.api_base", apiBase], { env, stdio: "pipe" });
      spawnSync(binPath, ["config", "model.default", ctx.model], { env, stdio: "pipe" });
    } else {
      const base = ctx.proxyUrl || ctx.upstreamUrl;
      spawnSync(
        binPath,
        ["provider", "add", "bench", base, "--key-env", ctx.apiKeyEnv, "--no-discover"],
        { env, stdio: "pipe" }
      );
      const models = [ctx.model, ...(ctx.subagentModels || [])].filter(Boolean);
      for (const m of [...new Set(models)]) {
        spawnSync(binPath, ["model", "add", `bench:${m}`, "--free", "--tool-calls", "native"], {
          env,
          stdio: "pipe",
        });
      }
      spawnSync(binPath, ["config", "model.default", `bench:${ctx.model}`], { env, stdio: "pipe" });
    }

    spawnSync(binPath, ["config", "routing.share", "false"], { env, stdio: "pipe" });
    spawnSync(
      binPath,
      ["config", "routing.orchestrator", ctx.orchestratorEnabled === false ? "false" : "true"],
      { env, stdio: "pipe" }
    );
    if (ctx.subagentModel) {
      spawnSync(binPath, ["config", "routing.default_subagent_model", ctx.subagentModel], {
        env,
        stdio: "pipe",
      });
    }
    spawnSync(binPath, ["config", "routing.smart", "true"], { env, stdio: "pipe" });
    return env;
  }

  buildInvocation({ binPath, prompt, ctx }) {
    const isAnthropic = ctx.provider === "anthropic" || ctx.upstreamKind === "anthropic";
    const effectiveModel =
      !isAnthropic && (ctx.proxyUrl || (ctx.apiKeyEnv && process.env[ctx.apiKeyEnv]))
        ? `bench:${ctx.model}`
        : ctx.model;
    return {
      cmd: binPath,
      args: ["-m", effectiveModel, "--output-format", "json", "--yes", "-p"],
      stdin: prompt,
    };
  }

  parseOutput(stdout) {
    const lines = (stdout || "").split(/\r?\n/).reverse();
    for (const raw of lines) {
      const ln = raw.trim();
      if (!ln.startsWith("{")) continue;
      try {
        const data = JSON.parse(ln);
        const u = data.total_usage || data.usage || {};
        const tokens = buildTokenBreakdown({
          input: Number(u.input_tokens || 0),
          cacheCreate: Number(u.cache_creation_input_tokens || 0),
          cacheRead: Number(u.cache_read_input_tokens || 0),
          output: Number(u.output_tokens || 0),
          thinking: Number(u.output_tokens_details?.thinking_tokens || 0),
        });
        const byModel = [];
        const mainTok = buildTokenBreakdown({
          input: Number((data.usage || u).input_tokens || 0),
          cacheCreate: Number((data.usage || u).cache_creation_input_tokens || 0),
          cacheRead: Number((data.usage || u).cache_read_input_tokens || 0),
          output: Number((data.usage || u).output_tokens || 0),
          thinking: Number((data.usage || u).output_tokens_details?.thinking_tokens || 0),
        });
        if (data.model) {
          byModel.push({
            model: data.model,
            requests: typeof data.num_turns === "number" ? data.num_turns : 1,
            ...mainTok,
            est_cost_usd: typeof data.main_cost_usd === "number" ? data.main_cost_usd : null,
          });
        }
        for (const [subModel, su] of Object.entries(data.subagent_usage || {})) {
          if (!su || typeof su !== "object") continue;
          const st = buildTokenBreakdown({
            input: Number(su.input_tokens || 0),
            cacheCreate: Number(su.cache_creation_input_tokens || 0),
            cacheRead: Number(su.cache_read_input_tokens || 0),
            output: Number(su.output_tokens || 0),
            thinking: Number(su.output_tokens_details?.thinking_tokens || 0),
          });
          byModel.push({
            model: subModel,
            requests: Number(su.requests || 1),
            ...st,
            est_cost_usd: typeof su.cost_usd === "number" ? su.cost_usd : null,
          });
        }

        return {
          model: data.model || null,
          turns: typeof data.num_turns === "number" ? data.num_turns : null,
          tool_calls_count: typeof data.tool_calls === "number" ? data.tool_calls : null,
          cost_usd: typeof data.cost_usd === "number" ? data.cost_usd : null,
          subagent_usage: data.subagent_usage || {},
          by_model: byModel,
          tokens,
        };
      } catch {
        // Continue scanning lines
      }
    }
    return {};
  }
}

export class ClaudeCodeAdapter extends BaseAdapter {
  constructor() {
    super("claude-code", "claude");
  }

  prepareAgent(ctx) {
    const env = { ...process.env };
    const hasApiKey = Boolean(ctx.apiKeyEnv && process.env[ctx.apiKeyEnv]);
    // Only route through local HTTP proxy when API key is used (or forced),
    // because claude.ai OAuth rejects local plain-HTTP ANTHROPIC_BASE_URL.
    if (ctx.proxyUrl && (hasApiKey || ctx.forceProxy)) {
      env.ANTHROPIC_BASE_URL = ctx.proxyUrl;
    }
    if (hasApiKey) {
      env.ANTHROPIC_API_KEY = process.env[ctx.apiKeyEnv];
    }
    if (ctx.subagentModel) {
      env.CLAUDE_CODE_SUBAGENT_MODEL = ctx.subagentModel;
      env.ANTHROPIC_DEFAULT_SONNET_MODEL = ctx.model;
      env.ANTHROPIC_DEFAULT_HAIKU_MODEL = ctx.subagentModel;
    }
    return env;
  }

  buildInvocation({ binPath, prompt, ctx }) {
    const args = [
      "-p",
      "--model",
      ctx.model,
      "--output-format",
      "json",
      "--no-session-persistence",
      "--permission-mode",
      "bypassPermissions",
      "--allowedTools",
      "Bash,Read,Edit,Write,Glob,Grep",
    ];
    if (ctx.effort && ctx.effort !== "off" && ctx.effort !== "default") {
      args.push("--effort", ctx.effort);
    }
    return {
      cmd: binPath,
      args,
      stdin: prompt,
    };
  }

  parseOutput(stdout) {
    const lines = (stdout || "").split(/\r?\n/).reverse();
    for (const raw of lines) {
      const ln = raw.trim();
      if (!ln.startsWith("{")) continue;
      try {
        const data = JSON.parse(ln);
        const u = data.usage || {};
        const tokens = buildTokenBreakdown({
          input: Number(u.input_tokens || 0),
          cacheCreate: Number(u.cache_creation_input_tokens || 0),
          cacheRead: Number(u.cache_read_input_tokens || 0),
          output: Number(u.output_tokens || 0),
          thinking: Number(u.output_tokens_details?.thinking_tokens || 0),
        });
        const modelUsageKeys = Object.keys(data.modelUsage || {});
        const canonicalModel =
          data.modelUsage?.[modelUsageKeys[0]]?.canonicalModel || modelUsageKeys[0] || null;

        const byModel = [];
        for (const [key, mu] of Object.entries(data.modelUsage || {})) {
          if (!mu || typeof mu !== "object") continue;
          const mTok = buildTokenBreakdown({
            input: Number(mu.inputTokens || 0),
            cacheCreate: Number(mu.cacheCreationInputTokens || 0),
            cacheRead: Number(mu.cacheReadInputTokens || 0),
            output: Number(mu.outputTokens || 0),
            thinking: Number(mu.thinkingTokens || 0),
          });
          byModel.push({
            model: mu.canonicalModel || key,
            requests: 1,
            ...mTok,
            est_cost_usd: typeof mu.costUSD === "number" ? mu.costUSD : null,
          });
        }

        return {
          model: canonicalModel,
          turns: typeof data.num_turns === "number" ? data.num_turns : null,
          cost_usd: typeof data.total_cost_usd === "number" ? data.total_cost_usd : null,
          api_wait_s:
            typeof data.duration_api_ms === "number"
              ? Math.round((data.duration_api_ms / 1000) * 1000) / 1000
              : null,
          ttft_ms: typeof data.ttft_ms === "number" ? data.ttft_ms : null,
          by_model: byModel,
          tokens,
        };
      } catch {
        // Continue
      }
    }
    return {};
  }
}

export class HermesAdapter extends BaseAdapter {
  constructor() {
    super("hermes", "hermes");
  }

  prepareAgent(ctx) {
    const env = { ...process.env };
    const hasApiKey = Boolean(ctx.apiKeyEnv && process.env[ctx.apiKeyEnv]);
    if (ctx.proxyUrl && (hasApiKey || ctx.forceProxy)) {
      env.ANTHROPIC_BASE_URL = ctx.proxyUrl;
    }
    if (hasApiKey) {
      env.ANTHROPIC_API_KEY = process.env[ctx.apiKeyEnv];
    }
    if (ctx.subagentModel) {
      env.CLAUDE_CODE_SUBAGENT_MODEL = ctx.subagentModel;
      env.ANTHROPIC_DEFAULT_SONNET_MODEL = ctx.model;
      env.ANTHROPIC_DEFAULT_HAIKU_MODEL = ctx.subagentModel;
    }
    return env;
  }

  buildInvocation({ binPath, prompt, ws, ctx }) {
    const args = [
      "chat",
      "--query-file",
      "-",
      "--oneshot",
      "--quiet",
      "--format",
      "stream-json",
      "--model",
      ctx.model,
      "--provider",
      ctx.provider || "anthropic",
      "--yolo",
      "--safe-mode",
      "--in",
      ws,
    ];
    if (ctx.effort && ctx.effort !== "off" && ctx.effort !== "default") {
      args.push("--reasoning", ctx.effort);
    }
    return {
      cmd: binPath,
      args,
      stdin: prompt,
    };
  }

  parseOutput(stdout) {
    let input = 0;
    let cacheRead = 0;
    let cacheCreate = 0;
    let output = 0;
    let turns = 0;
    let costUsd = null;
    for (const raw of (stdout || "").split(/\r?\n/)) {
      const ln = raw.trim();
      if (!ln.startsWith("{")) continue;
      try {
        const ev = JSON.parse(ln);
        const u = ev.usage || ev.session_usage;
        if (u && typeof u === "object") {
          input = Math.max(input, Number(u.input_tokens ?? u.prompt_tokens ?? 0));
          cacheRead = Math.max(cacheRead, Number(u.cache_read_input_tokens ?? u.cached_tokens ?? 0));
          cacheCreate = Math.max(cacheCreate, Number(u.cache_creation_input_tokens ?? 0));
          output = Math.max(output, Number(u.output_tokens ?? u.completion_tokens ?? 0));
        }
        if (typeof ev.turns === "number") turns = Math.max(turns, ev.turns);
        if (typeof ev.cost_usd === "number") costUsd = ev.cost_usd;
      } catch {
        // Ignore non-JSON lines
      }
    }
    if (input + cacheRead + cacheCreate + output === 0) return {};
    return {
      turns: turns || null,
      cost_usd: costUsd,
      tokens: buildTokenBreakdown({ input, cacheCreate, cacheRead, output }),
    };
  }
}

export class ClineAdapter extends BaseAdapter {
  constructor() {
    super("cline", "cline");
  }

  prepareAgent(ctx) {
    const env = { ...process.env };
    const hasApiKey = Boolean(ctx.apiKeyEnv && process.env[ctx.apiKeyEnv]);
    if (ctx.proxyUrl && (hasApiKey || ctx.forceProxy)) {
      env.ANTHROPIC_BASE_URL = ctx.proxyUrl;
    }
    if (hasApiKey) {
      env.ANTHROPIC_API_KEY = process.env[ctx.apiKeyEnv];
    }
    env.CLINE_API_PROVIDER = ctx.provider || "anthropic";
    return env;
  }

  buildInvocation({ binPath, prompt, ws, ctx }) {
    const args = ["-y", "--json", "-P", ctx.provider || "anthropic", "-m", ctx.model];
    if (ctx.effort && ctx.effort !== "off" && ctx.effort !== "default") {
      args.push("--thinking", ctx.effort);
    }
    if (ws) args.push("-c", ws);
    args.push(prompt);
    return {
      cmd: binPath,
      args,
      stdin: null,
    };
  }

  parseOutput(stdout) {
    const lines = (stdout || "").split(/\r?\n/).reverse();
    for (const raw of lines) {
      const ln = raw.trim();
      if (!ln.startsWith("{")) continue;
      try {
        const data = JSON.parse(ln);
        const u = data.usage || data.tokens;
        if (!u) continue;
        return {
          cost_usd: typeof data.cost_usd === "number" ? data.cost_usd : null,
          tokens: buildTokenBreakdown({
            input: Number(u.input_tokens ?? u.prompt_tokens ?? 0),
            cacheCreate: Number(u.cache_creation_input_tokens ?? 0),
            cacheRead: Number(u.cache_read_input_tokens ?? u.cached_tokens ?? 0),
            output: Number(u.output_tokens ?? u.completion_tokens ?? 0),
          }),
        };
      } catch {
        // Continue
      }
    }
    return {};
  }
}

/**
 * Google Antigravity CLI (`agy`). Headless mode: `agy -p "<prompt>"`.
 * AGY uses Sonnet only (no Haiku subagent model), mapping `claude-sonnet-5-5`
 * + effort `medium` -> `claude-sonnet-5-5-medium` as listed by `agy models`.
 * Permission flags can be overridden via AGY_BENCH_PERMISSION_FLAGS.
 */
export class AntigravityAdapter extends BaseAdapter {
  constructor() {
    super("antigravity", "agy");
    this.supportsOrchestrator = false;
  }

  prepareAgent(_ctx) {
    return { ...process.env };
  }

  buildInvocation({ binPath, prompt, ctx }) {
    const permissionFlags = (process.env.AGY_BENCH_PERMISSION_FLAGS || "--dangerously-skip-permissions")
      .split(/\s+/)
      .filter(Boolean);
    const effort = ctx.effort && ctx.effort !== "off" && ctx.effort !== "default" ? ctx.effort : null;
    let modelId = ctx.model;
    if (
      modelId &&
      effort &&
      ["low", "medium", "high"].includes(effort) &&
      !/-(low|medium|high|xhigh)$/i.test(modelId)
    ) {
      modelId = `${modelId}-${effort}`;
    }
    const args = ["-p", prompt, "--model", modelId, "--output-format", "json"];
    if (effort) args.push("--effort", effort);
    args.push(...permissionFlags);
    return {
      cmd: binPath,
      args,
      stdin: null,
    };
  }

  parseOutput(stdout) {
    const lines = (stdout || "").split(/\r?\n/).reverse();
    for (const raw of lines) {
      const ln = raw.trim();
      if (!ln.startsWith("{")) continue;
      try {
        const data = JSON.parse(ln);
        const u = data.usage || data.tokens || data.stats?.tokens;
        if (!u) continue;
        const input = Number(u.input_tokens ?? u.prompt_tokens ?? u.input ?? 0);
        const cacheRead = Number(u.cache_read_input_tokens ?? u.cached_tokens ?? u.cached ?? 0);
        const output = Number(u.output_tokens ?? u.completion_tokens ?? u.output ?? 0);
        if (input + cacheRead + output === 0) continue;
        return {
          tokens: buildTokenBreakdown({
            input,
            cacheCreate: Number(u.cache_creation_input_tokens ?? 0),
            cacheRead,
            output,
          }),
        };
      } catch {
        // Continue
      }
    }
    return {};
  }
}

export class CodexAdapter extends BaseAdapter {
  constructor() {
    super("codex", "codex");
  }

  prepareAgent(ctx) {
    const env = { ...process.env };
    if (ctx.proxyUrl) {
      env.OPENAI_BASE_URL = ctx.proxyUrl;
      env.ANTHROPIC_BASE_URL = ctx.proxyUrl;
    }
    if (ctx.apiKeyEnv && process.env[ctx.apiKeyEnv]) {
      env.OPENAI_API_KEY = process.env[ctx.apiKeyEnv];
      env.ANTHROPIC_API_KEY = process.env[ctx.apiKeyEnv];
    }
    return env;
  }

  buildInvocation({ binPath, prompt, ctx }) {
    const args = ["exec", "--model", ctx.model, "--skip-git-repo-check", "--full-auto", "--json"];
    if (ctx.effort && ctx.effort !== "off" && ctx.effort !== "default") {
      args.push("-c", `model_reasoning_effort="${ctx.effort}"`);
    }
    args.push("-");
    return {
      cmd: binPath,
      args,
      stdin: prompt,
    };
  }
}

export class OpenCodeAdapter extends BaseAdapter {
  constructor() {
    super("opencode", "opencode");
  }

  prepareAgent(ctx) {
    const env = { ...process.env };
    const isAnthropic = ctx.provider === "anthropic" || ctx.upstreamKind === "anthropic";
    const baseURL = ctx.proxyUrl || ctx.upstreamUrl || (isAnthropic ? "https://api.anthropic.com" : "");
    if (!baseURL) return env;
    const cfgDir = path.join(ctx.runTmp, "opencode_cfg");
    fs.mkdirSync(cfgDir, { recursive: true });
    const cfgFile = path.join(cfgDir, "opencode.json");
    const cfg = {
      $schema: "https://opencode.ai/config.json",
      provider: {
        bench: {
          npm: isAnthropic ? "@ai-sdk/anthropic" : "@ai-sdk/openai-compatible",
          name: "bench",
          options: { baseURL, apiKey: `{env:${ctx.apiKeyEnv}}` },
          models: {
            [ctx.model]: { name: ctx.model },
            ...(ctx.subagentModel ? { [ctx.subagentModel]: { name: ctx.subagentModel } } : {}),
          },
        },
      },
    };
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2), "utf8");
    env.OPENCODE_CONFIG = cfgFile;
    return env;
  }

  buildInvocation({ binPath, prompt, ctx }) {
    const isAnthropic = ctx.provider === "anthropic" || ctx.upstreamKind === "anthropic";
    const modelArg = ctx.proxyUrl || ctx.upstreamUrl || isAnthropic ? `bench/${ctx.model}` : ctx.model;
    const args = ["run", "-m", modelArg, "--format", "json", "--auto"];
    if (ctx.effort && ctx.effort !== "off" && ctx.effort !== "default") {
      args.push("--variant", ctx.effort);
    }
    args.push(prompt);
    return { cmd: binPath, args, stdin: null };
  }
}

export class AiderAdapter extends BaseAdapter {
  constructor() {
    super("aider", "aider");
  }

  prepareAgent(ctx) {
    const env = { ...process.env };
    const isAnthropic = ctx.provider === "anthropic" || ctx.upstreamKind === "anthropic";
    if (isAnthropic) {
      if (ctx.proxyUrl) env.ANTHROPIC_API_BASE = ctx.proxyUrl;
      if (ctx.apiKeyEnv && process.env[ctx.apiKeyEnv]) {
        env.ANTHROPIC_API_KEY = process.env[ctx.apiKeyEnv];
      }
    } else {
      if (ctx.proxyUrl) env.OPENAI_API_BASE = ctx.proxyUrl;
      if (ctx.apiKeyEnv && process.env[ctx.apiKeyEnv]) {
        env.OPENAI_API_KEY = process.env[ctx.apiKeyEnv];
      }
    }
    return env;
  }

  buildInvocation({ binPath, prompt, ctx }) {
    const isAnthropic = ctx.provider === "anthropic" || ctx.upstreamKind === "anthropic";
    const modelPrefix = isAnthropic ? "anthropic" : "openai";
    const args = [
      "--model",
      ctx.model.includes("/") ? ctx.model : `${modelPrefix}/${ctx.model}`,
      "--yes-always",
      "--no-git",
      "--no-check-update",
      "--no-analytics",
      "--no-show-model-warnings",
    ];
    if (ctx.subagentModel) {
      args.push(
        "--weak-model",
        ctx.subagentModel.includes("/") ? ctx.subagentModel : `${modelPrefix}/${ctx.subagentModel}`
      );
    }
    if (ctx.effort && ctx.effort !== "off" && ctx.effort !== "default") {
      args.push("--reasoning-effort", ctx.effort);
    }
    if (ctx.runTmp && fs.existsSync(ctx.runTmp)) {
      const msgFile = path.join(ctx.runTmp, "aider_prompt.md");
      fs.writeFileSync(msgFile, prompt, "utf8");
      args.push("--message-file", msgFile);
    } else {
      args.push("--message", prompt);
    }
    return {
      cmd: binPath,
      args,
      stdin: null,
    };
  }
}

export class GooseAdapter extends BaseAdapter {
  constructor() {
    super("goose", "goose");
  }

  prepareAgent(ctx) {
    const env = { ...process.env };
    const isAnthropic = ctx.provider === "anthropic" || ctx.upstreamKind === "anthropic";
    if (isAnthropic) {
      env.GOOSE_PROVIDER = "anthropic";
      if (ctx.proxyUrl) env.ANTHROPIC_HOST = ctx.proxyUrl;
      if (ctx.apiKeyEnv && process.env[ctx.apiKeyEnv]) {
        env.ANTHROPIC_API_KEY = process.env[ctx.apiKeyEnv];
      }
    } else {
      env.GOOSE_PROVIDER = "openai";
      if (ctx.proxyUrl) env.OPENAI_HOST = ctx.proxyUrl;
      if (ctx.apiKeyEnv && process.env[ctx.apiKeyEnv]) {
        env.OPENAI_API_KEY = process.env[ctx.apiKeyEnv];
      }
    }
    env.GOOSE_MODEL = ctx.model;
    env.GOOSE_DISABLE_KEYRING = "1";
    return env;
  }

  buildInvocation({ binPath, prompt }) {
    return { cmd: binPath, args: ["run", "-i", "-", "--no-session", "--stats"], stdin: prompt };
  }
}

export class CustomAdapter extends BaseAdapter {
  constructor(name, template) {
    const tokens = splitShellTemplate(template);
    if (tokens.length === 0) throw new Error(`Empty custom command template for ${name}`);
    super(name, tokens[0]);
    this.tokens = tokens;
    this.template = template;
  }

  prepareAgent(ctx) {
    const env = { ...process.env };
    if (ctx.proxyUrl) {
      env.OPENAI_BASE_URL = ctx.proxyUrl;
      env.OPENAI_API_BASE = ctx.proxyUrl;
      env.ANTHROPIC_BASE_URL = ctx.proxyUrl;
    }
    if (ctx.apiKeyEnv && process.env[ctx.apiKeyEnv]) {
      env.OPENAI_API_KEY = env.OPENAI_API_KEY || process.env[ctx.apiKeyEnv];
      env.ANTHROPIC_API_KEY = env.ANTHROPIC_API_KEY || process.env[ctx.apiKeyEnv];
    }
    return env;
  }

  buildInvocation({ binPath, prompt, ws, ctx }) {
    const args = this.tokens.slice(1).map((tok) =>
      tok
        .replaceAll("{prompt}", prompt)
        .replaceAll("{model}", ctx.model)
        .replaceAll("{subagent_model}", ctx.subagentModel || "")
        .replaceAll("{effort}", ctx.effort || "medium")
        .replaceAll("{provider}", ctx.provider || "anthropic")
        .replaceAll("{proxy_url}", ctx.proxyUrl || "")
        .replaceAll("{workspace}", ws)
    );
    const usesPromptPlaceholder = this.tokens.some((t) => t.includes("{prompt}"));
    return { cmd: binPath, args, stdin: usesPromptPlaceholder ? null : prompt };
  }
}

function splitShellTemplate(input) {
  const out = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        out.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

export const BUILTIN_ADAPTERS = {
  clust: () => new ClustAdapter(),
  "claude-code": () => new ClaudeCodeAdapter(),
  cline: () => new ClineAdapter(),
  antigravity: () => new AntigravityAdapter(),
  agy: () => new AntigravityAdapter(),
  hermes: () => new HermesAdapter(),
  codex: () => new CodexAdapter(),
  opencode: () => new OpenCodeAdapter(),
  aider: () => new AiderAdapter(),
  goose: () => new GooseAdapter(),
};

export function resolveAdapter(agentName, customTemplate = null) {
  if (customTemplate) {
    return new CustomAdapter(agentName, customTemplate);
  }
  const factory = BUILTIN_ADAPTERS[agentName];
  if (!factory) {
    throw new Error(
      `Unknown agent "${agentName}". Built-ins: ${Object.keys(BUILTIN_ADAPTERS).join(", ")} (or pass --custom-cmd)`
    );
  }
  return factory();
}
