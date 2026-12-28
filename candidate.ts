import { z } from "zod";
import type { Adapter } from "./app/adapters.ts";
// Outside the Worker bundle. Only a reviewer-supplied spec can produce a
// sandbox adapter. A discovery record alone is never a specification.
const statuses = z.enum([
  "shipped",
  "out_for_delivery",
  "delivered",
  "delayed",
  "exception",
  "returned",
]);
const spec = z.strictObject({
  name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9 -]{1,39}$/),
  documentation: z.url(),
  revision: z.string().min(1).max(40),
  code: z.string().regex(/^[A-Z0-9_]{1,32}$/),
  status: statuses,
});
export function buildCandidate(
  input: unknown,
  approvedDocs: ReadonlySet<string>,
) {
  const s = spec.parse(input);
  const url = new URL(s.documentation);
  if (
    !approvedDocs.has(url.href) ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw Error("Check official reference independently");
  const fixture = { code: s.code, time: "2026-01-01T10:00:00Z" };
  const scanSchema = z.strictObject({
    code: z.literal(s.code),
    time: z.iso.datetime(),
  });
  const adapter: Adapter = {
    detect: () => false,
    async fetchStatus(id) {
      if (id !== "SYNTHETIC-ONLY") throw Error("Offline candidate");
      return fixture;
    },
    normalize(input) {
      const scan = scanSchema.parse(input);
      return { status: s.status, at: scan.time, detail: s.status };
    },
  };
  return {
    adapter,
    fixture,
    provenance: { name: s.name, reference: url.href, revision: s.revision },
    active: false as const,
  };
}
