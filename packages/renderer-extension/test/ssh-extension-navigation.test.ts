import { afterEach, expect, it, vi } from "vitest";
import { openCodexThread } from "../src/codex-schedule-navigation.js";
import { openSshExtensionThread } from "../src/desktop-extension-api.js";
import { loadCodexNativeServices } from "../src/codex-native-services.js";

vi.mock("../src/codex-native-services.js", () => ({ loadCodexNativeServices: vi.fn() }));
afterEach(() => vi.resetAllMocks());
const host = "remote-ssh-codex-managed:example+a/b";
const signal = new AbortController().signal;
const win = {} as Window;
it("checks the exact SSH client then opens an unmounted child with native scroll preservation", async () => {
  const send = vi.fn();
  vi.mocked(loadCodexNativeServices).mockResolvedValue({ dispatchHostMessage: send });
  const client = { hasDesktopThread: vi.fn(async (id: string) => id === "child") };
  const resolve = vi.fn((h: string) => (h === host ? client : null));
  const open = (id: string, h: string, s: AbortSignal, isCurrent: () => boolean) =>
    openCodexThread(id, s, win, { hostId: h, isCurrent });
  await openSshExtensionThread("child", host, signal, resolve, open);
  expect(send).toHaveBeenCalledExactlyOnceWith({
    type: "navigate-to-route",
    path: "/local/child?hostId=" + encodeURIComponent(host),
    state: { preserveSidebarScroll: true },
  });
  await expect(openSshExtensionThread("missing", host, signal, resolve, open)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  await openCodexThread("child", signal, win);
  expect(send).toHaveBeenLastCalledWith({ type: "navigate-to-route", path: "/local/child" });
});
it("drops navigation if the connection changes while discovering the native bus", async () => {
  const dispatchHostMessage = vi.fn();
  let current = true;
  const client = { hasDesktopThread: async () => true };
  vi.mocked(loadCodexNativeServices).mockImplementationOnce(async () => {
    current = false;
    return { dispatchHostMessage };
  });
  await expect(
    openSshExtensionThread(
      "same",
      host,
      signal,
      () => (current ? client : null),
      (id, h, s, isCurrent) => openCodexThread(id, s, win, { hostId: h, isCurrent }),
    ),
  ).rejects.toThrow("disconnected");
  expect(dispatchHostMessage).not.toHaveBeenCalled();
});
