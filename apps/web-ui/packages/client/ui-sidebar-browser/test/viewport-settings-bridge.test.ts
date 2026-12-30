import { describe, expect, it } from "vitest";
import type { SettingsPathOpView } from "@deepseek-ai/dsh-api-remotes/client";
import type { BrowserCustomViewportTemplate } from "../src/browser-viewport.ts";
import {
  createBrowserViewportSettingsBridge,
  type BrowserViewportAcceptedSource,
} from "../src/client/view/viewport-settings-bridge.ts";

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface RecordedWrite {
  readonly kind: "set" | "mutate";
  readonly field?: string;
  readonly value?: unknown;
  readonly ops?: readonly SettingsPathOpView[];
  readonly deferred: Deferred<boolean>;
}

function template(id: string, name = id): BrowserCustomViewportTemplate {
  return { id, name, width: 800, height: 600 };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function createHarness(initial: {
  readonly defaultViewport?: string;
  readonly customViewports?: readonly BrowserCustomViewportTemplate[];
}) {
  let accepted: BrowserViewportAcceptedSource = {
    defaultViewport: initial.defaultViewport ?? "adaptive",
    customViewports: initial.customViewports ?? [],
  };
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of listeners) listener();
  };
  const writes: RecordedWrite[] = [];

  const applied = (write: RecordedWrite): void => {
    if (write.kind === "set") {
      if (write.field === "defaultViewport") {
        accepted = { ...accepted, defaultViewport: write.value as string };
      } else if (write.field === "customViewports") {
        accepted = {
          ...accepted,
          customViewports: write.value as BrowserCustomViewportTemplate[],
        };
      }
      return;
    }
    let next: BrowserViewportAcceptedSource = { ...accepted };
    for (const op of write.ops ?? []) {
      if (op.op !== "set") continue;
      if (op.path[0] === "defaultViewport") {
        next = { ...next, defaultViewport: op.value as string };
      } else if (op.path[0] === "customViewports") {
        next = {
          ...next,
          customViewports: op.value as BrowserCustomViewportTemplate[],
        };
      }
    }
    accepted = next;
  };

  const handle = createBrowserViewportSettingsBridge({
    readAccepted: () => accepted,
    set: (field, value) => {
      const pending = deferred<boolean>();
      writes.push({ kind: "set", field, value, deferred: pending });
      return pending.promise;
    },
    mutate: (ops) => {
      const pending = deferred<boolean>();
      writes.push({ kind: "mutate", ops, deferred: pending });
      return pending.promise;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  });

  const settle = async (index: number, ok: boolean): Promise<void> => {
    const write = writes[index]!;
    if (ok) {
      applied(write);
      notify();
    }
    write.deferred.resolve(ok);
    await flush();
  };

  const snapshot = () => handle.bridge.settings.getSnapshot();

  return {
    bridge: handle.bridge,
    writes,
    settle,
    snapshot,
    setExternal: (next: BrowserViewportAcceptedSource) => {
      accepted = next;
      notify();
    },
    accepted: () => accepted,
    dispose: handle.dispose,
  };
}

