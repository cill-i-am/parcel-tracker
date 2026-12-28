import test from "node:test";
import assert from "node:assert/strict";
import { session } from "./host.mjs";
import { build } from "./app/index.ts";
import { add as seed } from "./app/domain.ts";
import { detect, registry } from "./app/adapters.ts";
const event = {
  status: "ordered",
  at: "2026-03-01T10:00:00Z",
  detail: "Demo purchase",
};
const base = { merchant: "Flatpack Demo", orderId: "DEMO-1", event };
const shipped = { ...event, status: "shipped", at: "2026-03-02T10:00:00Z" };
function setup() {
  const raw = session();
  const dispatch = (name, input = {}, approved) =>
    raw(
      name,
      [
        "list_parcels",
        "search_parcels",
        "add_parcel",
        "update_parcel",
        "close_parcel",
        "record_event",
      ].includes(name)
        ? { dataset: "synthetic", ...input }
        : input,
      approved,
    );
  async function run(tool, input = {}) {
    const result = await dispatch(tool, input, true);
    assert.equal(result.ok, true, JSON.stringify(result));
    const { summary, parcel, parcels, results, addedEvents } = result.value;
    assert.equal(typeof summary, "string");
    assert.match(summary, /^[^\r\n]+$/);
    assert.ok(summary.trim());
    if (parcel) {
      const suffix = parcel.closedAt ? " (closed)" : "";
      assert.equal(summary, parcel.merchant + " • " + parcel.status + suffix);
    }
    if (parcels) assert.equal(summary, parcels.length + " matching parcels");
    if (tool === "scan_gmail")
      assert.equal(summary, addedEvents + " synthetic events added");
    if (results) {
      const successes = results.filter((r) => r.ok).length;
      assert.equal(summary, `${successes} of ${results.length} refreshed`);
    }
    const scans = tool === "refresh_parcel" ? [result.value] : results;
    for (const r of scans ?? []) {
      const p = (await run("get_parcel", { id: r.id })).parcel;
      assert.equal(r.status, p.status);
      if (r.ok) assert.equal(r.summary, r.changed ? "Scan added" : "No change");
      else if (p.closedAt) assert.equal(r.summary, "Already closed");
      else if (!p.trackingId) assert.equal(r.summary, "No tracking ID");
      else assert.equal(r.summary, "No valid synthetic carrier scan");
    }
    return result.value;
  }
  const add = async (input) => (await run("add_parcel", input)).parcel;
  return { dispatch, run, add };
}
test("inspect twelve tools and require exact approval for all eight writes", async () => {
  const { dispatch } = setup();
  const tools = (await dispatch()).value.tools;
  assert.equal(tools.length, 12);
  const writes = {
    sync_parcel_mail: {},
    add_parcel: base,
    record_event: { id: "a", event },
    update_parcel: { id: "a" },
    refresh_parcel: { id: "a" },
    refresh_all_open: {},
    scan_gmail: {},
    close_parcel: { id: "a", reason: "demo" },
  };
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    [
      ...Object.keys(writes),
      "get_parcel",
      "list_parcels",
      "parcel_mail_status",
      "search_parcels",
    ].sort(),
  );
  for (const [name, input] of Object.entries(writes)) {
    assert.equal(
      (await dispatch(name, input)).error._tag,
      "HostToolApprovalRequired",
    );
  }
  assert.equal(
    (
      await dispatch(
        "scan_gmail",
        { sinceDays: 2 },
        { tool: "scan_gmail", input: { sinceDays: 1 } },
      )
    ).error._tag,
    "HostInputInvalid",
  );
  assert.deepEqual((await dispatch("list_parcels")).value.parcels, []);
  assert.equal(
    (await dispatch("scan_gmail", { sinceDays: "x" }, true)).error._tag,
    "HostInputInvalid",
  );
  assert.ok(!JSON.stringify(tools).match(/password|credential|apiKey/i));
});
test("mismatched approvals reject valid writes before side effects", async () => {
  const a = seed([], { ...base, trackingId: "DPD-DEMO-1" });
  const b = seed([], { ...base, orderId: "DEMO-2" });
  let started = false;
  const call = mailSession([a, b], () => {
    started = true;
  });
  const dataset = "synthetic";
  const list = async () =>
    (await call("list_parcels", { dataset, status: "all" })).value.parcels;
  const before = await list();
  const id = a.id;
  for (const [tool, input, patch, approvedTool = tool] of [
    ["add_parcel", { ...base, dataset, orderId: "NEW" }, { orderId: "OTHER" }],
    ["record_event", { dataset, id, event: shipped }, { id: b.id }],
    [
      "update_parcel",
      { dataset, id, description: "New" },
      { description: "Old" },
    ],
    ["close_parcel", { dataset, id, reason: "Done" }, { reason: "Other" }],
    ["refresh_parcel", { id }, { id: b.id }],
    ["refresh_all_open", {}, {}, "sync_parcel_mail"],
    ["sync_parcel_mail", {}, {}, "refresh_all_open"],
  ]) {
    const approval = {
      tool: approvedTool,
      input: { ...input, ...patch },
    };
    assert.equal(
      (await call(tool, input, approval)).error._tag,
      "HostInputInvalid",
      tool,
    );
    assert.equal(started, false);
    assert.deepEqual(await list(), before);
  }
});
test("four open parcels, mixed refresh, refund and explicit close", async () => {
  const { run, add } = setup();
  const a = await add(base);
  assert.equal(a.trackingId, null);
  const b = await add({
    ...base,
    orderId: "DEMO-2",
    event: shipped,
    trackingId: "dpd-demo-1",
  });
  const c = await add({
    merchant: "Amazon Demo",
    carrier: "amazon",
    expectedDate: "2099-01-03",
    event,
  });
  const d = await add({
    ...base,
    direction: "outbound_return",
    originalId: a.id,
    deadline: "2099-02-01",
    postagePaid: 3,
    expectedRefund: 24.5,
    currency: "EUR",
    event: { ...event, detail: "Awaiting confirmation" },
  });
  assert.deepEqual(
    (await run("list_parcels")).parcels.map((p) => p.status).sort(),
    ["ordered", "ordered", "ordered", "shipped"],
  );
  assert.equal(c.expectedDate, "2099-01-03");
  assert.equal(d.refund.status, "expected");
  const returns = async (merchant) =>
    (await run("list_parcels", { direction: "outbound_return", merchant }))
      .parcels;
  assert.deepEqual(
    (await returns("flatpack demo")).map((p) => p.id),
    [d.id],
  );
  assert.deepEqual(await returns("Amazon Demo"), []);
  const results = (await run("refresh_all_open")).results;
  assert.equal(results.filter((r) => !r.ok).length, 3);
  assert.equal(results.find((r) => r.id === b.id).status, "out_for_delivery");
  assert.equal((await run("refresh_parcel", { id: b.id })).changed, false);
  const id = d.id;
  const refunded = (
    await run("record_event", {
      id,
      event: {
        status: "refund_landed",
        amount: 24.5,
        at: "2026-03-08T12:00:00Z",
        detail: "Demo credit",
      },
    })
  ).parcel;
  assert.equal(refunded.refund.landedAt, "2026-03-08T12:00:00.000Z");
  assert.equal(refunded.refund.amount, 24.5);
  assert.equal(refunded.closedAt, null);
  await run("close_parcel", { id, reason: "Refund confirmed" });
  assert.equal((await run("list_parcels")).parcels.length, 3);
  assert.equal(
    (await run("search_parcels", { query: id })).parcels[0].reason,
    "Refund confirmed",
  );
});
test("mailbox lookback and replay, overdue and out of order", async () => {
  const { run } = setup();
  assert.equal((await run("scan_gmail", { sinceDays: 1 })).addedEvents, 1);
  const { ids, addedEvents } = await run("scan_gmail");
  assert.equal(addedEvents, 1);
  assert.equal((await setup().run("scan_gmail")).addedEvents, 2);
  assert.equal((await run("scan_gmail")).addedEvents, 0);
  const p = (await run("get_parcel", { id: ids[0] })).parcel;
  assert.equal(p.events.length, 2);
  assert.equal(p.status, "delayed");
  assert.equal((await run("list_parcels")).parcels.length, 1);
});
test("forwarded history, duplicate, correction and patch", async () => {
  const { run, add } = setup();
  const { id } = await add({ ...base, event: shipped });
  await add(base);
  await add(base);
  const p = (await run("get_parcel", { id })).parcel;
  assert.equal(p.events.length, 2);
  assert.equal(p.status, "shipped");
  const fixed = (
    await run("record_event", {
      id,
      event: {
        ...shipped,
        source: "forward",
        status: "exception",
        corrects: p.events[0].id,
      },
    })
  ).parcel;
  assert.equal(fixed.status, "exception");
  assert.equal(fixed.events.length, 3);
  assert.equal(
    (await run("update_parcel", { id, description: "Demo boxes" })).parcel
      .description,
    "Demo boxes",
  );
});
test("null identities, split shipments and collisions", async () => {
  const { dispatch, add, run } = setup();
  const missing = { merchant: "Demo", event };
  assert.notEqual((await add(missing)).id, (await add(missing)).id);
  const p = await add(base);
  assert.equal((await add({ ...base, trackingId: "X" })).id, p.id);
  assert.notEqual((await add({ ...base, trackingId: "Y" })).id, p.id);
  const before = await run("list_parcels", { status: "all" });
  for (const input of [base, { ...base, trackingId: "X", merchant: "Other" }]) {
    assertFailure(
      await dispatch("add_parcel", input, true),
      "Ambiguous identity",
    );
    assert.deepEqual(await run("list_parcels", { status: "all" }), before);
  }
});
function assertFailure(result, message) {
  assert.equal(result.ok, false);
  assert.equal(result.error._tag, "HostOperationFailed");
  assert.equal(result.error.message, message);
}
test("invalid inputs rejected without changes and manual URL inert", async () => {
  const { add, dispatch, run } = setup();
  for (const [change, message] of [
    [{ carrier: "bogus" }, "Unknown carrier"],
    [{ event: { ...event, status: "unknown" } }, "Invalid event"],
    [{ event: { ...event, at: "2026-02-30T00:00:00Z" } }, "Invalid date"],
    [{ event: { ...event, source: "carrier_fixture" } }, "Reserved source"],
    [{ direction: "outbound_return" }, "Unknown parcel"],
    [{ manualUrl: "https://127.0.0.1" }, "Untrusted manual URL"],
    [{ manualUrl: "https://bad@dpd.invalid" }, "Untrusted manual URL"],
    [{ manualUrl: "javascript:alert(1)" }, "Untrusted manual URL"],
  ]) {
    assertFailure(
      await dispatch("add_parcel", { ...base, ...change }, true),
      message,
    );
    assert.equal(
      (await run("list_parcels", { status: "all" })).parcels.length,
      0,
    );
  }
  const url = "https://tracking.example.invalid/demo";
  assert.equal((await add({ ...base, manualUrl: url })).trackingUrl, url);
});
test("new fake adapter via registry only, delivery closes inbound only, correction reopens", async (t) => {
  const { run, add } = setup();
  const previous = registry.get("fake");
  const detection = detect("FAKE1");
  t.after(() => {
    if (previous) registry.set("fake", previous);
    else registry.delete("fake");
    assert.equal(detect("FAKE1"), detection);
  });
  registry.set("fake", {
    detect: (id) => id.startsWith("FAKE"),
    async fetchStatus(id) {
      return id;
    },
    normalize: (id) => ({
      status: id === "FAKE3" ? "garbage" : "delivered",
      at: "2026-03-03T11:00:00Z",
      detail: "Demo delivery",
    }),
  });
  assert.equal(detect("FAKE1"), "fake");
  const a = await add({ ...base, trackingId: "FAKE1" });
  const b = await add({
    ...base,
    trackingId: "FAKE2",
    direction: "outbound_return",
    originalId: a.id,
    expectedRefund: 9,
    currency: "EUR",
  });
  const c = await add({ ...base, trackingId: "FAKE3" });
  const { results } = await run("refresh_all_open");
  assert.equal(results.filter((r) => r.ok).length, 2);
  assert.deepEqual(
    results.map(({ id, ok }) => [id, ok]).sort(),
    [
      [a.id, true],
      [b.id, true],
      [c.id, false],
    ].sort(),
  );
  assert.deepEqual(
    (await run("get_parcel", { id: c.id })).parcel.events,
    c.events,
  );
  const p = (await run("get_parcel", { id: a.id })).parcel;
  assert.ok(p.closedAt);
  const returned = (await run("get_parcel", { id: b.id })).parcel;
  assert.equal(returned.closedAt, null);
  assert.equal(returned.refund.status, "expected");
  assert.equal(returned.status, "delivered");
  assert.equal(
    (
      await run("record_event", {
        id: a.id,
        event: { ...shipped, corrects: p.events[1].id },
      })
    ).parcel.closedAt,
    null,
  );
});
test("tied milestones and later stale scans preserve delivery until corrected", async () => {
  const { run, add } = setup();
  const { id } = await add({
    ...base,
    event: { ...event, status: "delivered" },
  });
  await add(base);
  const p = await add({ ...base, event: shipped });
  assert.equal(p.status, "delivered");
  assert.equal(p.closedAt, null);
  assert.equal(
    (await run("list_parcels", { status: "delivered" })).parcels[0].id,
    id,
  );
});
test("conflicting metadata update is atomic and failed refunds leave history intact", async () => {
  const { dispatch, add, run } = setup();
  const { id } = await add({ ...base, trackingId: "DEMO-A" });
  await add({ ...base, trackingId: "DEMO-B" });
  assert.equal(
    (
      await dispatch(
        "update_parcel",
        { id, trackingId: "DEMO-B", merchant: "Changed" },
        true,
      )
    ).ok,
    false,
  );
  assert.equal(
    (
      await dispatch(
        "record_event",
        { id, event: { ...event, status: "refund_landed", amount: 15 } },
        true,
      )
    ).ok,
    false,
  );
  const p = (await run("get_parcel", { id })).parcel;
  assert.equal(p.events.length, 1);
  assert.equal(p.merchant, base.merchant);
  assert.equal(p.trackingId, "DEMO-A");
});

