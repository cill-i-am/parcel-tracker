export type Scan = { status: string; at: string; detail: string };
export interface Adapter {
  detect(input: string): boolean;
  fetchStatus(trackingId: string): Promise<unknown>;
  normalize(raw: unknown): Scan;
  url?(id: string): string;
}
function offline(message: string): Adapter {
  return {
    detect: () => false,
    async fetchStatus() {
      throw Error(message);
    },
    normalize() {
      throw Error(message);
    },
  };
}
const dpd: Adapter = {
  detect: (id) => /^DPD-DEMO-/.test(id),
  url: (id) =>
    "https://dpd.invalid/tracking?parcelNumber=" + encodeURIComponent(id),
  async fetchStatus(id) {
    if (id !== "DPD-DEMO-1") throw Error("No synthetic DPD match");
    return {
      parcelNumber: id,
      latestScan: {
        code: "ON_VAN",
        timestamp: "2026-03-03T08:30:00Z",
        depot: "Demo depot",
      },
    };
  },
  normalize(raw) {
    const s = (raw as { latestScan?: Record<string, unknown> } | null)
      ?.latestScan;
    if (
      s?.code !== "ON_VAN" ||
      typeof s.timestamp !== "string" ||
      typeof s.depot !== "string"
    )
      throw Error("Invalid DPD scan");
    return { status: "out_for_delivery", at: s.timestamp, detail: s.depot };
  },
};
export const registry = new Map<string, Adapter>([
  ["generic", offline("Manual updates only")],
  ["amazon", offline("Use Gmail fixtures for Amazon")],
  [
    "an_post",
    {
      ...offline("No synthetic An Post match"),
      detect: (id) => /^AP-DEMO-/.test(id),
      url: (id) =>
        "https://anpost.invalid/Post-Parcels/Track/History?item=" +
        encodeURIComponent(id),
    },
  ],
  ["dpd_ie", dpd],
]);
export function adapter(name: string) {
  const a = registry.get(name);
  if (!a) throw Error("Unknown carrier");
  return a;
}
export function detect(id: string) {
  const matches = [...registry].filter(([, a]) => a.detect(id));
  if (matches.length > 1) throw Error("Specify a carrier");
  return matches[0]?.[0] ?? "generic";
}
export function manualUrl(input: string) {
  const url = new URL(input);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !["tracking.example.invalid", "anpost.invalid", "dpd.invalid"].includes(
      url.hostname,
    )
  )
    throw Error("Untrusted manual URL");
  return url.href;
}
