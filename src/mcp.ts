import { McpServer } from "@modelcontextprotocol/server";
import { registerAgentRunTool } from "./mcp/agent";
import { registerWebFetchTool } from "./mcp/fetch";
import {
  registerCompanyResearchTool,
  registerDeepSearchTool,
  registerExaCodeTool,
  registerLinkedInSearchTool,
  registerPeopleSearchTool,
  registerWebSearchAdvancedTool,
  registerWebSearchTool,
} from "./mcp/search";
import {
  registerDeepResearchCheckTool,
  registerDeepResearchStartTool,
} from "./mcp/research";

/**
 * 旧版独立 MCP Server 工厂，保留给旧实现使用。Worker 的 /mcp 入口使用 hosted-mcp.ts，
 * 工具注册、参数和返回值由 Exa 托管服务决定，不读取本表。
 *
 * 默认启用的工具与官方一致：web_search_exa、web_fetch_exa、agent_run。
 * 其余工具（含已弃用工具）可通过 MCP URL 的 ?tools=... 参数显式启用，
 * 例如：/mcp?tools=web_search_exa,web_fetch_exa,web_search_advanced_exa
 */

export type ToolGroup = "search" | "agent";

export interface ToolMetadata {
  name: string;
  description: string;
  enabled: boolean;
  group: ToolGroup;
  requiresUserProvidedApiKey?: boolean;
}

export const TOOL_REGISTRY = {
  web_search_exa: {
    name: "Web Search (Exa)",
    description: "Real-time web search using Exa AI",
    enabled: true,
    group: "search",
  },
  web_search_advanced_exa: {
    name: "Advanced Web Search (Exa)",
    description:
      "Advanced web search with full Exa API control including category filters, domain restrictions, date ranges, highlights, summaries, and subpage crawling",
    enabled: true,
    group: "search",
  },
  get_code_context_exa: {
    name: "Code Context Search (Deprecated)",
    description:
      "Deprecated: Use web_search_exa instead. Search for code snippets, examples, and documentation from open source repositories",
    enabled: false,
    group: "search",
  },
  company_research_exa: {
    name: "Company Research (Deprecated)",
    description: "Deprecated: Use web_search_advanced_exa instead. Research companies and organizations",
    enabled: false,
    group: "search",
  },
  web_fetch_exa: {
    name: "Web Crawling",
    description: "Extract content from specific URLs",
    enabled: true,
    group: "search",
  },
  deep_researcher_start: {
    name: "Deep Researcher Start (Deprecated)",
    description: "Deprecated: Start a comprehensive AI research task",
    enabled: false,
    group: "search",
    requiresUserProvidedApiKey: true,
  },
  deep_researcher_check: {
    name: "Deep Researcher Check (Deprecated)",
    description: "Deprecated: Check status and retrieve results of research task",
    enabled: false,
    group: "search",
    requiresUserProvidedApiKey: true,
  },
  people_search_exa: {
    name: "People Search (Deprecated)",
    description:
      "Deprecated: Use web_search_advanced_exa instead. Search for people and professional profiles",
    enabled: false,
    group: "search",
  },
  linkedin_search_exa: {
    name: "LinkedIn Search (Deprecated)",
    description: "Deprecated: Use web_search_advanced_exa instead",
    enabled: false,
    group: "search",
  },
  deep_search_exa: {
    name: "Deep Search (Deprecated)",
    description:
      "Deprecated: Use web_search_advanced_exa instead. Deep search with query expansion and synthesized answers (requires API key)",
    enabled: false,
    group: "search",
    requiresUserProvidedApiKey: true,
  },
  crawling_exa: {
    name: "Web Crawling (Deprecated)",
    description: "Deprecated: Use web_fetch_exa instead. Extract content from specific URLs",
    enabled: false,
    group: "search",
  },
  agent_run: {
    name: "Run Exa Agent",
    description:
      "Run an Exa Agent for multi-step research, list-building, enrichment, or structured output. Returns the final output or a run ID for retained-run continuation.",
    enabled: true,
    group: "agent",
    requiresUserProvidedApiKey: true,
  },
} as const satisfies Record<string, ToolMetadata>;

export type ToolId = keyof typeof TOOL_REGISTRY;

export const AVAILABLE_TOOL_IDS = Object.keys(TOOL_REGISTRY) as ToolId[];

export const TOOL_SELECTION_ALIASES = {
  agent_tools: ["agent_run"],
} as const;

