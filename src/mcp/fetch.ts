import type { McpServer } from "@modelcontextprotocol/server";
import { registerTrackedTool } from "./tracked";
import { z } from "zod";
import { callExaJson } from "../exa";
import {
  API_CONFIG,
  SEARCH_ANNOTATIONS,
  formatToolError,
  lenientOptionalPositiveNumber,
  sanitizeContentsResponse,
  type ExaSearchResponse,
  type ExaSearchResult,
  type ExaSearchStatus,
} from "./helpers";

/**
 * 官方 web_fetch_exa（以及向后兼容别名 crawling_exa）。
 */

function formatCrawlResults(results: ExaSearchResult[], errors: ExaSearchStatus[]): string {
  if (results.length === 0 && errors.length === 0) return "No content found.";
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`# ${r.title || "(no title)"}`);
    lines.push(`URL: ${r.url}`);
    if (r.publishedDate) lines.push(`Published: ${r.publishedDate.split("T")[0]}`);
    if (r.author) lines.push(`Author: ${r.author}`);
    lines.push("");
    if (r.text) lines.push(r.text);
    lines.push("");
  }
  for (const err of errors) {
    lines.push(`Error fetching ${err.id}: ${err.error?.tag ?? "unknown error"}`);
  }
  return lines.join("\n").trim();
}

export function registerWebFetchTool(
  server: McpServer,
  env: Env,
  toolName = "web_fetch_exa",
): void {
  registerTrackedTool(server, env,
    toolName,
    {
      ...(toolName === "web_fetch_exa" ? { title: "Fetch Web Pages" } : {}),
      description: `Read a webpage's full content as clean markdown. Use after web_search_exa when highlights are insufficient or to read any URL.

Best for: Extracting full content from known URLs. Batch multiple URLs in one call.
Returns: Clean text content and metadata from the page(s).`,
      inputSchema: z.object({
        urls: z
          .preprocess((val) => {
            if (typeof val === "string") {
              try {
                return JSON.parse(val);
              } catch {
                return [val];
              }
            }
            return val;
          }, z.array(z.string()))
          .describe("URLs to read. Batch multiple URLs in one call."),
        maxCharacters: lenientOptionalPositiveNumber().describe(
          "Maximum characters to extract per page (default: 3000)",
        ),
      }),
      annotations: SEARCH_ANNOTATIONS,
    },
    async ({ urls, maxCharacters }) => {
      try {
        const response = await callExaJson<ExaSearchResponse>(env, "/contents", {
          urls,
          text: {
            maxCharacters: maxCharacters || API_CONFIG.DEFAULT_MAX_CHARACTERS,
          },
        });

        const statuses: ExaSearchStatus[] = Array.isArray(response?.statuses)
          ? response.statuses
          : [];
        const urlErrors = statuses.filter((s) => s.status === "error");
        const sanitized = sanitizeContentsResponse(response);

        if (!response || !response.results || response.results.length === 0) {
          if (urlErrors.length > 0) {
            const msg = urlErrors
              .map((e) => `${e.id}: ${e.error?.tag ?? "unknown error"}`)
              .join("; ");
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Error fetching URL(s): ${msg}`,
                },
              ],
              isError: true as const,
            };
          }
          return {
            content: [
              {
                type: "text" as const,
                text: "No content found for the provided URL(s).",
              },
            ],
          };
        }

        const results = Array.isArray(sanitized.results) ? sanitized.results : [];
        const formattedText = formatCrawlResults(results, urlErrors);
        const searchTime =
          typeof sanitized.searchTime === "number" ? sanitized.searchTime : undefined;

        return {
          content: [
            {
              type: "text" as const,
              text: formattedText,
              _meta: { searchTime },
            },
          ],
        };
      } catch (error) {
        return formatToolError(error, toolName);
      }
    },
  );
}
