import { describe, expect, it } from "vitest";
import {
  resolveSessionSplitDropZone,
  SESSION_DRAG_MIME,
  SPLIT_LEFT_ZONE_RATIO,
  SPLIT_RIGHT_ZONE_START_RATIO,
} from "../src/client/split/drop-zones.ts";
import type { RectLike } from "../src/client/split/state.ts";

function rect(left: number, top: number, width: number, height: number): RectLike {
  return { left, top, right: left + width, bottom: top + height, width, height };
}

describe("session drag-to-split drop zone resolution", () => {
  const workspace = rect(100, 40, 1000, 700);

  it("uses the expected custom MIME type", () => {
    expect(SESSION_DRAG_MIME).toBe("application/x-codexhost-session-id");
  });

  it("maps left region, narrow center band, and right region accurately", () => {
    const midY = workspace.top + workspace.height / 2;

    // Left zone: [0, 38%)
    expect(
      resolveSessionSplitDropZone({
        clientX: workspace.left,
        clientY: midY,
        containerRect: workspace,
        maxPanes: 2,
      }),
    ).toBe("split-left");
    expect(
      resolveSessionSplitDropZone({
        clientX: workspace.left + workspace.width * SPLIT_LEFT_ZONE_RATIO - 1,
        clientY: midY,
        containerRect: workspace,
        maxPanes: 2,
      }),
    ).toBe("split-left");

    // Center narrow band: [38%, 62%]
    expect(
      resolveSessionSplitDropZone({
        clientX: workspace.left + workspace.width * SPLIT_LEFT_ZONE_RATIO,
        clientY: midY,
        containerRect: workspace,
        maxPanes: 2,
      }),
    ).toBe("center");
    expect(
      resolveSessionSplitDropZone({
        clientX: workspace.left + workspace.width * 0.5,
        clientY: midY,
        containerRect: workspace,
        maxPanes: 3,
      }),
    ).toBe("center");
    expect(
      resolveSessionSplitDropZone({
        clientX: workspace.left + workspace.width * SPLIT_RIGHT_ZONE_START_RATIO,
        clientY: midY,
        containerRect: workspace,
        maxPanes: 2,
      }),
    ).toBe("center");

    // Right zone: (62%, 100%]
    expect(
      resolveSessionSplitDropZone({
        clientX: workspace.left + workspace.width * SPLIT_RIGHT_ZONE_START_RATIO + 1,
        clientY: midY,
        containerRect: workspace,
        maxPanes: 2,
      }),
    ).toBe("split-right");
    expect(
      resolveSessionSplitDropZone({
        clientX: workspace.right,
        clientY: midY,
        containerRect: workspace,
        maxPanes: 2,
      }),
    ).toBe("split-right");
  });

  it("returns null when split is unavailable, container is degenerate, or pointer is outside", () => {
    const midX = workspace.left + workspace.width / 2;
    const midY = workspace.top + workspace.height / 2;

    // splitMaxPanes < 2 disables drop zones completely.
    expect(
      resolveSessionSplitDropZone({
        clientX: workspace.left + 50,
        clientY: midY,
        containerRect: workspace,
        maxPanes: 1,
      }),
    ).toBeNull();
    expect(
      resolveSessionSplitDropZone({
        clientX: workspace.right - 50,
        clientY: midY,
        containerRect: workspace,
        maxPanes: 0,
      }),
    ).toBeNull();

    // Outside container bounds on all four edges.
    expect(
      resolveSessionSplitDropZone({
        clientX: workspace.left - 1,
        clientY: midY,
        containerRect: workspace,
        maxPanes: 2,
      }),
    ).toBeNull();
    expect(
      resolveSessionSplitDropZone({
        clientX: workspace.right + 1,
        clientY: midY,
        containerRect: workspace,
        maxPanes: 2,
      }),
    ).toBeNull();
    expect(
      resolveSessionSplitDropZone({
        clientX: midX,
        clientY: workspace.top - 1,
        containerRect: workspace,
        maxPanes: 2,
      }),
    ).toBeNull();
    expect(
      resolveSessionSplitDropZone({
        clientX: midX,
        clientY: workspace.bottom + 1,
        containerRect: workspace,
        maxPanes: 2,
      }),
    ).toBeNull();

    // Zero-sized rect.
    expect(
      resolveSessionSplitDropZone({
        clientX: 100,
        clientY: 40,
        containerRect: rect(100, 40, 0, 700),
        maxPanes: 2,
      }),
    ).toBeNull();
  });
});
