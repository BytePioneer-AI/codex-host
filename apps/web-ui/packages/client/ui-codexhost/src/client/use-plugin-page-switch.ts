import { useCallback, useEffect, useReducer } from "react";
import type { HostExtensionInstallation } from "@codexhost/shared-contracts";

/** A page still mounting after this long is shown as it is, with the loading hint. */
const MAX_HOLD_MS = 500;

export type PluginPageIdentity = Pick<HostExtensionInstallation, "id" | "activationId" | "digest">;

/** Names one activation of a page; every Host snapshot lists it again as a new object. */
export const pluginPageKey = ({ id, activationId, digest }: PluginPageIdentity) =>
  `${id}:${activationId}:${digest}`;

/**
 * Mounts the next plugin page behind the current view, so switching never shows an empty panel.
 * Going back to the plugin center applies at once, and so does leaving a page that was disabled
 * or replaced by a new activation.
 */
export function usePluginPageSwitch(
  selected: HostExtensionInstallation | null,
  pages: readonly HostExtensionInstallation[],
) {
  const selectedKey = selected && pluginPageKey(selected);
  // null is the plugin center. Only the selected page can be shown: a slow page left behind may
  // still finish mounting, and must not take the panel back.
  const [shownKey, show] = useReducer(
    (current: string | null, key: string | null) => (key === selectedKey ? key : current),
    selectedKey,
  );
  const shown = pages.find((page) => pluginPageKey(page) === shownKey) ?? null;
  const hold =
    selected !== null && selected.id !== shown?.id && (shownKey === null || shown !== null);

  useEffect(() => {
    if (!hold) {
      show(selectedKey);
      return;
    }
    const timer = setTimeout(() => show(selectedKey), MAX_HOLD_MS);
    return () => clearTimeout(timer);
  }, [hold, selectedKey]);

  const showPage = useCallback((page: PluginPageIdentity) => show(pluginPageKey(page)), []);

  return { shownPage: hold ? shown : selected, pendingPage: hold ? selected : null, showPage };
}
