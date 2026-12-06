/**
 * Zero-dependency wire-level HTTP/HTTPS telemetry proxy for AI coding agent benchmarks.
 *
 * Supports Anthropic Messages API (default single-provider benchmark), OpenAI Chat
 * Completions, OpenAI Responses API, and Ollama endpoints.
 * Strips/never logs authorization headers or prompt contents, and optionally injects
 * `output_config.effort` on Anthropic requests for fair apples-to-apples effort control.
 */
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import crypto from "node:crypto";
import { URL } from "node:url";

const NUMBERED_LINE_RE = /^\s*\d+\s*[|\t:]/;
const EXIT_NZ_RE = /(?:exit(?:ed)?(?:\s+with)?(?:\s+(?:code|status))?|returncode)\s*[:=\s]+\s*[1-9]\d*/i;
const ERR_PREFIX_RE = /^\s*(?:error|fatal|exception|panic|traceback \(most recent call last\)|failed to)\b[:\s]/im;
const TOOL_ERR_PHRASE_RE =
  /(?:invalid arguments?\b|tool [`'"]?[\w.-]+[`'"]? (?:is not available|not found|unknown)|unknown tool\b|permission denied\b|\bdenied by\b|command timed out\b|no such file or directory\b|(?:old_string|target|search block).*?not found|patch failed\b|hunk failed\b|cannot (?:read|write|edit|open|create|delete)\b|syntaxerror:|indentationerror:)/i;

function contentToText(content) {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === "string") parts.push(item);
      else if (item && typeof item === "object") {
        if (typeof item.text === "string") parts.push(item.text);
        else if (typeof item.content === "string") parts.push(item.content);
      }
    }
    return parts.join("\n");
  }
  if (typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    return JSON.stringify(content);
  }
  return String(content);
}

export function classifyToolResult(content, explicitIsError = null) {
  if (explicitIsError === true) return [true, "explicit_is_error"];
  if (explicitIsError === false) return [false, "ok"];

  const text = contentToText(content).trim();
  if (!text) return [false, "ok"];

  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        if (obj.is_error === true || obj.isError === true) return [true, "json_is_error"];
        if (obj.ok === false) return [true, "json_ok_false"];
        if (typeof obj.error === "string" && obj.error.trim()) return [true, "json_error"];
        if (obj.error && typeof obj.error === "object") return [true, "json_error"];
      }
    } catch {
      // Fall through to text heuristics
    }
  }

  const lines = text.split("\n");
  if (lines.length >= 2) {
    const head12 = lines.slice(0, 12);
    const numbered = head12.filter((ln) => NUMBERED_LINE_RE.test(ln)).length;
    if (numbered >= Math.max(2, Math.floor(head12.length / 2))) {
      return [false, "ok"];
    }
  }

  if (EXIT_NZ_RE.test(text)) return [true, "nonzero_exit"];
  const head5 = lines.slice(0, 5).join("\n");
  if (ERR_PREFIX_RE.test(head5)) return [true, "error_prefix"];
  if (TOOL_ERR_PHRASE_RE.test(head5)) return [true, "tool_error_phrase"];
  return [false, "ok"];
}

function detectApiKind(urlPath) {
  if (urlPath.includes("/messages")) return "anthropic";
  if (urlPath.includes("/responses")) return "openai_responses";
  if (urlPath.includes("/api/chat") || urlPath.includes("/api/generate")) return "ollama";
  return "openai_chat";
}

