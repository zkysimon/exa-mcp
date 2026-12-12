// Local-only Worker: exercise the production entry with controlled disconnects and SQLite age.
import app from "../src/index.ts";
import { KeyPool as ProductionPool } from "../src/pool.ts";
import { keyPool } from "../src/exa.ts";

export class KeyPool extends ProductionPool {
  ageSession(id) {
    this.ctx.storage.sql.exec("UPDATE mcp_sessions SET last_used=? WHERE session_id=?", Date.now() - 8 * 86400000, id);
  }
}

export default {
  async fetch(request, env) {
    const { mode, path, session } = await request.json();
    const pool = keyPool(env);
    await pool.addKeys([{ api_key: "a" }, { api_key: "b" }]);
    await pool.rememberAgentRun("run", "b");
    if (session) await pool.rememberMcpSession(session, "a");
    if (mode === "expired") await pool.ageSession(session);
    const controller = new AbortController();
    if (mode === "before") controller.abort();
    const headers = { host: "localhost", "x-api-key": "local", "content-type": "application/json" };
    if (session) headers["mcp-session-id"] = session;
    const incoming = new Request("http://localhost" + path, {
      headers, signal: controller.signal,
      ...(path === "/mcp" ? { method: "POST", body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: mode === "other" ? { name: "agent_run_status", arguments: { runId: "run" } } : { name: "web_search_exa" },
      }) } : {}),
    });
    let calls = 0;
    const original = globalThis.fetch;
    globalThis.fetch = async outbound => {
      calls++;
      if (mode === "disconnect") {
        controller.abort();
        throw new Error("disconnected");
      }
      if (mode === "network" && calls === 1) throw new Error("connection reset");
      if (mode === "other" && outbound.headers.has("mcp-session-id")) throw new Error("wrong owner");
      return new Response("{}", { status: mode === "other" || mode === "gone" ? 404 : mode === "server" ? 500 : 200 });
    };
    try {
      const response = await app.fetch(incoming, { ...env, CLIENT_TOKEN: "local" });
      await response.text();
      return Response.json({ status: response.status, calls, keys: await pool.listKeys(),
        owner: session ? await pool.mcpSessionKey(session) : null });
    } finally {
      globalThis.fetch = original;
    }
  },
};
