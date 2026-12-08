/**
 * Google Gemini (generateContent) <-> OpenAI Chat Completions translation.
 *
 * Used by the telemetry proxy when the client (Antigravity `agy`, Gemini API-key mode with
 * GOOGLE_GEMINI_BASE_URL) speaks the Gemini protocol and the upstream is OpenAI-compatible
 * (openai / ollama). Pure functions plus one streaming class; no I/O.
 */
import crypto from "node:crypto";
import { extractErrorMessage } from "./translate.mjs";

const FINISH_TO_GEMINI = { stop: "STOP", tool_calls: "STOP", function_call: "STOP", length: "MAX_TOKENS", content_filter: "SAFETY" };

const GEMINI_STATUS = {
  400: "INVALID_ARGUMENT",
  401: "UNAUTHENTICATED",
  403: "PERMISSION_DENIED",
  404: "NOT_FOUND",
  429: "RESOURCE_EXHAUSTED",
  500: "INTERNAL",
  503: "UNAVAILABLE",
  504: "DEADLINE_EXCEEDED",
};

function callId(seed) {
  return `call_${crypto.createHash("sha256").update(seed).digest("hex").slice(0, 24)}`;
}

function parseArgs(s) {
  if (s && typeof s === "object") return s;
  if (typeof s !== "string" || !s.trim()) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** Gemini schemas use UPPERCASE type names ("OBJECT", "STRING"); JSON Schema wants lowercase. Recursive. */
export function convertSchema(schema) {
  if (Array.isArray(schema)) return schema.map(convertSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    out[k] = k === "type" && typeof v === "string" ? v.toLowerCase() : convertSchema(v);
  }
  return out;
}

function textOfParts(parts) {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((p) => p && p.thought !== true && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
}

function toolChoiceOf(fcc) {
  if (!fcc || typeof fcc !== "object") return null;
  switch (String(fcc.mode || "").toUpperCase()) {
    case "NONE":
      return "none";
    case "ANY": {
      const names = Array.isArray(fcc.allowedFunctionNames) ? fcc.allowedFunctionNames : [];
      if (names.length === 1) return { type: "function", function: { name: names[0] } };
      return "required";
    }
    case "AUTO":
    case "VALIDATED":
      return "auto";
    default:
      return null;
  }
}

/**
 * Gemini generateContent request body -> OpenAI chat.completions request body.
 * `model` comes from the URL path (Gemini has no model field in the body).
 */
export function geminiRequestToOpenAI(req, { model, stream = false } = {}) {
  const messages = [];
  const system = textOfParts(req.systemInstruction?.parts);
  if (system) messages.push({ role: "system", content: system });

  const pending = []; // tool calls issued by the model and not yet answered: {id, name}
  const contents = Array.isArray(req.contents) ? req.contents : [];
  contents.forEach((content, i) => {
    const parts = (Array.isArray(content?.parts) ? content.parts : []).filter((p) => p && p.thought !== true);
    const isModel = content?.role === "model";
    const texts = [];
    const toolCalls = [];
    const toolMsgs = [];
    const userParts = [];
    parts.forEach((p, j) => {
      // functionResponse may arrive under role "model" too (real agy does this): always a tool message.
      if (p.functionResponse) {
        const fr = p.functionResponse;
        const idx = fr.id ? pending.findIndex((x) => x.id === fr.id) : pending.findIndex((x) => x.name === fr.name);
        let id;
        if (idx >= 0) {
          id = pending[idx].id;
          pending.splice(idx, 1);
        } else {
          id = fr.id || callId(`${i}:${j}:${fr.name}:orphan`);
        }
        toolMsgs.push({ role: "tool", tool_call_id: id, content: JSON.stringify(fr.response ?? {}) });
      } else if (isModel) {
        if (typeof p.text === "string") texts.push(p.text);
        else if (p.functionCall) {
          const id = p.functionCall.id || callId(`${i}:${j}:${p.functionCall.name}`);
          toolCalls.push({
            id,
            type: "function",
            function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) },
          });
          pending.push({ id, name: p.functionCall.name });
        }
      } else if (typeof p.text === "string") {
        userParts.push({ type: "text", text: p.text });
      } else if (p.inlineData?.data) {
        const mime = p.inlineData.mimeType || "application/octet-stream";
        userParts.push({ type: "image_url", image_url: { url: `data:${mime};base64,${p.inlineData.data}` } });
      }
    });
    if (isModel) {
      if (texts.length || toolCalls.length) {
        const msg = { role: "assistant", content: texts.length ? texts.join("") : null };
        if (toolCalls.length) msg.tool_calls = toolCalls;
        messages.push(msg);
      }
    }
    messages.push(...toolMsgs);
    if (userParts.length) {
      messages.push({
        role: "user",
        content: userParts.every((x) => x.type === "text") ? userParts.map((x) => x.text).join("") : userParts,
      });
    }
  });

  const body = { model, messages, stream: stream === true };
  const gc = req.generationConfig || {};
  if (Number.isFinite(gc.maxOutputTokens)) body.max_tokens = gc.maxOutputTokens;
  if (Number.isFinite(gc.temperature)) body.temperature = gc.temperature;
  if (Number.isFinite(gc.topP)) body.top_p = gc.topP;
  if (Array.isArray(gc.stopSequences) && gc.stopSequences.length) body.stop = gc.stopSequences;
  if (gc.responseMimeType === "application/json") body.response_format = { type: "json_object" };

  const tools = [];
  for (const t of Array.isArray(req.tools) ? req.tools : []) {
    for (const fd of Array.isArray(t?.functionDeclarations) ? t.functionDeclarations : []) {
      tools.push({
        type: "function",
        function: {
          name: fd.name,
          description: fd.description || "",
          parameters: convertSchema(fd.parameters ?? fd.parametersJsonSchema ?? { type: "object", properties: {} }),
        },
      });
    }
  }
  if (tools.length) {
    body.tools = tools;
    const choice = toolChoiceOf(req.toolConfig?.functionCallingConfig);
    if (choice !== null) body.tool_choice = choice;
  }
  return body;
}

