import assert from "node:assert/strict";

/**
 * @param {Response} response
 * @param {number} id
 * @param {string} method
 */
export async function rpcResult(response, id, method) {
  const body = await response.text();
  if (!response.ok)
    throw Error(method + " HTTP " + response.status + " " + body.slice(0, 90));
  const type = response.headers.get("content-type")?.split(";")[0].trim();
  let message;
  if (type === "text/event-stream") {
    for (const record of body.replaceAll(/\r\n?/g, "\n").split("\n\n")) {
      const data = record
        .split("\n")
        .filter((line) => line === "data" || line.startsWith("data:"))
        .map((line) => line.replace(/^data:? ?/, ""))
        .join("\n");
      if (!data) continue;
      const frame = JSON.parse(data);
      if (frame.id === id) {
        message = frame;
        break;
      }
    }
  } else {
    assert.equal(type, "application/json");
    message = JSON.parse(body);
  }
  assert.equal(message?.id, id);
  assert.equal(message.jsonrpc, "2.0");
  if ("error" in message)
    throw Object.assign(
      Error(method + " RPC " + message.error.message.slice(0, 100)),
      { code: message.error.code },
    );
  return message.result;
}

export function authorizationCode(url, redirect, state) {
  const callback = new URL(url);
  assert.equal(callback.origin + callback.pathname, redirect);
  assert.deepEqual(callback.searchParams.getAll("state"), [state]);
  const codes = callback.searchParams.getAll("code");
  assert.equal(codes.length, 1);
  assert.ok(codes[0]);
  return codes[0];
}
