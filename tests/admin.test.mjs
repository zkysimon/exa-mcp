import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { createRuntime, MockResponse } from "./admin-runtime.mjs";

let mf, upstream, attempts;
const json = (value, status = 200) => new MockResponse(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const fetch = (path, options) => mf.dispatchFetch("http://localhost" + path, options);
const admin = (path, method = "GET", body) => fetch("/admin/api/" + path, { method, headers: { "x-admin-token": "test-admin-token", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
const fixture = (body) => fetch("/__fixture", { method: "POST", body: JSON.stringify(body) });
const overview = async () => (await admin("overview")).json();
const proxy = (path = "/search", token) => fetch(path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { "x-api-key": token } : {}) }, body: JSON.stringify({ query: "private search text" }) });

beforeEach(async () => {
  attempts = [];
  upstream = () => json({ results: [] });
  mf = await createRuntime({ outboundService: async (request) => {
    attempts.push({ path: new URL(request.url).pathname, token: new URL(request.url).searchParams.get("token"), key: request.headers.get("x-api-key") });
    return upstream(request);
  } });
});
afterEach(async () => mf?.dispose());

test("status page is removed without exposing stats or contacting Exa", async () => {
  for (const path of ["/status", "/status/", "/status/anything"]) assert.equal((await fetch(path)).status,404);
  const root = await fetch("/", {redirect:"manual"});
  assert.equal(root.status,401);
  assert.equal(root.headers.get("location"),null);
  assert.deepEqual(await root.json(),{error:"Unauthorized: 未提供 Exa 访问密钥"});
  assert.equal((await fetch("/admin")).status,200);
  assert.deepEqual(await (await fetch("/health")).json(),{ok:true});
  assert.equal(attempts.length,0);
});

const mcpDiscovery = (path = "/mcp", headers = {}) => fetch(path, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
});

