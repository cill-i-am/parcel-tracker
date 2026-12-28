import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";

export const name = "parcel-tracker-preview";
const pins = [
  "01982c27941e5c962e222233351dd67debc49a4cc5dd74c8abc5c1912e2f6eb3",
  "a7a8d78918b9249b1b8c5aaa42891af9f8e5ba7dba5608334ffee00067fc2873",
  "289bbc94be0aafdafb6176262c0240ea33600c049c67e1d2a1c55ce17fb01ec7",
];
export const files = readdirSync("migrations").sort();
assert.equal(files.length, pins.length, "Review and pin each new migration");
export const versions = files.map((file, i) => {
  assert.match(
    file,
    new RegExp("^" + String(i + 1).padStart(4, "0") + "(_[a-z]+)?[.]sql$"),
  );
  const sql = readFileSync("migrations/" + file, "utf8");
  const digest = createHash("sha256").update(sql).digest("hex");
  assert.equal(digest, pins[i], "Review and pin each new migration");
  return sql;
});

export const inspect = `SELECT name, sql FROM sqlite_master
 WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'
 AND name NOT GLOB '_cf_*' AND name NOT GLOB 'd1_*' ORDER BY name`;
function fingerprint(rows) {
  return JSON.stringify(
    rows.map(({ name, sql }) => [
      name,
      sql.replace(/"(?:""|[^"])*"|'(?:''|[^'])*'|[ \t\n\r\f]+/g, (token) =>
        token.startsWith('"') || token.startsWith("'") ? token : " ",
      ),
    ]),
  );
}

// Match the existing unjournaled preview to a complete schema prefix.
// Partial versions and unknown changes must stop the deployment.
export async function migrate(target, query) {
  assert.equal(target, name, "Wrong database");
  const db = new DatabaseSync(":memory:");
  const snapshot = () => fingerprint(db.prepare(inspect).all());
  const signatures = [snapshot()];
  try {
    for (const sql of versions) {
      db.exec(sql);
      signatures.push(snapshot());
    }
  } finally {
    db.close();
  }
  const read = async () => fingerprint(await query(inspect));
  const start = signatures.indexOf(await read());
  assert.ok(start >= 0, "Unknown schema, refusing migration");
  for (let i = start; i < versions.length; i++) {
    await query(versions[i]);
    assert.equal(await read(), signatures[i + 1], "Schema verification failed");
  }
  return versions.length - start;
}