describe("createBrowserViewportSettingsBridge", () => {
  it("recomputes a later save from accepted settings after an earlier delete fails", async () => {
    const a = template("a");
    const b = template("b");
    const harness = createHarness({ customViewports: [a] });

    const deleting = harness.bridge.deleteCustomViewport("a");
    expect(harness.snapshot().customViewports).toEqual([]);
    const saving = harness.bridge.saveCustomViewport(b);
    expect(harness.snapshot().customViewports).toEqual([b]);
    await flush();
    expect(harness.writes).toHaveLength(1);
    expect(harness.writes[0]!.kind).toBe("mutate");

    await harness.settle(0, false);
    expect(harness.snapshot().customViewports).toEqual([a, b]);
    expect(harness.writes).toHaveLength(2);
    expect(harness.writes[1]!.kind).toBe("set");
    expect(harness.writes[1]!.field).toBe("customViewports");
    expect(harness.writes[1]!.value).toEqual([a, b]);

    await harness.settle(1, true);
    expect(await deleting).toBe(false);
    expect(await saving).toBe(true);
    expect(harness.snapshot().customViewports).toEqual([a, b]);
    expect(harness.accepted().customViewports).toEqual([a, b]);
  });

  it("does not persist a failed save into the next successful write", async () => {
    const a = template("a");
    const b = template("b");
    const c = template("c");
    const harness = createHarness({ customViewports: [a] });

    const savingB = harness.bridge.saveCustomViewport(b);
    const savingC = harness.bridge.saveCustomViewport(c);
    expect(harness.snapshot().customViewports).toEqual([a, b, c]);
    await flush();
    expect(harness.writes).toHaveLength(1);
    expect(harness.writes[0]!.value).toEqual([a, b]);

    await harness.settle(0, false);
    expect(harness.snapshot().customViewports).toEqual([a, c]);
    expect(harness.writes).toHaveLength(2);
    expect(harness.writes[1]!.value).toEqual([a, c]);

    await harness.settle(1, true);
    expect(await savingB).toBe(false);
    expect(await savingC).toBe(true);
    expect(harness.snapshot().customViewports).toEqual([a, c]);
    expect(harness.accepted().customViewports).toEqual([a, c]);
  });

  it("serializes save, set-default, and delete while matching accepted state", async () => {
    const a = template("a");
    const harness = createHarness({});
    const saving = harness.bridge.saveCustomViewport(a);
    await flush();
    await harness.settle(0, true);
    expect(await saving).toBe(true);
    expect(harness.snapshot().customViewports).toEqual([a]);

    const setDefault = harness.bridge.setDefaultViewport("custom:a");
    await flush();
    expect(harness.writes[1]!.field).toBe("defaultViewport");
    expect(harness.writes[1]!.value).toBe("custom:a");
    await harness.settle(1, true);
    expect(await setDefault).toBe(true);
    expect(harness.snapshot().defaultViewport).toBe("custom:a");

    const deleting = harness.bridge.deleteCustomViewport("a");
    expect(harness.snapshot()).toEqual({ defaultViewport: "adaptive", customViewports: [] });
    await flush();
    expect(harness.writes[2]!.kind).toBe("mutate");
    expect(harness.writes[2]!.ops).toEqual([
      { op: "set", path: ["customViewports"], value: [] },
      { op: "set", path: ["defaultViewport"], value: "adaptive" },
    ]);
    await harness.settle(2, true);
    expect(await deleting).toBe(true);
    expect(harness.snapshot()).toEqual({ defaultViewport: "adaptive", customViewports: [] });
    expect(harness.accepted()).toEqual({ defaultViewport: "adaptive", customViewports: [] });
  });

  it("refreshes its snapshot when external accepted settings change", () => {
    const x = template("x");
    const c = template("c");
    const harness = createHarness({ customViewports: [x] });
    expect(harness.snapshot().customViewports).toEqual([x]);

    harness.setExternal({ defaultViewport: "1440x900", customViewports: [x, c] });
    expect(harness.snapshot()).toEqual({
      defaultViewport: "1440x900",
      customViewports: [x, c],
    });
    harness.dispose();
  });

  it("keeps a confirmed save ahead of a stale published snapshot", async () => {
    const x = template("x");
    const a = template("a");
    const b = template("b");
    const harness = createHarness({ customViewports: [x] });

    const savingA = harness.bridge.saveCustomViewport(a);
    await flush();
    expect(harness.writes).toHaveLength(1);
    harness.writes[0]!.deferred.resolve(true);
    await flush();
    expect(await savingA).toBe(true);
    expect(harness.snapshot().customViewports).toEqual([x, a]);

    const savingB = harness.bridge.saveCustomViewport(b);
    await flush();
    expect(harness.writes).toHaveLength(2);
    expect(harness.writes[1]!.kind).toBe("set");
    expect(harness.writes[1]!.field).toBe("customViewports");
    expect(harness.writes[1]!.value).toEqual([x, a, b]);

    harness.setExternal({ defaultViewport: "adaptive", customViewports: [x, a, b] });
    expect(harness.snapshot().customViewports).toEqual([x, a, b]);
    await harness.settle(1, true);
    expect(await savingB).toBe(true);
    expect(harness.snapshot().customViewports).toEqual([x, a, b]);
  });
  it("absorbs an updated accepted snapshot before the next queued write", async () => {
    const a = template("a");
    const b = template("b");
    const c = template("c");
    const harness = createHarness({ customViewports: [a] });

    const deleting = harness.bridge.deleteCustomViewport("a");
    const saving = harness.bridge.saveCustomViewport(b);
    await flush();
    expect(harness.writes).toHaveLength(1);

    harness.setExternal({ defaultViewport: "adaptive", customViewports: [a, c] });
    expect(harness.snapshot().customViewports).toEqual([c, b]);
    await harness.settle(0, false);
    expect(harness.snapshot().customViewports).toEqual([a, c, b]);

    expect(harness.writes).toHaveLength(2);
    expect(harness.writes[1]!.kind).toBe("set");
    expect(harness.writes[1]!.field).toBe("customViewports");
    expect(harness.writes[1]!.value).toEqual([a, c, b]);
    await harness.settle(1, true);
    expect(await deleting).toBe(false);
    expect(await saving).toBe(true);
    expect(harness.snapshot().customViewports).toEqual([a, c, b]);
    expect(harness.accepted().customViewports).toEqual([a, c, b]);
  });

  it("rejects setting a default to a template whose save failed", async () => {
    const a = template("a");
    const b = template("b");
    const harness = createHarness({ defaultViewport: "1440x900", customViewports: [a] });

    const saving = harness.bridge.saveCustomViewport(b);
    const setDefault = harness.bridge.setDefaultViewport("custom:b");
    await flush();
    expect(harness.writes).toHaveLength(1);

    await harness.settle(0, false);
    expect(await saving).toBe(false);
    expect(await setDefault).toBe(false);
    expect(harness.writes).toHaveLength(1);
    expect(harness.snapshot()).toEqual({ defaultViewport: "1440x900", customViewports: [a] });
    expect(harness.accepted()).toEqual({ defaultViewport: "1440x900", customViewports: [a] });
  });

  it("sets the default to a saved custom template after its save succeeds", async () => {
    const b = template("b");
    const harness = createHarness({});

    const saving = harness.bridge.saveCustomViewport(b);
    const setDefault = harness.bridge.setDefaultViewport("custom:b");
    await flush();
    await harness.settle(0, true);
    expect(await saving).toBe(true);
    await flush();
    expect(harness.writes).toHaveLength(2);
    expect(harness.writes[1]!.field).toBe("defaultViewport");
    expect(harness.writes[1]!.value).toBe("custom:b");
    await harness.settle(1, true);
    expect(await setDefault).toBe(true);
    expect(harness.snapshot().defaultViewport).toBe("custom:b");
    expect(harness.accepted().defaultViewport).toBe("custom:b");
  });
  it("keeps concurrent Host templates when a default write settles", async () => {
    const x = template("x");
    const c = template("c");
    const d = template("d");
    const harness = createHarness({ customViewports: [x] });

    const setDefault = harness.bridge.setDefaultViewport("1440x900");
    await flush();
    expect(harness.writes).toHaveLength(1);

    harness.setExternal({
      defaultViewport: "adaptive",
      customViewports: [x, c],
    });
    expect(harness.snapshot()).toEqual({
      defaultViewport: "1440x900",
      customViewports: [x, c],
    });
    await harness.settle(0, true);
    expect(await setDefault).toBe(true);
    expect(harness.snapshot()).toEqual({
      defaultViewport: "1440x900",
      customViewports: [x, c],
    });

    const savingD = harness.bridge.saveCustomViewport(d);
    await flush();
    expect(harness.writes).toHaveLength(2);
    expect(harness.writes[1]!.field).toBe("customViewports");
    expect(harness.writes[1]!.value).toEqual([x, c, d]);
    await harness.settle(1, true);
    expect(await savingD).toBe(true);
    expect(harness.snapshot().customViewports).toEqual([x, c, d]);
  });
  it("preserves chained confirmed writes when the mirror keeps lagging", async () => {
    const x = template("x");
    const a = template("a");
    const b = template("b");
    const c = template("c");
    const harness = createHarness({ customViewports: [x] });

    const savingA = harness.bridge.saveCustomViewport(a);
    await flush();
    harness.writes[0]!.deferred.resolve(true);
    await flush();
    expect(await savingA).toBe(true);
    expect(harness.snapshot().customViewports).toEqual([x, a]);

    const savingB = harness.bridge.saveCustomViewport(b);
    await flush();
    expect(harness.writes[1]!.value).toEqual([x, a, b]);
    harness.writes[1]!.deferred.resolve(true);
    await flush();
    expect(await savingB).toBe(true);
    expect(harness.snapshot().customViewports).toEqual([x, a, b]);

    const savingC = harness.bridge.saveCustomViewport(c);
    await flush();
    expect(harness.writes).toHaveLength(3);
    expect(harness.writes[2]!.value).toEqual([x, a, b, c]);
    expect(harness.snapshot().customViewports).toEqual([x, a, b, c]);

    harness.setExternal({ defaultViewport: "adaptive", customViewports: [x, a, b, c] });
    expect(harness.snapshot().customViewports).toEqual([x, a, b, c]);
    await harness.settle(2, true);
    expect(await savingC).toBe(true);
    expect(harness.snapshot().customViewports).toEqual([x, a, b, c]);
  });

  it("keeps a concurrent Host default change when deleting a non-default template", async () => {
    const x = template("x");
    const y = template("y");
    const harness = createHarness({ customViewports: [x, y] });

    const deleting = harness.bridge.deleteCustomViewport("x");
    await flush();
    expect(harness.writes).toHaveLength(1);
    expect(harness.writes[0]!.ops).toEqual([{ op: "set", path: ["customViewports"], value: [y] }]);

    harness.setExternal({ defaultViewport: "1440x900", customViewports: [y] });
    await harness.settle(0, true);
    expect(await deleting).toBe(true);
    expect(harness.snapshot()).toEqual({
      defaultViewport: "1440x900",
      customViewports: [y],
    });
  });
});
