import { describe, expect, it } from "vitest";
import { canOpenSessionInSplit } from "../src/client/split-pane-action.tsx";

describe("canOpenSessionInSplit", () => {
  it("allows active, unarchived, non-blank sessions not currently visible when maxPanes >= 2", () => {
    expect(
      canOpenSessionInSplit({
        maxPanes: 2,
        archived: false,
        session: { blank: false, retainedBy: {} },
      }),
    ).toBe(true);
  });

  it("rejects narrow viewports, archived, blank, or already-open main/split sessions", () => {
    expect(
      canOpenSessionInSplit({
        maxPanes: 1,
        archived: false,
        session: { blank: false, retainedBy: {} },
      }),
    ).toBe(false);
    expect(
      canOpenSessionInSplit({
        maxPanes: 2,
        archived: true,
        session: { blank: false, retainedBy: {} },
      }),
    ).toBe(false);
    expect(
      canOpenSessionInSplit({
        maxPanes: 2,
        archived: false,
        session: { blank: true, retainedBy: {} },
      }),
    ).toBe(false);
    expect(
      canOpenSessionInSplit({
        maxPanes: 2,
        archived: false,
        session: { blank: false, retainedBy: { mainView: 1 } },
      }),
    ).toBe(false);
    expect(
      canOpenSessionInSplit({
        maxPanes: 2,
        archived: false,
        session: { blank: false, retainedBy: { splitPane: 1 } },
      }),
    ).toBe(false);
    expect(
      canOpenSessionInSplit({
        maxPanes: 2,
        archived: false,
        session: undefined,
      }),
    ).toBe(false);
  });
});