test("REST and MCP require a client token before setup and after the last token is removed", async () => {
  await fixture({ keys: [{ api_key: "upstream-account" }] });
  const assertDenied = async () => {
    attempts.length = 0;
    assert.equal((await proxy()).status, 401);
    assert.equal((await mcpDiscovery()).status, 401);
    assert.equal((await mcpDiscovery("/mcp/")).status, 401);
    assert.equal(attempts.length, 0);
  };
  await assertDenied();
  assert.equal((await overview()).auth_enabled, true);
  assert.equal((await overview()).client_token_configured, false);
  const created = await (await admin("tokens", "POST", { generate: 1 })).json();
  const [token] = created.generated;
  assert.equal((await overview()).client_token_configured, true);
  assert.equal((await proxy("/search", token)).status, 200);
  upstream = () => json({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
  assert.equal((await mcpDiscovery("/mcp", { authorization: "Bearer " + token })).status, 200);
  assert.equal(attempts.length, 2);
  assert.equal((await admin("tokens?all=1", "DELETE")).status, 200);
  await assertDenied();
  assert.equal((await proxy("/search", token)).status, 401);
  assert.equal((await mcpDiscovery("/mcp", { authorization: "Bearer " + token })).status, 401);
  assert.equal((await overview()).client_token_configured, false);
  assert.equal(attempts.length, 0);
});

test("the global client token works without a generated token, while invalid credentials are rejected", async () => {
  await mf.dispose();
  mf = await createRuntime({
    bindings: { UPSTREAM_BASE: "https://mock-exa.invalid", ADMIN_TOKEN: "test-admin-token", CLIENT_TOKEN: "test-global-client" },
    outboundService: async request => {
      attempts.push(new URL(request.url).pathname);
      return json({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
    },
  });
  await fixture({ keys: [{ api_key: "upstream-account" }] });
  assert.equal((await overview()).client_token_configured, true);
  assert.equal((await proxy()).status, 401);
  assert.equal((await proxy("/search", "wrong-client")).status, 401);
  assert.equal((await mcpDiscovery("/mcp", { authorization: "Bearer wrong-client" })).status, 401);
  assert.equal(attempts.length, 0);
  assert.equal((await proxy("/search", "test-global-client")).status, 200);
  assert.equal((await mcpDiscovery("/mcp/", { authorization: "Bearer test-global-client" })).status, 200);
  assert.deepEqual(attempts, ["/search", "/mcp"]);
});

test("only supported REST calls that reach Exa affect request logs, totals and trends", async () => {
  await fixture({ keys: [{ api_key: "upstream-account" }], tokens: [{ token: "client-token" }] });
  upstream = req => {
    const path = new URL(req.url).pathname;
    if (path === "/contents" || path === "/new-upstream-endpoint") return json({ results: [] });
    if (path === "/search" && req.method === "GET") return new MockResponse(null, { status: 405, headers: { allow: "POST" } });
    return json({ error: "not found" }, 404);
  };

  for (const name of ["oauth-protected-resource", "oauth-authorization-server", "openid-configuration"]) {
    const metadata = `/.well-known/${name}`;
    for (const path of [metadata, `${metadata}/mcp`, `/mcp${metadata}/`]) {
      const response = await fetch(`${path}?token=client-token`);
      assert.equal(response.status, 404, path);
    }
  }
  assert.equal((await fetch("/.well-known/oauth-protected-resource", { method: "HEAD" })).status, 404);
  for (const path of ["/favicon.ico", "/new-unknown-path", "/v1/models", "/mcp/sse", "/search/typo",
    "/agent/runs/a/unknown", "/websets/v0/websets/a/items/b/extra"]) {
    assert.equal((await fetch(`${path}?token=client-token`)).status, 404, path);
  }
  assert.equal((await proxy("/api/search", "client-token")).status, 404);
  const wrongMethod = await fetch("/search?token=client-token");
  assert.equal(wrongMethod.status, 405);
  assert.ok(wrongMethod.headers.get("allow").split(", ").includes("POST"));
  assert.equal((await fetch("/new-upstream-endpoint?token=client-token")).status, 200);
  assert.equal((await proxy("/contents", "client-token")).status, 200);
  upstream = () => json({ error: "not found" }, 404);
  assert.equal((await proxy("/search", "client-token")).status, 404);
  assert.ok(attempts.every(request => !request.path.includes(".well-known") && request.path !== "/favicon.ico"));
  const { requests } = await (await admin("requests")).json();
  assert.deepEqual(requests.map(row => [row.request_path, row.status]), [["/search", 404], ["/contents", 200], ["/:redacted", 200]]);
  const { today } = (await overview()).analytics;
  assert.equal(today.total, 3);
  assert.equal(today.failed, 1);
  assert.equal(today.upstream, 3);
  const { points } = await (await admin("trend?range=24h")).json();
  assert.equal(points.reduce((total, point) => total + point.total, 0), 3);
});

test("documented REST route families still proxy and keep resource IDs out of operation names", async () => {
  await fixture({ keys: [{ api_key: "upstream-account" }], tokens: [{ token: "client-token" }] });
  const calls = [
    ["POST", "/chat/completions"], ["POST", "/responses/resource-id/cancel"],
    ["GET", "/research/v1/resource-id"], ["DELETE", "/batches/resource-id"],
    ["PATCH", "/monitors/resource-id/"], ["GET", "/monitors/resource-id/runs/run-id"],
    ["GET", "/websets/v0/webhooks/resource-id/attempts"],
    ["POST", "/websets/v0/websets/resource-id/searches/search-id/cancel"],
  ];
  for (const [method, path] of calls) assert.equal((await fetch(path, { method, headers: { "x-api-key": "client-token" } })).status, 200, path);
  assert.deepEqual(attempts.map(request => request.path), calls.map(([, path]) => path));
  const { requests } = await (await admin("requests")).json();
  assert.equal(requests.length, calls.length);
  assert.ok(requests.every(row => !row.operation.includes("resource-id")));
});

test("root reports a missing key even when client authentication is otherwise unconfigured", async () => {
  await fixture({keys:[{api_key:"available-account"}]});
  const response=await fetch("/?token=anything",{redirect:"manual"});
  assert.equal(response.status,401);
  assert.deepEqual(await response.json(),{error:"Unauthorized: 未提供 Exa 访问密钥"});
  assert.equal(response.headers.get("cache-control"),"no-store");
  assert.equal(attempts.length,0);
  assert.equal((await overview()).analytics.total,0);
});

test("admin endpoints require authentication and validate parameters", async () => {
  for (const path of ["overview","trend","requests","keys"]) assert.equal((await fetch("/admin/api/"+path)).status,401);
  assert.equal((await admin("trend?range=100d")).status,400);
  assert.equal((await admin("requests?source=invalid")).status,400);
  assert.equal((await admin("requests?before=NaN")).status,400);
  assert.equal((await admin("tokens","POST",{generate:21})).status,400);
  assert.equal((await admin("keys","PATCH",{api_key:"missing",disabled:"true"})).status,400);
  assert.equal((await admin("overview")).headers.get("cache-control"),"no-store");
});

test("REST retries count as one business call and two upstream attempts", async () => {
  await fixture({ keys: [{api_key:"account-secret-11111111"},{api_key:"account-secret-22222222"}], tokens:[{token:"client-secret",remark:"OpenCode"}] });
  upstream = () => attempts.length === 1 ? json({error:"limited"},429) : json({results:[]});
  assert.equal((await proxy("/search","client-secret")).status,200);
  const data=await overview();
  assert.equal(data.analytics.today.total,1);assert.equal(data.analytics.today.success,1);
  assert.equal(data.analytics.today.upstream,2);assert.equal(data.analytics.today.retries,1);
  assert.equal(data.stats.cooling_keys,1);assert.equal(data.stats.available_keys,1);
  const logs=await (await admin("requests")).json();
  assert.equal(logs.requests[0].client,"OpenCode");assert.equal(logs.requests[0].source,"REST");
  assert.equal(logs.requests[0].upstream,2);assert.equal(logs.requests[0].retries,1);
  const serialized=JSON.stringify(logs);
  for(const secret of ["private search text","client-secret","account-secret-11111111","account-secret-22222222"])assert.ok(!serialized.includes(secret));
  assert.ok(data.events.some(e=>e.kind==="warning"));
});

test("exhausted retries preserve the upstream error in both the response and the dashboard", async () => {
  await fixture({ keys: [{ api_key: "only-account" }], tokens: [{ token: "client-token" }] });
  upstream = () => json({ error: "limited" }, 429);
  const response = await proxy("/search", "client-token");
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: "limited" });
  const { requests } = await (await admin("requests?status=429")).json();
  assert.deepEqual(requests.map(row => [row.status, row.upstream]), [[429, 1]]);
  assert.equal((await overview()).analytics.today.failed, 1);
});

test("empty and all-cooling pools fail gracefully without bypassing cooldown", async () => {
  await fixture({tokens:[{token:"client-token"}]});
  assert.equal((await proxy("/search", "client-token")).status,503);
  await fixture({keys:[{api_key:"cooling-account"}],cooling:["cooling-account"]});
  assert.equal((await proxy("/search", "client-token")).status,503);assert.equal(attempts.length,0);
  const data = await overview();
  assert.equal(data.stats.cooling_keys,1);
  assert.equal(data.analytics.total,0);
});

test("Key pause, note editing and explicit cooldown reset work", async () => {
  const key="manageable-account";
  await fixture({keys:[{api_key:key}],tokens:[{token:"client-token"}],cooling:[key]});
  assert.equal((await admin("keys","PATCH",{api_key:key,remark:"primary",disabled:true})).status,200);
  assert.equal((await proxy("/search", "client-token")).status,503);
  let keys=await (await admin("keys")).json();assert.equal(keys.keys[0].remark,"primary");assert.equal(keys.keys[0].disabled,true);
  await admin("keys","PATCH",{api_key:key,disabled:false,clear_cooldown:true});
  assert.equal((await proxy("/search", "client-token")).status,200);
  keys=await (await admin("keys")).json();assert.equal(keys.keys[0].requests,1);assert.equal(keys.keys[0].successes,1);
});

test("hosted MCP runs the tool; MCP handshakes do not count as business calls", async () => {
  await fixture({keys:[{api_key:"agent-account"}],tokens:[{token:"client-token",remark:"Test client"}]});
  upstream = async request => {
    assert.equal(request.url, "https://mcp.exa.ai/mcp");
    const rpc = await request.json();
    const result = rpc.method === "initialize" ? { capabilities: { tools: {} } }
      : { content: [], structuredContent: { id: "agent_run_test", status: "completed", output: { text: "done" } } };
    return json({ jsonrpc: "2.0", id: rpc.id, result });
  };
  const mcp = body => fetch("/mcp",{method:"POST",headers:{"content-type":"application/json",accept:"application/json, text/event-stream","x-api-key":"client-token"},body:JSON.stringify(body)});
  const init=await mcp({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"test",version:"1"}}});
  assert.equal(init.status,200);await init.text();
  assert.equal((await overview()).analytics.today.total,0);
  const res=await mcp({jsonrpc:"2.0",id:2,method:"tools/call",params:{name:"agent_run",arguments:{query:"private research"}}});
  const body=await res.text();assert.equal(res.status,200);assert.ok(body.includes("completed"),body);
  const data=await overview();assert.equal(data.analytics.today.total,1);assert.equal(data.analytics.today.upstream,1);assert.equal(data.analytics.today.retries,0);
  const logs=await (await admin("requests")).json();assert.equal(logs.requests[0].operation,"agent_run");assert.equal(logs.requests[0].client,"Test client");
});

