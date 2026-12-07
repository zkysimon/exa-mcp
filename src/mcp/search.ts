import type { McpServer } from "@modelcontextprotocol/server";
import { registerTrackedTool } from "./tracked";
import { z } from "zod";
import { callExaJson } from "../exa";
import {
  API_CONFIG,
  SEARCH_ANNOTATIONS,
  formatToolError,
  lenientOptionalBoolean,
  lenientOptionalNumber,
  lenientOptionalPositiveNumber,
  lenientString,
  sanitizeSearchNotices,
  sanitizeSearchResponse,
  withNoticeMessages,
  withSearchNotices,
  type ExaSearchResponse,
  type ExaSearchResult,
  type ToolResult,
} from "./helpers";

/** 本地搜索处理器，供路由回归测试使用。生产 MCP 请求转发到 Exa。 */

const WEB_SEARCH_DESCRIPTION = `Search the web for any topic and get clean, ready-to-use content.

      Best for: Finding current information, news, facts, people, companies, or answering questions about any topic.
      Returns: Clean text content from top search results.

      Query tips:
      describe the ideal page, not keywords. "blog post comparing React and Vue performance" not "React vs Vue".
      Use category:people / category:company to search through Linkedin profiles / companies respectively.
      If highlights are insufficient, follow up with web_fetch_exa on the best URLs.`;

function resultMeta(searchTime: unknown): { searchTime?: number } {
  return typeof searchTime === "number" ? { searchTime } : {};
}

/** web_search_exa 的结果排版。 */
function formatHighlightResults(
  results: ExaSearchResult[],
  options: { alwaysShowHighlights?: boolean } = {},
): string {
  return results
    .map((r) => {
      const highlights = Array.isArray(r.highlights) ? r.highlights.join("\n") : "";
      const lines = [
        `Title: ${r.title || "N/A"}`,
        `URL: ${r.url}`,
        `Published: ${r.publishedDate || "N/A"}`,
        `Author: ${r.author || "N/A"}`,
      ];
      if (options.alwaysShowHighlights) {
        lines.push(`Highlights:\n${highlights}`);
      } else if (Array.isArray(r.highlights) && r.highlights.length > 0) {
        lines.push(`Highlights:\n${r.highlights.join("\n")}`);
      } else if (r.text) {
        lines.push(`Text: ${r.text}`);
      }
      return lines.join("\n");
    })
    .join("\n\n---\n\n");
}

export function registerWebSearchTool(server: McpServer, env: Env): void {
  registerTrackedTool(server, env,
    "web_search_exa",
    {
      title: "Web Search",
      description: WEB_SEARCH_DESCRIPTION,
      inputSchema: z.object({
        query: lenientString().describe(
          "Natural language search query. Should be a semantically rich description of the ideal page, not just keywords. Optionally include category:<type> (company, people) to focus results — e.g. 'category:people John Doe software engineer'.",
        ),
        numResults: lenientOptionalNumber().describe(
          "Number of search results to return (default: 10).",
        ),
      }),
      annotations: SEARCH_ANNOTATIONS,
    },
    async ({ query, numResults }) => {
      try {
        const categoryMatch = query.match(
          /\bcategory:(company|publication|news|personal\s*site|people)\b/i,
        );
        const category = categoryMatch
          ? (categoryMatch[1].toLowerCase().replace(/\s+/g, " ") as
              | "company"
              | "publication"
              | "news"
              | "personal site"
              | "people")
          : undefined;
        const cleanedQuery = categoryMatch
          ? query.replace(categoryMatch[0], "").replace(/\s+/g, " ").trim()
          : query;

        const response = await callExaJson<ExaSearchResponse>(env, "/search", {
          query: cleanedQuery,
          type: "auto",
          numResults: numResults || API_CONFIG.DEFAULT_NUM_RESULTS,
          ...(category && { category }),
          contents: { highlights: true },
        });

        const notices = sanitizeSearchNotices(response?.notices);
        if (!response?.results || response.results.length === 0) {
          return withSearchNotices(
            {
              content: [
                {
                  type: "text" as const,
                  text: "No search results found. Please try a different query.",
                },
              ],
            },
            notices,
          );
        }

        const sanitized = sanitizeSearchResponse(response);
        const results = Array.isArray(sanitized.results) ? sanitized.results : [];
        const text = formatHighlightResults(results);

        return withSearchNotices(
          {
            content: [
              {
                type: "text" as const,
                text,
                _meta: resultMeta(sanitized.searchTime),
              },
            ],
          },
          notices,
        );
      } catch (error) {
        return formatToolError(error, "web_search_exa");
      }
    },
  );
}

// ==================== web_search_advanced_exa ====================

/** lite 搜索类型只接受这些顶层字段。 */
const LITE_REQUEST_FIELDS: ReadonlySet<string> = new Set([
  "query",
  "type",
  "numResults",
  "category",
  "contents",
  "includeDomains",
  "excludeDomains",
  "startPublishedDate",
  "endPublishedDate",
  "userLocation",
  "moderation",
]);

