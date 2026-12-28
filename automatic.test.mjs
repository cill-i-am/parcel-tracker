import { session } from "./host.mjs";
import { build } from "./app/index.ts";
import { add, close, record } from "./app/domain.ts";
import { Store } from "./store.ts";
import { empty, verified } from "./app/mail.ts";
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
  const result = await call("sync_parcel_mail", {}, true);
  assert.equal(result.ok, false);
  assert.equal(result.error.message, "Link exactly one personal read-only Gmail account");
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
  const before = await rows();
  const cases = [
    [fake, "unverified_sender"],
    [message("z", 9, "Order confirmed"), "unverified_sender"],
    [message("b", 0, "Dispatch confirmation"), "ambiguous_match"],
    [message("c", 3, "Order confirmation", ""), "missing_identity"],
    [message("d", 2, "Not delivered"), "uncertain_status"],
  ];
  let flagged = 0;
  for (const [mail, reason] of cases) {
    put(mail);
    const result = await run();
    assert.equal(result.processed, 1);
    assert.equal(result.flagged, 1);
    flagged += result.flagged;
    assert.equal((await run("parcel_mail_status")).review.at(-1).reason, reason);
    assert.deepEqual(await rows(), before);
  }
  assert.equal(flagged, 5);
  assert.equal((await run()).processed, 0);
  assert.equal((await rows()).length, 2);
  assert.deepEqual(await rows(), before);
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
test("fixed epoch window rejects adjacent messages and unseen events are retried", async (t) => {
  const end = 1740000000000;
  const start = end - 9 * 3600000;
  t.mock.timers.enable({ apis: ["Date"], now: end });
  const distant = mock();
  distant.put(
    message("old", 0, "Order confirmed", order, Date.now() - 11 * 3600000),
    message("future", 0, "Order confirmed", order, Date.now() + 3600000),
  );
  assert.equal((await distant.run()).processed, 0);
  assert.equal((await distant.rows()).length, 0);
  const { put, run, rows } = mock();
  put(
    message("before", 0, "Order confirmed", "Order #DEMO-099", start - 1),
    message("start", 0, "Order confirmed", order, start),
    message("last", 0, "Order confirmed", "Order #DEMO-101", end - 1),
    message("end", 0, "Order confirmed", "Order #DEMO-102", end),
  );
  const orders = async () => (await rows()).map((p) => p.orderId).sort();
  assert.equal((await run()).processed, 2);
  assert.deepEqual(await orders(), ["DEMO-100", "DEMO-101"]);
  t.mock.timers.tick(1000);
  assert.equal((await run()).processed, 1);
  assert.deepEqual(await orders(), ["DEMO-100", "DEMO-101", "DEMO-102"]);
  assert.equal((await run()).processed, 0);
});

function part(body, disposition = "inline") {
  return {
    mimeType: "text/plain",
    headers: [{ name: "cOnTeNt-DisPosition", value: disposition }],
    body: { data: Buffer.from(body).toString("base64url") },
  };
}
function multipart(...parts) {
  const m = message("parts", 0, "Order confirmed");
  m.payload = { headers: m.payload.headers, mimeType: "multipart/mixed", parts };
  return m;
}
test("unnamed attachment cannot supply an order", async () => {
  const { put, run, rows } = mock();
  put(multipart(part(order, "attachment")));
  assert.equal((await run()).flagged, 1);
  assert.equal((await run("parcel_mail_status")).review[0].reason, "missing_identity");
  assert.deepEqual(await rows(), []);
});
test("inline identity survives named, mixed-case and nested attachments", async () => {
  const { put, run, rows } = mock();
  const other = "Order #DEMO-200";
  put(multipart(
    part(order),
    { ...part(other), filename: "note.txt" },
    part(other, "attachment (document); filename=note.txt"),
    part(other, " AtTaChMeNt ; filename=note.txt"),
    { ...multipart(part(other)).payload, headers: part("", "attachment").headers },
    part(other.padEnd(75001), "attachment"),
  ));
  assert.equal((await run()).flagged, 0);
  assert.deepEqual((await rows()).map((p) => p.orderId), ["DEMO-100"]);
});
for (const nested of [false, true]) {
  test("oversized inline conflict blocks subject identity, nested=" + nested, async () => {
    const { put, run, rows } = mock();
    const body = "Order #DEMO-200".padEnd(75001);
    const m = nested ? multipart(multipart(part(body)).payload) : message("big", 0, "", body);
    m.payload.headers[2].value = "Order confirmed " + order;
    put(m);
    assert.equal((await run()).flagged, 1);
    assert.deepEqual(await rows(), []);
    assert.equal((await run()).processed, 0);
  });
}
test("100000 encoded characters are still readable", async () => {
  const { put, run, rows } = mock();
  const m = message("limit", 0, "Order confirmed", order.padEnd(75000));
  assert.equal(m.payload.body.data.length, 100000);
  put(m);
  assert.equal((await run()).flagged, 0);
  assert.equal((await rows())[0].orderId, "DEMO-100");
});

