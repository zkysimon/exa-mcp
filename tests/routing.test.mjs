import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

// Use the same bundler/runtime dependencies as the installed Wrangler.
const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve("wrangler/package.json"));
const { build } = wranglerRequire("esbuild");
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire("miniflare");
const { Response: MockResponse } = require("undici");

const KEYS = ["test-account-A", "test-account-B", "test-account-C"];
let mf;
let options;
let persistPath;
let requests = [];
let upstream;

function json(value, status = 200) {
  return new MockResponse(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function fixture(path, body) {
  const response = await mf.dispatchFetch(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  return response.json();
}

const call = (name, args) => fixture("/call", { name, arguments: args });
const owner = (runId) => fixture("/owner", { runId });

before(async () => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("routing-worker.mjs", import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    external: ["cloudflare:workers", "node:*"],
    write: false,
  });
  const tempRoot = process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, "Temp", "opencode")
    : (await import("node:os")).tmpdir();
  persistPath = await mkdtemp(join(tempRoot, "exa-routing-"));
  options = convertV4MiniflareOptions({
    name: "exa-routing-test",
    modules: true,
    script: outputFiles[0].text,
    compatibilityDate: "2026-09-22",
    compatibilityFlags: ["nodejs_compat"],
    cf: false,
    bindings: { UPSTREAM_BASE: "https://mock-exa.invalid" },
    durableObjects: { KEY_POOL: { className: "KeyPool", useSQLite: true } },
    resourcePersistencePath: persistPath,
    outboundService: async (request) => {
      assert.equal(new URL(request.url).hostname, "mock-exa.invalid");
      const entry = {
        method: request.method,
        path: new URL(request.url).pathname,
        apiKey: request.headers.get("x-api-key"),
        body: request.method === "POST" ? await request.json() : undefined,
      };
      requests.push(entry);
      return upstream(entry);
    },
  });
  mf = new Miniflare(options);
  await mf.ready;
});

beforeEach(async () => {
  requests = [];
  upstream = () => { throw new Error("Unexpected upstream request"); };
  await fixture("/setup", { keys: KEYS });
});

after(async () => {
  await mf?.dispose();
  if (persistPath) await rm(persistPath, { recursive: true, force: true });
});

test("independent new Agent run selects a pooled account and pins polling", async () => {
  const id = "agent_run_independent";
  upstream = (request) => request.method === "POST"
    ? json({ id, status: "running" })
    : json({ id, status: "completed", output: { text: "done" } });

  const result = await call("agent_run", { query: "new research" });
  assert.equal(result.structuredContent.status, "completed");
  assert.equal(requests.length, 2);
  assert.ok(KEYS.includes(requests[0].apiKey));
  assert.equal(requests[0].body.effort, "low");
  assert.equal(requests[1].method, "GET");
  assert.equal(requests[1].apiKey, requests[0].apiKey);
  assert.deepEqual(await owner(id), { apiKey: requests[0].apiKey });
});

test("previousRunId inherits its owner's Key, including child and grandchild resumes", async () => {
  const parent = "agent_run_parent";
  const child = "agent_run_child";
  const grandchild = "agent_run_grandchild";
  // Only B/C are available for random selection. A is still the recorded owner.
  await fixture("/setup", { keys: KEYS.slice(1), runs: { [parent]: KEYS[0] } });
  upstream = (request) => {
    if (request.method === "POST") {
      return json({
        id: request.body.previousRunId === parent ? child : grandchild,
        status: "running",
      });
    }
    return json({ id: request.path.split("/").at(-1), status: "completed" });
  };

  const first = await call("agent_run", { query: "follow-up", previousRunId: parent });
  assert.equal(first.structuredContent.id, child);
  assert.deepEqual(await owner(child), { apiKey: KEYS[0] });
  await call("agent_run", { runId: child });
  const second = await call("agent_run", { query: "follow-up again", previousRunId: child });
  assert.equal(second.structuredContent.id, grandchild);
  assert.deepEqual(await owner(grandchild), { apiKey: KEYS[0] });
  await call("agent_run", { runId: grandchild });

  assert.equal(requests.length, 6);
  assert.ok(requests.every((request) => request.apiKey === KEYS[0]));
  assert.deepEqual(requests.filter((r) => r.method === "POST").map((r) => r.body.previousRunId),
    [parent, child]);
});

