import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Effect, Layer } from "./ui/node_modules/effect/dist/index.js";
import { Renderer } from "./ui/node_modules/@effect/ui/dist/index.js";
import { Locator, TestHost } from "./ui/node_modules/@effect/ui/dist/testing/index.js";

const parcel = (id, closed = false, direction = "inbound") => ({
  id, merchant: id, closed, direction, carrier: "generic", status: "shipped",
  expected: null, delivered: null, deadline: null, refund: null,
  amount: null, currency: null, events: [{ status: "in_transit", at: "2026-01-01" }],
});
const board = {
  canReview: true, retry: false, through: null, candidates: [],
  parcels: [parcel("Shop"), parcel("Closed", true), parcel("ReturnCo", true, "outbound_return")],
  review: [{ key: "a", reason: "check_order", when: 1704067200 }],
};

const text = (node) => node.text ?? node.children.map(text).join("");
async function open(t, path) {
  const host = TestHost.makeHost(), root = host.createContainer();
  let app, mounts = 0, url;
  const refresh = Promise.withResolvers();
  function mountEffect(component, props, container) {
    mounts++;
    return Renderer.mount(component, props, container).pipe(Effect.provide(Renderer.layer(host)));
  }
  globalThis.BrowserHost = {
    mountEffect,
    mount: (...args) => Layer.effectDiscard(mountEffect(...args)),
  };
  globalThis.App = class {
    constructor() { app = this; }
    connect() {}
    getHostContext() {}
    callServerTool() { return refresh.promise; }
  };
  globalThis.document = {
    documentElement: { dataset: {} },
    querySelector: () => path,
    getElementById: () => root,
  };
  globalThis.location = { pathname: path };
  t.mock.method(globalThis, "fetch", async (input) => {
    url = input;
    return Response.json({});
  });
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name === "@modelcontextprotocol/ext-apps" || name === "./BrowserHost.js") {
        const source = name === "./BrowserHost.js"
          ? `export const mount = (...args) => globalThis.BrowserHost.mount(...args);
             export const mountEffect = (...args) => globalThis.BrowserHost.mountEffect(...args);`
          : "export const App=globalThis.App";
        return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) + "#" + encodeURIComponent(t.name) };
      }
      const result = next(name, context);
      if (name === "./bridge.ts") result.url += "?" + encodeURIComponent(t.name);
      return result;
    },
  });
  t.after(() => {
    hooks.deregister();
    for (const key of ["document", "location", "App", "BrowserHost"]) delete globalThis[key];
  });
  await import("./ui/main.ts?" + encodeURIComponent(t.name));
  await tick();
  return {
    root, url, refresh, mounts: () => mounts, text: () => text(root),
    push: (structuredContent) => app.ontoolresult({ structuredContent }),
    async click(label) {
      function find(node) {
        if (node.tag === "button" && text(node).startsWith(label)) return node;
        return node.children?.map(find).find(Boolean);
      }
      const button = find(root);
      assert.ok(button, label + " missing from " + text(root));
      Locator.fire(button, "click");
      await tick();
    },
  };
}

