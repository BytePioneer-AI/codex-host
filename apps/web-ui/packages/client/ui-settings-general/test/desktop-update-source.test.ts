// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { DesktopUpdateSource } from "../src/client/desktop-update-source.ts";

describe("DesktopUpdateSource waiting-for-idle integration", () => {
  it("reflects host waiting-for-idle events and opens updates section on click", () => {
    const openUpdates = vi.fn();
    const source = new DesktopUpdateSource(undefined, openUpdates);

    window.dispatchEvent(
      new CustomEvent("codexhost:update-waiting-changed", {
        detail: {
          restartWhenIdle: {
            waitingCount: 2,
            autoResume: true,
            requestedAt: "2026-12-28T09:00:00.000Z",
          },
          version: "0.66.0",
        },
      }),
    );

    expect(source.store.getSnapshot().presentation).toEqual({
      phase: "waiting-for-idle",
      waitingCount: 2,
      version: "0.66.0",
    });

    source.open();
    expect(openUpdates).toHaveBeenCalledOnce();

    window.dispatchEvent(
      new CustomEvent("codexhost:update-waiting-changed", {
        detail: { restartWhenIdle: null, version: "0.66.0" },
      }),
    );
    expect(source.store.getSnapshot().presentation).toBeUndefined();

    source.dispose();
  });
});
