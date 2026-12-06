import type { RequestMetric } from "./telemetry";
import { roundUsd, type CostSnapshot } from "./cost";
import { matchesStoredRestRoute } from "./rest-routes";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OFFSET = 8 * HOUR;
type Summary = { [key: string]: SqlStorageValue; total: number; success: number; duration: number; upstream: number; retries: number };
type LoggedCall = Pick<RequestMetric, "upstream" | "source" | "operation" | "method" | "request_path">;

function isUpstreamCall(call: LoggedCall): boolean {
  if (call.upstream === 0) return false;
  // Oldest rows have no route metadata; their upstream attempts are the only evidence left.
  if (call.source !== "REST" || !call.request_path || !call.method) return true;
  return matchesStoredRestRoute(call.request_path, call.method, call.operation);
}

export class Analytics {
  constructor(private sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS request_hours (
      bucket INTEGER PRIMARY KEY, total INTEGER NOT NULL DEFAULT 0, success INTEGER NOT NULL DEFAULT 0,
      duration INTEGER NOT NULL DEFAULT 0, upstream INTEGER NOT NULL DEFAULT 0, retries INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS request_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, timestamp INTEGER NOT NULL,
      source TEXT NOT NULL, operation TEXT NOT NULL, client TEXT NOT NULL, status INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL, upstream INTEGER NOT NULL, retries INTEGER NOT NULL, key_hint TEXT NOT NULL, error TEXT NOT NULL,
      included_in_stats INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS request_log_time ON request_log(timestamp);
    CREATE TABLE IF NOT EXISTS pool_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp INTEGER NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL, key_hint TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS analytics_meta (name TEXT PRIMARY KEY, value INTEGER NOT NULL);`);
    // Additive/idempotent upgrade: old rows and rolling-deploy callers retain empty defaults.
    const columns = new Set(sql.exec<{ name: string }>(`PRAGMA table_info(request_log)`).toArray().map((row) => row.name));
    for (const column of ["method", "request_path", "user_agent"] as const) {
      if (!columns.has(column)) sql.exec(`ALTER TABLE request_log ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
    }
    for (const column of ["cost_usd", "task_cost_usd"] as const) {
      if (!columns.has(column)) sql.exec(`ALTER TABLE request_log ADD COLUMN ${column} REAL DEFAULT NULL`);
    }
    if (!columns.has("included_in_stats")) this.filterHistoricalCalls();
    sql.exec(`CREATE INDEX IF NOT EXISTS request_log_id ON request_log(id);
      CREATE TABLE IF NOT EXISTS task_costs (task_id TEXT PRIMARY KEY, total_usd REAL NOT NULL)`);
    sql.exec(`INSERT OR IGNORE INTO analytics_meta VALUES ('started', ?)`, Date.now());
  }

  /** Runs once in the schema transaction. Keep raw rows until normal retention expires. */
  private filterHistoricalCalls(): void {
    this.sql.exec(`ALTER TABLE request_log ADD COLUMN included_in_stats INTEGER NOT NULL DEFAULT 1`);
    const rows = this.sql.exec<LoggedCall & { seq: number }>(
      `SELECT seq, upstream, source, operation, method, request_path FROM request_log`);
    const excluded = rows.toArray().filter(row => !isUpstreamCall(row)).map(row => row.seq);
    if (!excluded.length) return;

    this.sql.exec(`UPDATE request_log SET included_in_stats=0 WHERE seq IN (SELECT value FROM json_each(?))`, JSON.stringify(excluded));
    // Subtract only identifiable rows: other calls in the same bucket may already have expired.
    this.sql.exec(`WITH excluded AS (
      SELECT CAST(timestamp / ${HOUR} AS INTEGER) * ${HOUR} AS bucket, COUNT(*) AS total, SUM(status < 400) AS success,
             SUM(duration_ms) AS duration, SUM(upstream) AS upstream, SUM(retries) AS retries
      FROM request_log WHERE included_in_stats=0 GROUP BY bucket
    ) UPDATE request_hours AS h SET total=h.total-e.total, success=h.success-e.success,
        duration=h.duration-e.duration, upstream=h.upstream-e.upstream, retries=h.retries-e.retries
      FROM excluded AS e WHERE h.bucket=e.bucket`);
    this.sql.exec(`UPDATE analytics_meta SET value=value-? WHERE name='total'`, excluded.length);
  }