function finishOf(reason) {
  return FINISH_TO_GEMINI[reason] || (reason ? "OTHER" : "STOP");
}

function usageOf(u) {
  if (!u || typeof u !== "object") return undefined;
  const prompt = Number(u.prompt_tokens) || 0;
  const completion = Number(u.completion_tokens) || 0;
  return {
    promptTokenCount: prompt,
    candidatesTokenCount: completion,
    cachedContentTokenCount: Number(u.prompt_tokens_details?.cached_tokens) || 0,
    totalTokenCount: Number(u.total_tokens) || prompt + completion,
  };
}

/** OpenAI chat.completions (non-stream) response -> Gemini generateContent response. */
export function openAIResponseToGemini(resp, fallbackModel = null) {
  const choice = resp?.choices?.[0] || {};
  const msg = choice.message || {};
  const parts = [];
  if (typeof msg.content === "string" && msg.content.length) parts.push({ text: msg.content });
  for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    parts.push({ functionCall: { id: tc.id, name: tc.function?.name || "unknown", args: parseArgs(tc.function?.arguments) } });
  }
  const out = {
    candidates: [{ content: { role: "model", parts }, finishReason: finishOf(choice.finish_reason), index: 0 }],
  };
  const usage = usageOf(resp?.usage);
  if (usage) out.usageMetadata = usage;
  out.modelVersion = resp?.model || fallbackModel || "unknown";
  return out;
}

/**
 * Streaming OpenAI SSE -> Gemini stream objects. feed() returns text deltas as they arrive;
 * tool calls are emitted whole in finish(), once their arguments are complete.
 */
export class GeminiStreamFromOpenAI {
  constructor({ model = null } = {}) {
    this.model = model;
    this.buf = "";
    this.toolCalls = new Map();
    this.finishReason = null;
    this.usage = null;
    this.modelVersion = null;
  }

  _resp(parts, finishReason) {
    const r = { candidates: [{ content: { role: "model", parts }, index: 0 }] };
    if (finishReason) r.candidates[0].finishReason = finishReason;
    if (this.modelVersion || this.model) r.modelVersion = this.modelVersion || this.model;
    return r;
  }

  feed(text) {
    const out = [];
    this.buf += text;
    let nl;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let ev;
      try {
        ev = JSON.parse(payload);
      } catch {
        continue;
      }
      if (typeof ev.model === "string") this.modelVersion = ev.model;
      if (ev.usage) this.usage = ev.usage;
      const choice = ev.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta || {};
      if (typeof delta.content === "string" && delta.content.length) out.push(this._resp([{ text: delta.content }]));
      for (const tc of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        const idx = tc.index ?? 0;
        if (!this.toolCalls.has(idx)) this.toolCalls.set(idx, { id: "", name: "", args: "" });
        const entry = this.toolCalls.get(idx);
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.name = tc.function.name;
        if (typeof tc.function?.arguments === "string") entry.args += tc.function.arguments;
      }
      if (choice.finish_reason) this.finishReason = choice.finish_reason;
    }
    return out;
  }

  /** Final object: function calls (complete args) + finishReason + usage. */
  finish() {
    const parts = [...this.toolCalls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, tc]) => ({ functionCall: { id: tc.id || undefined, name: tc.name || "unknown", args: parseArgs(tc.args) } }));
    const r = this._resp(parts, this.toolCalls.size > 0 ? "STOP" : finishOf(this.finishReason));
    const usage = usageOf(this.usage);
    if (usage) r.usageMetadata = usage;
    return [r];
  }
}

/** Parses `/…/models/{model}:{op}`; returns null for other paths. */
export function parseGeminiPath(urlPath) {
  const m = /\/models\/([^/:]+):(generateContent|streamGenerateContent|countTokens)$/.exec(urlPath);
  if (!m) return null;
  return { model: decodeURIComponent(m[1]), op: m[2] };
}

/** Gemini `models.list` from an OpenAI `/models` response. */
export function openAIModelsToGemini(resp) {
  const data = Array.isArray(resp?.data) ? resp.data : [];
  return {
    models: data.map((m) => ({
      name: `models/${m.id}`,
      displayName: m.id,
      supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"],
    })),
  };
}

/** Local estimate (~4 chars per token), like the Anthropic count_tokens route. */
export function geminiCountTokens(body) {
  return { totalTokens: Math.ceil(JSON.stringify(body ?? {}).length / 4) };
}

/** Gemini error envelope: {error:{code,message,status}}. */
export function geminiErrorBody(status, message) {
  return {
    error: {
      code: status,
      message: String(message || "error"),
      status: GEMINI_STATUS[status] || (status >= 500 ? "INTERNAL" : "UNKNOWN"),
    },
  };
}

/** Extracts a message from an upstream error body, for re-wrapping in the Gemini envelope. */
export function geminiErrorFromRaw(status, raw) {
  return geminiErrorBody(status, extractErrorMessage(raw));
}
