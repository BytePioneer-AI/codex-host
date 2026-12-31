import fs from "node:fs";

import type { BrowserWindow, OpenDialogOptions, OpenDialogReturnValue } from "electron";

import type { PickDirectoryOptions } from "../../shared/contracts.js";

const MAX_PICK_DIRECTORY_PATH_LEN = 4096;
const MAX_PICK_DIRECTORY_TITLE_LEN = 256;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export interface NativeDirectoryPickerDeps {
  getMainWindow(): BrowserWindow | null;
  showOpenDialog(
    browserWindow: BrowserWindow,
    options: OpenDialogOptions,
  ): Promise<OpenDialogReturnValue>;
  showOpenDialogWithoutOwner(options: OpenDialogOptions): Promise<OpenDialogReturnValue>;
  pathExists?(candidate: string): boolean;
}

function sanitizeOptionalText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen || CONTROL_CHAR_PATTERN.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/**
 * Cross-platform native folder picker backed by Electron's `dialog.showOpenDialog`
 * (macOS `NSOpenPanel`, Windows `IFileDialog`, Linux GTK / XDG Desktop Portal).
 * Enforces a single-flight lock so concurrent calls never stack OS modal panels.
 */
export function createNativeDirectoryPicker(
  deps: NativeDirectoryPickerDeps,
): (options?: PickDirectoryOptions) => Promise<string | null> {
  const pathExists = deps.pathExists ?? ((candidate: string) => fs.existsSync(candidate));
  let inFlight = false;

  return async (options?: PickDirectoryOptions): Promise<string | null> => {
    if (inFlight) {
      return null;
    }
    inFlight = true;
    try {
      const candidatePath = sanitizeOptionalText(options?.defaultPath, MAX_PICK_DIRECTORY_PATH_LEN);
      let defaultPath: string | undefined;
      if (candidatePath !== undefined) {
        try {
          if (pathExists(candidatePath)) {
            defaultPath = candidatePath;
          }
        } catch {
          defaultPath = undefined;
        }
      }
      const title = sanitizeOptionalText(options?.title, MAX_PICK_DIRECTORY_TITLE_LEN);
      const dialogOptions: OpenDialogOptions = {
        properties: ["openDirectory", "createDirectory"],
        ...(defaultPath ? { defaultPath } : {}),
        ...(title ? { title } : {}),
      };
      const owner = deps.getMainWindow();
      const result =
        owner && !owner.isDestroyed()
          ? await deps.showOpenDialog(owner, dialogOptions)
          : await deps.showOpenDialogWithoutOwner(dialogOptions);
      if (result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
        return null;
      }
      const picked = result.filePaths[0];
      return typeof picked === "string" && picked.length > 0 ? picked : null;
    } finally {
      inFlight = false;
    }
  };
}
