import { Store, type Env } from "./store.ts";
import type { Rules, Get } from "./app/mail.ts";
import { buildCandidate } from "./candidate.ts";

export const sandbox = "synthetic-mail-v1";
const rules: Rules = new Map([
  ["orders@example.invalid", "IKEA"],
  ["dispatch@example.invalid", "DPD"],
  ["home@example.invalid", "Harry Corry"],
  ["returns@example.invalid", "Scatter Box"],
  ["market@example.invalid", "Amazon"],
  ["post@example.invalid", "An Post"],
]);
const senders = "{" + [...rules.keys()].map((s) => "from:" + s).join(" ") + "}";
const messages = [
  ["orders", "Order confirmed", "Order #DEMO-801"],
  [
    "orders",
    "Dispatch confirmation",
    "Order #DEMO-801\nTracking: DPD-DEMO-801",
  ],
  ["dispatch", "Out for delivery", "Tracking: DPD-DEMO-801"],
  ["market", "Order confirmed", "Order #DEMO-802"],
  [
    "home",
    "Dispatch confirmation",
    "Order #DEMO-803\nCarrier: Example Express",
  ],
  ["post", "Delivery confirmation", "Tracking: AP-DEMO-804"],
  ["returns", "Refund credited", "Order #DEMO-805\nRefund amount: EUR 20.00"],
];
export function mailbox(epoch: number): Get {
  return async (raw) => {
    const url = new URL(raw);
    if (url.origin !== "https://mail.example.invalid")
      throw Error("Only fixtures permitted");
    const queries = url.searchParams.getAll("q");
    if (queries.length) {
      const bounds = /^after:(-?\d+) before:(-?\d+) /.exec(queries[0]);
      if (
        queries.length !== 1 ||
        !bounds ||
        !Number.isSafeInteger(Number(bounds[1])) ||
        !Number.isSafeInteger(Number(bounds[2])) ||
        Number(bounds[1]) >= Number(bounds[2]) ||
        queries[0] !== bounds[0] + senders
      )
        throw Error("Invalid scope");
      const ids = messages.map((_, i) => ({ id: "demo" + i })).reverse();
      const tokens = url.searchParams.getAll("pageToken");
      if (!tokens.length)
        return { messages: ids.slice(0, 4), nextPageToken: "older" };
      if (tokens.length === 1 && tokens[0] === "older")
        return { messages: ids.slice(4) };
      throw Error("Invalid page token");
    }
    const id = url.pathname.split("/").at(-1)!;
    const i = messages.findIndex((_, index) => id === "demo" + index);
    if (i < 0) throw Error("Invalid message ID");
    const [sender, subject, body] = messages[i];
    return {
      id,
      internalDate: String((epoch - 60 + i) * 1000),
      payload: {
        mimeType: "text/plain",
        headers: [
          { name: "From", value: sender + "@example.invalid" },
          {
            name: "Authentication-Results",
            value: "mx.google.com; dmarc=pass header.from=example.invalid",
          },
          { name: "Subject", value: subject },
        ],
        body: { data: btoa(body) },
      },
    };
  };
}
export async function runDemo(env: Env, now = Math.floor(Date.now() / 1000)) {
  const store = new Store(env, sandbox);
  const { book } = await store.load();
  const epoch = book.rows[0]
    ? Math.floor(Date.parse(book.rows[0].events[0].at) / 1000) + 60
    : (book.state.end ?? now);
  return store.reconcile(mailbox(epoch), rules, now);
}
export async function checked(name: string) {
  if (name !== "Example Express") return false;
  const documentation = "https://example.invalid/fixture/v1";
  const { adapter, active } = buildCandidate(
    {
      name,
      documentation,
      revision: "fixture-v1",
      code: "TRANSIT",
      status: "shipped",
    },
    new Set([documentation]),
  );
  return (
    !active &&
    adapter.normalize(await adapter.fetchStatus("SYNTHETIC-ONLY")).status ===
      "shipped"
  );
}
