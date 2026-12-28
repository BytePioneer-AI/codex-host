/** Lightweight CLI installation update summarization shared with the Settings launcher cache. */
import type {
  CodexInstallationState,
  HarnessInstallationState,
  HarnessPluginDescriptor,
} from "@codexhost/shared-contracts";

export interface OpsCliUpdate {
  readonly harnessId: string;
  readonly harnessName: string;
  readonly currentVersion: string;
  readonly latestVersion: string;
  readonly canUpdate: boolean;
  readonly versionKind: "cli" | "application";
  readonly latestVerifiedVersion?: string;
}

export interface HarnessCliCheckInput {
  readonly plugin: Pick<HarnessPluginDescriptor, "id" | "name">;
  readonly state: HarnessInstallationState;
}

export function codexInstallationToCliCheckInput(
  state: CodexInstallationState,
): HarnessCliCheckInput | null {
  if (state.status.status === "notInstalled" || !state.currentVersion) return null;
  const autoUpdatable = state.source === "cli" && state.installChannel === "npm" && state.canUpdate;
  return {
    plugin: { id: "codex", name: "Codex" },
    state: {
      currentVersion: state.currentVersion,
      latestVersion: state.latestVersion,
      ...(state.latestVersionKind ? { latestVersionKind: state.latestVersionKind } : {}),
      updateAvailable: state.updateAvailable,
      canUpdate: autoUpdatable,
      versionKind: state.source === "desktop" ? "application" : "cli",
    },
  };
}

export function summarizeCliUpdates(checks: readonly HarnessCliCheckInput[]): OpsCliUpdate[] {
  return checks
    .filter(
      ({ state }) =>
        state.updateAvailable &&
        state.canUpdate &&
        state.versionKind !== "application" &&
        state.latestVersion.trim().length > 0 &&
        state.latestVersion.toLowerCase() !== "unknown",
    )
    .map(({ plugin, state }) => ({
      harnessId: plugin.id,
      harnessName: plugin.name,
      currentVersion: state.currentVersion,
      latestVersion: state.latestVersion,
      canUpdate: state.canUpdate,
      versionKind: state.versionKind ?? "cli",
      ...(state.latestVerifiedVersion
        ? { latestVerifiedVersion: state.latestVerifiedVersion }
        : {}),
    }))
    .sort((left, right) => left.harnessName.localeCompare(right.harnessName));
}