const end = Math.floor(now / 1000) + 60;
function ledger(t, rows = []) {
  const store = new Store({}, "fixture");
  let book = { rows, state: empty(), outbox: [], dismissed: [] };
  t.mock.method(store, "load", async () => ({ book: structuredClone(book), version: 0 }));
  t.mock.method(store, "save", async (next, version) => {
    book = structuredClone(next);
    return version + 1;
  });
  return {
    read: () => book,
    sync: (get, time = end) => store.reconcile(get, rules, time),
  };
}
function single(m) {
  return async (url) => new URL(url).pathname.endsWith("/messages")
    ? { messages: [{ id: m.id }] }
    : m;
}
for (const word of ["canceled", "cancelled", "unsuccessful"]) {
  test("delivery confirmation " + word + " cannot deliver or notify", async (t) => {
    const rows = [];
    add(rows, manual);
    const { read, sync } = ledger(t, rows);
    const get = single(message("negative", 0, "Delivery confirmation " + word));
    assert.equal((await sync(get)).flagged, 1);
    assert.equal(Object.values(read().state.review)[0].reason, "uncertain_status");
    assert.deepEqual(read().rows, rows);
    assert.deepEqual(read().outbox, []);
    assert.equal((await sync(get)).processed, 0);
  });
}
test("only merchant orders and shipments create unmatched parcels", async () => {
  for (const title of [
    "Order confirmed", "Dispatch confirmation", "Out for delivery",
    "Delivery confirmation", "Return requested", "Return received", "Refund credited",
  ]) {
    for (const brand of [0, 4]) {
      const { put, run, rows } = mock();
      put(message("x", brand, title, order + "\n" + track));
      const creates = !brand && ["Order confirmed", "Dispatch confirmation"].includes(title);
      assert.equal((await run()).flagged, creates ? 0 : 1, title);
      assert.equal((await rows()).length, creates ? 1 : 0, title);
    }
  }
});
for (const suffix of [".50", ",50", "EUR", "0", " EUR 15.00", "\nRefund amount: EUR 13.00.50"]) {
  test("incomplete refund token 12.00" + suffix + " cannot record payment", async () => {
    const { run, put, rows } = mock();
    await run("add_parcel", {
      ...manual, direction: "outbound_return", currency: "EUR", expectedRefund: 12,
      event: { ...manual.event, status: "return_pending" },
    });
    const before = await rows();
    put(message("refund", 0, "Refund credited", order + "\nRefund amount: EUR 12.00" + suffix));
    assert.equal((await run()).flagged, 1);
    assert.equal((await run("parcel_mail_status")).review[0].reason, "check_refund");
    assert.deepEqual(await rows(), before);
  });
}
test("same-status dispatch enriches generic carrier once without an event", async () => {
  const { put, run, rows } = mock();
  put(message("merchant", 0, "Dispatch confirmation", order + "\n" + track));
  await run();
  const [before] = await rows();
  assert.equal(before.carrier, "generic");
  put(message("dpd", 4, "Dispatch confirmation", track));
  assert.equal((await run()).flagged, 0);
  const [after] = await rows();
  assert.equal(after.carrier, "dpd_ie");
  assert.deepEqual(after.events, before.events);
  assert.equal((await run()).processed, 0);
  assert.deepEqual(await rows(), [after]);
  put(message("conflict", 5, "Dispatch confirmation", track));
  assert.equal((await run()).flagged, 1);
  assert.deepEqual(await rows(), [after]);
});
for (const kind of ["closed", "ambiguous"]) {
  test(kind + " shipment cannot be enriched", async (t) => {
    const rows = [];
    const seed = { ...manual, trackingId: "TEST12345", event: { ...manual.event, status: "shipped" } };
    const p = add(rows, seed);
    if (kind === "closed") close(p, "Done");
    else add(rows, { ...seed, carrier: "an_post", orderId: "DEMO-200" });
    const { sync, read } = ledger(t, rows);
    assert.equal((await sync(single(message("dpd", 4, "Dispatch confirmation", track)))).flagged, 1);
    assert.deepEqual(read().rows, rows);
    assert.equal(Object.values(read().state.review)[0].reason,
      kind === "closed" ? "identity_conflict" : "ambiguous_match");
  });
}

