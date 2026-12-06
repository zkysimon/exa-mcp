import adminHtml from "./admin.html";
import { handleAdminApi } from "./admin";
import { accountScope, extractKey, timingSafeEqual } from "./auth";
import { fetchExa, keyPool } from "./exa";
import { CORS_HEADERS, json, jsonError, log, preflight } from "./http";
import { proxyHostedMcp, validateMcpOrigin } from "./hosted-mcp";
import { KeyPool } from "./pool";
import { observeResponseCost, trackCall, withClient } from "./telemetry";
import { proxyAgentRequest } from "./agent-rest";
import { BodyTooLargeError, MAX_PROXY_BODY, readLimitedBody } from "./payload";
import { sanitizePath } from "./request-metadata";
import { matchRestRoute } from "./rest-routes";

// 必须从入口导出，wrangler 才能为 Durable Object 生成正确绑定类型。
export { KeyPool };

export default {
  async fetch(
    request: Request,
    env: Env,
  ): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (request.method === "OPTIONS") return preflight();

      if (path === "/") return jsonError(401, "Unauthorized: 未提供 Exa 访问密钥");
      if (path === "/health") return json({ ok: true });
      // 已移除公开统计页，不允许落入通用代理或暴露号池信息。
      if (path === "/status" || path.startsWith("/status/")) return jsonError(404, "Not Found");

      // ---------- 管理后台 ----------
      if (path === "/admin" || path === "/admin/") {
        return new Response(adminHtml, {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" },
        });
      }
      if (path === "/admin/api" || path.startsWith("/admin/api/")) {
        return await handleAdminApi(request, env, path);
      }

      // ---------- MCP（Streamable HTTP） ----------
      if (path === "/mcp" || path === "/mcp/") {
        const denied = await requireClient(request, env) ?? validateMcpOrigin(request, env);
        if (denied) return denied;
        return await proxyRequest(request, env, true);
      }

      // ---------- Exa REST 反向代理 ----------
      // Non-API clients probe these namespaces; the hosted MCP connection uses a pooled API key.
      if (/^\/(?:\.well-known(?:\/|$)|mcp\/|favicon\.ico$|robots\.txt$)/.test(path)) {
        return new Response(null, { status: 404, headers: CORS_HEADERS });
      }
      const route = matchRestRoute(path);
      const denied = await requireClient(request, env);
      if (denied) return denied;
      const knownRoute = route?.methods.includes(request.method) ?? false;
      return await withClient(request, env, () =>
        trackCall(env, "REST", route?.operation ?? "/other", () => proxyRequest(request, env), knownRoute),
      );
    } catch (err) {
      log({
        message: "unhandled request error",
        error: err instanceof Error ? err.message : String(err),
        path: sanitizePath(path, [extractKey(request) ?? "", env.ADMIN_TOKEN ?? "", env.CLIENT_TOKEN ?? ""]),
      });
      return jsonError(500, "Internal server error");
    }
  },
} satisfies ExportedHandler<Env>;

/** 客户端鉴权：CLIENT_TOKEN 或号池中的访问令牌；均未配置时保持开放（兼容旧行为）。 */
async function requireClient(
  request: Request,
  env: Env,
): Promise<Response | null> {
  const token = extractKey(request);
  const pool = keyPool(env);

  if (token) {
    if (env.CLIENT_TOKEN && (await timingSafeEqual(token, env.CLIENT_TOKEN))) {
      return null;
    }
    if (await pool.hasToken(token)) return null;
    return jsonError(
      401,
      "Unauthorized: 无效或缺失的 Exa 访问密钥（x-api-key / Authorization: Bearer / ?token=）",
    );
  }

  if (env.CLIENT_TOKEN) {
    return jsonError(401, "Unauthorized: 未提供 Exa 访问密钥");
  }
  if ((await pool.countTokens()) > 0) {
    return jsonError(401, "Unauthorized: 未提供 Exa 访问密钥");
  }
  // 未配置任何访问令牌：保持与旧版一致的开放行为。
  return null;
}

/** 将请求转发到 Exa 上游，带号池轮询与失效剔除。 */
async function proxyRequest(request: Request, env: Env, mcp = false): Promise<Response> {
  const incoming = new URL(request.url);
  const target = mcp ? new URL("https://mcp.exa.ai/mcp") : new URL(env.UPSTREAM_BASE);
  if (!mcp) target.pathname = incoming.pathname;
  target.search = incoming.search;
  for (const name of ["token", "api_key", "key", "exaApiKey"]) {
    if (target.searchParams.has(name)) target.searchParams.delete(name);
  }

  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  let body: Uint8Array | undefined;
  if (hasBody) {
    if (Number(request.headers.get("content-length")) > MAX_PROXY_BODY) return jsonError(413, "请求体不能超过 8 MiB");
    try { body = await readLimitedBody(request.body); }
    catch (error) {
      if (error instanceof BodyTooLargeError) return jsonError(413, "请求体不能超过 8 MiB");
      throw error;
    }
  }

  const makeRequest = (apiKey: string) => {
    const headers = new Headers(request.headers);
    headers.delete("host");
    headers.delete("content-length");
    headers.delete("authorization");
    headers.delete("x-admin-token");
    headers.delete("proxy-authorization");
    headers.delete("cookie");
    if (mcp) {
      headers.delete("origin"); // Already validated against this Worker's hostname.
      headers.delete("mcp-session-id"); // Sessions, like credentials, are scoped to the selected account.
    }
    headers.set("x-api-key", apiKey);
    return new Request(target.toString(), {
      method: request.method,
      headers,
      body,
      redirect: "manual",
      signal: request.signal,
    });
  };
  let res: Response;
  if (mcp) {
    res = await proxyHostedMcp(request, env, body, makeRequest);
  } else {
    const stateless = /^\/(?:search|contents|answer|findSimilar|context|chat\/completions)\/?$/.test(incoming.pathname);
    const scope = stateless ? undefined : await accountScope(request);
    const upstream = (await proxyAgentRequest(request, env, body, makeRequest, scope)) ??
      (await fetchExa(env, makeRequest, 4, { retryNetwork: ["GET", "HEAD"].includes(request.method), accountScope: scope }));
    res = observeResponseCost(env, upstream, incoming.pathname);
  }

  const out = new Headers(res.headers);
  for (const name of [
    "content-encoding",
    "content-length",
    "transfer-encoding",
    "connection",
    "server",
    "keep-alive",
  ]) {
    out.delete(name);
  }
  for (const [name, value] of Object.entries(CORS_HEADERS)) {
    out.set(name, value);
  }

  if (mcp && !out.has("access-control-expose-headers")) out.set("access-control-expose-headers", "Mcp-Session-Id, Mcp-Protocol-Version");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
}
