import { adapter, detect, manualUrl, type Scan } from "./adapters.ts";
export const states = [
  "return_pending",
  "ordered",
  "shipped",
  "out_for_delivery",
  "delivered",
  "delayed",
  "exception",
  "returned",
  "refund_landed",
];
type EventInput = Scan & {
  source?: string;
  corrects?: string;
  amount?: number;
};
type Entry = EventInput & { id: string; source: string };
export type Fields = {
  merchant?: string;
  orderId?: string;
  description?: string;
  carrier?: string;
  trackingId?: string;
  manualUrl?: string;
  expectedDate?: string;
  deadline?: string;
  postagePaid?: number;
  expectedRefund?: number;
  currency?: string;
};
export type New = Fields & {
  merchant: string;
  direction?: string;
  originalId?: string;
  dataset?: string;
  event: EventInput;
};
export type Parcel = {
  dataset?: string;
  id: string;
  merchant: string;
  orderId: string | null;
  description: string;
  direction: string;
  originalId: string | null;
  carrier: string;
  trackingId: string | null;
  manualUrl: string | null;
  expectedDate: string | null;
  deadline: string | null;
  postagePaid: number | null;
  expectedRefund: number | null;
  currency: string | null;
  events: Entry[];
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  reason: string | null;
  auto: boolean;
};
const now = () => new Date().toISOString();
function clean(value: string) {
  const v = value.trim();
  if (!v || v.length > 500 || /[\x00-\x1f]/.test(v))
    throw Error("Invalid text");
  return v;
}
function day(d: string) {
  if (
    !/^\d{4}-\d\d-\d\d$/.test(d) ||
    new Date(d).toISOString().slice(0, 10) !== d
  )
    throw Error("Invalid date");
  return d;
}
function money(n: number) {
  if (
    n < 0 ||
    !Number.isSafeInteger(Math.round(n * 100)) ||
    Number(n.toFixed(2)) !== n
  )
    throw Error("Invalid amount");
  return n;
}
export function view(p: Parcel) {
  const removed = new Set(p.events.map((e) => e.corrects));
  const active = p.events
    .filter((e) => !removed.has(e.id))
    .sort(
      (a, b) =>
        a.at.localeCompare(b.at) ||
        states.indexOf(a.status) - states.indexOf(b.status),
    );
  const newestFirst = active.reverse();
  const landed = newestFirst.find((e) => e.status === "refund_landed");
  const delivered = newestFirst.find((e) => e.status === "delivered");
  // Terminal milestones can only be undone with an explicit correction.
  const latest =
    newestFirst.find((e) => e.status === "returned") ??
    delivered ??
    newestFirst[0]!;
  const overdue =
    !!p.expectedDate &&
    p.expectedDate < now().slice(0, 10) &&
    !delivered &&
    !landed &&
    latest.status !== "returned";
  const status = landed
    ? "refund_landed"
    : overdue && latest.status !== "exception"
      ? "delayed"
      : latest.status;
  return {
    ...p,
    dataset: p.dataset ?? "synthetic",
    originalOrderId:
      p.direction === "outbound_return" && !p.originalId ? p.orderId : null,
    status,
    overdue,
    deliveredAt: delivered?.at ?? null,
    trackingUrl:
      p.manualUrl ??
      (p.trackingId ? (adapter(p.carrier).url?.(p.trackingId) ?? null) : null),
    refund:
      p.direction === "inbound"
        ? null
        : {
            expected: p.expectedRefund,
            currency: p.currency,
            status: landed
              ? "landed"
              : p.expectedRefund === null
                ? "unspecified"
                : "expected",
            amount: landed?.amount ?? null,
            landedAt: landed?.at ?? null,
          },
  };
}
export function record(
  p: Parcel,
  input: EventInput,
  source = input.source ?? "manual",
) {
  if (
    (input.status === "return_pending" && p.direction !== "outbound_return") ||
    !(
      p.dataset === "personal"
        ? ["manual", "forward", "email_manual", "gmail"]
        : ["manual", "forward", "gmail_fixture", "carrier_fixture"]
    ).includes(source) ||
    !states.includes(input.status)
  )
    throw Error("Invalid event");
  day(input.at.slice(0, 10));
  if (
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?Z$/.test(
      input.at,
    )
  )
    throw Error("Use UTC timestamp");
  const event = {
    status: input.status,
    at: new Date(input.at).toISOString(),
    detail: source === "email_manual" ? input.status : clean(input.detail),
    source,
    corrects: input.corrects,
    amount: input.amount,
  };
  if (
    p.events.some(
      (e) =>
        e.status === event.status &&
        e.at === event.at &&
        e.detail === event.detail &&
        e.source === event.source &&
        e.corrects === event.corrects &&
        e.amount === event.amount,
    )
  )
    return false;
  if (p.closedAt && !event.corrects) throw Error("Closed parcel");
  if (
    event.corrects !== undefined &&
    (!p.events.some((e) => e.id === event.corrects) ||
      p.events.some((e) => e.corrects === event.corrects))
  )
    throw Error("Correction needs an active event");
  if (event.status === "refund_landed") {
    if (
      p.direction !== "outbound_return" ||
      !p.currency ||
      event.amount === undefined ||
      p.events.some(
        (e) =>
          e.status === "refund_landed" &&
          e.id !== event.corrects &&
          !p.events.some((c) => c.corrects === e.id),
      )
    )
      throw Error("Check refund details");
    money(event.amount);
  } else if (event.amount !== undefined) throw Error("Amount only for refunds");
  p.events.push({ id: crypto.randomUUID(), ...event });
  p.updatedAt = now();
  if (p.auto && view(p).status !== "delivered") {
    p.closedAt = null;
    p.auto = false;
    p.reason = null;
  }
  return true;
}
function fields(p: Parcel, f: Fields) {
  if (
    p.dataset === "personal" &&
    (f.description !== undefined || f.manualUrl !== undefined)
  )
    throw Error("Normalized fields only");
  if (f.merchant !== undefined) p.merchant = clean(f.merchant);
  if (f.description !== undefined) p.description = clean(f.description);
  if (f.orderId !== undefined) p.orderId = clean(f.orderId);
  if (f.trackingId !== undefined)
    p.trackingId = clean(f.trackingId).toUpperCase();
  if (f.carrier !== undefined) p.carrier = f.carrier;
  else if (
    f.trackingId !== undefined &&
    p.dataset !== "personal" &&
    p.carrier === "generic" &&
    p.trackingId
  )
    p.carrier = detect(p.trackingId);
  adapter(p.carrier);
  if (f.manualUrl !== undefined) p.manualUrl = manualUrl(f.manualUrl);
  if (p.carrier !== "generic") p.manualUrl = null;
  if (f.expectedDate !== undefined) p.expectedDate = day(f.expectedDate);
  if (f.deadline !== undefined) p.deadline = day(f.deadline);
  if (f.postagePaid !== undefined) p.postagePaid = money(f.postagePaid);
  if (f.expectedRefund !== undefined)
    p.expectedRefund = money(f.expectedRefund);
  if (f.currency !== undefined) p.currency = f.currency.toUpperCase();
  if (p.currency !== null && !/^[A-Z]{3}$/.test(p.currency))
    throw Error("Invalid currency");
  if ((p.postagePaid !== null || p.expectedRefund !== null) && !p.currency)
    throw Error("Currency required");
  if (p.direction === "inbound" && (p.deadline || p.currency))
    throw Error("Return fields only");
}
const sameMerchant = (a: Parcel, b: Parcel) =>
  a.merchant.toLowerCase() === b.merchant.toLowerCase();
