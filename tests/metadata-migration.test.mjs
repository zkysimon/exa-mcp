import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createRuntime } from "./admin-runtime.mjs";

test("metadata columns migrate an old SQLite database without losing records or counters, and remain after redeployment", async () => {
  const tempRoot = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA,"Temp","opencode") : (await import("node:os")).tmpdir();
  const path = await mkdtemp(join(tempRoot,"exa-metadata-migration-"));
  let runtime;
  const options = { resourcePersistencePath: path };
  const admin = async (route) => (await runtime.dispatchFetch("http://localhost/admin/api/"+route,{headers:{"x-admin-token":"test-admin-token"}})).json();
  try {
    runtime = await createRuntime({...options,entryPoint:"legacy-analytics-worker.mjs"});
    const { timestamp } = await (await runtime.dispatchFetch("http://localhost/seed")).json();
    await runtime.dispose();
    runtime = await createRuntime(options);
    let records = (await admin("requests")).requests;
    assert.equal(records.length,1);
    const legacy = records[0];
    assert.equal(legacy.id,"legacy-failure"); assert.equal(legacy.timestamp,timestamp); assert.equal(legacy.status,404);
    for (const field of ["method","request_path","user_agent"]) assert.equal(legacy[field],"");
    assert.equal(legacy.cost_usd,null); assert.equal(legacy.task_cost_usd,null);
    assert.equal((await admin("overview")).analytics.total,1);
    assert.equal((await admin("trend?range=7d")).points.reduce((n,p)=>n+p.total,0),1);
    await runtime.dispatchFetch("http://localhost/__fixture",{method:"POST",body:JSON.stringify({keys:[{api_key:"migration-account"}],tokens:[{token:"test-migration-client"}]})});
    const response = await runtime.dispatchFetch("http://localhost/batches?query=not-logged",{headers:{"user-agent":"NightlyProbe/3.0","x-api-key":"test-migration-client"}});
    await response.text();
    records = (await admin("requests")).requests;
    assert.equal(records.length,2); assert.deepEqual(records[1],legacy);
    assert.equal(records[0].request_path,"/batches"); assert.equal(records[0].method,"GET"); assert.equal(records[0].user_agent,"NightlyProbe/3.0");
    await runtime.dispose();
    runtime = await createRuntime({...options,revision:"// metadata redeployment\n"});
    assert.deepEqual((await admin("requests")).requests,records);
    assert.equal((await admin("overview")).analytics.total,2);
    // An old worker can still report metrics without the new optional properties during rollout.
    await runtime.dispatchFetch("http://localhost/__fixture",{method:"POST",body:JSON.stringify({metrics:[{
      id:"old-caller",timestamp:Date.now(),source:"REST",operation:"/other",client:"old-caller",status:404,duration_ms:1,upstream:1,retries:0,key_hint:"",error:"HTTP 404",
    }]})});
    const oldCaller = (await admin("requests")).requests[0];
    for (const field of ["method","request_path","user_agent"]) assert.equal(oldCaller[field],"");
  } finally { await runtime?.dispose(); await rm(path,{recursive:true,force:true}); }
});

test("retained wrong routes and local failures are excluded from history exactly once", async () => {
  const root = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Temp", "opencode") : (await import("node:os")).tmpdir();
  const path = await mkdtemp(join(root, "exa-upstream-history-"));
  const options = { resourcePersistencePath: path };
  let runtime;
  const admin = async route => (await runtime.dispatchFetch(`http://localhost/admin/api/${route}`, { headers: { "x-admin-token": "test-admin-token" } })).json();
  try {
    runtime = await createRuntime({ ...options, entryPoint: "legacy-analytics-worker.mjs" });
    await runtime.dispatchFetch("http://localhost/seed?metadata");
    for (const revision of ["", "// redeployed\n"]) {
      await runtime.dispose();
      runtime = await createRuntime({ ...options, revision });
      // A request from an older Worker finishing after the upgrade must not reintroduce noise.
      await runtime.dispatchFetch("http://localhost/__fixture", { method: "POST", body: JSON.stringify({ metrics: [{
        id: "late-probe", timestamp: Date.now(), source: "REST", operation: "/other", method: "GET", request_path: "/v1/models",
        client: "old-worker", status: 404, duration_ms: 100, upstream: 1, retries: 0, key_hint: "", error: "HTTP 404",
      }] }) });
      const { requests } = await admin("requests");
      assert.deepEqual(requests.map(row => row.id), ["upstream-success", "upstream-error", "legacy-failure"]);
      const { analytics } = await admin("overview");
      assert.equal(analytics.total, 3);
      assert.equal(analytics.today.success, 1);
      assert.equal(analytics.today.failed, 2);
      assert.equal(analytics.today.duration, 400);
      const { points } = await admin("trend?range=7d");
      assert.equal(points.reduce((total, p) => total + p.upstream, 0), 3);
    }
  } finally { await runtime?.dispose(); await rm(path, { recursive: true, force: true }); }
});
