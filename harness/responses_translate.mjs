/**
 * OpenAI Responses API <-> Chat Completions translation (zero-dependency).
 *
 * Lets agents that speak /v1/responses (Codex CLI) run against upstreams that only
 * offer Chat Completions (OpenAI-compatible, Ollama, NVIDIA NIM, ...).
 *
 * Request:  responsesRequestToChat(body)
 * Response: chatResponseToResponses(chatJson, {model})            (non-stream)
 *           ResponsesStreamFromChat({model}).feed(text) / finish() (SSE)
 *
 * Notes: reasoning items are dropped; hosted tools (web_search, ...) are ignored; custom
 * (freeform) tools become a function with one string parameter "input" and come back as
 * custom_tool_call; namespace tools are flattened. Custom tool input is not streamed as
 * deltas (emitted complete on output_item.done).
 */
import crypto from "node:crypto";

export const CUSTOM_INPUT_PARAM = "input";

function randId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString("hex")}`;
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n");
}

function convertContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const hasImage = content.some((p) => p?.type === "input_image");
  if (!hasImage) return textOf(content);
  return content
    .map((p) => {
      if (p?.type === "input_image") {
        const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url;
        return url ? { type: "image_url", image_url: { url } } : null;
      }
      if (typeof p?.text === "string") return { type: "text", text: p.text };
      return null;
    })
    .filter(Boolean);
}

function toolOutputText(output) {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) return textOf(output);
  return output == null ? "" : JSON.stringify(output);
}

function flattenTools(tools, out = []) {
  for (const t of Array.isArray(tools) ? tools : []) {
    if (!t || typeof t !== "object") continue;
    if (t.type === "namespace") {
      flattenTools(t.tools, out);
    } else if (t.type === "function") {
      out.push({
        type: "function",
        function: {
          name: t.name,
          description: t.description || "",
          parameters: t.parameters || { type: "object", properties: {} },
          ...(typeof t.strict === "boolean" ? { strict: t.strict } : {}),
        },
      });
    } else if (t.type === "custom") {
      out.push({
        type: "function",
        function: {
          name: t.name,
          description: t.description || "",
          parameters: {
            type: "object",
            properties: {
              [CUSTOM_INPUT_PARAM]: { type: "string", description: "Raw freeform input for this tool." },
            },
            required: [CUSTOM_INPUT_PARAM],
          },
        },
      });
    }
    // Hosted tools (web_search, file_search, ...) are not forwarded.
  }
  return out;
}

/** Names of custom (freeform) tools in a Responses request (flattened namespaces included). */
export function customToolNames(tools) {
  const names = new Set();
  const walk = (list) => {
    for (const t of Array.isArray(list) ? list : []) {
      if (t?.type === "namespace") walk(t.tools);
      else if (t?.type === "custom" && t.name) names.add(t.name);
    }
  };
  walk(tools);
  return names;
}

function convertToolChoice(tc, hasTools) {
  if (!hasTools || tc === undefined || tc === null) return undefined;
  if (tc === "none" || tc === "auto" || tc === "required") return tc;
  if (typeof tc === "object" && (tc.type === "function" || tc.type === "custom") && tc.name) {
    return { type: "function", function: { name: tc.name } };
  }
  return "auto";
}

/**
 * Responses request body -> Chat Completions request body.
 * @returns {object} chat body (stream flag preserved)
 */
export function responsesRequestToChat(req) {
  const messages = [];
  if (typeof req.instructions === "string" && req.instructions) {
    messages.push({ role: "system", content: req.instructions });
  }

  const pushAssistantToolCall = (call) => {
    const last = messages[messages.length - 1];
    if (last && last.role === "assistant" && Array.isArray(last.tool_calls) && !last.content) {
      last.tool_calls.push(call);
    } else {
      messages.push({ role: "assistant", content: null, tool_calls: [call] });
    }
  };

  const input = typeof req.input === "string" ? [{ type: "message", role: "user", content: req.input }] : req.input;
  for (const item of Array.isArray(input) ? input : []) {
    if (!item || typeof item !== "object") continue;
    const type = item.type || (item.role ? "message" : "");
    if (type === "message") {
      const role = item.role === "developer" ? "system" : item.role || "user";
      const content = role === "assistant" ? textOf(item.content) : convertContent(item.content);
      messages.push({ role, content });
    } else if (type === "function_call") {
      pushAssistantToolCall({
        id: item.call_id,
        type: "function",
        function: { name: item.name, arguments: item.arguments ?? "{}" },
      });
    } else if (type === "custom_tool_call") {
      pushAssistantToolCall({
        id: item.call_id,
        type: "function",
        function: { name: item.name, arguments: JSON.stringify({ [CUSTOM_INPUT_PARAM]: item.input ?? "" }) },
      });
    } else if (type === "function_call_output" || type === "custom_tool_call_output") {
      messages.push({ role: "tool", tool_call_id: item.call_id, content: toolOutputText(item.output) });
    }
    // reasoning and unknown item types are dropped.
  }

  const tools = flattenTools(req.tools);
  const out = { model: req.model, messages, stream: req.stream === true };
  if (tools.length) {
    out.tools = tools;
    const tc = convertToolChoice(req.tool_choice, true);
    if (tc !== undefined) out.tool_choice = tc;
    if (typeof req.parallel_tool_calls === "boolean") out.parallel_tool_calls = req.parallel_tool_calls;
  }
  if (typeof req.max_output_tokens === "number") out.max_tokens = req.max_output_tokens;
  if (out.stream) out.stream_options = { include_usage: true };
  return out;
}

function usageOf(u) {
  if (!u || typeof u !== "object") return undefined;
  const input = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
  const output = Number(u.completion_tokens ?? u.output_tokens ?? 0);
  const cached = Number(u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens ?? 0);
  const reasoning = Number(u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens ?? 0);
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: Number(u.total_tokens ?? input + output),
  };
}

function toolCallItem(call, customNames, status = "completed") {
  const name = call?.function?.name ?? "";
  const args = call?.function?.arguments ?? "";
  if (customNames.has(name)) {
    let input = args;
    try {
      const parsed = JSON.parse(args);
      if (parsed && typeof parsed[CUSTOM_INPUT_PARAM] === "string") input = parsed[CUSTOM_INPUT_PARAM];
    } catch {
      // Keep raw arguments when they are not JSON.
    }
    return { type: "custom_tool_call", id: randId("ctc"), call_id: call.id, name, input, status };
  }
  return { type: "function_call", id: randId("fc"), call_id: call.id, name, arguments: args, status };
}

/** Chat Completions JSON response -> Responses API response object. */
export function chatResponseToResponses(chat, { model, customNames = new Set() } = {}) {
  const choice = chat?.choices?.[0] || {};
  const msg = choice.message || {};
  const output = [];
  if (typeof msg.content === "string" && msg.content.length) {
    output.push({
      type: "message",
      id: randId("msg"),
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: msg.content, annotations: [] }],
    });
  }
  for (const call of msg.tool_calls || []) output.push(toolCallItem(call, customNames));
  return {
    id: chat?.id ? `resp_${String(chat.id).replace(/^resp_/, "")}` : randId("resp"),
    object: "response",
    created_at: chat?.created ?? Math.floor(Date.now() / 1000),
    status: "completed",
    model: chat?.model || model,
    output,
    usage: usageOf(chat?.usage),
  };
}

function sse(type, data, seq) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq.n++, ...data })}\n\n`;
}

