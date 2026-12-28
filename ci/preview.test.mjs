import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { deploy, withPreviewStage } from "./preview.mjs";
import { inspect, name } from "./schema.mjs";
const env = {
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  CLOUDFLARE_API_TOKEN: "fixture",
  PREVIEW_D1_ID: "00000000-0000-0000-0000-000000000000",
  PREVIEW_ORIGIN: "https://parcel-tracker-preview.fixture.workers.dev",
  GITHUB_SHA: "b".repeat(40),
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: "cill-i-am/parcel-tracker",
};
const api =
  "https://api.cloudflare.com/client/v4/accounts/" + env.CLOUDFLARE_ACCOUNT_ID;
const worker = api + "/workers/scripts/" + name;
const database = api + "/d1/database/" + env.PREVIEW_D1_ID;
const mcp = env.PREVIEW_ORIGIN + "/mcp";
const schedules = [{ cron: "0 */3 * * *" }];
const source = Buffer.from("export default {};\n");

function mock(mode) {
  const db = new DatabaseSync(":memory:");
  const writes = [];
  const calls = [];
  let current =
    {
      empty: [],
      cron: [{}],
      incorrect: [{ cron: "0 * * * *" }],
      duplicate: [...schedules, ...schedules],
    }[mode] ?? schedules;
  async function request(url, init) {
    calls.push(init.method + " " + url);
    if (init.method === "PUT") writes.push(url);
    const respond = (result) => Response.json({ success: true, result });
    if (url === mcp) {
      assert.deepEqual(init, { method: "POST", redirect: "error" });
      return new Response(null, { status: mode === "public" ? 200 : 401 });
    }
    assert.ok(url.startsWith(api + "/"));
    if (url === worker + "/settings")
      return respond({
        bindings: [
          {
            name: "DB",
            type: "d1",
            id: mode === "wrong" ? "wrong" : env.PREVIEW_D1_ID,
          },
          { name: "AUTH_SECRET", type: "secret_text" },
          { name: "ORIGIN", text: env.PREVIEW_ORIGIN },
          {
            name: "REVISION",
            text: writes.includes(worker) ? env.GITHUB_SHA : "previous",
          },
        ],
      });
    if (url === worker + "/schedules") {
      assert.equal(init.method, "GET");
      if (mode === "disappearing" && writes.includes(worker)) current = [];
      return respond({ schedules: current });
    }
    if (url === worker + "/deployments") {
      const version_id = mode === "mismatch" ? "other" : "abc";
      return respond({
        deployments: [{ versions: [{ version_id, percentage: 100 }] }],
      });
    }
    if (url === database) return respond({ uuid: env.PREVIEW_D1_ID, name });
    if (url === database + "/query") {
      const { sql } = JSON.parse(init.body);
      if (sql === inspect)
        return respond([{ success: true, results: db.prepare(sql).all() }]);
      if (mode === "error") return respond([{ success: false }]);
      db.exec(sql);
      return respond([{ success: true }]);
    }
    assert.ok(url === worker && init.method === "PUT");
    const metadata = JSON.parse(await init.body.get("metadata").text());
    assert.deepEqual(metadata.keep_bindings, ["secret_text"]);
    assert.equal(
      metadata.bindings.find((b) => b.name === "REVISION").text,
      env.GITHUB_SHA,
    );
    const script = init.body.get("worker.js");
    assert.equal(script.type, "application/javascript+module");
    assert.deepEqual(Buffer.from(await script.arrayBuffer()), source);
    return respond({ deployment_id: "abc" });
  }
  return { request, writes, calls };
}

test("preview publishes one verified version", async () => {
  const { request, writes, calls } = mock("exact");
  await withPreviewStage((stage) => deploy(stage, env, source, request));
  assert.deepEqual(writes, [worker]);
  assert.deepEqual(calls.slice(-5), [
    "PUT " + worker,
    "GET " + worker + "/settings",
    "GET " + worker + "/schedules",
    "GET " + worker + "/deployments",
    "POST " + mcp,
  ]);
});

const scheduleRead = "GET " + worker + "/schedules";
for (const [mode, reason, last] of [
  ["wrong", /Invalid preview bindings/, "GET " + worker + "/settings"],
  ["empty", /Invalid preview schedule/, scheduleRead],
  ["cron", /Invalid preview schedule/, scheduleRead],
  ["incorrect", /Invalid preview schedule/, scheduleRead],
  ["duplicate", /Invalid preview schedule/, scheduleRead],
  ["error", /Preview D1 query failed/, "POST " + database + "/query"],
  ["production", /Invalid preview context/, undefined],
])
  test("stop before upload: " + mode, async () => {
    const { request, writes, calls } = mock(mode);
    await assert.rejects(
      deploy(mode === "production" ? mode : "preview", env, source, request),
      reason,
    );
    assert.equal(calls.at(-1), last);
    assert.deepEqual(writes, []);
  });

for (const [mode, reason, last] of [
  ["disappearing", /Invalid preview schedule/, scheduleRead],
  [
    "mismatch",
    /Unexpected preview deployment/,
    "GET " + worker + "/deployments",
  ],
  ["public", /200 !== 401/, "POST " + mcp],
])
  test("reject after upload: " + mode, async () => {
    const { request, writes, calls } = mock(mode);
    await assert.rejects(deploy("preview", env, source, request), reason);
    assert.deepEqual(writes, [worker]);
    assert.equal(calls.at(-1), last);
  });

test("malformed PUT still counts as an attempt", async () => {
  const { request, writes } = mock("wrong");
  await assert.rejects(
    request(worker, { method: "PUT", body: new FormData() }),
    TypeError,
  );
  assert.deepEqual(writes, [worker]);
});
