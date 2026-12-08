/**
 * Zero-dependency wire-level HTTP/HTTPS telemetry proxy for AI coding agent benchmarks.
 *
 * Clients may speak Anthropic Messages or OpenAI Chat Completions; the upstream may be
 * Anthropic, an OpenAI-compatible API (including Ollama's /v1 endpoint). When the client
 * protocol differs from the upstream one, requests, responses, streams and errors are
 * translated (see translate.mjs). Telemetry is always computed from the UPSTREAM response.
 * Strips/never logs authorization headers or prompt contents, and optionally injects
 * `output_config.effort` on Anthropic upstream requests for fair effort control.
 */
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import {
  AnthropicToOpenAIStream,
  OpenAIToAnthropicStream,
  anthropicResponseToOpenAI,
  anthropicToOpenAIRequest,
  errorBodyFor,
  extractErrorMessage,
  openAIResponseToAnthropic,
  openAIToAnthropicRequest,
} from "./translate.mjs";
import {
  GeminiStreamFromOpenAI,
  geminiCountTokens,
  geminiErrorBody,
  geminiErrorFromRaw,
  geminiRequestToOpenAI,
  openAIModelsToGemini,
  openAIResponseToGemini,
  parseGeminiPath,
} from "./gemini_translate.mjs";
import {
  ResponsesStreamFromChat,
  chatResponseToResponses,
  customToolNames,
  responsesRequestToChat,
} from "./responses_translate.mjs";

const NUMBERED_LINE_RE = /^\s*\d+\s*[|\t:]/;
const EXIT_NZ_RE = /(?:exit(?:ed)?(?:\s+with)?(?:\s+(?:code|status))?|returncode)\s*[:=\s]+\s*[1-9]\d*/i;
const ERR_PREFIX_RE = /^\s*(?:error|fatal|exception|panic|traceback \(most recent call last\)|failed to)\b[:\s]/im;
const TOOL_ERR_PHRASE_RE =
  /(?:invalid arguments?\b|tool [`'"]?[\w.-]+[`'"]? (?:is not available|not found|unknown)|unknown tool\b|permission denied\b|\bdenied by\b|command timed out\b|no such file or directory\b|(?:old_string|target|search block).*?not found|patch failed\b|hunk failed\b|cannot (?:read|write|edit|open|create|delete)\b|syntaxerror:|indentationerror:)/i;

const UPSTREAM_KINDS = new Set(["anthropic", "openai", "ollama"]);
const isRetryableStatus = (s) => s === 408 || s === 429 || (s >= 500 && s <= 599);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Sleep that wakes early when the client disconnects (signal.wakers). */
const sleepAbortable = (ms, signal) =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      signal.wakers.delete(done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.wakers.add(done);
  });
const round1 = (n) => Math.round(n * 10) / 10;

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

/** Protocol spoken by the CLIENT, derived from the request path. */
function detectClientKind(urlPath) {
  if (urlPath.includes("/messages")) return "anthropic";
  if (parseGeminiPath(urlPath)) return "gemini";
  if (/^\/v1beta\/models$/.test(urlPath)) return "gemini_models";
  if (urlPath.endsWith("/chat/completions")) return "openai_chat";
  if (urlPath.endsWith("/responses")) return "openai_responses";
  if (urlPath.includes("/api/chat") || urlPath.includes("/api/generate")) return "ollama";
  if (urlPath === "/models" || urlPath === "/v1/models") return "models";
  return "other";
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

/** Parses Retry-After (seconds or HTTP date) into milliseconds, or null when absent/invalid. */
export function parseRetryAfter(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const t = Date.parse(String(value));
  if (Number.isNaN(t)) return null;
  return Math.max(0, t - Date.now());
}

function legacyTarget(rawUrl, upstreamUrl) {
  const target = new URL(rawUrl.replace(/^\/+/, ""), upstreamUrl + "/");
  const upstreamBase = new URL(upstreamUrl);
  if (upstreamBase.pathname !== "/" && rawUrl.startsWith(upstreamBase.pathname)) {
    target.pathname = rawUrl.split("?")[0];
  }
  return target;
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    const parts = [];
    stream.on("data", (c) => parts.push(c));
    stream.on("end", () => resolve(Buffer.concat(parts)));
    stream.on("error", reject);
  });
}

function sendClientError(res, clientKind, status, message) {
  res.writeHead(status, { "content-type": "application/json" });
  const body =
    clientKind === "gemini" || clientKind === "gemini_models"
      ? geminiErrorBody(status, message)
      : errorBodyFor(clientKind === "anthropic" ? "anthropic" : "openai", status, message);
  res.end(JSON.stringify(body));
}

