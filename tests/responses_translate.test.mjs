import test from "node:test";
import assert from "node:assert/strict";
import {
  ResponsesStreamFromChat,
  chatResponseToResponses,
  responsesRequestToChat,
} from "../harness/responses_translate.mjs";

const REQ = {
  model: "m",
  stream: true,
  instructions: "be brief",
  input: [
    { type: "message", role: "developer", content: [{ type: "input_text", text: "dev" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }, { type: "input_image", image_url: "data:x" }] },
    { type: "reasoning", summary: [], encrypted_content: "zz" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
    { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{\"cmd\":\"ls\"}" },
    { type: "function_call_output", call_id: "c1", output: "files" },
    { type: "custom_tool_call", call_id: "c2", name: "apply_patch", input: "*** patch" },
    { type: "custom_tool_call_output", call_id: "c2", output: "applied" },
  ],
  tools: [
    { type: "function", name: "exec_command", description: "run", parameters: { type: "object", properties: {} }, strict: false },
    { type: "custom", name: "apply_patch", description: "patch" },
    { type: "namespace", name: "ns", tools: [{ type: "function", name: "inner", parameters: { type: "object" } }] },
    { type: "web_search", external_web_access: true },
  ],
  tool_choice: "auto",
  parallel_tool_calls: true,
  max_output_tokens: 99,
  reasoning: { summary: "auto" },
  store: false,
};

test("request: instructions, roles, images, reasoning dropped", () => {
  const c = responsesRequestToChat(REQ);
  assert.deepEqual(c.messages[0], { role: "system", content: "be brief" });
  assert.deepEqual(c.messages[1], { role: "system", content: "dev" });
  assert.equal(c.messages[2].role, "user");
  assert.deepEqual(c.messages[2].content, [
    { type: "text", text: "hi" },
    { type: "image_url", image_url: { url: "data:x" } },
  ]);
  assert.equal(c.messages.some((m) => JSON.stringify(m).includes("zz")), false);
  assert.equal(c.max_tokens, 99);
  assert.equal(c.parallel_tool_calls, true);
  assert.equal(c.tool_choice, "auto");
  assert.equal(c.stream, true);
  assert.deepEqual(c.stream_options, { include_usage: true });
});

test("request: function calls grouped, tool outputs mapped, custom as string input", () => {
  const c = responsesRequestToChat(REQ);
  const asst = c.messages.find((m) => m.tool_calls && m.tool_calls[0].id === "c1");
  assert.equal(asst.tool_calls[0].function.name, "exec_command");
  const custom = c.messages.find((m) => m.tool_calls && m.tool_calls[0].id === "c2");
  assert.deepEqual(JSON.parse(custom.tool_calls[0].function.arguments), { input: "*** patch" });
  const out = c.messages.filter((m) => m.role === "tool");
  assert.deepEqual(out, [
    { role: "tool", tool_call_id: "c1", content: "files" },
    { role: "tool", tool_call_id: "c2", content: "applied" },
  ]);
});

test("request: tools flattened, custom becomes function with input param, hosted dropped", () => {
  const c = responsesRequestToChat(REQ);
  assert.deepEqual(c.tools.map((t) => t.function.name), ["exec_command", "apply_patch", "inner"]);
  assert.deepEqual(c.tools[1].function.parameters.required, ["input"]);
  assert.equal(c.tools.some((t) => t.type !== "function"), false);
});

test("response: JSON text and custom tool call come back in Responses shape", () => {
  const chat = {
    id: "abc",
    model: "m",
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    choices: [
      {
        message: {
          content: "hello",
          tool_calls: [
            { id: "c9", type: "function", function: { name: "apply_patch", arguments: "{\"input\":\"P\"}" } },
          ],
        },
      },
    ],
  };
  const r = chatResponseToResponses(chat, { model: "m", customNames: new Set(["apply_patch"]) });
  assert.equal(r.object, "response");
  assert.equal(r.status, "completed");
  assert.equal(r.output[0].type, "message");
  assert.equal(r.output[0].content[0].text, "hello");
  assert.equal(r.output[1].type, "custom_tool_call");
  assert.equal(r.output[1].call_id, "c9");
  assert.equal(r.output[1].input, "P");
  assert.equal(r.usage.input_tokens, 5);
  assert.equal(r.usage.output_tokens, 2);
});

function parseSse(text) {
  return text
    .split("\n\n")
    .filter(Boolean)
    .map((block) => {
      const ev = block.match(/^event: (.*)$/m)?.[1];
      const data = JSON.parse(block.match(/^data: (.*)$/m)[1]);
      return { ev, data };
    });
}

test("stream: text and function call produce the full Responses event sequence", () => {
  const chunks = [
    { choices: [{ delta: { role: "assistant", content: "Hi" } }] },
    { choices: [{ delta: { content: " there" } }] },
    {
      choices: [{ delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "exec_command", arguments: "{\"cmd\"" } }] } }],
    },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ":\"ls\"}" } }] } }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    { choices: [], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } },
  ];
  const raw = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  const tr = new ResponsesStreamFromChat({ model: "m" });
  // Split arbitrarily to exercise the line buffer.
  let out = "";
  for (let i = 0; i < raw.length; i += 17) out += tr.feed(raw.slice(i, i + 17));
  out += tr.finish();
  const events = parseSse(out).map((e) => e.ev);
  assert.equal(events[0], "response.created");
  assert.ok(events.includes("response.output_item.added"));
  assert.equal(events.filter((e) => e === "response.output_text.delta").length, 2);
  assert.equal(events.filter((e) => e === "response.function_call_arguments.delta").length, 2);
  assert.ok(events.includes("response.output_text.done"));
  assert.ok(events.includes("response.function_call_arguments.done"));
  assert.equal(events.filter((e) => e === "response.output_item.done").length, 2);
  assert.equal(events.at(-1), "response.completed");
  const completed = parseSse(out).at(-1).data.response;
  assert.equal(completed.status, "completed");
  assert.equal(completed.output[0].content[0].text, "Hi there");
  assert.equal(completed.output[1].name, "exec_command");
  assert.equal(completed.output[1].arguments, "{\"cmd\":\"ls\"}");
  assert.equal(completed.usage.total_tokens, 7);
});

test("stream: custom tool input is emitted complete on output_item.done", () => {
  const raw =
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "t2", function: { name: "apply_patch", arguments: "{\"input\":\"X\"}" } }] } }] })}\n\n` +
    "data: [DONE]\n\n";
  const tr = new ResponsesStreamFromChat({ model: "m", customNames: new Set(["apply_patch"]) });
  const out = tr.feed(raw) + tr.finish();
  const evs = parseSse(out);
  assert.equal(evs.some((e) => e.ev === "response.function_call_arguments.delta"), false);
  const done = evs.find((e) => e.ev === "response.output_item.done" && e.data.item.type === "custom_tool_call");
  assert.equal(done.data.item.input, "X");
});
