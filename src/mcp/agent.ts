import type { McpServer } from "@modelcontextprotocol/server";
import { registerTrackedTool } from "./tracked";
import { z } from "zod";
import { callExaJsonUsingPool, callExaJsonWithKey, keyPool } from "../exa";
import {
  formatAgentToolError,
  structuredContent,
  type ToolResult,
} from "./helpers";

/**
 * 官方 agent_run 的 Worker 版实现。
 *
 * 官方通过 SSE 流式消费 Agent 事件；Worker 这里改用
 * POST /agent/runs + 轮询 GET /agent/runs/{id}，并保留同样的
 * 45 秒调用窗口与返回结构。
 */

interface AgentRunResponse {
  id?: string;
  status?: string;
  output?: {
    text?: string | null;
    structured?: unknown;
    grounding?: unknown;
    files?: Record<string, unknown>[];
    [key: string]: unknown;
  } | null;
  stopReason?: string | null;
  usage?: Record<string, unknown>;
  costDollars?: Record<string, unknown>;
  error?: Record<string, unknown>;
  [key: string]: unknown;
}

const CALL_WINDOW_MS = 45_000;
const POLL_INTERVAL_MS = 4_000;
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

const effortSchema = z.enum(["minimal", "low", "medium", "high", "xhigh", "ultra", "auto"]);
const recordSchema = () => z.record(z.string(), z.unknown());
const agentRunIdSchema = () =>
  z.string().regex(/^agent_run_/, { message: 'Must start with "agent_run_"' });

const dataSourceProviderSchema = z
  .string()
  .min(1)
  .describe(
    "Exa Connect provider ID. Self-serve providers: fiber, financial_datasets, similarweb, baselayer, affiliate, particle, jinko, polymarket, macrobond. Other providers work only when enabled for your Exa team.",
  );

function buildAgentRunDescription(siblingTools: Iterable<string> = []): string {
  const registered = new Set(siblingTools);
  const searchTools = ["web_search_exa", "web_search_advanced_exa"].filter((t) =>
    registered.has(t),
  );
  const searchAlt = searchTools.length > 0 ? ` (use ${searchTools.join(" or ")})` : "";
  const fetchAlt = registered.has("web_fetch_exa") ? " (use web_fetch_exa)" : "";
  return `Start or resume an Exa Agent run for multi-step research, list-building, or enrichment. Use it instead of running many searches yourself when a task needs multiple searches, cross-source verification, or a structured table of results. Long-running: returns a run ID; resume with runId when the tool reports the run is still running. Not for a single question or lookup${searchAlt} or reading a known URL${fetchAlt}. An interrupted tool call is not an explicit cancellation request.`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validRunId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function missingRunIdResult(status: string): ToolResult {
  return {
    content: [
      {
        type: "text",
        text: `agent_run error: the upstream run reported status=${status} without a run ID, so the result cannot be resumed or referenced.`,
      },
    ],
    isError: true,
  };
}

function outcomeToToolContent(run: AgentRunResponse, fallbackId?: string): ToolResult {
  const id = validRunId(run.id) ?? validRunId(fallbackId);
  const status = run.status ?? "running";
  const stopReason = run.stopReason != null ? { stopReason: run.stopReason } : {};

  if (status === "completed") {
    if (id == null) return missingRunIdResult(status);
    return structuredContent({
      success: true,
      id,
      status: "completed",
      outputReady: true,
      output: run.output ?? null,
      ...stopReason,
      ...(run.usage != null ? { usage: run.usage } : {}),
      ...(run.costDollars != null ? { costDollars: run.costDollars } : {}),
    });
  }

  if (status === "cancelled") {
    if (id == null) return missingRunIdResult(status);
    return structuredContent({
      success: false,
      id,
      status: "cancelled",
      outputReady: false,
      ...stopReason,
    });
  }

  if (status === "failed") {
    if (id == null) return missingRunIdResult(status);
    const result = structuredContent({
      success: false,
      id,
      status: "failed",
      outputReady: false,
      ...stopReason,
      ...(run.error != null ? { error: run.error } : {}),
    });
    return {
      ...result,
      content: [
        ...result.content,
        {
          type: "text",
          text: "The Agent run failed. Inspect the error above and verify any outputSchema before retrying.",
        },
      ],
      isError: true,
    };
  }

  // running / queued
  if (id == null) return missingRunIdResult(status);
  return structuredContent({
    success: true,
    id,
    status: "running",
    outputReady: false,
    message: `The Agent run is still active. Call agent_run again with runId=${id} to continue waiting; do not create a replacement run or cancel it unless the user explicitly requests cancellation.`,
  });
}

/** 在调用窗口内轮询；返回 null 表示仍在运行。 */
async function pollAgentRun(
  env: Env,
  apiKey: string,
  runId: string,
): Promise<AgentRunResponse | null> {
  const deadline = Date.now() + CALL_WINDOW_MS;
  while (Date.now() < deadline) {
    const run = await callExaJsonWithKey<AgentRunResponse>(
      env,
      apiKey,
      `/agent/runs/${encodeURIComponent(runId)}`,
      undefined,
      "GET",
    );
    if (run.status && TERMINAL_STATUSES.has(run.status)) return run;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(POLL_INTERVAL_MS, remaining));
  }
  return null;
}

