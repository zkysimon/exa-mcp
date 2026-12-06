import { z } from "zod";
import { ExaHttpError } from "../exa";

/**
 * 官方 exa-mcp-server 的常量与工具函数移植。
 * 参考：https://github.com/exa-labs/exa-mcp-server
 */

export const API_CONFIG = {
  DEFAULT_NUM_RESULTS: 10,
  DEFAULT_MAX_CHARACTERS: 3000,
} as const;

export const SEARCH_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: true,
  idempotentHint: true,
} as const;

/** 官方工具的 MCP 返回结构。 */
export type ToolResult = {
  content: Array<{ type: "text"; text: string; _meta?: Record<string, unknown> }>;
  structuredContent?: Record<string, unknown>;
  isError?: true;
};

// ==================== 宽松参数校验（与官方 validation.ts 一致） ====================

/** 把误传的数字/布尔值转成字符串，再做非空校验。 */
export function lenientString() {
  return z.preprocess(
    (v) => (typeof v === "number" || typeof v === "boolean" ? String(v) : v),
    z.string().trim().min(1),
  );
}

/** 字符串数字自动转换；非法值回退为 undefined。 */
export function lenientOptionalNumber() {
  return z.coerce.number().optional().catch(undefined);
}

/** 同上，但要求 >= 1。 */
export function lenientOptionalPositiveNumber() {
  return z.coerce.number().min(1).optional().catch(undefined);
}

/** "true"/"1"/"yes" 等常见写法转布尔；无法识别时回退 undefined。 */
export function lenientOptionalBoolean() {
  return z
    .preprocess((v) => {
      if (typeof v === "string") {
        const lower = v.toLowerCase();
        if (["true", "1", "yes"].includes(lower)) return true;
        if (["false", "0", "no"].includes(lower)) return false;
      }
      return v;
    }, z.boolean().optional())
    .catch(undefined);
}

// ==================== Exa 响应类型 ====================

export interface ExaSearchResult {
  id?: string;
  title?: string | null;
  url?: string;
  publishedDate?: string;
  author?: string;
  text?: string;
  summary?: string;
  highlights?: string[];
  highlightScores?: number[];
  image?: string;
  favicon?: string;
  score?: number;
  entities?: Record<string, unknown>[];
  extras?: { links?: string[]; imageLinks?: string[] };
  subpages?: ExaSearchResult[];
}

