// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildGroupRoomWindowRoute,
  buildSessionWindowRoute,
  openRouteInNewWindow,
} from "../src/client/open-in-new-window.ts";
import { canOpenSessionInNewWindow } from "../src/client/open-in-new-window-action.tsx";

describe("open-in-new-window", () => {
  afterEach(() => {
    delete window.__codexhostWindows;
    vi.restoreAllMocks();
  });

  it("encodes session and group routes cleanly", () => {
    expect(buildSessionWindowRoute("thread-123")).toBe("/?session=thread-123");
    expect(buildSessionWindowRoute("web-remote:host/a b")).toBe(
      "/?session=web-remote%3Ahost%2Fa%20b",
    );
    expect(buildGroupRoomWindowRoute("room-9")).toBe("/?room=room-9");
  });

  it("allows every persisted session and rejects blank drafts or missing sessions", () => {
    expect(canOpenSessionInNewWindow({ blank: false })).toBe(true);
    expect(canOpenSessionInNewWindow({})).toBe(true);
    expect(canOpenSessionInNewWindow({ blank: true })).toBe(false);
    expect(canOpenSessionInNewWindow(undefined)).toBe(false);
  });

  it("prefers the Desktop Shell multi-window bridge when available", async () => {
    const openSession = vi.fn().mockResolvedValue("session-1");
    window.__codexhostWindows = { openSession };
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    const ok = await openRouteInNewWindow("/?session=thread-42", "Important Task");
    expect(ok).toBe(true);
    expect(openSession).toHaveBeenCalledWith("/?session=thread-42", "Important Task");
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("falls back to window.open in standalone browser mode", async () => {
    const fakeWin = {} as Window;
    const openSpy = vi.spyOn(window, "open").mockReturnValue(fakeWin);

    const ok = await openRouteInNewWindow("/?room=room-7", "Design Group");
    expect(ok).toBe(true);
    expect(openSpy).toHaveBeenCalledWith(
      new URL("/?room=room-7", window.location.href).toString(),
      "_blank",
      "noopener,noreferrer",
    );
  });
});
