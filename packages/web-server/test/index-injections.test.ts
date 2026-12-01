import assert from "node:assert/strict";
import { it } from "node:test";
import { runInNewContext } from "node:vm";
import { renderIndexInjections } from "@deepseek-ai/dsh-host-webserver";

interface BootContext {
  Promise: typeof Promise;
  __DSH_BOOT_READY__?: PromiseWithResolvers<void>;
}

class LegacyPromise<T> extends Promise<T> {}
Object.defineProperty(LegacyPromise, "withResolvers", { value: undefined });

function runServedBootMarker(context: BootContext): void {
  const html = renderIndexInjections("<html><head></head><body></body></html>", []);
  const script = /<script>([\s\S]*?)<\/script>/u.exec(html)?.[1];
  if (script === undefined) throw new Error("Served index is missing its boot marker");
  runInNewContext(script, context);
}

it("settles the served boot marker before modules on a browser without Promise.withResolvers", async () => {
  const context: BootContext = { Promise: LegacyPromise };
  runServedBootMarker(context);
  assert.ok(context.__DSH_BOOT_READY__);
  assert.equal(await context.__DSH_BOOT_READY__.promise, undefined);
});

it("resolves an existing boot gate without replacing it", async () => {
  const gate = Promise.withResolvers<void>();
  const context: BootContext = { Promise: LegacyPromise, __DSH_BOOT_READY__: gate };
  runServedBootMarker(context);
  assert.equal(context.__DSH_BOOT_READY__, gate);
  assert.equal(await gate.promise, undefined);
});
