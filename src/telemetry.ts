import { AsyncLocalStorage } from "node:async_hooks";
import { extractKey } from "./auth";
import { keyPool } from "./exa";
import { keyHint } from "./http";
import { requestDetails, type RequestDetails } from "./request-metadata";
import { captureResponseCost, CostCollector, responseCost, type CostSnapshot } from "./cost";

export interface RequestMetric {
  id: string;
  timestamp: number;
  source: "REST" | "MCP";
  operation: string;
  client: string;
  status: number;
  duration_ms: number;
  upstream: number;
  retries: number;
  key_hint: string;
  error: string;
  /** Absent on legacy callers/rows; filled from the incoming HTTP request for new calls. */
  method?: string;
  request_path?: string;
  user_agent?: string;
  cost?: CostSnapshot;
  /** Present on live REST calls. Unknown routes can be genuine new upstream endpoints. */
  knownRoute?: boolean;
}

interface CallScope {
  id: string;
  client: string;
  upstream: number;
  retries: number;
  keyHint: string;
  lastStatus: number;
  cost: CostCollector;
  recorded: Promise<void>;
}

// AsyncLocalStorage isolates concurrent calls, including multiple tools on one MCP connection.
const calls = new AsyncLocalStorage<CallScope>();
const clients = new AsyncLocalStorage<{ label: string; details: RequestDetails }>();

export async function withClient<T>(request: Request, env: Env, run: () => Promise<T>): Promise<T> {
  const token = extractKey(request);
  let label = "开放访问";
  if (token) {
    // Never persist a client credential, even a prefix of one.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    label = "令牌 · " + Array.from(new Uint8Array(digest).slice(0, 4), (b) => b.toString(16).padStart(2, "0")).join("");
    const remark = await keyPool(env).tokenRemark(token);
    if (remark) label = remark.slice(0, 80);
    else if (remark === null && env.CLIENT_TOKEN) label = "全局客户端";
  }
  const details = requestDetails(request, [token ?? "", env.ADMIN_TOKEN ?? "", env.CLIENT_TOKEN ?? ""]);
  return clients.run({ label, details }, run);
}

export async function trackCall<T>(
  env: Env,
  source: RequestMetric["source"],
  operation: string,
  run: () => Promise<T>,
  knownRoute?: boolean,
): Promise<T> {
  const start = Date.now();
  const incoming = clients.getStore();
  let recorded!: () => void;
  const id = crypto.randomUUID();
  const scope: CallScope = { id, client: incoming?.label ?? "内部调用", upstream: 0, retries: 0, keyHint: "", lastStatus: 0,
    cost: new CostCollector(), recorded: new Promise<void>(resolve => { recorded = resolve; }) };
  return calls.run(scope, async () => {
    try {
      return await run();
    } finally {
      try {
        if (scope.upstream > 0) {
          const status = scope.lastStatus;
          await keyPool(env).recordRequest({
            id, timestamp: start, source, operation, client: scope.client, status, duration_ms: Date.now() - start,
            knownRoute,
            upstream: scope.upstream, retries: scope.retries, key_hint: scope.keyHint,
            error: status < 400 ? "" : errorSummary(status),
            method: incoming?.details.method ?? "", request_path: incoming?.details.request_path ?? "",
            user_agent: incoming?.details.user_agent ?? "", cost: scope.cost.snapshot(),
          });
        }
      } catch { console.error(JSON.stringify({ message: "request metrics write failed" })); }
      finally { recorded(); }
    }
  });
}

/** MCP JSON calls can collect costs before their tool response is formatted. */
export function noteResponseCost(data: unknown, endpoint: string): void {
  calls.getStore()?.cost.add(responseCost(data, endpoint));
}

/** REST responses remain streaming; patch the logged row when a cost is available at EOF. */
export function observeResponseCost(env: Env, response: Response, endpoint: string): Response {
  const save = upstreamCostWriter(env);
  return save ? captureResponseCost(response, endpoint, save) : response;
}

/** Bind writes to the request before returning its streaming response to the caller. */
export function upstreamCostWriter(env: Env): ((cost: CostSnapshot) => Promise<void>) | undefined {
  const scope = calls.getStore();
  if (!scope || !scope.upstream) return;
  return async cost => {
    await scope.recorded;
    await keyPool(env).recordRequestCost(scope.id, cost);
  };
}

/** Hosted MCP can report a tool or JSON-RPC error inside a successful HTTP stream. */
export function mcpErrorWriter(env: Env): (() => Promise<void>) | undefined {
  const scope = calls.getStore();
  if (!scope) return;
  return async () => {
    await scope.recorded;
    await keyPool(env).markMcpError(scope.id);
  };
}

export async function recordAttempt(env: Env, apiKey: string, status: number, retry: boolean): Promise<void> {
  const scope = calls.getStore();
  if (scope) {
    scope.upstream++;
    if (retry) scope.retries++;
    scope.keyHint = keyHint(apiKey);
    scope.lastStatus = status;
  }
  // Key health is operational state: persist before trying another account.
  await keyPool(env).recordAttempt(apiKey, status);
}

function errorSummary(status: number): string {
  const messages: Record<number, string> = {
    400: "上游拒绝请求参数", 401: "上游密钥无效", 402: "上游账号额度不足",
    429: "上游请求限流", 500: "上游执行异常", 502: "上游网络或响应异常", 503: "上游服务不可用",
  };
  return messages[status] ?? `请求失败 · HTTP ${status}`;
}
