import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import WebSocket from "ws";

import { ChromeExtensionCdpRelay } from "../src/chrome-extension-cdp-relay.ts";
import type { ChromeExtensionConnection } from "../src/chrome-extension-server.ts";

async function startRelay(t: TestContext) {
  const tab = { tabId: 7, url: "https://mail.example/inbox", title: "Inbox", attached: false };
  const conn = {
    browserVersion: "143.0.0.0",
    browserName: "Chrome",
    userAgent: "UA",
    listSharedTabs: () => [tab],
  } as unknown as ChromeExtensionConnection;
  const relay = new ChromeExtensionCdpRelay(conn);
  t.after(() => relay.close());
  return new URL(await relay.start());
}

/** Resolve with the shared tabs' URLs, or the handshake failure. */
function sharedTabUrls(endpoint: string, origin?: string): Promise<string[] | "refused"> {
  return new Promise((resolve) => {
    const socket = new WebSocket(endpoint, origin === undefined ? {} : { origin });
    socket.once("error", () => resolve("refused"));
    socket.once("open", () => socket.send(JSON.stringify({ id: 1, method: "Target.getTargets" })));
    socket.once("message", (raw) => {
      const { result } = JSON.parse(String(raw)) as { result: { targetInfos: { url: string }[] } };
      socket.close();
      resolve(result.targetInfos.map((info) => info.url));
    });
  });
}

test("the relay never discloses its endpoint secret or shared tabs over HTTP", async (t) => {
  const endpoint = await startRelay(t);
  for (const path of ["/json/version", "/json/list", "/json", "/", endpoint.pathname]) {
    const response = await fetch(`http://${endpoint.host}${path}`);
    const body = await response.text();
    assert.equal(response.status, 404, path);
    assert.ok(!body.includes(endpoint.pathname) && !body.includes("mail.example"), path);
  }
});

test("only a non-browser client holding the secret can drive the relay", async (t) => {
  const endpoint = await startRelay(t);
  const other = await startRelay(t);
  assert.notEqual(endpoint.pathname, other.pathname);
  assert.equal(await sharedTabUrls(`ws://${other.host}${endpoint.pathname}`), "refused");
  assert.equal(await sharedTabUrls(endpoint.href, "null"), "refused");
  assert.deepEqual(await sharedTabUrls(endpoint.href), ["https://mail.example/inbox"]);
  assert.equal(await sharedTabUrls(endpoint.href, "https://evil.example"), "refused");
  assert.equal(
    await sharedTabUrls(`ws://${endpoint.host}/devtools/browser/${"0".repeat(32)}`),
    "refused",
  );
});
