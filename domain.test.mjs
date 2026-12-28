import assert from "node:assert/strict";
import test from "node:test";
import { registry } from "./app/adapters.ts";
import { add, record, refresh, update } from "./app/domain.ts";
import { session } from "./host.mjs";

const event = { status: "ordered", at: "2026-03-01T10:00:00Z", detail: "Demo" };
const order = { merchant: "Demo", orderId: "X", event };
const personal = { ...order, dataset: "personal" };
const refund = { ...event, status: "refund_landed", amount: 12 };
function returned() {
  const p = add([], {
    ...personal,
    direction: "outbound_return",
    currency: "EUR",
  });
  record(p, refund);
  return p;
}
function setup(p) {
  const dispatch = session([p]);
  async function run(tool, input) {
    const result = await dispatch(tool, input, true);
    assert.ok(result.ok, JSON.stringify(result));
    return result.value.parcel;
  }
  return { dispatch, run, read: () => run("get_parcel", { id: p.id }) };
}

test("4 replay ignores persisted key order and omitted optionals", async () => {
  const p = add([], order);
  const { id, source, status, at, detail } = p.events[0];
  p.events = [{ id, source, status, at, detail }];
  const { run, read } = setup(p);
  const replay = (event) =>
    run("record_event", { dataset: "synthetic", id: p.id, event });
  await replay({ ...event, detail: " Demo " });
  assert.deepEqual((await read()).events, p.events);
  const correction = { ...event, corrects: id };
  await replay(correction);
  await replay(correction);
  assert.equal((await read()).events.length, 2);
  const r = returned();
  r.events[1] = { amount: refund.amount, ...r.events[1] };
  assert.equal(record(r, refund), false);
  assert.throws(() => record(r, { ...refund, amount: 13 }), /refund/);
});

test("5 unrelated patches preserve explicit generic tracking and URL", async () => {
  const trackingId = "DPD-DEMO-1";
  const manualUrl = "https://tracking.example.invalid/demo";
  const p = add([], { ...order, trackingId, carrier: "generic", manualUrl });
  const { run, read } = setup(p);
  await run("update_parcel", {
    dataset: "synthetic",
    id: p.id,
    description: "New",
  });
  const saved = await read();
  assert.equal(saved.carrier, "generic");
  assert.equal(saved.manualUrl, manualUrl);
  assert.equal(update([p], p, { trackingId }).carrier, "dpd_ie");
  assert.equal(add([], { ...personal, trackingId }).carrier, "generic");
});

test("7 landed refunds accept only the same normalized currency", async () => {
  const p = returned();
  const { run, dispatch, read } = setup(p);
  const patch = { dataset: p.dataset, id: p.id };
  for (const currency of ["EUR", "eur", "Eur"])
    assert.equal(
      (await run("update_parcel", { ...patch, currency })).currency,
      "EUR",
    );
  const before = await read();
  for (const currency of ["USD", "EU", ""])
    assert.equal(
      (await dispatch("update_parcel", { ...patch, currency }, true)).ok,
      false,
    );
  assert.deepEqual(await read(), before);
});

function unchanged(all, action, error) {
  const before = structuredClone(all);
  const refs = all.map((p) => [p, p.events, ...p.events]);
  assert.throws(action, error);
  assert.deepEqual(all, before);
  all.forEach((p, i) =>
    [p, p.events, ...p.events].forEach((value, j) =>
      assert.equal(value, refs[i][j]),
    ),
  );
}

test("8 rejected patches preserve caller-owned state", () => {
  const all = [];
  const p = add(all, { ...order, trackingId: "A" });
  add(all, { ...order, trackingId: "B" });
  unchanged(all, () => update(all, p, { trackingId: "B" }), /Identity/);
  unchanged(
    all,
    () => update(all, p, { merchant: "Other", deadline: "bad" }),
    /date/,
  );
});

test("10 personal order enrichment retains a named carrier", async () => {
  const p = add([], { ...personal, carrier: "dpd_ie" });
  const { run, read } = setup(p);
  const input = { ...personal, trackingId: "X1234" };
  unchanged([p], () => add([p], { ...input, carrier: "generic" }), /conflict/);
  await run("add_parcel", input);
  const replay = await run("add_parcel", input);
  assert.equal(replay.id, p.id);
  const saved = await read();
  assert.equal(saved.trackingId, input.trackingId);
  assert.equal(saved.carrier, p.carrier);
  const all = [p];
  add(all, { ...input, orderId: "Y", carrier: p.carrier });
  unchanged(all, () => add(all, input), /identity/i);
});

test("11 duplicate enrichment commits only with a valid event", () => {
  const all = [];
  const p = add(all, order);
  const input = { ...order, trackingId: "DPD-DEMO-1" };
  unchanged(
    all,
    () => add(all, { ...input, event: { ...event, status: "bogus" } }),
    /Invalid event/,
  );
  assert.equal(
    add(all, { ...input, event: { ...event, status: "shipped" } }),
    p,
  );
  assert.equal(p.carrier, "dpd_ie");
  assert.equal(p.trackingId, input.trackingId);
  assert.equal(p.events.length, 2);
});

test("12 transient URL failure reports a failed refresh without committing delivery", async (t) => {
  let fail = true;
  registry.set("transient", {
    detect: () => false,
    fetchStatus: async () => ({ ...event, status: "delivered" }),
    normalize: (scan) => scan,
    url() {
      if (fail) {
        fail = false;
        throw Error("URL failed");
      }
      return "https://tracking.example.invalid/demo";
    },
  });
  t.after(() => registry.delete("transient"));
  const p = add([], { ...order, carrier: "transient", trackingId: "T" });
  const { dispatch, read } = setup(p);
  const result = await dispatch("refresh_parcel", { id: p.id }, true);
  const saved = await read();
  assert.deepEqual(saved.events, JSON.parse(JSON.stringify(p.events)));
  assert.equal(saved.closedAt, null);
  assert.equal(result.ok, true);
  assert.equal(result.value.ok, false);
  fail = true;
  const before = structuredClone(p);
  assert.equal((await refresh(p)).ok, false);
  assert.deepEqual(p, before);
  assert.equal((await refresh(p)).changed, true);
  assert.ok(p.closedAt);
});
