import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type {
  GroupLocalFileOpenMode,
  GroupRoom,
  GroupsOpenLocalFileResult,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import { isSafeAbsoluteLocalPath, normalizeLocalFilePath } from "./group-attachments.js";

const LOCAL_FILE_OPEN_TIMEOUT_MS = 10_000;
/**
 * Without a desktop-specific opener (i3, sway, ...), xdg-open stays in the foreground until the
 * viewer closes. It exits early when nothing can open the target, so still running means opened.
 */
const XDG_OPEN_SETTLE_MS = 2_000;

export interface GroupLocalFileCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly detached?: boolean;
}

export type GroupLocalFileOpener = (
  spec: GroupLocalFileCommand & { readonly platform: NodeJS.Platform },
) => Promise<void>;

/**
 * Construct an OS-native open/reveal invocation using argument arrays only (`shell: false`).
 * Never invokes a shell interpreter or concatenates user paths into command strings.
 */
export function buildGroupLocalFileOpenCommand(
  realTarget: string,
  mode: GroupLocalFileOpenMode,
  options: { readonly isDirectory: boolean; readonly platform?: NodeJS.Platform },
): GroupLocalFileCommand {
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") {
    return {
      command: "/usr/bin/open",
      args: mode === "reveal" ? ["-R", realTarget] : [realTarget],
    };
  }
  if (platform === "win32") {
    // Explorer opens files via their registered default handler and reveals files with `/select,`
    // without invoking `cmd.exe` shell metacharacter expansion.
    return {
      command: "explorer.exe",
      args: mode === "reveal" && !options.isDirectory ? ["/select,", realTarget] : [realTarget],
      detached: true,
    };
  }
  const target =
    mode === "reveal" && !options.isDirectory ? path.posix.dirname(realTarget) : realTarget;
  return {
    command: "xdg-open",
    args: [target],
  };
}

export function defaultGroupLocalFileOpener(
  spec: GroupLocalFileCommand & { readonly platform: NodeJS.Platform },
): Promise<void> {
  const detached = spec.detached === true;
  const child = spawn(spec.command, [...spec.args], {
    shell: false,
    stdio: "ignore",
    detached,
    windowsHide: !detached,
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  return new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timeout !== undefined) clearTimeout(timeout);
      if (error) rejectPromise(error);
      else resolvePromise();
    };
    child.once("error", (error) => {
      finish(
        new DelegationControlError(
          "INTERNAL_ERROR",
          `Failed to launch local file opener: ${error.message}`,
        ),
      );
    });
    child.once("close", (code) => {
      // Windows Explorer routinely exits with 1 after handing off to an existing shell window.
      const ok =
        code === 0 || (spec.platform === "win32" && spec.command === "explorer.exe" && code === 1);
      if (ok) {
        finish();
      } else {
        finish(
          new DelegationControlError(
            "INTERNAL_ERROR",
            `Local file opener exited with status ${String(code)}`,
          ),
        );
      }
    });
    if (spec.command === "xdg-open") {
      timeout = setTimeout(() => {
        child.unref();
        finish();
      }, XDG_OPEN_SETTLE_MS);
      return;
    }
    timeout = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill failures on already-exited processes.
      }
      finish(new DelegationControlError("INTERNAL_ERROR", "Local file opener timed out"));
    }, LOCAL_FILE_OPEN_TIMEOUT_MS);
  });
}

export interface OpenGroupLocalFileInput {
  readonly room: GroupRoom;
  readonly dataDir: string;
  readonly path: string;
  readonly mode: GroupLocalFileOpenMode;
  readonly line?: number | undefined;
  readonly column?: number | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly opener?: GroupLocalFileOpener | undefined;
}

/**
 * Validate an absolute local path (rejecting control chars, URL schemes, and UNC/device paths)
 * and open or reveal it with a safe non-shell OS launcher invocation.
 */
export async function openGroupLocalFile(
  input: OpenGroupLocalFileInput,
): Promise<GroupsOpenLocalFileResult> {
  const platform = input.platform ?? process.platform;
  if (!isSafeAbsoluteLocalPath(input.path, platform)) {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "A valid absolute local file path is required.",
    );
  }
  const normalizedPath = normalizeLocalFilePath(input.path, platform);

  let realTarget: string;
  try {
    realTarget = await realpath(normalizedPath);
  } catch {
    throw new DelegationControlError("INVALID_ARGUMENT", "Target local file does not exist.");
  }

  let info;
  try {
    info = await stat(realTarget);
  } catch {
    throw new DelegationControlError("INVALID_ARGUMENT", "Target local file does not exist.");
  }
  if (!info.isFile() && !info.isDirectory()) {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "Only regular files and directories can be opened or revealed.",
    );
  }

  const commandSpec = buildGroupLocalFileOpenCommand(realTarget, input.mode, {
    isDirectory: info.isDirectory(),
    platform,
  });
  const opener = input.opener ?? defaultGroupLocalFileOpener;
  await opener({ ...commandSpec, platform });
  return { opened: true };
}
