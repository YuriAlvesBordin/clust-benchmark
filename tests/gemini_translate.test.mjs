import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import {
  GeminiStreamFromOpenAI,
  convertSchema,
  geminiRequestToOpenAI,
  openAIResponseToGemini,
  parseGeminiPath,
} from "../harness/gemini_translate.mjs";
import { TelemetryProxy } from "../harness/proxy.mjs";

test("schema: UPPERCASE gemini types become lowercase, recursively", () => {
  const out = convertSchema({
    type: "OBJECT",
    properties: { path: { type: "STRING" }, items: { type: "ARRAY", items: { type: "INTEGER" } } },
    required: ["path"],
  });
  assert.equal(out.type, "object");
  assert.equal(out.properties.path.type, "string");
  assert.equal(out.properties.items.type, "array");
  assert.equal(out.properties.items.items.type, "integer");
  assert.deepEqual(out.required, ["path"]);
});

test("request: system, roles, thought parts dropped, functionCall/functionResponse matched by name", () => {
  const body = geminiRequestToOpenAI(
    {
      systemInstruction: { parts: [{ text: "be brief" }] },
      contents: [
        { role: "user", parts: [{ text: "list" }] },
        { role: "model", parts: [{ thought: true, text: "hidden" }, { functionCall: { name: "ls", args: { p: "." } } }] },
        { role: "user", parts: [{ functionResponse: { name: "ls", response: { out: "a" } } }] },
        { role: "model", parts: [{ text: "done" }] },
      ],
      generationConfig: { maxOutputTokens: 100, temperature: 0.2, topP: 0.9, stopSequences: ["X"] },
      tools: [{ functionDeclarations: [{ name: "ls", parameters: { type: "OBJECT", properties: { p: { type: "STRING" } } } }] }],
      toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["ls"] } },
    },
    { model: "gpt-x", stream: false }
  );
  assert.equal(body.model, "gpt-x");
  assert.equal(body.stream, false);
  assert.deepEqual(body.messages[0], { role: "system", content: "be brief" });
  assert.deepEqual(body.messages[1], { role: "user", content: "list" });
  const call = body.messages[2].tool_calls[0];
  assert.equal(body.messages[2].content, null);
  assert.equal(call.function.name, "ls");
  assert.equal(call.function.arguments, JSON.stringify({ p: "." }));
  assert.equal(body.messages[3].role, "tool");
  assert.equal(body.messages[3].tool_call_id, call.id);
  assert.equal(body.messages[3].content, JSON.stringify({ out: "a" }));
  assert.equal(body.messages[4].content, "done");
  assert.equal(body.max_tokens, 100);
  assert.equal(body.temperature, 0.2);
  assert.equal(body.top_p, 0.9);
  assert.deepEqual(body.stop, ["X"]);
  assert.equal(body.tools[0].function.parameters.properties.p.type, "string");
  assert.deepEqual(body.tool_choice, { type: "function", function: { name: "ls" } });
});

test("request: generated tool call ids are deterministic", () => {
  const req = { contents: [{ role: "model", parts: [{ functionCall: { name: "f", args: {} } }] }] };
  const a = geminiRequestToOpenAI(req, { model: "m" });
  const b = geminiRequestToOpenAI(req, { model: "m" });
  assert.equal(a.messages[0].tool_calls[0].id, b.messages[0].tool_calls[0].id);
});

test("response: text, functionCall with parsed args, MAX_TOKENS, usageMetadata", () => {
  const out = openAIResponseToGemini({
    model: "gpt-x",
    choices: [
      {
        finish_reason: "length",
        message: { content: "hi", tool_calls: [{ id: "c1", type: "function", function: { name: "ls", arguments: '{"p":"."}' } }] },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 3 } },
  });
  const cand = out.candidates[0];
  assert.deepEqual(cand.content.parts, [{ text: "hi" }, { functionCall: { id: "c1", name: "ls", args: { p: "." } } }]);
  assert.equal(cand.finishReason, "MAX_TOKENS");
  assert.deepEqual(out.usageMetadata, {
    promptTokenCount: 10,
    candidatesTokenCount: 5,
    cachedContentTokenCount: 3,
    totalTokenCount: 15,
  });
  assert.equal(out.modelVersion, "gpt-x");
});

