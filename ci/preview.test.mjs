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
function mock(mode) {
  const db = new DatabaseSync(":memory:");
  const writes = [];
  async function request(url, init) {
    const respond = (result) => Response.json({ success: true, result });
    if (url === env.PREVIEW_ORIGIN + "/mcp") {
      assert.ok(!init.headers);
      return new Response(null, { status: 401 });
    }
    assert.ok(
      url.startsWith(
        "https://api.cloudflare.com/client/v4/accounts/" +
          env.CLOUDFLARE_ACCOUNT_ID +
          "/",
      ),
    );
    if (url.endsWith("/settings"))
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
            text: writes.length ? env.GITHUB_SHA : "previous",
          },
        ],
      });
    if (url.endsWith("/schedules"))
      return respond({ schedules: mode === "cron" ? [{}] : [] });
    if (url.endsWith("/deployments"))
      return respond({
        deployments: [{ versions: [{ version_id: "abc", percentage: 100 }] }],
      });
    if (url.endsWith("/" + env.PREVIEW_D1_ID))
      return respond({ uuid: env.PREVIEW_D1_ID, name });
    if (url.endsWith("/query")) {
      const { sql } = JSON.parse(init.body);
      if (sql === inspect)
        return respond([{ success: true, results: db.prepare(sql).all() }]);
      if (mode === "error") return respond([{ success: false }]);
      db.exec(sql);
      return respond([{ success: true }]);
    }
    assert.ok(
      url.endsWith("/workers/scripts/" + name) && init.method === "PUT",
    );
    const metadata = JSON.parse(await init.body.get("metadata").text());
    assert.deepEqual(metadata.keep_bindings, ["secret_text"]);
    assert.equal(
      metadata.bindings.find((b) => b.name === "REVISION").text,
      env.GITHUB_SHA,
    );
    writes.push(url);
    return respond({ deployment_id: "abc" });
  }
  return { request, writes };
}
test("preview publishes one verified version", async () => {
  const { request, writes } = mock();
  await withPreviewStage((stage) => deploy(stage, env, "demo", request));
  assert.equal(writes.length, 1);
});
for (const mode of ["wrong", "cron", "error", "production"])
  test("stop before upload: " + mode, async () => {
    const { request, writes } = mock(mode);
    await assert.rejects(
      deploy(mode === "production" ? mode : "preview", env, "demo", request),
    );
    assert.equal(writes.length, 0);
  });
