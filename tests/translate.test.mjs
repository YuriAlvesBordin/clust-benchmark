import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import {
  AnthropicToOpenAIStream,
  OpenAIToAnthropicStream,
  anthropicResponseToOpenAI,
  anthropicToOpenAIRequest,
  openAIResponseToAnthropic,
  openAIToAnthropicRequest,
} from "../harness/translate.mjs";
import { TelemetryProxy } from "../harness/proxy.mjs";

const NEMO = "nvidia/nemotron-3-ultra-550b-a55b";

function parseAnthropicSse(text) {
  return text
    .split("\n\n")
    .map((block) => {
      const ev = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      return ev && data ? { event: ev, data: JSON.parse(data) } : null;
    })
    .filter(Boolean);
}

function parseOpenAISse(text) {
  return text
    .split("\n\n")
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => block.replace(/^data: /, ""))
    .filter((p) => p !== "[DONE]")
    .map((p) => JSON.parse(p));
}

/** Feeds the stream in arbitrary slices to exercise partial-line buffering. */
function feedInSlices(stream, text, size) {
  let out = "";
  for (let i = 0; i < text.length; i += size) out += stream.feed(text.slice(i, i + size));
  return out + stream.finish();
}

test("anthropic -> openai request: system, tool_use, tool_result ordering, filters, tool_choice", () => {
  const body = anthropicToOpenAIRequest({
    model: "claude-sonnet-5-5",
    max_tokens: 500,
    system: [{ type: "text", text: "sys A", cache_control: { type: "ephemeral" } }, { type: "text", text: "sys B" }],
    metadata: { user_id: "x" },
    output_config: { effort: "low" },
    thinking: { type: "enabled", budget_tokens: 100 },
    stop_sequences: ["STOP"],
    stream: true,
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "secret", signature: "s" },
          { type: "text", text: "calling" },
          { type: "tool_use", id: "t1", name: "bash", input: { cmd: "ls" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "follow up" },
          { type: "tool_result", tool_use_id: "t1", content: "boom", is_error: true },
        ],
      },
    ],
    tools: [
      { name: "bash", description: "run", input_schema: { type: "object", properties: {} } },
      { type: "web_search_20250305", name: "web_search" },
    ],
    tool_choice: { type: "any" },
  });

  assert.equal(body.model, "claude-sonnet-5-5");
  assert.equal(body.messages[0].role, "system");
  assert.equal(body.messages[0].content, "sys A\nsys B");
  assert.equal(body.messages[2].role, "assistant");
  assert.equal(body.messages[2].content, "calling");
  assert.deepEqual(body.messages[2].tool_calls[0], {
    id: "t1",
    type: "function",
    function: { name: "bash", arguments: '{"cmd":"ls"}' },
  });
  assert.deepEqual(body.messages[3], { role: "tool", tool_call_id: "t1", content: "Error: boom" });
  assert.deepEqual(body.messages[4], { role: "user", content: "follow up" });
  assert.equal(body.tools.length, 1, "server tool without input_schema is dropped");
  assert.equal(body.tools[0].function.name, "bash");
  assert.equal(body.tool_choice, "required");
  assert.deepEqual(body.stop, ["STOP"]);
  assert.equal(body.max_tokens, 500);
  assert.deepEqual(body.stream_options, { include_usage: true });
  for (const forbidden of ["output_config", "thinking", "metadata"]) {
    assert.equal(forbidden in body, false, `${forbidden} must not be forwarded`);
  }
  assert.equal(JSON.stringify(body).includes("cache_control"), false);
  assert.equal(JSON.stringify(body).includes("secret"), false);
});

test("openai -> anthropic request: tool messages become tool_result, merges, default max_tokens, tool_choice", () => {
  const body = openAIToAnthropicRequest({
    model: NEMO,
    messages: [
      { role: "system", content: "be brief" },
      { role: "user", content: "list files" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "ls", arguments: '{"path":"."}' } }],
      },
      { role: "tool", tool_call_id: "c1", content: "a.txt" },
      { role: "user", content: "thanks" },
    ],
    tools: [{ type: "function", function: { name: "ls", description: "list", parameters: { type: "object" } } }],
    tool_choice: "required",
  });

  assert.equal(body.system, "be brief");
  assert.equal(body.max_tokens, 8192);
  assert.deepEqual(body.messages[1].content, [{ type: "tool_use", id: "c1", name: "ls", input: { path: "." } }]);
  assert.equal(body.messages[2].role, "user");
  assert.deepEqual(body.messages[2].content, [
    { type: "tool_result", tool_use_id: "c1", content: "a.txt" },
    { type: "text", text: "thanks" },
  ]);
  assert.deepEqual(body.tools[0], {
    name: "ls",
    description: "list",
    input_schema: { type: "object" },
  });
  assert.deepEqual(body.tool_choice, { type: "any" });
});

