import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSnapshotStore } from "../src/index.ts";

class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();

  get length(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

describe("createSnapshotStore persistence shape guard", () => {
  const originalLocalStorage = globalThis.localStorage;
  let storage: MemoryStorage;

  beforeEach(() => {
    storage = new MemoryStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: storage,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalLocalStorage === undefined) {
      Reflect.deleteProperty(globalThis, "localStorage");
    } else {
      Object.defineProperty(globalThis, "localStorage", {
        value: originalLocalStorage,
        configurable: true,
        writable: true,
      });
    }
  });

  it.each(["null", "123", "[]", '"corrupted"', "true"])(
    "ignores incompatible persisted value %s for a plain object store and keeps update working",
    (raw) => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      storage.setItem("obj-store", raw);

      const store = createSnapshotStore(
        { count: 1, label: "init" },
        {
          persist: { name: "obj-store" },
        },
      );

      expect(store.getSnapshot()).toEqual({ count: 1, label: "init" });
      expect(errorSpy).toHaveBeenCalledTimes(1);

      // Immer produce must still work cleanly and overwrite corrupted storage on update.
      store.update((draft) => {
        draft.count = 2;
      });
      expect(store.getSnapshot()).toEqual({ count: 2, label: "init" });
      expect(storage.getItem("obj-store")).toBe(JSON.stringify({ count: 2, label: "init" }));
    },
  );

  it("rehydrates a valid plain object store", () => {
    storage.setItem("valid-obj", JSON.stringify({ count: 9, label: "restored" }));

    const store = createSnapshotStore(
      { count: 1, label: "init" },
      {
        persist: { name: "valid-obj" },
      },
    );

    expect(store.getSnapshot()).toEqual({ count: 9, label: "restored" });
  });

  it("rejects non-array persisted values for an array store and accepts valid arrays", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const raw of ["null", "{}", "42", '"str"']) {
      storage.setItem("arr-store", raw);
      const store = createSnapshotStore(["a"], { persist: { name: "arr-store" } });
      expect(store.getSnapshot()).toEqual(["a"]);
    }
    expect(errorSpy).toHaveBeenCalledTimes(4);

    storage.setItem("arr-store", JSON.stringify(["b", "c"]));
    const restored = createSnapshotStore(["a"], { persist: { name: "arr-store" } });
    expect(restored.getSnapshot()).toEqual(["b", "c"]);
  });

  it("rejects mismatched types for primitive stores and accepts matching primitives", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    storage.setItem("str-store", "123");
    expect(createSnapshotStore("default", { persist: { name: "str-store" } }).getSnapshot()).toBe(
      "default",
    );

    storage.setItem("num-store", "null");
    expect(createSnapshotStore(10, { persist: { name: "num-store" } }).getSnapshot()).toBe(10);

    storage.setItem("bool-store", "{}");
    expect(createSnapshotStore(false, { persist: { name: "bool-store" } }).getSnapshot()).toBe(
      false,
    );
    expect(errorSpy).toHaveBeenCalledTimes(3);

    storage.setItem("str-store", JSON.stringify("saved"));
    expect(createSnapshotStore("default", { persist: { name: "str-store" } }).getSnapshot()).toBe(
      "saved",
    );

    storage.setItem("num-store", "42");
    expect(createSnapshotStore(10, { persist: { name: "num-store" } }).getSnapshot()).toBe(42);

    storage.setItem("bool-store", "true");
    expect(createSnapshotStore(false, { persist: { name: "bool-store" } }).getSnapshot()).toBe(
      true,
    );
  });

  it("keeps nullable stores flexible when init is null", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    storage.setItem("nullable-obj", JSON.stringify({ id: "registry-1" }));
    const objStore = createSnapshotStore<{ id: string } | null>(null, {
      persist: { name: "nullable-obj" },
    });
    expect(objStore.getSnapshot()).toEqual({ id: "registry-1" });

    storage.setItem("nullable-null", "null");
    const nullStore = createSnapshotStore<{ id: string } | null>(null, {
      persist: { name: "nullable-null" },
    });
    expect(nullStore.getSnapshot()).toBeNull();
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
