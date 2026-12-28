import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { migrate, versions, name, inspect } from "./schema.mjs";
function fixture() {
  const db = new DatabaseSync(":memory:");
  return {
    db,
    query: async (sql) =>
      sql === inspect ? db.prepare(sql).all() : db.exec(sql),
  };
}
test("clean and replay", async () => {
  const { query } = fixture();
  assert.equal(await migrate(name, query), 3);
  assert.equal(await migrate(name, query), 0);
});
test("upgrade preserves rows", async () => {
  const { db, query } = fixture();
  db.exec(versions[0] + "INSERT INTO ledger VALUES ('fixture',1,'{}')");
  assert.equal(await migrate(name, query), 2);
  const rows = db.prepare("SELECT tenant, version, body FROM ledger");
  rows.setReturnArrays(true);
  assert.deepEqual(rows.all(), [["fixture", 1, "{}"]]);
});
test("wrong target never touches D1", async () => {
  let calls = 0;
  await assert.rejects(
    migrate("other", () => calls++),
    /Wrong database/,
  );
  assert.equal(calls, 0);
});
test("failure stops and replay resumes from complete prefix", async () => {
  const { query } = fixture();
  await assert.rejects(
    migrate(name, (sql) => {
      if (sql === versions[1]) throw Error("offline");
      return query(sql);
    }),
    /offline/,
  );
  assert.equal(await migrate(name, query), 2);
});
test("partial schema blocks deploy", async () => {
  const { db, query } = fixture();
  db.exec(versions[0].split(";")[0]);
  await assert.rejects(migrate(name, query), /Unknown schema/);
});

test("reject a non-breaking space inside a SQLite identifier", async () => {
  const { db, query } = fixture();
  db.exec(versions[0].replace("tenant TEXT", "tenant\u00a0TEXT"));
  assert.equal(
    db.prepare("PRAGMA table_info(ledger)").get().name,
    "tenant\u00a0TEXT",
  );
  const calls = [];
  await assert.rejects(
    migrate(name, (sql) => {
      calls.push(sql);
      return query(sql);
    }),
    /Unknown schema/,
  );
  assert.deepEqual(calls, [inspect]);
});

for (const mode of ["missing", "empty", "extra", "changed"])
  test("reject migration files before D1: " + mode, async (t) => {
    const list = fs.readdirSync;
    const read = fs.readFileSync;
    const files = list("migrations").sort();
    t.mock.method(fs, "readdirSync", (path, ...args) => {
      if (path !== "migrations") return list(path, ...args);
      if (mode === "empty") return [];
      if (mode === "missing") return files.slice(0, -1);
      if (mode === "extra") return [...files, "0004.sql"];
      return files;
    });
    t.mock.method(fs, "readFileSync", (path, ...args) =>
      path === "migrations/0004.sql" ||
      (mode === "changed" && path === "migrations/" + files[0])
        ? "SELECT 1;"
        : read(path, ...args),
    );
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const { db, query } = fixture();
    db.exec(versions[0] + versions[1]);
    const d1 = t.mock.fn(query);
    await assert.rejects(async () => {
      const schema = await import("./schema.mjs?" + mode);
      await schema.migrate(name, d1);
    }, /Review and pin each new migration/);
    assert.equal(d1.mock.callCount(), 0);
  });

test("accept SQLite whitespace between tokens", async () => {
  const { db, query } = fixture();
  db.exec(versions[0].replace("tenant TEXT", "tenant\n  TEXT"));
  assert.equal(await migrate(name, query), 2);
});