function extractToolOutcomesFromRequest(reqObj) {
  const outcomes = [];
  if (!reqObj || typeof reqObj !== "object") return outcomes;

  const toolNamesById = new Map();
  const messages = Array.isArray(reqObj.messages) ? reqObj.messages : [];

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "assistant") {
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (tc?.id && tc?.function?.name) toolNamesById.set(tc.id, tc.function.name);
        }
      }
      if (Array.isArray(msg.content)) {
        for (const blk of msg.content) {
          if (blk?.type === "tool_use" && blk?.id && blk?.name) {
            toolNamesById.set(blk.id, blk.name);
          }
        }
      }
    }

    if (msg.role === "tool") {
      const id = msg.tool_call_id || `idx:${crypto.createHash("sha256").update(contentToText(msg.content)).digest("hex").slice(0, 12)}`;
      const name = msg.name || toolNamesById.get(msg.tool_call_id) || "unknown";
      const [isError, reason] = classifyToolResult(msg.content, null);
      outcomes.push({ id, name, ok: !isError, reason });
    }

    if (msg.role === "user" && Array.isArray(msg.content)) {
      for (const blk of msg.content) {
        if (blk?.type === "tool_result") {
          const id = blk.tool_use_id || `blk:${crypto.createHash("sha256").update(contentToText(blk.content)).digest("hex").slice(0, 12)}`;
          const name = toolNamesById.get(blk.tool_use_id) || "unknown";
          const explicit = typeof blk.is_error === "boolean" ? blk.is_error : null;
          const [isError, reason] = classifyToolResult(blk.content, explicit);
          outcomes.push({ id, name, ok: !isError, reason });
        }
      }
    }
  }

  const inputItems = Array.isArray(reqObj.input) ? reqObj.input : [];
  for (const item of inputItems) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "function_call" && item.call_id && item.name) {
      toolNamesById.set(item.call_id, item.name);
    } else if (item.type === "function_call_output") {
      const id = item.call_id || `out:${crypto.createHash("sha256").update(contentToText(item.output)).digest("hex").slice(0, 12)}`;
      const name = toolNamesById.get(item.call_id) || "unknown";
      const [isError, reason] = classifyToolResult(item.output, null);
      outcomes.push({ id, name, ok: !isError, reason });
    }
  }

  return outcomes;
}

function parseUsageFromOpenAI(obj) {
  const u = obj?.usage || obj?.response?.usage;
  if (!u || typeof u !== "object") return null;
  const prompt = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
  const completion = Number(u.completion_tokens ?? u.output_tokens ?? 0);
  const cached = Number(
    u.prompt_tokens_details?.cached_tokens ??
      u.input_tokens_details?.cached_tokens ??
      u.cached_tokens ??
      0
  );
  const reasoning = Number(
    u.completion_tokens_details?.reasoning_tokens ??
      u.output_tokens_details?.reasoning_tokens ??
      0
  );
  const total = Number(u.total_tokens ?? prompt + completion);
  return {
    prompt_tokens: prompt,
    cache_creation_tokens: 0,
    cached_tokens: cached,
    uncached_prompt_tokens: Math.max(0, prompt - cached),
    completion_tokens: completion,
    reasoning_tokens: reasoning,
    billable_non_cached_tokens: Math.max(0, prompt - cached) + completion,
    total_tokens: total,
  };
}

function extractAnthropicThinking(u) {
  if (!u || typeof u !== "object") return 0;
  return Number(u.output_tokens_details?.thinking_tokens ?? u.thinking_tokens ?? 0);
}

