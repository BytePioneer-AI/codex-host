import { describe, expect, it } from "vitest";
import { resolveHandoffPoint } from "../src/client/handoff.ts";

describe("resolveHandoffPoint", () => {
  it("distinguishes running turns from stopped or unloaded sessions before any Turn finishes", () => {
    expect(resolveHandoffPoint(undefined, undefined)).toEqual({ status: "unavailable" });
    expect(
      resolveHandoffPoint(
        { openState: "loading", running: false },
        { hasMore: false, entries: [] },
      ),
    ).toEqual({
      status: "unavailable",
    });
    expect(
      resolveHandoffPoint({ openState: "loading", running: true }, { hasMore: false, entries: [] }),
    ).toEqual({
      status: "pending",
    });
    expect(
      resolveHandoffPoint(
        { openState: "open", running: true },
        { hasMore: false, entries: [{ event: { type: "turn/start", seq: 1 } }] },
      ),
    ).toEqual({ status: "pending" });
    expect(
      resolveHandoffPoint({ openState: "open", running: false }, { hasMore: false, entries: [] }),
    ).toEqual({ status: "unavailable" });
    expect(
      resolveHandoffPoint(
        { openState: "open", running: false },
        { hasMore: false, entries: [{ event: { type: "turn/start", seq: 1 } }] },
      ),
    ).toEqual({ status: "unavailable" });
  });

  it.each(["completed", "unknown", "aborted", "interrupted", "error"])(
    "accepts a settled %s end in a single-Turn history",
    (kind) => {
      expect(
        resolveHandoffPoint(
          { openState: "open", running: false },
          {
            hasMore: false,
            entries: [{ event: { type: "turn/end", seq: 4, data: { reason: { kind } } } }],
          },
        ),
      ).toEqual({ status: "ready" });
    },
  );

  it("is ready without an explicit cut when an earlier Turn ended while a new Turn is running", () => {
    expect(
      resolveHandoffPoint(
        { openState: "open", running: true },
        {
          hasMore: false,
          entries: [
            { event: { type: "turn/start", seq: 1 } },
            { event: { type: "turn/end", seq: 4, data: { reason: { kind: "completed" } } } },
            { event: { type: "turn/start", seq: 5 } },
          ],
        },
      ),
    ).toEqual({ status: "ready" });
  });

  it("is ready at the latest settled error or aborted Turn without backtracking", () => {
    expect(
      resolveHandoffPoint(
        { openState: "open", running: false },
        {
          hasMore: false,
          entries: [
            { event: { type: "turn/end", seq: 10, data: { reason: { kind: "completed" } } } },
            { event: { type: "turn/end", seq: 20, data: { reason: { kind: "error" } } } },
          ],
        },
      ),
    ).toEqual({ status: "ready" });
  });

  it("remains ready when older pages exist outside the loaded window", () => {
    expect(
      resolveHandoffPoint(
        { openState: "open", running: false },
        {
          hasMore: true,
          entries: [{ event: { type: "turn/start", seq: 20 } }],
        },
      ),
    ).toEqual({ status: "ready" });
  });
});
