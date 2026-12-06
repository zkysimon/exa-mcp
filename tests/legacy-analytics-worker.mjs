// Old-schema fixture only: verifies an actual pre-upgrade SQLite database survives deployment.
import { DurableObject } from "cloudflare:workers";

export class KeyPool extends DurableObject {
  seed(withMetadata) {
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE request_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, timestamp INTEGER NOT NULL,
      source TEXT NOT NULL, operation TEXT NOT NULL, client TEXT NOT NULL, status INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL, upstream INTEGER NOT NULL, retries INTEGER NOT NULL, key_hint TEXT NOT NULL, error TEXT NOT NULL
    );
    CREATE TABLE request_hours (
      bucket INTEGER PRIMARY KEY, total INTEGER NOT NULL DEFAULT 0, success INTEGER NOT NULL DEFAULT 0,
      duration INTEGER NOT NULL DEFAULT 0, upstream INTEGER NOT NULL DEFAULT 0, retries INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE analytics_meta (name TEXT PRIMARY KEY, value INTEGER NOT NULL);`);
    const timestamp = Date.now();
    sql.exec(`INSERT INTO request_log (id,timestamp,source,operation,client,status,duration_ms,upstream,retries,key_hint,error)
      VALUES ('legacy-failure',?,'REST','/other','old-client',404,200,1,0,'masked','HTTP 404')`, timestamp);
    sql.exec(`INSERT INTO request_hours VALUES (?,1,0,200,1,0)`, Math.floor(timestamp / 3600000) * 3600000);
    sql.exec(`INSERT INTO analytics_meta VALUES ('started',?),('total',1)`, timestamp);
    if (withMetadata) {
      for (const column of ["method", "request_path", "user_agent"]) {
        sql.exec(`ALTER TABLE request_log ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
      }
      const rows = [
        ["oauth-probe", "REST", "/other", "GET", "/.well-known/oauth-protected-resource/mcp", 404, 1],
        ["mistyped-path", "REST", "/other", "GET", "/:redacted", 200, 1],
        ["wrong-method", "REST", "/search", "GET", "/search", 404, 1],
        ["local-error", "MCP", "agent_run", "POST", "/mcp", 503, 0],
        ["upstream-error", "REST", "/other", "GET", "/monitors/:id", 404, 1],
        ["upstream-success", "REST", "/other", "GET", "/websets/:id/webhooks/:id/attempts", 200, 1],
      ];
      for (const [id, source, operation, method, path, status, upstream] of rows) {
        sql.exec(`INSERT INTO request_log (id,timestamp,source,operation,client,status,duration_ms,upstream,retries,key_hint,error,method,request_path)
          VALUES (?,?,?,?,'client',?,100,?,0,'','',?,?)`, id, timestamp, source, operation, status, upstream, method, path);
        sql.exec(`UPDATE request_hours SET total=total+1,success=success+?,duration=duration+100,upstream=upstream+?`, Number(status < 400), upstream);
      }
      sql.exec(`UPDATE analytics_meta SET value=value+? WHERE name='total'`, rows.length);
    }
    return { timestamp };
  }
}

export default {
  async fetch(request, env) {
    return Response.json(await env.KEY_POOL.get(env.KEY_POOL.idFromName("default")).seed(new URL(request.url).searchParams.has("metadata")));
  },
};
