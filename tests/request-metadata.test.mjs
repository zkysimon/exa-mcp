import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
const { transformSync } = createRequire(require.resolve("wrangler/package.json"))("esbuild");
const source = readFileSync(new URL("../src/request-metadata.ts", import.meta.url), "utf8");
const compiled = transformSync(source, { loader: "ts", format: "cjs", target: "es2022" }).code;
const module = { exports: {} };
runInNewContext(compiled, { module, URL });
const { sanitizePath, sanitizeUserAgent } = module.exports;

test("diagnostics retain useful endpoint and MCP discovery paths without query strings", () => {
  for (const [path, expected] of [
    ["/v1/models?token=hidden", "/v1/models"], ["/api/v1/search", "/api/v1/search"],
    ["/mcp/sse", "/mcp/sse"], ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server"],
    ["/v1/chat/completions", "/v1/chat/completions"], ["/favicon.ico", "/favicon.ico"],
    ["/search#hidden", "/search"],
  ]) assert.equal(sanitizePath(path), expected);
});

test("diagnostics hide identifiers, credentials, PII and unknown or encoded path segments", () => {
  for (const [path, expected] of [
    ["/agent/runs/agent_run_secret/events", "/agent/runs/:id/events"],
    ["/research/v1/private-task", "/research/v1/:redacted"],
    ["/responses/resp_private/cancel", "/responses/:id/cancel"],
    ["/token/secret-value/search", "/token/:redacted/search"],
    ["/api_key/models", "/api_key/:redacted"],
    ["/search/alice@example.com", "/search/:redacted"],
    ["/search/12345", "/search/:redacted"],
    ["/search/sk-secret", "/search/:redacted"],
    ["/search/%2573%256b-secret", "/search/:redacted"],
    ["/api/%76%31/models", "/api/v1/models"],
    ["/search/%ZZ", "/search/:redacted"],
    ["/search/%2Fprivate", "/search/:redacted"],
  ]) assert.equal(sanitizePath(path), expected);
  assert.equal(sanitizePath("/search/models", ["models"]), "/search/:redacted");
  assert.ok(sanitizePath("/models".repeat(100)).endsWith("/:truncated"));
  assert.ok(sanitizePath("/models".repeat(100)).length <= 256);
});

test("User-Agent retains common client names and versions, strips private data and is bounded", () => {
  for (const agent of ["curl/8.10.1", "python-httpx/0.28.1", "OpenCode/1.2.3 node/22.0.0", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36"]) {
    assert.equal(sanitizeUserAgent(agent), agent);
  }
  const raw = "Example/1.0 Bearer private-auth api_key=private-key https://example.com/?token=private-url alice@example.com 192.168.1.10 sk-exa-very-secret 12345678-abcd-abcd-abcd-123456789012";
  const safe = sanitizeUserAgent(raw);
  for (const secret of ["private-auth", "private-key", "private-url", "alice@example.com", "192.168.1.10", "sk-exa-very-secret", "12345678-abcd-abcd-abcd-123456789012"]) assert.ok(!safe.includes(secret));
  assert.equal(sanitizeUserAgent("Client/1.0 known-secret", ["known-secret"]), "Client/1.0 [redacted]");
  assert.equal(sanitizeUserAgent("Client/1.0 known%2Fsecret", ["known/secret"]), "Client/1.0 [redacted]");
  assert.equal(sanitizeUserAgent(null), "");
  assert.ok(sanitizeUserAgent("Client/1.0 ".repeat(100)).length <= 384);
  assert.equal(sanitizeUserAgent("a".repeat(5000)), "[oversized user-agent]");
  assert.equal(sanitizeUserAgent("Client/1.0\r\n\u202eInjected"), "Client/1.0 Injected");
});

test("request detail UI supports legacy rows and escapes client-controlled metadata", () => {
  const html = readFileSync(new URL("../src/admin.html", import.meta.url), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const helper = script.slice(script.indexOf("function money("), script.indexOf("function renderRecent("));
  const { requestDetailsHtml, requestOperation, money } = runInNewContext(helper + "; ({requestDetailsHtml,requestOperation,money});", {
    time: () => "test-time", duration: () => "1 ms",
    esc: value => String(value ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;"),
  });
  const legacy = { source: "REST", operation: "/other", status: 404 };
  assert.equal(requestOperation(legacy), "/other");
  assert.match(requestDetailsHtml(legacy), /<dt>请求路径（脱敏）<\/dt><dd>—<\/dd>/);
  const current = { ...legacy, method: "GET", request_path: "/v1/models", user_agent: '<img src=x onerror="alert(1)">' };
  assert.equal(requestOperation(current), "/v1/models");
  assert.ok(requestDetailsHtml(current).includes("&lt;img"));
  assert.ok(!requestDetailsHtml(current).includes("<img"));
  assert.equal(money(null), "—"); assert.equal(money(undefined), "—");
  assert.equal(money(0), "$0"); assert.equal(money(0.005), "$0.005");
  assert.equal(money(0.0000001), "$0.0000001");
  const priced = requestDetailsHtml({ ...current, cost_usd: 0.005, task_cost_usd: 0.025 });
  assert.ok(priced.includes("本次费用估算（USD）")); assert.ok(priced.includes("$0.005"));
  assert.ok(priced.includes("任务累计费用（USD）")); assert.ok(priced.includes("$0.025"));
});
