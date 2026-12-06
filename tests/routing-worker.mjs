// Test-only entry point. Never deployed: uses real tool handlers and local SQLite,
// but all upstream traffic is intercepted by Miniflare in routing.test.mjs.
import { keyPool } from "../src/exa.ts";
import { registerAgentRunTool } from "../src/mcp/agent.ts";
import { registerWebFetchTool } from "../src/mcp/fetch.ts";
import {
  registerWebSearchTool,
  registerWebSearchAdvancedTool,
} from "../src/mcp/search.ts";

export { KeyPool } from "../src/pool.ts";

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    const pool = keyPool(env);
    const body = await request.json();

    if (path === "/setup") {
      await pool.purgeAccounts();
      await pool.addKeys(body.keys.map((api_key) => ({ api_key })));
      for (const [runId, apiKey] of Object.entries(body.runs ?? {})) {
        await pool.rememberAgentRun(runId, apiKey);
      }
      return Response.json({ ok: true });
    }

    if (path === "/owner") {
      return Response.json({ apiKey: await pool.agentRunKey(body.runId) });
    }
    if (path === "/snapshot") {
      return Response.json({ stats: await pool.stats(), keys: await pool.listKeys(), analytics: await pool.dashboard() });
    }
    if (path === "/cooldown") {
      await pool.markBad(body.apiKey);
      return Response.json({ ok: true });
    }

    const tools = new Map();
    const server = {
      registerTool(name, config, handler) {
        tools.set(name, { config, handler });
      },
    };
    registerAgentRunTool(server, env);
    registerWebSearchTool(server, env);
    registerWebSearchAdvancedTool(server, env);
    registerWebFetchTool(server, env);

    const tool = tools.get(body.name);
    if (!tool) return new Response("Unknown test tool", { status: 404 });
    const args = tool.config.inputSchema.parse(body.arguments);
    return Response.json(await tool.handler(args));
  },
};
