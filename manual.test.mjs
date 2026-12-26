import test from "node:test";
import assert from "node:assert/strict";
import { session } from "./host.mjs";
const dataset = "personal";
const event = {
  status: "ordered",
  detail: "ordered",
  source: "email_manual",
  at: "2026-03-01T12:00:00Z",
};
const order = { dataset, merchant: "Flatpack Demo", orderId: "TEST-1", event };
const day = (n) =>
  new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
function setup() {
  const dispatch = session();
  const run = async (tool, input = {}) => {
    const r = await dispatch(tool, input, true);
    assert.ok(r.ok, JSON.stringify(r));
    return r.value;
  };
  return { dispatch, run };
}
test("four personal imports are isolated from matching fixtures and replay safely", async () => {
  const { dispatch, run } = setup();
  const rows = [
    order,
    {
      ...order,
      carrier: "dpd_ie",
      trackingId: "DPD-DEMO-1",
      orderId: "TEST-2",
      event: { ...event, status: "shipped" },
    },
    {
      ...order,
      merchant: "Amazon Demo",
      orderId: "MAIL-DEMO-1",
      carrier: "amazon",
      expectedDate: day(1),
    },
    {
      ...order,
      orderId: "TEST-ORIGINAL",
      direction: "outbound_return",
      deadline: day(7),
      expectedRefund: 23.5,
      currency: "EUR",
      event: { ...event, status: "return_pending" },
    },
  ];
  assert.equal(
    (await dispatch("add_parcel", order)).error._tag,
    "HostToolApprovalRequired",
  );
  const parcels = [];
  for (const input of rows)
    parcels.push((await run("add_parcel", input)).parcel);
  for (const [i, input] of rows.entries())
    assert.deepEqual((await run("add_parcel", input)).parcel, parcels[i]);
  assert.deepEqual(
    parcels.map((p) => p.status),
    ["ordered", "shipped", "ordered", "return_pending"],
  );
  const ret = parcels[3];
  assert.equal(ret.originalOrderId, "TEST-ORIGINAL");
  assert.equal(ret.deliveredAt, null);
  assert.equal(ret.refund.landedAt, null);
  assert.equal(ret.refund.status, "expected");
  assert.equal(ret.closedAt, null);
  const before = await run("list_parcels");
  assert.equal(before.parcels.length, 4);
  await run("scan_gmail");
  await run("scan_gmail");
  await run("refresh_all_open");
  assert.equal(
    (await dispatch("refresh_parcel", { id: parcels[1].id }, true)).ok,
    false,
  );
  assert.deepEqual(await run("list_parcels"), before);
  assert.equal(
    (await run("search_parcels", { query: "MAIL-DEMO-1" })).parcels.length,
    1,
  );
  assert.equal(
    (await run("list_parcels", { dataset: "synthetic" })).parcels.length,
    1,
  );
});
test("real UTC date, normalized provenance, explicit scope and cross-dataset write guards", async () => {
  const { dispatch, run } = setup();
  const { parcel: p } = await run("add_parcel", {
    ...order,
    expectedDate: day(-1),
  });
  const id = p.id;
  assert.equal(p.status, "delayed");
  const a = await run("update_parcel", { dataset, id, expectedDate: day(0) });
  assert.equal(a.parcel.status, "ordered");
  const input = {
    dataset,
    id,
    event: {
      ...event,
      at: "2026-03-02T10:00:00Z",
      status: "shipped",
      detail: "discard-me",
    },
  };
  const b = await run("record_event", input);
  assert.deepEqual(await run("record_event", input), b);
  assert.equal(b.parcel.events[1].source, "email_manual");
  assert.equal(b.parcel.events[1].detail, "shipped");
  for (const [tool, args] of [
    ["add_parcel", { ...order, dataset: undefined }],
    ["add_parcel", { ...order, description: "reject" }],
    ["add_parcel", { ...order, expectedDate: day(4) }],
    ["add_parcel", { ...order, orderId: undefined }],
    ["record_event", { ...input, dataset: "synthetic" }],
    ["close_parcel", { dataset: "synthetic", id, reason: "test" }],
    ["update_parcel", { dataset: "synthetic", id, merchant: "test" }],
  ])
    assert.equal(
      (await dispatch(tool, JSON.parse(JSON.stringify(args)), true)).ok,
      false,
    );
  assert.deepEqual(await run("get_parcel", { id }), b);
  assert.ok(
    (await run("close_parcel", { dataset, id, reason: "Completed" })).parcel
      .closedAt,
  );
});
test("unmarked legacy probe stays synthetic even on an identical personal import", async () => {
  const { run } = setup();
  const { parcel } = await run("add_parcel", {
    ...order,
    dataset: "synthetic",
    event: { ...event, source: "manual" },
  });
  const {
    dataset: unused,
    originalOrderId,
    refund,
    status,
    overdue,
    trackingUrl,
    deliveredAt,
    ...legacy
  } = parcel;
  const dispatch = session([legacy]);
  assert.equal((await dispatch("list_parcels")).value.parcels.length, 0);
  const created = await dispatch("add_parcel", order, true);
  assert.notEqual(created.value.parcel.id, legacy.id);
  assert.deepEqual(
    (await dispatch("get_parcel", { id: legacy.id })).value.parcel,
    parcel,
  );
});
