import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { page } from "./identity.ts";
import { keys } from "./keys.ts";
import { runDemo, sandbox } from "./sandbox.ts";
import { Store } from "./store.ts";

const resource = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./dist/resource.ts")
      return {
        shortCircuit: true,
        url: 'data:text/javascript,export const html="<div id=app></div>"',
      };
    return next(specifier, context);
  },
});
const { web } = await import("./web.ts").finally(() => resource.deregister());

const env = {
  ORIGIN: "https://fixture.invalid",
  DB: {
    prepare: () => ({
      bind: (id) => ({ first: () => id === "member" && { tenant: "home" } }),
    }),
  },
};

async function scripts(response) {
  const html = await response.text();
  return [...html.matchAll(/<script[^>]*>(.*?)<\/script>/gs)].map((m) => m[1]);
}

for (const [path, submitter] of [
  ["/sign-in", ""],
  ["/consent", ""],
  ["/consent", "no"],
]) {
  test(
    path + (submitter ? " deny" : "") + " handles errors and retries",
    async () => {
      const output = { textContent: "" };
      const form = [{ value: "test@example.invalid" }, { value: "test" }];
      form.nextElementSibling = output;
      const elements = { key: { dataset: {} }, result: {}, p: {}, form };
      const location = { search: "?client_id=reader" };
      const context = {
        document: {
          querySelector: (q) =>
            q === "output"
              ? path === "/sign-in"
                ? elements.result
                : output
              : elements[q],
          getElementById: (id) => elements[id],
        },
        URLSearchParams,
        location,
        fetch: async () => Response.error(),
      };
      for (const script of await scripts(page(path)))
        runInNewContext(script, context);
      if (path === "/sign-in") {
        await elements.key.onclick();
        assert.match(elements.result.textContent, /Passkey unavailable/);
      }
      const previous = elements.result.textContent;
      const submit = () =>
        form.onsubmit({ preventDefault() {}, submitter: { value: submitter } });
      const unavailable = new Response("<html>", { status: 503 });
      for (const failure of [
        () => Response.json({}, { status: path === "/sign-in" ? 401 : 403 }),
        () => Promise.reject(Error("offline")),
        () => unavailable,
        () => new Response("broken"),
      ]) {
        output.textContent = "";
        context.fetch = failure;
        await submit();
        assert.equal(elements.result.textContent, previous);
        assert.match(output.textContent, /try again/i);
        assert.equal(location.href, undefined);
      }
      assert.equal(unavailable.bodyUsed, false);
      context.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        if (path === "/consent")
          assert.deepEqual(body, {
            accept: submitter !== "no",
            oauth_query: "client_id=reader",
          });
        else assert.equal(body.email, form[0].value);
        return Response.json({ url: "/callback" });
      };
      await submit();
      assert.equal(
        location.href,
        path === "/sign-in"
          ? "/api/auth/oauth2/authorize?client_id=reader"
          : "/callback",
      );
      if (path === "/sign-in") {
        location.search = "";
        await submit();
        assert.equal(location.href, "/");
      }
    },
  );
}

for (const age of [NaN, -3600000, 0, 1000, 600000, 600001]) {
  test("registration session age " + age, async (t) => {
    const now = Date.now();
    t.mock.method(Date, "now", () => now);
    const user = { id: "member" };
    const session = { user, session: { createdAt: new Date(now - age) } };
    const verify = keys(env).options.registration.afterVerification;
    const result = verify({ ctx: { context: { session } }, user });
    if (age >= 0 && age <= 600000) await result;
    else await assert.rejects(result, /Fresh sign-in/);
  });
}

