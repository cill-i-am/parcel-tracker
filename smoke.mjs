import { files } from "./ci/schema.mjs";
import { html as resourceHtml } from "./dist/resource.ts";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { initialLoad, project } from "./cutover.ts";
import headless from "@sparticuz/chromium";
import { Miniflare } from "miniflare";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { hashPassword } from "better-auth/crypto";
import { createHash, randomBytes } from "node:crypto";
import { decodeJwt, createLocalJWKSet, jwtVerify } from "jose";
import assert from "node:assert/strict";
import { Store } from "./store.ts";
import { add } from "./app/domain.ts";
import { chromium } from "playwright";

import { rpcResult, authorizationCode } from "./ci/rpc.mjs";

const origin = "https://parcels.example.invalid",
  resource = origin + "/mcp",
  redirect = "https://client.example.invalid/cb";
const rand = () => randomBytes(32).toString("base64url"),
  pw = rand();
const opts = {
  modules: [{ type: "ESModule", path: "dist/worker.js" }],
  compatibilityDate: "2026-05-01",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: ["DB"],
  bindings: {
    ORIGIN: origin,
    AUTH_SECRET: rand(),
    OWNER: "home",
    CLIENT: "synthetic",
    SECRET: rand(),
    VAULT: rand(),
  },
  d1Persist: mkdtempSync(tmpdir() + "/parcel-test-"),
};
let mf;
const req = (path, init = {}) =>
  mf.dispatchFetch(origin + path, { redirect: "manual", ...init });
