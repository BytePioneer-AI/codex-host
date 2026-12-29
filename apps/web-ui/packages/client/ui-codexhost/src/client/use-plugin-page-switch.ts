import { useEffect, useState } from "react";
import type { HostExtensionInstallation } from "@codexhost/shared-contracts";

/** A page still mounting after this long is shown as it is, with its loading hint. */
const MAX_HOLD_MS = 500;

/**
 * Whether the shown view (`null` is the plugin center) stays on screen while the selected page
 * mounts. A disabled page, or one replaced by a new activation of itself, must leave at once.
 */
export function shouldHoldView(
  shown: HostExtensionInstallation | null,
  selected: HostExtensionInstallation | null,
  pages: readonly HostExtensionInstallation[],
): boolean {
  if (selected === null || selected.id === shown?.id) return false;
  return (
    shown === null ||
    pages.some(
      ({ id, activationId, digest }) =>
        id === shown.id && activationId === shown.activationId && digest === shown.digest,
    )
  );
}

/** Mounts the next plugin page behind the current view, so switching never shows an empty panel. */
export function usePluginPageSwitch(
  selected: HostExtensionInstallation | null,
  pages: readonly HostExtensionInstallation[],
) {
  const [shown, setShown] = useState(selected);
  const hold = shouldHoldView(shown, selected, pages);

  useEffect(() => {
    if (!hold) {
      setShown(selected);
      return;
    }
    const timer = setTimeout(() => setShown(selected), MAX_HOLD_MS);
    return () => clearTimeout(timer);
  }, [hold, selected]);

  return {
    shownPage: hold ? shown : selected,
    pendingPage: hold ? selected : null,
    showPage: setShown,
  };
}