function match(all: Parcel[], p: Parcel, omittedCarrier = false) {
  const others = all.filter((o) => o.id !== p.id);
  const tracked = others.find(
    (o) =>
      p.trackingId && o.trackingId === p.trackingId && o.carrier === p.carrier,
  );
  const order = others.filter(
    (o) =>
      p.orderId &&
      p.orderId === o.orderId &&
      sameMerchant(p, o) &&
      o.direction === p.direction &&
      p.originalId === o.originalId &&
      (!p.trackingId ||
        !o.trackingId ||
        (p.trackingId === o.trackingId && (omittedCarrier || p.carrier === o.carrier))),
  );
  if (
    order.length > 1 ||
    (tracked &&
      (!sameMerchant(p, tracked) ||
        tracked.direction !== p.direction ||
        tracked.originalId !== p.originalId ||
        (p.orderId && tracked.orderId && tracked.orderId !== p.orderId) ||
        (order.length && order[0] !== tracked)))
  )
    throw Error("Ambiguous identity");
  return tracked ?? order[0];
}
export function update(all: Parcel[], p: Parcel, f: Fields) {
  const draft = { ...p };
  fields(draft, f);
  if (draft.currency !== p.currency && view(p).refund?.landedAt)
    throw Error("Refund already recorded");
  if (match(all, draft)) throw Error("Identity already exists");
  if (
    all.some((o) => o.originalId === p.id && !sameMerchant(o, draft)) ||
    (p.originalId && !sameMerchant(find(all, p.originalId), draft))
  )
    throw Error("Merchant mismatch");
  return Object.assign(p, draft, { updatedAt: now() });
}
export function find(all: Parcel[], id: string) {
  const p = all.find((p) => p.id === id);
  if (!p) throw Error("Unknown parcel");
  return p;
}
export function add(all: Parcel[], f: New, source?: string) {
  const p: Parcel = {
    dataset: f.dataset ?? "synthetic",
    id: crypto.randomUUID(),
    merchant: clean(f.merchant),
    description: "",
    direction: f.direction ?? "inbound",
    originalId: f.originalId ?? null,
    carrier: "generic",
    trackingId: null,
    orderId: null,
    manualUrl: null,
    expectedDate: null,
    deadline: null,
    postagePaid: null,
    currency: null,
    expectedRefund: null,
    events: [],
    createdAt: now(),
    updatedAt: now(),
    closedAt: null,
    reason: null,
    auto: false,
  };
  fields(p, f);
  if (p.dataset === "personal" && !p.orderId && !p.trackingId)
    throw Error("Order or tracking ID required");
  if (
    p.direction === "outbound_return" &&
    p.dataset === "personal" &&
    p.originalId === null
  ) {
    if (!p.orderId) throw Error("Supply original order ID");
  } else if (p.direction === "outbound_return") {
    const original = find(all, p.originalId ?? "");
    if (original.direction !== "inbound" || !sameMerchant(original, p))
      throw Error("Invalid original");
  } else if (p.direction !== "inbound" || p.originalId !== null)
    throw Error("Invalid direction or link");
  const existing = match(all, p, p.dataset === "personal" && f.carrier === undefined);
  if (existing) {
    if (p.dataset === "personal") {
      for (const key of [
        "expectedDate",
        "expectedRefund",
        "currency",
        "deadline",
        "postagePaid",
      ] as const)
        if (p[key] !== null && p[key] !== existing[key])
          throw Error("Review metadata and use update_parcel");
      if (
        f.carrier !== undefined &&
        existing.carrier !== p.carrier &&
        (existing.trackingId || existing.carrier !== "generic")
      )
        throw Error("Review carrier conflict");
    }
    const draft = { ...existing, events: existing.events.slice() };
    if (!existing.trackingId && p.trackingId)
      update(all, draft, {
        trackingId: p.trackingId,
        carrier: p.dataset === "personal" ? f.carrier : p.carrier,
      });
    if (!existing.orderId && p.orderId)
      update(all, draft, { orderId: p.orderId });
    record(draft, f.event, source);
    return Object.assign(existing, draft);
  }
  record(p, f.event, source);
  all.push(p);
  return p;
}
export function close(p: Parcel, reason: string, auto = false) {
  if (!p.closedAt) {
    p.reason = clean(reason);
    p.closedAt = p.updatedAt = now();
    p.auto = auto;
  }
  return p;
}
export async function refresh(p: Parcel) {
  if (p.dataset === "personal")
    throw Error("Fixture refresh disabled for personal parcels");
  let draft: Parcel;
  let scan: Scan;
  let changed: boolean;
  let status: string;
  try {
    if (!p.trackingId || p.closedAt) throw Error();
    const a = adapter(p.carrier);
    scan = a.normalize(await a.fetchStatus(p.trackingId));
    if (scan.status === "refund_landed") throw Error();
    draft = { ...p, events: p.events.slice() };
    changed = record(draft, scan, "carrier_fixture");
    status = view(draft).status;
  } catch {
    return {
      id: p.id,
      ok: false,
      status: view({ ...p, trackingId: null }).status,
      summary: p.closedAt
        ? "Already closed"
        : !p.trackingId
          ? "No tracking ID"
          : "No valid synthetic carrier scan",
    };
  }
  if (
    scan.status === "delivered" &&
    status === "delivered" &&
    p.direction === "inbound"
  )
    close(draft, "Confirmed delivery", true);
  Object.assign(p, draft);
  return {
    id: p.id,
    ok: true,
    changed,
    status,
    summary: changed ? "Scan added" : "No change",
  };
}
