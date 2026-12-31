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

  it.each(["completed", "unknown", "max-tokens", "aborted", "interrupted", "error"])(
    "accepts a %s end in a single-Turn history",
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

  it.each(["completed", "aborted", "interrupted", "error"])(
    "is ready without an explicit cut when the latest ended Turn is %s and a retry is running",
    (kind) => {
      expect(
        resolveHandoffPoint(
          { openState: "open", running: true },
          {
            hasMore: false,
            entries: [
              { event: { type: "turn/start", seq: 1 } },
              { event: { type: "turn/end", seq: 4, data: { reason: { kind } } } },
              { event: { type: "turn/start", seq: 5 } },
            ],
          },
        ),
      ).toEqual({ status: "ready" });
    },
  );

  it.each(["aborted", "interrupted", "error", "max-tokens"])(
    "keeps the latest %s end instead of falling back to an earlier completed Turn",
    (latestKind) => {
      expect(
        resolveHandoffPoint(
          { openState: "open", running: false },
          {
            hasMore: false,
            entries: [
              { event: { type: "turn/end", seq: 10, data: { reason: { kind: "completed" } } } },
              { event: { type: "turn/end", seq: 20, data: { reason: { kind: latestKind } } } },
            ],
          },
        ),
      ).toEqual({ status: "ready" });
    },
  );

  it.each(["completed", "unknown"])(
    "cuts at the previous %s end after an ineligible trailing end",
    (kind) => {
      expect(
        resolveHandoffPoint(
          { openState: "open", running: false },
          {
            hasMore: false,
            entries: [
              { event: { type: "turn/end", seq: 10, data: { reason: { kind } } } },
              { event: { type: "turn/end", seq: 20, data: { reason: { kind: "blocked" } } } },
            ],
          },
        ),
      ).toEqual({ status: "ready", atSeq: 10 });
    },
  );

  it("distinguishes ineligible-only histories from a running retry", () => {
    expect(
      resolveHandoffPoint(
        { openState: "open", running: false },
        {
          hasMore: false,
          entries: [
            { event: { type: "turn/end", seq: 20, data: { reason: { kind: "blocked" } } } },
          ],
        },
      ),
    ).toEqual({ status: "unavailable" });

    expect(
      resolveHandoffPoint(
        { openState: "open", running: false },
        {
          hasMore: false,
          entries: [{ event: { type: "turn/end", seq: 20, data: {} } }],
        },
      ),
    ).toEqual({ status: "unavailable" });

    expect(
      resolveHandoffPoint(
        { openState: "open", running: true },
        {
          hasMore: false,
          entries: [
            { event: { type: "turn/end", seq: 20, data: { reason: { kind: "blocked" } } } },
            { event: { type: "turn/start", seq: 21 } },
          ],
        },
      ),
    ).toEqual({ status: "pending" });
  });

  it("remains ready when older pages exist outside the loaded window", () => {
    expect(
      resolveHandoffPoint(
        { openState: "open", running: false },
        {
          hasMore: true,
          entries: [
            { event: { type: "turn/end", seq: 20, data: { reason: { kind: "blocked" } } } },
          ],
        },
      ),
    ).toEqual({ status: "ready" });
  });
});
