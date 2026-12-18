/** Native OS folder chooser for local desktop sessions (fail-closed for remote browsers). */
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { RpcError } from "./transport.ts";

export interface NativePickerCommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly spawnErrorCode?: string | undefined;
  readonly signal?: string | undefined;
  readonly errorMessage?: string | undefined;
}

export type NativePickerRunner = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<NativePickerCommandResult>;

const PICKER_TIMEOUT_MS = 5 * 60_000;

function defaultRunCommand(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<NativePickerCommandResult> {
  return new Promise((done) => {
    execFile(
      command,
      [...args],
      {
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          done({ code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
          return;
        }
        const err = error as NodeJS.ErrnoException & {
          code?: string | number | null;
          signal?: string | null;
        };
        done({
          code: typeof err.code === "number" ? err.code : null,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          ...(typeof err.code === "string" ? { spawnErrorCode: err.code } : {}),
          ...(typeof err.signal === "string" && err.signal ? { signal: err.signal } : {}),
          ...(error.message ? { errorMessage: error.message } : {}),
        });
      },
    );
  });
}

function unavailableError(
  message = "Native folder picker is unavailable in this environment",
): RpcError {
  return new RpcError("directory-picker/unavailable", message, { capability: "native" });
}

/** Build an encoded UTF-16LE PowerShell script that opens the modern Windows folder dialog. */
export function buildWindowsPickerScript(): string {
  // Minimal STA COM wrapper invoking IFileDialog on CLSID_FileOpenDialog with FOS_PICKFOLDERS.
  // Vtable order after IUnknown:
  //   0: Show | 1..5: SetFileTypes, SetFileTypeIndex, GetFileTypeIndex, Advise, Unadvise
  //   6: SetOptions | 7: GetOptions
  //   8..16: SetDefaultFolder, SetFolder, GetFolder, GetCurrentSelection, SetFileName,
  //          GetFileName, SetTitle, SetOkButtonLabel, SetFileNameLabel
  //   17: GetResult
  const script = [
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$code = @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class ChFolderChooser {",
    '  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();',
    '  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] private class DialogClass {}',
    '  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    "  private interface IOpenDialog {",
    "    [PreserveSig] int Show(IntPtr parent);",
    "    void Slot1(); void Slot2(); void Slot3(); void Slot4(); void Slot5();",
    "    void SetOptions(uint opts);",
    "    void GetOptions(out uint opts);",
    "    void Slot8(); void Slot9(); void Slot10(); void Slot11(); void Slot12(); void Slot13(); void Slot14(); void Slot15(); void Slot16();",
    "    void GetResult(out IItem item);",
    "  }",
    '  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    "  private interface IItem {",
    "    void Slot1(); void Slot2();",
    "    void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);",
    "  }",
    "  public static string Pick() {",
    "    var dlg = (IOpenDialog)new DialogClass();",
    "    try {",
    "      uint opts; dlg.GetOptions(out opts);",
    "      dlg.SetOptions(opts | 0x20u | 0x40u | 0x800u | 0x8u);",
    "      int hr = dlg.Show(GetForegroundWindow());",
    "      if (hr == unchecked((int)0x800704C7)) return string.Empty;",
    "      if (hr < 0) Marshal.ThrowExceptionForHR(hr);",
    "      IItem item; dlg.GetResult(out item);",
    "      try {",
    "        string path; item.GetDisplayName(0x80058000u, out path);",
    "        return path ?? string.Empty;",
    "      } finally { Marshal.ReleaseComObject(item); }",
    "    } finally { Marshal.ReleaseComObject(dlg); }",
    "  }",
    "}",
    "'@",
    "Add-Type -TypeDefinition $code -Language CSharp",
    "$selected = [ChFolderChooser]::Pick()",
    "if ($selected) { [Console]::Out.Write($selected) }",
  ].join("\n");
  return Buffer.from(script, "utf16le").toString("base64");
}

function normalizePickedDirectory(raw: string, platform: NodeJS.Platform): string | null {
  const trimmed = raw.replace(/\r?\n$/u, "").trim();
  if (!trimmed) return null;
  if (platform === "darwin" && trimmed.length > 1 && trimmed.endsWith("/")) {
    return trimmed.slice(0, -1);
  }
  return trimmed;
}

export class NativeDirectoryPicker {
  private inFlight = false;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly run: NativePickerRunner;

  constructor(options?: {
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
    readonly run?: NativePickerRunner;
  }) {
    this.platform = options?.platform ?? process.platform;
    this.env = options?.env ?? process.env;
    this.run = options?.run ?? defaultRunCommand;
  }

  async pick(): Promise<string | null> {
    if (this.inFlight) {
      throw new RpcError(
        "directory-picker/busy",
        "A native folder picker dialog is already open.",
        {},
      );
    }
    this.inFlight = true;
    try {
      const picked = await this.pickForPlatform();
      if (picked === null) return null;
      const resolved = resolve(picked);
      if (existsSync(resolved) && statSync(resolved).isDirectory()) return resolved;
      return picked;
    } finally {
      this.inFlight = false;
    }
  }

  private async pickForPlatform(): Promise<string | null> {
    if (this.platform === "win32") {
      const encoded = buildWindowsPickerScript();
      const result = await this.run(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encoded],
        PICKER_TIMEOUT_MS,
      );
      if (result.spawnErrorCode === "ENOENT") {
        throw unavailableError("Windows PowerShell is unavailable for native folder selection");
      }
      if (result.code !== 0) {
        throw new RpcError(
          "directory-picker/failed",
          result.stderr.trim() || result.errorMessage || "Native folder picker failed on Windows",
          {},
        );
      }
      return normalizePickedDirectory(result.stdout, "win32");
    }

    if (this.platform === "darwin") {
      const result = await this.run(
        "osascript",
        ["-e", 'POSIX path of (choose folder with prompt "Select workspace folder")'],
        PICKER_TIMEOUT_MS,
      );
      if (result.spawnErrorCode === "ENOENT") {
        throw unavailableError("osascript is unavailable for native folder selection");
      }
      if (result.code !== 0) {
        if (
          !result.spawnErrorCode &&
          !result.signal &&
          (result.stderr.includes("-128") || /user cancel/iu.test(result.stderr))
        ) {
          return null;
        }
        throw new RpcError(
          "directory-picker/failed",
          result.stderr.trim() || result.errorMessage || "Native folder picker failed on macOS",
          {},
        );
      }
      return normalizePickedDirectory(result.stdout, "darwin");
    }

    if (this.platform === "linux") {
      if (!this.env.DISPLAY && !this.env.WAYLAND_DISPLAY) {
        throw unavailableError("No graphical display is available for native folder selection");
      }
      const zenity = await this.run(
        "zenity",
        ["--file-selection", "--directory", "--title=Select workspace folder"],
        PICKER_TIMEOUT_MS,
      );
      if (zenity.spawnErrorCode !== "ENOENT") {
        if (zenity.code === 0) return normalizePickedDirectory(zenity.stdout, "linux");
        if (zenity.code === 1 && !zenity.spawnErrorCode && !zenity.signal) return null;
        throw new RpcError(
          "directory-picker/failed",
          zenity.stderr.trim() || zenity.errorMessage || "Native folder picker failed",
          {},
        );
      }
      const kdialog = await this.run(
        "kdialog",
        ["--getexistingdirectory", homedir()],
        PICKER_TIMEOUT_MS,
      );
      if (kdialog.spawnErrorCode !== "ENOENT") {
        if (kdialog.code === 0) return normalizePickedDirectory(kdialog.stdout, "linux");
        if (kdialog.code === 1 && !kdialog.spawnErrorCode && !kdialog.signal) return null;
        throw new RpcError(
          "directory-picker/failed",
          kdialog.stderr.trim() || kdialog.errorMessage || "Native folder picker failed",
          {},
        );
      }
      throw unavailableError("Install zenity or kdialog to use the native folder picker on Linux");
    }

    throw unavailableError();
  }
}