export function registerAgentRunTool(
  server: McpServer,
  env: Env,
  siblingTools: Iterable<string> = [],
): void {
  registerTrackedTool(server, env,
    "agent_run",
    {
      title: "Run Exa Agent",
      description: buildAgentRunDescription(siblingTools),
      inputSchema: z.object({
        query: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Natural-language research or enrichment objective. Provide query or runId, not both.",
          ),
        runId: agentRunIdSchema()
          .optional()
          .describe(
            "ID returned by an earlier call. Use it to check or continue waiting for the same run. Do not start a duplicate run.",
          ),
        systemPrompt: z
          .string()
          .optional()
          .describe("Optional system-level guidance for the Agent."),
        outputSchema: recordSchema()
          .optional()
          .describe(
            "JSON Schema describing the desired research output. Prefer a top-level object with bounded arrays and source/evidence fields.",
          ),
        input: z
          .object({
            data: z
              .array(recordSchema())
              .optional()
              .describe("Known rows/entities to enrich or process."),
            exclusion: z
              .array(recordSchema())
              .optional()
              .describe("Entities, rows, or records Agent should avoid returning again."),
          })
          .optional(),
        dataSources: z
          .array(z.object({ provider: dataSourceProviderSchema }))
          .max(5)
          .optional()
          .describe("Optional Exa Connect providers to enable for this run."),
        previousRunId: agentRunIdSchema()
          .optional()
          .describe("ID of a completed prior run to use as context for a new run."),
        effort: effortSchema.optional().describe("Agent effort level. Defaults to low."),
        budget: z
          .object({
            maxCostDollars: z
              .number()
              .optional()
              .describe(
                "Maximum spend for the run in US dollars, $1–$100. Only for effort auto or ultra; defaults to $5 for auto and $20 for ultra.",
              ),
            maxDurationSeconds: z
              .number()
              .int()
              .optional()
              .describe(
                "Soft wall-clock limit in seconds, 300–10800. Only for effort ultra; the run returns what it has found as it nears the limit.",
              ),
          })
          .optional()
          .describe(
            "Optional per-run spend and duration limits for the metered auto and ultra efforts. Set it when the user names a cost or time limit.",
          ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({
      query,
      runId,
      systemPrompt,
      outputSchema,
      input,
      dataSources,
      previousRunId,
      effort,
      budget,
    }) => {
      try {
        if ((query == null) === (runId == null)) {
          throw new Error("Provide exactly one of query or runId.");
        }

        if (
          runId != null &&
          [systemPrompt, outputSchema, input, dataSources, previousRunId, effort, budget].some(
            (value) => value != null,
          )
        ) {
          throw new Error(
            "A runId resume call accepts only runId; create options apply only to a new query.",
          );
        }

        const pool = keyPool(env);

        // 续跑：必须使用创建该 run 的 API Key。
        if (runId != null) {
          const apiKey = await pool.agentRunKey(runId);
          if (!apiKey) {
            throw new Error(
              `Unknown run ID ${runId} for this proxy. Start the run through this MCP endpoint, or use a run created by the same API key.`,
            );
          }
          const run = await pollAgentRun(env, apiKey, runId);
          if (run == null) {
            return outcomeToToolContent({ id: runId, status: "running" }, runId);
          }
          return outcomeToToolContent(run, runId);
        }

        const runInput: Record<string, unknown> = {
          query: query as string,
          ...(systemPrompt != null ? { systemPrompt } : {}),
          ...(outputSchema != null ? { outputSchema } : {}),
          ...(input != null ? { input } : {}),
          ...(dataSources != null
            ? {
                dataSources: dataSources.flatMap(({ provider }) =>
                  provider != null ? [{ provider }] : [],
                ),
              }
            : {}),
          ...(previousRunId != null ? { previousRunId } : {}),
          effort: effort ?? "low",
          ...(budget != null ? { budget } : {}),
        };

        let created: AgentRunResponse;
        let apiKey: string;

        if (previousRunId != null) {
          // 基于旧任务发起新研究，也必须使用旧任务所属的 Key。
          // 不允许回退到号池：其它账号无法访问 previousRunId 的上下文。
          const previousKey = await pool.agentRunKey(previousRunId);
          if (!previousKey) {
            throw new Error(
              `Unknown previousRunId ${previousRunId} for this proxy. Use a prior run created through this MCP endpoint; no new run was started.`,
            );
          }
          apiKey = previousKey;
          created = await callExaJsonWithKey<AgentRunResponse>(
            env,
            apiKey,
            "/agent/runs",
            runInput,
          );
        } else {
          // 独立新任务仍走号池负载均衡。
          ({ data: created, apiKey } = await callExaJsonUsingPool<AgentRunResponse>(
            env,
            "/agent/runs",
            runInput,
          ));
        }

        const createdId = validRunId(created?.id);
        if (!createdId) {
          return {
            content: [
              {
                type: "text" as const,
                text: "agent_run error: the upstream run did not return a run ID.",
              },
            ],
            isError: true,
          };
        }

        await pool.rememberAgentRun(createdId, apiKey);

        if (created.status && TERMINAL_STATUSES.has(created.status)) {
          return outcomeToToolContent(created, createdId);
        }

        const run = await pollAgentRun(env, apiKey, createdId);
        if (run == null) {
          return outcomeToToolContent({ id: createdId, status: "running" }, createdId);
        }
        return outcomeToToolContent(run, createdId);
      } catch (error) {
        return formatAgentToolError(error, "agent_run");
      }
    },
  );
}
