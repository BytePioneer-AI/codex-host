import { createRequire } from "node:module";
import path from "node:path";

import type { ShellCoreHostContext } from "../../shared/contracts.js";
import { isLiveWebDocument } from "../core/security.js";
import type { ShellWindowLookup } from "../core/types.js";

const ASFW_ANY = 0xffffffff;
type AllowSetForegroundWindow = (processId: number) => number;

function koffiDirectory(launcher: string | null): string {
  // npm and installer shells live in different places but share <root>/bin/codexhost.exe.
  const bin = launcher && path.dirname(launcher);
  if (bin && path.isAbsolute(bin) && path.basename(bin).toLowerCase() === "bin") {
    return path.join(bin, "../app/web-modules/node_modules/koffi");
  }
  // In a checkout, resolve only the workspace dependency, never a package from cwd.
  if (__dirname.endsWith(path.join("apps", "desktop-shell", "dist", "main"))) {
    return path.join(__dirname, "../../../../node_modules/koffi");
  }
  if (__dirname.endsWith(path.join("apps", "desktop-shell", "src", "main", "native"))) {
    return path.join(__dirname, "../../../../../node_modules/koffi");
  }
  throw new Error("Unknown desktop shell layout");
}

function loadForegroundBinding(launcher: string | null): AllowSetForegroundWindow {
  const koffi = createRequire(__filename)(koffiDirectory(launcher)) as {
    load(name: string): { func(signature: string): AllowSetForegroundWindow };
  };
  return koffi
    .load("user32.dll")
    .func("int __stdcall AllowSetForegroundWindow(uint32_t processId)");
}

export function createWindowsForegroundHandoff(
  host: ShellCoreHostContext,
  getMainWindow: ShellWindowLookup["getMainWindow"],
): () => boolean {
  let allow: AllowSetForegroundWindow | undefined;
  return () => {
    if (host.platform !== "win32") return false;
    try {
      const win = getMainWindow();
      if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized() || !win.isFocused()) {
        return false;
      }
      const home = host.getHomeOrigin();
      if (!home || !isLiveWebDocument(win.webContents.getURL(), home)) return false;

      // The launcher has not started yet and the target may be Explorer or another app.
      // ASFW_ANY lets any process request activation until Windows revokes the grant.
      allow ??= loadForegroundBinding(host.getLauncherExecutable());
      return Boolean(allow(ASFW_ANY));
    } catch {
      // Opening the target must still work without native foreground support.
      return false;
    }
  };
}