export class TelemetryProxy {
  /**
   * @param {object} opts
   * @param {string} opts.upstreamUrl base URL of the upstream (for openai/ollama, the /v1 base)
   * @param {string} [opts.apiKey] real key, injected into upstream requests
   * @param {"anthropic"|"openai"|"ollama"} [opts.upstreamKind="anthropic"]
   * @param {{primary?: string, subagent?: string}} [opts.modelMap] model rewrite for non-anthropic upstreams
   * @param {object} [opts.extraBody] object merged into upstream JSON request bodies
   */
  constructor({
    upstreamUrl,
    apiKey = "",
    logFile = null,
    enforceEffort = null,
    upstreamKind = "anthropic",
    modelMap = null,
    extraBody = null,
    maxRetries = Infinity,
    maxRetryWaitMs = 60000,
    stateFile = null,
  }) {
    if (!UPSTREAM_KINDS.has(upstreamKind)) {
      throw new Error(`upstreamKind inválido: "${upstreamKind}" (use anthropic | openai | ollama)`);
    }
    this.upstreamKind = upstreamKind;
    let base = upstreamUrl.replace(/\/+$/, "");
    if (upstreamKind === "ollama" && !/\/v1$/.test(base)) base += "/v1";
    this.upstreamUrl = base;
    this.upstreamApiKind = upstreamKind === "anthropic" ? "anthropic" : "openai_chat";
    this.apiKey = apiKey;
    this.logFile = logFile;
    this.enforceEffort = enforceEffort;
    this.modelMap = modelMap;
    this.extraBody = extraBody;
    this.maxRetries = maxRetries;
    this.maxRetryWaitMs = maxRetryWaitMs;
    this.currentTaskId = "default";
    this.eventsByTask = new Map();
    this.seenToolOutcomesByTask = new Map();
    this.apiIntervalsByTask = new Map();
    this.inFlight = 0;
    this.stateFile = stateFile;
    this._heartbeat = null;
    this.server = null;
    this.url = null;
  }

  _apiOpen(taskId, startMs) {
    if (!this.apiIntervalsByTask.has(taskId)) this.apiIntervalsByTask.set(taskId, []);
    const iv = { start: startMs, end: null };
    this.apiIntervalsByTask.get(taskId).push(iv);
    this.inFlight++;
    this._onInFlightChange();
    return iv;
  }

  _apiClose(iv) {
    if (iv.end !== null) return;
    iv.end = performance.now();
    this.inFlight--;
    this._onInFlightChange();
  }

  /** União dos intervalos de requisições de geração de uma task (ms). Em voo conta até `now`. */
  apiTimeMs(taskId, now = performance.now()) {
    const list = (this.apiIntervalsByTask.get(taskId) || [])
      .map((iv) => [iv.start, iv.end ?? now])
      .filter(([s, e]) => e > s)
      .sort((a, b) => a[0] - b[0]);
    let total = 0;
    let curS = null;
    let curE = null;
    for (const [s, e] of list) {
      if (curE === null || s > curE) {
        if (curE !== null) total += curE - curS;
        curS = s;
        curE = e;
      } else if (e > curE) {
        curE = e;
      }
    }
    if (curE !== null) total += curE - curS;
    return total;
  }

  /** Estado usado pelo runner TUI e pelo wall-clock: requisições em voo e tempo de API excluído (task atual). */
  apiState() {
    return {
      in_flight: this.inFlight,
      excluded_s: Math.round((this.apiTimeMs(this.currentTaskId) / 1000) * 1000) / 1000,
    };
  }

  _onInFlightChange() {
    this._writeState();
    if (this.inFlight > 0 && !this._heartbeat) {
      this._heartbeat = setInterval(() => this._writeState(), 1000);
      this._heartbeat.unref?.();
    } else if (this.inFlight === 0 && this._heartbeat) {
      clearInterval(this._heartbeat);
      this._heartbeat = null;
    }
  }

