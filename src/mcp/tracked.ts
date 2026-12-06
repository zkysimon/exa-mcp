import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { trackCall } from "../telemetry";
import type { ToolResult } from "./helpers";

/** Keep each tool's schema inference while counting tool calls, not MCP handshakes. */
export function registerTrackedTool<S extends z.ZodRawShape>(
  server: McpServer,
  env: Env,
  name: string,
  config: {
    title?: string;
    description?: string;
    inputSchema: z.ZodObject<S>;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  },
  handler: (args: z.output<z.ZodObject<S>>) => Promise<ToolResult>,
): void {
  server.registerTool(name, config, async (args) =>
    trackCall(env, "MCP", name, () => handler(args)),
  );
}
