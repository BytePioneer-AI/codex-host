import { describe, expect, it, vi } from "vitest";
import type { ISessions, SessionReference } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { SidebarSessionViews } from "../src/client/session-views.ts";

const S1 = "session-1" as SessionId;
const S2 = "session-2" as SessionId;

describe("SidebarSessionViews stale-reference safety", () => {
  it("marks rapidly retired unmounted views as not alive and treats late mount as a no-op", () => {
    const released: SessionId[] = [];
    const sessions = {
      retain: vi.fn((sessionId: SessionId) => ({
        sessionId,
        ready: Promise.resolve(),
        release: vi.fn(() => {
          released.push(sessionId);
        }),
      })),
    } as unknown as ISessions;

    const views = new SidebarSessionViews(sessions);
    views.select(S1);
    const ref1 = views.source.getSnapshot()[0]!.reference as SessionReference;
    expect(views.isAlive(ref1)).toBe(true);

    // Rapid switch before React commits ref1's mount: ref1 retires and releases immediately.
    views.select(S2);
    expect(views.isAlive(ref1)).toBe(false);
    expect(released).toEqual([S1]);

    // Late layout-effect mount on stale ref1 does not throw.
    const cleanup = views.mount(ref1);
    expect(() => cleanup()).not.toThrow();

    const ref2 = views.source.getSnapshot()[0]!.reference as SessionReference;
    expect(views.isAlive(ref2)).toBe(true);
    views.dispose();
    expect(views.isAlive(ref2)).toBe(false);
    expect(released).toEqual([S1, S2]);
  });
});
