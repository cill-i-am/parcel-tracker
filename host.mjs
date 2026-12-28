import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { hostContext, createAppHandler } from "apps/host";
import app from "./app/index.ts";
export function session(legacy = [], definition = app) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("app/migrations/0001_parcels.sql", "utf8"));
  db.exec(readFileSync("app/migrations/0002_mail.sql", "utf8"));
  for (const row of legacy)
    db.prepare("INSERT INTO parcels(id,body) VALUES(?,?)").run(
      row.id,
      JSON.stringify(row),
    );
  const changes = db.prepare("SELECT total_changes() AS count");
  const storage = {
    sql: {
      exec(q, ...args) {
        const s = db.prepare(q);
        const before = changes.get().count;
        const rows = s.all(...args);
        return {
          columnNames: s.columns().map((c) => c.name),
          rowsRead: rows.length,
          rowsWritten: changes.get().count - before,
          toArray: () => rows,
        };
      },
    },
    transactionSync(fn) {
      db.exec("BEGIN");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  const handle = createAppHandler(definition);
  return async function dispatch(tool, input = {}, approved = false) {
    const body = tool
      ? { operation: "call", tool, input }
      : { operation: "inspect" };
    const req = new Request("https://fixture.invalid", {
      method: "POST",
      body: JSON.stringify(body),
    });
    return (
      await handle(req, {
        ...hostContext(
          { app: {}, user: { mailbox: [] } },
          approved === true ? { tool, input } : approved || undefined,
        ),
        storage,
        files: ["0002_mail.sql", "0001_parcels.sql"].map((name) => ({
          path: "migrations/" + name,
          content: readFileSync("app/migrations/" + name, "utf8"),
        })),
      })
    ).json();
  };
}
