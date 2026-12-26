import { App } from "@modelcontextprotocol/ext-apps";
const app = new App({ name: "Parcel tracker", version: "1.0.0" });
export async function start(show: (value: unknown) => void) {
  app.ontoolresult = (r) => show(r.structuredContent);
  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme) document.documentElement.dataset.theme = ctx.theme;
  };
  await app.connect();
  document.documentElement.dataset.theme =
    app.getHostContext()?.theme ?? "light";
}
export async function request(name: string, key: string) {
  const result = await app.callServerTool({
    name,
    arguments: key ? { key } : {},
  });
  if (result.isError) throw Error("Unavailable");
  return result.structuredContent;
}
