import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createRuntime, MockResponse } from "./admin-runtime.mjs";

const json = (data, status = 200) => new MockResponse(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const toolReply = structuredContent => json({ jsonrpc: "2.0", id: 1, result: { content: [], structuredContent } });
let runtime, upstream, attempts, persistPath;
const fetch = (path, method = "GET", body) => runtime.dispatchFetch("http://localhost" + path, {
  method, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-api-key": "test-cost-client" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const admin = async (path = "requests") => (await runtime.dispatchFetch("http://localhost/admin/api/" + path, { headers: { "x-admin-token": "test-admin-token" } })).json();
const logs = async () => (await admin()).requests;
const setup = async () => fetch("/__fixture", "POST", { keys: [{ api_key: "cost-account-A" }, { api_key: "cost-account-B" }], tokens: [{ token: "test-cost-client" }] });
const options = () => ({ outboundService: async (request) => { attempts++; return upstream(request); }, ...(persistPath ? { resourcePersistencePath: persistPath } : {}) });
const call = async (name, args) => {
  const response = await fetch("/mcp", "POST", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return response.text();
};

beforeEach(async () => {
  attempts = 0; upstream = () => json({ results: [], costDollars: { total: 0.005 } });
  runtime = await createRuntime(options());
  await setup();
});
afterEach(async () => {
  await runtime?.dispose();
  if (persistPath) { await rm(persistPath, { recursive: true, force: true }); persistPath = undefined; }
});

test("REST stores upstream total after body completion without changing response bytes or counting breakdown twice", async () => {
  const raw = '{ "results": [], "costDollars": {"total":0.007,"search":{"neural":0.005},"contents":{"text":0.002}} }\n';
  upstream = () => new MockResponse(raw, { headers: { "content-type": "application/json", "x-request-id": "cost-test" } });
  const response = await fetch("/search", "POST", { query: "private text" });
  assert.equal(response.headers.get("x-request-id"), "cost-test");
  assert.equal(await response.text(), raw);
  const row = (await logs())[0];
  assert.equal(row.cost_usd, 0.007); assert.equal(row.task_cost_usd, null);
  assert.equal(row.upstream, 1); assert.equal(row.retries, 0);
  assert.ok(!JSON.stringify(row).includes("private text"));
});

test("hosted MCP search and contents collect pricing when the tool result includes it", async () => {
  upstream = () => toolReply({ results: [], costDollars: { total: 0.005 } });
  await call("web_search_exa", { query: "test" });
  upstream = () => toolReply({ results: [], costDollars: { total: 0.001 } });
  await call("web_fetch_exa", { urls: ["https://example.com"] });
  const rows = await logs();
  assert.equal(rows[0].cost_usd, 0.001); assert.equal(rows[1].cost_usd, 0.005);
});

test("missing, invalid and failed-response pricing stays unknown; explicit zero is preserved", async () => {
  for (const costDollars of [undefined, {}, { search: { neural: 0.005 } }, { total: null }, { total: "0.005" }, { total: -1 }, { total: 1e10 }]) {
    upstream = () => json({ results: [], costDollars });
    await (await fetch("/search", "POST", { query: "test" })).text();
    assert.equal((await logs())[0].cost_usd, null);
  }
  upstream = () => json({ results: [], costDollars: { total: 0 } });
  await (await fetch("/contents", "POST", { ids: [] })).text();
  assert.equal((await logs())[0].cost_usd, 0);
  upstream = () => json({ error: "failure", costDollars: { total: 0.005 } }, 500);
  await (await fetch("/search", "POST", { query: "test" })).text();
  assert.equal((await logs())[0].cost_usd, null);
});

test("JSON capture is bounded and does not truncate large client responses", async () => {
  const raw = JSON.stringify({ results: [{ text: "x".repeat(2 * 1024 * 1024) }], costDollars: { total: 0.005 } });
  upstream = () => new MockResponse(raw, { headers: { "content-type": "application/json" } });
  assert.equal(await (await fetch("/search", "POST", { query: "test" })).text(), raw);
  assert.equal((await logs())[0].cost_usd, null);
});

test("SSE search forwards chunks before completion and captures a repeated final total only once", async () => {
  const first = 'data: {"type":"text-delta","text":"你好"}\n\n';
  const last = 'data: {"type":"done","costDollars":{"total":0.008}}\n\ndata: {"type":"done","costDollars":{"total":0.008}}\n\ndata: [DONE]\n\n';
  const encoder = new TextEncoder(); let controller;
  upstream = () => new MockResponse(new ReadableStream({ start(c) { controller = c; c.enqueue(encoder.encode(first)); } }), { headers: { "content-type": "text/event-stream" } });
  const response = await fetch("/search", "POST", { query: "test", stream: true });
  const reader = response.body.getReader(); const decoder = new TextDecoder();
  let text = decoder.decode((await reader.read()).value, { stream: true });
  assert.equal(text, first); assert.equal((await logs())[0].cost_usd, null);
  const bytes = encoder.encode(last);
  for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
  controller.close();
  while (true) { const { done, value } = await reader.read(); if (done) break; text += decoder.decode(value, { stream: true }); }
  assert.equal(text + decoder.decode(), first + last);
  assert.equal((await logs())[0].cost_usd, 0.008);
});

test("oversized SSE frames are skipped without losing a following cost event or changing bytes", async () => {
  const first = 'data: {"type":"text-delta","text":"' + "x".repeat(2 * 1024 * 1024) + '"}\n';
  const last = '\ndata: {"type":"done","costDollars":{"total":0.009}}\n\n';
  upstream = () => new MockResponse(new ReadableStream({ start(c) {
    c.enqueue(new TextEncoder().encode(first)); c.enqueue(new TextEncoder().encode(last)); c.close();
  } }), { headers: { "content-type": "text/event-stream" } });
  assert.equal(await (await fetch("/search", "POST", { query: "test", stream: true })).text(), first + last);
  assert.equal((await logs())[0].cost_usd, 0.009);
});

test("Agent cumulative fees are deduplicated across REST, MCP polling and concurrent requests", async () => {
  const id = "agent_run_cost"; let total = 0.01;
  upstream = request => {
    const run = { id, status: "completed", costDollars: { total }, output: { text: "done" } };
    return new URL(request.url).pathname === "/mcp" ? toolReply(run) : json(run);
  };
  await (await fetch("/agent/runs", "POST", { query: "test" })).text();
  assert.equal((await logs())[0].cost_usd, 0.01);
  await call("agent_run_status", { runId: id });
  assert.equal((await logs())[0].cost_usd, 0); assert.equal((await logs())[0].task_cost_usd, 0.01);
  total = 0.03;
  await Promise.all(Array.from({ length: 3 }, async () => (await fetch("/agent/runs/" + id)).text()));
  const rows = await logs();
  assert.equal(Math.round(rows.reduce((n, r) => n + (r.cost_usd ?? 0), 0) * 1e9) / 1e9, 0.03);
  assert.ok(rows.slice(0, 3).every(r => r.task_cost_usd === 0.03));
  total = 0.02;
  await (await fetch("/agent/runs/" + id)).text();
  assert.equal((await logs())[0].cost_usd, 0);
});

test("hosted MCP forwards SSE progress and collects the final tool result cost once", async () => {
  const run = { id: "agent_run_mcp_cost", status: "completed", costDollars: { total: 0.025 } };
  const progress = { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } };
  const result = { jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: run } };
  const raw = `event: message\ndata: ${JSON.stringify(progress)}\n\nevent: message\ndata: ${JSON.stringify(result)}\n\n`;
  upstream = () => new MockResponse(raw, { headers: { "content-type": "text/event-stream" } });
  assert.equal(await call("agent_run", { query: "test", effort: "low" }), raw);
  const row = (await logs())[0];
  assert.equal(row.upstream, 1); assert.equal(row.cost_usd, 0.025); assert.equal(row.task_cost_usd, 0.025);
});

test("Agent SSE creation collects terminal task pricing without altering events", async () => {
  const id = "agent_run_sse_cost";
  const raw = `event: agent_run.created\ndata: {"id":"${id}","status":"queued"}\n\nevent: agent_run.completed\ndata: {"id":"${id}","status":"completed","costDollars":{"total":0.025}}\n\n`;
  upstream = () => new MockResponse(raw, { headers: { "content-type": "text/event-stream" } });
  assert.equal(await (await fetch("/agent/runs", "POST", { query: "test" })).text(), raw);
  assert.equal((await logs())[0].cost_usd, 0.025); assert.equal((await logs())[0].task_cost_usd, 0.025);
});

test("Agent list and historical event replay do not introduce charges", async () => {
  const id = "agent_run_history_cost";
  await fetch("/__fixture", "POST", { runs: { [id]: "cost-account-A" } });
  upstream = request => new URL(request.url).pathname.endsWith("/events")
    ? json({ data: [{ event: "agent_run.completed", data: { id, costDollars: { total: 5 } } }] })
    : json({ object: "list", data: [{ id, status: "completed", costDollars: { total: 5 } }], hasMore: false, nextCursor: null });
  await (await fetch("/agent/runs")).text();
  await (await fetch(`/agent/runs/${id}/events`)).text();
  assert.ok((await logs()).every(r => r.cost_usd === null));
});

test("task high-water marks and request prices survive runtime restart and redeployment", async () => {
  const root = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Temp", "opencode") : (await import("node:os")).tmpdir();
  persistPath = await mkdtemp(join(root, "exa-cost-"));
  await runtime.dispose(); runtime = await createRuntime(options()); await setup();
  const id = "agent_run_cost_persist";
  upstream = () => json({ id, status: "completed", costDollars: { total: 0.025 } });
  await (await fetch("/agent/runs", "POST", { query: "test" })).text();
  const before = await logs();
  await runtime.dispose(); runtime = await createRuntime({ ...options(), revision: "// cost deployment\n" });
  assert.deepEqual(await logs(), before);
  await (await fetch("/agent/runs/" + id)).text();
  assert.equal((await logs())[0].cost_usd, 0); assert.equal((await logs())[0].task_cost_usd, 0.025);
});
