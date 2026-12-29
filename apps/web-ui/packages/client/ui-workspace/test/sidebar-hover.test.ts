import { afterEach, describe, expect, it } from "vitest";
import {
  isPointerInHoverGraceZone,
  resolveHoveredRowAtPoint,
} from "../src/client/rows/sidebar-hover.ts";
import {
  formatSessionListErrorDetail,
  isInitialSessionListError,
  shouldShowPendingSessionSkeleton,
} from "../src/client/rows/SessionListError.tsx";

interface RectBox {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

interface MockNode {
  readonly dataset?: { readonly rowKey?: string };
  readonly isConnected?: boolean;
  closest?: (selector: string) => MockNode | null;
  getBoundingClientRect?: () => DOMRect;
}

function makeDomRect(rect: RectBox): DOMRect {
  return {
    ...rect,
    x: rect.left,
    y: rect.top,
    width: rect.right - rect.left,
    height: rect.bottom - rect.top,
    toJSON: () => rect,
  } as DOMRect;
}

function makeRow(rowKey: string, rect?: RectBox, connected = true): HTMLElement {
  const row: MockNode = {
    dataset: { rowKey },
    isConnected: connected,
    closest: (selector: string) => (selector === "[data-row-key]" ? row : null),
    getBoundingClientRect: () =>
      makeDomRect(rect ?? { left: 8, right: 240, top: 100, bottom: 130 }),
  };
  return row as unknown as HTMLElement;
}

function makeChild(parentRow: HTMLElement | null): HTMLElement {
  const child: MockNode = {
    closest: (selector: string) =>
      selector === "[data-row-key]" ? (parentRow as unknown as MockNode | null) : null,
  };
  return child as unknown as HTMLElement;
}

function makeList(
  contained: readonly HTMLElement[],
  options?: { readonly rows?: readonly HTMLElement[]; readonly rect?: RectBox },
): HTMLElement {
  const set = new Set<unknown>(contained);
  const rows = options?.rows ?? contained;
  const listRect = makeDomRect(options?.rect ?? { left: 4, right: 252, top: 60, bottom: 500 });
  return {
    contains: (node: unknown) => set.has(node),
    getBoundingClientRect: () => listRect,
    querySelectorAll: (selector: string) => (selector === "[data-row-key]" ? rows : []),
  } as unknown as HTMLElement;
}

const originalDocument = globalThis.document;

afterEach(() => {
  if (originalDocument === undefined) {
    Reflect.deleteProperty(globalThis, "document");
  } else {
    globalThis.document = originalDocument;
  }
});

function setHitTarget(hit: HTMLElement | null): void {
  globalThis.document = {
    elementFromPoint: () => hit,
  } as unknown as Document;
}

describe("resolveHoveredRowAtPoint", () => {
  it("finds the row under a stationary pointer, including nested action buttons", () => {
    const rowB = makeRow("session:b");
    const btnB = makeChild(rowB);
    const list = makeList([rowB, btnB]);
    setHitTarget(btnB);

    expect(resolveHoveredRowAtPoint(list, { x: 180, y: 120 }, new Map())).toBe(rowB);
  });

  it("ignores overlays outside the list, empty placeholders, and animating rows", () => {
    const emptyRow = makeRow("empty:recent");
    const emptyChild = makeChild(emptyRow);
    const rowB = makeRow("session:b");
    const labelB = makeChild(rowB);
    const outsideMenuItem = makeChild(null);
    const list = makeList([emptyRow, emptyChild, rowB, labelB]);

    // Covered by an open dropdown / modal outside the list
    setHitTarget(outsideMenuItem);
    expect(resolveHoveredRowAtPoint(list, { x: 180, y: 120 }, new Map())).toBeNull();

    // Empty placeholder row
    setHitTarget(emptyChild);
    expect(resolveHoveredRowAtPoint(list, { x: 180, y: 120 }, new Map())).toBeNull();

    // Row still mid-FLIP animation (supports both Map and Set)
    setHitTarget(labelB);
    const animating = new Map<HTMLElement, Animation>([[rowB, {} as Animation]]);
    expect(resolveHoveredRowAtPoint(list, { x: 180, y: 120 }, animating)).toBeNull();
    expect(resolveHoveredRowAtPoint(list, { x: 180, y: 120 }, new Set([rowB]))).toBeNull();

    // Once animation finishes, row is eligible again
    expect(resolveHoveredRowAtPoint(list, { x: 180, y: 120 }, new Map())).toBe(rowB);

    // Null point or missing list
    expect(resolveHoveredRowAtPoint(list, null, new Map())).toBeNull();
    expect(resolveHoveredRowAtPoint(null, { x: 10, y: 10 }, new Map())).toBeNull();
  });
});

describe("isPointerInHoverGraceZone", () => {
  it("holds hover across 1px row gaps and the 12px pinned section gap in both directions", () => {
    const pinnedTop = makeRow("session:pinned-1", { left: 8, right: 240, top: 100, bottom: 130 });
    const pinnedBottom = makeRow("session:pinned-2", {
      left: 8,
      right: 240,
      top: 131,
      bottom: 161,
    });
    const nextHeading = makeRow("section:workspaces", {
      left: 8,
      right: 240,
      top: 173,
      bottom: 201,
    });
    const list = makeList([pinnedTop, pinnedBottom, nextHeading]);

    // 1px inter-row gap
    expect(isPointerInHoverGraceZone(list, pinnedTop, { x: 120, y: 130.5 })).toBe(true);
    expect(isPointerInHoverGraceZone(list, pinnedBottom, { x: 120, y: 130.5 })).toBe(true);

    // 12px gap below pinned section while moving down or back up
    expect(isPointerInHoverGraceZone(list, pinnedBottom, { x: 120, y: 166 })).toBe(true);
    expect(isPointerInHoverGraceZone(list, pinnedBottom, { x: 120, y: 172 })).toBe(true);
    expect(isPointerInHoverGraceZone(list, nextHeading, { x: 120, y: 166 })).toBe(true);
  });

  it("holds hover when grazing the trailing scrollbar gutter right of the row inside the tree", () => {
    const pinned = makeRow("session:pinned-1", { left: 8, right: 240, top: 100, bottom: 130 });
    const list = makeList([pinned], { rect: { left: 4, right: 248, top: 60, bottom: 400 } });

    // Inside the 8px trailing scrollbar gutter (x in (240, 248])
    expect(isPointerInHoverGraceZone(list, pinned, { x: 241, y: 115 })).toBe(true);
    expect(isPointerInHoverGraceZone(list, pinned, { x: 248, y: 115 })).toBe(true);

    // Beyond tree right edge or left of the row
    expect(isPointerInHoverGraceZone(list, pinned, { x: 249, y: 115 })).toBe(false);
    expect(isPointerInHoverGraceZone(list, pinned, { x: 6, y: 115 })).toBe(false);
  });

  it("releases immediately in open whitespace, oversized gaps, or disconnected rows", () => {
    const first = makeRow("session:first", { left: 8, right: 240, top: 100, bottom: 130 });
    const empty = makeRow("empty:gap", { left: 8, right: 240, top: 132, bottom: 162 });
    const farNext = makeRow("session:far", { left: 8, right: 240, top: 170, bottom: 200 });
    const disconnected = makeRow(
      "session:gone",
      { left: 8, right: 240, top: 100, bottom: 130 },
      false,
    );
    const list = makeList([first, empty, farNext]);

    // Open whitespace above the first row and below the last row
    expect(isPointerInHoverGraceZone(list, first, { x: 120, y: 95 })).toBe(false);
    expect(isPointerInHoverGraceZone(list, farNext, { x: 120, y: 205 })).toBe(false);
    expect(isPointerInHoverGraceZone(list, farNext, { x: 120, y: 260 })).toBe(false);

    // Gap larger than maxSectionGapPx (40px between first and farNext, ignoring empty placeholder)
    expect(isPointerInHoverGraceZone(list, first, { x: 120, y: 140 })).toBe(false);

    // Disconnected or missing inputs
    expect(isPointerInHoverGraceZone(list, disconnected, { x: 120, y: 115 })).toBe(false);
    expect(isPointerInHoverGraceZone(list, null, { x: 120, y: 115 })).toBe(false);
    expect(isPointerInHoverGraceZone(null, first, { x: 120, y: 115 })).toBe(false);
  });
});

describe("SessionListError view-state helpers", () => {
  it("hides the pending skeleton when initial load fails and restores it while retrying", () => {
    expect(
      shouldShowPendingSessionSkeleton(true, { phase: "pending", loading: true, listError: null }),
    ).toBe(true);
    expect(
      shouldShowPendingSessionSkeleton(true, {
        phase: "pending",
        loading: false,
        listError:
          "client api: session/list failed: transport failure for /api/session/list: HTTP 503",
      }),
    ).toBe(false);
    expect(
      shouldShowPendingSessionSkeleton(true, {
        phase: "pending",
        loading: true,
        listError: "client api: session/list failed: HTTP 503",
      }),
    ).toBe(true);
    expect(
      shouldShowPendingSessionSkeleton(true, { phase: "ready", loading: true, listError: null }),
    ).toBe(false);
    expect(
      shouldShowPendingSessionSkeleton(false, { phase: "pending", loading: true, listError: null }),
    ).toBe(false);
  });

  it("identifies initial pending list errors and condenses transport messages", () => {
    expect(isInitialSessionListError({ phase: "pending", listError: "HTTP 503" })).toBe(true);
    expect(isInitialSessionListError({ phase: "pending", listError: null })).toBe(false);
    expect(isInitialSessionListError({ phase: "ready", listError: "HTTP 503" })).toBe(false);

    expect(
      formatSessionListErrorDetail(
        "client api: session/list failed: transport failure for /api/session/list: HTTP 503",
      ),
    ).toBe("HTTP 503");
    expect(formatSessionListErrorDetail("client api: session/list failed: Load failed")).toBe(
      "Load failed",
    );
  });
});