/**
 * Incremental converter: Chat Completions SSE text in, Responses SSE text out.
 */
export class ResponsesStreamFromChat {
  constructor({ model, customNames = new Set() } = {}) {
    this.model = model;
    this.customNames = customNames;
    this.buf = "";
    this.seq = { n: 0 };
    this.started = false;
    this.done = false;
    this.id = randId("resp");
    this.createdAt = Math.floor(Date.now() / 1000);
    this.outputIndex = 0;
    this.items = []; // completed/open items in output order
    this.text = null; // {item, index, text}
    this.calls = new Map(); // chat tool index -> {item, index, args, custom}
    this.usage = undefined;
  }

  _start() {
    if (this.started) return "";
    this.started = true;
    const resp = { id: this.id, object: "response", created_at: this.createdAt, status: "in_progress", model: this.model, output: [] };
    return sse("response.created", { response: resp }, this.seq) + sse("response.in_progress", { response: resp }, this.seq);
  }

  _openText() {
    const item = { type: "message", id: randId("msg"), role: "assistant", status: "in_progress", content: [] };
    const index = this.outputIndex++;
    this.text = { item, index, text: "" };
    this.items.push(this.text);
    let out = sse("response.output_item.added", { output_index: index, item }, this.seq);
    out += sse("response.content_part.added", { item_id: item.id, output_index: index, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }, this.seq);
    return out;
  }