function parseSseAndJsonResponse(rawBuffer, apiKind) {
  const text = rawBuffer.toString("utf8");
  let model = null;
  let usage = null;
  let malformedJson = 0;
  const emittedCalls = [];

  // OpenAI / Anthropic SSE
  if (text.includes("data:") || text.includes("event:")) {
    const partialToolArgs = new Map();
    const anthropicInputUsage = { input: 0, cacheRead: 0, cacheCreate: 0, output: 0, thinking: 0 };

    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let ev;
      try {
        ev = JSON.parse(payload);
      } catch {
        continue;
      }

      if (typeof ev.model === "string") model = ev.model;
      if (typeof ev.response?.model === "string") model = ev.response.model;

      if (apiKind === "anthropic") {
        if (ev.type === "message_start" && ev.message) {
          if (ev.message.model) model = ev.message.model;
          const u = ev.message.usage || {};
          anthropicInputUsage.input = Number(u.input_tokens || 0);
          anthropicInputUsage.cacheRead = Number(u.cache_read_input_tokens || 0);
          anthropicInputUsage.cacheCreate = Number(u.cache_creation_input_tokens || 0);
          anthropicInputUsage.output = Math.max(anthropicInputUsage.output, Number(u.output_tokens || 0));
          anthropicInputUsage.thinking = Math.max(anthropicInputUsage.thinking, extractAnthropicThinking(u));
        } else if (ev.type === "message_delta" && ev.usage) {
          anthropicInputUsage.output = Math.max(anthropicInputUsage.output, Number(ev.usage.output_tokens || 0));
          anthropicInputUsage.thinking = Math.max(anthropicInputUsage.thinking, extractAnthropicThinking(ev.usage));
        } else if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") {
          emittedCalls.push({ id: ev.content_block.id || null, name: ev.content_block.name || "unknown" });
        }
      } else {
        const u = parseUsageFromOpenAI(ev);
        if (u) usage = u;

        const deltaCalls = ev.choices?.[0]?.delta?.tool_calls;
        if (Array.isArray(deltaCalls)) {
          for (const tc of deltaCalls) {
            const idx = tc.index ?? 0;
            if (!partialToolArgs.has(idx)) {
              partialToolArgs.set(idx, { id: tc.id || null, name: tc.function?.name || "unknown", args: "" });
            }
            const rec = partialToolArgs.get(idx);
            if (tc.id) rec.id = tc.id;
            if (tc.function?.name) rec.name = tc.function.name;
            if (typeof tc.function?.arguments === "string") rec.args += tc.function.arguments;
          }
        }
        if (ev.type === "response.output_item.done" && ev.item?.type === "function_call") {
          emittedCalls.push({ id: ev.item.call_id || ev.item.id || null, name: ev.item.name || "unknown" });
          if (typeof ev.item.arguments === "string" && ev.item.arguments.trim()) {
            try {
              JSON.parse(ev.item.arguments);
            } catch {
              malformedJson++;
            }
          }
        }
      }
    }

    if (apiKind === "anthropic") {
      const prompt = anthropicInputUsage.input + anthropicInputUsage.cacheRead + anthropicInputUsage.cacheCreate;
      const completion = anthropicInputUsage.output;
      const uncached = anthropicInputUsage.input + anthropicInputUsage.cacheCreate;
      usage = {
        prompt_tokens: prompt,
        cache_creation_tokens: anthropicInputUsage.cacheCreate,
        cached_tokens: anthropicInputUsage.cacheRead,
        uncached_prompt_tokens: uncached,
        completion_tokens: completion,
        reasoning_tokens: anthropicInputUsage.thinking,
        billable_non_cached_tokens: uncached + completion,
        total_tokens: prompt + completion,
      };
    }

    for (const rec of partialToolArgs.values()) {
      emittedCalls.push({ id: rec.id, name: rec.name });
      if (rec.args.trim()) {
        try {
          JSON.parse(rec.args);
        } catch {
          malformedJson++;
        }
      }
    }

    return { model, usage, emittedCalls, malformedJson };
  }

  // Non-streaming JSON
  try {
    const obj = JSON.parse(text);
    if (typeof obj.model === "string") model = obj.model;

    if (apiKind === "anthropic") {
      const u = obj.usage || {};
      const input = Number(u.input_tokens || 0);
      const cacheRead = Number(u.cache_read_input_tokens || 0);
      const cacheCreate = Number(u.cache_creation_input_tokens || 0);
      const completion = Number(u.output_tokens || 0);
      const thinking = extractAnthropicThinking(u);
      const prompt = input + cacheRead + cacheCreate;
      const uncached = input + cacheCreate;
      usage = {
        prompt_tokens: prompt,
        cache_creation_tokens: cacheCreate,
        cached_tokens: cacheRead,
        uncached_prompt_tokens: uncached,
        completion_tokens: completion,
        reasoning_tokens: thinking,
        billable_non_cached_tokens: uncached + completion,
        total_tokens: prompt + completion,
      };
      if (Array.isArray(obj.content)) {
        for (const blk of obj.content) {
          if (blk?.type === "tool_use") {
            emittedCalls.push({ id: blk.id || null, name: blk.name || "unknown" });
          }
        }
      }
    } else if (apiKind === "ollama") {
      const prompt = Number(obj.prompt_eval_count || 0);
      const completion = Number(obj.eval_count || 0);
      usage = {
        prompt_tokens: prompt,
        cached_tokens: 0,
        uncached_prompt_tokens: prompt,
        completion_tokens: completion,
        reasoning_tokens: 0,
        total_tokens: prompt + completion,
      };
      const tcs = obj.message?.tool_calls;
      if (Array.isArray(tcs)) {
        for (const tc of tcs) {
          emittedCalls.push({ id: tc.id || null, name: tc.function?.name || "unknown" });
        }
      }
    } else {
      usage = parseUsageFromOpenAI(obj);
      const msgCalls = obj.choices?.[0]?.message?.tool_calls;
      if (Array.isArray(msgCalls)) {
        for (const tc of msgCalls) {
          emittedCalls.push({ id: tc.id || null, name: tc.function?.name || "unknown" });
          if (typeof tc.function?.arguments === "string" && tc.function.arguments.trim()) {
            try {
              JSON.parse(tc.function.arguments);
            } catch {
              malformedJson++;
            }
          }
        }
      }
      const outItems = Array.isArray(obj.output) ? obj.output : [];
      for (const item of outItems) {
        if (item?.type === "function_call") {
          emittedCalls.push({ id: item.call_id || item.id || null, name: item.name || "unknown" });
          if (typeof item.arguments === "string" && item.arguments.trim()) {
            try {
              JSON.parse(item.arguments);
            } catch {
              malformedJson++;
            }
          }
        }
      }
    }
  } catch {
    // Ignore non-JSON bodies
  }

  return { model, usage, emittedCalls, malformedJson };
}

