import { fetchExa, fetchExaWithKey, keyPool } from "./exa";
import { jsonError } from "./http";
import { observeJsonMessages } from "./cost";

const RUN_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
type JsonObject = Record<string, unknown>;

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function runId(value: unknown): value is string {
  return typeof value === "string" && RUN_ID.test(value);
}

/** Returns null for non-Agent routes. Requests and upstream response bytes stay unchanged. */
export async function proxyAgentRequest(
  request: Request,
  env: Env,
  body: Uint8Array | undefined,
  makeRequest: (apiKey: string) => Request,
  accountScope?: string,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "");
  if (path !== "/agent/runs" && !path.startsWith("/agent/runs/")) return null;
  const pool = keyPool(env);
  let owner: string | null = null;
  const create = path === "/agent/runs" && request.method === "POST";
  const list = path === "/agent/runs" && request.method === "GET";
  let independentCreate = false;

  if (create) {
    let payload: unknown;
    try { payload = JSON.parse(new TextDecoder().decode(body)); }
    catch { /* Exa returns its own validation error for malformed bodies. */ }
    independentCreate = object(payload) && !("previousRunId" in payload);
    if (object(payload) && runId(payload.previousRunId)) {
      owner = await pool.agentRunKey(payload.previousRunId);
    }
  } else if (list) {
    const cursor = url.searchParams.get("cursor");
    if (runId(cursor)) owner = await pool.agentRunKey(cursor);
  } else {
    const match = /^\/agent\/runs\/([^/]+)/.exec(path);
    if (match) {
      let resourceId = match[1];
      try { resourceId = decodeURIComponent(resourceId); } catch { /* Forward malformed IDs unchanged. */ }
      if (runId(resourceId)) owner = await pool.agentRunKey(resourceId);
    }
  }

  let usedKey = owner ?? "";
  let response: Response;
  try {
    response = owner
      ? await fetchExaWithKey(env, owner, makeRequest)
      : await fetchExa(env, (apiKey) => { usedKey = apiKey; return makeRequest(apiKey); }, 4, {
        signal: request.signal, retryNetwork: request.method === "GET", accountScope, independentCreate,
      });
  } catch {
    request.signal.throwIfAborted();
    return jsonError(502, create
      ? "Agent 创建请求未获得可靠响应，未自动重发以免重复创建任务；请检查任务列表确认"
      : "请求 Agent 上游时发生网络异常");
  }
  if (!response.ok) return response;

  if (!create && !list) return response;
  let bound = false;
  return observeJsonMessages(response, async data => {
    if (!object(data)) return;
    if (create && !bound && runId(data.id)) {
      await pool.rememberAgentRun(data.id, usedKey);
      bound = true;
    }
    if (list && Array.isArray(data.data)) {
      for (const item of data.data) {
        if (object(item) && runId(item.id)) await pool.rememberAgentRun(item.id, usedKey);
      }
      if (runId(data.nextCursor)) await pool.rememberAgentRun(data.nextCursor, usedKey);
    }
  });
}
