import assert from "node:assert/strict";
import test from "node:test";
import { dirname, join } from "node:path";
import ts from "typescript";
import { adapter, detect, registry } from "./app/adapters.ts";
import { add, refresh } from "./app/domain.ts";
import { readFileSync, readdirSync } from "node:fs";
function denyNetwork(t) {
  const network = t.mock.method(globalThis, "fetch", () => {
    throw Error("Network denied");
  });
  t.after(() => assert.equal(network.mock.callCount(), 0));
}
test("invalid DPD payload and offline carriers", async (t) => {
  denyNetwork(t);
  assert.throws(() =>
    adapter("dpd_ie").normalize({ latestScan: { code: "BAD" } }),
  );
  const dpd = adapter("dpd_ie");
  const latestScan = { timestamp: "2026-03-03T08:30:00Z", depot: "Demo depot" };
  assert.throws(
    () => dpd.normalize({ latestScan: { ...latestScan, code: "BAD" } }),
    { message: "Invalid DPD scan" },
  );
  assert.equal(detect("AP-DEMO-1"), "an_post");
  for (const name of ["amazon", "generic", "an_post"])
    await assert.rejects(adapter(name).fetchStatus("DEMO"));
});
test("adapter dispatch stays offline even when refresh catches errors", async (t) => {
  denyNetwork(t);
  for (const carrier of registry.keys()) {
    const parcel = add([], {
      merchant: "Demo",
      carrier,
      trackingId: carrier === "dpd_ie" ? "DPD-DEMO-1" : "DEMO",
      event: { status: "ordered", at: "2026-03-01T10:00:00Z", detail: "Demo" },
    });
    const result = await refresh(parcel);
    assert.equal(result.ok, carrier === "dpd_ie", carrier);
  }
});
function checkRequest(access) {
  const call = access.parent;
  assert.ok(ts.isPropertyAccessExpression(access) && access.getText() === "ctx.fetch");
  assert.ok(ts.isCallExpression(call) && call.expression === access);
  const options = call.arguments[1];
  assert.ok(options && ts.isObjectLiteralExpression(options));
  const values = new Map();
  for (const prop of options.properties) {
    assert.ok(ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name));
    values.set(prop.name.text, prop.initializer.getText());
  }
  assert.equal(values.get("method"), '"GET"');
  assert.equal(values.get("redirect"), '"error"');
}
function checkSource(file, source) {
  const entry = file === "index.ts";
  if (!entry)
    assert.doesNotMatch(
      source,
      /\bfetch\s*\(|process\.env|\baccounts\b|\bAuthorization\b|\bBearer\b|node:/,
    );
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  let calls = 0;
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier?.text;
      if (specifier !== undefined) {
        const local = join(dirname(file), specifier);
        const framework = ["apps", "apps/operations/approval"].includes(specifier);
        assert.ok(
          (entry && framework) ||
            (file === "mail.ts" && node.getText() === 'import { Predicate } from "effect";') ||
            (/^\.{1,2}\//.test(specifier) &&
              !local.startsWith("..") &&
              local.endsWith(".ts")),
          file + " imports " + specifier,
        );
      }
    }
    assert.ok(!ts.isImportEqualsDeclaration(node));
    assert.notEqual(node.kind, ts.SyntaxKind.ImportKeyword);
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
      assert.notEqual(node.text, "require");
      if (node.text === "fetch") {
        assert.ok(entry, file);
        checkRequest(node.parent);
        calls++;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.equal(calls, entry ? 1 : 0);
}
test("network confined to Gmail GET in entrypoint", () => {
  for (const file of readdirSync("app", { recursive: true }))
    if (file.endsWith(".ts")) checkSource(file, readFileSync("app/" + file, "utf8"));
});
test("nested helpers cannot alias or import network access", () => {
  for (const source of [
    "const send = globalThis.fetch; send(url);",
    "const { fetch: send } = globalThis; send(url);",
    'import { request as send } from "undici"; send(url);',
    'const client = await import("axios"); client.get(url);',
  ])
    assert.throws(
      () => checkSource("nested/index.ts", source),
      assert.AssertionError,
      source,
    );
});
test("unrelated options cannot mask a changed mailbox request", () => {
  const options = '{ method: "GET", redirect: "error" }';
  for (const changed of [
    options.replace("GET", "POST"),
    options.replace("error", "follow"),
  ]) {
    const source = `const other = ${options}; ctx.fetch(url, ${changed});`;
    assert.throws(() => checkSource("index.ts", source), assert.AssertionError);
  }
});
test("mailbox restricted to read-only scope, single GET and fixed Gmail origin", () => {
  const entry = readFileSync("app/index.ts", "utf8");
  const mail = readFileSync("app/mail.ts", "utf8");
  assert.deepEqual(entry.match(/https:\/\/scope.example.invalid\/auth\/[^"]+/g), [
    "https://scope.example.invalid/auth/gmail.readonly",
  ]);
  assert.deepEqual(mail.match(/https:\/\/[^"]+/g), [
    "https://mail.example.invalid/gmail/v1/users/me/messages",
  ]);
});
