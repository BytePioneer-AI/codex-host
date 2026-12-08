import { describe, expect, it, vi } from "vitest";
import { webShortcutStorage } from "../../shortcuts/src/client/storage.ts";

function adapter(bridge?: { set(active: boolean): Promise<void> }) {
  const window = {
    localStorage: { getItem: () => null, setItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    __codexhostShortcutRecording: bridge,
  } as unknown as Window;
  return webShortcutStorage(window, "macos", () => {});
}

describe("web shortcut recording", () => {
  it("is a no-op without a shell bridge", async () => {
    const storage = adapter();
    await expect(storage.recording(true)).resolves.toBeUndefined();
    storage.dispose();
  });

  it("forwards recording state to the shell", async () => {
    const set = vi.fn(async (_active: boolean) => {});
    const storage = adapter({ set });
    await storage.recording(true);
    await storage.recording(false);
    expect(set.mock.calls).toEqual([[true], [false]]);
    storage.dispose();
  });

  it("propagates a failure to suppress shortcuts", async () => {
    const storage = adapter({
      set: async () => {
        throw new Error("failed");
      },
    });
    await expect(storage.recording(true)).rejects.toThrow("failed");
    storage.dispose();
  });
});