test("request filters, cursor pagination, retention and trend buckets", async () => {
  const now=Date.now(),hour=3600000;
  const metrics=Array.from({length:57},(_,i)=>({id:"fixture-"+i,timestamp:now-i*1000,source:i%2?"MCP":"REST",operation:i%2?"web_search_exa":"/search",client:"test",status:i%3?200:429,duration_ms:100,upstream:1,retries:0,key_hint:"test…hint",error:""}));
  metrics.push({...metrics[0],id:"expired",timestamp:now-8*24*hour});
  await fixture({metrics});
  const first=await (await admin("requests")).json();assert.equal(first.requests.length,50);assert.ok(first.next);
  const second=await (await admin("requests?before="+first.next)).json();assert.equal(second.requests.length,7);assert.equal(second.next,null);
  assert.ok(!second.requests.some(r=>r.id==="expired"));
  const filtered=await (await admin("requests?source=MCP&status=failed&search=web_search")).json();assert.ok(filtered.requests.length);assert.ok(filtered.requests.every(r=>r.source==="MCP"&&r.status===429));
  for(const [range,count] of [["24h",24],["7d",7],["30d",30]]){
    const trend=await (await admin("trend?range="+range)).json();assert.equal(trend.points.length,count);
    assert.equal(trend.points.reduce((sum,p)=>sum+p.total,0),range==="30d"?58:57);
    if(range!=="24h")assert.equal((trend.points[0].timestamp+8*hour)%(24*hour),0);
  }
});

