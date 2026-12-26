import {
  defineApp,
  query,
  mutation,
  object,
  string,
  number,
  router,
  type QueryContext,
  type MutationContext,
} from "apps";
import { always } from "apps/operations/approval";
import {
  add,
  close,
  find,
  record,
  refresh,
  update,
  view,
  type Parcel,
  states,
} from "./domain.ts";
import { registry } from "./adapters.ts";
import { scan } from "./fixtures.ts";
import { defineProvider, oauth2, userInterval } from "apps";
import {
  empty,
  sync,
  begin,
  verified,
  type State,
  type Get,
  type Rules,
} from "./mail.ts";
const gmail = defineProvider({
  name: "Parcel Gmail Read Only",
  hosts: ["mail.example.invalid"],
  auth: {
    oauth: oauth2({
      discover: "https://auth.example.invalid",
      scopes: ["https://scope.example.invalid/auth/gmail.readonly"],
      authorizationParams: { access_type: "offline", prompt: "consent" },
    }),
  },
});
const requirements = { user: { accounts: { mailbox: gmail.many() } } };
type Reader = QueryContext<typeof requirements>;
type Writer = MutationContext<typeof requirements>;
function load(ctx: Reader) {
  return ctx.sql
    .exec<{ body: string }>("SELECT body FROM parcels ORDER BY id")
    .toArray()
    .map((row) => JSON.parse(row.body) as Parcel);
}
// Reject stale snapshots, including concurrent inserts that might collide.
function select(rows: Parcel[], dataset: string) {
  if (dataset !== "personal" && dataset !== "synthetic")
    throw Error("Invalid dataset");
  return rows.filter((p) => (p.dataset ?? "synthetic") === dataset);
}
async function write<T>(
  ctx: Writer,
  dataset: string,
  fn: (all: Parcel[]) => T,
  checkpoint?: { expected: string; state: State },
) {
  const all = load(ctx);
  const before = all.map((p) => JSON.stringify(p));
  const selected = select(all, dataset);
  const length = selected.length;
  const result = await fn(selected);
  select(all, dataset).forEach((row, i) => Object.assign(row, selected[i]));
  all.push(...selected.slice(length));
  ctx.sql.transaction((tx) => {
    if (checkpoint) {
      const row = tx
        .exec<{ state: string }>("SELECT state FROM parcel_sync WHERE id=1")
        .toArray()[0];
      if (row?.state !== checkpoint.expected) throw Error("Checkpoint changed");
      tx.exec(
        "UPDATE parcel_sync SET state=? WHERE id=1",
        JSON.stringify(checkpoint.state),
      ).toArray();
    }
    const current = tx
      .exec<{ body: string }>("SELECT body FROM parcels ORDER BY id")
      .toArray();
    if (
      current.length !== before.length ||
      current.some((r, i) => r.body !== before[i])
    )
      throw Error("Concurrent change, retry");
    all.forEach((p, i) => {
      const body = JSON.stringify(p);
      if (body !== before[i])
        tx.exec(
          "INSERT INTO parcels(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
          p.id,
          body,
        ).toArray();
    });
  });
  return result;
}
const dataset = string({
  description: "personal or synthetic. Legacy records are synthetic.",
});
const id = string();
const identity = object({ id });
const optional = () => string().optional();
const direction = string({
  description: "inbound or outbound_return",
}).optional();
const fields = {
  description: optional(),
  orderId: optional(),
  carrier: string({ description: [...registry.keys()].join(", ") }).optional(),
  trackingId: optional(),
  manualUrl: optional(),
  expectedDate: string({ description: "YYYY-MM-DD UTC" }).optional(),
  deadline: optional(),
  postagePaid: number().optional(),
  expectedRefund: number().optional(),
  currency: optional(),
};
const event = object({
  status: string({ description: states.join(", ") }),
  at: string({ description: "UTC timestamp ending in Z" }),
  detail: string(),
  source: string({ description: "manual, email_manual or forward" }).optional(),
  corrects: optional(),
  amount: number().optional(),
});
function source(s?: string) {
  if (
    s !== undefined &&
    s !== "manual" &&
    s !== "forward" &&
    s !== "email_manual"
  )
    throw Error("Reserved source");
  return s ?? "manual";
}
const one = (p: Parcel) => ({
  parcel: view(p),
  summary:
    p.merchant + " • " + view(p).status + (p.closedAt ? " (closed)" : ""),
});
const many = (parcels: ReturnType<typeof view>[]) => ({
  parcels,
  summary: parcels.length + " matching parcels",
});
const approval = always();

