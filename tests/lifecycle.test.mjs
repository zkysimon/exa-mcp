import assert from "node:assert/strict";
import { test } from "node:test";
import { createRuntime } from "./admin-runtime.mjs";

async function exercise(t) {
  const runtime = await createRuntime({ entryPoint: "lifecycle-worker.mjs" });
  t.after(() => runtime.dispose());
  return async (mode, path, session) => (await runtime.dispatchFetch("http://localhost", {
    method: "POST", body: JSON.stringify({ mode, path, session }),
  })).json();
}

test("client cancellation stops pooled, fixed-owner and MCP requests without failed key attempts", async t => {
  const run = await exercise(t);
  for (const mode of ["before", "disconnect"]) {
    for (const path of ["/contents", "/agent/runs/run", "/mcp"]) {
      const { status, calls, keys } = await run(mode, path, path === "/mcp" ? "s" : undefined);
      assert.equal(status, 499);
      assert.equal(calls, mode === "before" ? 0 : 1);
      assert.deepEqual(keys.map(k => k.requests), [0, 0]);
    }
  }
  const normal = await run("network", "/contents");
  assert.equal(normal.status, 200);
  assert.equal(normal.calls, 2);
  assert.equal(normal.keys.reduce((sum, k) => sum + k.requests, 0), 2);
});

test("expired sessions stay expired, and only the matching owner's 404 clears the binding", async t => {
  const run = await exercise(t);
  for (const [mode, status, owner] of [["expired", 200, null], ["server", 500, "a"], ["other", 404, "a"], ["gone", 404, null]]) {
    const result = await run(mode, "/mcp", mode);
    assert.equal(result.status, status, mode);
    assert.equal(result.owner, owner, mode);
  }
});