export class TelemetryProxy {
  constructor({ upstreamUrl, apiKey = "", logFile = null, enforceEffort = null }) {
    this.upstreamUrl = upstreamUrl.replace(/\/+$/, "");
    this.apiKey = apiKey;
    this.logFile = logFile;
    this.enforceEffort = enforceEffort;
    this.currentTaskId = "default";
    this.eventsByTask = new Map();
    this.seenToolOutcomesByTask = new Map();
    this.server = null;
    this.url = null;
  }

  setTask(taskId) {
    this.currentTaskId = taskId;
    if (!this.eventsByTask.has(taskId)) this.eventsByTask.set(taskId, []);
    if (!this.seenToolOutcomesByTask.has(taskId)) this.seenToolOutcomesByTask.set(taskId, new Map());
  }

  async start() {
    this.server = http.createServer((req, res) => this._handle(req, res));
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = this.server.address();
    this.url = `http://127.0.0.1:${addr.port}`;
    return this.url;
  }

  async stop() {
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }

  _handle(req, res) {
    const taskId = this.currentTaskId;
    const t0 = performance.now();
    const reqChunks = [];

    req.on("data", (c) => reqChunks.push(c));
    req.on("end", () => {
      let bodyBuf = Buffer.concat(reqChunks);
      const apiKind = detectApiKind(req.url || "/");
      let reqJson = null;
      let reqModel = "unknown";
      let clientEffort = null;
      let effectiveEffort = null;

      if (bodyBuf.length > 0 && (req.headers["content-type"] || "").includes("json")) {
        try {
          reqJson = JSON.parse(bodyBuf.toString("utf8"));
          if (typeof reqJson.model === "string") reqModel = reqJson.model;

          if (apiKind === "anthropic" && req.method === "POST") {
            clientEffort = reqJson.output_config?.effort ?? null;
            if (this.enforceEffort && this.enforceEffort !== "off") {
              reqJson.output_config = {
                ...(reqJson.output_config || {}),
                effort: this.enforceEffort,
              };
              effectiveEffort = this.enforceEffort;
              bodyBuf = Buffer.from(JSON.stringify(reqJson), "utf8");
            } else {
              effectiveEffort = clientEffort;
            }
          } else if (reqJson.stream === true && apiKind === "openai_chat") {
            reqJson.stream_options = { ...(reqJson.stream_options || {}), include_usage: true };
            bodyBuf = Buffer.from(JSON.stringify(reqJson), "utf8");
          }
        } catch {
          // Leave body intact
        }
      }

      if (reqJson) {
        const seen = this.seenToolOutcomesByTask.get(taskId) || new Map();
        this.seenToolOutcomesByTask.set(taskId, seen);
        for (const outcome of extractToolOutcomesFromRequest(reqJson)) {
          if (!seen.has(outcome.id)) {
            seen.set(outcome.id, outcome);
          }
        }
      }

      const target = new URL((req.url || "/").replace(/^\/+/, ""), this.upstreamUrl + "/");
      const upstreamBase = new URL(this.upstreamUrl);
      if (
        upstreamBase.pathname !== "/" &&
        (req.url || "").startsWith(upstreamBase.pathname)
      ) {
        target.pathname = req.url.split("?")[0];
      }

      const headers = { ...req.headers };
      delete headers.host;
      delete headers["content-length"];
      delete headers["accept-encoding"];
      headers.host = target.host;
      headers["content-length"] = String(bodyBuf.length);

      if (this.apiKey && !headers.authorization && !headers["x-api-key"]) {
        if (apiKind === "anthropic") headers["x-api-key"] = this.apiKey;
        else headers.authorization = `Bearer ${this.apiKey}`;
      }

      const mod = target.protocol === "https:" ? https : http;
      const upReq = mod.request(
        target,
        { method: req.method, headers },
        (upRes) => {
          const respChunks = [];
          let firstByteMs = null;

          const outHeaders = { ...upRes.headers };
          delete outHeaders["content-length"];
          res.writeHead(upRes.statusCode || 502, outHeaders);

          upRes.on("data", (chunk) => {
            if (firstByteMs === null) {
              firstByteMs = Math.round((performance.now() - t0) * 10) / 10;
            }
            respChunks.push(chunk);
            res.write(chunk);
          });

          upRes.on("end", () => {
            res.end();
            const latencyMs = Math.round((performance.now() - t0) * 10) / 10;
            const parsed = parseSseAndJsonResponse(Buffer.concat(respChunks), apiKind);
            const usage = parsed.usage || {
              prompt_tokens: 0,
              cache_creation_tokens: 0,
              cached_tokens: 0,
              uncached_prompt_tokens: 0,
              completion_tokens: 0,
              reasoning_tokens: 0,
              billable_non_cached_tokens: 0,
              total_tokens: 0,
            };

            const event = {
              task_id: taskId,
              timestamp: new Date().toISOString(),
              model: parsed.model || reqModel,
              api_kind: apiKind,
              status: upRes.statusCode || 502,
              latency_ms: latencyMs,
              ttft_ms: firstByteMs,
              client_effort: clientEffort,
              effective_effort: effectiveEffort,
              ...usage,
              emitted_tool_calls: parsed.emittedCalls,
              malformed_json: parsed.malformedJson,
            };

            if (!this.eventsByTask.has(taskId)) this.eventsByTask.set(taskId, []);
            this.eventsByTask.get(taskId).push(event);

            if (this.logFile) {
              try {
                fs.appendFileSync(this.logFile, JSON.stringify(event) + "\n", "utf8");
              } catch {
                // Non-fatal
              }
            }
          });
        }
      );

      upReq.on("error", (err) => {
        const latencyMs = Math.round((performance.now() - t0) * 10) / 10;
        const event = {
          task_id: taskId,
          timestamp: new Date().toISOString(),
          model: reqModel,
          api_kind: apiKind,
          status: 502,
          latency_ms: latencyMs,
          ttft_ms: null,
          client_effort: clientEffort,
          effective_effort: effectiveEffort,
          prompt_tokens: 0,
          cached_tokens: 0,
          uncached_prompt_tokens: 0,
          completion_tokens: 0,
          reasoning_tokens: 0,
          total_tokens: 0,
          emitted_tool_calls: [],
          malformed_json: 0,
          proxy_error: err.message,
        };
        if (!this.eventsByTask.has(taskId)) this.eventsByTask.set(taskId, []);
        this.eventsByTask.get(taskId).push(event);
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "proxy_upstream_error", message: err.message }));
      });