try {
  mf = new Miniflare(opts);
  let db = await mf.getD1Database("DB");
  for (const f of files)
    await db.exec(
      readFileSync("migrations/" + f, "utf8").replaceAll(/\n+/g, "\n"),
    );
  const sql = (s, ...a) =>
    db
      .prepare(s)
      .bind(...a)
      .run();
  const ts = Date.now();
  for (const id of ["home", "other", "outsider"]) {
    await sql(
      "INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,1,?,?)",
      id,
      id,
      id + "@example.invalid",
      ts,
      ts,
    );
    await sql(
      "INSERT INTO account(id,accountId,providerId,userId,password,createdAt,updatedAt) VALUES(?,?,'credential',?,?,?,?)",
      id,
      id,
      id,
      await hashPassword(pw),
      ts,
      ts,
    );
    if (id !== "outsider")
      await sql("INSERT INTO members VALUES(?,?,'owner')", id, id);
  }
  const scopes = ["parcel:read", "parcel:write", "parcel:admin"];
  await sql(
    "INSERT INTO oauthResource(id,identifier,name,allowedScopes,disabled) VALUES('r',?,'Tracker',?,0)",
    resource,
    JSON.stringify(scopes),
  );
  for (const client of ["app", "reader"]) {
    await sql(
      "INSERT INTO oauthClient(id,clientId,disabled,skipConsent,scopes,name,redirectUris,tokenEndpointAuthMethod,applicationType,grantTypes,responseTypes,requirePKCE) VALUES(?,?,0,0,?,'Demo',?,'none','native','[\"authorization_code\"]','[\"code\"]',1)",
      client,
      client,
      JSON.stringify(client === "reader" ? scopes.slice(0, 1) : scopes),
      JSON.stringify([redirect]),
    );
    await sql(
      "INSERT INTO oauthClientResource(id,clientId,resourceId) VALUES(?,?,?)",
      client,
      client,
      resource,
    );
  }
  const unauth = await req("/mcp", { method: "POST" });
  assert.equal(unauth.status, 401);
  const challenge = unauth.headers.get("www-authenticate");
  const path = "/.well-known/oauth-protected-resource/mcp";
  assert.equal(challenge, `Bearer resource_metadata="${origin + path}", scope="parcel:read"`);
  const metadata = await (await req(path)).json();
  assert.equal(metadata.resource, resource);
  console.log("resource", metadata.authorization_servers);
  const issuer = metadata.authorization_servers[0];
  const disc = await (
    await req(
      "/.well-known/oauth-authorization-server" + new URL(issuer).pathname,
    )
  ).json();
  assert.equal(disc.issuer, issuer);
  const login = async (
    user,
    client = "app",
    scope = "parcel:read parcel:write",
    wrong = false,
  ) => {
    const headers = { "Content-Type": "application/json", Origin: origin };
    const sign = await req("/api/auth/sign-in/email", {
      method: "POST",
      headers,
      body: JSON.stringify({ email: user + "@example.invalid", password: pw }),
    });
    if (!sign.ok)
      throw Error("login " + sign.status + " " + (await sign.json()).code);
    const cookie = sign.headers.get("set-cookie").split(";")[0];
    const verifier = rand(),
      state = rand();
    const q = new URLSearchParams({
      client_id: client,
      redirect_uri: redirect,
      scope,
      response_type: "code",
      resource,
      state,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    const auth = await req("/api/auth/oauth2/authorize?" + q, {
      headers: { cookie },
    });
    const dest = auth.headers.get("location") ?? (await auth.clone().json()).url;
    if (!dest)
      throw Error("authorize " + auth.status + " " + (await auth.json()).code);
    const u = new URL(dest, origin);
    if (u.pathname !== "/consent")
      throw Error(
        "unexpected " +
          u.pathname +
          " " +
          u.searchParams.get("error") +
          " " +
          u.searchParams.get("error_description"),
      );
    const consent = await req("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { ...headers, cookie },
      body: JSON.stringify({ accept: true, oauth_query: u.search.slice(1) }),
    });
    const result = await consent.json();
    if (!result.url)
      throw Error(
        "consent " +
          consent.status +
          " " +
          result.code +
          " " +
          Object.keys(result),
      );
    const code = authorizationCode(result.url, redirect, state);
    const token = await req("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: client,
        redirect_uri: redirect,
        resource,
        grant_type: "authorization_code",
        code_verifier: wrong ? rand() : verifier,
      }).toString(),
    });
    const data = await token.json();
    if (wrong) {
      assert.equal(token.status, 400);
      assert.equal(data.error, "invalid_grant");
      assert.equal(data.error_description, "code verification failed");
      for (const key of ["access_token", "refresh_token", "id_token"])
        assert.ok(!(key in data));
      return;
    }
    if (!token.ok || !data.access_token)
      throw Error(
        "token " +
          token.status +
          " " +
          data.error +
          " " +
          data.error_description,
      );
    const claims = decodeJwt(data.access_token);
    assert.equal(claims.iss, issuer);
    assert.ok([claims.aud].flat().includes(resource));
    assert.ok(Number.isFinite(claims.iat) && Number.isFinite(claims.exp));
    const lifetime = claims.exp - claims.iat;
    assert.ok(lifetime > 0 && lifetime <= 900);
    return data.access_token;
  };
  const owner = await login("home");
  const jwks = createLocalJWKSet(
    await (await req(new URL(disc.jwks_uri).pathname)).json(),
  );
  await jwtVerify(owner, jwks, { issuer, audience: resource });
  await assert.rejects(
    jwtVerify(owner, jwks, { issuer: origin + "/wrong", audience: resource }),
    { code: "ERR_JWT_CLAIM_VALIDATION_FAILED" },
  );
  await assert.rejects(
    jwtVerify(owner, jwks, { issuer, audience: origin + "/wrong" }),
    { code: "ERR_JWT_CLAIM_VALIDATION_FAILED" },
  );
  await assert.rejects(
    jwtVerify(owner, jwks, {
      issuer,
      audience: resource,
      currentDate: new Date((decodeJwt(owner).exp + 1) * 1000),
    }),
    { code: "ERR_JWT_EXPIRED" },
  );
  console.log(
    "JWT verified. Wrong issuer, wrong audience and simulated expiry rejected.",
  );
  const modern = await req("/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + owner,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "inspector",
            version: "1",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const modernData = await rpcResult(modern, 5, "tools/list");
  assert.ok(modernData.tools.some((tool) => tool.name === "list_parcels"));
  console.log("MCP 2026-07-28 tools/list OK");
  const outsider = await login("outsider", "reader", "parcel:read");
  assert.equal(
    (
      await req("/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer " + outsider },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await req("/connect", {
        method: "POST",
        headers: { Origin: origin, Authorization: "Bearer " + owner },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await req("/mcp", {
        method: "POST",
        headers: {
          Origin: "https://untrusted.invalid",
          Authorization: "Bearer " + owner,
        },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await req("/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer " + rand() },
      })
    ).status,
    401,
  );
  const email = "new@example.invalid";
  const signup = await req("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", Origin: origin },
    body: JSON.stringify({ name: "Test", email, password: pw }),
  });
  assert.equal(signup.status, 400);
  assert.equal((await signup.json()).code, "EMAIL_PASSWORD_SIGN_UP_DISABLED");
  assert.equal(
    await db.prepare("SELECT id FROM user WHERE email=?").bind(email).first(),
    null,
  );
  console.log(
    "Nonmember, POST /connect, untrusted origin, invalid token and signup rejected.",
  );

  const reader = await login("other", "reader", "parcel:read");
  await login("outsider", "app", "parcel:read", true);
  console.log("PKCE accepted the valid verifier and rejected the wrong verifier.");
  const store = new Store({ DB: db }, "home");
  const { book } = await store.load();
  const day = (n) =>
    new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const row = (merchant, status, fields) =>
    add(book.rows, {
      merchant,
      dataset: "personal",
      event: {
        status,
        at: new Date(Date.now() - 86400000).toISOString(),
        source: "email_manual",
        detail: status,
      },
      ...fields,
    });
  row("North Studio", "ordered", { orderId: "DEMO-1", expectedDate: day(2) });
  row("River Supply", "shipped", {
    orderId: "DEMO-2",
    expectedDate: day(-1),
    carrier: "dpd_ie",
  });
  row("Birch & Co", "return_pending", {
    orderId: "DEMO-3",
    direction: "outbound_return",
    currency: "EUR",
    expectedRefund: 42,
    deadline: day(4),
  });
  row("Linen House", "delivered", { orderId: "DEMO-4", carrier: "an_post" });
  assert.equal(await initialLoad(store, book.rows), 4);
  await assert.rejects(() => initialLoad(store, book.rows), {
    message: "Destination already populated",
  });
  assert.throws(
    () => project(book.rows.map((r) => ({ ...r, dataset: "synthetic" }))),
    { message: "Review normalized source shape" },
  );
  console.log(
    "Synthetic migration readback: four personal records, one return. Replay and fixture contamination refused.",
  );
  await assert.rejects(store.save(book, 0), { _tag: "Conflict" });
  // Exercise both Effect failures against D1 without changing the owner ledger.
  const retry = new Store(store.env, "retry");
  await sql(
    "INSERT INTO ledger(tenant, version, body) VALUES(?, 7, ?)",
    "retry",
    JSON.stringify(book),
  );
  const snapshot = await retry.load();
  assert.equal(JSON.stringify(snapshot.book), JSON.stringify(book));
  await assert.rejects(retry.save(snapshot.book, 6), { _tag: "Conflict" });
  await db.exec(
    "CREATE TRIGGER fail_retry BEFORE UPDATE ON ledger WHEN OLD.tenant = 'retry' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;",
  );
  try {
    await assert.rejects(retry.save(snapshot.book, 7), { _tag: "StorageFailure" });
  } finally {
    await db.exec("DROP TRIGGER fail_retry");
  }
  assert.deepEqual(await retry.load(), snapshot);
  assert.equal(await retry.save(snapshot.book, 7), 8);
  assert.deepEqual(await retry.load(), { book: snapshot.book, version: 8 });
  const clock = Math.floor(Date.now() / 1000);
  const rules = new Map([["robot@example.invalid", "IKEA"]]);
  const get = async (url) =>
    url.includes("?q=")
      ? {
          messages: [
            { id: "fixtureA" },
            { id: "fixtureB" },
            { id: "fixtureC" },
          ],
        }
      : {
          id: url.split("/").at(-1).split("?")[0],
          internalDate: String((clock - 50) * 1000),
          payload: {
            mimeType: "text/plain",
            headers: [
              { name: "From", value: "robot@example.invalid" },
              {
                name: "Authentication-Results",
                value: "mx.google.com; dmarc=pass header.from=example.invalid",
              },
              { name: "Subject", value: "Order confirmed" },
            ],
            body: {
              data: Buffer.from(
                "Order #DEMO-77" +
                  (url.includes("fixtureC")
                    ? ""
                    : "\nCarrier: Example Express"),
              ).toString("base64url"),
            },
          },
        };
  await store.reconcile(get, rules, clock);
  const first = (await store.load()).book;
  assert.equal(first.rows.length, 5);
  assert.equal(first.outbox.length, 1);
  assert.equal(Object.keys(first.state.candidates).length, 1);
  assert.equal(Object.keys(first.state.review).length, 1);
  const parcel = first.rows.find((row) => row.orderId === "DEMO-77");
  assert.equal(parcel?.merchant, "IKEA");
  assert.deepEqual(Object.values(first.state.candidates), [
    { name: "Example Express", source: "IKEA" },
  ]);
  assert.equal(Object.values(first.state.review)[0].reason, "unknown_carrier");
  const event = parcel.events.at(-1);
  assert.equal(event.status, "ordered");
  assert.deepEqual(first.outbox[0], {
    id: event.id,
    parcel: parcel.id,
    kind: "parcel.status_changed",
    status: "ordered",
    at: event.at,
  });
  await mf.dispose();
  mf = undefined;
  mf = new Miniflare(opts);
  db = await mf.getD1Database("DB");
  const restarted = new Store({ DB: db }, "home");
  assert.equal((await restarted.reconcile(get, rules, clock + 2)).processed, 0);
  assert.equal((await restarted.load()).book.outbox.length, 1);
  console.log("D1 cold restart, dedupe, discovery and outbox OK");
  const rpc = async (token, method, params = {}) => {
    const r = await req("/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return rpcResult(r, 1, method);
  };
  const init = await rpc(owner, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "lab", version: "1" },
  });
  console.log("MCP initialized", init.protocolVersion);
  const tools = await rpc(owner, "tools/list");
  const names = (result) => result.tools.map((tool) => tool.name).sort();
  const readTools = ["get_parcel", "list_parcels"];
  assert.deepEqual(names(tools), [...readTools, "review_parcel"]);
  assert.deepEqual(names(await rpc(reader, "tools/list")), readTools);
  await assert.rejects(
    rpc(reader, "tools/call", {
      name: "review_parcel",
      arguments: { key: "0".repeat(64) },
    }),
    { code: -32602, message: "tools/call RPC Tool review_parcel not found" },
  );
  const list = { name: "list_parcels", arguments: {} };
  const data = await rpc(owner, "tools/call", list);
  assert.equal(data.structuredContent.parcels.length, 5);
  assert.equal(
    (await rpc(reader, "tools/call", list)).structuredContent.parcels.length,
    0,
  );
  const timeline = (token, id) =>
    rpc(token, "tools/call", { name: "get_parcel", arguments: { id } });
  for (const parcel of data.structuredContent.parcels) {
    const detail = await timeline(owner, parcel.id);
    assert.deepEqual(detail.structuredContent, { parcel });
    assert.deepEqual(JSON.parse(detail.content[0].text), parcel);
    assert.deepEqual(await timeline(reader, parcel.id), {
      isError: true,
      content: [{ type: "text", text: "Unknown parcel" }],
    });
  }
  // An identical parcel ID in another workspace must resolve there only.
  const other = new Store({ DB: db }, "other");
  const separate = await other.load();
  const twin = { ...first.rows[0], merchant: "Other workspace" };
  separate.book.rows.push(twin);
  await other.save(separate.book, separate.version);
  assert.equal(
    (await timeline(reader, twin.id)).structuredContent.parcel.merchant,
    twin.merchant,
  );
  assert.equal(
    (await timeline(owner, twin.id)).structuredContent.parcel.merchant,
    first.rows[0].merchant,
  );
  // SQLite accepts some JSON5 inputs and resolves duplicate keys differently
  // from JSON.parse. Neither case may return a different parcel.
  const damaged = new Store({ DB: db }, "damaged");
  const original = JSON.stringify(twin);
  const mismatch = original.slice(0, -1) + ',"id":"different"}';
  for (const body of [
    '{"rows":{}}',
    '{"rows":[' + original + ',]}',
    '{"rows":[' + mismatch + ']}',
  ]) {
    await sql(
      "INSERT OR REPLACE INTO ledger(tenant, version, body) VALUES(?, 1, ?)",
      "damaged",
      body,
    );
    await assert.rejects(damaged.parcel(twin.id), { _tag: "StorageFailure" });
  }
  const uri = tools.tools.find((t) => t.name === "list_parcels")._meta.ui
    .resourceUri;
  const { contents } = await rpc(owner, "resources/read", { uri });
  assert.equal(contents.length, 1);
  assert.equal(contents[0].uri, uri);
  const [{ text: html, mimeType }] = contents;
  assert.equal(mimeType, RESOURCE_MIME_TYPE);
  assert.equal(html, resourceHtml);
  console.log("MCP tool scopes and isolation OK", mimeType);
  const browser = await chromium.launch(
    process.platform === "darwin"
      ? { channel: "chrome" }
      : {
          executablePath: await headless.executablePath(),
          args: headless.args,
          headless: true,
        },
  );
  try {
    const page = await browser.newPage({
      viewport: { width: 680, height: 820 },
    });
    page.setDefaultTimeout(4500);
    page.on("pageerror", (e) => {
      process.exitCode = 1;
      console.log("UI error", e.message.slice(0, 100));
    });
    await page.exposeFunction("call", (params) =>
      rpc(owner, "tools/call", params),
    );
    // Give the host a non-opaque origin while keeping the frame sandboxed.
    await page.route("https://host.invalid/", (route) =>
      route.fulfill({ contentType: "text/html", body: "<html></html>" }),
    );
    await page.goto("https://host.invalid/");
    await page.setContent(
      '<style>body{margin:0}iframe{width:100%;height:100%;border:0}</style><iframe sandbox="allow-scripts"></iframe>',
    );
    await page.evaluate(
      ({ html, data }) => {
        const f = document.querySelector("iframe");
        addEventListener("message", async (e) => {
          if (e.source !== f.contentWindow) return;
          const m = e.data;
          const send = (o) =>
            f.contentWindow.postMessage({ jsonrpc: "2.0", ...o }, "*");
          if (m.method === "ui/initialize")
            send({
              id: m.id,
              result: {
                protocolVersion: m.params.protocolVersion,
                hostInfo: { name: "lab", version: "1" },
                hostCapabilities: { serverTools: {} },
                hostContext: { theme: "light", displayMode: "inline" },
              },
            });
          if (m.method === "ui/notifications/initialized")
            send({ method: "ui/notifications/tool-result", params: data });
          if (m.method === "tools/call")
            send({ id: m.id, result: m.params.name === "list_parcels" ? {isError:true,content:[]} : await window.call(m.params) });
        });
        f.srcdoc = html;
      },
      { html, data },
    );
    const frame = page.frameLocator("iframe");
    await frame.getByText("North Studio").click();
    await frame.locator("article").filter({ hasText: "North Studio" })
      .locator("li").filter({ hasText: "· ordered" }).waitFor();
    await page.screenshot({ path: "parcels.png" });
    await page.evaluate(() =>
      document.querySelector("iframe").contentWindow.postMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/host-context-changed",
          params: { theme: "dark" },
        },
        "*",
      ),
    );
    await frame.locator("html[data-theme=dark]").waitFor();
    await page.setViewportSize({ width: 375, height: 740 });
    await frame.getByText("Returns", { exact: true }).click();
    await frame.locator("article").filter({ hasText: "Birch & Co" })
      .locator("small").filter({ hasText: "· Return" }).waitFor();
    assert.equal(await frame.locator("article").count(), 1);
    await frame.getByText(/Review ·/).click();
    await frame.getByText("Example Express").waitFor();
    await page.screenshot({ path: "review.png" });
    await frame.getByText("Refresh", { exact: true }).click();
    await frame.getByText(/Could not complete/).waitFor();
    await frame.getByText(/Review ·/).click();
    await frame.getByText("Example Express").waitFor();

    await frame.getByText("Acknowledge").click();
    await frame.getByText("Nothing pending").waitFor();
    console.log("Effect UI rendered and interactions passed");
  } finally {
    await browser.close();
  }
} finally {
  try {
    await mf?.dispose();
  } finally {
    rmSync(opts.d1Persist, { recursive: true, force: true });
  }
}
