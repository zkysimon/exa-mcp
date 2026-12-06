/**
 * 鉴权工具：安全比较 + 从请求中提取密钥。
 */

const encoder = new TextEncoder();

/**
 * 恒定时间字符串比较（先 SHA-256 到定长再比较，避免长度侧信道）。
 */
export async function timingSafeEqual(
  a: string,
  b: string,
): Promise<boolean> {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

/**
 * 从以下位置提取密钥，优先级从高到低：
 *  1. x-api-key / x-admin-token 头
 *  2. Authorization: Bearer <key> 或 Authorization: <key>
 *  3. URL 查询参数 token / api_key / key
 */
export function extractKey(
  request: Request,
  headerNames: string[] = ["x-api-key", "x-admin-token"],
): string | null {
  for (const name of headerNames) {
    const value = request.headers.get(name);
    if (value && value.trim()) return value.trim();
  }

  const auth = request.headers.get("authorization");
  if (auth) {
    const trimmed = auth.trim();
    if (trimmed.toLowerCase().startsWith("bearer ")) {
      const token = trimmed.slice(7).trim();
      if (token) return token;
    }
    if (trimmed) return trimmed;
  }

  const url = new URL(request.url);
  for (const param of ["token", "api_key", "key"]) {
    const value = url.searchParams.get(param);
    if (value && value.trim()) return value.trim();
  }
  return null;
}

/** A proxy credential represents one logical Exa account for sessions, lists and other stateful APIs. */
export async function accountScope(request: Request): Promise<string> {
  const token = extractKey(request);
  if (!token) return "open";
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(token));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** 生成一个安全的随机密钥（如 sk-exa-xxxx）。 */
export function generateToken(prefix = "sk-exa-"): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return (
    prefix +
    Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  );
}