for (const path of ["/", "/mail"]) {
  test("invalid direct board on " + path, async (t) => {
    const ui = await open(t, path);
    assert.equal(ui.url, path === "/" ? "/data" : "/data/mail");
    assert.match(ui.root.textContent, /Reload to retry/);
  });
}
test("embedded fallback, tabs and empty rows", async (t) => {
  const ui = await open(t);
  ui.push({});
  assert.match(ui.root.textContent, /list_parcels in chat/);
  ui.push(board);
  await tick();
  assert.match(ui.text(), /Shop/);
  assert.doesNotMatch(ui.text(), /Closed|ReturnCo/);
  await ui.click("Returns");
  assert.match(ui.text(), /ReturnCo/);
  assert.doesNotMatch(ui.text(), /Shop|Closed/);
  await ui.click("All");
  assert.match(ui.text(), /Shop.*Closed.*ReturnCo/);
  await ui.click("Review");
  assert.match(ui.text(), /check order.*Received 1 Jan/);
  assert.doesNotMatch(ui.text(), /Shop|Closed|ReturnCo/);
  ui.push({ ...board, parcels: [], review: [] });
  await tick();
  assert.match(ui.text(), /Nothing pending/);
  for (const tab of ["All", "Open", "Returns"]) {
    await ui.click(tab);
    assert.match(ui.text(), /No parcels in this view/);
  }
});
for (const when of [-9e12, 9e12]) {
  test("Review timestamp " + when, async (t) => {
    const ui = await open(t);
    ui.push({ ...board, review: [...board.review, { key: "b", reason: "bad_date", when }] });
    await tick();
    await ui.click("Review");
    assert.match(ui.text(), /Received 1 Jan.*Received Invalid Date/);
  });
}
test("host updates preserve selection and revoke review access", async (t) => {
  const ui = await open(t);
  ui.push(board);
  await tick();
  await ui.click("All");
  await ui.click("Shop");
  ui.push({ ...board, parcels: [parcel("Shop"), parcel("NewCo", true)], canReview: false });
  ui.push({});
  await tick();
  assert.equal(ui.root.textContent, "");
  assert.match(ui.text(), /in transit.*NewCo/);
  assert.doesNotMatch(ui.text(), /Closed/);
  await ui.click("Review");
  assert.doesNotMatch(ui.text(), /Acknowledge/);
  assert.equal(ui.mounts(), 1);
});
test("new host data survives an older refresh", async (t) => {
  const ui = await open(t);
  ui.push(board);
  await tick();
  await ui.click("Refresh");
  assert.match(ui.text(), /Checking/);
  ui.push({ ...board, parcels: [parcel("Latest")] });
  ui.refresh.resolve({ structuredContent: board });
  await tick();
  assert.match(ui.text(), /Refresh.*Latest/);
  assert.doesNotMatch(ui.text(), /Shop/);
});
test("back-to-back results and a subsequent explicit refresh", async (t) => {
  const ui = await open(t);
  ui.push(board);
  ui.push({ ...board, parcels: [parcel("Second")] });
  await tick();
  assert.match(ui.text(), /Second/);
  assert.equal(ui.mounts(), 1);
  await ui.click("Refresh");
  ui.refresh.resolve({ structuredContent: board });
  await tick();
  assert.match(ui.text(), /Refresh.*Shop/);
  assert.doesNotMatch(ui.text(), /Second/);
});

test("refresh failure keeps the last board until a valid host update", async (t) => {
  const ui = await open(t);
  ui.push(board);
  await tick();
  await ui.click("Refresh");
  ui.refresh.resolve({ isError: true });
  await tick();
  assert.match(ui.text(), /Could not complete.*Shop/);
  ui.push({});
  await tick();
  assert.match(ui.text(), /Could not complete.*Shop/);
  ui.push({ ...board, parcels: [] });
  await tick();
  assert.match(ui.text(), /No parcels in this view/);
  assert.doesNotMatch(ui.text(), /Could not complete/);
});
for (const failed of [false, true]) {
  test("host push during acknowledgement, failure=" + failed, async (t) => {
    const ui = await open(t);
    ui.push(board);
    await tick();
    await ui.click("Review");
    await ui.click("Acknowledge");
    ui.push({ ...board, canReview: false, parcels: [parcel("Latest")] });
    ui.refresh.resolve(failed ? { isError: true } : {
      structuredContent: { ...board, review: [] },
    });
    await tick();
    assert.match(ui.text(), failed ? /Could not complete.*check order/ : /Nothing pending/);
    assert.doesNotMatch(ui.text(), /Acknowledge/);
    await ui.click("All");
    assert.match(ui.text(), /Latest/);
  });
}
