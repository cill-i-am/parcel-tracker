import test from "node:test";
import assert from "node:assert/strict";
import { session } from "./host.mjs";
import { registry } from "./app/adapters.ts";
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
    assert.match(result.value.summary, /^[^\n]+$/);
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
  assert.equal(
    (
      await run("list_parcels", {
        direction: "outbound_return",
        merchant: "flatpack demo",
      })
    ).parcels.length,
    1,
  );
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
  const { ids } = await run("scan_gmail");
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
  const { dispatch, add } = setup();
  const missing = { merchant: "Demo", event };
  assert.notEqual((await add(missing)).id, (await add(missing)).id);
  const p = await add(base);
  assert.equal((await add({ ...base, trackingId: "X" })).id, p.id);
  assert.notEqual((await add({ ...base, trackingId: "Y" })).id, p.id);
  for (const input of [base, { ...base, trackingId: "X", merchant: "Other" }])
    assert.equal((await dispatch("add_parcel", input, true)).ok, false);
});
test("invalid inputs rejected without changes and manual URL inert", async () => {
  const { add, dispatch, run } = setup();
  for (const change of [
    { carrier: "bogus" },
    { event: { ...event, status: "unknown" } },
    { event: { ...event, at: "2026-02-30T00:00:00Z" } },
    { event: { ...event, source: "carrier_fixture" } },
    { direction: "outbound_return" },
    { manualUrl: "https://127.0.0.1" },
    { manualUrl: "https://bad@dpd.invalid" },
    { manualUrl: "javascript:alert(1)" },
  ]) {
    assert.equal(
      (await dispatch("add_parcel", { ...base, ...change }, true)).ok,
      false,
    );
  }
  assert.equal((await run("list_parcels")).parcels.length, 0);
  const url = "https://tracking.example.invalid/demo";
  assert.equal((await add({ ...base, manualUrl: url })).trackingUrl, url);
});
test("new fake adapter via registry only, delivery closes inbound only, correction reopens", async () => {
  const { run, add } = setup();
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
  const a = await add({ ...base, trackingId: "FAKE1" });
  const b = await add({
    ...base,
    trackingId: "FAKE2",
    direction: "outbound_return",
    originalId: a.id,
    expectedRefund: 9,
    currency: "EUR",
  });
  await add({ ...base, trackingId: "FAKE3" });
  assert.equal(
    (await run("refresh_all_open")).results.filter((r) => r.ok).length,
    2,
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
