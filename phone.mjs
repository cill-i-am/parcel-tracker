import { initialLoad, project } from "./cutover.ts";
import headless from "@sparticuz/chromium";
import { Miniflare } from "miniflare";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { hashPassword } from "better-auth/crypto";
import { createHash, randomBytes } from "node:crypto";
import { decodeJwt, createLocalJWKSet, jwtVerify } from "jose";
import assert from "node:assert/strict";
import { Store } from "./store.ts";
import { add } from "./app/domain.ts";
import { chromium } from "playwright";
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
  d1Persist: mkdtempSync(tmpdir() + "/parcel-test-"),
  bindings: {
    ORIGIN: origin,
    AUTH_SECRET: rand(),
    OWNER: "home",
    CLIENT: "synthetic",
    SECRET: rand(),
    VAULT: rand(),
  },
};
let mf = new Miniflare(opts);
const req = (path, init = {}) =>
  mf.dispatchFetch(origin + path, { redirect: "manual", ...init });
try {
  let db = await mf.getD1Database("DB");
  for (const f of ["0001", "0002_auth", "0003_passkey"])
    await db.exec(
      readFileSync("migrations/" + f + ".sql", "utf8").replaceAll(/\n+/g, "\n"),
    );
  const sql = (s, ...a) =>
    db
      .prepare(s)
      .bind(...a)
      .run();
  const ts = Date.now();
  for (const id of ["preview-owner", "other", "outsider"]) {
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
      await sql(
        "INSERT INTO members VALUES(?,?,'reader')",
        id,
        id === "preview-owner" ? "home" : id,
      );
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
  const work = await mf.getWorker();
  await work.scheduled({ cron: "0 */3 * * *" });
  await work.scheduled({ cron: "0 */3 * * *" });
  const sample = await new Store({ DB: db }, "synthetic-mail-v1").load();
  assert.equal(sample.book.rows.length, 2);
  assert.equal(
    sample.book.rows.find((p) => p.merchant === "IKEA").events.length,
    3,
  );
  assert.equal(Object.keys(sample.book.state.candidates).length, 1);
  assert.equal((await new Store({ DB: db }, "home").load()).version, 0);
  console.log("Isolated two-page mailbox and cron replay passed");
  const browser = await chromium.launch(
    process.platform === "darwin"
      ? { channel: "chrome" }
      : {
          args: headless.args.filter(arg=>arg!=="--disable-web-security"),
          executablePath: await headless.executablePath(),
        },
  );
  try {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      isMobile: true,
    });
    page.setDefaultTimeout(3500);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    let fail = "",
      replayed = false;
    await page.route("**/*", async (route) => {
      const r = route.request(),
        u = new URL(r.url());
      if (u.origin !== origin) return route.abort();
      const headers = await r.allHeaders();
      const init = {
        method: r.method(),
        headers,
        body: r.postData() ?? undefined,
      };
      if (fail === "expired" && u.pathname.endsWith("verify-authentication"))
        await sql("UPDATE verification SET expiresAt=1");
      if (fail === "origin" && u.pathname.endsWith("verify-authentication"))
        headers.origin = "https://other.invalid";
      const res = await req(u.pathname + u.search, init);
      const h = Object.fromEntries(res.headers);
      const body = await res.text();
      if (u.pathname.endsWith("/oauth2/authorize") && res.status === 200) {
        const dest = new URL(JSON.parse(body).url, origin);
        assert.equal(dest.origin, origin);
        return route.fulfill({
          status: 200,
          contentType: "text/html",
          body:
            "<script>location.replace(" +
            JSON.stringify(dest.href) +
            ")</script>",
        });
      }
      if (u.pathname.includes("passkey") || res.status >= 400)
        console.log(u.pathname, res.status);
      if (u.pathname.endsWith("verify-authentication") && res.ok) {
        replayed = !(await req(u.pathname + u.search, init)).ok;
      }
      if (
        fail === "rp" &&
        u.pathname.endsWith("generate-authenticate-options")
      ) {
        const options = JSON.parse(body);
        options.rpId = "unrelated.invalid";
        return route.fulfill({
          status: 200,
          headers: h,
          body: JSON.stringify(options),
        });
      }
      await route.fulfill({ status: res.status, headers: h, body });
    });
    await page.goto(origin + "/pair");
    const click = async () => page.locator("#key").click();
    await click();
    await page.getByText(/Could not save/).waitFor();
    const id = await page.locator("code").innerText();
    await sql(
      "INSERT INTO consent VALUES(?,'home',unixepoch()+600)",
      "key:" + createHash("sha256").update(id).digest("hex"),
    );
    await click();
    await page.getByText("Verify passkey").waitFor();
    assert.equal(
      await db.prepare("SELECT count(*) FROM consent").first("count(*)"),
      0,
    );
    await click();
    await page.getByText("My parcels").waitFor();
    assert.ok(replayed);
    await page.getByText("Mail demo", { exact: true }).first().click();
    await page.getByText("IKEA").waitFor();
    await page.getByText("IKEA").click();
    assert.equal(await page.locator("li").count(), 3);
    await page.getByText(/Review ·/).click();
    await page.getByText("Example Express").waitFor();
    assert.equal(await page.getByText("Acknowledge").count(), 0);
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await page.locator("#exit").click();
    await page.getByText("Sign in with a passkey").waitFor();
    for (fail of ["rp", "origin", "expired"]) {
      await page.goto(origin);
      await click();
      await page.getByText(/Passkey unavailable/).waitFor();
    }
    fail = "";
    const q = new URLSearchParams({
      client_id: "reader",
      redirect_uri: redirect,
      scope: "parcel:read",
      response_type: "code",
      resource,
      state: rand(),
      code_challenge_method: "S256",
      code_challenge: rand(),
    });
    await page.goto(origin + "/api/auth/oauth2/authorize?" + q);
    await page.waitForURL("**/sign-in?*");
    await click();
    await page.getByText("Allow", { exact: true }).waitFor();
    assert.equal(
      await db.prepare("SELECT count(*) n FROM oauthConsent").first("n"),
      0,
    );
    const login = await req("/api/auth/sign-in/email", {
      method: "POST",
      headers: { origin, "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "preview-owner@example.invalid",
        password: pw,
      }),
    });
    assert.ok(login.ok);
    console.log(
      "Passkey, replay, invalid RP, origin, expiry, recovery, mobile, OAuth consent boundary passed",
    );
  } finally {
    await browser.close();
  }
} finally {
  await mf.dispose();
}