const LEGACY_AGENT_TOOL_SELECTIONS = new Set([
  "agent_create_run",
  "agent_run_stream",
  "agent_wait_for_run",
  "agent_get_run_output",
  "agent_cancel_run",
]);

export function expandToolSelection(values: string[]): ToolId[] {
  const expanded: ToolId[] = [];
  const seen = new Set<ToolId>();

  for (const value of values) {
    const normalizedValue = LEGACY_AGENT_TOOL_SELECTIONS.has(value) ? "agent_tools" : value;
    const aliasTools =
      TOOL_SELECTION_ALIASES[normalizedValue as keyof typeof TOOL_SELECTION_ALIASES];
    const toolIds = aliasTools ?? [normalizedValue as ToolId];

    for (const toolId of toolIds) {
      if (!(toolId in TOOL_REGISTRY) || seen.has(toolId)) continue;
      seen.add(toolId);
      expanded.push(toolId);
    }
  }

  return expanded;
}

function defaultEnabledTools(): ToolId[] {
  return AVAILABLE_TOOL_IDS.filter((toolId) => TOOL_REGISTRY[toolId].enabled);
}

function listToolMetadata(registeredTools: readonly string[]) {
  return AVAILABLE_TOOL_IDS.map((toolId) => ({
    id: toolId,
    name: TOOL_REGISTRY[toolId].name,
    description: TOOL_REGISTRY[toolId].description,
    enabled: registeredTools.includes(toolId),
  }));
}

export interface CreateExaServerOptions {
  /** 显式工具列表（来自 /mcp?tools=...）；传 undefined 使用官方默认值。 */
  enabledTools?: string[];
}

export function createExaServer(env: Env, options: CreateExaServerOptions = {}): McpServer {
  const server = new McpServer({
    name: "exa-mcp-server",
    version: "3.4.2",
  });

  const enabled =
    options.enabledTools !== undefined
      ? expandToolSelection(options.enabledTools)
      : defaultEnabledTools();
  const registeredTools: string[] = [];

  const isEnabled = (toolId: ToolId) => enabled.includes(toolId);

  // 注册顺序与官方 mcp-handler.ts 保持一致。
  if (isEnabled("web_search_exa")) {
    registerWebSearchTool(server, env);
    registeredTools.push("web_search_exa");
  }
  if (isEnabled("web_search_advanced_exa")) {
    registerWebSearchAdvancedTool(server, env);
    registeredTools.push("web_search_advanced_exa");
  }
  if (isEnabled("company_research_exa")) {
    registerCompanyResearchTool(server, env);
    registeredTools.push("company_research_exa");
  }
  if (isEnabled("web_fetch_exa")) {
    registerWebFetchTool(server, env);
    registeredTools.push("web_fetch_exa");
  }
  if (isEnabled("crawling_exa")) {
    registerWebFetchTool(server, env, "crawling_exa");
    registeredTools.push("crawling_exa");
  }
  if (isEnabled("people_search_exa")) {
    registerPeopleSearchTool(server, env);
    registeredTools.push("people_search_exa");
  }
  if (isEnabled("linkedin_search_exa")) {
    registerLinkedInSearchTool(server, env);
    registeredTools.push("linkedin_search_exa");
  }
  if (isEnabled("deep_researcher_start")) {
    registerDeepResearchStartTool(server, env);
    registeredTools.push("deep_researcher_start");
  }
  if (isEnabled("deep_researcher_check")) {
    registerDeepResearchCheckTool(server, env);
    registeredTools.push("deep_researcher_check");
  }
  if (isEnabled("get_code_context_exa")) {
    registerExaCodeTool(server, env);
    registeredTools.push("get_code_context_exa");
  }
  if (isEnabled("deep_search_exa")) {
    registerDeepSearchTool(server, env);
    registeredTools.push("deep_search_exa");
  }
  if (isEnabled("agent_run")) {
    registerAgentRunTool(server, env, registeredTools);
    registeredTools.push("agent_run");
  }

  // 与官方一致的入门提示词。
  server.registerPrompt(
    "web_search_help",
    { description: "Get help with web search using Exa" },
    async () => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: "I want to search the web for current information. Can you help me search for recent news about artificial intelligence breakthroughs?",
          },
        },
      ],
    }),
  );

  // 与官方一致的工具清单资源。
  server.registerResource(
    "tools_list",
    "exa://tools/list",
    {
      mimeType: "application/json",
      description: "List of available Exa tools and their descriptions",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          text: JSON.stringify(listToolMetadata(registeredTools), null, 2),
          mimeType: "application/json",
        },
      ],
    }),
  );

  return server;
}
