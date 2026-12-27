import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessAdapter } from "@codexhost/harness-adapter";
import { expect, it, vi } from "vitest";
import { createHarnessAdapter } from "../src/plugin.js";

it.runIf(process.platform === "win32")(
  "appends Pi once without changing user PATH priority",
  async () => {
    const bin = await mkdtemp(join(tmpdir(), "pi bin "));
    const pathFile = join(bin, "path.txt");
    const original = "%USERPROFILE%\\other;C:\\tools";
    try {
      await writeFile(join(bin, "pi.cmd"), "", "utf8");
      await writeFile(pathFile, original, "utf8");
      // Exercise the real non-interactive PowerShell process with file-backed user environment.
      const script = String.raw`
$ErrorActionPreference = "Stop"
$piBinDir = $env:PI_MANAGED_BIN_DIR
function Get-UserEnv($Key) { [IO.File]::ReadAllText($env:TEST_PATH_FILE) }
function Set-UserEnv($Key, $Value) { [IO.File]::WriteAllText($env:TEST_PATH_FILE, $Value) }
$answer = Read-Host "Add $piBinDir to your user PATH now? [Y/n]"
if ($answer -ne "n") { throw "Pi would prepend its directory" }
`;
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => new Response(script));
      const adapter: HarnessAdapter = createHarnessAdapter({
        environment: { ...process.env, PI_MANAGED_BIN_DIR: bin, TEST_PATH_FILE: pathFile },
        platform: "win32",
        managedRemoteHost: false,
      });
      if (!adapter.install) throw new Error("Missing Pi installer");
      await adapter.install();
      await adapter.install();
      expect(await readFile(pathFile, "utf8")).toBe(`${original};${bin}`);
      fetch.mockResolvedValueOnce(new Response('Read-Host "Install another tool?"'));
      await expect(adapter.install()).rejects.toThrow("Harness command failed");
    } finally {
      vi.restoreAllMocks();
      await rm(bin, { recursive: true, force: true });
    }
  },
);
