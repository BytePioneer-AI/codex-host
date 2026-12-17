import { describe, expect, it } from "vitest";
import { shouldShowOverlayOpeningNotice } from "../src/client/SessionOpeningNotice.tsx";

const coveringPanels = ["codexhost-roles", "codexhost-plugins"] as const;
const openingStates = ["loading", "error", "idle"] as const;

describe("shouldShowOverlayOpeningNotice", () => {
  it.each(coveringPanels)(
    "shows loading and error while %s covers the conversation",
    (activePanelId) => {
      expect(shouldShowOverlayOpeningNotice(activePanelId, "loading")).toBe(true);
      expect(shouldShowOverlayOpeningNotice(activePanelId, "error")).toBe(true);
      expect(shouldShowOverlayOpeningNotice(activePanelId, "idle")).toBe(false);
    },
  );

  it.each(openingStates)("stays hidden without a covering panel (%s)", (state) => {
    expect(shouldShowOverlayOpeningNotice(null, state)).toBe(false);
  });
});
