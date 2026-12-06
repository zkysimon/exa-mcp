import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { createRuntime, MockResponse } from "./admin-runtime.mjs";

let runtime, upstream, received;
const request = (path, options) => runtime.dispatchFetch("http://localhost" + path, options);
const rpc = (method, params) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
const send = (body, headers = {}, path = "/mcp") => request(path, {
  method: "POST", body, headers: { "x-api-key": "proxy-token", "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
});
const tool = (name, args) => rpc("tools/call", { name, arguments: args });
const json = (value, status = 200) => new MockResponse(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const reply = data => json({ jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: data } });

beforeEach(async () => {
  received = [];
  runtime = await createRuntime({ outboundService: async request => {
    received.push(request);
    return upstream(request);
  } });
  await request("/__fixture", { method: "POST", body: JSON.stringify({ keys: [{ api_key: "owner-a" }, { api_key: "owner-b" }], tokens: [{ token: "proxy-token" }] }) });
});
afterEach(async () => runtime?.dispose());

test("hosted discovery, unknown tool schemas, legacy argument handling and session headers are transparent", async () => {
  const session = "official-session";
  upstream = () => new MockResponse('{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"version":"upstream"}}}', {
    headers: { "content-type": "application/json", "mcp-session-id": session },
  });
  const initialized = await send(rpc("initialize", {}));
  assert.equal(initialized.headers.get("mcp-session-id"), session);
  const owner = received[0].headers.get("x-api-key");
  const list = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"agent_run_status","inputSchema":{"required":["runId"]}},{"name":"new_upstream_tool"}]}}\n\n';
  const raw = '{ "jsonrpc":"2.0", "id":1, "method":"tools/list", "params":{} }\n';
  upstream = async req => {
    assert.equal(req.url, "https://mcp.exa.ai/mcp?tools=agent_tools");
    assert.equal(await req.text(), raw);
    for (const header of ["cookie", "authorization", "x-admin-token"]) assert.equal(req.headers.get(header), null);
    assert.equal(req.headers.get("mcp-session-id"), session);
    assert.equal(req.headers.get("mcp-protocol-version"), "2025-11-25");
    assert.equal(req.headers.get("x-api-key"), owner);
    return new MockResponse(list, { headers: { "content-type": "text/event-stream", "x-request-id": "official-id" } });
  };
  const result = await send(raw, { "mcp-session-id": session, "mcp-protocol-version": "2025-11-25", cookie: "secret=local", "x-admin-token": "private", authorization: "Bearer private" }, "/mcp/?token=proxy-token&tools=agent_tools");
  assert.equal(result.headers.get("x-request-id"), "official-id");
  assert.equal(await result.text(), list);

  const legacy = tool("agent_run", { runId: "agent_run_old" });
  const error = '{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"validation from upstream"}}';
  upstream = async req => {
    assert.equal(await req.text(), legacy);
    return new MockResponse(error, { headers: { "content-type": "application/json" } });
  };
  assert.equal(await (await send(legacy, { "mcp-session-id": session })).text(), error);
  assert.equal(received.length, 3);
  const logs = await (await request("/admin/api/requests?status=failed", { headers: { "x-admin-token": "test-admin-token" } })).json();
  assert.deepEqual(logs.requests.map(row => [row.operation, row.status]), [["agent_run", 400]]);
});

test("an Agent status lookup reads the original task and keeps native REST and MCP results", async () => {
  const id = "agent_run_native";
  let owner;
  upstream = async req => {
    const url = new URL(req.url);
    if (url.hostname === "mcp.exa.ai") {
      const { params } = await req.json();
      if (params.name === "agent_run") {
        owner = req.headers.get("x-api-key");
        return reply({ id, status: "running" });
      }
      assert.equal(params.name, "agent_run_status");
      assert.deepEqual(params.arguments, { runId: id });
      assert.equal(req.headers.get("x-api-key"), owner);
      return reply({ id, status: "completed", output: { text: "result" } });
    }
    assert.equal(url.pathname, `/agent/runs/${id}`);
    assert.equal(req.method, "GET");
    assert.equal(req.headers.get("x-api-key"), owner);
    return json({ id, status: "running", extraField: true });
  };
  await (await send(tool("agent_run", { query: "research" }))).text();
  const status = await request(`/agent/runs/${id}?token=proxy-token`);
  assert.deepEqual(await status.json(), { id, status: "running", extraField: true });
  const result = await (await send(tool("agent_run_status", { runId: id }))).json();
  assert.deepEqual(result.result.structuredContent.output, { text: "result" });
  assert.equal(received.length, 3);
});