export interface ExaSearchNote {
  code: string;
  path: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface ExaSearchStatus {
  id: string;
  status: string;
  source?: string;
  error?: { tag: string; httpStatusCode?: number | null };
}

export interface ExaGroundingEntry {
  field?: string;
  citations: Array<{ url: string; title: string }>;
  confidence?: string;
}

export interface ExaSearchResponse {
  requestId?: string;
  autopromptString?: string;
  autoDate?: string;
  resolvedSearchType?: string;
  context?: string;
  output?: {
    content?: string | Record<string, unknown>;
    grounding?: ExaGroundingEntry[];
  };
  statuses?: ExaSearchStatus[];
  results?: ExaSearchResult[];
  warnings?: ExaSearchNote[];
  notices?: ExaSearchNote[];
  searchTime?: number;
  costDollars?: Record<string, unknown>;
  [key: string]: unknown;
}

// ==================== 响应清洗（与官方 exaResponseSanitizer.ts 一致） ====================

const SENSITIVE_RESPONSE_KEYS = new Set(["requestTags"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sanitized = value.filter((item): item is string => typeof item === "string");
  return sanitized.length > 0 ? sanitized : undefined;
}

function sanitizeNumberArray(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sanitized = value.filter((item): item is number => typeof item === "number");
  return sanitized.length > 0 ? sanitized : undefined;
}

function sanitizeObjectArray(value: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sanitized = value
    .map((item) => stripSensitiveKeys(item))
    .filter((item): item is Record<string, unknown> => isRecord(item));
  return sanitized.length > 0 ? sanitized : undefined;
}

function sanitizeStatuses(value: unknown): ExaSearchStatus[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sanitized = value
    .map((status) => {
      if (!isRecord(status)) return null;
      const { id, status: state, source, error } = status;
      if (typeof id !== "string" || typeof state !== "string") return null;
      const result: ExaSearchStatus = { id, status: state };
      if (typeof source === "string") result.source = source;
      if (isRecord(error) && typeof error.tag === "string") {
        result.error = {
          tag: error.tag,
          ...(typeof error.httpStatusCode === "number" || error.httpStatusCode === null
            ? { httpStatusCode: error.httpStatusCode }
            : {}),
        };
      }
      return result;
    })
    .filter((status): status is ExaSearchStatus => status !== null);
  return sanitized.length > 0 ? sanitized : undefined;
}

function sanitizeExtras(
  value: unknown,
): { links?: string[]; imageLinks?: string[] } | undefined {
  if (!isRecord(value)) return undefined;
  const sanitized: { links?: string[]; imageLinks?: string[] } = {};
  const links = sanitizeStringArray(value.links);
  if (links) sanitized.links = links;
  const imageLinks = sanitizeStringArray(value.imageLinks);
  if (imageLinks) sanitized.imageLinks = imageLinks;
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function sanitizeSearchOutput(value: unknown): ExaSearchResponse["output"] | undefined {
  if (!isRecord(value)) return undefined;
  const sanitized: NonNullable<ExaSearchResponse["output"]> = {};

  if ("content" in value) {
    sanitized.content = stripSensitiveKeys(value.content) as string | Record<string, unknown>;
  }

  if (Array.isArray(value.grounding)) {
    const grounding = value.grounding
      .map((entry) => {
        if (!isRecord(entry)) return null;
        const citations = Array.isArray(entry.citations)
          ? entry.citations
              .map((citation) => {
                if (!isRecord(citation)) return null;
                const { url, title } = citation;
                if (typeof url !== "string" || typeof title !== "string") return null;
                return { url, title };
              })
              .filter((citation): citation is { url: string; title: string } => citation !== null)
          : [];
        const result: ExaGroundingEntry = { citations };
        if (typeof entry.field === "string") result.field = entry.field;
        if (typeof entry.confidence === "string") result.confidence = entry.confidence;
        return result;
      })
      .filter((entry): entry is ExaGroundingEntry => entry !== null);
    if (grounding.length > 0) sanitized.grounding = grounding;
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function sanitizeSearchNote(value: unknown): ExaSearchNote | null {
  if (!isRecord(value)) return null;
  const { code, path, message } = value;
  if (typeof code !== "string" || typeof path !== "string" || typeof message !== "string") {
    return null;
  }
  return { code, path, message };
}

export function sanitizeSearchWarnings(value: unknown): ExaSearchNote[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const warnings = value
    .map((item) => sanitizeSearchNote(item))
    .filter((warning): warning is ExaSearchNote => warning !== null);
  return warnings.length > 0 ? warnings : undefined;
}

export function sanitizeSearchNotices(value: unknown): ExaSearchNote[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const notices = value.flatMap((item): ExaSearchNote[] => {
    const note = sanitizeSearchNote(item);
    if (note === null) return [];
    const details = isRecord(item) ? stripSensitiveKeys(item.details) : undefined;
    return [isRecord(details) ? { ...note, details } : note];
  });
  return notices.length > 0 ? notices : undefined;
}

export function stripSensitiveKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stripSensitiveKeys(item));
  if (!isRecord(value)) return value;
  const sanitized: Record<string, unknown> = {};
  for (const [key, nestedValue] of Object.entries(value)) {
    if (SENSITIVE_RESPONSE_KEYS.has(key)) continue;
    sanitized[key] = stripSensitiveKeys(nestedValue);
  }
  return sanitized;
}

export function sanitizeSearchResult(value: unknown): ExaSearchResult | null {
  if (!isRecord(value)) return null;
  const sanitized: ExaSearchResult = {};

  const stringFields = [
    "id",
    "url",
    "publishedDate",
    "author",
    "text",
    "summary",
    "image",
    "favicon",
  ] as const;
  for (const field of stringFields) {
    if (typeof value[field] === "string") sanitized[field] = value[field] as string;
  }

  if (typeof value.title === "string" || value.title === null) {
    sanitized.title = value.title;
  }
  if (typeof value.score === "number") sanitized.score = value.score;

  const highlights = sanitizeStringArray(value.highlights);
  if (highlights) sanitized.highlights = highlights;
  const highlightScores = sanitizeNumberArray(value.highlightScores);
  if (highlightScores) sanitized.highlightScores = highlightScores;
  const entities = sanitizeObjectArray(value.entities);
  if (entities) sanitized.entities = entities;
  const extras = sanitizeExtras(value.extras);
  if (extras) sanitized.extras = extras;

  if (Array.isArray(value.subpages)) {
    const subpages = value.subpages
      .map((subpage) => sanitizeSearchResult(subpage))
      .filter((subpage): subpage is ExaSearchResult => subpage !== null);
    if (subpages.length > 0) sanitized.subpages = subpages;
  }

  return sanitized;
}

function sanitizeSearchResults(value: unknown): ExaSearchResult[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sanitized = value
    .map((result) => sanitizeSearchResult(result))
    .filter((result): result is ExaSearchResult => result !== null);
  return sanitized.length > 0 ? sanitized : undefined;
}

function sanitizeTopLevelResponse(value: unknown): ExaSearchResponse {
  if (!isRecord(value)) return {};
  const sanitized: ExaSearchResponse = {};

  for (const field of [
    "requestId",
    "autopromptString",
    "autoDate",
    "resolvedSearchType",
    "context",
  ] as const) {
    if (typeof value[field] === "string") sanitized[field] = value[field] as string;
  }

  const output = sanitizeSearchOutput(value.output);
  if (output) sanitized.output = output;
  const statuses = sanitizeStatuses(value.statuses);
  if (statuses) sanitized.statuses = statuses;
  const results = sanitizeSearchResults(value.results);
  if (results) sanitized.results = results;
  if (typeof value.searchTime === "number") sanitized.searchTime = value.searchTime;
  const costDollars = stripSensitiveKeys(value.costDollars);
  if (isRecord(costDollars)) sanitized.costDollars = costDollars;

  return sanitized;
}

export function sanitizeSearchResponse(response: unknown): ExaSearchResponse {
  return sanitizeTopLevelResponse(response);
}

export function sanitizeContentsResponse(response: unknown): ExaSearchResponse {
  return sanitizeTopLevelResponse(response);
}

export function sanitizeDeepSearchStructuredResponse(
  response: unknown,
): Record<string, unknown> {
  const sanitized = sanitizeTopLevelResponse(response);
  const structured: Record<string, unknown> = {};

  if (sanitized.output) {
    const output: Record<string, unknown> = { ...sanitized.output };
    if (isRecord(response) && isRecord(response.output)) {
      output.content = response.output.content;
    }
    structured.output = output;
  }
  if (sanitized.results) structured.results = sanitized.results;
  if (sanitized.searchTime !== undefined) structured.searchTime = sanitized.searchTime;
  if (sanitized.costDollars) structured.costDollars = sanitized.costDollars;

  return structured;
}

// ==================== notices（与官方 searchNotes.ts 一致） ====================

export function logSearchWarnings(
  response: { warnings?: unknown } | null | undefined,
  logger: { log: (message: string) => void },
): void {
  for (const warning of sanitizeSearchWarnings(response?.warnings) ?? []) {
    logger.log(`Exa API warning ${warning.code} at ${warning.path}: ${warning.message}`);
  }
}

export function formatSearchNotices(notices: readonly ExaSearchNote[]): string {
  return notices.map((notice) => `Note: ${notice.message}`).join("\n");
}

function withNoticesBeforeResults(
  payload: Record<string, unknown>,
  value: unknown,
): Record<string, unknown> {
  const entries = Object.entries(payload).filter(([key]) => key !== "notices");
  const at = entries.findIndex(([key]) => key === "results");
  entries.splice(at === -1 ? entries.length : at, 0, ["notices", value]);
  return Object.fromEntries(entries);
}

export function withNoticeMessages(
  payload: Record<string, unknown>,
  notices: readonly ExaSearchNote[] | undefined,
): Record<string, unknown> {
  if (notices === undefined || notices.length === 0) return payload;
  return withNoticesBeforeResults(
    payload,
    notices.map((notice) => notice.message),
  );
}

export function withSearchNotices<R extends ToolResult>(
  result: R,
  notices: readonly ExaSearchNote[] | undefined,
): R {
  if (notices === undefined || notices.length === 0) return result;
  const lead = formatSearchNotices(notices);
  const [first, ...rest] = result.content;
  const content =
    first === undefined
      ? [{ type: "text" as const, text: lead }]
      : [{ ...first, text: `${lead}\n\n${first.text}` }, ...rest];
  return { ...result, content };
}

// ==================== 错误格式化（与官方 errorHandler.ts / agentErrorHandler.ts 一致） ====================

export const EXA_API_KEYS_URL = "https://dashboard.exa.ai/api-keys";
export const EXA_BILLING_URL = "https://dashboard.exa.ai/billing";

function exaApiMessage(err: ExaHttpError): string {
  try {
    const parsed = JSON.parse(err.body) as Record<string, unknown>;
    const message = parsed.error ?? parsed.message ?? parsed.detail;
    if (typeof message === "string" && message.length > 0) return message;
  } catch {
    // body 不是 JSON，直接使用原文
  }
  return err.body.slice(0, 500) || err.message;
}

export function formatToolError(error: unknown, toolName: string): ToolResult {
  if (error instanceof ExaHttpError) {
    return {
      content: [
        {
          type: "text",
          text: `${toolName} error (${error.status}): ${exaApiMessage(error)}`,
        },
      ],
      isError: true,
    };
  }
  return {
    content: [
      {
        type: "text",
        text: `${toolName} error: ${error instanceof Error ? error.message : String(error)}`,
      },
    ],
    isError: true,
  };
}

function guidanceForStatus(status: number, toolName: string): string {
  if (status === 400) {
    return "Check the run body and outputSchema. Use a top-level object schema, bound arrays with maxItems when possible, and use input.data for known rows.";
  }
  if (status === 402) {
    return `Not retryable: the account is out of credits or over its spending budget, so every ${toolName} call will be rejected until that changes. Do not call ${toolName} again; tell the user to add credits or raise the budget at ${EXA_BILLING_URL}.`;
  }
  if (status === 401 || status === 403) {
    return `Authenticate with an Exa API key. API keys are available at ${EXA_API_KEYS_URL}.`;
  }
  if (status === 404) {
    return "Run not found or not visible to this API key. Verify the agent_run_... ID and account.";
  }
  if (status === 429) {
    return "Rate or concurrency limit reached. Wait for active Agent runs to finish and avoid submitting duplicate runs.";
  }
  return "";
}

export function formatAgentToolError(error: unknown, toolName: string): ToolResult {
  if (error instanceof ExaHttpError) {
    const guidance = guidanceForStatus(error.status, toolName);
    return {
      content: [
        {
          type: "text",
          text: [`${toolName} error (${error.status}): ${exaApiMessage(error)}`, guidance]
            .filter(Boolean)
            .join("\n\n"),
        },
      ],
      isError: true,
    };
  }
  return {
    content: [
      {
        type: "text",
        text: `${toolName} error: ${error instanceof Error ? error.message : String(error)}`,
      },
    ],
    isError: true,
  };
}

/** 官方 structuredContent()：同时返回紧凑 JSON 文本和结构化内容。 */
export function structuredContent(value: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
  };
}
