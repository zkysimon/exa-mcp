import type { KeyPool } from "./pool";
import { jsonError } from "./http";
import { noteResponseCost, recordAttempt } from "./telemetry";

/**
 * 取得全局唯一的号池 Durable Object stub。
 * DO 方法调用是 RPC，天然按单线程串行执行，轮询/冷却不会竞争。
 */
export function keyPool(env: Env): DurableObjectStub<KeyPool> {
  return env.KEY_POOL.get(env.KEY_POOL.idFromName("default"));
}

export interface ExaResultItem {
  title?: string;
  url?: string;
  text?: string;
  [key: string]: unknown;
}

export interface ExaResponse {
  results?: ExaResultItem[];
  [key: string]: unknown;
}

/** 上游返回非 2xx 时抛出的错误，携带状态码便于调用方决定是否回退。 */
export class ExaHttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string) {
    super(`Exa 上游返回 HTTP ${status}: ${body.slice(0, 200)}`);
    this.name = "ExaHttpError";
    this.status = status;
    this.body = body;
  }
}

/**
 * 带号池轮询与自动重试的上游请求。
 *
 * 约定：
 *  - 401 / 402：Key 已失效或欠费，从号池永久删除后重试；
 *  - 429：临时限流，标记冷却后重试；
 *  - 其它状态码：直接返回（由调用方决定如何处理）。
 */
export async function fetchExa(
  env: Env,
  makeRequest: (apiKey: string) => Request,
  attempts = 4,
  options: { signal?: AbortSignal; retryNetwork?: boolean; accountScope?: string; independentCreate?: boolean } = {},
): Promise<Response> {
  const pool = keyPool(env);
  let last: Response | null = null;

  for (let i = 0; i < attempts; i++) {
    options.signal?.throwIfAborted();
    const account = await pool.pickKey(options.accountScope, i > 0 && options.independentCreate === true);
    if (!account) {
      return last ?? new Response(
        JSON.stringify({ error: "号池中暂无可用 Exa API Key" }),
        {
          status: 503,
          headers: { "content-type": "application/json; charset=utf-8" },
        },
      );
    }

    if (last) await last.body?.cancel();
    const request = makeRequest(account.api_key);
    request.signal.throwIfAborted();
    let res: Response;
    try {
      res = await fetch(request);
    } catch (err) {
      request.signal.throwIfAborted();
      await recordAttempt(env, account.api_key, 502, i > 0);
      last = null;
      if (options.retryNetwork === false || i === attempts - 1) throw err;
      continue;
    }

    request.signal.throwIfAborted();
    await recordAttempt(env, account.api_key, res.status, i > 0);

    if (res.status === 401 || res.status === 402) {
      await pool.removeKey(account.api_key, res.status);
      last = res;
      continue;
    }
    if (res.status === 429) {
      await pool.markBad(account.api_key);
      last = res;
      continue;
    }
    return res;
  }

  return (
    last ??
    new Response(JSON.stringify({ error: "重试多次请求 Exa 上游失败" }), {
      status: 502,
      headers: { "content-type": "application/json; charset=utf-8" },
    })
  );
}

/** Fixed-owner requests never retry or fall back to another account. Response body is untouched. */
export async function fetchExaWithKey(env: Env, apiKey: string, makeRequest: (apiKey: string) => Request): Promise<Response> {
  const pool = keyPool(env);
  if (!(await pool.keyAllowed(apiKey))) return jsonError(503, "该任务所属 Key 已暂停或仍在冷却中，请稍后重试");
  const request = makeRequest(apiKey);
  request.signal.throwIfAborted();
  let response: Response;
  try { response = await fetch(request); }
  catch (error) {
    request.signal.throwIfAborted();
    await recordAttempt(env, apiKey, 502, false);
    throw error;
  }
  request.signal.throwIfAborted();
  await recordAttempt(env, apiKey, response.status, false);
  if (response.status === 401 || response.status === 402) await pool.removeKey(apiKey, response.status);
  else if (response.status === 429) await pool.markBad(apiKey);
  return response;
}

/**
 * 调用 Exa 的 JSON 接口（供 MCP 工具使用），失败时抛错。
 */
export async function callExaJson<T = ExaResponse>(
  env: Env,
  endpoint: string,
  payload?: Record<string, unknown>,
  method: "GET" | "POST" = "POST",
): Promise<T> {
  const { data } = await callExaJsonUsingPool<T>(env, endpoint, payload, method);
  return data;
}

/**
 * 同 callExaJson，但同时返回本次实际使用的 API Key。
 * Agent 的 create / poll 必须落在同一个 Key 上，因此需要拿到具体 Key。
 */
export async function callExaJsonUsingPool<T = ExaResponse>(
  env: Env,
  endpoint: string,
  payload?: Record<string, unknown>,
  method: "GET" | "POST" = "POST",
): Promise<{ data: T; apiKey: string }> {
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  const base = env.UPSTREAM_BASE.replace(/\/$/, "");
  let usedKey = "";

  const res = await fetchExa(
    env,
    (apiKey) => {
      usedKey = apiKey;
      return new Request(`${base}/${endpoint.replace(/^\//, "")}`, {
        method,
        headers: {
          "x-api-key": apiKey,
          "content-type": "application/json",
        },
        body,
      });
    },
    3,
  );

  if (!res.ok) {
    const text = await res.text();
    throw new ExaHttpError(res.status, text);
  }
  const data = (await res.json()) as T;
  noteResponseCost(data, endpoint);
  return { data, apiKey: usedKey };
}

/**
 * 使用指定的 API Key 调用 Exa（Agent 轮询必须固定 Key）。
 * 401/402 会从号池剔除，429 会进入冷却。
 */
export async function callExaJsonWithKey<T = ExaResponse>(
  env: Env,
  apiKey: string,
  endpoint: string,
  payload?: Record<string, unknown>,
  method: "GET" | "POST" = "POST",
): Promise<T> {
  const base = env.UPSTREAM_BASE.replace(/\/$/, "");
  const res = await fetchExaWithKey(env, apiKey, (key) => new Request(`${base}/${endpoint.replace(/^\//, "")}`, {
    method,
    headers: {
      "x-api-key": key,
      "content-type": "application/json",
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  }));

  if (!res.ok) {
    throw new ExaHttpError(res.status, await res.text());
  }
  const data = (await res.json()) as T;
  noteResponseCost(data, endpoint);
  return data;
}
