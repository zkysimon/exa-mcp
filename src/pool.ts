import { DurableObject } from "cloudflare:workers";
import { Analytics } from "./analytics";
import { keyHint } from "./http";
import type { RequestMetric } from "./telemetry";
import type { CostSnapshot } from "./cost";

/**
 * 号池中一条 Exa API Key 账号记录（与旧版 data/accounts.json 字段兼容）。
 */
export interface KeyAccount {
  api_key: string;
  email?: string;
  created_at?: string;
  remark?: string;
  disabled?: boolean;
  cooldown_until?: number;
  requests?: number;
  successes?: number;
  last_used?: number;
  last_status?: number;
}

/** 客户端访问令牌记录（对应旧版 data/tokens.json）。 */
export interface TokenRecord {
  token: string;
  created_at?: string;
  remark?: string;
}

/** 管理后台号池概览。 */
export interface PoolStats {
  total_keys: number;
  cooling_keys: number;
  available_keys: number;
  disabled_keys: number;
  /** 累计派发 Key 次数（持久化，重启不清零）。 */
  total_requests_served: number;
  total_tokens: number;
  /** 累计因 401/402 剔除的失效 Key 数（持久化）。 */
  total_removed_keys: number;
  /** 累计进入冷却的次数（429，持久化）。 */
  total_cooldowns: number;
}

/** 失效 Key 的冷却时长：命中 429 限流后暂时跳过。 */
const COOLDOWN_MS = 60 * 60 * 1000;

interface AccountRow {
  [key: string]: SqlStorageValue;
  api_key: string;
  email: string | null;
  created_at: string | null;
  remark: string | null;
}

interface TokenRow {
  [key: string]: SqlStorageValue;
  token: string;
  created_at: string | null;
  remark: string | null;
}

/**
 * KeyPool：用单个 Durable Object 承载号池，替代原 Python 版的内存号池 + 文件。
 *
 * 优点：
 * - 部署时自动创建，无需手动绑定 KV/D1；
 * - DO 单线程执行，轮询与冷却计数天然原子，不会出现并发写坏数据；
 * - 底层 SQLite 持久化，重启不丢数据。
 */
