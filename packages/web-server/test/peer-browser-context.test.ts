import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { BrowserContext } from "playwright-core";
import type { PeerPortForwardClient } from "../src/peer-port-forward-client.ts";
import { createPeerContext, peerBrowserProxyPorts } from "../src/peer-browser-context.ts";

const fakeForward = {
  portMappingsForHost: () => [],
} as unknown as PeerPortForwardClient;

function makeFakeBase(options: {
  readonly addInitScriptError?: Error;
  readonly closeError?: Error;
}) {
  let closeCalls = 0;
  const emitter = new EventEmitter();
  const fakeContext = Object.assign(emitter, {
    addInitScript: async () => {
      if (options.addInitScriptError) throw options.addInitScriptError;
    },
    close: async () => {
      closeCalls += 1;
      emitter.emit("close");
      if (options.closeError) throw options.closeError;
    },
  });
  const base = {
    browser: () => ({
      newContext: async () => fakeContext,
    }),
  } as unknown as BrowserContext;
  return {
    base,
    fakeContext: fakeContext as typeof fakeContext & BrowserContext,
    getCloseCalls: () => closeCalls,
  };
}

test("createPeerContext closes the new BrowserContext and removes proxy port when addInitScript fails", async () => {
  const initError = new Error("addInitScript failed");
  const { base, getCloseCalls } = makeFakeBase({ addInitScriptError: initError });
  const before = new Set(peerBrowserProxyPorts());

  await assert.rejects(
    () => createPeerContext(base, "peer-1", fakeForward),
    (error) => {
      assert.equal(error, initError);
      return true;
    },
  );

  assert.equal(getCloseCalls(), 1);
  assert.deepEqual([...peerBrowserProxyPorts()], [...before]);
});

test("createPeerContext preserves original error and cleans proxy port when context.close also throws", async () => {
  const initError = new Error("init boom");
  const { base, getCloseCalls } = makeFakeBase({
    addInitScriptError: initError,
    closeError: new Error("close boom"),
  });
  const before = new Set(peerBrowserProxyPorts());

  await assert.rejects(
    () => createPeerContext(base, "peer-2", fakeForward),
    (error) => {
      assert.equal(error, initError);
      return true;
    },
  );

  assert.equal(getCloseCalls(), 1);
  assert.deepEqual([...peerBrowserProxyPorts()], [...before]);
});

test("createPeerContext cleans up proxy port when context emits close", async () => {
  const { base } = makeFakeBase({});
  const before = new Set(peerBrowserProxyPorts());

  const context = await createPeerContext(base, "peer-3", fakeForward);
  const during = [...peerBrowserProxyPorts()];
  assert.equal(during.length, before.size + 1);

  (context as unknown as EventEmitter).emit("close");
  assert.deepEqual([...peerBrowserProxyPorts()], [...before]);
});
