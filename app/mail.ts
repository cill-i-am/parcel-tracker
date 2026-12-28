import { Predicate } from "effect";
import { add, record, update, type Parcel } from "./domain.ts";
export type Brand =
  "IKEA" | "Harry Corry" | "Amazon" | "Scatter Box" | "DPD" | "An Post";
export type Rules = ReadonlyMap<string, Brand>;
// No sender may be enabled until its exact mailbox and Google authentication
// results have been checked against evidence for the selected account.
export const verified: Rules = new Map();
type Part = {
  headers?: { name: string; value: string }[];
  mimeType?: string;
  filename?: string;
  body?: { data?: string };
  parts?: Part[];
};
type Message = { id: string; internalDate: string; payload: Part };
export type Get = (url: string) => Promise<unknown>;
type Flag = { reason: string; when: number };
export type State = {
  candidates?: Record<string, { name: string; source: Brand }>;
  through?: number;
  end?: number;
  seen: Record<string, number>;
  review: Record<string, Flag>;
};
export const empty = (): State => ({ seen: {}, review: {} });
const H = 3600;
export function begin(s: State, now: number) {
  if (s.end === undefined) s.end = Math.min(now, (s.through ?? now) + 3 * H);
  return { start: (s.through ?? s.end - 3 * H) - 6 * H, end: s.end };
}
async function fingerprint(id: string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(id),
  );
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
function text(p: Part): string | undefined {
  if (
    p.filename ||
    p.headers?.some(
      (h) =>
        h.name.toLowerCase() === "content-disposition" &&
        /^\s*attachment\b/i.test(h.value),
    )
  )
    return "";
  if (p.mimeType === "text/plain" && p.body?.data) {
    const data = p.body.data;
    if (data.length > 100000) return;
    return new TextDecoder().decode(
      Uint8Array.from(atob(data.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
        c.charCodeAt(0),
      ),
    );
  }
  if (!p.mimeType?.startsWith("multipart/")) return "";
  const parts: string[] = [];
  for (const child of p.parts ?? []) {
    const value = text(child);
    if (value === undefined) return;
    if (value) parts.push(value);
  }
  return parts.join("\n");
}
function sender(p: Part, rules: Rules) {
  const headers = (name: string) =>
    p.headers
      ?.filter((h) => h.name.toLowerCase() === name)
      .map((h) => h.value.trim()) ?? [];
  const from = headers("from"),
    auth = headers("authentication-results");
  if (from.length !== 1 || auth.length !== 1) return;
  const mailbox = /^(?:[^<>,@]*<([^<>\s,]+)>|([^<>\s,]+))$/.exec(from[0]);
  const address = (mailbox?.[1] ?? mailbox?.[2] ?? "").toLowerCase();
  const brand = rules.get(address);
  if (!brand || !/^mx\.google\.com\s*;/i.test(auth[0])) return;
  const domain = address.split("@")[1];
  const dmarc = auth[0].split(";").filter((s) => /^\s*dmarc=/i.test(s));
  if (
    dmarc.length !== 1 ||
    !/^\s*dmarc=pass\s/i.test(dmarc[0]) ||
    /\bheader\.from=([\w.-]+)/i.exec(dmarc[0])?.[1].toLowerCase() !== domain
  )
    return;
  return brand;
}
const signals = [
  ["ordered", /\border (?:confirmed|confirmation|received)\b/i],
  [
    "shipped",
    /\b(?:has been (?:shipped|dispatched)|dispatch confirmation|on its way)\b/i,
  ],
  ["out_for_delivery", /\bout for delivery\b/i],
  ["delivered", /\b(?:has been delivered|delivery confirmation)\b/i],
  ["return_pending", /\breturn (?:requested|authorised|authorized)\b/i],
  ["returned", /\breturn received\b/i],
  ["refund_landed", /\brefund (?:credited|received)\b/i],
] as const;
function ingest(
  all: Parcel[],
  m: Message,
  rules: Rules,
  at: string,
  state: State,
) {
  const brand = sender(m.payload, rules);
  if (!brand) return "unverified_sender";
  const subject =
    m.payload.headers?.filter((h) => h.name.toLowerCase() === "subject") ?? [];
  if (subject.length !== 1) return "missing_subject";
  const title = subject[0].value;
  const hits = signals.filter(([, re]) => re.test(title));
  if (
    hits.length !== 1 ||
    /\b(?:not|failed|cancelled|canceled|unsuccessful|if|attempt|pending|will|never)\b|\?|^(?:re|fw|fwd):/i.test(
      title,
    )
  )
    return "uncertain_status";
  const status = hits[0][0];
  const inline = text(m.payload);
  if (inline === undefined) return "oversized_body";
  const body = title + "\n" + inline;
  // Candidate names are inert labels. Never interpret a link, path or instruction.
  const labels = [
    ...body.matchAll(/^(?:carrier|courier|delivered by):[ \t]*([^\r\n]+)/gim),
  ];
  if (labels.length) {
    const name = labels[0][1].trim().replace(/[ \t]+/g, " ");
    if (
      labels.length !== 1 ||
      !/^([a-zA-Z][a-zA-Z0-9-]*)( [a-zA-Z0-9-]+){0,3}$/.test(name) ||
      name.length > 40 ||
      /ignore|click|script|visit|http|instructions|run |send /i.test(name)
    )
      return "untrusted_carrier";
    if (!/^(dpd( ireland)?|an post|amazon( logistics)?)$/i.test(name)) {
      const key = "carrier:" + name.toLowerCase();
      const queue = (state.candidates ??= {});
      if (!queue[key]) {
        queue[key] = { name, source: brand };
        return "unknown_carrier";
      }
      return;
    }
  }
  const orders = new Set(
    [
      ...body.matchAll(
        /\border(?:\s+(?:id|number|no\.?))?\s*[:#]\s*([a-z\d-]{4,48})(?![\w/-])/gi,
      ),
    ].map((x) => x[1]),
  );
  const tracks = new Set(
    [
      ...body.matchAll(
        /\b(?:tracking|parcel|consignment)(?:\s+(?:id|number|no\.?))?\s*[:#]\s*([a-z\d-]{5,48})(?![\w/-])/gi,
      ),
    ].map((x) => x[1].toUpperCase()),
  );
  if (orders.size > 1 || tracks.size > 1) return "multiple_identifiers";
  const orderId = [...orders][0],
    trackingId = [...tracks][0];
  const carrier =
    brand === "DPD" ? "dpd_ie" : brand === "An Post" ? "an_post" : undefined;
  if (
    (carrier && !trackingId) ||
    (!carrier && !orderId) ||
    [orderId, trackingId].some((id) => id && !/\d/.test(id))
  )
    return "missing_identity";
  const outbound = ["return_pending", "returned", "refund_landed"].includes(
    status,
  );
  if (carrier && outbound) return "carrier_return_uncertain";
  const related = all.filter(
    (p) =>
      p.dataset === "personal" &&
      ((trackingId && p.trackingId === trackingId) ||
        (orderId &&
          p.orderId === orderId &&
          !carrier &&
          p.merchant.toLowerCase() === brand.toLowerCase())),
  );
  if (related.length > 1) return "ambiguous_match";
  const p = related[0];
  const event = {
    status,
    source: "gmail",
    detail: status,
    at,
    amount: undefined as number | undefined,
  };
  if (!p) {
    if (carrier || !["ordered", "shipped"].includes(status)) return "unmatched";
    add(
      all,
      {
        dataset: "personal",
        merchant: brand,
        carrier: brand === "Amazon" ? "amazon" : "generic",
        orderId,
        trackingId,
        event,
      },
      "gmail",
    );
    return;
  }
  if (
    p.closedAt ||
    (!carrier && p.merchant.toLowerCase() !== brand.toLowerCase()) ||
    (orderId && p.orderId && orderId !== p.orderId) ||
    (trackingId && p.trackingId && trackingId !== p.trackingId) ||
    (carrier && p.carrier !== "generic" && p.carrier !== carrier) ||
    (outbound && p.direction !== "outbound_return") ||
    (!outbound && p.direction === "outbound_return" && !carrier)
  )
    return "identity_conflict";
  if (status === "refund_landed") {
    const amounts = [
      ...body.matchAll(
        /\b[Rr]efund amount:\s*([A-Z]{3})\s+(\d{1,7}\.\d{2})[ \t]*\r?$/gm,
      ),
    ];
    if (
      body.match(/\brefund amount:/gi)?.length !== 1 ||
      amounts.length !== 1 ||
      p.currency !== amounts[0][1] ||
      Number(amounts[0][2]) !== p.expectedRefund
    )
      return "check_refund";
    event.amount = Number(amounts[0][2]);
  }
  const prior = p.events.filter(
    (e) => ["email_manual", "gmail"].includes(e.source) && e.status === status,
  );
  if (prior.length) {
    if (trackingId && !p.trackingId) return "new_tracking_on_replay";
    if (prior.some((e) => e.amount !== event.amount)) return "check_amount";
    if (carrier && p.carrier === "generic") update(all, p, { carrier });
    return;
  }
  const rank = ["ordered", "shipped", "out_for_delivery", "delivered"];
  if (
    rank.includes(status) &&
    p.events.some(
      (e) => e.at <= at && rank.indexOf(e.status) > rank.indexOf(status),
    )
  )
    return "stale_status";
  if ((trackingId && !p.trackingId) || (carrier && p.carrier === "generic"))
    update(all, p, { trackingId, carrier });
  record(p, event, "gmail");
}
const base = "https://mail.example.invalid/gmail/v1/users/me/messages";
export async function sync(
  rows: Parcel[],
  state: State,
  get: Get,
  rules: Rules,
  now: number,
) {
  if (!rules.size) throw Error("Sender verification required");
  const { start, end } = begin(state, now);
  if (end <= start || end > now) throw Error("Invalid window");
  const query =
    "after:" +
    (start - 1) +
    " before:" +
    end +
    " {" +
    [...rules.keys()].map((s) => "from:" + s).join(" ") +
    "}";
  const pages = new Set<string>();
  let next = "",
    processed = 0,
    flagged = 0;
  const ids = new Set<string>();
  do {
    if (pages.has(next) || pages.size >= 20)
      throw Error("Pagination incomplete");
    pages.add(next);
    const params = new URLSearchParams({
      q: query,
      maxResults: "50",
      fields: "nextPageToken,messages(id),resultSizeEstimate",
    });
    if (next) params.set("pageToken", next);
    const page = await get(base + "?" + params);
    if (!Predicate.isObject(page)) throw Error("Invalid page");
    const messages =
      !("messages" in page) && page.resultSizeEstimate === 0 ? [] : page.messages;
    if (!Array.isArray(messages)) throw Error("Invalid page");
    for (const item of messages) {
      const id = Predicate.isObject(item) ? item.id : undefined;
      if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id))
        throw Error("Invalid message");
      ids.add(id);
    }
    if (
      page.nextPageToken !== undefined &&
      typeof page.nextPageToken !== "string"
    )
      throw Error("Invalid cursor");
    next = page.nextPageToken ?? "";
  } while (next);
  const pending: { key: string; m: Message; ms: number }[] = [];
  for (const id of ids) {
    const key = await fingerprint(id);
    if (state.seen[key] !== undefined || state.review[key]) continue;
    const m = (await get(
      base + "/" + id + "?format=full&fields=id,internalDate,payload",
    )) as Message;
    const ms = Number(m.internalDate);
    if (m.id !== id || !Number.isSafeInteger(ms) || !m.payload)
      throw Error("Incomplete message");
    if (ms < start * 1000 || ms >= end * 1000) continue;
    pending.push({ key, m, ms });
  }
  pending.sort((a, b) => a.ms - b.ms || (a.m.id < b.m.id ? -1 : a.m.id > b.m.id ? 1 : 0));
  for (const { key, m, ms } of pending) {
    const copy: Parcel[] = JSON.parse(JSON.stringify(rows));
    let reason;
    try {
      reason = ingest(copy, m, rules, new Date(ms).toISOString(), state);
    } catch (error) {
      if (
        !(error instanceof DOMException && error.name === "InvalidCharacterError") &&
        !(error instanceof Error && [
          "Ambiguous identity",
          "Identity already exists",
          "Merchant mismatch",
          "Check refund details",
        ].includes(error.message))
      )
        throw error;
      reason = "validation_conflict";
    }
    if (reason) {
      state.review[key] = { when: Math.floor(ms / 1000), reason };
      flagged++;
    } else rows.splice(0, rows.length, ...copy);
    state.seen[key] = Math.floor(ms / 1000);
    processed++;
  }
  state.through = end;
  delete state.end;
  for (const [key, t] of Object.entries(state.seen))
    if (t < end - 6 * H) delete state.seen[key];
  return {
    processed,
    flagged,
    through: end,
    summary: processed + " messages checked, " + flagged + " for review",
  };
}
