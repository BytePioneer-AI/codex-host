/** Minimal catalog update check for sidebar badge polling without pulling Marketplace UI helpers. */
import { compareExtensionVersions } from "@codexhost/shared-contracts/constants";
import type { HostExtensionCatalogEntry, HostExtensionListItem } from "@codexhost/shared-contracts";

export function hasHostCatalogUpdate(
  installed: HostExtensionListItem | undefined,
  catalogEntry: HostExtensionCatalogEntry | undefined,
): boolean {
  if (!installed || installed.state !== "valid" || !catalogEntry) return false;
  return compareExtensionVersions(catalogEntry.version, installed.manifest.version) > 0;
}
