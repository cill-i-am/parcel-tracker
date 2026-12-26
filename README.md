# Parcel Tracker

Synthetic Cloudflare Worker preview for inbound parcels and outbound refunds. Better Auth secures MCP at /mcp with PKCE, workspace membership and scoped access. The Effect UI resource and text tools use the same D1 ledger. Signup and dynamic registration are disabled.

Use Node 24. Run `npm ci`, `npm ci --prefix ui` and `npm run verify`. The smoke test provisions temporary local identities and runs a Chromium host against Miniflare. The legacy apps harness is for regression tests only. All mailbox and tracking examples use fixtures. This preview exposes no mailbox authorization or scheduled handler.

For a Wrangler dry run use `npx --no-install wrangler deploy --dry-run --outdir .out` after building. Supply a dedicated DB binding initialized from migrations in order, canonical HTTPS ORIGIN and random Worker secret AUTH_SECRET through private deployment configuration. Provision users, members and clients privately. No bootstrap endpoint is provided. Never commit account configuration or test credentials.
