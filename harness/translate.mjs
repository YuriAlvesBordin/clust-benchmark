/**
 * Zero-dependency, pure translators between Anthropic Messages API and OpenAI Chat
 * Completions API (requests, JSON responses, and SSE streams). Used by the telemetry
 * proxy when the client protocol differs from the upstream protocol.
 *
 * OpenAI Responses API is intentionally NOT translated.
 */
import crypto from "node:crypto";

const ANTHROPIC_STOP_TO_OPENAI = {
  end_turn: "stop",
  stop_sequence: "stop",
  max_tokens: "length",
  tool_use: "tool_calls",
};

const OPENAI_FINISH_TO_ANTHROPIC = {
  stop: "end_turn",
  length: "max_tokens",
  tool_calls: "tool_use",
  function_call: "tool_use",
  content_filter: "end_turn",
};

const ANTHROPIC_ERROR_TYPES = {
  400: "invalid_request_error",
  401: "authentication_error",
  403: "permission_error",
  404: "not_found_error",
  413: "request_too_large",
  429: "rate_limit_error",
  529: "overloaded_error",
};

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString("hex")}`;
}

/** Normalizes string / block-array / single-object content into an array of blocks. */
export function blocksOf(content) {
  if (content === null || content === undefined) return [];
  if (typeof content === "string") return content.length ? [{ type: "text", text: content }] : [];
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === "string" ? { type: "text", text: b } : b))
      .filter((b) => b && typeof b === "object");
  }
  if (typeof content === "object") return [content];
  return [{ type: "text", text: String(content) }];
}

function textOf(blocks) {
  return blocks
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function anthropicSystemText(system) {
  if (typeof system === "string") return system;
  if (Array.isArray(system)) {
    return system
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

function toolResultText(block) {
  let text = textOf(blocksOf(block.content));
  if (block.is_error === true) text = `Error: ${text}`;
  return text;
}

function anthropicImageToOpenAI(block) {
  const s = block.source || {};
  const url = s.type === "base64" ? `data:${s.media_type};base64,${s.data}` : s.url;
  return { type: "image_url", image_url: { url } };
}

function openAIImageToAnthropic(part) {
  const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url || "";
  const m = /^data:([^;]+);base64,(.*)$/s.exec(url);
  if (m) return { type: "image", source: { type: "base64", media_type: m[1], data: m[2] } };
  return { type: "image", source: { type: "url", url } };
}

function parseArgs(s) {
  if (s && typeof s === "object" && !Array.isArray(s)) return s;
  if (typeof s !== "string" || !s.trim()) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

export function anthropicStopToOpenAI(stop) {
  return ANTHROPIC_STOP_TO_OPENAI[stop] ?? "stop";
}

export function openAIFinishToAnthropic(finish, hasToolUse = false) {
  return OPENAI_FINISH_TO_ANTHROPIC[finish] ?? (hasToolUse ? "tool_use" : "end_turn");
}

/** OpenAI usage -> Anthropic usage (input_tokens excludes cached tokens). */
export function openAIUsageToAnthropic(u) {
  const prompt = Number(u?.prompt_tokens ?? 0);
  const cached = Number(u?.prompt_tokens_details?.cached_tokens ?? 0);
  return {
    input_tokens: Math.max(0, prompt - cached),
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: cached,
    output_tokens: Number(u?.completion_tokens ?? 0),
  };
}

/** Anthropic usage -> OpenAI usage (prompt_tokens includes cached tokens). */
export function anthropicUsageToOpenAI(u) {
  const input = Number(u?.input_tokens || 0);
  const cacheRead = Number(u?.cache_read_input_tokens || 0);
  const cacheCreate = Number(u?.cache_creation_input_tokens || 0);
  const out = Number(u?.output_tokens || 0);
  const prompt = input + cacheRead + cacheCreate;
  return {
    prompt_tokens: prompt,
    completion_tokens: out,
    total_tokens: prompt + out,
    prompt_tokens_details: { cached_tokens: cacheRead },
  };
}

/** Anthropic Messages request -> OpenAI Chat Completions request. */
export function anthropicToOpenAIRequest(req) {
  const messages = [];
  const sys = anthropicSystemText(req.system);
  if (sys) messages.push({ role: "system", content: sys });

  for (const msg of req.messages || []) {
    const blocks = blocksOf(msg.content);
    if (msg.role === "assistant") {
      const text = textOf(blocks);
      const toolCalls = blocks
        .filter((b) => b.type === "tool_use")
        .map((b) => ({
          id: b.id,
          type: "function",
          function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
        }));
      const out = { role: "assistant", content: text || (toolCalls.length ? null : "") };
      if (toolCalls.length) out.tool_calls = toolCalls;
      messages.push(out);
      continue;
    }

    // user: tool results first, then the remaining text/image content of the same turn
    for (const b of blocks) {
      if (b.type === "tool_result") {
        messages.push({ role: "tool", tool_call_id: b.tool_use_id, content: toolResultText(b) });
      }
    }
    const parts = [];
    for (const b of blocks) {
      if (b.type === "text" && typeof b.text === "string") parts.push({ type: "text", text: b.text });
      else if (b.type === "image") parts.push(anthropicImageToOpenAI(b));
    }
    if (parts.length) {
      const allText = parts.every((p) => p.type === "text");
      messages.push({ role: msg.role || "user", content: allText ? parts.map((p) => p.text).join("\n") : parts });
    }
  }

  const body = { model: req.model, messages };

  const tools = (req.tools || []).filter((t) => t && t.input_schema && typeof t.name === "string");
  if (tools.length) {
    body.tools = tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description || "", parameters: t.input_schema },
    }));
    const tc = req.tool_choice;
    if (tc && typeof tc === "object") {
      if (tc.type === "auto") body.tool_choice = "auto";
      else if (tc.type === "any") body.tool_choice = "required";
      else if (tc.type === "none") body.tool_choice = "none";
      else if (tc.type === "tool" && tc.name) body.tool_choice = { type: "function", function: { name: tc.name } };
    }
  }

  if (req.max_tokens !== undefined) body.max_tokens = req.max_tokens;
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.top_p !== undefined) body.top_p = req.top_p;
  if (Array.isArray(req.stop_sequences) && req.stop_sequences.length) body.stop = req.stop_sequences;
  if (req.stream !== undefined) {
    body.stream = Boolean(req.stream);
    if (body.stream) body.stream_options = { include_usage: true };
  }
  return body;
}

/** OpenAI Chat Completions request -> Anthropic Messages request. */
export function openAIToAnthropicRequest(req, { defaultMaxTokens = 8192 } = {}) {
  const systemParts = [];
  const messages = [];
  const pushMsg = (role, content) => {
    if (!content.length) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content = last.content.concat(content);
    else messages.push({ role, content: [...content] });
  };

  for (const msg of req.messages || []) {
    if (msg.role === "system" || msg.role === "developer") {
      const t = textOf(blocksOf(msg.content));
      if (t) systemParts.push(t);
      continue;
    }
    if (msg.role === "assistant") {
      const content = [];
      const t = textOf(blocksOf(msg.content));
      if (t) content.push({ type: "text", text: t });
      for (const tc of msg.tool_calls || []) {
        content.push({
          type: "tool_use",
          id: tc.id,
          name: tc.function?.name || "unknown",
          input: parseArgs(tc.function?.arguments),
        });
      }
      pushMsg("assistant", content);
      continue;
    }
    if (msg.role === "tool") {
      pushMsg("user", [
        { type: "tool_result", tool_use_id: msg.tool_call_id, content: textOf(blocksOf(msg.content)) },
      ]);
      continue;
    }
    const content = [];
    for (const p of blocksOf(msg.content)) {
      if (p.type === "text" && typeof p.text === "string") content.push({ type: "text", text: p.text });
      else if (p.type === "image_url") content.push(openAIImageToAnthropic(p));
    }
    pushMsg("user", content);
  }

  const body = {
    model: req.model,
    max_tokens: req.max_tokens ?? req.max_completion_tokens ?? defaultMaxTokens,
    messages,
  };
  const sys = systemParts.join("\n");
  if (sys) body.system = sys;

  const tools = (req.tools || [])
    .filter((t) => t?.type === "function" && t.function?.name)
    .map((t) => ({
      name: t.function.name,
      description: t.function.description || "",
      input_schema: t.function.parameters || { type: "object", properties: {} },
    }));
  if (tools.length) {
    body.tools = tools;
    const tc = req.tool_choice;
    if (tc === "auto") body.tool_choice = { type: "auto" };
    else if (tc === "required") body.tool_choice = { type: "any" };
    else if (tc === "none") body.tool_choice = { type: "none" };
    else if (tc && typeof tc === "object" && tc.function?.name) {
      body.tool_choice = { type: "tool", name: tc.function.name };
    }
  }

  if (typeof req.temperature === "number") body.temperature = req.temperature;
  if (typeof req.top_p === "number") body.top_p = req.top_p;
  if (req.stop !== undefined && req.stop !== null) {
    body.stop_sequences = Array.isArray(req.stop) ? req.stop : [String(req.stop)];
  }
  if (req.stream !== undefined) body.stream = Boolean(req.stream);
  return body;
}

/** OpenAI Chat completion JSON -> Anthropic Message JSON. reasoning_content is dropped. */
export function openAIResponseToAnthropic(resp, fallbackModel = null) {
  const choice = resp?.choices?.[0] || {};
  const msg = choice.message || {};
  const content = [];
  const text =
    typeof msg.content === "string" ? msg.content : Array.isArray(msg.content) ? textOf(msg.content) : "";
  if (text) content.push({ type: "text", text });
  for (const tc of msg.tool_calls || []) {
    content.push({
      type: "tool_use",
      id: tc.id || newId("toolu"),
      name: tc.function?.name || "unknown",
      input: parseArgs(tc.function?.arguments),
    });
  }
  const hasToolUse = content.some((b) => b.type === "tool_use");
  return {
    id: newId("msg"),
    type: "message",
    role: "assistant",
    model: resp?.model || fallbackModel,
    content,
    stop_reason: openAIFinishToAnthropic(choice.finish_reason, hasToolUse),
    stop_sequence: null,
    usage: openAIUsageToAnthropic(resp?.usage),
  };
}

/** Anthropic Message JSON -> OpenAI Chat completion JSON. */
export function anthropicResponseToOpenAI(resp) {
  const blocks = Array.isArray(resp?.content) ? resp.content : [];
  const text = blocks
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
  const toolCalls = blocks
    .filter((b) => b?.type === "tool_use")
    .map((b) => ({
      id: b.id,
      type: "function",
      function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
    }));
  const message = { role: "assistant", content: text || (toolCalls.length ? null : "") };
  if (toolCalls.length) message.tool_calls = toolCalls;
  return {
    id: newId("chatcmpl"),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: resp?.model ?? null,
    choices: [{ index: 0, message, finish_reason: anthropicStopToOpenAI(resp?.stop_reason) }],
    usage: anthropicUsageToOpenAI(resp?.usage),
  };
}

/** Builds an error body in the client's protocol. */
export function errorBodyFor(clientKind, status, message) {
  if (clientKind === "anthropic") {
    return {
      type: "error",
      error: { type: ANTHROPIC_ERROR_TYPES[status] || "api_error", message },
    };
  }
  return { error: { message, type: "api_error", code: status } };
}

/** Extracts a human-readable message from an upstream error body. */
export function extractErrorMessage(raw) {
  const text = String(raw || "");
  try {
    const o = JSON.parse(text);
    const msg =
      (typeof o?.error === "string" ? o.error : null) || o?.error?.message || o?.message || null;
    if (msg) return String(msg).slice(0, 1000);
  } catch {
    // Not JSON
  }
  return text.slice(0, 1000) || "upstream error";
}

function sse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Splits incoming text into complete lines, holding partial lines across chunks. */
class LineSplitter {
  constructor() {
    this.buf = "";
  }

  push(chunk) {
    this.buf += chunk;
    const lines = this.buf.split(/\r?\n/);
    this.buf = lines.pop();
    return lines;
  }

  flush() {
    const rest = this.buf;
    this.buf = "";
    return rest ? [rest] : [];
  }
}

function dataPayload(line) {
  const m = /^data:\s?(.*)$/.exec(line.trim());
  if (!m) return null;
  const payload = m[1].trim();
  if (!payload || payload === "[DONE]") return null;
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

/**
 * Incremental OpenAI Chat SSE -> Anthropic Messages SSE.
 * Assumes tool calls arrive sequentially (each one completes before the next starts),
 * which is how OpenAI-compatible servers stream them in practice.
 */
export class OpenAIToAnthropicStream {
  constructor({ model = null } = {}) {
    this.model = model;
    this.id = newId("msg");
    this.split = new LineSplitter();
    this.started = false;
    this.finished = false;
    this.blockIndex = -1;
    this.openBlock = null; // { index, key }
    this.toolKeys = new Set();
    this.hasToolUse = false;
    this.stopReason = null;
    this.usage = null;
  }

  feed(text) {
    let out = "";
    for (const line of this.split.push(text)) out += this._line(line);
    return out;
  }

  finish() {
    let out = "";
    for (const line of this.split.flush()) out += this._line(line);
    return out + this._finish();
  }

  _line(line) {
    const ev = dataPayload(line);
    if (!ev || typeof ev !== "object") return "";
    let out = this._start(ev);
    if (ev.usage) this.usage = ev.usage;
    const ch = ev.choices?.[0];
    if (!ch) return out;
    const d = ch.delta || {};
    if (typeof d.content === "string" && d.content.length) {
      out += this._openBlock("text", { type: "text", text: "" });
      out += sse("content_block_delta", {
        type: "content_block_delta",
        index: this.openBlock.index,
        delta: { type: "text_delta", text: d.content },
      });
    }
    for (const tc of d.tool_calls || []) out += this._toolDelta(tc);
    if (ch.finish_reason) this.stopReason = ch.finish_reason;
    return out;
  }

  _start(ev) {
    if (this.started) return "";
    this.started = true;
    if (typeof ev.id === "string" && ev.id) this.id = ev.id;
    if (typeof ev.model === "string") this.model = ev.model;
    return sse("message_start", {
      type: "message_start",
      message: {
        id: this.id,
        type: "message",
        role: "assistant",
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  _openBlock(key, contentBlock) {
    if (this.openBlock && this.openBlock.key === key) return "";
    let out = this._closeBlock();
    this.blockIndex++;
    this.openBlock = { index: this.blockIndex, key };
    out += sse("content_block_start", {
      type: "content_block_start",
      index: this.blockIndex,
      content_block: contentBlock,
    });
    return out;
  }

  _closeBlock() {
    if (!this.openBlock) return "";
    const idx = this.openBlock.index;
    this.openBlock = null;
    return sse("content_block_stop", { type: "content_block_stop", index: idx });
  }

  _toolDelta(tc) {
    const key = `tool:${tc.index ?? 0}`;
    let out = "";
    if (!this.toolKeys.has(key)) {
      this.toolKeys.add(key);
      this.hasToolUse = true;
      out += this._openBlock(key, {
        type: "tool_use",
        id: tc.id || newId("toolu"),
        name: tc.function?.name || "unknown",
        input: {},
      });
    }
    const args = tc.function?.arguments;
    if (typeof args === "string" && args.length && this.openBlock?.key === key) {
      out += sse("content_block_delta", {
        type: "content_block_delta",
        index: this.openBlock.index,
        delta: { type: "input_json_delta", partial_json: args },
      });
    }
    return out;
  }

  _finish() {
    if (this.finished) return "";
    this.finished = true;
    let out = this._start({});
    out += this._closeBlock();
    const u = openAIUsageToAnthropic(this.usage);
    out += sse("message_delta", {
      type: "message_delta",
      delta: {
        stop_reason: openAIFinishToAnthropic(this.stopReason, this.hasToolUse),
        stop_sequence: null,
      },
      usage: u,
    });
    out += sse("message_stop", { type: "message_stop" });
    return out;
  }
}

/**
 * Incremental Anthropic Messages SSE -> OpenAI Chat SSE.
 */
export class AnthropicToOpenAIStream {
  constructor({ model = null } = {}) {
    this.model = model;
    this.id = newId("chatcmpl");
    this.created = Math.floor(Date.now() / 1000);
    this.split = new LineSplitter();
    this.toolIndexByBlock = new Map();
    this.nextTool = 0;
    this.usage = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
    this.finishSent = false;
    this.finished = false;
  }

  feed(text) {
    let out = "";
    for (const line of this.split.push(text)) out += this._line(line);
    return out;
  }

  finish() {
    let out = "";
    for (const line of this.split.flush()) out += this._line(line);
    return out + this._finish();
  }

  _chunk(delta, finishReason = null) {
    return `data: ${JSON.stringify({
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;
  }

  _line(line) {
    const ev = dataPayload(line);
    if (!ev || typeof ev !== "object") return "";
    switch (ev.type) {
      case "message_start": {
        if (typeof ev.message?.model === "string") this.model = ev.message.model;
        if (typeof ev.message?.id === "string") this.id = ev.message.id;
        const u = ev.message?.usage || {};
        this.usage.input_tokens = Number(u.input_tokens || 0);
        this.usage.cache_read_input_tokens = Number(u.cache_read_input_tokens || 0);
        this.usage.cache_creation_input_tokens = Number(u.cache_creation_input_tokens || 0);
        return this._chunk({ role: "assistant", content: "" });
      }
      case "content_block_start": {
        if (ev.content_block?.type !== "tool_use") return "";
        const idx = this.nextTool++;
        this.toolIndexByBlock.set(ev.index, idx);
        return this._chunk({
          tool_calls: [
            {
              index: idx,
              id: ev.content_block.id,
              type: "function",
              function: { name: ev.content_block.name, arguments: "" },
            },
          ],
        });
      }
      case "content_block_delta": {
        const d = ev.delta || {};
        if (d.type === "text_delta" && typeof d.text === "string") return this._chunk({ content: d.text });
        if (d.type === "input_json_delta" && this.toolIndexByBlock.has(ev.index)) {
          return this._chunk({
            tool_calls: [{ index: this.toolIndexByBlock.get(ev.index), function: { arguments: d.partial_json || "" } }],
          });
        }
        return "";
      }
      case "message_delta": {
        if (ev.usage) this.usage.output_tokens = Number(ev.usage.output_tokens || this.usage.output_tokens);
        this.finishSent = true;
        return this._chunk({}, anthropicStopToOpenAI(ev.delta?.stop_reason));
      }
      case "message_stop":
        return this._finish();
      default:
        return "";
    }
  }

  _finish() {
    if (this.finished) return "";
    this.finished = true;
    let out = this.finishSent ? "" : this._chunk({}, "stop");
    this.finishSent = true;
    const usage = anthropicUsageToOpenAI(this.usage);
    out += `data: ${JSON.stringify({
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices: [],
      usage,
    })}\n\n`;
    out += "data: [DONE]\n\n";
    return out;
  }
}