test("stream: text deltas immediately, tool call whole only once args are complete", () => {
  const tr = new GeminiStreamFromOpenAI({ model: "gpt-x" });
  const sse = (o) => `data: ${JSON.stringify(o)}\n`;
  const out = [];
  out.push(...tr.feed(sse({ model: "gpt-x", choices: [{ delta: { content: "Hel" } }] })));
  out.push(...tr.feed(sse({ choices: [{ delta: { content: "lo" } }] }).slice(0, 30)));
  out.push(...tr.feed(sse({ choices: [{ delta: { content: "lo" } }] }).slice(30)));
  assert.deepEqual(out.map((o) => o.candidates[0].content.parts[0].text), ["Hel", "lo"]);
  const partial = tr.feed(
    sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "ls", arguments: '{"p"' } }] } }] })
  );
  assert.deepEqual(partial, []);
  tr.feed(sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"."}' } }] } }] }));
  tr.feed(sse({ choices: [{ finish_reason: "tool_calls", delta: {} }] }));
  tr.feed(sse({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }));
  tr.feed("data: [DONE]\n");
  const [final] = tr.finish();
  assert.deepEqual(final.candidates[0].content.parts, [{ functionCall: { id: "t1", name: "ls", args: { p: "." } } }]);
  assert.equal(final.candidates[0].finishReason, "STOP");
  assert.equal(final.usageMetadata.totalTokenCount, 6);
});

test("parseGeminiPath: model and op from the URL, null otherwise", () => {
  assert.deepEqual(parseGeminiPath("/v1beta/models/gemini-x:streamGenerateContent"), {
    model: "gemini-x",
    op: "streamGenerateContent",
  });
  assert.equal(parseGeminiPath("/v1/chat/completions"), null);
});

// ---- e2e: Gemini client -> proxy -> fake OpenAI upstream ----