function status(ctx: Reader): State {
  const row = ctx.sql
    .exec<{ state: string }>("SELECT state FROM parcel_sync WHERE id=1")
    .toArray()[0];
  return row ? JSON.parse(row.state) : empty();
}
export function build(rules: Rules, transport: (ctx: Writer) => Get) {
  const poll = mutation(
    {
      approval,
      input: object({}),
      description:
        "Read approved parcel mail and apply normalized events to personal parcels",
    },
    async (ctx: Writer) => {
      const get = transport(ctx);
      if (!rules.size) throw Error("Sender verification required");
      const now = Math.floor(Date.now() / 1000);
      // Freeze the retry window before network I/O. Data and completed checkpoint commit together.
      const state = ctx.sql.transaction((tx) => {
        const row = tx
          .exec<{ state: string }>("SELECT state FROM parcel_sync WHERE id=1")
          .toArray()[0];
        const next: State = row ? JSON.parse(row.state) : empty();
        begin(next, now);
        tx.exec(
          "INSERT OR REPLACE INTO parcel_sync(id,state) VALUES(1,?)",
          JSON.stringify(next),
        ).toArray();
        return next;
      });
      const checkpoint = { expected: JSON.stringify(state), state };
      try {
        return await write(
          ctx,
          "personal",
          (rows) => sync(rows, state, get, rules, now),
          checkpoint,
        );
      } catch {
        throw Error("Parcel sync incomplete. Retry the saved window.");
      }
    },
  );
  return defineApp(requirements, {
    schedules: { parcel_updates: userInterval({ hours: 3 }, poll, {}) },
    tools: router({
      sync_parcel_mail: poll,
      parcel_mail_status: query(
        {
          input: object({}),
          description: "Last completed window and review reasons",
        },
        async (ctx: Reader) => {
          const state = status(ctx);
          const review = Object.values(state.review);
          return {
            through: state.through ?? null,
            retryEnd: state.end ?? null,
            review,
            summary: review.length + " flagged messages",
          };
        },
      ),
      list_parcels: query(
        {
          description:
            "List open parcels by default. Status accepts open, closed, all or event state.",
          input: object({
            dataset: dataset.optional(),
            status: optional(),
            direction,
            merchant: optional(),
          }),
        },
        async (
          ctx: Reader,
          { dataset = "personal", status = "open", direction, merchant },
        ) =>
          many(
            select(load(ctx), dataset)
              .map(view)
              .filter(
                (p) =>
                  (status === "all" ||
                    (status === "closed"
                      ? !!p.closedAt
                      : status === "open"
                        ? !p.closedAt
                        : p.status === status)) &&
                  (!direction || p.direction === direction) &&
                  (!merchant ||
                    p.merchant.toLowerCase() === merchant.toLowerCase()),
              ),
          ),
      ),
      get_parcel: query(
        { description: "Get parcel and full event history", input: identity },
        async (ctx: Reader, { id }) => one(find(load(ctx), id)),
      ),
      search_parcels: query(
        {
          description:
            "Search identifiers, descriptions and merchants including closed parcels",
          input: object({ dataset: dataset.optional(), query: string() }),
        },
        async (ctx: Reader, { dataset = "personal", query }) =>
          many(
            select(load(ctx), dataset)
              .filter((p) =>
                [
                  p.id,
                  p.trackingId,
                  p.orderId,
                  p.merchant,
                  p.description,
                  p.carrier,
                ].some((v) => v?.toLowerCase().includes(query.toLowerCase())),
              )
              .map(view),
          ),
      ),
      add_parcel: mutation(
        {
          approval,
          description:
            "Add parcel. Personal returns accept original orderId instead of originalId. For email_manual use only the status as detail.",
          input: object({
            dataset,
            ...fields,
            merchant: string(),
            direction,
            originalId: optional(),
            event,
          }),
        },
        (ctx: Writer, f) =>
          write(ctx, f.dataset, (all) =>
            one(add(all, f, source(f.event.source))),
          ),
      ),
      update_parcel: mutation(
        {
          approval,
          description: "Patch parcel metadata",
          input: object({ dataset, ...fields, id, merchant: optional() }),
        },
        (ctx: Writer, { dataset, id, ...fields }) =>
          write(ctx, dataset, (all) => one(update(all, find(all, id), fields))),
      ),
      record_event: mutation(
        {
          approval,
          description:
            "Append a manual or forwarded event. Use corrects with an event ID to replace its effect.",
          input: object({ dataset, id, event }),
        },
        (ctx: Writer, { dataset, id, event }) =>
          write(ctx, dataset, (all) => {
            const p = find(all, id);
            record(p, event, source(event.source));
            return one(p);
          }),
      ),
      close_parcel: mutation(
        {
          approval,
          description:
            "Explicitly close with reason after recording any refund",
          input: object({ dataset, id, reason: string() }),
        },
        (ctx: Writer, { dataset, id, reason }) =>
          write(ctx, dataset, (all) => one(close(find(all, id), reason))),
      ),
      refresh_parcel: mutation(
        {
          approval,
          description: "Refresh from synthetic carrier only",
          input: identity,
        },
        (ctx: Writer, { id }) =>
          write(ctx, "synthetic", (all) => refresh(find(all, id))),
      ),
      refresh_all_open: mutation(
        {
          approval,
          description: "Refresh open parcels from synthetic carriers only",
          input: object({}),
        },
        (ctx: Writer) =>
          write(ctx, "synthetic", async (all) => {
            const results = await Promise.all(
              all.filter((p) => !p.closedAt).map(refresh),
            );
            return {
              results,
              summary:
                results.filter((r) => r.ok).length +
                " of " +
                results.length +
                " refreshed",
            };
          }),
      ),
      scan_gmail: mutation(
        {
          approval,
          description: "Replay synthetic Gmail only, as of March 3 2026 UTC",
          input: object({ sinceDays: number().optional() }),
        },
        (ctx: Writer, { sinceDays }) =>
          write(ctx, "synthetic", (all) => {
            const count = () => all.reduce((n, p) => n + p.events.length, 0);
            const n = count();
            const ids = scan(all, sinceDays);
            return {
              ids,
              addedEvents: count() - n,
              summary: count() - n + " synthetic events added",
            };
          }),
      ),
    }),
  });
}
export default build(verified, (ctx) => {
  const accounts = ctx.user.accounts.mailbox;
  if (accounts.length !== 1)
    throw Error("Link exactly one personal read-only Gmail account");
  return async (url) => {
    const response = await ctx.fetch(url, {
      method: "GET",
      redirect: "error",
      headers: { Authorization: "Bearer " + accounts[0].fields.access_token },
    });
    if (!response.ok) throw Error("Mail unavailable");
    return await response.json();
  };
});