  record(m: RequestMetric): void {
    // For new/undocumented routes the upstream is authoritative. Routing errors aren't business calls.
    if (m.knownRoute === false) {
      if (!m.upstream || m.status === 404 || m.status === 405) return;
    } else if (!isUpstreamCall(m)) return;
    const success = m.status < 400 ? 1 : 0;
    this.sql.exec(`INSERT INTO request_hours (bucket, total, success, duration, upstream, retries) VALUES (?, 1, ?, ?, ?, ?)
      ON CONFLICT(bucket) DO UPDATE SET total=total+1, success=success+excluded.success,
      duration=duration+excluded.duration, upstream=upstream+excluded.upstream, retries=retries+excluded.retries`,
    Math.floor(m.timestamp / HOUR) * HOUR, success, m.duration_ms, m.upstream, m.retries);
    const { seq } = this.sql.exec<{ seq: number }>(`INSERT INTO request_log (id,timestamp,source,operation,client,status,duration_ms,upstream,retries,key_hint,error,method,request_path,user_agent)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING seq`, m.id,m.timestamp,m.source,m.operation,m.client,m.status,m.duration_ms,m.upstream,m.retries,m.key_hint,m.error,
      m.method ?? "", m.request_path ?? "", m.user_agent ?? "").one();
    this.sql.exec(`INSERT INTO analytics_meta (name,value) VALUES ('total',1) ON CONFLICT(name) DO UPDATE SET value=value+1`);
    this.sql.exec(`DELETE FROM request_log WHERE seq <= ?`, seq - 5000);
    this.cleanup();
    if (m.cost && (m.cost.request_usd !== null || m.cost.tasks.length)) this.recordCost(m.id, m.cost);
  }

  /** Per-task high-water marks are persistent and updated synchronously to deduplicate concurrent polls. */
  recordCost(id: string, cost: CostSnapshot): void {
    const row = this.sql.exec<{ cost_usd: number | null; task_cost_usd: number | null }>(
      `SELECT cost_usd,task_cost_usd FROM request_log WHERE id=?`, id).toArray()[0];
    if (!row) return;
    let amount = row.cost_usd;
    let taskTotal = row.task_cost_usd;
    const valid = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1e6;
    if (valid(cost.request_usd)) amount = Math.max(amount ?? 0, roundUsd(cost.request_usd));
    for (const task of cost.tasks.slice(0, 100)) {
      if (!valid(task.total_usd) || !/^(?:agent|research):[A-Za-z0-9_.:-]{1,200}$/.test(task.id)) continue;
      const previous = this.sql.exec<{ total_usd: number }>(`SELECT total_usd FROM task_costs WHERE task_id=?`, task.id).toArray()[0]?.total_usd ?? 0;
      const total = roundUsd(task.total_usd);
      const delta = roundUsd(Math.max(0, total - previous));
      this.sql.exec(`INSERT INTO task_costs VALUES (?,?) ON CONFLICT(task_id) DO UPDATE SET total_usd=MAX(total_usd,excluded.total_usd)`, task.id, total);
      amount = roundUsd((amount ?? 0) + delta);
      taskTotal = Math.max(taskTotal ?? 0, total);
    }
    this.sql.exec(`UPDATE request_log SET cost_usd=?,task_cost_usd=? WHERE id=?`, amount, taskTotal, id);
  }

  markMcpError(id: string): void {
    const row = this.sql.exec<{ timestamp: number }>(`SELECT timestamp FROM request_log
      WHERE id=? AND source='MCP' AND status<400 AND included_in_stats=1`, id).toArray()[0];
    if (!row) return;
    this.sql.exec(`UPDATE request_log SET status=400,error='上游 MCP 工具错误（HTTP 2xx）' WHERE id=?`, id);
    this.sql.exec(`UPDATE request_hours SET success=success-1 WHERE bucket=?`, Math.floor(row.timestamp / HOUR) * HOUR);
  }

  event(kind: string, message: string, hint = ""): void {
    const { id } = this.sql.exec<{ id: number }>(`INSERT INTO pool_events(timestamp,kind,message,key_hint) VALUES (?,?,?,?) RETURNING id`, Date.now(), kind, message, hint).one();
    this.sql.exec(`DELETE FROM pool_events WHERE id <= ?`, id - 500);
  }

