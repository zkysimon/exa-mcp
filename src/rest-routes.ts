import { sanitizePath } from "./request-metadata";

// Public routes on api.exa.ai (https://exa.ai/docs/exa-spec.json), plus SDK and legacy routes.
const ROUTES: Record<string, string[]> = {
  "/search": ["POST"],
  "/contents": ["POST"],
  "/answer": ["POST"],
  "/findSimilar": ["POST"],
  "/context": ["POST"],
  "/chat/completions": ["POST"],
  "/responses": ["POST"],
  "/responses/:id": ["GET"],
  "/responses/:id/cancel": ["POST"],
  "/research": ["POST"],
  "/research/v1": ["GET", "POST"],
  "/research/v1/:id": ["GET"],

  "/agent/runs": ["GET", "POST"],
  "/agent/runs/:id": ["GET", "DELETE"],
  "/agent/runs/:id/cancel": ["POST"],
  "/agent/runs/:id/stop": ["POST"],
  "/agent/runs/:id/events": ["GET"],
  "/agent/monitors": ["GET", "POST"],
  "/agent/monitors/backtest": ["POST"],
  "/agent/monitors/backtest/:id": ["GET"],
  "/agent/monitors/:id": ["GET", "DELETE"],
  "/agent/monitors/:id/entities": ["GET", "POST"],
  "/agent/monitors/:id/changes": ["GET"],
  "/batches": ["GET", "POST"],
  "/batches/:id": ["GET", "DELETE"],
  "/batches/:id/cancel": ["POST"],
  "/monitors": ["GET", "POST"],
  "/monitors/batch": ["POST"],
  "/monitors/:id": ["GET", "PATCH", "DELETE"],
  "/monitors/:id/trigger": ["POST"],
  "/monitors/:id/runs": ["GET"],
  "/monitors/:id/runs/:id": ["GET"],

  "/websets/v0/teams/me": ["GET"],
  "/websets/v0/websets": ["GET", "POST"],
  "/websets/v0/websets/preview": ["POST"],
  "/websets/v0/websets/:id": ["GET", "POST", "DELETE"],
  "/websets/v0/websets/:id/cancel": ["POST"],
  "/websets/v0/websets/:id/searches": ["POST"],
  "/websets/v0/websets/:id/searches/:id": ["GET"],
  "/websets/v0/websets/:id/searches/:id/cancel": ["POST"],
  "/websets/v0/websets/:id/enrichments": ["POST"],
  "/websets/v0/websets/:id/enrichments/:id": ["GET", "PATCH", "DELETE"],
  "/websets/v0/websets/:id/enrichments/:id/cancel": ["POST"],
  "/websets/v0/websets/:id/items": ["GET"],
  "/websets/v0/websets/:id/items/:id": ["GET", "DELETE"],
  "/websets/v0/monitors": ["GET", "POST"],
  "/websets/v0/monitors/:id": ["GET", "PATCH", "DELETE"],
  "/websets/v0/monitors/:id/runs": ["GET"],
  "/websets/v0/monitors/:id/runs/:id": ["GET"],
  "/websets/v0/imports": ["GET", "POST"],
  "/websets/v0/imports/:id": ["GET", "PATCH", "DELETE"],
  "/websets/v0/webhooks": ["GET", "POST"],
  "/websets/v0/webhooks/:id": ["GET", "PATCH", "DELETE"],
  "/websets/v0/webhooks/:id/attempts": ["GET"],
  "/websets/v0/events": ["GET"],
  "/websets/v0/events/:id": ["GET"],
};

// Match a complete path; literal actions (e.g. /monitors/batch) precede resource IDs.
const routes = Object.entries(ROUTES).map(([operation, methods]) => {
  // Older logs may mask even a literal segment, e.g. the v0 after /websets.
  const storedSegments = sanitizePath(operation).split("/");
  const storedPath = operation.split("/").map((part, i) =>
    part === ":id" ? "[^/]+" : storedSegments[i],
  ).join("/");
  return {
    operation, methods,
    pattern: new RegExp(`^${operation.replaceAll(":id", "[^/]+")}/?$`),
    storedPattern: new RegExp(`^${storedPath}$`),
  };
});

export function matchRestRoute(path: string) {
  return routes.find(route => route.pattern.test(path));
}

/** Match privacy-filtered metadata from older Workers without guessing a raw resource ID. */
export function matchesStoredRestRoute(path: string, method: string, operation: string): boolean {
  const route = matchRestRoute(path);
  if (route) return route.methods.includes(method);
  return routes.some(candidate => candidate.methods.includes(method) &&
    (candidate.operation === operation || candidate.storedPattern.test(path)));
}
