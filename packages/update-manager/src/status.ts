import {
  npmDownloadProgressSchema,
  updateRollbackSchema,
  updateServiceRecoverySchema,
  type UpdateStatus,
} from "@codexhost/shared-contracts";

import type { NpmDownloadProgress } from "./npm-registry.js";

export const STATUS_SCHEMA_VERSION = 1;
export const SEMVER_PATTERN =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
export const INTERRUPTED_UPDATE_PHASES: ReadonlySet<BackgroundUpdatePhase> = new Set([
  "waiting-for-exit",
  "installing",
  "restarting",
]);
export const INTERRUPTED_UPDATE_ERROR_PREFIX = "Background Updater stopped unexpectedly during";

export function isInterruptedUpdatePhase(phase: BackgroundUpdatePhase): boolean {
  return INTERRUPTED_UPDATE_PHASES.has(phase);
}

export function buildInterruptedUpdateStatus(
  status: BackgroundUpdateStatus,
  options: { updaterLogPath?: string } = {},
): BackgroundUpdateStatus {
  const logSuffix = options.updaterLogPath ? `; updater log: ${options.updaterLogPath}` : "";
  return {
    ...status,
    phase: "failed",
    error: `${INTERRUPTED_UPDATE_ERROR_PREFIX} ${status.phase}; retry the update${logSuffix}`,
  };
}

export type BackgroundUpdateInstallation =
  "npm" | "windows-installer" | "macos-dmg" | "linux-archive";
export type BackgroundUpdatePhase =
  | "prepared"
  | "downloading"
  | "waiting-for-exit"
  | "installing"
  | "restarting"
  | "succeeded"
  | "failed";

export interface BackgroundUpdateStatus extends Pick<UpdateStatus, "rollback" | "serviceRecovery"> {
  schemaVersion: 1;
  version: string;
  installation: BackgroundUpdateInstallation;
  phase: BackgroundUpdatePhase;
  updatedAt: number;
  downloadedBytes?: number;
  totalBytes?: number;
  npmDownload?: NpmDownloadProgress;
  error?: string;
  serviceStopOutput?: string;
}

export function requireSemanticVersion(value: string): string {
  if (!SEMVER_PATTERN.test(value)) throw new Error("update version must be valid semantic version");
  return value;
}

export function parseUpdateStatus(value: unknown): BackgroundUpdateStatus {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("background update status must be an object");
  }
  const status = value as Record<string, unknown>;
  const allowed = [
    "downloadedBytes",
    "error",
    "installation",
    "npmDownload",
    "phase",
    "rollback",
    "schemaVersion",
    "serviceRecovery",
    "serviceStopOutput",
    "totalBytes",
    "updatedAt",
    "version",
  ];
  if (Object.keys(status).some((key) => !allowed.includes(key))) {
    throw new Error("background update status contains unknown fields");
  }
  if (
    status.schemaVersion !== STATUS_SCHEMA_VERSION ||
    typeof status.version !== "string" ||
    !SEMVER_PATTERN.test(status.version) ||
    !["npm", "windows-installer", "macos-dmg", "linux-archive"].includes(
      String(status.installation),
    ) ||
    ![
      "prepared",
      "downloading",
      "waiting-for-exit",
      "installing",
      "restarting",
      "succeeded",
      "failed",
    ].includes(String(status.phase)) ||
    !Number.isSafeInteger(status.updatedAt) ||
    (status.downloadedBytes !== undefined &&
      (typeof status.downloadedBytes !== "number" ||
        !Number.isSafeInteger(status.downloadedBytes) ||
        status.downloadedBytes < 0)) ||
    (status.totalBytes !== undefined &&
      (typeof status.totalBytes !== "number" ||
        !Number.isSafeInteger(status.totalBytes) ||
        status.totalBytes <= 0)) ||
    (typeof status.downloadedBytes === "number" &&
      typeof status.totalBytes === "number" &&
      status.downloadedBytes > status.totalBytes) ||
    (status.npmDownload !== undefined &&
      !npmDownloadProgressSchema.safeParse(status.npmDownload).success) ||
    (status.rollback !== undefined && !updateRollbackSchema.safeParse(status.rollback).success) ||
    (status.serviceRecovery !== undefined &&
      !updateServiceRecoverySchema.safeParse(status.serviceRecovery).success) ||
    (status.error !== undefined && typeof status.error !== "string") ||
    (status.serviceStopOutput !== undefined && typeof status.serviceStopOutput !== "string")
  ) {
    throw new Error("background update status is invalid");
  }
  return status as unknown as BackgroundUpdateStatus;
}