  cleanup(): void {
    const hour = Math.floor(Date.now() / HOUR) * HOUR;
    const previous = this.sql.exec<{ value: number }>(`SELECT value FROM analytics_meta WHERE name='cleanup'`).toArray()[0]?.value ?? 0;
    if (previous >= hour) return;
    this.sql.exec(`DELETE FROM request_log WHERE timestamp < ?`, hour - 7 * DAY);
    this.sql.exec(`DELETE FROM pool_events WHERE timestamp < ?`, hour - 30 * DAY);
    this.sql.exec(`DELETE FROM request_hours WHERE bucket < ?`, hour - 90 * DAY);
    this.sql.exec(`INSERT INTO analytics_meta VALUES ('cleanup',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value`, hour);
  }

  summary() {
    this.cleanup();
    const today = Math.floor((Date.now() + OFFSET) / DAY) * DAY - OFFSET;
    const sum = this.sql.exec<Summary>(`SELECT COALESCE(SUM(total),0) total, COALESCE(SUM(success),0) success,
      COALESCE(SUM(duration),0) duration, COALESCE(SUM(upstream),0) upstream, COALESCE(SUM(retries),0) retries
      FROM request_hours WHERE bucket>=?`, today).one();
    const meta = Object.fromEntries(this.sql.exec<{ name: string; value: number }>(`SELECT name,value FROM analytics_meta`).toArray().map((r) => [r.name,r.value]));
    return { today: { ...sum, failed: sum.total - sum.success, average_ms: sum.total ? Math.round(sum.duration / sum.total) : 0 },
      total: meta.total ?? 0, started_at: meta.started, timezone: "Asia/Shanghai" };
  }

  trend(range: "24h" | "7d" | "30d") {
    const step = range === "24h" ? HOUR : DAY;
    const count = range === "24h" ? 24 : range === "7d" ? 7 : 30;
    const end = range === "24h" ? Math.floor(Date.now() / HOUR) * HOUR : Math.floor((Date.now() + OFFSET) / DAY) * DAY - OFFSET;
    const start = end - (count - 1) * step;
    const rows = this.sql.exec<Summary & { bucket: number }>(`SELECT * FROM request_hours WHERE bucket>=? ORDER BY bucket`, start).toArray();
    const points = Array.from({ length: count }, (_, i) => ({ timestamp: start + i * step, total: 0, success: 0, failed: 0, upstream: 0, retries: 0 }));
    for (const row of rows) {
      const point = points[Math.floor((row.bucket - start) / step)];
      if (!point) continue;
      point.total += row.total; point.success += row.success; point.failed += row.total - row.success;
      point.upstream += row.upstream; point.retries += row.retries;
    }
    return { range, points, started_at: this.summary().started_at, timezone: "Asia/Shanghai" };
  }

  requests(filter: { source?: string; status?: string; search?: string; before?: number } = {}) {
    this.cleanup();
    const where: string[] = ["included_in_stats = 1", "timestamp >= ?"];
    const args: SqlStorageValue[] = [Date.now() - 7 * DAY];
    if (filter.source) { where.push("source = ?"); args.push(filter.source); }
    if (filter.status === "failed") where.push("status >= 400");
    if (filter.status === "success") where.push("status < 400");
    if (filter.status === "429") where.push("status = 429");
    if (filter.before) { where.push("seq < ?"); args.push(filter.before); }
    if (filter.search) { where.push("(operation LIKE ? OR client LIKE ? OR id LIKE ? OR method LIKE ? OR request_path LIKE ? OR user_agent LIKE ?)"); const q = `%${filter.search.slice(0, 120)}%`; args.push(q,q,q,q,q,q); }
    const rows = this.sql.exec(`SELECT * FROM request_log WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT 51`, ...args).toArray();
    return { requests: rows.slice(0,50), next: rows.length > 50 ? rows[49].seq : null };
  }

  events() {
    this.cleanup();
    return this.sql.exec(`SELECT * FROM pool_events WHERE timestamp >= ? ORDER BY id DESC LIMIT 20`, Date.now() - 30 * DAY).toArray();
  }
}
