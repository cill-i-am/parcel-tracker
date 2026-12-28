import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { migrate, name } from "./schema.mjs";

export async function deploy(stage, env, source, request = fetch) {
  const {
    CLOUDFLARE_API_TOKEN: token,
    CLOUDFLARE_ACCOUNT_ID: account,
    PREVIEW_D1_ID: db,
    PREVIEW_ORIGIN: origin,
    GITHUB_SHA: sha,
  } = env;
  assert.ok(
    stage === "preview" &&
      env.GITHUB_REPOSITORY === "cill-i-am/parcel-tracker" &&
      env.GITHUB_REF === "refs/heads/main" &&
      env.GITHUB_EVENT_NAME === "push",
    "Invalid preview context",
  );
  assert.ok(
    token &&
      /^[a-f0-9]{32}$/.test(account) &&
      /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(db),
  );
  assert.ok(
    /^https:\/\/parcel-tracker-preview\.[a-z0-9-]+\.workers\.dev$/.test(origin),
  );
  assert.match(sha, /^[a-f0-9]{40}$/);
  const api = async (path, method = "GET", body) => {
    const headers = { Authorization: "Bearer " + token };
    if (typeof body === "string") headers["Content-Type"] = "application/json";
    const response = await request(
      "https://api.cloudflare.com/client/v4/accounts/" + account + path,
      { method, headers, body, redirect: "error" },
    );
    assert.ok(response.ok, "Preview API failed: " + response.status);
    const json = await response.json();
    assert.ok(json.success, "Preview API rejected operation");
    return json.result;
  };
  const worker = "/workers/scripts/" + name;
  const database = "/d1/database/" + db;
  const schedules = worker + "/schedules";
  const cron = "0 */3 * * *";
  const checkSchedule = async () => {
    const { schedules: crons } = await api(schedules);
    assert.ok(
      Array.isArray(crons) && crons.length === 1 && crons[0]?.cron === cron,
      "Invalid preview schedule",
    );
  };
  const checkBindings = async () => {
    const { bindings } = await api(worker + "/settings");
    assert.deepEqual(bindings.map((b) => b.name).sort(), [
      "AUTH_SECRET",
      "DB",
      "ORIGIN",
      "REVISION",
    ]);
    const binding = (key) => bindings.find((b) => b.name === key);
    assert.ok(
      binding("DB").id === db &&
        binding("DB").type === "d1" &&
        binding("ORIGIN").text === origin &&
        binding("AUTH_SECRET").type === "secret_text",
      "Invalid preview bindings",
    );
    return binding("REVISION").text;
  };
  await checkBindings();
  await checkSchedule();
  const info = await api(database);
  assert.ok(info.uuid === db && info.name === name);
  await migrate(info.name, async (sql) => {
    const result = await api(
      database + "/query",
      "POST",
      JSON.stringify({ sql }),
    );
    assert.ok(
      result.length && result.every((row) => row.success),
      "Preview D1 query failed",
    );
    return result[0].results;
  });
  const form = new FormData();
  const metadata = {
    main_module: "worker.js",
    compatibility_date: "2026-05-01",
    compatibility_flags: ["nodejs_compat"],
    observability: { enabled: false },
    keep_bindings: ["secret_text"],
    bindings: [
      { name: "DB", type: "d1", id: db },
      { name: "ORIGIN", type: "plain_text", text: origin },
      { name: "REVISION", type: "plain_text", text: sha },
    ],
  };
  form.append(
    "metadata",
    new Blob([JSON.stringify(metadata)], { type: "application/json" }),
  );
  form.append(
    "worker.js",
    new Blob([source], { type: "application/javascript+module" }),
    "worker.js",
  );
  const result = await api(worker, "PUT", form);
  assert.equal(await checkBindings(), sha);
  await checkSchedule();
  const versions = (await api(worker + "/deployments")).deployments[0].versions;
  assert.ok(
    versions.length === 1 &&
      versions[0].percentage === 100 &&
      versions[0].version_id.replaceAll("-", "") ===
        result.deployment_id.replaceAll("-", ""),
    "Unexpected preview deployment",
  );
  assert.equal(
    (await request(origin + "/mcp", { method: "POST", redirect: "error" }))
      .status,
    401,
  );
  console.log("Verified preview", sha, versions[0].version_id);
}

export async function main() {
  assert.equal(
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    process.env.GITHUB_SHA,
  );
  await withPreviewStage((stage) =>
    deploy(stage, process.env, readFileSync("dist/worker.js")),
  );
}

export async function withPreviewStage(run) {
  const { default: alchemy } = await import("alchemy");
  const { FileSystemStateStore } = await import("alchemy/state");
  // No resource adoption. Reconstruct state from the existing preview on each run.
  const app = await alchemy("parcel-tracker", {
    stage: "preview",
    phase: "up",
    noTrack: true,
    stateStore: (s) => new FileSystemStateStore(s),
  });
  try {
    await run(app.stage);
  } finally {
    await app.finalize();
  }
}