/** lite 的 contents 只接受 text / highlights。 */
const LITE_CONTENTS_FIELDS: ReadonlySet<string> = new Set(["text", "highlights"]);

const LITE_REJECTED_FIELD_PARAMETERS: Readonly<Record<string, string>> = {
  startCrawlDate: "startCrawlDate",
  endCrawlDate: "endCrawlDate",
  includeText: "includeText",
  excludeText: "excludeText",
  additionalQueries: "additionalQueries",
  "contents.context": "contextMaxCharacters",
  "contents.summary": "enableSummary",
  "contents.maxAgeHours": "maxAgeHours",
  "contents.livecrawlTimeout": "livecrawlTimeout",
  "contents.subpages": "subpages",
  "contents.subpageTarget": "subpageTarget",
};

function fieldsOutside(record: object, allowed: ReadonlySet<string>): string[] {
  return Object.entries(record)
    .filter(([field, value]) => value != null && !allowed.has(field))
    .map(([field]) => field);
}

function liteUnsupportedParameters(request: {
  type: string;
  contents: Record<string, unknown>;
  [key: string]: unknown;
}): string[] {
  if (request.type !== "lite") return [];
  const fields = [
    ...fieldsOutside(request, LITE_REQUEST_FIELDS),
    ...fieldsOutside(request.contents, LITE_CONTENTS_FIELDS).map(
      (field) => `contents.${field}`,
    ),
  ];
  return [...new Set(fields.map((field) => LITE_REJECTED_FIELD_PARAMETERS[field] ?? field))];
}

function liteRefusal(parameters: readonly string[]): ToolResult {
  const pronoun = parameters.length === 1 ? "it" : "them";
  return {
    content: [
      {
        type: "text",
        text: `web_search_advanced_exa error: search type 'lite' does not support ${parameters.join(", ")}. Remove ${pronoun}, or set type to 'auto'.`,
      },
    ],
    isError: true,
  };
}

