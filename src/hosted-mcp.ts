import { hostHeaderValidationResponse, localhostAllowedHostnames, localhostAllowedOrigins, originValidationResponse } from "@modelcontextprotocol/server";
import { accountScope } from "./auth";
import { CostCollector, observeJsonMessages, responseCost } from "./cost";
import { fetchExa, fetchExaWithKey, keyPool } from "./exa";
import { mcpErrorWriter, trackCall, upstreamCostWriter, withClient } from "./telemetry";

const hostList = (value: string) => value.split(",").map(host => host.trim()).filter(Boolean);
// Analytics labels only. Even unlisted tools go to the official server without modification.
const PUBLIC_TOOL_NAMES = new Set([
  "agent_run", "agent_run_status", "web_search_exa", "web_search_advanced_exa", "web_fetch_exa",
  "deep_researcher_start", "deep_researcher_check", "get_code_context_exa", "company_research_exa",
  "people_search_exa", "linkedin_search_exa", "deep_search_exa", "crawling_exa",
]);

export function validateMcpOrigin(request: Request, env: Env): Response | undefined {
  const { hostname } = new URL(request.url);
  const local = localhostAllowedHostnames();
  const workersDev = hostname.endsWith(".workers.dev");
  let hosts: string[] | undefined;
  if (env.MCP_HOSTS) hosts = hostList(env.MCP_HOSTS);
  else if (local.includes(hostname)) hosts = local;
  else if (workersDev) hosts = [hostname];
  const denied = hosts && hostHeaderValidationResponse(request, hosts);
  if (denied || env.MCP_ALLOWED_ORIGINS?.trim() === "*") return denied;
  const origins = env.MCP_ALLOWED_ORIGINS ? hostList(env.MCP_ALLOWED_ORIGINS) : [...localhostAllowedOrigins(), ...(workersDev ? [hostname] : [])];
  return originValidationResponse(request, origins);
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

function validId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(id);
}

/** Only inspect routing/usage metadata. Exa decides which tools, arguments and protocol versions it accepts. */
export async function proxyHostedMcp(request: Request, env: Env, body: Uint8Array | undefined,
  makeRequest: (apiKey: string) => Request): Promise<Response> {
  const rpc = body && parseJson(new TextDecoder().decode(body));
  const params = object(rpc) && rpc.method === "tools/call" && object(rpc.params) ? rpc.params : undefined;
  const tool = typeof params?.name === "string" ? params.name : undefined;
  const args = object(params?.arguments) ? params.arguments : {};
  const agent = tool === "agent_run" || tool === "agent_run_status";
  const parent = args.runId ?? args.previousRunId;
  const session = request.headers.get("mcp-session-id");
  const pool = keyPool(env);

  const send = async (): Promise<Response> => {
    const runOwner = agent && validId(parent) ? await pool.agentRunKey(parent) : null;
    const sessionOwner = session ? await pool.mcpSessionKey(session) : null;
    const build = (key: string) => {
      const outbound = makeRequest(key);
      if (session && (!sessionOwner || key === sessionOwner)) outbound.headers.set("mcp-session-id", session);
      return outbound;
    };
    let usedKey = runOwner ?? sessionOwner;
    const response = usedKey
      ? await fetchExaWithKey(env, usedKey, build)
      : await fetchExa(env, key => { usedKey = key; return build(key); }, 4, {
        signal: request.signal, retryNetwork: false, accountScope: await accountScope(request),
      });
    // A different run owner receives no session header; its 404 is unrelated.
    if (session && sessionOwner && usedKey === sessionOwner && response.status === 404) {
      await pool.forgetMcpSession(session, sessionOwner);
    }
    if (!response.ok || !usedKey) return response;

    const key = usedKey;
    const newSession = response.headers.get("mcp-session-id");
    if (newSession && newSession !== session) await pool.rememberMcpSession(newSession, key);
    if (session && sessionOwner === key && request.method === "DELETE") await pool.forgetMcpSession(session, key);
    if (!tool || !object(rpc)) return response;

    let endpoint = "/search";
    if (agent) endpoint = "/agent/runs";
    else if (tool === "web_fetch_exa" || tool === "crawling_exa") endpoint = "/contents";
    else if (tool.startsWith("deep_researcher_")) endpoint = "/research/v1";
    const saveCost = upstreamCostWriter(env);
    const markError = mcpErrorWriter(env);
    return observeJsonMessages(response, async message => {
      if (!object(message) || message.id !== rpc.id) return;
      const result = message.result;
      if (object(message.error) || (object(result) && result.isError === true)) {
        try { await markError?.(); }
        catch { console.error(JSON.stringify({ message: "MCP error metric write failed" })); }
        return;
      }
      if (!object(result)) return;
      let data = result.structuredContent;
      // Older tool results only carry a JSON text block.
      if (!object(data) && Array.isArray(result.content)) {
        const first = result.content[0];
        if (object(first) && first.type === "text" && typeof first.text === "string") data = parseJson(first.text);
      }
      if (!object(data)) return;
      if (agent && validId(data.id)) await pool.rememberAgentRun(data.id, key);
      const item = responseCost(data, endpoint);
      if (item && saveCost) {
        const collector = new CostCollector();
        collector.add(item);
        try { await saveCost(collector.snapshot()); }
        catch { console.error(JSON.stringify({ message: "request cost write failed" })); }
      }
    });
  };

  if (!tool) return send(); // Handshakes, discovery, resources and notifications are not business calls.
  // Unknown client-supplied names can contain private data. Only public Exa names are persisted.
  const operation = PUBLIC_TOOL_NAMES.has(tool) ? tool : "tools/call";
  return withClient(request, env, () => trackCall(env, "MCP", operation, send));
}
