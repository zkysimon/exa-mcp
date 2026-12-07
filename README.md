# Exa Cloudflare Worker

A Cloudflare Worker with REST and MCP interfaces for Exa. A Durable Object stores configuration and request statistics. This source release contains only the Worker, its example configuration, and its tests.

## Local development

Use Node.js 22.12 or later.

```sh
npm ci
npm run typecheck
npm test
npm run dev
```

Create `.dev.vars` from `.dev.vars.example` for local configuration. Never commit credentials or account data. The tests use local fixtures and mocks.

## Deployment configuration

Set a strong `ADMIN_TOKEN` as a Cloudflare Worker secret to enable the admin API. REST and MCP require either a valid global `CLIENT_TOKEN` secret or a client token generated in the admin dashboard. Requests without a valid token get HTTP 401, including before any client token is configured. Before upgrading an instance used anonymously, configure a client token and give it to your clients. The `/health` endpoint remains public. Use only Exa API keys you are authorized to use and add them via the authenticated admin interface. Use your own domain if you customize the routes in `wrangler.jsonc`.

The Worker starts at `src/index.ts`; `wrangler.jsonc` defines its Durable Object binding and migration. No live deployment configuration or credentials are included.
