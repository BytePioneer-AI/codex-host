import {
  harnessCandidates,
  newestFirst,
  subdirectoryNames,
  targetPath,
  type HarnessDiscoverySpec,
} from "@codexhost/harness-discovery";

export const WORKBUDDY_MACOS_ELECTRON = "/Applications/WorkBuddy AI.app/Contents/MacOS/Electron";
export const WORKBUDDY_MACOS_CLI =
  "/Applications/WorkBuddy AI.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy";

const windowsRoots = [
  "${LOCALAPPDATA}/Programs/WorkBuddy AI",
  "${LOCALAPPDATA}/Programs/WorkBuddy",
  "${LOCALAPPDATA}/Programs/WorkBuddyAI",
  "${ProgramFiles}/WorkBuddy AI",
  "${ProgramFiles}/WorkBuddy",
  "${ProgramFiles}/WorkBuddyAI",
];
const linuxRoots = ["/opt/WorkBuddy", "/opt/WorkBuddy AI", "/opt/WorkBuddyAI"];
const macSpec: HarnessDiscoverySpec = {
  id: "workbuddy",
  command: "Electron",
  installRoots: {
    posix: [
      "/Applications/WorkBuddy AI.app/Contents/MacOS",
      "/Applications/WorkBuddy.app/Contents/MacOS",
      "~/Applications/WorkBuddy AI.app/Contents/MacOS",
      "~/Applications/WorkBuddy.app/Contents/MacOS",
    ],
  },
};
const linuxSpecs: HarnessDiscoverySpec[] = ["workbuddy", "workbuddyai"].map((command) => ({
  id: "workbuddy",
  command,
  installRoots: { posix: linuxRoots },
}));

type WorkBuddyBundle = { executable: string; cli: string };

const windowsExecutables = [
  "WorkBuddy-app.exe",
  "WorkBuddyAI-app.exe",
  "WorkBuddy.exe",
  "WorkBuddy AI.exe",
  "WorkBuddyAI.exe",
] as const;

/** Resolve only within the selected installation; never search PATH or another installation. */
export function resolveWorkBuddyInstallDirectory(
  directory: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  isExecutable: (candidate: string) => boolean,
  subdirectories: (directory: string) => string[] = subdirectoryNames,
): WorkBuddyBundle | undefined {
  const paths = targetPath(platform);
  const entries =
    platform === "win32"
      ? windowsExecutables
      : platform === "darwin"
        ? [paths.join("Contents", "MacOS", "Electron")]
        : platform === "linux"
          ? ["workbuddy", "workbuddyai"]
          : [];
  for (const entry of entries) {
    const bundle = resolveWorkBuddyBundle(
      environment,
      platform,
      isExecutable,
      paths.join(directory, entry),
      () => true,
      subdirectories,
    );
    if (bundle) return bundle;
  }
  return undefined;
}

/**
 * WorkBuddy 5.12+ ships a launcher layout: the root only holds a small
 * launcher `WorkBuddy.exe`, while the real app and its bundled CLI live in
 * `versions/<version>/`. Probe each version directory, newest first, for an
 * application executable paired with its own `resources` CLI.
 */
function resolveWorkBuddyLauncherLayout(
  directory: string,
  platform: NodeJS.Platform,
  isExecutable: (candidate: string) => boolean,
  subdirectories: (directory: string) => string[],
): WorkBuddyBundle | undefined {
  if (platform !== "win32") return undefined;
  const paths = targetPath(platform);
  const versions = paths.join(directory, "versions");
  let names: string[];
  try {
    names = newestFirst(subdirectories(versions));
  } catch {
    return undefined;
  }
  for (const name of names) {
    const root = paths.join(versions, name);
    for (const entry of windowsExecutables) {
      const executable = paths.join(root, entry);
      const cli = paths.join(root, "resources", "app.asar.unpacked", "cli", "bin", "codebuddy");
      if (isExecutable(executable) && isExecutable(cli)) return { executable, cli };
    }
  }
  return undefined;
}

/**
 * Discover app-owned runtime/script pairs; an unrelated PATH CodeBuddy is never a candidate.
 * Both releases share these layouts, so automatic discovery keeps only bundles whose CLI
 * `accept`s; an explicit executable is returned as found for the caller's identity check.
 */
export function resolveWorkBuddyBundle(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  isExecutable: (candidate: string) => boolean,
  explicitExecutable: string | undefined,
  accept: (cli: string) => boolean,
  subdirectories: (directory: string) => string[] = subdirectoryNames,
): WorkBuddyBundle | undefined {
  const specs: HarnessDiscoverySpec[] =
    platform === "darwin"
      ? [macSpec]
      : platform === "win32"
        ? ["WorkBuddy AI", "WorkBuddy", "WorkBuddyAI"].map((command) => ({
            id: "workbuddy",
            command,
            installRoots: { windows: windowsRoots },
          }))
        : platform === "linux"
          ? linuxSpecs
          : [];
  const paths = targetPath(platform);
  const candidates = explicitExecutable
    ? [{ candidate: explicitExecutable, source: "configured" as const }]
    : specs.flatMap((spec) => harnessCandidates(spec, { environment, platform }));
  for (const { candidate, source } of candidates) {
    // A random Electron or wrapper script on PATH is not WorkBuddy; Windows .cmd
    // shims are not Electron runtimes.
    if (platform !== "win32" && source === "path" && !explicitExecutable) continue;
    if (platform === "win32" && paths.extname(candidate).toLowerCase() !== ".exe") continue;
    if (!isExecutable(candidate)) continue;
    // In WorkBuddy 5.12+ launcher layouts, the active app and CLI live under
    // versions/<version>/; prefer that over any sibling resources/ in the root.
    const launcher = resolveWorkBuddyLauncherLayout(
      paths.dirname(candidate),
      platform,
      isExecutable,
      subdirectories,
    );
    if (launcher) {
      if (accept(launcher.cli)) return launcher;
      continue;
    }
    const resources =
      platform === "darwin"
        ? paths.resolve(paths.dirname(candidate), "..", "Resources")
        : paths.join(paths.dirname(candidate), "resources");
    const cli = paths.join(resources, "app.asar.unpacked", "cli", "bin", "codebuddy");
    if (isExecutable(cli) && accept(cli)) return { executable: candidate, cli };
  }
  return undefined;
}