test("openai response -> anthropic message: tool_calls, usage with cache, reasoning_content dropped", () => {
  const msg = openAIResponseToAnthropic(
    {
      id: "r1",
      model: NEMO,
      choices: [
        {
          index: 0,
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "ok",
            reasoning_content: "hidden thoughts",
            tool_calls: [{ id: "c9", type: "function", function: { name: "read", arguments: '{"f":1}' } }],
          },
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 } },
    },
    NEMO
  );
  assert.equal(msg.type, "message");
  assert.equal(msg.stop_reason, "tool_use");
  assert.deepEqual(msg.content, [
    { type: "text", text: "ok" },
    { type: "tool_use", id: "c9", name: "read", input: { f: 1 } },
  ]);
  assert.deepEqual(msg.usage, {
    input_tokens: 60,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 40,
    output_tokens: 20,
  });
  assert.equal(JSON.stringify(msg).includes("hidden thoughts"), false);
});

test("anthropic response -> openai chat completion: max_tokens -> length, tool_use -> tool_calls", () => {
  const out = anthropicResponseToOpenAI({
    model: "m",
    stop_reason: "max_tokens",
    content: [
      { type: "text", text: "partial" },
      { type: "tool_use", id: "u1", name: "x", input: { a: 2 } },
    ],
    usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 7 },
  });
  assert.equal(out.object, "chat.completion");
  assert.equal(out.choices[0].finish_reason, "length");
  assert.equal(out.choices[0].message.content, "partial");
  assert.deepEqual(out.choices[0].message.tool_calls[0].function, { name: "x", arguments: '{"a":2}' });
  assert.equal(out.usage.prompt_tokens, 15);
  assert.equal(out.usage.completion_tokens, 7);
  assert.equal(out.usage.prompt_tokens_details.cached_tokens, 5);
});

const OPENAI_STREAM = [
  { id: "s1", model: NEMO, choices: [{ index: 0, delta: { role: "assistant", content: "Let me " } }] },
  { id: "s1", model: NEMO, choices: [{ index: 0, delta: { content: "check." } }] },
  {
    id: "s1",
    model: NEMO,
    choices: [
      {
        index: 0,
        delta: { tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "ls", arguments: "" } }] },
      },
    ],
  },
  {
    id: "s1",
    model: NEMO,
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] } }],
  },
  {
    id: "s1",
    model: NEMO,
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"."}' } }] } }],
  },
  {
    id: "s1",
    model: NEMO,
    choices: [
      {
        index: 0,
        delta: { tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "cat", arguments: '{"f":"x"}' } }] },
      },
    ],
  },
  { id: "s1", model: NEMO, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  {
    id: "s1",
    model: NEMO,
    choices: [],
    usage: { prompt_tokens: 50, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 10 } },
  },
];

test("openai SSE -> anthropic SSE: text, two tool calls, partial lines across chunks, usage", () => {
  const raw = OPENAI_STREAM.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  for (const size of [1, 7, 64, raw.length]) {
    const tr = new OpenAIToAnthropicStream({ model: NEMO });
    const events = parseAnthropicSse(feedInSlices(tr, raw, size));

    const types = events.map((e) => e.event);
    assert.equal(types[0], "message_start");
    assert.equal(types.at(-1), "message_stop");

    const blocks = [];
    let current = null;
    for (const { event, data } of events) {
      if (event === "content_block_start") {
        current = { ...data.content_block, index: data.index, input: "" };
        blocks.push(current);
      } else if (event === "content_block_delta") {
        if (data.delta.type === "text_delta") current.text = (current.text || "") + data.delta.text;
        if (data.delta.type === "input_json_delta") current.input += data.delta.partial_json;
      }
    }
    assert.equal(blocks.length, 3, `size=${size}`);
    assert.equal(blocks[0].type, "text");
    assert.equal(blocks[0].text, "Let me check.");
    assert.equal(blocks[1].type, "tool_use");
    assert.equal(blocks[1].id, "call_a");
    assert.equal(blocks[1].name, "ls");
    assert.deepEqual(JSON.parse(blocks[1].input), { path: "." });
    assert.equal(blocks[2].id, "call_b");
    assert.deepEqual(JSON.parse(blocks[2].input), { f: "x" });

    const md = events.find((e) => e.event === "message_delta").data;
    assert.equal(md.delta.stop_reason, "tool_use");
    assert.equal(md.usage.output_tokens, 9);
    assert.equal(md.usage.input_tokens, 40);
    assert.equal(md.usage.cache_read_input_tokens, 10);
  }
});