export function registerWebSearchAdvancedTool(server: McpServer, env: Env): void {
  registerTrackedTool(server, env,
    "web_search_advanced_exa",
    {
      description: `Advanced web search with full control over filters, domains, dates, and content options.

Best for: When you need specific filters like date ranges, domain restrictions, or category filters.
Not recommended for: Simple searches - use web_search_exa instead.
Returns: Search results with optional highlights, summaries, and subpage content.`,
      inputSchema: z.object({
        query: lenientString().describe(
          "Search query - can be a question, statement, or keywords",
        ),
        numResults: lenientOptionalNumber().describe("Number of results (1-100, default: 10)"),
        type: z
          .enum(["auto", "lite", "fast", "instant"])
          .optional()
          .describe(
            "Search type. 'auto' is the default and recommended type. It returns high-quality results and supports every parameter. 'lite' is the low-cost, low-latency type and serves cached content. It supports only query, numResults, category, includeDomains, excludeDomains, startPublishedDate, endPublishedDate, userLocation, moderation, textMaxCharacters and the highlights parameters. 'instant' and 'fast' are legacy types. Use 'lite' instead of 'instant'. Use 'lite' instead of 'fast', or 'auto' when the search needs a parameter 'lite' does not support.",
          ),
        category: z
          .enum([
            "company",
            "publication",
            "news",
            "pdf",
            "github",
            "personal site",
            "people",
            "financial report",
          ])
          .optional()
          .describe("Filter results to a specific category"),
        includeDomains: z
          .array(z.string())
          .optional()
          .describe("Only include results from these domains (e.g., ['arxiv.org', 'github.com'])"),
        excludeDomains: z
          .array(z.string())
          .optional()
          .describe("Exclude results from these domains"),
        startPublishedDate: z
          .string()
          .optional()
          .describe("Only include results published after this date (ISO 8601: YYYY-MM-DD)"),
        endPublishedDate: z
          .string()
          .optional()
          .describe("Only include results published before this date (ISO 8601: YYYY-MM-DD)"),
        startCrawlDate: z
          .string()
          .optional()
          .describe("Only include results crawled after this date (ISO 8601: YYYY-MM-DD)"),
        endCrawlDate: z
          .string()
          .optional()
          .describe("Only include results crawled before this date (ISO 8601: YYYY-MM-DD)"),
        includeText: z
          .array(z.string())
          .optional()
          .describe("Only include results containing ALL of these text strings"),
        excludeText: z
          .array(z.string())
          .optional()
          .describe("Exclude results containing ANY of these text strings"),
        userLocation: z
          .string()
          .optional()
          .describe("ISO country code for geo-targeted results (e.g., 'US', 'GB', 'DE')"),
        moderation: lenientOptionalBoolean().describe("Filter out unsafe/inappropriate content"),
        additionalQueries: z
          .array(z.string())
          .optional()
          .describe("Additional query variations to expand search coverage"),
        textMaxCharacters: lenientOptionalPositiveNumber().describe(
          "Max characters for text extraction per result",
        ),
        contextMaxCharacters: lenientOptionalPositiveNumber().describe(
          "Max characters for context string (not included by default)",
        ),
        enableSummary: lenientOptionalBoolean().describe("Enable summary generation for results"),
        summaryQuery: z.string().optional().describe("Focus query for summary generation"),
        enableHighlights: lenientOptionalBoolean().describe("Enable highlights extraction"),
        highlightsMaxCharacters: lenientOptionalNumber().describe(
          "Maximum total characters across all highlights per URL. Preferred over highlightsNumSentences.",
        ),
        highlightsNumSentences: lenientOptionalNumber().describe(
          "Deprecated. Use highlightsMaxCharacters instead.",
        ),
        highlightsPerUrl: lenientOptionalNumber().describe(
          "Deprecated and ignored. Use highlightsMaxCharacters instead.",
        ),
        highlightsQuery: z.string().optional().describe("Query for highlight relevance"),
        maxAgeHours: lenientOptionalNumber().describe(
          "Maximum age of cached content in hours. 0 = always fetch fresh content, omit = use cached content with fresh fetch fallback",
        ),
        livecrawlTimeout: lenientOptionalNumber().describe(
          "Timeout in milliseconds for fetching fresh content when maxAgeHours triggers a live fetch",
        ),
        subpages: lenientOptionalNumber().describe(
          "Number of subpages to crawl from each result (1-10)",
        ),
        subpageTarget: z
          .array(z.string())
          .optional()
          .describe("Keywords to target when selecting subpages"),
      }),
      annotations: SEARCH_ANNOTATIONS,
    },
    async (params) => {
      try {
        const freshness =
          params.maxAgeHours !== undefined
            ? { maxAgeHours: params.maxAgeHours }
            : params.type === "lite"
              ? {}
              : { livecrawl: "fallback" as const };

        const contents: Record<string, unknown> = {
          text: params.textMaxCharacters ? { maxCharacters: params.textMaxCharacters } : true,
          ...freshness,
          ...(params.livecrawlTimeout && { livecrawlTimeout: params.livecrawlTimeout }),
        };

        if (params.contextMaxCharacters) {
          contents.context = { maxCharacters: params.contextMaxCharacters };
        }
        if (params.enableSummary) {
          contents.summary = params.summaryQuery ? { query: params.summaryQuery } : true;
        }
        if (params.enableHighlights) {
          contents.highlights = {
            maxCharacters: params.highlightsMaxCharacters,
            numSentences: params.highlightsNumSentences,
            highlightsPerUrl: params.highlightsPerUrl,
            query: params.highlightsQuery,
          };
        }
        if (params.subpages) contents.subpages = params.subpages;
        if (params.subpageTarget) contents.subpageTarget = params.subpageTarget;

        const searchRequest: {
          query: string;
          type: "auto" | "lite" | "fast" | "instant";
          numResults: number;
          contents: Record<string, unknown>;
          [key: string]: unknown;
        } = {
          query: params.query,
          type: params.type || "auto",
          numResults: params.numResults || API_CONFIG.DEFAULT_NUM_RESULTS,
          contents,
        };

        if (params.category) searchRequest.category = params.category;
        if (params.includeDomains && params.includeDomains.length > 0) {
          searchRequest.includeDomains = params.includeDomains;
        }
        if (params.excludeDomains && params.excludeDomains.length > 0) {
          searchRequest.excludeDomains = params.excludeDomains;
        }
        if (params.startPublishedDate) searchRequest.startPublishedDate = params.startPublishedDate;
        if (params.endPublishedDate) searchRequest.endPublishedDate = params.endPublishedDate;
        if (params.startCrawlDate) searchRequest.startCrawlDate = params.startCrawlDate;
        if (params.endCrawlDate) searchRequest.endCrawlDate = params.endCrawlDate;
        if (params.includeText && params.includeText.length > 0) {
          searchRequest.includeText = params.includeText;
        }
        if (params.excludeText && params.excludeText.length > 0) {
          searchRequest.excludeText = params.excludeText;
        }
        if (params.userLocation) searchRequest.userLocation = params.userLocation;
        if (params.moderation !== undefined) searchRequest.moderation = params.moderation;
        if (params.additionalQueries && params.additionalQueries.length > 0) {
          searchRequest.additionalQueries = params.additionalQueries;
        }

        const liteUnsupported = liteUnsupportedParameters(searchRequest);
        if (liteUnsupported.length > 0) return liteRefusal(liteUnsupported);

        const response = await callExaJson<ExaSearchResponse>(env, "/search", searchRequest);

        if (!response) {
          return {
            content: [
              {
                type: "text" as const,
                text: "No search results found. Please try a different query or adjust your filters.",
              },
            ],
          };
        }

        const sanitized = sanitizeSearchResponse(response);
        const notices = sanitizeSearchNotices(response.notices);
        const text = JSON.stringify(withNoticeMessages(sanitized, notices));

        return {
          content: [
            {
              type: "text" as const,
              text,
              _meta: resultMeta(sanitized.searchTime),
            },
          ],
        };
      } catch (error) {
        return formatToolError(error, "web_search_advanced_exa");
      }
    },
  );
}