function mailSession(rows, before, during) {
  const rules = new Map([["demo@example.invalid", "IKEA"]]);
  return session(
    rows,
    build(rules, ({ sql }) => {
      before?.(sql);
      return async () => {
        during?.(sql);
        return { messages: [] };
      };
    }),
  );
}

test("approved updates preserve unrelated noncanonical parcel bodies", async () => {
  const a = seed([], base);
  const b = seed([], { ...base, orderId: "DEMO-2" });
  const pretty = (p) => JSON.stringify(p, null, 2);
  let stored;
  const call = mailSession([a, b], (sql) => {
    if (stored === undefined) {
      for (const p of [a, b])
        sql.exec("UPDATE parcels SET body=? WHERE id=?", pretty(p), p.id);
      stored = null;
    } else {
      stored = sql.exec("SELECT body FROM parcels WHERE id=?", b.id).one().body;
    }
  });
  assert.ok((await call("sync_parcel_mail", {}, true)).ok);
  const input = { dataset: "synthetic", id: a.id, description: "Updated" };
  const result = await call("update_parcel", input, true);
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(
    (await call("get_parcel", { id: a.id })).value.parcel.description,
    "Updated",
  );
  assert.ok((await call("sync_parcel_mail", {}, true)).ok);
  assert.equal(stored, pretty(b));
});