const ANTHROPIC_STREAM = [
  { type: "message_start", message: { id: "m1", model: "up-model", usage: { input_tokens: 30, cache_read_input_tokens: 0, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_1", name: "grep", input: {} } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"q":' } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"a"}' } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 12 } },
  { type: "message_stop" },
];

test("anthropic SSE -> openai SSE: text, tool_calls with arguments deltas, final usage and [DONE]", () => {
  const raw = ANTHROPIC_STREAM.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  for (const size of [1, 5, raw.length]) {
    const tr = new AnthropicToOpenAIStream({ model: "x" });
    const text = feedInSlices(tr, raw, size);
    assert.ok(text.trimEnd().endsWith("data: [DONE]"));
    const chunks = parseOpenAISse(text);

    const content = chunks.map((c) => c.choices?.[0]?.delta?.content || "").join("");
    assert.equal(content, "Hi");

    const toolCalls = new Map();
    for (const c of chunks) {
      for (const tc of c.choices?.[0]?.delta?.tool_calls || []) {
        const rec = toolCalls.get(tc.index) || { id: null, name: null, args: "" };
        if (tc.id) rec.id = tc.id;
        if (tc.function?.name) rec.name = tc.function.name;
        rec.args += tc.function?.arguments || "";
        toolCalls.set(tc.index, rec);
      }
    }
    assert.equal(toolCalls.size, 1);
    const call = toolCalls.get(0);
    assert.equal(call.id, "tu_1");
    assert.equal(call.name, "grep");
    assert.deepEqual(JSON.parse(call.args), { q: "a" });

    const finish = chunks.find((c) => c.choices?.[0]?.finish_reason);
    assert.equal(finish.choices[0].finish_reason, "tool_calls");
    const usageChunk = chunks.find((c) => c.usage);
    assert.equal(usageChunk.usage.prompt_tokens, 30);
    assert.equal(usageChunk.usage.completion_tokens, 12);
  }
});

test("TelemetryProxy e2e: anthropic client -> openai upstream, 429 retry with retry-after 0, telemetry from upstream", async () => {
  const seen = [];
  let calls = 0;
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({
        url: req.url,
        auth: req.headers.authorization || null,
        xApiKey: req.headers["x-api-key"] || null,
        anthropicVersion: req.headers["anthropic-version"] || null,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      });
      calls++;
      if (calls === 1) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
        res.end(JSON.stringify({ error: { message: "rate limited" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl-1",
          model: NEMO,
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "call_z", type: "function", function: { name: "bash", arguments: '{"cmd":"pwd"}' } }],
              },
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135, prompt_tokens_details: { cached_tokens: 20 } },
        })
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upPort = upstream.address().port;

  const proxy = new TelemetryProxy({
    upstreamUrl: `http://127.0.0.1:${upPort}/v1`,
    apiKey: "nvapi-realkey-0123456789abcdef",
    upstreamKind: "openai",
    modelMap: { primary: NEMO, subagent: NEMO },
    extraBody: { top_k: 5 },
  });
  const proxyUrl = await proxy.start();
  proxy.setTask("task-1");

  try {
    const res = await fetch(`${proxyUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "bench-local",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-sonnet-5-5",
        max_tokens: 256,
        output_config: { effort: "high" },
        messages: [{ role: "user", content: "where am I?" }],
        tools: [{ name: "bash", description: "shell", input_schema: { type: "object", properties: {} } }],
      }),
    });
    assert.equal(res.status, 200);
    const msg = await res.json();
    assert.equal(msg.type, "message");
    assert.equal(msg.stop_reason, "tool_use");
    assert.equal(msg.content[0].type, "tool_use");
    assert.equal(msg.content[0].name, "bash");
    assert.deepEqual(msg.content[0].input, { cmd: "pwd" });
    assert.equal(msg.usage.cache_read_input_tokens, 20);
    assert.equal(msg.usage.input_tokens, 100);

    assert.equal(seen.length, 2, "one 429 retried once");
    for (const r of seen) {
      assert.equal(r.url, "/v1/chat/completions");
      assert.equal(r.auth, "Bearer nvapi-realkey-0123456789abcdef");
      assert.equal(r.xApiKey, null);
      assert.equal(r.anthropicVersion, null);
      assert.equal(r.body.model, NEMO);
      assert.equal(r.body.top_k, 5);
      assert.equal("output_config" in r.body, false);
    }

    const summary = proxy.getTaskSummary("task-1");
    assert.equal(summary.retries, 1);
    assert.equal(summary.tool_calls.emitted, 1);
    assert.equal(summary.tool_calls.malformed_json, 0);
    assert.equal(summary.tokens.prompt_tokens, 120);
    assert.equal(summary.tokens.completion_tokens, 15);
    assert.equal(summary.api_errors, 0, "the 429 was retried, only the final 200 is recorded");
    assert.equal(summary.effort_enforced, false);
    assert.equal(summary.events.length, 1);
    assert.equal(summary.events[0].api_kind, "openai_chat");
    assert.equal(summary.events[0].client_api_kind, "anthropic");
    assert.equal(summary.events[0].retries, 1);
    assert.equal(summary.events[0].retry_wait_ms, 0);
  } finally {
    await proxy.stop();
    await new Promise((resolve) => upstream.close(resolve));
  }
});