export class KeyPool extends DurableObject<Env> {
  #analytics!: Analytics;
  #cache: { served: number; removed: number; cooldowns: number } | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS accounts (
          api_key    TEXT PRIMARY KEY,
          email      TEXT,
          created_at TEXT,
          remark     TEXT
        )
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS tokens (
          token      TEXT PRIMARY KEY,
          created_at TEXT,
          remark     TEXT
        )
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS counters (
          name  TEXT PRIMARY KEY,
          value INTEGER NOT NULL DEFAULT 0
        )
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS agent_runs (
          run_id     TEXT PRIMARY KEY,
          api_key    TEXT NOT NULL,
          created_at TEXT
        )
      `);
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS account_health (
        api_key TEXT PRIMARY KEY, disabled INTEGER NOT NULL DEFAULT 0, cooldown_until INTEGER NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL DEFAULT 0, successes INTEGER NOT NULL DEFAULT 0,
        last_used INTEGER NOT NULL DEFAULT 0, last_status INTEGER NOT NULL DEFAULT 0
      )`);
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS mcp_sessions (session_id TEXT PRIMARY KEY, api_key TEXT NOT NULL, last_used INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS mcp_sessions_last_used ON mcp_sessions(last_used)`);
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS client_accounts (client TEXT PRIMARY KEY, api_key TEXT NOT NULL)`);
      this.#analytics = ctx.storage.transactionSync(() => new Analytics(ctx.storage.sql));
    });
  }

  // ==================== 持久化计数器 ====================

  #counters(): { served: number; removed: number; cooldowns: number } {
    if (this.#cache) return this.#cache;
    const map = new Map<string, number>();
    for (const row of this.ctx.storage.sql.exec<{ name: string; value: number }>(
      `SELECT name, value FROM counters`,
    )) {
      map.set(row.name, Number(row.value));
    }
    this.#cache = {
      served: map.get("served") ?? 0,
      removed: map.get("removed") ?? 0,
      cooldowns: map.get("cooldowns") ?? 0,
    };
    return this.#cache;
  }

  #bump(name: "served" | "removed" | "cooldowns", by = 1): void {
    const counters = this.#counters();
    this.ctx.storage.sql.exec(
      `INSERT INTO counters (name, value) VALUES (?, ?)
       ON CONFLICT(name) DO UPDATE SET value = value + excluded.value`,
      name,
      by,
    );
    counters[name] += by;
  }

  // ==================== 号池读 ====================

  /** 号池 Key 总数（含冷却与暂停）。 */
  countKeys(): number {
    const rows = [
      ...this.ctx.storage.sql.exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM accounts`,
      ),
    ];
    return Number(rows[0]?.n ?? 0);
  }

  /** 列出全部 Key（完整 key，仅供管理后台使用）。 */
  listKeys(): KeyAccount[] {
    const rows = [
      ...this.ctx.storage.sql.exec<AccountRow>(
        `SELECT a.*, h.disabled, h.cooldown_until, h.requests, h.successes, h.last_used, h.last_status
           FROM accounts a LEFT JOIN account_health h ON a.api_key=h.api_key
          ORDER BY a.created_at ASC, a.api_key ASC`,
      ),
    ];
    return rows.map((r) => ({ ...rowToAccount(r), disabled: !!r.disabled,
      cooldown_until: Number(r.cooldown_until ?? 0), requests: Number(r.requests ?? 0),
      successes: Number(r.successes ?? 0), last_used: Number(r.last_used ?? 0), last_status: Number(r.last_status ?? 0) }));
  }

  /** 是否存在该 Key。 */
  hasKey(apiKey: string): boolean {
    const rows = [
      ...this.ctx.storage.sql.exec(
        `SELECT 1 FROM accounts WHERE api_key = ? LIMIT 1`,
        apiKey,
      ),
    ];
    return rows.length > 0;
  }

  /**
   * 随机取一个可用 Key：跳过冷却中的 Key；
   * 不绕过冷却或手动禁用；全部不可用时返回 null。
   */
  pickKey(scope?: string, replaceCooling = false): KeyAccount | null {
    const now = Date.now();
    if (scope) {
      const pinned = this.ctx.storage.sql.exec<AccountRow>(`SELECT a.* FROM client_accounts c
        JOIN accounts a ON a.api_key=c.api_key WHERE c.client=?`, scope).toArray()[0];
      if (pinned && this.keyAllowed(pinned.api_key)) {
        this.#bump("served");
        return rowToAccount(pinned);
      }
      if (pinned && !replaceCooling) return null;
    }
    const rows = [
      ...this.ctx.storage.sql.exec<AccountRow>(
        `SELECT a.* FROM accounts a LEFT JOIN account_health h ON a.api_key=h.api_key
         WHERE COALESCE(h.disabled,0)=0 AND COALESCE(h.cooldown_until,0)<=?`, now,
      ),
    ];
    if (rows.length === 0) return null;

    const row = rows[randomIndex(rows.length)];
    if (scope) this.ctx.storage.sql.exec(`INSERT OR REPLACE INTO client_accounts VALUES (?,?)`, scope, row.api_key);
    this.#bump("served");
    return rowToAccount(row);
  }

  // ==================== 号池写 ====================

  /** 批量新增 Key，返回真正新增的数量（已存在则跳过）。 */
  addKeys(accounts: KeyAccount[]): number {
    const inserted = this.#insertKeys(accounts);
    if (inserted) this.#analytics.event("info", `导入 ${inserted} 个 API Key`);
    return inserted;
  }

  #insertKeys(accounts: KeyAccount[]): number {
    let added = 0;
    for (const acc of accounts) {
      const key = (acc.api_key ?? "").trim();
      if (!key) continue;
      const cursor = this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO accounts (api_key, email, created_at, remark)
         VALUES (?, ?, ?, ?)`,
        key,
        (acc.email ?? "").trim(),
        (acc.created_at ?? "").trim() || new Date().toISOString(),
        (acc.remark ?? "").trim(),
      );
      if (cursor.rowsWritten > 0) added += 1;
    }
    return added;
  }

  /** 批量删除 Key，返回删除数量。 */
  deleteKeys(keys: string[]): number {
    let removed = 0;
    for (const key of keys) {
      const cursor = this.ctx.storage.sql.exec(
        `DELETE FROM accounts WHERE api_key = ?`,
        key,
      );
      if (cursor.rowsWritten > 0) removed += 1;
      this.ctx.storage.sql.exec(`DELETE FROM account_health WHERE api_key=?`, key);
    }
    if (removed) this.#analytics.event("info", `手动删除 ${removed} 个 API Key`);
    return removed;
  }

  /** 标记 Key 进入冷却（429 限流等临时故障）。 */
  markBad(apiKey: string): void {
    this.ctx.storage.sql.exec(`INSERT INTO account_health(api_key,cooldown_until) VALUES (?,?)
      ON CONFLICT(api_key) DO UPDATE SET cooldown_until=excluded.cooldown_until`, apiKey, Date.now() + COOLDOWN_MS);
    this.#bump("cooldowns");
    this.#analytics.event("warning", "触发 429 限流，冷却 1 小时", keyHint(apiKey));
  }

  /** 永久移除失效 Key（401 无效 / 402 欠费）。 */
  removeKey(apiKey: string, status = 401): void {
    this.ctx.storage.sql.exec(`DELETE FROM accounts WHERE api_key = ?`, apiKey);
    this.ctx.storage.sql.exec(`DELETE FROM account_health WHERE api_key=?`, apiKey);
    this.#bump("removed");
    this.#analytics.event("error", `上游返回 ${status}，自动剔除失效 Key`, keyHint(apiKey));
  }

  updateKey(apiKey: string, patch: { remark?: string; disabled?: boolean; clear_cooldown?: boolean }): boolean {
    if (!this.hasKey(apiKey)) return false;
    if (patch.remark !== undefined) this.ctx.storage.sql.exec(`UPDATE accounts SET remark=? WHERE api_key=?`, patch.remark, apiKey);
    this.ctx.storage.sql.exec(`INSERT OR IGNORE INTO account_health(api_key) VALUES (?)`, apiKey);
    if (patch.disabled !== undefined) this.ctx.storage.sql.exec(`UPDATE account_health SET disabled=? WHERE api_key=?`, patch.disabled ? 1 : 0, apiKey);
    if (patch.clear_cooldown) this.ctx.storage.sql.exec(`UPDATE account_health SET cooldown_until=0 WHERE api_key=?`, apiKey);
    this.#analytics.event("info", patch.clear_cooldown ? "手动解除冷却" : patch.disabled === undefined ? "更新 Key 备注" : patch.disabled ? "手动暂停 Key" : "重新启用 Key", keyHint(apiKey));
    return true;
  }

  /** 固定归属的 Agent 不可绕过手动暂停与有效冷却；旧任务的归属仍保留。 */
  keyAllowed(apiKey: string): boolean {
    const row = this.ctx.storage.sql.exec(`SELECT disabled,cooldown_until FROM account_health WHERE api_key=?`, apiKey).toArray()[0];
    return !row || (!row.disabled && Number(row.cooldown_until) <= Date.now());
  }

  recordAttempt(apiKey: string, status: number): void {
    this.ctx.storage.sql.exec(`INSERT INTO account_health(api_key,requests,successes,last_used,last_status) VALUES (?,1,?,?,?)
      ON CONFLICT(api_key) DO UPDATE SET requests=requests+1,successes=successes+excluded.successes,
      last_used=excluded.last_used,last_status=excluded.last_status`, apiKey, status >= 200 && status < 400 ? 1 : 0, Date.now(), status);
  }

  recordRequest(metric: RequestMetric): void { this.#analytics.record(metric); }
  recordRequestCost(id: string, cost: CostSnapshot): void { this.#analytics.recordCost(id, cost); }
  markMcpError(id: string): void { this.ctx.storage.transactionSync(() => this.#analytics.markMcpError(id)); }
  dashboard() { return this.#analytics.summary(); }
  trend(range: "24h" | "7d" | "30d") { return this.#analytics.trend(range); }
  recentRequests(filter: { source?: string; status?: string; search?: string; before?: number }) { return this.#analytics.requests(filter); }
  recentEvents() { return this.#analytics.events(); }

  // ==================== Agent 运行归属 ====================

  /**
   * 记录 agent_run 由哪个 API Key 创建。
   * Agent 的 run 只能被创建它的 Key 读取，号池轮询必须固定到同一个 Key。
   */
  rememberAgentRun(runId: string, apiKey: string): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO agent_runs (run_id, api_key, created_at) VALUES (?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET api_key = excluded.api_key`,
      runId,
      apiKey,
      new Date().toISOString(),
    );
  }

  /** 查询 agent_run 的归属 Key；未知则返回 null。 */
  agentRunKey(runId: string): string | null {
    const rows = [
      ...this.ctx.storage.sql.exec<{ api_key: string }>(
        `SELECT api_key FROM agent_runs WHERE run_id = ? LIMIT 1`,
        runId,
      ),
    ];
    return rows[0]?.api_key ?? null;
  }

  /** 删除 agent_run 归属记录（Key 失效或运行结束后可清理）。 */
  forgetAgentRun(runId: string): void {
    this.ctx.storage.sql.exec(`DELETE FROM agent_runs WHERE run_id = ?`, runId);
  }

  static readonly sessionTtl = 7 * 86_400_000;

  rememberMcpSession(id: string, apiKey: string): void {
    const now = Date.now();
    this.ctx.storage.sql.exec(`DELETE FROM mcp_sessions WHERE last_used<?`, now - KeyPool.sessionTtl);
    this.ctx.storage.sql.exec(`INSERT OR REPLACE INTO mcp_sessions VALUES (?,?,?)`, id, apiKey, now);
  }

  mcpSessionKey(id: string): string | null {
    const now = Date.now();
    return this.ctx.storage.sql.exec<{ api_key: string }>(
      `UPDATE mcp_sessions SET last_used=? WHERE session_id=? AND last_used>=? RETURNING api_key`,
      now, id, now - KeyPool.sessionTtl).toArray()[0]?.api_key ?? null;
  }

  forgetMcpSession(id: string, owner: string): void {
    this.ctx.storage.sql.exec(`DELETE FROM mcp_sessions WHERE session_id=? AND api_key=?`, id, owner);
  }

  // ==================== 访问令牌 ====================

  listTokens(): TokenRecord[] {
    const rows = [
      ...this.ctx.storage.sql.exec<TokenRow>(
        `SELECT token, created_at, remark FROM tokens ORDER BY created_at ASC`,
      ),
    ];
    return rows.map((r) => ({
      token: r.token,
      created_at: r.created_at ?? undefined,
      remark: r.remark ?? undefined,
    }));
  }

  countTokens(): number {
    const rows = [
      ...this.ctx.storage.sql.exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM tokens`,
      ),
    ];
    return Number(rows[0]?.n ?? 0);
  }

  addTokens(tokens: TokenRecord[]): number {
    let added = 0;
    for (const item of tokens) {
      const token = (item.token ?? "").trim();
      if (!token) continue;
      const cursor = this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO tokens (token, created_at, remark)
         VALUES (?, ?, ?)`,
        token,
        (item.created_at ?? "").trim() || new Date().toISOString(),
        (item.remark ?? "").trim(),
      );
      if (cursor.rowsWritten > 0) added += 1;
    }
    return added;
  }

  deleteTokens(tokens: string[]): number {
    let removed = 0;
    for (const token of tokens) {
      const cursor = this.ctx.storage.sql.exec(
        `DELETE FROM tokens WHERE token = ?`,
        token,
      );
      if (cursor.rowsWritten > 0) removed += 1;
    }
    return removed;
  }

  hasToken(token: string): boolean {
    const rows = [
      ...this.ctx.storage.sql.exec(
        `SELECT 1 FROM tokens WHERE token = ? LIMIT 1`,
        token,
      ),
    ];
    return rows.length > 0;
  }

  tokenRemark(token: string): string | null {
    const row = this.ctx.storage.sql.exec<{ remark: string | null }>(`SELECT remark FROM tokens WHERE token=?`, token).toArray()[0];
    return row ? row.remark ?? "" : null;
  }

  // ==================== 统计 ====================

  stats(): PoolStats {
    const counters = this.#counters();
    const counts = this.ctx.storage.sql.exec<{ total: number; disabled: number; cooling: number }>(`
      SELECT COUNT(*) total,
        COALESCE(SUM(CASE WHEN h.disabled=1 THEN 1 ELSE 0 END),0) disabled,
        COALESCE(SUM(CASE WHEN COALESCE(h.disabled,0)=0 AND h.cooldown_until>? THEN 1 ELSE 0 END),0) cooling
      FROM accounts a LEFT JOIN account_health h ON a.api_key=h.api_key`, Date.now()).one();
    return {
      total_keys: counts.total,
      cooling_keys: counts.cooling,
      disabled_keys: counts.disabled,
      available_keys: counts.total - counts.disabled - counts.cooling,
      total_requests_served: counters.served,
      total_tokens: this.countTokens(),
      total_removed_keys: counters.removed,
      total_cooldowns: counters.cooldowns,
    };
  }

  /** 清空全部数据（危险操作，仅管理后台调用）。 */
  purgeAccounts(): number {
    const before = this.countKeys();
    this.ctx.storage.sql.exec(`DELETE FROM accounts`);
    this.ctx.storage.sql.exec(`DELETE FROM account_health`);
    if (before) this.#analytics.event("warning", `手动清空号池，删除 ${before} 个 Key`);
    return before;
  }
}

function rowToAccount(row: AccountRow): KeyAccount {
  return {
    api_key: row.api_key,
    email: row.email ?? undefined,
    created_at: row.created_at ?? undefined,
    remark: row.remark ?? undefined,
  };
}

/** 在 [0, n) 内取均匀随机下标（用于号池负载均衡，不涉及安全）。 */
function randomIndex(n: number): number {
  if (n <= 1) return 0;
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] % n;
}
