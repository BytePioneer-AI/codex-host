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

  it("prefers the Desktop Shell multi-window bridge when available and surfaces errors", async () => {
    const openSession = vi.fn().mockResolvedValue("session-1");
    window.__codexhostWindows = { openSession };
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    const res = await openRouteInNewWindow("/?session=thread-42", "Important Task");
    expect(res).toEqual({ ok: true });
    expect(openSession).toHaveBeenCalledWith("/?session=thread-42", "Important Task");
    expect(openSpy).not.toHaveBeenCalled();

    openSession.mockRejectedValueOnce(
      new Error("Cannot open more than 12 separate session windows at once"),
    );
    const failed = await openRouteInNewWindow("/?session=thread-43", "Overflow");
    expect(failed).toEqual({
      ok: false,
      error: "Cannot open more than 12 separate session windows at once",
    });
  });

  it("falls back to window.open in standalone browser mode without failing on null noopener return", async () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    const res = await openRouteInNewWindow("/?room=room-7", "Design Group");
    expect(res).toEqual({ ok: true });
    expect(openSpy).toHaveBeenCalledWith(
      new URL("/?room=room-7", window.location.href).toString(),
      "_blank",
      "noopener,noreferrer",
    );
  });
});