test("token remarks are stored and duplicate counts are accurate", async () => {
  const created=await (await admin("tokens","POST",{generate:2,remark:"Desktop"})).json();
  assert.equal(created.added,2);assert.ok(created.tokens.every(t=>t.remark==="Desktop"));
  const duplicate=await (await admin("tokens","POST",{tokens:[created.generated[0]]})).json();assert.equal(duplicate.added,0);
});

test("query-string credentials never reach the upstream", async () => {
  await fixture({keys:[{api_key:"upstream-account"}],tokens:[{token:"private-client"}]});
  assert.equal((await proxy("/search?token=private-client")).status,200);assert.equal(attempts[0].token,null);
});

test("concurrent callers keep client identity and retry statistics isolated", async () => {
  await fixture({keys:[{api_key:"shared-upstream-account"}],tokens:[{token:"client-A",remark:"Client A"},{token:"client-B",remark:"Client B"}]});
  const responses=await Promise.all([proxy("/search","client-A"),proxy("/contents","client-B")]);
  assert.ok(responses.every(r=>r.status===200));
  const logs=(await (await admin("requests")).json()).requests;
  assert.equal(logs.length,2);
  assert.equal(logs.find(r=>r.operation==="/search").client,"Client A");
  assert.equal(logs.find(r=>r.operation==="/contents").client,"Client B");
  assert.ok(logs.every(r=>r.upstream===1&&r.retries===0));
});

