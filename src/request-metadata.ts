/** Privacy-safe diagnostics, not a copy of the request URL or headers. */
export interface RequestDetails {
  method: string;
  request_path: string;
  user_agent: string;
}

// Retain route vocabulary useful for diagnosing SDK probes and wrong base URLs.
// Unknown segments are deliberately not logged verbatim (they may be credentials or user data).
const ROUTE_WORDS = new Set([
  "api", "rest", "mcp", "sse", "http", "stream", "streamable-http", "messages", "message",
  "search", "contents", "findSimilar", "findsimilar", "answer", "research", "agent", "agents",
  "runs", "run", "events", "event", "cancel", "stop", "output", "results", "result", "status",
  "batch", "batches", "monitors", "monitor", "trigger", "websets", "webset", "items", "imports",
  "enrichments", "webhooks", "attempts", "teams", "team", "credits", "usage", "api-keys",
  "models", "model", "chat", "completions", "responses", "embeddings", "files", "health",
  "ping", "version", "info", "tools", "resources", "prompts", "list", "call", "fetch", "crawl",
  ".well-known", "oauth-authorization-server", "oauth-protected-resource", "openid-configuration",
  "oauth", "oauth2", "auth", "authorize", "authorization", "register", "registration", "callback",
  "token", "tokens", "key", "keys", "api_key", "api-key", "access_token", "access-token",
  "secret", "password", "login", "logout", "jwks", "jwks.json", "userinfo", "introspect", "revoke",
  "robots.txt", "favicon.ico", "sitemap.xml", "manifest.json", "openapi.json", "openapi.yaml",
  "swagger.json", "docs", "swagger", "index.html", "index.php", ".env", "wp-login.php", "wp-admin",
]);
const SENSITIVE_LABEL = /^(?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|key|secret|password|authorization)$/i;
const DYNAMIC_COLLECTION = /^(?:runs|responses|batches|monitors|websets|items|imports|enrichments|webhooks|api-keys|files)$/;
const RESOURCE_ACTION = /^(?:events|cancel|stop|output|results|runs|items|imports|enrichments|webhooks|attempts|trigger)$/;

function decodeSegment(value: string): string | null {
  try {
    for (let i = 0; i < 3 && value.includes("%"); i++) value = decodeURIComponent(value);
    return value.includes("%") ? null : value;
  } catch { return null; }
}

function includesSecret(value: string, secrets: readonly string[]): boolean {
  return secrets.some((secret) => secret.length > 0 && value.includes(secret));
}

export function sanitizePath(pathname: string, secrets: readonly string[] = []): string {
  // Defensive split as well: callers normally pass URL.pathname, never URL.href.
  const segments = pathname.split(/[?#]/, 1)[0].split("/").filter(Boolean);
  const safe: string[] = [];
  let previous = "";
  for (const encoded of segments.slice(0, 12)) {
    const part = decodeSegment(encoded);
    let segment = ":redacted";
    if (part && !includesSecret(part, secrets) && !SENSITIVE_LABEL.test(previous)) {
      if (DYNAMIC_COLLECTION.test(previous) && !RESOURCE_ACTION.test(part)) segment = ":id";
      else if (ROUTE_WORDS.has(part) || /^v\d{1,2}(?:beta\d?)?$/.test(part)) segment = part;
    }
    safe.push(segment);
    previous = part ?? "";
  }
  if (segments.length > 12) safe.push(":truncated");
  return ("/" + safe.join("/")).slice(0, 256);
}

export function sanitizeUserAgent(value: string | null, secrets: readonly string[] = []): string {
  if (!value) return "";
  if (value.length > 4096) return "[oversized user-agent]";
  // Replace known credentials BEFORE truncation, including URL-encoded forms.
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) {
    for (const variant of new Set([secret, encodeURIComponent(secret)])) value = value.split(variant).join("[redacted]");
  }
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\b(?:https?|wss?):\/\/[^\s<>"')]+/gi, "[url]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;()]+/gi, "[credential]")
    .replace(/\b(?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|authorization)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;()]+)/gi, "[credential]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email]")
    .replace(/((?:Chrome|Chromium|Firefox|Edg|Version|OPR)\/)?\b(?:\d{1,3}\.){3}\d{1,3}\b/g, (match, product: string | undefined) => product ? match : "[ip]")
    .replace(/\b(?:[a-f0-9]{0,4}:){2,}[a-f0-9:]{0,39}\b/gi, "[ip]")
    .replace(/\b(?:sk[-_][A-Za-z0-9_-]+|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|[a-f0-9]{16,}|[A-Za-z0-9_+=.-]{40,})\b/gi, "[redacted]")
    .replace(/\s+/g, " ").trim().slice(0, 384);
}

export function requestDetails(request: Request, secrets: readonly string[] = []): RequestDetails {
  return {
    method: /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE)$/.test(request.method) ? request.method : "OTHER",
    request_path: sanitizePath(new URL(request.url).pathname, secrets),
    user_agent: sanitizeUserAgent(request.headers.get("user-agent"), secrets),
  };
}
