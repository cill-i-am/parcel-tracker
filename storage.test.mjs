import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { initialLoad, project } from "./cutover.ts";
import { mailbox, runDemo, sandbox } from "./sandbox.ts";
import { Store, present } from "./store.ts";

const at = "2026-01-01T23:59:59.000Z";
const source = Array.from({ length: 4 }, (_, i) => ({
  dataset: "personal", id: crypto.randomUUID(), merchant: "Fixture",
  orderId: "order-" + i, trackingId: null, carrier: "generic",
  direction: i === 3 ? "outbound_return" : "inbound", originalId: null,
  expectedDate: i === 0 ? at.slice(0, 10) : null, deadline: null,
  postagePaid: null, expectedRefund: null, currency: null,
  createdAt: at, updatedAt: at, closedAt: null,
  events: [{ id: crypto.randomUUID(), at, source: "email_manual", status: "ordered" }],
}));

function destination(change) {
  let book;
  return {
    load: async () => ({ book: book ?? {}, version: book ? 1 : 0 }),
    save: async (input) => {
      book = JSON.parse(JSON.stringify(input));
      change(book.rows, input.rows);
    },
  };
}

test("17 identical cutover rows across UTC midnight", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at) });
  const store = destination((rows) => {
    Object.defineProperty(rows.at(-1), "closedAt", {
      enumerable: true,
      get() {
        t.mock.timers.tick(1000);
        return null;
      },
    });
  });
  assert.equal(await initialLoad(store, source), 4);
  assert.equal(new Date().getUTCDate(), 2);
});

for (const [name, change] of Object.entries({
  altered: ([row]) => { row.merchant = "Changed"; },
  missing: ([row]) => { delete row.dataset; },
  mutation: ([row], [input]) => { row.merchant = input.merchant = "Changed"; },
})) test("17 reject " + name, async () => {
  await assert.rejects(initialLoad(destination(change), source), /Verify destination/);
});

const get = mailbox(1000);
const url = "https://mail.example.invalid/";
const group = ["orders", "dispatch", "home", "returns", "market", "post"]
  .map((s) => "from:" + s + "@example.invalid").join(" ");
const q = "after:1 before:1000 {" + group + "}";
const list = (query, extra = "") => get(url + "?q=" + encodeURIComponent(query) + extra);
test("71 exact bounded sender query", async () => {
  for (const bad of [group, q.replace("after:1", "after:1001"),
    q.replace("{", "{-"), q.replace("}", ".extra}"),
    q.replace("}", " from:other@example.invalid}"),
    q.replace("}", " from:orders@example.invalid}"), q + " from:other@example.invalid"])
    await assert.rejects(list(bad), /Invalid scope/);
  await assert.rejects(list(q, "&q=x"), /Invalid scope/);
});
test("72 only the advertised cursor advances the page", async () => {
  const page = await list(q);
  assert.equal(page.nextPageToken, "older");
  assert.equal(page.messages.length, 4);
  assert.equal((await list(q, "&pageToken=older")).messages.length, 3);
  for (const token of ["", "wrong", "older&pageToken=older"])
    await assert.rejects(list(q, "&pageToken=" + token));
});
test("73 canonical fixture IDs", async () => {
  for (const id of ["demo", "xxxx0", "demo00", "demo7", "demo+1", "demo1e0"])
    await assert.rejects(get(url + id));
  assert.equal((await get(url + "demo0")).id, "demo0");
});

function database(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync("migrations/0001.sql", "utf8"));
  const DB = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        bind: (...args) => ({
          first: async () => stmt.get(...args),
          raw: async () => stmt.all(...args).map(Object.values),
          run: async () => ({ meta: stmt.run(...args) }),
        }),
      };
    },
  };
  return { db, DB };
}
const failure = { _tag: "StorageFailure" };
const parcel = project(source)[0];
const original = JSON.stringify(parcel);
for (const body of ["{", '{"rows":{}}', '{"rows":[' + original + ',]}',
  '{"rows":[' + original.slice(0, -1) + ',"id":"different"}]}',
  ...[null, "bad", 1, [], {}, { ...parcel, events: [] }].map((item) =>
    JSON.stringify({ rows: [item] }))]) {
  test("76 damaged timeline " + body.slice(0, 20), async (t) => {
    const { db, DB } = database(t);
    db.prepare("INSERT INTO ledger VALUES (?,1,?)").run("bad", body);
    await assert.rejects(new Store({ DB }, "bad").parcel(parcel.id), failure);
    assert.equal(await new Store({ DB }, "absent").parcel(parcel.id), undefined);
  });
}

test("77 absent tenant, valid ledger, tenant isolation and demo replay", async (t) => {
  const env = database(t);
  const home = new Store(env, "home");
  assert.equal((await home.load()).version, 0);
  await runDemo(env, 100000);
  await runDemo(env, 100000);
  const { book } = await new Store(env, sandbox).load();
  assert.equal(book.rows.length, 2);
  assert.equal(book.rows.find((p) => p.merchant === "IKEA").events.length, 3);
  assert.equal(Object.keys(book.state.candidates).length, 1);
  assert.equal((await home.load()).version, 0);
  assert.equal(await home.parcel(book.rows[0].id), undefined);
  assert.equal(await initialLoad(home, source), 4);
  assert.deepEqual(await home.parcel(parcel.id), present((await home.load()).book).parcels[0]);
});

const valid = { rows: [parcel], state: { seen: {}, review: {} }, dismissed: [], outbox: [] };
for (const cursor of [
  { through: 99999.5 }, { end: 99999.5 },
  { through: 100000, end: 1 },
  { through: 100000, end: 78400 },
  { end: 100001 },
  { through: 121600 },
]) test("77 reject invalid window " + JSON.stringify(cursor) + " before freezing", async (t) => {
  const { db, DB } = database(t);
  const store = new Store({ DB }, "home");
  const body = JSON.stringify({ ...valid, state: { ...valid.state, ...cursor } });
  db.prepare("INSERT INTO ledger VALUES ('home',1,?)").run(body);
  const rules = new Map([["orders@example.invalid", "IKEA"]]);
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(store.reconcile(get, rules, 100000), failure);
    const row = db.prepare("SELECT body, version FROM ledger").get();
    assert.deepEqual({ ...row }, { body, version: 1 });
  }
});

for (const [name, value] of Object.entries({
  truncated: "{", empty: {}, rows: { rows: {} }, event: { rows: [{ ...parcel, events: [{}] }] },
  state: { state: {} }, seen: { state: { ...valid.state, seen: { k: false } } },
  review: { state: { ...valid.state, review: { k: {} } } },
  candidates: { state: { ...valid.state, candidates: { k: { name: "x", source: "unknown" } } } },
  cursor: { state: { ...valid.state, end: "x" } },
  dismissed: { dismissed: [1] }, outbox: { outbox: [{}] },
})) test("77 reject damaged " + name + " without writes", async (t) => {
  const { db, DB } = database(t);
  const store = new Store({ DB }, "home");
  const body = typeof value === "string" ? value : JSON.stringify(name === "empty" ? {} : { ...valid, ...value });
  db.prepare("INSERT INTO ledger VALUES ('home',1,?)").run(body);
  await assert.rejects(store.load(), failure);
  await assert.rejects(store.reconcile(get, new Map()), failure);
  if (typeof value !== "string") await assert.rejects(store.save(JSON.parse(body), 1), failure);
  assert.deepEqual({ ...db.prepare("SELECT body, version FROM ledger").get() }, { body, version: 1 });
});
