// Test/preview entry only. Production always uses src/index.ts.
import app from "../src/index.ts";
import { KeyPool } from "../src/pool.ts";
import { keyPool } from "../src/exa.ts";

export { KeyPool };
export default {
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname === "/__fixture") {
      const pool = keyPool(env);
      const body = await request.json();
      if (body.keys) await pool.addKeys(body.keys);
      if (body.tokens) await pool.addTokens(body.tokens);
      if (body.cooling) for (const key of body.cooling) await pool.markBad(key);
      if (body.runs) for (const [id, key] of Object.entries(body.runs)) await pool.rememberAgentRun(id, key);
      if (body.metrics) for (const metric of body.metrics) await pool.recordRequest(metric);
      if (body.attempts) for (const attempt of body.attempts) await pool.recordAttempt(attempt.key, attempt.status);
      return Response.json({ ok: true });
    }
    return app.fetch(request, env, ctx);
  },
};
