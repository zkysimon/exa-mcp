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
  sanitizeDeepSearchStructuredResponse,
  withNoticeMessages,
  withSearchNotices,
  type ExaSearchResponse,
  type ExaSearchResult,
  type ToolResult,
} from "./helpers";

/**
 * 官方搜索类工具（web_search_exa / web_search_advanced_exa / 已弃用的
 * company_research_exa、people_search_exa、linkedin_search_exa、
 * get_code_context_exa、deep_search_exa）。
 */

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

/** web_search_exa / company / people / linkedin 共用的结果排版。 */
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

// ==================== 已弃用：company_research_exa ====================

export function registerCompanyResearchTool(server: McpServer, env: Env): void {
  registerTrackedTool(server, env,
    "company_research_exa",
    {
      description: `[Deprecated: Use web_search_advanced_exa instead] Research any company to get business information, news, and insights.

Best for: Learning about a company's products, services, recent news, or industry position.
Returns: Company information from trusted business sources.`,
      inputSchema: z.object({
        companyName: z.string().describe("Name of the company to research"),
        numResults: lenientOptionalNumber().describe(
          "Number of search results to return (default: 3)",
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ companyName, numResults }) => {
      try {
        const response = await callExaJson<ExaSearchResponse>(env, "/search", {
          query: `${companyName} company`,
          type: "auto",
          numResults: numResults || 3,
          category: "company",
          contents: { highlights: true },
        });

        const notices = sanitizeSearchNotices(response?.notices);
        if (!response?.results || response.results.length === 0) {
          return withSearchNotices(
            {
              content: [
                {
                  type: "text" as const,
                  text: "No company information found. Please try a different company name.",
                },
              ],
            },
            notices,
          );
        }

        const sanitized = sanitizeSearchResponse(response);
        const results = Array.isArray(sanitized.results) ? sanitized.results : [];
        return withSearchNotices(
          {
            content: [
              {
                type: "text" as const,
                text: formatHighlightResults(results, { alwaysShowHighlights: true }),
                _meta: resultMeta(sanitized.searchTime),
              },
            ],
          },
          notices,
        );
      } catch (error) {
        return formatToolError(error, "company_research_exa");
      }
    },
  );
}

// ==================== 已弃用：people_search_exa ====================

export function registerPeopleSearchTool(server: McpServer, env: Env): void {
  registerTrackedTool(server, env,
    "people_search_exa",
    {
      description: `[Deprecated: Use web_search_advanced_exa instead] Find people and their professional profiles.

Best for: Finding professionals, executives, or anyone with a public profile.
Returns: Profile information and links.`,
      inputSchema: z.object({
        query: lenientString().describe("Search query for finding people"),
        numResults: lenientOptionalNumber().describe(
          "Number of profile results to return (default: 5)",
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ query, numResults }) => {
      try {
        const response = await callExaJson<ExaSearchResponse>(env, "/search", {
          query: `${query} profile`,
          type: "auto",
          numResults: numResults || API_CONFIG.DEFAULT_NUM_RESULTS,
          category: "people",
          contents: { highlights: true },
        });

        const notices = sanitizeSearchNotices(response?.notices);
        if (!response?.results || response.results.length === 0) {
          return withSearchNotices(
            {
              content: [
                {
                  type: "text" as const,
                  text: "No content found. Please try a different query.",
                },
              ],
            },
            notices,
          );
        }

        const sanitized = sanitizeSearchResponse(response);
        const results = Array.isArray(sanitized.results) ? sanitized.results : [];
        return withSearchNotices(
          {
            content: [
              {
                type: "text" as const,
                text: formatHighlightResults(results, { alwaysShowHighlights: true }),
                _meta: resultMeta(sanitized.searchTime),
              },
            ],
          },
          notices,
        );
      } catch (error) {
        return formatToolError(error, "people_search_exa");
      }
    },
  );
}

// ==================== 已弃用：linkedin_search_exa ====================

export function registerLinkedInSearchTool(server: McpServer, env: Env): void {
  registerTrackedTool(server, env,
    "linkedin_search_exa",
    {
      description:
        "[Deprecated: Use web_search_advanced_exa with category 'people' instead] Search LinkedIn profiles.",
      inputSchema: z.object({
        query: lenientString().describe("Search query for finding people on LinkedIn"),
        numResults: lenientOptionalNumber().describe(
          "Number of LinkedIn profile results to return (default: 5)",
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ query, numResults }) => {
      try {
        const response = await callExaJson<ExaSearchResponse>(env, "/search", {
          query: `${query} LinkedIn profile`,
          type: "auto",
          numResults: numResults || API_CONFIG.DEFAULT_NUM_RESULTS,
          category: "people",
          contents: { highlights: true },
        });

        const notices = sanitizeSearchNotices(response?.notices);
        if (!response?.results || response.results.length === 0) {
          return withSearchNotices(
            {
              content: [
                {
                  type: "text" as const,
                  text: "No LinkedIn content found. Try a different query. linkedin_search_exa is deprecated. Use web_search_advanced_exa with category 'people' instead.",
                },
              ],
            },
            notices,
          );
        }

        const sanitized = sanitizeSearchResponse(response);
        const results = Array.isArray(sanitized.results) ? sanitized.results : [];
        const deprecationNotice =
          "\n\nlinkedin_search_exa is deprecated. Use web_search_advanced_exa with category 'people' instead.";

        return withSearchNotices(
          {
            content: [
              {
                type: "text" as const,
                text:
                  formatHighlightResults(results, { alwaysShowHighlights: true }) +
                  deprecationNotice,
                _meta: resultMeta(sanitized.searchTime),
              },
            ],
          },
          notices,
        );
      } catch (error) {
        return formatToolError(error, "linkedin_search_exa");
      }
    },
  );
}

// ==================== 已弃用：get_code_context_exa ====================

export function registerExaCodeTool(server: McpServer, env: Env): void {
  registerTrackedTool(server, env,
    "get_code_context_exa",
    {
      description: `Find code examples, documentation, and programming solutions. 

Best for: Any programming question - API usage, library examples, code snippets, debugging help.
Returns: Relevant code and documentation.

Query tips: describe what you're looking for specifically. "Python requests library POST with JSON body" not "python http".
If highlights are insufficient, follow up with web_fetch_exa on the best URLs.`,
      inputSchema: z.object({
        query: lenientString().describe(
          "Search query to find relevant context for APIs, Libraries, and SDKs. For example, 'React useState hook examples', 'Python pandas dataframe filtering', 'Express.js middleware', 'Next js partial prerendering configuration'",
        ),
        numResults: lenientOptionalNumber().describe(
          "Number of search results to return (default: 8)",
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ query, numResults }) => {
      try {
        const response = await callExaJson<ExaSearchResponse>(env, "/search", {
          query,
          type: "lite",
          numResults: numResults || API_CONFIG.DEFAULT_NUM_RESULTS,
          contents: {
            highlights: { query },
            text: { maxCharacters: 300 },
          },
        });

        const notices = sanitizeSearchNotices(response?.notices);
        if (!response?.results || response.results.length === 0) {
          return withSearchNotices(
            {
              content: [
                {
                  type: "text" as const,
                  text: "No code snippets or documentation found. Please try a different query, be more specific about the library or programming concept, or check the spelling of framework names.",
                },
              ],
            },
            notices,
          );
        }

        const sanitized = sanitizeSearchResponse(response);
        const results = Array.isArray(sanitized.results) ? sanitized.results : [];
        const text = results
          .map((r) => {
            const lines = [`Title: ${r.title || "N/A"}`, `URL: ${r.url}`];
            if (Array.isArray(r.highlights) && r.highlights.length > 0) {
              lines.push(`Code/Highlights:\n${r.highlights.join("\n")}`);
            } else if (r.text) {
              lines.push(`Text: ${r.text}`);
            }
            return lines.join("\n");
          })
          .join("\n\n---\n\n");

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
        return formatToolError(error, "get_code_context_exa");
      }
    },
  );
}

// ==================== 已弃用：deep_search_exa ====================

export function registerDeepSearchTool(server: McpServer, env: Env): void {
  registerTrackedTool(server, env,
    "deep_search_exa",
    {
      description: `[Deprecated: Use web_search_advanced_exa instead] Deep search with automatic query expansion for thorough research. Generates multiple search variations to find results from multiple angles, then synthesizes a short answer with citations.

Best for: Complex questions needing information from multiple angles.
Returns: A synthesized answer with citations, plus individual search results with highlights. When structuredOutput is enabled, returns structured JSON instead of markdown.
Note: Requires an Exa API key. 'deep' takes 4-12s.`,
      inputSchema: z.object({
        objective: lenientString().describe(
          "Natural language description of what the web search is looking for. Try to make the search query atomic - looking for a specific piece of information.",
        ),
        search_queries: z
          .array(z.string())
          .optional()
          .describe(
            "Optional list of keyword search queries related to the objective. Limited to 5 entries of up to 5 words each (~200 characters).",
          ),
        type: z
          .enum(["deep", "deep-reasoning"])
          .optional()
          .describe(
            "Search type. 'deep' is the default and recommended type and takes 4-12s. 'deep-reasoning' is a legacy type. Use 'deep' instead, or run an Exa Agent with the agent_run tool for long-running research, list building and multi-hop enrichment.",
          ),
        numResults: lenientOptionalNumber().describe(
          "Number of search results to return (default: 8)",
        ),
        highlightMaxCharacters: lenientOptionalPositiveNumber().describe(
          "Maximum characters for highlights per result (default: 4000)",
        ),
        outputSchema: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "JSON schema for structured output. Must include a 'type' field set to 'object' or 'text'. For 'object' type, optionally include 'properties' and 'required'. Max 10 total properties, max nesting depth 2. When provided, automatically enables structured output mode.",
          ),
        systemPrompt: z
          .string()
          .max(32000)
          .optional()
          .describe(
            "Instructions for how the deep search agent should process and format results.",
          ),
        structuredOutput: lenientOptionalBoolean().describe(
          "When true, returns a structured JSON response instead of markdown. The API will determine the appropriate structure based on the query. Prefer using outputSchema for more control over the response shape.",
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({
      objective,
      search_queries,
      type,
      numResults,
      highlightMaxCharacters,
      outputSchema,
      systemPrompt,
      structuredOutput,
    }) => {
      try {
        const searchRequest: Record<string, unknown> = {
          query: objective,
          type: type || "deep",
          numResults: numResults || API_CONFIG.DEFAULT_NUM_RESULTS,
          contents: {
            highlights: {
              maxCharacters: highlightMaxCharacters || 4000,
            },
          },
        };

        if (outputSchema) {
          searchRequest.outputSchema = outputSchema;
        } else if (structuredOutput) {
          searchRequest.outputSchema = { type: "object" };
        }
        if (systemPrompt) searchRequest.systemPrompt = systemPrompt;
        if (search_queries && search_queries.length > 0) {
          searchRequest.additionalQueries = search_queries;
        }

        const response = await callExaJson<ExaSearchResponse>(env, "/search", searchRequest);

        if (!response) {
          return {
            content: [
              {
                type: "text" as const,
                text: "No search results found. Please try a different query.",
              },
            ],
          };
        }

        const notices = sanitizeSearchNotices(response.notices);

        if (outputSchema || structuredOutput) {
          const structuredResponse = sanitizeDeepSearchStructuredResponse(response);
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(withNoticeMessages(structuredResponse, notices), null, 2),
              },
            ],
          };
        }

        const parts: string[] = [];
        if (typeof response.output?.content === "string") {
          parts.push(`## Answer\n\n${response.output.content}`);
        }

        if (response.output?.grounding) {
          const allCitations: string[] = [];
          for (const g of response.output.grounding) {
            if (g.citations && g.citations.length > 0) {
              allCitations.push(...g.citations.map((c) => `- [${c.title}](${c.url})`));
            }
          }
          if (allCitations.length > 0) parts.push(`## Citations\n\n${allCitations.join("\n")}`);
        }

        if (response.results && response.results.length > 0) {
          const resultLines = response.results.map((r, i) => {
            const lines: string[] = [];
            lines.push(`### ${i + 1}. ${r.title || "Untitled"}`);
            lines.push(`**URL:** ${r.url}`);
            if (r.publishedDate) lines.push(`**Published:** ${r.publishedDate}`);
            if (r.image) lines.push(`**Image:** ${r.image}`);
            if (r.highlights && r.highlights.length > 0) {
              lines.push(`\n${r.highlights.join("\n\n")}`);
            }
            return lines.join("\n");
          });
          parts.push(`## Results\n\n${resultLines.join("\n\n---\n\n")}`);
        }

        const text =
          parts.length > 0
            ? parts.join("\n\n---\n\n")
            : "No results found. Please try a different query.";

        return withSearchNotices(
          {
            content: [
              {
                type: "text" as const,
                text,
                _meta: resultMeta(response.searchTime),
              },
            ],
          },
          notices,
        );
      } catch (error) {
        return formatToolError(error, "deep_search_exa");
      }
    },
  );
}
