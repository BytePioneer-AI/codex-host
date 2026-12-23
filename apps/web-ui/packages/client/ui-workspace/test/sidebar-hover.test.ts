import { afterEach, describe, expect, it } from "vitest";
import { isPointerInRowGap, resolveHoveredRowAtPoint } from "../src/client/rows/sidebar-hover.ts";

interface MockNode {
  readonly dataset?: { readonly rowKey?: string };
  closest?: (selector: string) => MockNode | null;
}

function makeRow(rowKey: string): HTMLElement {
  const row: MockNode = {
    dataset: { rowKey },
    closest: (selector: string) => (selector === "[data-row-key]" ? row : null),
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

function makeList(contained: readonly HTMLElement[]): HTMLElement {
  const set = new Set<unknown>(contained);
  return {
    contains: (node: unknown) => set.has(node),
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

    // Row still mid-FLIP animation
    setHitTarget(labelB);
    const animating = new Map<HTMLElement, Animation>([[rowB, {} as Animation]]);
    expect(resolveHoveredRowAtPoint(list, { x: 180, y: 120 }, animating)).toBeNull();

    // Once animation finishes, row is eligible again
    expect(resolveHoveredRowAtPoint(list, { x: 180, y: 120 }, new Map())).toBe(rowB);

    // Null point or missing list
    expect(resolveHoveredRowAtPoint(list, null, new Map())).toBeNull();
    expect(resolveHoveredRowAtPoint(null, { x: 10, y: 10 }, new Map())).toBeNull();
  });
});

describe("isPointerInRowGap", () => {
  function makeRectRow(
    rect: { left: number; right: number; top: number; bottom: number },
    connected = true,
  ): HTMLElement {
    return {
      isConnected: connected,
      getBoundingClientRect: () => ({
        ...rect,
        width: rect.right - rect.left,
        height: rect.bottom - rect.top,
      }),
    } as unknown as HTMLElement;
  }

  it("keeps hover active across the 1px gap directly above or below the row", () => {
    const row = makeRectRow({ left: 8, right: 240, top: 100, bottom: 130 });
    expect(isPointerInRowGap(row, { x: 120, y: 131 })).toBe(true);
    expect(isPointerInRowGap(row, { x: 120, y: 99 })).toBe(true);
  });

  it("releases hover when leaving horizontally, far vertically, or disconnected", () => {
    const row = makeRectRow({ left: 8, right: 240, top: 100, bottom: 130 });
    expect(isPointerInRowGap(row, { x: 2, y: 131 })).toBe(false);
    expect(isPointerInRowGap(row, { x: 120, y: 140 })).toBe(false);
    expect(
      isPointerInRowGap(makeRectRow({ left: 8, right: 240, top: 100, bottom: 130 }, false), {
        x: 120,
        y: 131,
      }),
    ).toBe(false);
    expect(isPointerInRowGap(null, { x: 120, y: 131 })).toBe(false);
  });
});
