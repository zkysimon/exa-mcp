import { extractKey, generateToken, timingSafeEqual } from "./auth";
import { json, jsonError } from "./http";
import { keyPool } from "./exa";
import type { KeyAccount, TokenRecord } from "./pool";

const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** 管理接口统一鉴权。返回 Response 表示拒绝，返回 null 表示通过。 */
async function requireAdmin(
  request: Request,
  env: Env,
): Promise<Response | null> {
  if (!env.ADMIN_TOKEN) {
    return jsonError(
      503,
      "ADMIN_TOKEN 未配置，管理接口已禁用。请先执行 npx wrangler secret put ADMIN_TOKEN",
    );
  }
  const provided = extractKey(request, ["x-admin-token", "x-api-key"]);
  if (!provided || !(await timingSafeEqual(provided, env.ADMIN_TOKEN))) {
    return jsonError(401, "管理密钥无效");
  }
  return null;
}

export async function handleAdminApi(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response> {
  const denied = await requireAdmin(request, env);
  if (denied) return denied;

  const suffix = pathname.replace(/^\/admin\/api\/?/, "");
  const method = request.method.toUpperCase();
  const pool = keyPool(env);

  // ---------- 概览 ----------
  if (suffix === "overview" && method === "GET") {
    const stats = await pool.stats();
    return json({
      stats,
      analytics: await pool.dashboard(),
      events: await pool.recentEvents(),
      auth_enabled: true,
      client_token_configured: !!env.CLIENT_TOKEN || stats.total_tokens > 0,
    });
  }

  if (suffix === "trend" && method === "GET") {
    const range = new URL(request.url).searchParams.get("range") ?? "7d";
    if (range !== "24h" && range !== "7d" && range !== "30d") return jsonError(400, "无效的时间范围");
    return json(await pool.trend(range));
  }
  if (suffix === "requests" && method === "GET") {
    const p = new URL(request.url).searchParams;
    const source = p.get("source") || undefined;
    const status = p.get("status") || undefined;
    const before = Number(p.get("before") || 0);
    if ((source && !["REST", "MCP"].includes(source)) || (status && !["success", "failed", "429"].includes(status)) || !Number.isSafeInteger(before) || before < 0) return jsonError(400, "无效的筛选条件");
    return json(await pool.recentRequests({ source, status, search: p.get("search") || undefined, before }));
  }

  // ---------- Keys ----------
  if (suffix === "keys" || suffix === "") {
    if (method === "PATCH") {
      const body = await readBody(request);
      if (!body || typeof body !== "object" || Array.isArray(body)) return jsonError(400, "无效的请求体");
      const b = body as Record<string, unknown>;
      if (typeof b.api_key !== "string" || (b.remark !== undefined && (typeof b.remark !== "string" || b.remark.length > 500)) ||
        (b.disabled !== undefined && typeof b.disabled !== "boolean") || (b.clear_cooldown !== undefined && typeof b.clear_cooldown !== "boolean")) return jsonError(400, "无效的 Key 或修改参数");
      const ok = await pool.updateKey(b.api_key, { remark: b.remark as string | undefined, disabled: b.disabled as boolean | undefined, clear_cooldown: b.clear_cooldown as boolean | undefined });
      return ok ? json({ ok }) : jsonError(404, "Key 不存在");
    }
    if (method === "GET") {
      const keys = await pool.listKeys();
      return json({ keys, total: keys.length });
    }
    if (method === "POST") {
      const accounts = await readKeys(request);
      if (!accounts.length) return jsonError(400, "未解析到任何有效 Key");
      const added = await pool.addKeys(accounts);
      return json({
        added,
        skipped: accounts.length - added,
        total: await pool.countKeys(),
      });
    }
    if (method === "DELETE") {
      const all = new URL(request.url).searchParams.get("all");
      if (all === "1" || all === "true") {
        const removed = await pool.purgeAccounts();
        return json({ removed, total: 0 });
      }
      const keys = await readStringList(request, ["keys", "api_keys", "api_key", "key"]);
      if (!keys.length) return jsonError(400, "缺少要删除的 Key");
      const removed = await pool.deleteKeys(keys);
      return json({ removed, total: await pool.countKeys() });
    }
    return jsonError(405, "Method Not Allowed");
  }

  if (suffix.startsWith("keys/")) {
    const key = decodeURIComponent(suffix.slice("keys/".length));
    if (method === "DELETE") {
      const removed = await pool.deleteKeys([key]);
      return json({ removed, total: await pool.countKeys() });
    }
    return jsonError(405, "Method Not Allowed");
  }

  // ---------- Tokens ----------
  if (suffix === "tokens") {
    if (method === "GET") {
      const tokens = await pool.listTokens();
      return json({ tokens, total: tokens.length });
    }
    if (method === "POST") {
      const body = await readBody(request);
      const records = parseTokens(body);
      // 支持 {"generate": 3} 自动生成
      const genCount = Number(
        (body && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>).generate
          : undefined) ?? 0,
      );
      if (!Number.isInteger(genCount) || genCount < 0 || genCount > 20) return jsonError(400, "生成数量须为 0–20 的整数");
      const generated: TokenRecord[] = [];
      const remark = body && typeof body === "object" && !Array.isArray(body) && typeof (body as Record<string, unknown>).remark === "string"
        ? String((body as Record<string, unknown>).remark).trim().slice(0, 80) : "";
      for (let i = 0; i < genCount; i++) {
        generated.push({ token: generateToken(), remark: remark || "auto" });
      }
      const all = [...records, ...generated];
      const added = all.length ? await pool.addTokens(all) : 0;
      const tokens = await pool.listTokens();
      return json({
        added,
        generated: generated.map((g) => g.token),
        tokens,
        total: tokens.length,
      });
    }
    if (method === "DELETE") {
      const all = new URL(request.url).searchParams.get("all");
      if (all === "1" || all === "true") {
        const existing = await pool.listTokens();
        const removed = await pool.deleteTokens(existing.map((t) => t.token));
        return json({ removed, total: 0 });
      }
      const tokens = await readStringList(request, ["tokens", "token", "keys"]);
      if (!tokens.length) return jsonError(400, "缺少要删除的令牌");
      const removed = await pool.deleteTokens(tokens);
      return json({ removed, total: await pool.countTokens() });
    }
    return jsonError(405, "Method Not Allowed");
  }

  if (suffix.startsWith("tokens/")) {
    const token = decodeURIComponent(suffix.slice("tokens/".length));
    if (method === "DELETE") {
      const removed = await pool.deleteTokens([token]);
      return json({ removed, total: await pool.countTokens() });
    }
    return jsonError(405, "Method Not Allowed");
  }

  return jsonError(404, "Not Found");
}