for (const change of ["update", "reformat", "insert", "checkpoint"]) {
  test(
    "sync rejects concurrent " + change + " and retains retry window",
    async () => {
      const a = seed([], base);
      const b = seed([], { ...base, orderId: "DEMO-2" });
      let pending;
      const call = mailSession([a], undefined, (sql) => {
        pending = JSON.parse(
          sql.exec("SELECT state FROM parcel_sync").one().state,
        );
        if (change === "update")
          sql.exec(
            "UPDATE parcels SET body=?",
            JSON.stringify({ ...a, description: "Other" }),
          );
        else if (change === "reformat")
          sql.exec("UPDATE parcels SET body=?", JSON.stringify(a, null, 2));
        else if (change === "insert")
          sql.exec("INSERT INTO parcels VALUES(?,?)", b.id, JSON.stringify(b));
        else
          sql.exec(
            "UPDATE parcel_sync SET state=?",
            JSON.stringify({ ...pending, end: 123 }),
          );
      });
      const result = await call("sync_parcel_mail", {}, true);
      assertFailure(result, "Parcel sync incomplete. Retry the saved window.");
      const status = (await call("parcel_mail_status")).value;
      assert.equal(status.through, null);
      assert.equal(
        status.retryEnd,
        change === "checkpoint" ? 123 : pending.end,
      );
      const rows = (
        await call("list_parcels", { dataset: "synthetic", status: "all" })
      ).value.parcels;
      assert.equal(rows.length, change === "insert" ? 2 : 1);
      if (change === "update") assert.equal(rows[0].description, "Other");
    },
  );
}

test("SQL reports affected rows for checkpoint, ignored insert, delete and read", async () => {
  const counts = [];
  let retry = false;
  const call = mailSession(
    [seed([], base), seed([], base)],
    (sql) => {
      if (!retry) return;
      for (const q of [
        "UPDATE parcel_sync SET state=state WHERE id=1",
        "INSERT OR IGNORE INTO parcel_sync SELECT * FROM parcel_sync",
        "DELETE FROM parcels",
        "SELECT state FROM parcel_sync",
      ])
        counts.push(sql.exec(q).rowsWritten);
    },
    () => {
      if (!retry) throw Error("Page unavailable");
    },
  );
  assert.equal((await call("sync_parcel_mail", {}, true)).ok, false);
  retry = true;
  assert.ok((await call("sync_parcel_mail", {}, true)).ok);
  assert.deepEqual(counts, [1, 0, 2, 0]);
});
