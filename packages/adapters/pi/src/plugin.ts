import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";

import { createHarnessInstaller } from "@codexhost/harness-discovery";
import { PiAdapter } from "./pi-adapter.js";
import { createPiInstallation } from "./installation.js";

export const PI_COMMAND_ENV = "CODEXHOST_PI_COMMAND";

// Pi prompts after creating its managed launcher. Use its registry helpers to keep
// unexpanded entries and notify Explorer, but preserve the user's command priority.
const windowsPreamble = String.raw`
function Read-Host([string]$Prompt) {
  $bin = $env:PI_MANAGED_BIN_DIR
  if (-not $bin -or $bin.Contains(';') -or $Prompt -ne "Add $bin to your user PATH now? [Y/n]" -or
      -not (Test-Path -LiteralPath (Join-Path $bin "pi.cmd") -PathType Leaf)) {
    throw "Unexpected interactive Pi installer prompt"
  }

  $raw = [string](Get-UserEnv -Key "Path")
  $entries = $raw -split ';' | ForEach-Object {
    [Environment]::ExpandEnvironmentVariables($_.Trim().Trim('"')).TrimEnd('\', '/')
  }
  if ($entries -notcontains $bin.TrimEnd('\', '/')) {
    if ($raw -and -not $raw.EndsWith(';')) { $raw += ';' }
    Set-UserEnv -Key "Path" -Value ($raw + $bin)
  }
  return "n" # Skip Pi's default prepend.
}
`;

export function createHarnessAdapter(context: HarnessPluginContext): PiAdapter {
  const environment = { ...context.environment };
  return Object.assign(
    new PiAdapter({
      ...(environment[PI_COMMAND_ENV] ? { command: environment[PI_COMMAND_ENV] } : {}),
      environment,
    }),
    {
      installation: createPiInstallation(environment, environment[PI_COMMAND_ENV]),
      install: createHarnessInstaller(environment, {
        posix: "https://pi.dev/install.sh",
        windows: "https://pi.dev/install.ps1",
        windowsPreamble,
        shell: "sh",
      }),
    },
  );
}
