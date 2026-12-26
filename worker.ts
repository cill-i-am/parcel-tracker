import { web } from "./web.ts";
import { runDemo } from "./sandbox.ts";
import { z } from "zod";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import {
  registerAppTool,
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { identity, page } from "./identity.ts";
import { Store, present, type Env } from "./store.ts";
import { html } from "./dist/resource.ts";
const uri = "ui://parcels/tracker.html";
const fail = (text: string) => ({
  isError: true,
  content: [{ type: "text" as const, text }],
});
async function serve(
  request: Request,
  env: Env,
  tenant: string,
  write: boolean,
) {
  const store = new Store(env, tenant);
  return createMcpHandler(
    () => {
      const server = new McpServer({
        name: "parcel-tracker",
        version: "1.0.0",
      });
      const board = async () => {
        const data = present((await store.load()).book);
        return {
          structuredContent: { ...data, canReview: write },
          content: [
            {
              type: "text" as const,
              text: [
                ...data.parcels.map((p) =>
                  [
                    p.merchant,
                    p.status,
                    p.delivered ?? p.expected ?? "",
                    p.refund ?? "",
                  ].join(" "),
                ),
                data.review.length + " items for review",
              ].join("\n"),
            },
          ],
        };
      };
      registerAppResource(server, "Parcel tracker", uri, {}, async () => ({
        contents: [
          {
            uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
          },
        ],
      }));
      registerAppTool(
        server,
        "list_parcels",
        {
          description: "Deliveries, returns, timeline and exceptions",
          inputSchema: {},
          annotations: { readOnlyHint: true },
          _meta: { ui: { resourceUri: uri } },
        },
        board,
      );
      server.registerTool(
        "get_parcel",
        {
          description: "Read one parcel timeline",
          inputSchema: { id: z.string().uuid() },
          annotations: { readOnlyHint: true },
        },
        async ({ id }) => {
          const parcel = present((await store.load()).book).parcels.find(
            (p) => p.id === id,
          );
          return parcel
            ? {
                structuredContent: { parcel },
                content: [{ type: "text", text: JSON.stringify(parcel) }],
              }
            : fail("Unknown parcel");
        },
      );
      if (write) {
        server.registerTool(
          "review_parcel",
          {
            description:
              "Acknowledge one exception without applying its proposed change",
            inputSchema: { key: z.string().regex(/^[0-9a-f]{64}$/) },
          },
          async ({ key }) => {
            const { book, version } = await store.load();
            if (!book.state.review[key]) return fail("Unknown exception");
            if (!book.dismissed.includes(key)) {
              book.dismissed.push(key);
              await store.save(book, version);
            }
            return board();
          },
        );
      }
      return server;
    },
    { legacy: "stateless" },
  ).fetch(request);
}
export default {
  async scheduled(event: { cron: string }, env: Env) {
    if (event.cron === "0 */3 * * *") await runDemo(env);
  },
  async fetch(request: Request, env: Env) {
    const u = new URL(request.url);
    if (
      u.origin !== env.ORIGIN ||
      (request.headers.has("Origin") &&
        request.headers.get("Origin") !== env.ORIGIN)
    )
      return new Response(null, { status: 403 });
    const auth = identity(env);
    if (["/", "/pair", "/mail", "/data", "/data/mail"].includes(u.pathname)) {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      try {
        const session = await auth.api.getSession({ headers: request.headers });
        return await web(env, u.pathname, session?.user.id);
      } catch {
        return new Response("Temporarily unavailable", { status: 503 });
      }
    }
    if (
      u.pathname.startsWith("/api/auth/") ||
      u.pathname.startsWith("/.well-known/")
    )
      return auth.handler(request);
    if (["/sign-in", "/consent"].includes(u.pathname)) return page(u.pathname);
    return requireMcpAuth(
      auth,
      async (request, claims) => {
        if (!claims.sub) return new Response(null, { status: 403 });
        const member = await env.DB.prepare(
          "SELECT tenant,role FROM members WHERE subject=?",
        )
          .bind(claims.sub)
          .first<{ tenant: string; role: string }>();
        if (!member) return new Response(null, { status: 403 });
        const tenant = member.tenant;
        const scopes = String(claims.scope ?? "").split(" ");
        if (request.method !== "POST")
          return new Response(null, { status: 405 });
        try {
          if (u.pathname === "/mcp") {
            const clean = new Request(request);
            clean.headers.delete("Authorization");
            clean.headers.delete("Cookie");
            const response = await serve(
              clean,
              env,
              tenant,
              member.role === "owner" && scopes.includes("parcel:write"),
            );
            response.headers.set("Cache-Control", "no-store");
            return response;
          }
          return new Response(null, { status: 403 });
        } catch {
          return new Response("Request failed", { status: 503 });
        }
      },
      { resource: env.ORIGIN + "/mcp", requiredScopes: ["parcel:read"] },
    )(request);
  },
};