      upReq.end(bodyBuf);
    });
  }

  getTaskSummary(taskId) {
    const events = this.eventsByTask.get(taskId) || [];
    const seen = this.seenToolOutcomesByTask.get(taskId) || new Map();

    const tokens = {
      prompt_tokens: 0,
      uncached_prompt_tokens: 0,
      cache_creation_tokens: 0,
      cached_tokens: 0,
      completion_tokens: 0,
      reasoning_tokens: 0,
      billable_non_cached_tokens: 0,
      total_tokens: 0,
    };

    const byModel = new Map();
    const byTool = new Map();
    let apiWaitMs = 0;
    let errors = 0;
    let emittedTotal = 0;
    let malformedTotal = 0;

    const timeline = events.map((ev, idx) => {
      tokens.prompt_tokens += ev.prompt_tokens;
      tokens.uncached_prompt_tokens += ev.uncached_prompt_tokens;
      tokens.cache_creation_tokens += ev.cache_creation_tokens || 0;
      tokens.cached_tokens += ev.cached_tokens;
      tokens.completion_tokens += ev.completion_tokens;
      tokens.reasoning_tokens += ev.reasoning_tokens;
      tokens.billable_non_cached_tokens +=
        ev.billable_non_cached_tokens ?? (ev.uncached_prompt_tokens + ev.completion_tokens);
      tokens.total_tokens += ev.total_tokens;
      apiWaitMs += ev.latency_ms;
      if (ev.status >= 400) errors++;
      malformedTotal += ev.malformed_json || 0;

      if (!byModel.has(ev.model)) {
        byModel.set(ev.model, {
          model: ev.model,
          requests: 0,
          prompt_tokens: 0,
          cache_creation_tokens: 0,
          cached_tokens: 0,
          completion_tokens: 0,
          reasoning_tokens: 0,
          billable_non_cached_tokens: 0,
          total_tokens: 0,
          api_wait_s: 0,
        });
      }
      const m = byModel.get(ev.model);
      m.requests++;
      m.prompt_tokens += ev.prompt_tokens;
      m.cache_creation_tokens += ev.cache_creation_tokens || 0;
      m.cached_tokens += ev.cached_tokens;
      m.completion_tokens += ev.completion_tokens;
      m.reasoning_tokens += ev.reasoning_tokens;
      m.billable_non_cached_tokens +=
        ev.billable_non_cached_tokens ?? (ev.uncached_prompt_tokens + ev.completion_tokens);
      m.total_tokens += ev.total_tokens;
      m.api_wait_s += ev.latency_ms / 1000;

      const emitted = ev.emitted_tool_calls || [];
      emittedTotal += emitted.length;
      for (const tc of emitted) {
        const name = tc.name || "unknown";
        if (!byTool.has(name)) byTool.set(name, { tool: name, emitted: 0, succeeded: 0, failed: 0 });
        byTool.get(name).emitted++;
      }

      return {
        seq: idx + 1,
        timestamp: ev.timestamp,
        model: ev.model,
        status: ev.status,
        latency_ms: ev.latency_ms,
        ttft_ms: ev.ttft_ms,
        effective_effort: ev.effective_effort ?? null,
        prompt_tokens: ev.prompt_tokens,
        cached_tokens: ev.cached_tokens,
        completion_tokens: ev.completion_tokens,
        total_tokens: ev.total_tokens,
        tool_calls_emitted: emitted.length,
      };
    });

    let executed = 0;
    let succeeded = 0;
    let failed = 0;
    for (const outcome of seen.values()) {
      executed++;
      if (!byTool.has(outcome.name)) {
        byTool.set(outcome.name, { tool: outcome.name, emitted: 0, succeeded: 0, failed: 0 });
      }
      const t = byTool.get(outcome.name);
      if (outcome.ok) {
        succeeded++;
        t.succeeded++;
      } else {
        failed++;
        t.failed++;
      }
    }

    return {
      events,
      timeline,
      effort_enforced: Boolean(this.enforceEffort && this.enforceEffort !== "off"),
      api_wait_s: Math.round((apiWaitMs / 1000) * 1000) / 1000,
      api_errors: errors,
      tokens,
      byModel: Array.from(byModel.values()),
      tool_calls: {
        emitted: emittedTotal,
        executed,
        succeeded,
        failed,
        malformed_json: malformedTotal,
        by_tool: Array.from(byTool.values()),
      },
    };
  }
}