  _writeState() {
    if (!this.stateFile) return;
    try {
      fs.writeFileSync(this.stateFile, JSON.stringify({ ...this.apiState(), updated_at: new Date().toISOString() }), "utf8");
    } catch {
      // Non-fatal: runner keeps its last known value
    }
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
    if (this._heartbeat) clearInterval(this._heartbeat);
    this._heartbeat = null;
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
      this._route(req, res, Buffer.concat(reqChunks), taskId, t0).catch((err) => {
        // Never finish a broken response as if it were complete: drop the connection so the agent retries.
        res.destroy();
      });
    });
  }

  _mapModel(model) {
    const m = model.replace(/^bench[:/]/, "");
    if (!this.modelMap) return m;
    const { primary, subagent } = this.modelMap;
    if (m === primary || (subagent && m === subagent)) return m;
    if (subagent && /haiku|mini|nano|small/i.test(m)) return subagent;
    return primary || m;
  }

  async _route(req, res, bodyIn, taskId, t0) {
    const method = req.method || "GET";
    const rawUrl = req.url || "/";
    const urlPath = rawUrl.split("?")[0];
    const clientKind = detectClientKind(urlPath);
    const isAnthropicUpstream = this.upstreamKind === "anthropic";

    let reqJson = null;
    if (bodyIn.length > 0 && (req.headers["content-type"] || "").includes("json")) {
      try {
        reqJson = JSON.parse(bodyIn.toString("utf8"));
      } catch {
        reqJson = null;
      }
    }
    const gemini = clientKind === "gemini" || clientKind === "gemini_models";
    if (gemini && isAnthropicUpstream) {
      return sendClientError(res, clientKind, 400, "Protocolo Gemini só é suportado com upstream openai/ollama (não anthropic).");
    }
    const geminiRoute = clientKind === "gemini" ? parseGeminiPath(urlPath) : null;
    if (geminiRoute) {
      if (method === "POST" && geminiRoute.op === "countTokens") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(geminiCountTokens(reqJson)));
        return;
      }
      if (method !== "POST" || reqJson === null) {
        return sendClientError(res, "gemini", 400, "Requisição Gemini sem corpo JSON válido.");
      }
      reqJson = geminiRequestToOpenAI(reqJson, {
        model: geminiRoute.model,
        stream: geminiRoute.op === "streamGenerateContent",
      });
    }
    const reqModel = typeof reqJson?.model === "string" ? reqJson.model : "unknown";

    if (clientKind === "openai_responses" && isAnthropicUpstream) {
      return sendClientError(res, "openai", 400, "OpenAI Responses API só é traduzida para upstream openai/ollama (não anthropic).");
    }
    if (clientKind === "ollama" && !isAnthropicUpstream) {
      return sendClientError(res, "openai", 400, "Ollama nativo não é traduzido pelo proxy; use /v1/chat/completions.");
    }
    if (!isAnthropicUpstream) {
      if (method === "POST" && urlPath.endsWith("/messages/count_tokens")) {
        const estimate = Math.ceil(JSON.stringify(reqJson ?? {}).length / 4);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: estimate }));
        return;
      }
    }

    if (reqJson) {
      const seen = this.seenToolOutcomesByTask.get(taskId) || new Map();
      this.seenToolOutcomesByTask.set(taskId, seen);
      const outcomeSrc = clientKind === "openai_responses" ? responsesRequestToChat(reqJson) : reqJson;
      for (const outcome of extractToolOutcomesFromRequest(outcomeSrc)) {
        if (!seen.has(outcome.id)) seen.set(outcome.id, outcome);
      }
    }

    const translateWanted = isAnthropicUpstream
      ? clientKind === "openai_chat"
      : clientKind === "anthropic" || clientKind === "gemini" || clientKind === "openai_responses";
    const translate = translateWanted && method === "POST" && reqJson !== null;
    const record = (clientKind !== "models" && clientKind !== "gemini_models") || isAnthropicUpstream;
    // Generation requests count as "API time" from arrival until the response ends (or the client leaves).
    const apiIv = record ? this._apiOpen(taskId, t0) : null;
    const signal = { aborted: false, req: null, wakers: new Set() };
    res.once("close", () => {
      if (apiIv) this._apiClose(apiIv);
      if (!res.writableFinished) {
        signal.aborted = true;
        signal.req?.destroy();
        for (const wake of [...signal.wakers]) wake();
      }
    });

    if (!isAnthropicUpstream && !translate && clientKind === "other") {
      return sendClientError(res, "openai", 404, `Rota não suportada pelo proxy para upstream ${this.upstreamKind}: ${urlPath}`);
    }
    if (!isAnthropicUpstream && !translate && clientKind === "anthropic") {
      return sendClientError(res, "anthropic", 400, "Requisição Anthropic sem corpo JSON válido.");
    }

    const clientEffort =
      clientKind === "anthropic" && method === "POST" ? reqJson?.output_config?.effort ?? null : null;
    let effectiveEffort = null;

    // Build the upstream body
    let sendJson = null;
    let modified = false;
    if (reqJson && method === "POST") {
      if (translate) {
        if (clientKind === "gemini") sendJson = { ...reqJson };
        else if (clientKind === "openai_responses") sendJson = responsesRequestToChat(reqJson);
        else sendJson = isAnthropicUpstream ? openAIToAnthropicRequest(reqJson) : anthropicToOpenAIRequest(reqJson);
        modified = true;
      } else {
        sendJson = { ...reqJson };
      }

      if (!isAnthropicUpstream && typeof sendJson.model === "string") {
        const mapped = this._mapModel(sendJson.model);
        if (mapped !== sendJson.model) {
          sendJson.model = mapped;
          modified = true;
        }
      }

      if (isAnthropicUpstream && (translate || clientKind === "anthropic") && urlPath.includes("/messages")) {
        if (this.enforceEffort && this.enforceEffort !== "off") {
          sendJson.output_config = { ...(sendJson.output_config || {}), effort: this.enforceEffort };
          effectiveEffort = this.enforceEffort;
          modified = true;
        } else {
          effectiveEffort = clientEffort;
        }
      }

      if (!isAnthropicUpstream && sendJson.stream === true) {
        sendJson.stream_options = { ...(sendJson.stream_options || {}), include_usage: true };
        modified = true;
      }

      if (this.extraBody && typeof this.extraBody === "object") {
        Object.assign(sendJson, this.extraBody);
        modified = true;
      }
    }
    const body = modified ? Buffer.from(JSON.stringify(sendJson), "utf8") : bodyIn;

    // Upstream target
    let target;
    if (isAnthropicUpstream) {
      target = translate ? new URL(`${this.upstreamUrl}/v1/messages`) : legacyTarget(rawUrl, this.upstreamUrl);
    } else {
      const isModels = clientKind === "models" || clientKind === "gemini_models";
      target = new URL(`${this.upstreamUrl}/${isModels ? "models" : "chat/completions"}`);
    }

    const headers = this._buildHeaders(req, target, { translate, bodyLen: body.length, modified });

    await this._forward(req, res, {
      signal,
      target,
      method,
      headers,
      body,
      translate,
      clientKind,
      taskId,
      t0,
      reqModel,
      clientEffort,
      effectiveEffort,
      customNames: clientKind === "openai_responses" ? customToolNames(reqJson?.tools) : new Set(),
      record,
      gemini: geminiRoute
        ? {
            stream: geminiRoute.op === "streamGenerateContent",
            sse: new URL(rawUrl, "http://localhost").searchParams.get("alt") === "sse",
          }
        : null,
      geminiModels: clientKind === "gemini_models",
    });
  }

  _buildHeaders(req, target, { translate, bodyLen, modified }) {
    const headers = { ...req.headers };
    delete headers["x-goog-api-key"];
    delete headers.host;
    delete headers["content-length"];
    delete headers["accept-encoding"];
    headers.host = target.host;
    headers["content-length"] = String(bodyLen);
    if (modified) headers["content-type"] = "application/json";

    if (this.upstreamKind !== "anthropic" || translate) {
      // Agent-side keys are fake: always replace them with the real key (or drop them).
      delete headers.authorization;
      delete headers["x-api-key"];
      if (this.upstreamKind !== "anthropic") {
        for (const k of Object.keys(headers)) {
          if (k.startsWith("anthropic-")) delete headers[k];
        }
      } else if (!headers["anthropic-version"]) {
        headers["anthropic-version"] = "2023-06-01";
      }
      if (this.apiKey) {
        if (this.upstreamKind === "anthropic") headers["x-api-key"] = this.apiKey;
        else headers.authorization = `Bearer ${this.apiKey}`;
      }
    } else if (this.apiKey && !headers.authorization && !headers["x-api-key"]) {
      headers["x-api-key"] = this.apiKey;
    }
    return headers;
  }

  _rawRequest(target, method, headers, body, signal) {
    return new Promise((resolve, reject) => {
      const mod = target.protocol === "https:" ? https : http;
      const r = mod.request(target, { method, headers }, resolve);
      signal.req = r;
      // Silent socket for 10 min = hung upstream: abort so the retry loop (or the agent) tries again.
      r.setTimeout(600000, () => r.destroy(new Error("upstream idle timeout")));
      r.on("error", reject);
      r.end(body);
    });
  }

  /** Exponential backoff capped at maxRetryWaitMs; a valid Retry-After (under the cap) takes precedence. */
  _backoffMs(retries, retryAfterMs) {
    if (retryAfterMs !== null && retryAfterMs !== undefined) return Math.min(this.maxRetryWaitMs, retryAfterMs);
    return Math.min(this.maxRetryWaitMs, 500 * 2 ** Math.min(retries, 30));
  }

  /**
   * Sends upstream. Retries 408/429/5xx and network errors with backoff (unbounded by default).
   * Stops only when the client disconnects (returns {aborted: true}).
   */
  async _sendUpstream(c) {
    const { signal } = c;
    let retries = 0;
    let waitMs = 0;
    for (;;) {
      if (signal.aborted) return { aborted: true, retries, waitMs };
      let up;
      try {
        up = await this._rawRequest(c.target, c.method, c.headers, c.body, signal);
      } catch (err) {
        if (signal.aborted) return { aborted: true, retries, waitMs };
        if (retries >= this.maxRetries) throw err;
        const wait = this._backoffMs(retries, null);
        retries++;
        waitMs += wait;
        await sleepAbortable(wait, signal);
        continue;
      }
      if (isRetryableStatus(up.statusCode) && retries < this.maxRetries) {
        up.resume();
        const wait = this._backoffMs(retries, parseRetryAfter(up.headers["retry-after"]));
        retries++;
        waitMs += wait;
        await sleepAbortable(wait, c.signal);
        continue;
      }
      return { up, retries, waitMs };
    }
  }

  async _forward(req, res, c) {
    let exchange;
    try {
      exchange = await this._sendUpstream(c);
    } catch (err) {
      this._pushEvent(c, { status: 502, raw: Buffer.alloc(0), firstByteMs: null, proxyError: err.message });
      if (!c.translate && c.clientKind === "anthropic") {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "proxy_upstream_error", message: err.message }));
      } else {
        sendClientError(res, c.clientKind, 502, err.message);
      }
      return;
    }

    if (exchange.aborted) return;
    const { up, retries, waitMs } = exchange;
    const status = up.statusCode || 502;
    const raws = [];
    let firstByteMs = null;
    const markFirst = () => {
      if (firstByteMs === null) firstByteMs = round1(performance.now() - c.t0 - waitMs);
    };
    const finish = () => this._pushEvent(c, { status, raw: Buffer.concat(raws), firstByteMs, retries, waitMs });
    // Upstream died mid-response (headers may already be sent): destroy the client connection, never end it as complete.
    up.on("close", () => {
      if (!up.complete) res.destroy();
    });

    const upHeaders = { ...up.headers };
    delete upHeaders["content-length"];

    if (c.geminiModels) {
      const buf = await readAll(up);
      raws.push(buf);
      markFirst();
      finish();
      if (status >= 400) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(geminiErrorFromRaw(status, buf.toString("utf8"))));
        return;
      }
      let listed;
      try {
        listed = openAIModelsToGemini(JSON.parse(buf.toString("utf8")));
      } catch {
        listed = geminiErrorBody(502, "upstream /models não retornou JSON");
      }
      res.writeHead(listed.error ? 502 : status, { "content-type": "application/json" });
      res.end(JSON.stringify(listed));
      return;
    }

    // Passthrough (no protocol translation): stream bytes through unchanged.
    if (!c.translate) {
      res.writeHead(status, upHeaders);
      up.on("data", (chunk) => {
        markFirst();
        raws.push(chunk);
        res.write(chunk);
      });
      up.on("end", () => {
        res.end();
        finish();
      });
      return;
    }

    const clientFormat = c.clientKind === "anthropic" ? "anthropic" : "openai";
    const responsesClient = c.clientKind === "openai_responses";

    if (status >= 400) {
      const buf = await readAll(up);
      raws.push(buf);
      markFirst();
      const message = extractErrorMessage(buf.toString("utf8"));
      res.writeHead(status, { "content-type": "application/json" });
      const errBody = c.gemini ? geminiErrorBody(status, message) : errorBodyFor(clientFormat, status, message);
      res.end(JSON.stringify(errBody));
      finish();
      return;
    }

    const isSse = String(up.headers["content-type"] || "").includes("event-stream");
    if (isSse && c.gemini) {
      // Gemini stream: `data:` events with alt=sse; otherwise one JSON array (as the real API does).
      const tr = new GeminiStreamFromOpenAI({ model: c.reqModel });
      const decoder = new StringDecoder("utf8");
      const items = [];
      let headSent = false;
      const sendObjs = (objs) => {
        for (const o of objs) {
          if (!c.gemini.sse) {
            items.push(o);
            continue;
          }
          if (!headSent) {
            res.writeHead(status, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            headSent = true;
          }
          res.write(`data: ${JSON.stringify(o)}\r\n\r\n`);
        }
      };
      up.on("data", (chunk) => {
        markFirst();
        raws.push(chunk);
        sendObjs(tr.feed(decoder.write(chunk)));
      });
      up.on("end", () => {
        sendObjs(tr.feed(decoder.end()));
        sendObjs(tr.finish());
        if (c.gemini.sse) {
          if (!headSent) res.writeHead(status, { "content-type": "text/event-stream" });
          res.end();
        } else {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(items));
        }
        finish();
      });
      return;
    }
    if (isSse) {
      res.writeHead(status, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const tr =
        responsesClient
          ? new ResponsesStreamFromChat({ model: c.reqModel, customNames: c.customNames })
          : this.upstreamKind === "anthropic"
            ? new AnthropicToOpenAIStream({ model: c.reqModel })
            : new OpenAIToAnthropicStream({ model: c.reqModel });
      const decoder = new StringDecoder("utf8");
      up.on("data", (chunk) => {
        markFirst();
        raws.push(chunk);
        const out = tr.feed(decoder.write(chunk));
        if (out) res.write(out);
      });
      up.on("end", () => {
        const out = tr.feed(decoder.end()) + tr.finish();
        if (out) res.write(out);
        res.end();
        finish();
      });
      return;
    }

    const buf = await readAll(up);
    raws.push(buf);
    markFirst();
    let translated;
    try {
      const parsed = JSON.parse(buf.toString("utf8"));
      if (c.gemini) translated = openAIResponseToGemini(parsed, c.reqModel);
      else if (responsesClient) translated = chatResponseToResponses(parsed, { model: c.reqModel, customNames: c.customNames });
      else
        translated =
          this.upstreamKind === "anthropic"
            ? anthropicResponseToOpenAI(parsed)
            : openAIResponseToAnthropic(parsed, c.reqModel);
    } catch {
      res.writeHead(status, upHeaders);
      res.end(buf);
      finish();
      return;
    }
    if (responsesClient) {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(translated));
      finish();
      return;
    }
    if (c.gemini?.stream && c.gemini.sse) {
      res.writeHead(status, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify(translated)}\r\n\r\n`);
    } else {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(c.gemini?.stream ? [translated] : translated));
    }
    finish();
  }

  _pushEvent(c, { status, raw, firstByteMs, retries = 0, waitMs = 0, proxyError = null }) {
    if (!c.record) return;
    const latencyMs = round1(performance.now() - c.t0 - waitMs);
    const parsed = parseSseAndJsonResponse(raw, this.upstreamApiKind);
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
      task_id: c.taskId,
      timestamp: new Date().toISOString(),
      model: parsed.model || c.reqModel,
      api_kind: this.upstreamApiKind,
      client_api_kind: c.clientKind,
      status,
      latency_ms: latencyMs,
      ttft_ms: firstByteMs,
      client_effort: c.clientEffort,
      effective_effort: c.effectiveEffort,
      retries,
      retry_wait_ms: round1(waitMs),
      ...usage,
      emitted_tool_calls: parsed.emittedCalls,
      malformed_json: parsed.malformedJson,
    };
    if (proxyError) event.proxy_error = proxyError;

    if (!this.eventsByTask.has(c.taskId)) this.eventsByTask.set(c.taskId, []);
    this.eventsByTask.get(c.taskId).push(event);

    if (this.logFile) {
      try {
        fs.appendFileSync(this.logFile, JSON.stringify(event) + "\n", "utf8");
      } catch {
        // Non-fatal
      }
    }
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
    let retriesTotal = 0;
    let retryWaitMs = 0;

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
      retriesTotal += ev.retries || 0;
      retryWaitMs += ev.retry_wait_ms || 0;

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
        retries: ev.retries || 0,
        retry_wait_ms: ev.retry_wait_ms || 0,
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
      effort_enforced: Boolean(this.upstreamKind === "anthropic" && this.enforceEffort && this.enforceEffort !== "off"),
      api_wait_s: Math.round((apiWaitMs / 1000) * 1000) / 1000,
      api_time_s: Math.round((this.apiTimeMs(taskId) / 1000) * 1000) / 1000,
      api_errors: errors,
      retries: retriesTotal,
      retry_wait_ms: round1(retryWaitMs),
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
