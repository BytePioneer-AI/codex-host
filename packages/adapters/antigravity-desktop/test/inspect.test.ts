import { join } from "node:path";

import { expect, it } from "vitest";

import { connect } from "../src/bridge.js";
import type { Menu } from "../src/desktop-hub.js";
import { DesktopAdapter } from "../src/plugin.js";

function menu(id: string): Menu {
  return { rows: [{ id, base: id, label: id }] };
}

it("caches complete Desktop menus by workspace until refresh and checks live models on open", async () => {
  const cwd = process.cwd();
  let current: Menu | undefined = menu("first");
  const adapter = new DesktopAdapter(
    { environment: { USERPROFILE: cwd }, platform: "win32", managedRemoteHost: false },
    async (...args) => ({
      ...(await connect(...args)),
      async ping() {
        if (!current) throw new Error("Offline");
        return current;
      },
    }),
  );
  const ready = (id: string) => ({ status: "ready", catalog: { defaultModel: { id } } });
  try {
    expect(await adapter.inspect({ cwd })).toMatchObject(ready("first"));
    current = menu("second");
    expect(await adapter.inspect({ cwd })).toMatchObject(ready("first"));
    expect(await adapter.inspect({ cwd: join(cwd, "other") })).toMatchObject(ready("second"));
    expect(await adapter.inspect({ cwd, refresh: true })).toMatchObject(ready("second"));
    current = menu("third");
    expect(await adapter.inspect({ cwd })).toMatchObject(ready("second"));
    expect(await adapter.open({ cwd, kind: "create", model: { id: "second" } })).toMatchObject({
      ok: false,
      error: { code: "unsupported" },
    });
    expect(await adapter.inspect({ cwd })).toMatchObject(ready("third"));
    current = { ...menu("default"), partial: true };
    expect(await adapter.inspect({ cwd, refresh: true })).toMatchObject({
      catalog: { partial: true },
    });
    current = undefined;
    expect(await adapter.inspect({ cwd })).toMatchObject({ status: "unavailable" });
    current = menu("reconnected");
    expect(await adapter.inspect({ cwd })).toMatchObject(ready("reconnected"));
  } finally {
    await adapter.close();
  }
  expect(await adapter.inspect({ cwd })).toMatchObject({ status: "unavailable" });
});