async function verifyRetry(t, get, error) {
  const { read, sync } = ledger(t);
  await assert.rejects(sync(get), error);
  assert.deepEqual(read().state, { ...empty(), end });
  assert.deepEqual(read().rows, []);
  assert.deepEqual(read().outbox, []);
  const valid = single(message("retry", 0, "Order confirmed"));
  const result = await sync(valid, end + 100);
  assert.equal(result.through, end);
  assert.equal(result.processed, 1);
  assert.equal((await sync(valid, end + 100)).processed, 0);
  assert.equal(read().rows.length, 1);
  assert.equal(read().rows[0].events.length, 1);
  assert.equal(read().outbox.length, 1);
}
for (const messages of [null, "", {}, 0, false]) {
  test("invalid message list " + JSON.stringify(messages) + " preserves retry", async (t) => {
    await verifyRetry(t, async () => ({ messages, resultSizeEstimate: 0 }), /Invalid page/);
  });
}
test("omitted list requires a zero estimate", async (t) => {
  const { sync } = ledger(t);
  await assert.rejects(sync(async () => ({})), /Invalid page/);
  assert.equal((await sync(async () => ({ resultSizeEstimate: 0 }))).processed, 0);
});
for (const id of [undefined, null, 123, ["abc"]]) {
  test("invalid id " + JSON.stringify(id) + " fails before detail requests", async (t) => {
    let calls = 0;
    await verifyRetry(t, async () => {
      calls++;
      return { messages: [{ id: "valid" }, id === undefined ? {} : { id }] };
    }, /Invalid message$/);
    assert.equal(calls, 1);
  });
}
test("shuffled pages apply oldest first after retry and preserve previous review", async () => {
  const { put, run, rows, fail, call } = mock();
  put(message("review", 9, "Order confirmed"));
  await run();
  const before = (await run("parcel_mail_status")).review;
  put(message("delivery", 0, "Delivery confirmation", order, now + 1000),
      message("order", 0, "Order confirmed"));
  fail(true);
  assert.equal((await call("sync_parcel_mail", {}, true)).ok, false);
  const checkpoint = await run("parcel_mail_status");
  fail(false);
  const result = await run();
  assert.equal(result.through, checkpoint.retryEnd);
  assert.equal(result.processed, 2);
  assert.equal(result.flagged, 0);
  assert.deepEqual((await rows())[0].events.map((e) => e.status), ["ordered", "delivered"]);
  assert.equal((await run()).processed, 0);
  assert.deepEqual((await run("parcel_mail_status")).review, before);
});
test("equal timestamps use message ID order and duplicate IDs load once", async (t) => {
  const { read, sync } = ledger(t);
  let details = 0;
  const result = await sync(async (url) => {
    const id = new URL(url).pathname.split("/").at(-1);
    if (id === "messages") return { messages: [{ id: "a" }, { id: "b" }, { id: "a" }] };
    details++;
    return message(id, 0, id === "a" ? "Order confirmed" : "Delivery confirmation");
  });
  assert.equal(details, 2);
  assert.equal(result.flagged, 0);
  assert.equal(read().rows[0].events.length, 2);
});
test("internal UUID failure retries the same order without persisting a review", async (t) => {
  t.mock.method(crypto, "randomUUID", () => { throw Error("UUID failed"); }, { times: 1 });
  await verifyRetry(t, single(message("retry", 0, "Order confirmed")), /UUID failed/);
});
test("already recorded manual refund remains a validation conflict", async (t) => {
  const rows = [];
  const p = add(rows, {
    ...manual, direction: "outbound_return", currency: "EUR", expectedRefund: 12,
    event: { ...manual.event, status: "return_pending" },
  });
  record(p, { ...manual.event, source: "manual", status: "refund_landed", amount: 12 });
  const { read, sync } = ledger(t, rows);
  const m = message("refund", 0, "Refund credited", order + "\nRefund amount: EUR 12.00");
  assert.equal((await sync(single(m))).flagged, 1);
  assert.equal(Object.values(read().state.review)[0].reason, "validation_conflict");
  assert.deepEqual(read().rows, rows);
});
