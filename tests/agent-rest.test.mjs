import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:http";
import { afterEach, beforeEach, test } from "node:test";
import { createRuntime, MockResponse } from "./admin-runtime.mjs";

const CLIENT = "test-agent-client";
const KEYS = ["rest-account-A", "rest-account-B", "rest-account-C"];
const json = (value, status = 200) => new MockResponse(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
let runtime, options, upstream, requests, persistPath;
const request = (path, method = "GET", body, headers = {}) => runtime.dispatchFetch("http://localhost" + path, {
  method, headers: { "content-type": "application/json", "x-api-key": CLIENT, ...headers },
  ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
});
const fixture = (body) => request("/__fixture", "POST", body);
const admin = (path, method = "GET", body) => request("/admin/api/" + path, method, body, { "x-admin-token": "test-admin-token" });
const create = (body = { query: "new research" }, headers) => request("/agent/runs", "POST", body, headers);
const mcp = (args) => request("/mcp", "POST", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_run", arguments: args } }, { accept: "application/json, text/event-stream" });

beforeEach(async () => {
  requests = [];
  upstream = () => { throw new Error("Unexpected upstream request"); };
  options = { bindings: { UPSTREAM_BASE: "https://mock-exa.invalid", ADMIN_TOKEN: "test-admin-token", CLIENT_TOKEN: CLIENT }, outboundService: async (req) => {
    const url = new URL(req.url);
    const entry = { path: url.pathname, search: url.search, method: req.method, key: req.headers.get("x-api-key"),
      accept: req.headers.get("accept"), lastEvent: req.headers.get("last-event-id"), beta: req.headers.get("exa-beta"),
      body: req.method !== "GET" && req.method !== "HEAD" ? await req.text() : undefined };
    requests.push(entry);
    return upstream(entry);
  } };
  runtime = await createRuntime(options);
  await fixture({ keys: KEYS.map((api_key) => ({ api_key })) });
});
afterEach(async () => {
  await runtime?.dispose();
  if (persistPath) { await rm(persistPath, { recursive: true, force: true }); persistPath = undefined; }
});

test("REST creation preserves bytes, all parameters and response metadata; polls use the creator", async () => {
  const raw = '{ "query": "研究 café", "effort": "auto", "metadata": {"client":"test"}, "newFutureField": true }';
  const responseBody = '{ "id": "agent_run_raw", "status": "queued", "newField": [1,2,3] }\n';
  upstream = (req) => req.method === "POST"
    ? new MockResponse(responseBody, { status: 201, headers: { "content-type": "application/json", "x-request-id": "upstream-id" } })
    : json({ id: "agent_run_raw", status: "completed", output: { text: "done" } });
  const response = await create(raw, { "exa-beta": "example-feature" });
  assert.equal(response.status, 201); assert.equal(await response.text(), responseBody);
  assert.equal(response.headers.get("x-request-id"), "upstream-id");
  assert.equal(requests[0].body, raw); assert.equal(requests[0].beta, "example-feature");
  const owner = requests[0].key;
  for (const key of KEYS.filter((key) => key !== owner)) await admin("keys", "PATCH", { api_key: key, disabled: true });
  const polled = await request("/agent/runs/agent_run_raw");
  assert.equal(polled.status, 200); assert.equal((await polled.json()).status, "completed");
  assert.equal(requests[1].key, owner);
  const logs = (await (await admin("requests")).json()).requests;
  assert.equal(logs.length, 2); assert.ok(logs.every((r) => r.source === "REST" && r.upstream === 1 && r.retries === 0));
  assert.ok(!JSON.stringify(logs).includes("研究 café"));
});

test("follow-ups inherit their parent's Key and bind children and grandchildren", async () => {
  await fixture({ runs: { agent_run_parent: KEYS[0] } });
  // Other accounts are the only possible random picks: continuation must ignore that pool.
  await admin("keys", "DELETE", { keys: [KEYS[0]] });
  upstream = (req) => req.method === "POST"
    ? json({ id: JSON.parse(req.body).previousRunId === "agent_run_parent" ? "agent_run_child" : "agent_run_grandchild", status: "completed" })
    : json({ id: req.path.split("/").at(-1), status: "completed" });
  assert.equal((await create({ query: "follow up", previousRunId: "agent_run_parent" })).status, 200);
  assert.equal((await request("/agent/runs/agent_run_child")).status, 200);
  assert.equal((await create({ query: "again", previousRunId: "agent_run_child" })).status, 200);
  assert.equal((await request("/agent/runs/agent_run_grandchild")).status, 200);
  assert.equal(requests.length, 4); assert.ok(requests.every((r) => r.key === KEYS[0]));
});

test("unknown IDs, opaque cursors and malformed bodies get native errors from one account", async () => {
  upstream = req => {
    const malformed = ["not json", "[]"].includes(req.body) || req.body?.includes('"previousRunId":null') || req.path.endsWith("%2Fbad");
    return json({ error: { code: malformed ? "BAD_REQUEST" : "NOT_FOUND" } }, malformed ? 400 : 404);
  };
  assert.equal((await request("/agent/runs/agent_run_unknown")).status, 404);
  assert.equal((await request("/agent/runs/agent_run_unknown/cancel", "POST", {})).status, 404);
  assert.equal((await create({ query: "follow up", previousRunId: "agent_run_unknown" })).status, 404);
  assert.equal((await create({ query: "follow up", previousRunId: null })).status, 400);
  assert.equal((await create("not json")).status, 400);
  assert.equal((await create([])).status, 400);
  assert.equal((await request("/agent/runs?cursor=agent_run_unknown")).status, 404);
  assert.equal((await request("/agent/runs/%2Fbad")).status, 400);
  assert.equal(requests.length, 8);
  assert.equal(new Set(requests.map(req => req.key)).size, 1);
});

test("cancel, stop, delete and event replay all retain the task owner and original content", async () => {
  await fixture({ runs: { agent_run_actions: KEYS[1] } });
  const eventBytes = 'id: 4\nevent: agent_run.started\ndata: {"id":"agent_run_actions","status":"running"}\n\n';
  upstream = (req) => req.path.endsWith("/events")
    ? new MockResponse(eventBytes, { headers: { "content-type": "text/event-stream" } })
    : req.method === "DELETE" ? new MockResponse(null, { status: 204 }) : json({ id: "agent_run_actions", status: "cancelled" });
  for (const action of ["cancel", "stop"]) assert.equal((await request("/agent/runs/agent_run_actions/" + action, "POST", {})).status, 200);
  const events = await request("/agent/runs/agent_run_actions/events?limit=10&cursor=event-3", "GET", undefined, { accept: "text/event-stream", "last-event-id": "3" });
  assert.equal(await events.text(), eventBytes);
  assert.equal(requests[2].lastEvent, "3"); assert.equal(requests[2].search, "?limit=10&cursor=event-3");
  assert.equal((await request("/agent/runs/agent_run_actions", "DELETE")).status, 204);
  assert.equal((await request("/agent/runs/agent_run_actions")).status, 200);
  assert.equal(requests.length, 5); assert.ok(requests.every((r) => r.key === KEYS[1]));
});

for (const status of [401, 402, 429, 500]) {
  test(`fixed-owner HTTP ${status} is returned unchanged without fallback`, async () => {
    await fixture({ runs: { agent_run_error: KEYS[0] } });
    const body = JSON.stringify({ error: { type: "UPSTREAM_TEST", code: "TEST", message: "account failure" } });
    upstream = () => new MockResponse(body, { status, headers: { "content-type": "application/json" } });
    const response = await request("/agent/runs/agent_run_error");
    assert.equal(response.status, status); assert.equal(await response.text(), body);
    assert.equal(requests.length, 1); assert.equal(requests[0].key, KEYS[0]);
    if (status === 429) {
      assert.equal((await request("/agent/runs/agent_run_error")).status, 503);
      assert.equal(requests.length, 1);
    }
  });
}

test("new creates may change Key after an explicit rejection and bind the successful Key", async () => {
  upstream = () => requests.length === 1 ? json({ error: "limited" }, 429) : json({ id: "agent_run_retry", status: "queued" });
  assert.equal((await create()).status, 200);
  assert.notEqual(requests[0].key, requests[1].key);
  const successfulKey = requests[1].key;
  assert.equal((await request("/agent/runs/agent_run_retry")).status, 200);
  assert.equal(requests[2].key, successfulKey);
  const logs = (await (await admin("requests")).json()).requests;
  assert.equal(logs[1].upstream, 2); assert.equal(logs[1].retries, 1);
});

test("ambiguous create network failures never duplicate a potentially paid run", async () => {
  let received = 0;
  const server = createServer((req) => { received++; req.socket.destroy(); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await runtime.dispose();
    runtime = await createRuntime({ outboundService: undefined, bindings: {
      UPSTREAM_BASE: `http://127.0.0.1:${server.address().port}`, ADMIN_TOKEN: "test-admin-token", CLIENT_TOKEN: CLIENT,
    } });
    await fixture({ keys: KEYS.map((api_key) => ({ api_key })) });
    const response = await create();
    assert.equal(response.status, 502); assert.match((await response.json()).error, /未自动重发/);
    assert.equal(received, 1);
    const logs = (await (await admin("requests")).json()).requests;
    assert.equal(logs[0].upstream, 1); assert.equal(logs[0].retries, 0);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test("an unfamiliar successful upstream representation is returned unchanged without repeating creation", async () => {
  upstream = () => json({ status: "running" });
  const response = await create();
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { status: "running" }); assert.equal(requests.length, 1);
});

test("paused task owners are rejected locally and re-enabling preserves ownership", async () => {
  await fixture({ runs: { agent_run_paused_rest: KEYS[1] } });
  await admin("keys", "PATCH", { api_key: KEYS[1], disabled: true });
  assert.equal((await request("/agent/runs/agent_run_paused_rest")).status, 503);
  assert.equal((await create({ query: "follow up", previousRunId: "agent_run_paused_rest" })).status, 503);
  assert.equal(requests.length, 0);
  await admin("keys", "PATCH", { api_key: KEYS[1], disabled: false });
  upstream = () => json({ id: "agent_run_paused_rest", status: "completed" });
  assert.equal((await request("/agent/runs/agent_run_paused_rest")).status, 200);
  assert.equal(requests[0].key, KEYS[1]);
});

test("oversized request bodies are rejected before upstream I/O", async () => {
  const response = await create(JSON.stringify({ query: "x".repeat(8 * 1024 * 1024) }));
  assert.equal(response.status, 413); assert.equal(requests.length, 0);
});

test("streamed creation binds before the first complete event reaches the client and remains streaming", async () => {
  const id = "agent_run_stream";
  const first = ': keep-alive\r\n\r\nid: 1\r\nevent: agent_run.created\r\ndata: {"id":"' + id + '","status":"queued","label":"研究"}\r\n\r\n';
  const last = 'id: 2\nevent: agent_run.completed\ndata: {"id":"' + id + '","status":"completed"}\n\n';
  let controller;
  const encoder = new TextEncoder();
  upstream = (req) => req.method === "POST" ? new MockResponse(new ReadableStream({ start(c) {
    controller = c;
    const bytes = encoder.encode(first);
    // Split through both field names and UTF-8 payload bytes.
    for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
  } }), { headers: { "content-type": "text/event-stream" } }) : json({ id, status: "running" });
  const response = await create(undefined, { accept: "text/event-stream" });
  const reader = response.body.getReader();
  let streamed = "";
  const decoder = new TextDecoder();
  while (!streamed.includes('"label":"研究"}\r\n\r\n')) {
    const { done, value } = await reader.read(); assert.equal(done, false);
    streamed += decoder.decode(value, { stream: true });
  }
  // The terminal event has not even been produced yet: mapping must already be durable.
  assert.equal((await request("/agent/runs/" + id)).status, 200);
  assert.equal(requests[1].key, requests[0].key);
  controller.enqueue(encoder.encode(last)); controller.close();
  while (true) { const { done, value } = await reader.read(); if (done) break; streamed += decoder.decode(value, { stream: true }); }
  streamed += decoder.decode();
  assert.equal(streamed, first + last);
});

test("list pagination pins cursor ownership and discovers run IDs without changing the official list", async () => {
  const first = { object: "list", data: [{ id: "agent_run_listed", status: "completed" }], hasMore: true, nextCursor: "agent_run_listed" };
  upstream = (req) => req.path === "/agent/runs"
    ? json(req.search.includes("cursor=") ? { object: "list", data: [{ id: "agent_run_next", status: "running" }], hasMore: false, nextCursor: null } : first)
    : json({ id: req.path.split("/").at(-1), status: "completed" });
  assert.deepEqual(await (await request("/agent/runs?limit=1")).json(), first);
  const owner = requests[0].key;
  const next = await request("/agent/runs?limit=1&cursor=agent_run_listed");
  assert.equal(next.status, 200);
  assert.equal((await request("/agent/runs/agent_run_next")).status, 200);
  assert.ok(requests.every((r) => r.key === owner));
});

test("MCP and REST share task ownership in both directions", async () => {
  let count = 0;
  upstream = req => {
    if (req.path === "/mcp") {
      assert.equal(JSON.parse(req.body).params.arguments.previousRunId, "agent_run_cross_1");
      const run = { id: "agent_run_cross_" + (++count), status: "completed" };
      return json({ jsonrpc: "2.0", id: 1, result: { structuredContent: run, content: [] } });
    }
    return req.method === "POST" ? json({ id: "agent_run_cross_" + (++count), status: "completed" })
      : json({ id: req.path.split("/").at(-1), status: "completed" });
  };
  await (await create()).text();
  const firstOwner = requests[0].key;
  const tool = await mcp({ query: "continue via MCP", previousRunId: "agent_run_cross_1" });
  assert.match(await tool.text(), /agent_run_cross_2/);
  assert.equal(requests[1].key, firstOwner);
  assert.equal((await request("/agent/runs/agent_run_cross_2")).status, 200);
  assert.equal(requests[2].key, firstOwner);
  assert.equal((await create({ query: "continue via REST", previousRunId: "agent_run_cross_2" })).status, 200);
  assert.equal(requests[3].key, firstOwner);
});

test("request log rows, events, trends and REST owners survive runtime recreation and code redeployment", async () => {
  const tempRoot = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Temp", "opencode") : (await import("node:os")).tmpdir();
  persistPath = await mkdtemp(join(tempRoot, "exa-rest-persistence-"));
  await runtime.dispose();
  options.resourcePersistencePath = persistPath;
  runtime = await createRuntime(options);
  await fixture({ keys: KEYS.map((api_key) => ({ api_key })) });
  upstream = (req) => json({ id: "agent_run_persist", status: req.method === "POST" ? "queued" : "completed" });
  await (await create()).text();
  const before = await (await admin("requests")).json();
  const beforeOverview = await (await admin("overview")).json();
  const beforeTrend = await (await admin("trend?range=7d")).json();
  const owner = requests[0].key;
  for (const revision of [undefined, "// test-only redeployment revision\n"]) {
    await runtime.dispose();
    runtime = await createRuntime({ ...options, revision });
    assert.deepEqual(await (await admin("requests")).json(), before);
    assert.deepEqual((await (await admin("overview")).json()).events, beforeOverview.events);
    assert.deepEqual(await (await admin("trend?range=7d")).json(), beforeTrend);
  }
  assert.equal((await request("/agent/runs/agent_run_persist")).status, 200);
  assert.equal(requests[1].key, owner);
});