test("pairing and signed-in enrollment offer registration, approval works once", async () => {
  const approvals = new Set();
  const fixture = {
    ...env,
    AUTH_SECRET: "fixture",
    DB: {
      prepare: (sql) => ({
        bind: (nonce) => ({
          first: () =>
            sql.startsWith("DELETE")
              ? approvals.delete(nonce)
              : approvals.has(nonce),
        }),
      }),
    },
  };
  const pair = await web(fixture, "/pair");
  const html = await pair.text();
  for (const body of [html, await (await web(env, "/", "member")).text()])
    assert.match(
      body,
      /<button type="button" id="key" data-add="yes">Add passkey<\/button><output id="result" role="status">/,
    );
  const ctx = {
    headers: new Headers({
      cookie: pair.headers.get("set-cookie").split(";")[0],
    }),
    context: {},
  };
  const { resolveUser, afterVerification } = keys(fixture).options.registration;
  await assert.rejects(resolveUser({ ctx }), /device approval/);
  const id = html.match(/<code>([a-f0-9]{32})<\/code>/)[1];
  approvals.add("key:" + createHash("sha256").update(id).digest("hex"));
  const user = await resolveUser({ ctx });
  assert.equal(user.id, "preview-owner");
  await afterVerification({ ctx, user });
  await assert.rejects(afterVerification({ ctx, user }), /device approval/);
});

test("sign-out reports abort and 503, then redirects on success", async () => {
  const html = await web(env, "/", "member");
  const script = (await scripts(html.clone())).find((s) =>
    s.includes("sign-out"),
  );
  const elements = { exit: {}, "exit-status": {} };
  const location = { replace: (url) => (location.href = url) };
  const context = {
    location,
    window: { addEventListener() {} },
    document: { getElementById: (id) => elements[id] },
  };
  runInNewContext(script, context);
  for (const fetch of [
    () => Promise.reject(new DOMException("abort", "AbortError")),
    () => new Response(null, { status: 503 }),
  ]) {
    elements["exit-status"].textContent = "";
    context.fetch = fetch;
    await elements.exit.onclick();
    assert.match(elements["exit-status"].textContent, /try again/i);
    assert.equal(location.href, undefined);
  }
  assert.match(await html.text(), /<output id="exit-status" role="status">/);
  context.fetch = () => Response.json({});
  await elements.exit.onclick();
  assert.equal(location.href, "/");
});

function ledger(t) {
  const rows = new Map();
  const load = t.mock.method(Store.prototype, "load", async function () {
    return structuredClone(
      rows.get(this.tenant) ?? {
        version: 0,
        book: {
          rows: [],
          state: { seen: {}, review: {}, candidates: {} },
          dismissed: [],
          outbox: [],
        },
      },
    );
  });
  const save = t.mock.method(
    Store.prototype,
    "save",
    async function (book, version) {
      if ((rows.get(this.tenant)?.version ?? 0) !== version)
        throw Error("conflict");
      rows.set(this.tenant, {
        version: version + 1,
        book: structuredClone(book),
      });
      return version + 1;
    },
  );
  return { rows, load, save };
}
const mail = async () => (await web(env, "/data/mail", "member")).json();
test("cold and warm demo, personal isolation and unauthorized access", async (t) => {
  const { load } = ledger(t);
  assert.equal((await web(env, "/data/mail")).status, 401);
  assert.equal(load.mock.callCount(), 0);
  const cold = await mail();
  assert.equal(cold.parcels.length, 2);
  assert.deepEqual(
    (await (await web(env, "/data", "member")).json()).parcels,
    [],
  );
  const reads = load.mock.callCount();
  assert.deepEqual(await mail(), cold);
  assert.equal(load.mock.callCount() - reads, 1);
});
test("failed final save retries the frozen window and survives cron replay", async (t) => {
  const { rows, save } = ledger(t);
  save.mock.mockImplementationOnce(async () => {
    throw Error("final save");
  }, 1);
  await assert.rejects(mail(), /final save/);
  const frozen = rows.get(sandbox).book.state.end;
  assert.ok(frozen);
  const now = (frozen + 60) * 1000;
  t.mock.method(Date, "now", () => now);
  const board = await mail();
  assert.equal(board.through, frozen);
  assert.equal(
    board.parcels.find((p) => p.merchant === "IKEA").events.length,
    3,
  );
  await runDemo(env);
  assert.deepEqual((await mail()).parcels, board.parcels);
});
test("concurrent cold requests and cron converge without duplicate events", async (t) => {
  ledger(t);
  const results = await Promise.allSettled([mail(), mail(), runDemo(env)]);
  for (const r of results)
    if (r.status === "rejected") assert.match(r.reason.message, /conflict/);
  const board = await mail();
  assert.equal(board.parcels.length, 2);
  assert.equal(
    board.parcels.find((p) => p.merchant === "IKEA").events.length,
    3,
  );
});
