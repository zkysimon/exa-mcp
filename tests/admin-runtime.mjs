import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve("wrangler/package.json"));
const { build } = wranglerRequire("esbuild");
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire("miniflare");
export const { Response: MockResponse } = require("undici");

export async function createRuntime(overrides = {}) {
  const { revision = "", entryPoint = "admin-worker.mjs", ...runtimeOverrides } = overrides;
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL(entryPoint, import.meta.url))],
    bundle: true, format: "esm", platform: "browser", target: "es2022",
    external: ["cloudflare:*", "node:*"], loader: { ".html": "text" }, write: false,
  });
  const options = convertV4MiniflareOptions({
    name: "exa-admin-test", modules: true, script: revision + outputFiles[0].text,
    compatibilityDate: "2026-09-22", compatibilityFlags: ["nodejs_compat"], cf: false,
    bindings: { UPSTREAM_BASE: "https://mock-exa.invalid", ADMIN_TOKEN: "test-admin-token" },
    durableObjects: { KEY_POOL: { className: "KeyPool", useSQLite: true } },
    outboundService: () => new MockResponse(JSON.stringify({ results: [] }), { headers: { "content-type": "application/json" } }),
    ...runtimeOverrides,
  });
  const runtime = new Miniflare(options);
  await runtime.ready;
  return runtime;
}