test("unknown previousRunId fails before sending any request or starting a task", async () => {
  const result = await call("agent_run", {
    query: "follow-up",
    previousRunId: "agent_run_missing",
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Unknown previousRunId.*no new run was started/);
  assert.equal(requests.length, 0);
});

for (const status of [401, 402, 429]) {
  test(`fixed-account follow-up HTTP ${status} does not fall back to another account`, async () => {
    const parent = `agent_run_error_${status}`;
    await fixture("/setup", { keys: KEYS, runs: { [parent]: KEYS[0] } });
    upstream = () => json({ error: "simulated account failure" }, status);

    const result = await call("agent_run", { query: "follow-up", previousRunId: parent });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, new RegExp(`error \\(${status}\\)`));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].apiKey, KEYS[0]);
  });
}

test("independent Agent runs still use the pool, not the most recent run owner", async () => {
  await fixture("/setup", {
    keys: [KEYS[1]],
    runs: { agent_run_unrelated_previous: KEYS[0] },
  });
  upstream = () => json({ id: "agent_run_unrelated_new", status: "completed" });
  await call("agent_run", { query: "unrelated new research" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].apiKey, KEYS[1]);
});

test("ordinary search, advanced search and fetch continue random pool balancing", async () => {
  upstream = () => json({ results: [] });
  for (const name of ["web_search_exa", "web_search_advanced_exa", "web_fetch_exa"]) {
    const offset = requests.length;
    for (let i = 0; i < 90; i++) {
      const result = await call(name, name === "web_fetch_exa"
        ? { urls: ["https://example.com"] }
        : { query: "routing test", numResults: 1 });
      assert.notEqual(result.isError, true);
    }
    const batch = requests.slice(offset);
    assert.equal(batch.length, 90);
    // No exact-count assertion: this is random balancing, not strict round-robin.
    assert.deepEqual(new Set(batch.map((r) => r.apiKey)), new Set(KEYS));
    assert.ok(batch.every((r) => r.path === (name === "web_fetch_exa" ? "/contents" : "/search")));
  }
});

test("run ownership persists across runtime restart for follow-up and resume", async () => {
  const parent = "agent_run_restart_parent";
  await fixture("/setup", { keys: KEYS, runs: { [parent]: KEYS[2] } });
  await mf.dispose();
  mf = new Miniflare(options);
  await mf.ready;

  const child = "agent_run_restart_child";
  upstream = () => json({ id: child, status: "completed" });
  const followUp = await call("agent_run", { query: "after restart", previousRunId: parent });
  assert.equal(followUp.structuredContent?.status, "completed");
  const resumed = await call("agent_run", { runId: child });
  assert.equal(resumed.structuredContent?.status, "completed");
  assert.equal(requests.length, 2);
  assert.ok(requests.every((r) => r.apiKey === KEYS[2]));
  assert.deepEqual(await owner(child), { apiKey: KEYS[2] });
});

test("cooldown, key health and business statistics persist across runtime restart", async () => {
  upstream = () => json({ results: [] });
  await call("web_search_exa", { query: "persistent statistics" });
  await fixture("/cooldown", { apiKey: KEYS[0] });
  const before = await fixture("/snapshot", {});
  assert.equal(before.stats.cooling_keys, 1);
  assert.equal(before.keys.reduce((n,k) => n + k.requests, 0), 1);
  await mf.dispose();
  mf = new Miniflare(options);
  await mf.ready;
  const after = await fixture("/snapshot", {});
  assert.equal(after.stats.cooling_keys, 1);
  assert.equal(after.stats.available_keys, 2);
  assert.equal(after.analytics.total, before.analytics.total);
  assert.equal(after.analytics.today.total, before.analytics.today.total);
  assert.equal(after.keys.find(k => k.api_key === KEYS[0]).cooldown_until, before.keys.find(k => k.api_key === KEYS[0]).cooldown_until);
  assert.equal(after.keys.reduce((n,k) => n + k.requests, 0), 1);
});