  _delta(text) {
    let out = "";
    if (!this.text) out += this._openText();
    this.text.text += text;
    out += sse("response.output_text.delta", { item_id: this.text.item.id, output_index: this.text.index, content_index: 0, delta: text }, this.seq);
    return out;
  }

  _toolDelta(tc) {
    let out = "";
    let st = this.calls.get(tc.index ?? 0);
    if (!st) {
      const callId = tc.id || randId("call");
      const name = tc.function?.name || "";
      const custom = this.customNames.has(name);
      const item = custom
        ? { type: "custom_tool_call", id: randId("ctc"), call_id: callId, name, input: "", status: "in_progress" }
        : { type: "function_call", id: randId("fc"), call_id: callId, name, arguments: "", status: "in_progress" };
      st = { item, index: this.outputIndex++, args: "", custom };
      this.calls.set(tc.index ?? 0, st);
      this.items.push(st);
      out += sse("response.output_item.added", { output_index: st.index, item }, this.seq);
    }
    const piece = tc.function?.arguments;
    if (typeof piece === "string" && piece.length) {
      st.args += piece;
      if (!st.custom) {
        out += sse("response.function_call_arguments.delta", { item_id: st.item.id, output_index: st.index, delta: piece }, this.seq);
      }
    }
    return out;
  }

  _finishItems() {
    let out = "";
    if (this.text) {
      const { item, index, text } = this.text;
      item.status = "completed";
      item.content = [{ type: "output_text", text, annotations: [] }];
      out += sse("response.output_text.done", { item_id: item.id, output_index: index, content_index: 0, text }, this.seq);
      out += sse("response.content_part.done", { item_id: item.id, output_index: index, content_index: 0, part: item.content[0] }, this.seq);
      out += sse("response.output_item.done", { output_index: index, item }, this.seq);
    }
    for (const st of this.calls.values()) {
      const { item, index } = st;
      item.status = "completed";
      if (st.custom) {
        let input = st.args;
        try {
          const parsed = JSON.parse(st.args);
          if (parsed && typeof parsed[CUSTOM_INPUT_PARAM] === "string") input = parsed[CUSTOM_INPUT_PARAM];
        } catch {
          // Keep raw arguments.
        }
        item.input = input;
      } else {
        item.arguments = st.args;
        out += sse("response.function_call_arguments.done", { item_id: item.id, output_index: index, arguments: st.args }, this.seq);
      }
      out += sse("response.output_item.done", { output_index: index, item }, this.seq);
    }
    return out;
  }

  _handleChunk(obj) {
    let out = "";
    if (!this.started) out += this._start();
    if (obj.usage) this.usage = usageOf(obj.usage);
    const choice = obj.choices?.[0];
    if (!choice) return out;
    const delta = choice.delta || {};
    if (typeof delta.content === "string" && delta.content.length) out += this._delta(delta.content);
    for (const tc of delta.tool_calls || []) out += this._toolDelta(tc);
    return out;
  }

  _complete() {
    if (this.done) return "";
    this.done = true;
    let out = this._start() + this._finishItems();
    const output = this.items.map((st) => st.item);
    out += sse(
      "response.completed",
      {
        response: {
          id: this.id,
          object: "response",
          created_at: this.createdAt,
          status: "completed",
          model: this.model,
          output,
          ...(this.usage ? { usage: this.usage } : {}),
        },
      },
      this.seq,
    );
    return out;
  }

  _line(line) {
    const t = line.trim();
    if (!t.startsWith("data:")) return "";
    const payload = t.slice(5).trim();
    if (payload === "[DONE]") return this._complete();
    try {
      return this._handleChunk(JSON.parse(payload));
    } catch {
      return "";
    }
  }

  /** Feed decoded upstream SSE text; returns Responses SSE text to send. */
  feed(text) {
    this.buf += text;
    const lines = this.buf.split("\n");
    this.buf = lines.pop();
    let out = "";
    for (const l of lines) out += this._line(l);
    return out;
  }

  /** Flush at upstream end (completes the response if [DONE] was missing). */
  finish() {
    let out = "";
    if (this.buf.trim()) out += this._line(this.buf);
    this.buf = "";
    out += this._complete();
    return out;
  }
}
