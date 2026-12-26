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
  assert.equal(await migrate(name, query), 2);
  assert.equal(await migrate(name, query), 0);
});
test("upgrade preserves rows", async () => {
  const { db, query } = fixture();
  db.exec(versions[0] + "INSERT INTO ledger VALUES ('fixture',1,'{}')");
  assert.equal(await migrate(name, query), 1);
  assert.equal(db.prepare("SELECT count(*) n FROM ledger").get().n, 1);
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
  assert.equal(await migrate(name, query), 1);
});
test("partial schema blocks deploy", async () => {
  const { db, query } = fixture();
  db.exec(versions[0].split(";")[0]);
  await assert.rejects(migrate(name, query), /Unknown schema/);
});
