import { session } from "./host.mjs";
import { build } from "./app/index.ts";
import { verified } from "./app/mail.ts";
import test from "node:test";
import assert from "node:assert/strict";
const brands = [
  "IKEA",
  "Harry Corry",
  "Amazon",
  "Scatter Box",
  "DPD",
  "An Post",
];
const rules = new Map(
  brands.map((b, i) => ["test" + i + "@example.invalid", b]),
);
const order = "Order #DEMO-100";
const track = "Tracking: TEST12345";
const now = Date.now() - 300000;
function message(id, brand, title, body = order, time = now) {
  return {
    id,
    internalDate: String(time),
    labelIds: [],
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: "Demo <test" + brand + "@example.invalid>" },
        {
          name: "Authentication-Results",
          value: "mx.google.com; dmarc=pass header.from=example.invalid",
        },
        { name: "Subject", value: title },
      ],
      body: { data: Buffer.from(body).toString("base64url") },
    },
  };
}
function mock() {
  const box = new Map(),
    queries = [];
  let fail = false;
  const call = session(
    [],
    build(rules, () => async (url) => {
      const u = new URL(url);
      assert.equal(u.host, "mail.example.invalid");
      if (u.pathname.endsWith("/messages")) {
        const q = u.searchParams.get("q");
        assert.match(q, /^after:\d+ before:\d+ /);
        assert.doesNotMatch(q, /inbox|unread/i);
        queries.push(q);
        const page = Number(u.searchParams.get("pageToken") || 0);
        if (page && fail) throw Error("page failure");
        const ids = [...box.keys()].reverse();
        return {
          messages: ids.slice(page, page + 1).map((id) => ({ id })),
          nextPageToken: page + 1 < ids.length ? String(page + 1) : undefined,
        };
      }
      return box.get(u.pathname.split("/").at(-1));
    }),
  );
  const run = async (name = "sync_parcel_mail", args = {}) => {
    const result = await call(name, args, true);
    assert.ok(result.ok, JSON.stringify(result));
    return result.value;
  };
  const rows = async () =>
    (await run("list_parcels", { status: "all" })).parcels;
  return {
    run,
    call,
    rows,
    queries,
    put: (...msgs) => msgs.forEach((m) => box.set(m.id, m)),
    fail: (b) => (fail = b),
  };
}
const manual = {
  dataset: "personal",
  merchant: "IKEA",
  orderId: "DEMO-100",
  event: {
    source: "email_manual",
    status: "ordered",
    detail: "ordered",
    at: new Date(now - 3600000).toISOString(),
  },
};
test("three hour schedule declared and missing link fails closed", async () => {
  const call = session();
  const tool = (await call()).value.tools.find(
    (t) => t.name === "sync_parcel_mail",
  );
  assert.equal(tool.schedules[0].timing.milliseconds, 10800000);
  assert.equal((await call("sync_parcel_mail", {}, true)).ok, false);
  assert.equal(verified.size, 0);
});
test("fixed retry, archived read order, tracking dispatch, DPD Ireland delivery and replay", async () => {
  const { run, call, rows, queries, put, fail } = mock();
  put(
    message("msg1", 0, "Order confirmed"),
    message(
      "msg2",
      0,
      "Your order has been dispatched",
      order + "\n" + track,
      now + 1000,
    ),
  );
  fail(true);
  assert.equal((await call("sync_parcel_mail", {}, true)).ok, false);
  const checkpoint = await run("parcel_mail_status");
  assert.equal(checkpoint.through, null);
  assert.ok(checkpoint.retryEnd);
  assert.equal((await rows()).length, 0);
  fail(false);
  assert.equal((await run()).through, checkpoint.retryEnd);
  assert.equal(queries[0], queries[2]);
  put(message("msg3", 4, "Delivery confirmation", track, now + 2000));
  assert.equal((await run()).processed, 1);
  assert.equal((await run()).processed, 0);
  const [p] = await rows();
  assert.equal(p.carrier, "dpd_ie");
  assert.equal(p.status, "delivered");
  assert.deepEqual(
    p.events.map((e) => e.status),
    ["ordered", "shipped", "delivered"],
  );
});
test("manual seed plus overlapping IDs, normalized event repeats, stale order and legacy isolation", async () => {
  const { run, rows, put } = mock();
  await run("add_parcel", manual);
  await run("add_parcel", {
    ...manual,
    dataset: "synthetic",
    event: { ...manual.event, source: "manual" },
  });
  put(
    message("a", 0, "Order confirmation"),
    message("b", 0, "Dispatch confirmation"),
    message("c", 0, "Dispatch confirmation", order, now + 2000),
  );
  await run();
  put(message("d", 0, "Order confirmation", order, now + 3000));
  await run();
  const [p] = await rows();
  assert.equal(p.events.length, 2);
  assert.equal(p.status, "shipped");
  assert.equal(
    (await run("list_parcels", { dataset: "synthetic" })).parcels[0].events
      .length,
    1,
  );
});
test("return receipt and confirmed matching refund only, no automatic closure", async () => {
  const { run, rows, put } = mock();
  await run("add_parcel", {
    ...manual,
    direction: "outbound_return",
    currency: "EUR",
    expectedRefund: 12,
    event: { ...manual.event, status: "return_pending" },
  });
  put(
    message("a", 0, "Return received"),
    message("b", 0, "Refund credited", order + "\nRefund amount: EUR 13.00"),
  );
  assert.equal((await run()).flagged, 1);
  assert.equal((await rows())[0].refund.landedAt, null);
  put(
    message(
      "c",
      0,
      "Refund credited",
      order + "\nRefund amount: EUR 12.00",
      now + 1000,
    ),
  );
  await run();
  await run();
  const [p] = await rows();
  assert.equal(p.refund.amount, 12);
  assert.equal(p.events.length, 3);
  assert.equal(p.closedAt, null);
});
test("ambiguous order and return, unsupported sender, failed authentication, missing evidence", async () => {
  const { run, rows, put } = mock();
  await run("add_parcel", manual);
  await run("add_parcel", {
    ...manual,
    direction: "outbound_return",
    event: { ...manual.event, status: "return_pending" },
  });
  const fake = message("x", 0, "Order confirmed");
  fake.payload.headers[1].value =
    "mx.google.com; dmarc=fail header.from=example.invalid";
  put(
    fake,
    message("z", 9, "Order confirmed"),
    message("b", 0, "Dispatch confirmation"),
    message("c", 3, "Order confirmation", ""),
    message("d", 2, "Not delivered"),
  );
  assert.equal((await run()).flagged, 5);
  assert.equal((await run()).processed, 0);
  assert.equal((await rows()).length, 2);
  const s = await run("parcel_mail_status");
  assert.equal(s.review.length, 5);
  assert.doesNotMatch(JSON.stringify(s), /DEMO|example.invalid/);
});
test("Harry Corry, Amazon, Scatter Box, An Post and stale higher timestamp", async () => {
  const { run, rows, put } = mock();
  put(
    message("x", 1, "Dispatch confirmation", order + "\n" + track),
    message("y", 2, "Order confirmation"),
    message("z", 3, "Order confirmed"),
  );
  await run();
  put(
    message("a", 1, "Order confirmation", order, now + 1000),
    message("b", 5, "Out for delivery", track, now + 2000),
  );
  assert.equal((await run()).flagged, 1);
  const result = await rows();
  assert.equal(result.length, 3);
  assert.equal(
    result.find((p) => p.carrier === "an_post").status,
    "out_for_delivery",
  );
});
test("fixed epoch window rejects adjacent messages and unseen events are retried", async () => {
  const { put, run, rows } = mock();
  put(
    message("old", 0, "Order confirmed", order, Date.now() - 11 * 3600000),
    message("future", 0, "Order confirmed", order, Date.now() + 3600000),
  );
  assert.equal((await run()).processed, 0);
  assert.equal((await rows()).length, 0);
});
