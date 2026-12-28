// Offline operator helper only. No Worker route and no file or mail access.
import { z } from "zod";
import { add, type Parcel } from "./app/domain.ts";
import type { Store } from "./store.ts";
const id = z.string().uuid(),
  stamp = z.iso.datetime(),
  day = z.iso.date().nullable();
const ref = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{2,80}$/)
  .nullable();
const schema = z
  .array(
    z.object({
      dataset: z.literal("personal"),
      id,
      merchant: z.string().regex(/^[\p{L}0-9 &'’.-]{1,60}$/u),
      orderId: ref,
      trackingId: ref,
      carrier: z.enum(["generic", "dpd_ie", "amazon", "an_post"]),
      direction: z.enum(["outbound_return", "inbound"]),
      originalId: id.nullable(),
      expectedDate: day,
      deadline: day,
      postagePaid: z.number().nullable(),
      expectedRefund: z.number().nullable(),
      currency: z
        .string()
        .regex(/^[A-Z]{3}$/)
        .nullable(),
      createdAt: stamp,
      updatedAt: stamp,
      closedAt: z.null(),
      events: z
        .array(
          z.object({
            id,
            at: stamp,
            source: z.literal("email_manual"),
            status: z.enum([
              "ordered",
              "shipped",
              "out_for_delivery",
              "delivered",
              "return_pending",
            ]),
          }),
        )
        .length(1),
    }),
  )
  .length(4);
export function project(input: unknown) {
  const records = schema.safeParse(input);
  if (!records.success) throw Error("Review normalized source shape");
  const rows: Parcel[] = [];
  for (const r of records.data.sort((a, b) =>
    a.direction.localeCompare(b.direction),
  )) {
    const [e] = r.events;
    if (rows.some((p) => p.id === r.id || p.events[0].id === e.id))
      throw Error("Duplicate source keys");
    const p = add(rows, {
      dataset: r.dataset,
      merchant: r.merchant,
      carrier: r.carrier,
      orderId: r.orderId ?? undefined,
      trackingId: r.trackingId ?? undefined,
      direction: r.direction,
      originalId: r.originalId ?? undefined,
      expectedDate: r.expectedDate ?? undefined,
      deadline: r.deadline ?? undefined,
      postagePaid: r.postagePaid ?? undefined,
      expectedRefund: r.expectedRefund ?? undefined,
      currency: r.currency ?? undefined,
      event: { status: e.status, at: e.at, source: e.source, detail: e.status },
    });
    p.id = r.id;
    p.events[0].id = e.id;
    p.createdAt = r.createdAt;
    p.updatedAt = r.updatedAt;
  }
  if (
    rows.length !== 4 ||
    rows.filter((p) => p.direction === "outbound_return").length !== 1
  )
    throw Error("Review identity collision or changed source");
  return rows;
}
export async function initialLoad(store: Store, source: unknown) {
  const rows = project(source);
  const { book, version } = await store.load();
  if (version !== 0) throw Error("Destination already populated");
  book.rows = rows;
  const expected = JSON.stringify(rows);
  await store.save(book, 0);
  const actual = (await store.load()).book.rows;
  if (JSON.stringify(actual) !== expected)
    throw Error("Verify destination before proceeding");
  return actual.length;
}
