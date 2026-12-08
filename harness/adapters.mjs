/**
 * Pluggable agent adapters for running Clust and competing CLI coding agents
 * strictly in their real interactive TUI mode over ConPTY/PTY under a configurable
 * single-provider standard (default: NVIDIA NIM, `nvidia/nemotron-3-ultra-550b-a55b`
 * as orchestrator and subagent, at `medium` effort).
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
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

/**
 * Gateway mode: the upstream is not Anthropic, so agents talk to the local proxy
 * with a fake key and the proxy injects the real one. The real key never reaches the agent env.
 */
export function isGatewayMode(ctx) {
  return ctx.upstreamKind !== "anthropic";
}

export const GATEWAY_FAKE_KEY = "bench-local";

function scrubRealKey(env, ctx) {
  if (ctx.apiKeyEnv) delete env[ctx.apiKeyEnv];
  return env;
}

/** Anthropic-speaking agents (claude-code, hermes) in gateway mode. */
function anthropicGatewayEnv(env, ctx, { fakeApiKeyVar = false } = {}) {
  if (!ctx.proxyUrl) throw new Error("Gateway mode (non-anthropic upstream) requires the telemetry proxy; remove --no-proxy.");
  scrubRealKey(env, ctx);
  const sub = ctx.subagentModel || ctx.model;
  env.ANTHROPIC_BASE_URL = ctx.proxyUrl;
  env.ANTHROPIC_AUTH_TOKEN = GATEWAY_FAKE_KEY;
  // Gateway runs may wait a long time on retried upstream calls: no client-side API timeout.
  env.API_TIMEOUT_MS = "86400000";
  if (fakeApiKeyVar) env.ANTHROPIC_API_KEY = GATEWAY_FAKE_KEY;
  else delete env.ANTHROPIC_API_KEY;
  env.ANTHROPIC_MODEL = ctx.model;
  env.ANTHROPIC_DEFAULT_OPUS_MODEL = ctx.model;
  env.ANTHROPIC_DEFAULT_SONNET_MODEL = ctx.model;
  env.ANTHROPIC_DEFAULT_HAIKU_MODEL = sub;
  env.CLAUDE_CODE_SUBAGENT_MODEL = sub;
  return env;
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

  collectTelemetry({ stdout, stderr }) {
    return this.parseOutput(stdout, stderr);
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
    ctx.clustHome = clustHome;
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
      // Gateway: OpenAI-compatible base served by the local proxy, fake key only.
      env.BENCH_API_KEY = GATEWAY_FAKE_KEY;
      scrubRealKey(env, ctx);
      const base = `${ctx.proxyUrl}/v1`;
      spawnSync(
        binPath,
        ["provider", "add", "bench", base, "--key-env", "BENCH_API_KEY", "--no-discover"],
        { env, stdio: "pipe" }
      );
      const models = [ctx.model, ...(ctx.subagentModels || [])].filter(Boolean);
      for (const m of [...new Set(models)]) {
        spawnSync(binPath, ["model", "add", `bench:${m}`, "--free", "--tool-calls", "native", "--context", "1000000"], {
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
      const subRef = isAnthropic ? ctx.subagentModel : `bench:${ctx.subagentModel}`;
      spawnSync(binPath, ["config", "routing.default_subagent_model", subRef], {
        env,
        stdio: "pipe",
      });
    }
    spawnSync(binPath, ["config", "routing.smart", "true"], { env, stdio: "pipe" });
    return env;
  }

  buildInvocation({ binPath, prompt, ws, ctx }) {
    const isAnthropic = ctx.provider === "anthropic" || ctx.upstreamKind === "anthropic";
    const effectiveModel =
      !isAnthropic && (ctx.proxyUrl || (ctx.apiKeyEnv && process.env[ctx.apiKeyEnv]))
        ? `bench:${ctx.model}`
        : ctx.model;
    const clustHome = ctx.clustHome || process.env.CLUST_HOME || path.join(os.homedir(), ".clust");
    const sessionsDir = path.join(clustHome, "sessions");
    const startedAtMs = ctx.startedAtMs || Date.now();
    return {
      mode: "tui",
      cmd: binPath,
      args: ["-m", effectiveModel, "--yes"],
      stdin: null,
      tui: {
        promptPaste: prompt,
        bracketedPaste: true,
        promptDelayS: 1.5,
        autoTrust: true,
        idleSeconds: 25,
        exitSequences: ["\x1b", "/exit\r", "\x03\x03"],
        sessionWatch: {
          kind: "clust_session",
          dir: sessionsDir,
          started_at_ms: startedAtMs,
        },
      },
      meta: { sessionsDir, ws },
    };
  }

  collectTelemetry({ ws, ctx, inv, startedAtMs, stdout, stderr }) {
    const sessionsDir =
      inv?.meta?.sessionsDir ||
      path.join(ctx?.clustHome || process.env.CLUST_HOME || path.join(os.homedir(), ".clust"), "sessions");
    if (fs.existsSync(sessionsDir)) {
      const minMtime = (startedAtMs || 0) - 2000;
      const targetWs = ws ? path.resolve(ws).toLowerCase() : null;
      const candidates = fs
        .readdirSync(sessionsDir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => {
          const full = path.join(sessionsDir, f);
          const st = fs.statSync(full);
          return { full, mtime: st.mtimeMs };
        })
        .filter((c) => c.mtime >= minMtime)
        .sort((a, b) => b.mtime - a.mtime);

      let chosen = null;
      for (const c of candidates) {
        try {
          const data = JSON.parse(fs.readFileSync(c.full, "utf8"));
          if (targetWs && typeof data.project === "string" && path.resolve(data.project).toLowerCase() === targetWs) {
            chosen = data;
            break;
          }
          if (!chosen) chosen = data;
        } catch {
          // Continue checking candidate sessions
        }
      }

      if (chosen && (chosen.usage || chosen.total_usage)) {
        const u = chosen.total_usage || chosen.usage || {};
        const tokens = buildTokenBreakdown({
          input: Number(u.input_tokens || 0),
          cacheCreate: Number(u.cache_creation_input_tokens || 0),
          cacheRead: Number(u.cache_read_input_tokens || 0),
          output: Number(u.output_tokens || 0),
          thinking: Number(u.output_tokens_details?.thinking_tokens || 0),
        });
        const msgs = Array.isArray(chosen.messages) ? chosen.messages : [];
        const turns = msgs.filter((m) => m && m.role === "assistant").length || null;
        const byModel = [];
        const mainTok = buildTokenBreakdown({
          input: Number((chosen.usage || u).input_tokens || 0),
          cacheCreate: Number((chosen.usage || u).cache_creation_input_tokens || 0),
          cacheRead: Number((chosen.usage || u).cache_read_input_tokens || 0),
          output: Number((chosen.usage || u).output_tokens || 0),
          thinking: Number((chosen.usage || u).output_tokens_details?.thinking_tokens || 0),
        });
        if (chosen.model) {
          byModel.push({
            model: chosen.model,
            requests: turns || 1,
            ...mainTok,
            est_cost_usd: null,
          });
        }
        for (const [subModel, su] of Object.entries(chosen.subagent_usage || {})) {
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
          source: "session_log",
          model: chosen.model || null,
          turns,
          by_model: byModel,
          tokens,
        };
      }
    }
    return this.parseOutput(stdout, stderr);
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

/** CLAUDE_CONFIG_DIR temporário por trial (gateway mode): isola CLAUDE.md, plugins e MCPs do usuário. */
export function claudeIsolatedConfigDir(ctx) {
  return path.join(ctx.runTmp || os.tmpdir(), "claude_config");
}

export function locateClaudeSessionFiles(sessionId, cfgDirOverride) {
  if (!sessionId) return [];
  const cfgDir = cfgDirOverride || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const projectsDir = path.join(cfgDir, "projects");
  if (!fs.existsSync(projectsDir)) return [];
  const found = [];
  for (const ent of fs.readdirSync(projectsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const subRoot = path.join(projectsDir, ent.name);
    const mainFile = path.join(subRoot, `${sessionId}.jsonl`);
    if (fs.existsSync(mainFile)) {
      found.push(mainFile);
      const subagentsDir = path.join(subRoot, sessionId, "subagents");
      if (fs.existsSync(subagentsDir)) {
        for (const sf of fs.readdirSync(subagentsDir)) {
          if (sf.endsWith(".jsonl")) found.push(path.join(subagentsDir, sf));
        }
      }
      break;
    }
  }
  return found;
}

export function parseClaudeSessionTranscripts(sessionFiles) {
  if (!Array.isArray(sessionFiles) || sessionFiles.length === 0) return {};

  const assistantByMsgId = new Map();
  const toolNamesById = new Map();
  const toolResultsById = new Map();
  let syntheticIdx = 0;

  for (const filePath of sessionFiles) {
    if (!filePath || !fs.existsSync(filePath)) continue;
    const text = fs.readFileSync(filePath, "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const ln = rawLine.trim();
      if (!ln.startsWith("{")) continue;
      let ev;
      try {
        ev = JSON.parse(ln);
      } catch {
        continue;
      }
      const msg = ev.message;
      if (!msg || typeof msg !== "object") continue;

      if (ev.type === "assistant" || msg.role === "assistant") {
        const key = msg.id ? `id:${msg.id}` : `anon:${filePath}:${++syntheticIdx}`;
        assistantByMsgId.set(key, { filePath, msg });
      } else if (ev.type === "user" || msg.role === "user") {
        if (Array.isArray(msg.content)) {
          for (const blk of msg.content) {
            if (blk && blk.type === "tool_result" && blk.tool_use_id) {
              toolResultsById.set(blk.tool_use_id, Boolean(blk.is_error));
            }
          }
        }
      }
    }
  }

  if (assistantByMsgId.size === 0) return {};

  let primaryModel = null;
  const byModelMap = new Map();
  const byToolMap = new Map();
  let totalEmitted = 0;
  let totalExecuted = 0;
  let totalSucceeded = 0;
  let totalFailed = 0;

  for (const { msg } of assistantByMsgId.values()) {
    const model = msg.model || "unknown";
    if (!primaryModel && model !== "unknown") primaryModel = model;

    if (Array.isArray(msg.content)) {
      for (const blk of msg.content) {
        if (blk && blk.type === "tool_use") {
          const toolName = blk.name || "unknown";
          if (blk.id) toolNamesById.set(blk.id, toolName);
          totalEmitted++;
          if (!byToolMap.has(toolName)) {
            byToolMap.set(toolName, { tool: toolName, emitted: 0, succeeded: 0, failed: 0 });
          }
          byToolMap.get(toolName).emitted++;
        }
      }
    }

    const u = msg.usage || {};
    const mTok = buildTokenBreakdown({
      input: Number(u.input_tokens || 0),
      cacheCreate: Number(u.cache_creation_input_tokens || 0),
      cacheRead: Number(u.cache_read_input_tokens || 0),
      output: Number(u.output_tokens || 0),
      thinking: Number(u.output_tokens_details?.thinking_tokens || u.thinking_tokens || 0),
    });

    if (!byModelMap.has(model)) {
      byModelMap.set(model, {
        model,
        requests: 0,
        prompt_tokens: 0,
        uncached_prompt_tokens: 0,
        cache_creation_tokens: 0,
        cached_tokens: 0,
        completion_tokens: 0,
        reasoning_tokens: 0,
        billable_non_cached_tokens: 0,
        total_tokens: 0,
        est_cost_usd: null,
      });
    }
    const agg = byModelMap.get(model);
    agg.requests += 1;
    agg.prompt_tokens += mTok.prompt_tokens;
    agg.uncached_prompt_tokens += mTok.uncached_prompt_tokens;
    agg.cache_creation_tokens += mTok.cache_creation_tokens;
    agg.cached_tokens += mTok.cached_tokens;
    agg.completion_tokens += mTok.completion_tokens;
    agg.reasoning_tokens += mTok.reasoning_tokens;
    agg.billable_non_cached_tokens += mTok.billable_non_cached_tokens;
    agg.total_tokens += mTok.total_tokens;
  }

  for (const [id, isErr] of toolResultsById.entries()) {
    const toolName = toolNamesById.get(id) || "unknown";
    if (!byToolMap.has(toolName)) {
      byToolMap.set(toolName, { tool: toolName, emitted: 0, succeeded: 0, failed: 0 });
    }
    totalExecuted++;
    if (isErr) {
      totalFailed++;
      byToolMap.get(toolName).failed++;
    } else {
      totalSucceeded++;
      byToolMap.get(toolName).succeeded++;
    }
  }

  const byModel = Array.from(byModelMap.values());
  const totalTokens = buildTokenBreakdown({
    input: byModel.reduce((s, m) => s + Math.max(0, m.uncached_prompt_tokens - m.cache_creation_tokens), 0),
    cacheCreate: byModel.reduce((s, m) => s + m.cache_creation_tokens, 0),
    cacheRead: byModel.reduce((s, m) => s + m.cached_tokens, 0),
    output: byModel.reduce((s, m) => s + m.completion_tokens, 0),
    thinking: byModel.reduce((s, m) => s + m.reasoning_tokens, 0),
  });

  return {
    source: "session_log",
    model: primaryModel,
    turns: assistantByMsgId.size,
    by_model: byModel,
    tokens: totalTokens,
    tool_calls: {
      emitted: totalEmitted,
      executed: totalExecuted,
      succeeded: totalSucceeded,
      failed: totalFailed,
      malformed_json: 0,
      by_tool: Array.from(byToolMap.values()),
    },
  };
}

export class ClaudeCodeAdapter extends BaseAdapter {
  constructor() {
    super("claude-code", "claude");
  }

  prepareAgent(ctx) {
    const env = { ...process.env };
    const hasApiKey = Boolean(ctx.apiKeyEnv && process.env[ctx.apiKeyEnv]);
    if (isGatewayMode(ctx)) {
      for (const k of Object.keys(env)) {
        if (k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_")) delete env[k];
      }
      const cfgDir = claudeIsolatedConfigDir(ctx);
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.writeFileSync(
        path.join(cfgDir, ".claude.json"),
        JSON.stringify({ hasCompletedOnboarding: true, theme: "dark", bypassPermissionsModeAccepted: true }, null, 2),
        "utf8"
      );
      fs.writeFileSync(
        path.join(cfgDir, "settings.json"),
        JSON.stringify({ skipDangerousModePermissionPrompt: true }, null, 2),
        "utf8"
      );
      env.CLAUDE_CONFIG_DIR = cfgDir;
      return anthropicGatewayEnv(env, ctx);
    }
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
    const tmpDir = ctx.runTmp || os.tmpdir();
    fs.mkdirSync(tmpDir, { recursive: true });
    const sessionId = crypto.randomUUID();
    const doneFile = path.join(tmpDir, `claude_done_${sessionId}.json`);
    const stopScriptPath = path.join(tmpDir, `claude_stop_${sessionId}.mjs`);
    const hookSettingsPath = path.join(tmpDir, `claude_hooks_${sessionId}.json`);

    fs.writeFileSync(
      stopScriptPath,
      `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(doneFile)}, JSON.stringify({ done: true, at: Date.now() }));\n`,
      "utf8"
    );
    fs.writeFileSync(
      hookSettingsPath,
      JSON.stringify(
        {
          hooks: {
            Stop: [
              {
                hooks: [
                  {
                    type: "command",
                    command: `node "${stopScriptPath}"`,
                  },
                ],
              },
            ],
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const args = [
      "--model",
      ctx.model,
      "--permission-mode",
      "bypassPermissions",
      "--allowedTools",
      "Bash,Read,Edit,Write,Glob,Grep,Agent,Task",
      "--session-id",
      sessionId,
      "--settings",
      hookSettingsPath,
    ];
    if (ctx.effort && ctx.effort !== "off" && ctx.effort !== "default") {
      args.push("--effort", ctx.effort);
    }
    args.push(prompt);

    return {
      mode: "tui",
      cmd: binPath,
      args,
      stdin: null,
      tui: {
        promptPaste: null,
        autoTrust: true,
        doneFile,
        idleSeconds: 45,
        exitSequences: ["\x1b", "/exit\r", "\x03\x03"],
      },
      meta: {
        sessionId,
        doneFile,
        hookSettingsPath,
        stopScriptPath,
        configDir: isGatewayMode(ctx) ? claudeIsolatedConfigDir(ctx) : undefined,
      },
    };
  }

  collectTelemetry({ inv, stdout, stderr }) {
    const sessionId = inv?.meta?.sessionId;
    if (sessionId) {
      const files = locateClaudeSessionFiles(sessionId, inv?.meta?.configDir);
      if (files.length > 0) {
        const parsed = parseClaudeSessionTranscripts(files);
        if (parsed && parsed.tokens) return parsed;
      }
    }
    return this.parseOutput(stdout, stderr);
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

        let finalTokens = tokens;
        if (byModel.length > 0) {
          const sumModelTokens = buildTokenBreakdown({
            input: byModel.reduce((s, m) => s + Math.max(0, m.uncached_prompt_tokens - m.cache_creation_tokens), 0),
            cacheCreate: byModel.reduce((s, m) => s + m.cache_creation_tokens, 0),
            cacheRead: byModel.reduce((s, m) => s + m.cached_tokens, 0),
            output: byModel.reduce((s, m) => s + m.completion_tokens, 0),
            thinking: byModel.reduce((s, m) => s + m.reasoning_tokens, 0),
          });
          if (sumModelTokens.total_tokens > tokens.total_tokens) {
            finalTokens = sumModelTokens;
          }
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
          tokens: finalTokens,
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
    if (isGatewayMode(ctx)) return anthropicGatewayEnv(env, ctx, { fakeApiKeyVar: true });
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
    const tmpDir = ctx.runTmp || os.tmpdir();
    fs.mkdirSync(tmpDir, { recursive: true });
    const promptFile = path.join(tmpDir, `hermes_prompt_${crypto.randomBytes(4).toString("hex")}.txt`);
    fs.writeFileSync(promptFile, prompt, "utf8");
    const args = [
      "chat",
      "--tui",
      "--query-file",
      promptFile,
      "--model",
      ctx.model,
      "--provider",
      isGatewayMode(ctx) ? "anthropic" : ctx.provider || "anthropic",
      "--yolo",
      "--safe-mode",
      "--in",
      ws || process.cwd(),
    ];
    if (ctx.effort && ctx.effort !== "off" && ctx.effort !== "default") {
      args.push("--reasoning", ctx.effort);
    }
    return {
      mode: "tui",
      cmd: binPath,
      args,
      stdin: null,
      tui: {
        promptPaste: null,
        autoTrust: true,
        idleSeconds: 30,
        exitSequences: ["\x1b", "/exit\r", "\x03\x03"],
      },
      meta: { promptFile },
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

/**
 * Google Antigravity CLI (`agy`). Interactive TUI mode: `agy --prompt-interactive "<prompt>"`.
 * AGY uses Sonnet only (no Haiku subagent model), mapping `claude-sonnet-5-5`
 * + effort `medium` -> `claude-sonnet-5-5-medium` as listed by `agy models`.
 * Permission flags can be overridden via AGY_BENCH_PERMISSION_FLAGS.
 */
/** Ctx sem upstreamKind (chamadas diretas) é tratado como modo anthropic, sem gateway. */
const agyGateway = (ctx) => ctx.upstreamKind !== undefined && isGatewayMode(ctx);

export class AntigravityAdapter extends BaseAdapter {
  constructor() {
    super("antigravity", "agy");
    this.supportsOrchestrator = false;
  }

  prepareAgent(ctx) {
    const env = { ...process.env };
    if (!agyGateway(ctx)) return env;
    // Gateway: agy speaks the Gemini protocol (modelProvider "gemini", GOOGLE_GEMINI_BASE_URL).
    if (!ctx.proxyUrl) throw new Error("Gateway mode (non-anthropic upstream) requires the telemetry proxy; remove --no-proxy.");
    scrubRealKey(env, ctx);
    // Isolated HOME so the user's real ~/.gemini/antigravity-cli/settings.json is never touched.
    const home = path.join(ctx.runTmp || os.tmpdir(), "agy_home");
    const cfgDir = path.join(home, ".gemini", "antigravity-cli");
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, "settings.json"), JSON.stringify({ modelProvider: "gemini" }, null, 2));
    // Seed completed onboarding (color scheme + data-sharing consent declined) so agy shows no first-run screens.
    fs.mkdirSync(path.join(cfgDir, "cache"), { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, "cache", "onboarding.json"),
      JSON.stringify({ consumerOnboardingComplete: true, enterpriseOnboardingComplete: false, onboardingComplete: true }, null, 2),
    );
    env.HOME = home;
    env.USERPROFILE = home;
    env.GEMINI_API_KEY = GATEWAY_FAKE_KEY;
    env.GOOGLE_GEMINI_BASE_URL = ctx.proxyUrl;
    return env;
  }

  buildInvocation({ binPath, prompt, ws, ctx }) {
    const gateway = agyGateway(ctx);
    const permissionFlags = (process.env.AGY_BENCH_PERMISSION_FLAGS || "--dangerously-skip-permissions")
      .split(/\s+/)
      .filter(Boolean);
    const effort = !gateway && ctx.effort && ctx.effort !== "off" && ctx.effort !== "default" ? ctx.effort : null;
    let modelId = ctx.model;
    if (
      !gateway &&
      modelId &&
      effort &&
      ["low", "medium", "high"].includes(effort) &&
      !/-(low|medium|high|xhigh)$/i.test(modelId)
    ) {
      modelId = `${modelId}-${effort}`;
    }
    const tmpDir = ctx.runTmp || os.tmpdir();
    fs.mkdirSync(tmpDir, { recursive: true });
    const logFile = path.join(tmpDir, `agy_${crypto.randomBytes(4).toString("hex")}.log`);
    const args = ["--prompt-interactive", prompt, "--model", modelId];
    if (effort) args.push("--effort", effort);
    args.push("--log-file", logFile, ...permissionFlags);
    // Gateway: without --add-dir agy reports "no active workspace" and writes to its scratch dir.
    if (gateway && ws) args.push("--add-dir", ws);
    return {
      mode: "tui",
      cmd: binPath,
      args,
      stdin: null,
      tui: {
        promptPaste: null,
        autoTrust: true,
        idleSeconds: 30,
        exitSequences: ["\x1b", "/exit\r", "\x03\x03"],
      },
      meta: { logFile },
    };
  }

  collectTelemetry({ inv, stdout, stderr }) {
    if (inv?.meta?.logFile && fs.existsSync(inv.meta.logFile)) {
      const logContent = fs.readFileSync(inv.meta.logFile, "utf8");
      const parsedLog = this.parseOutput(logContent, stderr);
      if (parsedLog && parsedLog.tokens) return { ...parsedLog, source: "session_log" };
    }
    return this.parseOutput(stdout, stderr);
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

export class OpenCodeAdapter extends BaseAdapter {
  constructor() {
    super("opencode", "opencode");
  }

  prepareAgent(ctx) {
    const env = { ...process.env };
    const isAnthropic = ctx.provider === "anthropic" || ctx.upstreamKind === "anthropic";
    const gateway = isGatewayMode(ctx);
    let baseURL = ctx.proxyUrl || ctx.upstreamUrl || (isAnthropic ? "https://api.anthropic.com" : "");
    if (gateway) {
      if (!ctx.proxyUrl) throw new Error("Gateway mode (non-anthropic upstream) requires the telemetry proxy; remove --no-proxy.");
      baseURL = `${ctx.proxyUrl}/v1`;
      env.BENCH_API_KEY = GATEWAY_FAKE_KEY;
      scrubRealKey(env, ctx);
    }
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
          // Gateway: no client-side timeout (retries are unbounded in the proxy) and a 1M context window.
          options: {
            baseURL,
            apiKey: `{env:${gateway ? "BENCH_API_KEY" : ctx.apiKeyEnv}}`,
            ...(gateway ? { timeout: false } : {}),
          },
          models: Object.fromEntries(
            [ctx.model, ctx.subagentModel]
              .filter(Boolean)
              .filter((m, i, arr) => arr.indexOf(m) === i)
              .map((m) => [
                m,
                { name: m, ...(gateway ? { limit: { context: 1000000, output: 32768 } } : {}) },
              ])
          ),
        },
      },
    };
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2), "utf8");
    env.OPENCODE_CONFIG = cfgFile;
    return env;
  }

  buildInvocation({ binPath, prompt, ws, ctx }) {
    const isAnthropic = ctx.provider === "anthropic" || ctx.upstreamKind === "anthropic";
    const modelArg = ctx.proxyUrl || ctx.upstreamUrl || isAnthropic ? `bench/${ctx.model}` : ctx.model;
    const args = [ws || ".", "-m", modelArg, "--auto"];
    return {
      mode: "tui",
      cmd: binPath,
      args,
      stdin: null,
      tui: {
        promptPaste: prompt,
        bracketedPaste: true,
        promptDelayS: 2.5,
        autoTrust: true,
        idleSeconds: 30,
        exitSequences: ["\x03\x03"],
      },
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
    if (isAnthropic && !isGatewayMode(ctx)) {
      env.GOOSE_PROVIDER = "anthropic";
      if (ctx.proxyUrl) env.ANTHROPIC_HOST = ctx.proxyUrl;
      if (ctx.apiKeyEnv && process.env[ctx.apiKeyEnv]) {
        env.ANTHROPIC_API_KEY = process.env[ctx.apiKeyEnv];
      }
    } else {
      // Gateway (OpenAI-compatible): OPENAI_HOST has no /v1, fake key only.
      if (!ctx.proxyUrl) throw new Error("Gateway mode (non-anthropic upstream) requires the telemetry proxy; remove --no-proxy.");
      scrubRealKey(env, ctx);
      env.GOOSE_PROVIDER = "openai";
      env.OPENAI_HOST = ctx.proxyUrl;
      env.OPENAI_API_KEY = GATEWAY_FAKE_KEY;
    }
    env.GOOSE_MODEL = ctx.model;
    env.GOOSE_DISABLE_KEYRING = "1";
    return env;
  }

  buildInvocation({ binPath, prompt, ctx }) {
    const isAnthropic = ctx.provider === "anthropic" || ctx.upstreamKind === "anthropic";
    const provider = isGatewayMode(ctx) ? "openai" : ctx.provider || (isAnthropic ? "anthropic" : "openai");
    const sessionName = `bench-${crypto.randomBytes(4).toString("hex")}`;
    return {
      mode: "tui",
      cmd: binPath,
      args: ["session", "--name", sessionName, "--provider", provider, "--model", ctx.model],
      stdin: null,
      tui: {
        promptPaste: prompt,
        bracketedPaste: true,
        promptDelayS: 2.0,
        autoTrust: true,
        idleSeconds: 30,
        exitSequences: ["/exit\r", "\x04", "\x03\x03"],
      },
      meta: { sessionName },
    };
  }
}

export class CodexAdapter extends BaseAdapter {
  constructor() {
    super("codex", "codex");
  }

  /** Isolated CODEX_HOME per agent (never the user's ~/.codex); config is written per trial in buildInvocation. */
  prepareAgent(ctx) {
    const env = { ...process.env };
    if (!isGatewayMode(ctx)) throw new Error("codex só roda em gateway mode (upstream openai/ollama).");
    if (!ctx.proxyUrl) throw new Error("Gateway mode (non-anthropic upstream) requires the telemetry proxy; remove --no-proxy.");
    scrubRealKey(env, ctx);
    const home = path.join(ctx.runTmp || os.tmpdir(), "codex_home");
    fs.mkdirSync(home, { recursive: true });
    env.CODEX_HOME = home;
    env.BENCH_API_KEY = GATEWAY_FAKE_KEY;
    return env;
  }

  buildInvocation({ binPath, prompt, ws, ctx }) {
    const home = path.join(ctx.runTmp || os.tmpdir(), "codex_home");
    fs.mkdirSync(home, { recursive: true });
    const wsDir = path.resolve(ws || process.cwd());
    const q = (v) => JSON.stringify(String(v));
    const toml = [
      `model_provider = ${q("bench")}`,
      `model = ${q(ctx.model)}`,
      `model_context_window = 1000000`,
      `approval_policy = "never"`,
      `sandbox_mode = "danger-full-access"`,
      `check_for_update_on_startup = false`,
      ``,
      `[analytics]`,
      `enabled = false`,
      ``,
      `[feedback]`,
      `enabled = false`,
      ``,
      `[projects.${q(wsDir)}]`,
      `trust_level = "trusted"`,
      ``,
      `[model_providers.bench]`,
      `name = "bench"`,
      `base_url = ${q(`${ctx.proxyUrl}/v1`)}`,
      `env_key = "BENCH_API_KEY"`,
      `wire_api = "responses"`,
      `stream_idle_timeout_ms = 86400000`,
      `stream_max_retries = 0`,
      `request_max_retries = 0`,
      ``,
    ].join("\n");
    fs.writeFileSync(path.join(home, "config.toml"), toml, "utf8");
    return {
      mode: "tui",
      cmd: binPath,
      args: ["--dangerously-bypass-approvals-and-sandbox", "--no-alt-screen", "-C", wsDir],
      stdin: null,
      tui: {
        promptPaste: prompt,
        bracketedPaste: true,
        promptDelayS: 3.0,
        autoTrust: true,
        idleSeconds: 30,
        exitSequences: ["/exit\r", "\x03\x03"],
      },
    };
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
    if (isGatewayMode(ctx)) {
      if (!ctx.proxyUrl) throw new Error("Gateway mode (non-anthropic upstream) requires the telemetry proxy; remove --no-proxy.");
      scrubRealKey(env, ctx);
      env.OPENAI_BASE_URL = `${ctx.proxyUrl}/v1`;
      env.OPENAI_API_BASE = `${ctx.proxyUrl}/v1`;
      env.ANTHROPIC_BASE_URL = ctx.proxyUrl;
      env.OPENAI_API_KEY = GATEWAY_FAKE_KEY;
      env.ANTHROPIC_API_KEY = GATEWAY_FAKE_KEY;
      return env;
    }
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
    return {
      mode: "tui",
      cmd: binPath,
      args,
      stdin: null,
      tui: {
        promptPaste: usesPromptPlaceholder ? null : prompt,
        bracketedPaste: true,
        promptDelayS: 1.5,
        autoTrust: true,
        idleSeconds: 30,
        exitSequences: ["\x1b", "/exit\r", "\x03\x03", "\x04"],
      },
    };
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
  antigravity: () => new AntigravityAdapter(),
  agy: () => new AntigravityAdapter(),
  hermes: () => new HermesAdapter(),
  opencode: () => new OpenCodeAdapter(),
  goose: () => new GooseAdapter(),
  codex: () => new CodexAdapter(),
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
