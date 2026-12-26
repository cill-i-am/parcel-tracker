import { DatabaseSync } from "node:sqlite";
import { identity } from "./identity.ts";
import { getMigrations } from "better-auth/db/migration";
import { writeFileSync } from "node:fs";
const db = new DatabaseSync(":memory:");
const auth = identity({
  ORIGIN: "https://example.invalid",
  DB: db,
  AUTH_SECRET: crypto.randomUUID(),
});
const migration = await getMigrations(auth.options);
writeFileSync("migrations/0002_auth.sql", await migration.compileMigrations());
