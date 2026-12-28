import { drizzle } from "drizzle-orm/d1";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { and, eq } from "drizzle-orm";
import { Data, Effect } from "effect";
import type { D1Database } from "@cloudflare/workers-types";
import { z } from "zod";
import { registry } from "./app/adapters.ts";
import { type Parcel, states, view } from "./app/domain.ts";
import {
  type State,
  empty,
  begin,
  sync,
  type Get,
  type Rules,
} from "./app/mail.ts";
export interface Env {
  DB: D1Database;
  ORIGIN: string;
  AUTH_SECRET: string;
  OWNER: string;
  CLIENT: string;
  SECRET: string;
  VAULT: string;
  ENABLED?: string;
}
const ledger = sqliteTable("ledger", {
  tenant: text().primaryKey(),
  version: integer().notNull(),
  body: text().notNull(),
});
type Notice = {
  id: string;
  parcel: string;
  kind: "parcel.status_changed" | "parcel.refund_received";
  status: string;
  at: string;
};
export type Book = {
  rows: Parcel[];
  state: State;
  outbox: Notice[];
  dismissed: string[];
};
class Conflict extends Data.TaggedError("Conflict") {}
class StorageFailure extends Data.TaggedError("StorageFailure") {}
const string = z.string();
const nullable = string.nullable();
const status = z.enum(states);
const entry = z.object({
  id: string, at: string, status, detail: string, source: string,
  corrects: string.optional(), amount: z.number().optional(),
});
const parcelSchema: z.ZodType<Parcel> = z.object({
  dataset: string.optional(), id: string, merchant: string, description: string,
  direction: string, originalId: nullable, orderId: nullable,
  carrier: string.refine((name) => registry.has(name)),
  trackingId: nullable, manualUrl: nullable, expectedDate: nullable,
  deadline: nullable, currency: nullable, postagePaid: z.number().nullable(),
  expectedRefund: z.number().nullable(), createdAt: string, updatedAt: string,
  closedAt: nullable, reason: nullable, auto: z.boolean(),
  events: z.array(entry).refine((events) => {
    const corrected = new Set(events.map((e) => e.corrects));
    return events.some((e) => !corrected.has(e.id));
  }),
});
const candidate = z.object({
  name: string,
  source: z.enum(["IKEA", "Harry Corry", "Amazon", "Scatter Box", "DPD", "An Post"]),
});
const bookSchema: z.ZodType<Book> = z.object({
  rows: z.array(parcelSchema),
  state: z.object({
    through: z.int().optional(),
    end: z.int().optional(),
    seen: z.record(string, z.number()),
    review: z.record(string, z.object({ reason: string, when: z.number() })),
    candidates: z.record(string, candidate).optional(),
  }),
  outbox: z.array(z.object({
    id: string, parcel: string, status, at: string,
    kind: z.enum(["parcel.status_changed", "parcel.refund_received"]),
  })),
  dismissed: z.array(string),
});
// Keep unknown persisted fields and key order intact on round trips.
function validate<T>(value: unknown, schema: z.ZodType<T>): asserts value is T {
  if (!schema.safeParse(value).success) throw new StorageFailure();
}
function decode<T>(body: string, schema: z.ZodType<T>) {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new StorageFailure();
  }
  validate(value, schema);
  return value;
}
export class Store {
  readonly env: Env;
  readonly tenant: string;
  constructor(env: Env, tenant: string) {
    this.env = env;
    this.tenant = tenant;
  }
  async parcel(id: string) {
    // Keep the tenant lookup on the ledger primary key. Return only the
    // requested timeline across the D1 binding, even for large accounts.
    const row = await this.env.DB.prepare(
      `SELECT CASE WHEN json_valid(body) THEN
                json_type(body, '$.rows') = 'array' AND NOT EXISTS (
                  SELECT 1 FROM json_each(body, '$.rows') AS item
                  WHERE CASE WHEN item.type = 'object'
                    THEN json_type(item.value, '$.id') IS NOT 'text' ELSE 1 END
                ) END AS valid,
              CASE WHEN json_valid(body) THEN
                (SELECT item.value FROM json_each(body, '$.rows') AS item
                 WHERE CASE WHEN item.type = 'object'
                   THEN json_extract(item.value, '$.id') = ? END
                 LIMIT 1) END AS parcel
       FROM ledger WHERE tenant = ?`,
    )
      .bind(id, this.tenant)
      .first<{ valid: number | null; parcel: string | null }>();
    if (!row) return undefined;
    if (!row.valid) throw new StorageFailure();
    if (row.parcel === null) return undefined;
    const parcel = decode(row.parcel, parcelSchema);
    if (parcel.id !== id) throw new StorageFailure();
    return presentParcel(parcel);
  }
  async load() {
    const row = await drizzle(this.env.DB)
      .select()
      .from(ledger)
      .where(eq(ledger.tenant, this.tenant))
      .get();
    const book: Book = row
      ? decode(row.body, bookSchema)
      : { rows: [], state: empty(), outbox: [], dismissed: [] };
    return { book, version: row?.version ?? 0 };
  }
  async save(book: Book, version: number) {
    validate(book, bookSchema);
    const db = drizzle(this.env.DB),
      tenant = this.tenant;
    const values = { tenant, version: version + 1, body: JSON.stringify(book) };
    return Effect.tryPromise({
      try: async () =>
        version === 0
          ? db.insert(ledger).values(values).onConflictDoNothing().run()
          : db
              .update(ledger)
              .set(values)
              .where(
                and(eq(ledger.tenant, tenant), eq(ledger.version, version)),
              )
              .run(),
      catch: () => new StorageFailure(),
    }).pipe(
      Effect.flatMap((r) =>
        r.meta.changes === 1
          ? Effect.succeed(version + 1)
          : Effect.fail(new Conflict()),
      ),
      Effect.runPromise,
    );
  }
  async reconcile(get: Get, rules: Rules, now = Math.floor(Date.now() / 1000)) {
    const { book, version } = await this.load();
    const { start, end } = begin(book.state, now);
    if (end <= start || end > now) throw new StorageFailure();
    const frozen = await this.save(book, version);
    const before = new Map(book.rows.map((p) => [p.id, view(p).status]));
    const result = await sync(book.rows, book.state, get, rules, now);
    for (const p of book.rows) {
      const status = view(p).status;
      if (before.get(p.id) === status) continue;
      const last = p.events.at(-1)!;
      if (!book.outbox.some((x) => x.id === last.id))
        book.outbox.push({
          id: last.id,
          parcel: p.id,
          kind:
            status === "refund_landed"
              ? "parcel.refund_received"
              : "parcel.status_changed",
          status,
          at: last.at,
        });
    }
    await this.save(book, frozen);
    return result;
  }
}
function presentParcel(parcel: Parcel) {
  const p = view(parcel);
  return {
    id: p.id,
    merchant: p.merchant,
    status: p.status,
    direction: p.direction,
    carrier: p.carrier,
    expected: p.expectedDate,
    delivered: p.deliveredAt,
    deadline: p.deadline,
    closed: !!p.closedAt,
    refund: p.refund?.status ?? null,
    amount: p.refund?.amount ?? p.refund?.expected ?? null,
    currency: p.currency,
    events: p.events
      .map(({ status, at }) => ({ status, at }))
      .sort((a, b) => a.at.localeCompare(b.at)),
  };
}
export function present(book: Book) {
  const parcels = book.rows.map(presentParcel);

  const review = Object.entries(book.state.review)
    .filter(([key]) => !book.dismissed.includes(key))
    .map(([key, v]) => ({ key, ...v }));
  return {
    parcels,
    review,
    candidates: Object.values(book.state.candidates ?? {}),
    through: book.state.through ?? null,
    retry: !!book.state.end,
  };
}
