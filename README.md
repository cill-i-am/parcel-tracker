# Parcel Tracker

Synthetic Cloudflare Worker preview for inbound parcels and outbound refunds. Better Auth secures MCP at /mcp with PKCE, workspace membership and scoped access. The Effect UI resource and text tools use the same D1 ledger. Signup and dynamic registration are disabled.

Use Node 24. Run `npm ci`, `npm ci --prefix ui` and `npm run verify`. The smoke test provisions temporary local identities and runs a Chromium host against Miniflare. The legacy apps harness is for regression tests only. All mailbox and tracking examples use fixtures. The three-hour scheduled handler uses a separate synthetic ledger and cannot access Gmail.

For a Wrangler dry run use `npx --no-install wrangler deploy --dry-run --outdir .out` after building. Supply a dedicated DB binding initialized from migrations in order, canonical HTTPS ORIGIN and random Worker secret AUTH_SECRET through private deployment configuration. Provision users, members and clients privately. The first passkey requires a device-specific approval or recent sign-in. Public signup is disabled. Never commit account configuration or test credentials.

## Direct preview

Open the Worker root in a browser with a passkey or the existing recovery login. A fresh signed-in member can add a passkey. For passwordless enrollment the /pair page shows a public device identifier. Approval by a trusted operator is required for the pre-provisioned reader only. The server checks the matching private cookie, one-time approval and ten-minute expiry. No enrollment route creates users. The preview uses the canonical HTTPS host as the WebAuthn RP ID.

The Mail demo reads a separate synthetic ledger. Its three-hour reconciliation uses a closed in-memory Gmail fixture transport with no network calls. Review items and candidate tests do not authorize carrier integrations. The example adapter stays inactive. The personal sample ledger and MCP client are unchanged.

`npm run verify` includes the isolated browser test for passwordless enrollment, recovery, WebAuthn rejection paths and synthetic cron replay. After building, you can optionally run it on its own with `node phone.mjs`. Check the D1 prefix before applying the additive passkey schema. Never commit credentials, live data or deployment configuration.

### Passkey origin and migration

The preview uses its exact HTTPS Worker hostname as the relying party. Its credentials are preview-only. A permanent hostname has not been designated. Before production onboarding choose a stable controlled HTTPS hostname and use that same origin for login, registration, MCP resource and OAuth issuer base. Never widen the relying party to a shared parent domain. A hostname change requires fresh registration on the new origin. Keep verified recovery until the same member signs back in there and sees the same ledger. The test uses a virtual authenticator and a pre-existing synthetic owner. No physical-device enrollment is automated.
