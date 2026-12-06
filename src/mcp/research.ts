import type { McpServer } from "@modelcontextprotocol/server";
import { registerTrackedTool } from "./tracked";
import { z } from "zod";
import { callExaJson, ExaHttpError } from "../exa";
import { formatToolError, lenientString } from "./helpers";

/**
 * 官方 deep_researcher_start / deep_researcher_check（均已弃用，但保留兼容）。
 */

interface DeepResearchStartResponse {
  researchId: string;
  createdAt?: number;
  model?: string;
  instructions?: string;
  status?: string;
}

interface DeepResearchCheckResponse {
  researchId: string;
  createdAt?: number;
  model?: string;
  instructions?: string;
  status: "pending" | "running" | "completed" | "canceled" | "failed" | string;
  output?: {
    content?: string;
    parsed?: Record<string, unknown>;
  };
  citations?: Array<{ id: string; url: string; title: string }>;
  costDollars?: Record<string, unknown>;
}

const RESEARCH_ENDPOINT = "/research/v1";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function registerDeepResearchStartTool(server: McpServer, env: Env): void {
  registerTrackedTool(server, env,
    "deep_researcher_start",
    {
      description: `[Deprecated] Start an AI research agent that searches, reads, and writes a detailed report. Takes 15 seconds to 2 minutes.

Best for: Complex research questions needing deep analysis and synthesis.
Returns: Research ID - use deep_researcher_check to get results.
Important: Call deep_researcher_check with the returned research ID to get the report.`,
      inputSchema: z.object({
        instructions: lenientString().describe(
          "Complex research question or detailed instructions for the AI researcher. Be specific about what you want to research and any particular aspects you want covered.",
        ),
        model: z
          .enum(["exa-research-fast", "exa-research", "exa-research-pro"])
          .optional()
          .describe(
            "Research model: 'exa-research-fast' (fastest, ~15s, good for simple queries), 'exa-research' (balanced, 15-45s, good for most queries), or 'exa-research-pro' (most comprehensive, 45s-3min, for complex topics). Default: exa-research-fast",
          ),
        outputSchema: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "Optional JSON Schema for structured output. When provided, the research report will include a 'parsed' field with data matching this schema.",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ instructions, model, outputSchema }) => {
      try {
        const researchRequest: Record<string, unknown> = {
          model: model || "exa-research-fast",
          instructions,
          ...(outputSchema && { outputSchema }),
        };

        const response = await callExaJson<DeepResearchStartResponse>(
          env,
          RESEARCH_ENDPOINT,
          researchRequest,
        );

        if (!response || !response.researchId) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Failed to start research task. Please try again.",
              },
            ],
            isError: true as const,
          };
        }

        const researchModel = researchRequest.model as string;
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  success: true,
                  researchId: response.researchId,
                  model: researchModel,
                  instructions,
                  message: `Deep research task started successfully with ${researchModel} model. IMMEDIATELY use deep_researcher_check with research ID '${response.researchId}' to monitor progress. Keep checking every few seconds until status is 'completed' to get the research results.`,
                  nextStep: `Call deep_researcher_check with researchId: "${response.researchId}"`,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (error) {
        return formatToolError(error, "deep_researcher_start");
      }
    },
  );
}

export function registerDeepResearchCheckTool(server: McpServer, env: Env): void {
  registerTrackedTool(server, env,
    "deep_researcher_check",
    {
      description: `[Deprecated] Check status and get results from a deep research task.

Best for: Getting the research report after calling deep_researcher_start.
Returns: Research report when complete, or status update if still running.
Important: Keep calling with the same research ID until status is 'completed'.`,
      inputSchema: z.object({
        researchId: z.string().describe("The research ID returned from deep_researcher_start tool"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ researchId }) => {
      try {
        // 与官方一致：内置 5 秒等待，给研究任务一点推进时间。
        await delay(5000);

        const response = await callExaJson<DeepResearchCheckResponse>(
          env,
          `${RESEARCH_ENDPOINT}/${encodeURIComponent(researchId)}`,
          undefined,
          "GET",
        );

        if (!response) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Failed to check research task status. Please try again.",
              },
            ],
            isError: true as const,
          };
        }

        let resultText: string;

        if (response.status === "completed") {
          resultText = JSON.stringify(
            {
              success: true,
              status: response.status,
              researchId: response.researchId,
              report: response.output?.content || "No report generated",
              parsedOutput: response.output?.parsed,
              citations: response.citations,
              model: response.model,
              costDollars: response.costDollars,
              message: "Deep research completed! Here's your comprehensive research report.",
            },
            null,
            2,
          );
        } else if (response.status === "running" || response.status === "pending") {
          resultText = JSON.stringify(
            {
              success: true,
              status: response.status,
              researchId: response.researchId,
              message: "Research in progress. Continue polling...",
              nextAction: "Call deep_researcher_check again with the same research ID",
            },
            null,
            2,
          );
        } else if (response.status === "failed") {
          resultText = JSON.stringify(
            {
              success: false,
              status: response.status,
              researchId: response.researchId,
              createdAt: response.createdAt
                ? new Date(response.createdAt).toISOString()
                : undefined,
              instructions: response.instructions,
              message:
                "Deep research task failed. Please try starting a new research task with different instructions.",
            },
            null,
            2,
          );
        } else if (response.status === "canceled") {
          resultText = JSON.stringify(
            {
              success: false,
              status: response.status,
              researchId: response.researchId,
              message: "Research task was canceled.",
            },
            null,
            2,
          );
        } else {
          resultText = JSON.stringify(
            {
              success: false,
              status: response.status,
              researchId: response.researchId,
              message: `Unknown status: ${response.status}. Continue polling or restart the research task.`,
            },
            null,
            2,
          );
        }

        return { content: [{ type: "text" as const, text: resultText }] };
      } catch (error) {
        if (error instanceof ExaHttpError && error.status === 404) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    success: false,
                    error: "Research not found",
                    researchId,
                    message:
                      "The specified research ID was not found. Please check the ID or start a new research task using deep_researcher_start.",
                  },
                  null,
                  2,
                ),
              },
            ],
            isError: true as const,
          };
        }
        return formatToolError(error, "deep_researcher_check");
      }
    },
  );
}
