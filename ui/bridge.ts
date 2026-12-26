import { App } from "@modelcontextprotocol/ext-apps";
export const direct = !!document.querySelector("[data-direct]");
export const demo = direct && location.pathname === "/mail";
const app = new App({ name: "Parcel tracker", version: "1.0.0" });
export async function start(show: (value: unknown) => void) {
  if (direct) return show(await request("list_parcels", ""));
  app.ontoolresult = (r) => show(r.structuredContent);
  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme) document.documentElement.dataset.theme = ctx.theme;
  };
  await app.connect();
  document.documentElement.dataset.theme =
    app.getHostContext()?.theme ?? "light";
}
export async function request(name: string, key: string) {
  if (direct) {
    const r = await fetch(demo ? "/data/mail" : "/data", { cache: "no-store" });
    if (r.status === 401) location.replace("/");
    if (!r.ok) throw Error("Unavailable");
    return r.json();
  }
  const result = await app.callServerTool({
    name,
    arguments: key ? { key } : {},
  });
  if (result.isError) throw Error("Unavailable");
  return result.structuredContent;
}