// ==================== 请求体解析 ====================

async function readBodyText(request: Request): Promise<string> {
  const len = Number(request.headers.get("content-length") ?? "0");
  if (len && len > MAX_BODY_BYTES) {
    throw new Error("请求体过大");
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new Error("请求体过大");
  return text;
}

async function readBody(request: Request): Promise<unknown> {
  const text = await readBodyText(request);
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * 解析 Key 上传，兼容多种格式：
 *  - accounts.json 导出：[{ "api_key": "...", "email": "...", "created_at": "..." }]
 *  - 纯 Key 数组：["key1", "key2"]
 *  - 包装对象：{ "keys": [...] } / { "accounts": [...] }
 *  - 纯文本：每行 `key` 或 `key,email,remark`
 */
async function readKeys(request: Request): Promise<KeyAccount[]> {
  const body = await readBody(request);
  return parseKeys(body);
}

export function parseKeys(body: unknown): KeyAccount[] {
  const collected: KeyAccount[] = [];
  collectKeys(body, collected);
  const seen = new Set<string>();
  return collected.filter((a) => {
    if (!a.api_key || seen.has(a.api_key)) return false;
    seen.add(a.api_key);
    return true;
  });
}

function collectKeys(body: unknown, out: KeyAccount[]): void {
  if (body == null) return;

  if (typeof body === "string") {
    for (const line of body.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (trimmed.startsWith("{")) {
        try {
          collectKeys(JSON.parse(trimmed), out);
          continue;
        } catch {
          /* 当作普通行处理 */
        }
      }
      const parts = trimmed.split(/[,\t]/).map((p) => p.trim());
      const acc = normalizeAccount(parts[0]);
      if (acc) {
        if (parts[1]) acc.email = parts[1];
        if (parts[2]) acc.remark = parts[2];
        out.push(acc);
      }
    }
    return;
  }

  if (Array.isArray(body)) {
    for (const item of body) collectKeys(item, out);
    return;
  }

  if (typeof body === "object") {
    const obj = body as Record<string, unknown>;
    for (const field of ["keys", "accounts", "data", "items", "list"]) {
      if (obj[field] !== undefined) collectKeys(obj[field], out);
    }
    const acc = normalizeAccount(obj);
    if (acc) out.push(acc);
  }
}

function normalizeAccount(input: unknown): KeyAccount | null {
  if (typeof input === "string") {
    const key = input.trim();
    return key ? { api_key: key } : null;
  }
  if (!input || typeof input !== "object") return null;

  const obj = input as Record<string, unknown>;
  const rawKey =
    firstString(obj, ["api_key", "apiKey", "key", "token", "sk", "value"]) ??
    "";
  const key = rawKey.trim();
  if (!key) return null;

  const email = firstString(obj, ["email", "mail", "account", "username"]);
  const remark = firstString(obj, ["remark", "note", "comment", "name", "desc"]);
  const created = firstString(obj, ["created_at", "createdAt", "time", "date"]);

  return {
    api_key: key,
    email: email?.trim() || undefined,
    remark: remark?.trim() || undefined,
    created_at: created?.trim() || undefined,
  };
}

export function parseTokens(body: unknown): TokenRecord[] {
  const out: TokenRecord[] = [];
  if (body == null) return out;

  const push = (value: unknown) => {
    if (typeof value === "string") {
      const token = value.trim();
      if (token) out.push({ token });
      return;
    }
    if (value && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      const token =
        firstString(obj, ["token", "key", "api_key", "apiKey", "value"]) ?? "";
      if (token.trim()) {
        out.push({
          token: token.trim(),
          remark: firstString(obj, ["remark", "note", "comment"]) ?? undefined,
        });
      }
    }
  };

  if (Array.isArray(body)) {
    for (const item of body) push(item);
  } else if (typeof body === "string") {
    for (const line of body.split(/\r?\n/)) {
      if (line.trim() && !line.trim().startsWith("#")) push(line);
    }
  } else if (typeof body === "object") {
    const obj = body as Record<string, unknown>;
    for (const field of ["tokens", "keys", "data", "items"]) {
      if (obj[field] !== undefined) {
        const nested = obj[field];
        if (Array.isArray(nested)) nested.forEach(push);
        else push(nested);
      }
    }
    push(obj);
  }

  const seen = new Set<string>();
  return out.filter((t) => {
    if (seen.has(t.token)) return false;
    seen.add(t.token);
    return true;
  });
}

async function readStringList(
  request: Request,
  fields: string[],
): Promise<string[]> {
  const out = new Set<string>();
  const url = new URL(request.url);
  for (const field of fields) {
    const value = url.searchParams.get(field);
    if (value) out.add(value);
  }
  const body = await readBody(request);
  collectStrings(body, fields, out);
  return [...out].filter(Boolean);
}

function collectStrings(body: unknown, fields: string[], out: Set<string>): void {
  if (body == null) return;
  if (typeof body === "string") {
    if (body.trim()) out.add(body.trim());
    return;
  }
  if (Array.isArray(body)) {
    for (const item of body) collectStrings(item, fields, out);
    return;
  }
  if (typeof body === "object") {
    const obj = body as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (fields.includes(key)) collectStrings(obj[key], fields, out);
    }
  }
}

function firstString(
  obj: Record<string, unknown>,
  names: string[],
): string | undefined {
  for (const name of names) {
    const value = obj[name];
    if (typeof value === "string" && value.trim()) return value;
    if (typeof value === "number") return String(value);
  }
  return undefined;
}