function startFakeOpenAI(seen) {
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "gpt-x" }] }));
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      seen.push({ url: req.url, headers: req.headers, body });
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ model: "gpt-x", choices: [{ delta: { content: "ok" } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "t9", function: { name: "ls", arguments: '{"p":1}' } }] }, finish_reason: "tool_calls" }] })}\n\n`
        );
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "gpt-x",
          choices: [{ finish_reason: "stop", message: { content: "pong" } }],
          usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
        })
      );
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

test("TelemetryProxy e2e: Gemini generateContent, streaming SSE and array, models, telemetry", async () => {
  const seen = [];
  const upstream = await startFakeOpenAI(seen);
  const up = `http://127.0.0.1:${upstream.address().port}/v1`;
  const proxy = new TelemetryProxy({ upstreamUrl: up, apiKey: "real-key", upstreamKind: "openai", maxRetries: 0 });
  const base = await proxy.start();
  try {
    const reqBody = {
      contents: [
        { role: "user", parts: [{ text: "ping" }] },
        { role: "model", parts: [{ functionCall: { name: "ls", args: {} } }] },
        { role: "user", parts: [{ functionResponse: { name: "ls", response: { error: "boom" } } }] },
      ],
    };
    const headers = { "content-type": "application/json", "x-goog-api-key": "bench-local" };

    // 1) generateContent: key in header is discarded, real key injected upstream
    const r1 = await fetch(`${base}/v1beta/models/gpt-x:generateContent`, {
      method: "POST",
      headers,
      body: JSON.stringify(reqBody),
    });
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.candidates[0].content.parts[0].text, "pong");
    assert.equal(j1.candidates[0].finishReason, "STOP");
    assert.equal(j1.usageMetadata.totalTokenCount, 10);
    assert.equal(seen[0].url, "/v1/chat/completions");
    assert.equal(seen[0].headers.authorization, "Bearer real-key");
    assert.equal(seen[0].headers["x-goog-api-key"], undefined);
    assert.equal(seen[0].body.model, "gpt-x");
    assert.equal(seen[0].body.messages[2].role, "tool");

    // 2) streamGenerateContent with alt=sse
    const r2 = await fetch(`${base}/v1beta/models/gpt-x:streamGenerateContent?alt=sse&key=bench-local`, {
      method: "POST",
      headers,
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    const sseText = await r2.text();
    const events = sseText
      .split(/\r?\n\r?\n/)
      .filter((e) => e.startsWith("data: "))
      .map((e) => JSON.parse(e.slice(6)));
    assert.equal(events[0].candidates[0].content.parts[0].text, "ok");
    const last = events[events.length - 1];
    assert.deepEqual(last.candidates[0].content.parts, [{ functionCall: { id: "t9", name: "ls", args: { p: 1 } } }]);
    assert.equal(last.usageMetadata.promptTokenCount, 7);
    assert.equal(seen[1].body.stream, true);
    assert.equal(seen[1].body.stream_options.include_usage, true);

    // 3) streamGenerateContent without alt=sse: JSON array
    const r3 = await fetch(`${base}/v1beta/models/gpt-x:streamGenerateContent`, {
      method: "POST",
      headers,
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    const arr = await r3.json();
    assert.ok(Array.isArray(arr));
    assert.equal(arr[arr.length - 1].candidates[0].finishReason, "STOP");

    // 4) models list
    const r4 = await fetch(`${base}/v1beta/models`, { headers });
    const j4 = await r4.json();
    assert.equal(j4.models[0].name, "models/gpt-x");

    // 5) countTokens is local
    const r5 = await fetch(`${base}/v1beta/models/gpt-x:countTokens`, { method: "POST", headers, body: "{\"contents\":[]}" });
    assert.ok((await r5.json()).totalTokens > 0);
    assert.equal(seen.length, 3);

    // telemetry: upstream usage recorded with the Gemini client kind; functionResponse outcome counted
    const events1 = proxy.eventsByTask.get("default");
    assert.equal(events1.length, 3);
    assert.equal(events1[0].client_api_kind, "gemini");
    assert.equal(events1[0].prompt_tokens, 7);
    assert.ok(proxy.seenToolOutcomesByTask.get("default").size >= 1);
  } finally {
    await proxy.stop();
    upstream.close();
  }
});

test("TelemetryProxy: Gemini client with anthropic upstream returns a clear Gemini error", async () => {
  const proxy = new TelemetryProxy({ upstreamUrl: "http://127.0.0.1:9", apiKey: "k", upstreamKind: "anthropic" });
  const base = await proxy.start();
  try {
    const r = await fetch(`${base}/v1beta/models/x:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(r.status, 400);
    const j = await r.json();
    assert.equal(j.error.code, 400);
    assert.equal(j.error.status, "INVALID_ARGUMENT");
    assert.match(j.error.message, /openai\/ollama/);
  } finally {
    await proxy.stop();
  }
});

test("request: functionResponse sent under role model becomes a tool message, no empty assistant turn", () => {
  const body = geminiRequestToOpenAI(
    {
      contents: [
        { role: "user", parts: [{ text: "go" }] },
        { role: "model", parts: [{ functionCall: { id: "c7", name: "w", args: { a: 1 } } }] },
        { role: "model", parts: [{ functionResponse: { id: "c7", name: "w", response: { error: "bad" } } }] },
      ],
    },
    { model: "m" }
  );
  assert.deepEqual(
    body.messages.map((m) => m.role),
    ["user", "assistant", "tool"]
  );
  assert.equal(body.messages[2].tool_call_id, "c7");
});
