import assert from "node:assert/strict";
import test from "node:test";
import { adapter, detect } from "./app/adapters.ts";
import { readFileSync, readdirSync } from "node:fs";
test("invalid DPD payload and offline carriers", async () => {
  assert.throws(() =>
    adapter("dpd_ie").normalize({ latestScan: { code: "BAD" } }),
  );
  assert.equal(detect("AP-DEMO-1"), "an_post");
  for (const name of ["amazon", "generic", "an_post"])
    await assert.rejects(adapter(name).fetchStatus("DEMO"));
});
test("network confined to Gmail GET in entrypoint", () => {
  for (const file of readdirSync("app").filter(
    (f) => f.endsWith(".ts") && f !== "index.ts",
  ))
    assert.doesNotMatch(
      readFileSync("app/" + file, "utf8"),
      /\bfetch\s*\(|process\.env|\baccounts\b|\bAuthorization\b|\bBearer\b|node:/,
    );
});
test("mailbox restricted to read-only scope, single GET and fixed Gmail origin", () => {
  const entry = readFileSync("app/index.ts", "utf8");
  const mail = readFileSync("app/mail.ts", "utf8");
  assert.equal(entry.match(/ctx\.fetch\(/g)?.length, 1);
  assert.match(entry, /method:\s*"GET"/);
  assert.match(entry, /redirect:\s*"error"/);
  assert.deepEqual(entry.match(/https:\/\/scope.example.invalid\/auth\/[^"]+/g), [
    "https://scope.example.invalid/auth/gmail.readonly",
  ]);
  assert.deepEqual(mail.match(/https:\/\/[^"]+/g), [
    "https://mail.example.invalid/gmail/v1/users/me/messages",
  ]);
});