test("daily buckets split at Beijing midnight rather than UTC midnight", async () => {
  const hour=3600000,day=24*hour;
  const midnight=Math.floor((Date.now()+8*hour)/day)*day-8*hour;
  const base={source:"REST",operation:"/search",client:"boundary",status:200,duration_ms:100,upstream:1,retries:0,key_hint:"masked",error:""};
  await fixture({metrics:[{...base,id:"before-midnight",timestamp:midnight-1},{...base,id:"after-midnight",timestamp:midnight+1}]});
  const data=await overview();assert.equal(data.analytics.today.total,1);
  const trend=await (await admin("trend?range=7d")).json();
  assert.equal(trend.points.at(-1).total,1);assert.equal(trend.points.at(-2).total,1);
});

test("a locally paused MCP status call does not dispatch or create a request metric", async () => {
  const key="paused-owner-account";
  await fixture({keys:[{api_key:key}],tokens:[{token:"client-token"}],runs:{agent_run_paused:key}});
  await admin("keys","PATCH",{api_key:key,disabled:true});
  const response=await fetch("/mcp",{method:"POST",headers:{"content-type":"application/json",accept:"application/json, text/event-stream","x-api-key":"client-token"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"agent_run_status",arguments:{runId:"agent_run_paused"}}})});
  assert.equal(response.status, 503);
  const logs=(await (await admin("requests")).json()).requests;
  assert.deepEqual(logs, []);
  assert.equal((await overview()).analytics.total, 0);
  assert.equal(attempts.length, 0);
});

test("failed upstream REST calls retain method, safe route and searchable User-Agent without altering requests", async () => {
  await fixture({ keys: [{ api_key: "test-upstream-account" }], tokens: [{ token: "private-client-token", remark: "Desktop" }] });
  let actual;
  upstream = request => { actual = { method: request.method, url: request.url, agent: request.headers.get("user-agent") }; return json({ error: "not found" }, 404); };
  const agent = "NightlyProbe/1.2 private-client-token https://private.example/?q=hidden alice@example.com";
  const response = await fetch("/monitors/private-monitor?token=private-client-token&query=private-search", { headers: { "user-agent": agent } });
  assert.equal(response.status, 404);
  assert.equal(actual.method, "GET"); assert.equal(actual.agent, agent);
  assert.ok(actual.url.includes("query=private-search")); assert.ok(!actual.url.includes("private-client-token"));
  const logs = (await (await admin("requests?status=failed")).json()).requests;
  assert.equal(logs.length, 1);
  const row = logs[0];
  assert.equal(row.method, "GET"); assert.equal(row.request_path, "/monitors/:id"); assert.equal(row.operation, "/monitors/:id");
  assert.ok(row.user_agent.startsWith("NightlyProbe/1.2"));
  for (const secret of ["private-client-token", "private-search", "private-monitor", "private.example", "alice@example.com"]) assert.ok(!JSON.stringify(row).includes(secret));
  for (const search of ["NightlyProbe", "/monitors/:id", "GET"]) {
    const matches = (await (await admin("requests?search=" + encodeURIComponent(search))).json()).requests;
    assert.equal(matches.length, 1); assert.equal(matches[0].id, row.id);
  }
});

test("MCP tool metrics capture their HTTP metadata but not parameters or URL credentials", async () => {
  await fixture({ keys: [{ api_key: "mcp-upstream-account" }], tokens: [{ token: "mcp-private-token" }] });
  const response = await fetch("/mcp?token=mcp-private-token", { method: "POST", headers: {
    "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": "OpenCode/2.0",
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "web_search_exa", arguments: { query: "sensitive research text" } } }) });
  await response.text();
  const row = (await (await admin("requests")).json()).requests[0];
  assert.equal(row.source, "MCP"); assert.equal(row.method, "POST");
  assert.equal(row.request_path, "/mcp"); assert.equal(row.user_agent, "OpenCode/2.0");
  assert.ok(!JSON.stringify(row).includes("mcp-private-token")); assert.ok(!JSON.stringify(row).includes("sensitive research text"));
});
