import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { TelemetryProxy } from "../harness/proxy.mjs";
import { runAgentInPty } from "../harness/pty.mjs";

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startMockUpstream(handler) {
  const hits = { count: 0 };
  const server = http.createServer((req, res) => {
    hits.count++;
    req.resume();
    req.on("end", () => handler(hits.count, req, res));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, hits, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function postMessages(proxyUrl) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 8, messages: [] });
    const req = http.request(
      `${proxyUrl}/v1/messages`,
      { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.end(body);
    return req;
  });
}

test("API time is the union of parallel generation intervals (no double counting)", () => {
  const proxy = new TelemetryProxy({ upstreamUrl: "http://127.0.0.1:9" });
  proxy.apiIntervalsByTask.set("task#1", [
    { start: 0, end: 10000 },
    { start: 5000, end: 15000 },
    { start: 20000, end: 25000 },
  ]);
  // Overlapping [0,15000] + disjoint [20000,25000] => 20000 ms
  assert.equal(proxy.apiTimeMs("task#1", 0), 20000);
  // Request still in flight is counted up to "now": +2000 ms
  proxy.apiIntervalsByTask.get("task#1").push({ start: 30000, end: null });
  assert.equal(proxy.apiTimeMs("task#1", 32000), 22000);
  // Unknown task => 0
  assert.equal(proxy.apiTimeMs("nope", 1000), 0);
});

test("proxy retries 429 beyond 5 times and then passes the success through", async () => {
  const up = await startMockUpstream((n, _req, res) => {
    if (n <= 7) {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
      res.end('{"type":"error","error":{"type":"rate_limit_error","message":"slow"}}');
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: 1, output_tokens: 1 } }));
    }
  });
  const proxy = new TelemetryProxy({ upstreamUrl: up.url, maxRetryWaitMs: 50 });
  const proxyUrl = await proxy.start();
  try {
    const r = await postMessages(proxyUrl);
    assert.equal(r.status, 200);
    assert.equal(up.hits.count, 8);
  } finally {
    await proxy.stop();
    up.server.close();
  }
});

test("proxy aborts upstream retries when the client disconnects", async () => {
  const up = await startMockUpstream((_n, _req, res) => {
    res.writeHead(503, { "content-type": "application/json", "retry-after": "1" });
    res.end('{"type":"error","error":{"type":"overloaded_error","message":"busy"}}');
  });
  const proxy = new TelemetryProxy({ upstreamUrl: up.url });
  const proxyUrl = await proxy.start();
  try {
    proxy.setTask("abort#1");
    const body = JSON.stringify({ model: "m", max_tokens: 8, messages: [] });
    await new Promise((resolve) => {
      const req = http.request(
        `${proxyUrl}/v1/messages`,
        { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
        () => {}
      );
      req.on("error", () => resolve());
      req.end(body);
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 300);
    });
    await sleepMs(200);
    const before = up.hits.count;
    assert.equal(before, 1);
    assert.equal(proxy.inFlight, 0);
    await sleepMs(1500);
    assert.equal(up.hits.count, before, "no new upstream attempts after client disconnect");
    assert.ok(proxy.apiTimeMs("abort#1") > 0, "aborted request still counts as API time");
  } finally {
    await proxy.stop();
    up.server.close();
  }
});

test("TUI runner does not kill the agent by timeout while a request is in flight", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-inflight-"));
  const stateFile = path.join(tmpDir, "proxy_state.json");
  const writeState = (inFlight, excludedS) =>
    fs.writeFileSync(stateFile, JSON.stringify({ in_flight: inFlight, excluded_s: excludedS }), "utf8");
  try {
    writeState(1, 0);
    const release = setTimeout(() => writeState(0, 0), 2500);
    const proc = await runAgentInPty({
      cmd: "sleep",
      args: ["4"],
      cwd: tmpDir,
      env: { ...process.env },
      timeoutMs: 1000,
      tuiConfig: { workspaceDir: tmpDir, proxyStateFile: stateFile, idleSeconds: 60 },
      runTmp: tmpDir,
    });
    clearTimeout(release);
    // Would have been killed at ~1s without the in-flight pause; must survive until the request ends (~2.5s).
    assert.ok(proc.wallS >= 2.2, `wall ${proc.wallS}s should be >= 2.2s`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TUI runner extends the deadline by excluded API time", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-excluded-"));
  const stateFile = path.join(tmpDir, "proxy_state.json");
  try {
    fs.writeFileSync(stateFile, JSON.stringify({ in_flight: 0, excluded_s: 2 }), "utf8");
    const proc = await runAgentInPty({
      cmd: "sleep",
      args: ["6"],
      cwd: tmpDir,
      env: { ...process.env },
      timeoutMs: 1000,
      tuiConfig: { workspaceDir: tmpDir, proxyStateFile: stateFile, idleSeconds: 60 },
      runTmp: tmpDir,
    });
    // Deadline = 1s + 2s excluded => timeout near 3s, not 1s and not 6s.
    assert.ok(proc.wallS >= 2.8 && proc.wallS < 5, `wall ${proc.wallS}s should be ~3s`);
    assert.equal(proc.timedOut, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
