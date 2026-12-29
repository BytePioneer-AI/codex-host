/**
 * Cross-platform Chrome Native Messaging Host installation & manifest registration.
 *
 * Copies `codexhost-chrome-host` into a stable user-local directory under `<dataDir>/chrome-extension-host/`
 * so app updates never break browser manifests, and writes `dev.codexhost.browser.json` into every
 * installed Chromium-based browser's NativeMessagingHosts directory (or Windows registry).
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  CHROME_EXTENSION_ID,
  CHROME_EXTENSION_NATIVE_HOST_NAME,
  type ChromeExtensionManifestTargetStatus,
  type ChromeExtensionRegistrationResult,
  type ChromeExtensionSetupResult,
} from "@codexhost/shared-contracts/chrome-extension-browser";

const execFileAsync = promisify(execFile);

export interface NativeHostEnvironment {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly dataDirectory: string;
  readonly env: NodeJS.ProcessEnv;
}

export interface BrowserManifestTarget {
  readonly browserId: string;
  readonly browserName: string;
  readonly probeDir: string;
  readonly manifestPath: string;
  readonly registryKey?: string | undefined;
}

export function chromeHostBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "codexhost-chrome-host.exe" : "codexhost-chrome-host";
}

export function chromeExtensionHostDir(dataDirectory: string): string {
  return join(dataDirectory, "chrome-extension-host");
}

export function chromeExtensionConnectFilePath(dataDirectory: string): string {
  return join(chromeExtensionHostDir(dataDirectory), "connect.txt");
}

export function chromeExtensionUnixSocketPath(dataDirectory: string): string {
  return join(chromeExtensionHostDir(dataDirectory), "browser.sock");
}

export function stableChromeHostBinaryPath(
  dataDirectory: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return join(chromeExtensionHostDir(dataDirectory), chromeHostBinaryName(platform));
}

function ancestorCandidates(startDir: string, relativeSegments: readonly string[]): string[] {
  const results: string[] = [];
  let current = resolve(startDir);
  for (let depth = 0; depth < 6; depth += 1) {
    results.push(resolve(current, ...relativeSegments));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return results;
}

export interface ChromeExtensionDiscoveryOptions {
  readonly launcherExecutable?: string | undefined;
  readonly moduleDir?: string | undefined;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export function defaultChromeExtensionDirectory(): string | null {
  const fromEnv = process.env.CODEXHOST_CHROME_EXTENSION_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  const here = dirname(fileURLToPath(import.meta.url));
  return ancestorCandidates(here, ["apps", "chrome-extension"])[2] ?? null;
}

function launcherRelativeCandidates(
  launcherExecutable: string | undefined,
  env: NodeJS.ProcessEnv,
  relativePaths: ReadonlyArray<readonly string[]>,
): string[] {
  const raw = launcherExecutable?.trim() || env.CODEXHOST_LAUNCHER_EXECUTABLE?.trim();
  if (!raw) return [];
  const launcherDir = dirname(resolve(raw));
  return relativePaths.map((segments) => resolve(launcherDir, ...segments));
}

export async function resolveChromeExtensionDirectory(
  options?: ChromeExtensionDiscoveryOptions,
): Promise<string | null> {
  const env = options?.env ?? process.env;
  const fromEnv = env.CODEXHOST_CHROME_EXTENSION_DIR?.trim();
  const here = options?.moduleDir ?? dirname(fileURLToPath(import.meta.url));
  const cwd = options?.cwd ?? process.cwd();
  const candidates = [
    ...(fromEnv ? [resolve(fromEnv)] : []),
    ...launcherRelativeCandidates(options?.launcherExecutable, env, [
      ["..", "Resources", "app", "chrome-extension"],
      ["..", "app", "chrome-extension"],
      ["..", "chrome-extension"],
    ]),
    ...ancestorCandidates(here, ["chrome-extension"]),
    ...ancestorCandidates(here, ["apps", "chrome-extension"]),
    ...ancestorCandidates(cwd, ["chrome-extension"]),
    ...ancestorCandidates(cwd, ["apps", "chrome-extension"]),
  ];
  for (const candidate of new Set(candidates)) {
    if (await isFile(join(candidate, "manifest.json"))) return candidate;
  }
  return null;
}

export function nativeMessagingTargets(
  env: Pick<NativeHostEnvironment, "platform" | "home" | "env">,
): BrowserManifestTarget[] {
  const fileName = `${CHROME_EXTENSION_NATIVE_HOST_NAME}.json`;
  if (env.platform === "darwin") {
    const appSupport = join(env.home, "Library", "Application Support");
    const specs: ReadonlyArray<readonly [string, string, string]> = [
      ["chrome", "Google Chrome", join(appSupport, "Google", "Chrome")],
      ["chrome-beta", "Google Chrome Beta", join(appSupport, "Google", "Chrome Beta")],
      ["chrome-canary", "Google Chrome Canary", join(appSupport, "Google", "Chrome Canary")],
      ["edge", "Microsoft Edge", join(appSupport, "Microsoft Edge")],
      ["brave", "Brave", join(appSupport, "BraveSoftware", "Brave-Browser")],
      ["arc", "Arc", join(appSupport, "Arc", "User Data")],
      ["dia", "Dia", join(appSupport, "Dia", "User Data")],
      ["vivaldi", "Vivaldi", join(appSupport, "Vivaldi")],
      ["chromium", "Chromium", join(appSupport, "Chromium")],
    ];
    return specs.map(([browserId, browserName, base]) => ({
      browserId,
      browserName,
      probeDir: base,
      manifestPath: join(base, "NativeMessagingHosts", fileName),
    }));
  }

  if (env.platform === "linux") {
    const configHome = env.env.XDG_CONFIG_HOME?.startsWith("/")
      ? env.env.XDG_CONFIG_HOME
      : join(env.home, ".config");
    const specs: ReadonlyArray<readonly [string, string, string]> = [
      ["chrome", "Google Chrome", join(configHome, "google-chrome")],
      ["chrome-beta", "Google Chrome Beta", join(configHome, "google-chrome-beta")],
      ["edge", "Microsoft Edge", join(configHome, "microsoft-edge")],
      ["brave", "Brave", join(configHome, "BraveSoftware", "Brave-Browser")],
      ["vivaldi", "Vivaldi", join(configHome, "vivaldi")],
      ["chromium", "Chromium", join(configHome, "chromium")],
    ];
    return specs.map(([browserId, browserName, base]) => ({
      browserId,
      browserName,
      probeDir: base,
      manifestPath: join(base, "NativeMessagingHosts", fileName),
    }));
  }

  const localAppData =
    env.env.LOCALAPPDATA?.trim() || env.env.APPDATA?.trim() || join(env.home, "AppData", "Local");
  const manifestDir = join(localAppData, "CodexHost", "native-host");
  const manifestPath = join(manifestDir, fileName);
  const winSpecs: ReadonlyArray<readonly [string, string, string, string]> = [
    [
      "chrome",
      "Google Chrome",
      join(localAppData, "Google", "Chrome", "User Data"),
      `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${CHROME_EXTENSION_NATIVE_HOST_NAME}`,
    ],
    [
      "edge",
      "Microsoft Edge",
      join(localAppData, "Microsoft", "Edge", "User Data"),
      `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${CHROME_EXTENSION_NATIVE_HOST_NAME}`,
    ],
    [
      "brave",
      "Brave",
      join(localAppData, "BraveSoftware", "Brave-Browser", "User Data"),
      `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${CHROME_EXTENSION_NATIVE_HOST_NAME}`,
    ],
    [
      "vivaldi",
      "Vivaldi",
      join(localAppData, "Vivaldi", "User Data"),
      `HKCU\\Software\\Vivaldi\\NativeMessagingHosts\\${CHROME_EXTENSION_NATIVE_HOST_NAME}`,
    ],
    [
      "chromium",
      "Chromium",
      join(localAppData, "Chromium", "User Data"),
      `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${CHROME_EXTENSION_NATIVE_HOST_NAME}`,
    ],
  ];
  return winSpecs.map(([browserId, browserName, probeDir, registryKey]) => ({
    browserId,
    browserName,
    probeDir,
    manifestPath,
    registryKey,
  }));
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function findSourceChromeHostBinary(
  env: NativeHostEnvironment,
  options?: {
    readonly explicitSourcePath?: string | undefined;
    readonly launcherExecutable?: string | undefined;
    readonly moduleDir?: string | undefined;
    readonly cwd?: string | undefined;
  },
): Promise<string | null> {
  const binaryName = chromeHostBinaryName(env.platform);
  const here = options?.moduleDir ?? dirname(fileURLToPath(import.meta.url));
  const cwd = options?.cwd ?? process.cwd();
  const candidates = [
    options?.explicitSourcePath,
    env.env.CODEXHOST_CHROME_HOST_BIN?.trim(),
    ...launcherRelativeCandidates(options?.launcherExecutable, env.env, [
      [binaryName],
      ["..", "Resources", "libexec", binaryName],
      ["..", "libexec", binaryName],
    ]),
    ...ancestorCandidates(here, ["libexec", binaryName]),
    ...ancestorCandidates(here, ["native", binaryName]),
    ...ancestorCandidates(here, ["target", "release", binaryName]),
    ...ancestorCandidates(here, ["target", "debug", binaryName]),
    ...ancestorCandidates(cwd, ["libexec", binaryName]),
    ...ancestorCandidates(cwd, ["native", binaryName]),
    ...ancestorCandidates(cwd, ["target", "release", binaryName]),
    ...ancestorCandidates(cwd, ["target", "debug", binaryName]),
    stableChromeHostBinaryPath(env.dataDirectory, env.platform),
  ];

  for (const candidate of new Set(candidates)) {
    if (!candidate) continue;
    if (await isFile(candidate)) return candidate;
  }
  return null;
}

async function syncBinaryFile(
  sourcePath: string,
  destPath: string,
  platform: NodeJS.Platform,
): Promise<void> {
  if (resolve(sourcePath) === resolve(destPath)) {
    if (platform !== "win32") await chmod(destPath, 0o755).catch(() => undefined);
    return;
  }
  await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${destPath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await copyFile(sourcePath, tmpPath);
    if (platform !== "win32") await chmod(tmpPath, 0o755);
    await rename(tmpPath, destPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    // On Windows a live native host may lock the existing executable; keep the existing binary if present.
    if (platform === "win32" && (await isFile(destPath))) return;
    throw error;
  }
}

export function buildNativeMessagingManifest(options: {
  readonly binaryPath: string;
  readonly extensionIds?: readonly string[];
}): string {
  const ids = options.extensionIds?.length ? options.extensionIds : [CHROME_EXTENSION_ID];
  const manifest = {
    name: CHROME_EXTENSION_NATIVE_HOST_NAME,
    description: "CodexHost Chrome browser bridge",
    path: options.binaryPath,
    type: "stdio",
    allowed_origins: ids.map((id) => `chrome-extension://${id}/`),
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/**
 * Sync the `codexhost-chrome-host` native messaging binary and register manifests
 * for all installed Chromium-based browsers (always registering Google Chrome).
 */
export async function registerChromeNativeMessagingHost(options: {
  readonly dataDirectory: string;
  readonly sourceBinaryPath?: string | undefined;
  readonly launcherExecutable?: string | undefined;
  readonly moduleDir?: string | undefined;
  readonly cwd?: string | undefined;
  readonly extensionIds?: readonly string[] | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly home?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): Promise<ChromeExtensionRegistrationResult> {
  const platform = options.platform ?? process.platform;
  const nativeEnv: NativeHostEnvironment = {
    platform,
    home: options.home ?? homedir(),
    dataDirectory: options.dataDirectory,
    env: options.env ?? process.env,
  };

  const targets = nativeMessagingTargets(nativeEnv);
  const sourceBinary = await findSourceChromeHostBinary(nativeEnv, {
    explicitSourcePath: options.sourceBinaryPath,
    launcherExecutable: options.launcherExecutable,
    moduleDir: options.moduleDir,
    cwd: options.cwd,
  });
  if (!sourceBinary) {
    const statuses: ChromeExtensionManifestTargetStatus[] = await Promise.all(
      targets.map(async (target) => ({
        browserId: target.browserId,
        browserName: target.browserName,
        installed: await isDirectory(target.probeDir),
        registered: await isFile(target.manifestPath),
        manifestPath: target.manifestPath,
      })),
    );
    return {
      ok: false,
      nativeHostPath: null,
      extensionId: CHROME_EXTENSION_ID,
      hostName: CHROME_EXTENSION_NATIVE_HOST_NAME,
      registeredBrowsers: [],
      targets: statuses,
      errorCode: "binary_not_found",
      error: `Native messaging host binary "${chromeHostBinaryName(platform)}" was not found.`,
    };
  }

  const destBinary = stableChromeHostBinaryPath(options.dataDirectory, platform);
  await syncBinaryFile(sourceBinary, destBinary, platform);
  const manifestContent = buildNativeMessagingManifest({
    binaryPath: destBinary,
    ...(options.extensionIds ? { extensionIds: options.extensionIds } : {}),
  });

  const registeredBrowsers: string[] = [];
  const statuses: ChromeExtensionManifestTargetStatus[] = [];

  for (const target of targets) {
    const installed = await isDirectory(target.probeDir);
    const shouldWrite = installed || target.browserId === "chrome";
    let registered = false;
    if (shouldWrite) {
      try {
        await mkdir(dirname(target.manifestPath), { recursive: true });
        const existing = await readFile(target.manifestPath, "utf8").catch(() => null);
        if (existing !== manifestContent) {
          await writeFile(target.manifestPath, manifestContent, "utf8");
        }
        if (platform === "win32" && target.registryKey) {
          await execFileAsync("reg", [
            "add",
            target.registryKey,
            "/ve",
            "/t",
            "REG_SZ",
            "/d",
            target.manifestPath,
            "/f",
          ]);
        }
        registered = true;
        registeredBrowsers.push(target.browserName);
      } catch {
        registered = false;
      }
    }
    statuses.push({
      browserId: target.browserId,
      browserName: target.browserName,
      installed,
      registered,
      manifestPath: target.manifestPath,
    });
  }

  if (registeredBrowsers.length === 0) {
    return {
      ok: false,
      nativeHostPath: destBinary,
      extensionId: CHROME_EXTENSION_ID,
      hostName: CHROME_EXTENSION_NATIVE_HOST_NAME,
      registeredBrowsers,
      targets: statuses,
      errorCode: "manifest_write_failed",
      error: "Could not register the native messaging manifest for any supported browser.",
    };
  }

  return {
    ok: true,
    nativeHostPath: destBinary,
    extensionId: CHROME_EXTENSION_ID,
    hostName: CHROME_EXTENSION_NATIVE_HOST_NAME,
    registeredBrowsers,
    targets: statuses,
  };
}

/** Open the unpacked extension directory in the OS file manager (highlighting the folder on macOS/Windows). */
export async function revealChromeExtensionDirectory(
  extensionDirectory: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  try {
    if (platform === "darwin") {
      await execFileAsync("open", ["-R", extensionDirectory]);
      return true;
    }
    if (platform === "win32") {
      await execFileAsync("explorer.exe", [`/select,${extensionDirectory}`]);
      return true;
    }
    await execFileAsync("xdg-open", [extensionDirectory]);
    return true;
  } catch {
    return false;
  }
}

/** Launch `chrome://extensions` in the user's installed Chromium browser. */
export async function openChromeExtensionsPage(
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  try {
    if (platform === "darwin") {
      const macApps = [
        "Google Chrome",
        "Google Chrome Canary",
        "Microsoft Edge",
        "Brave Browser",
        "Arc",
        "Chromium",
      ];
      for (const app of macApps) {
        try {
          await execFileAsync("open", ["-a", app, "chrome://extensions"]);
          return true;
        } catch {
          // Try next installed Chromium browser.
        }
      }
      return false;
    }
    if (platform === "win32") {
      await execFileAsync("cmd.exe", ["/c", "start", "", "chrome", "chrome://extensions"]);
      return true;
    }
    for (const bin of [
      "google-chrome",
      "google-chrome-stable",
      "chromium",
      "chromium-browser",
      "microsoft-edge",
    ]) {
      try {
        await execFileAsync(bin, ["chrome://extensions"]);
        return true;
      } catch {
        // Try next binary.
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * One-click guided setup: registers the native messaging host, opens `chrome://extensions`
 * in the user's Chromium browser, and reveals the extension folder so the user can drag-and-drop it in.
 */
export async function launchChromeExtensionSetup(options: {
  readonly dataDirectory: string;
  readonly extensionDirectory: string | null;
  readonly launcherExecutable?: string | undefined;
  readonly moduleDir?: string | undefined;
  readonly cwd?: string | undefined;
}): Promise<ChromeExtensionSetupResult> {
  const registration = await registerChromeNativeMessagingHost({
    dataDirectory: options.dataDirectory,
    launcherExecutable: options.launcherExecutable,
    moduleDir: options.moduleDir,
    cwd: options.cwd,
  });
  const extDir =
    options.extensionDirectory ??
    (await resolveChromeExtensionDirectory({
      launcherExecutable: options.launcherExecutable,
      moduleDir: options.moduleDir,
      cwd: options.cwd,
    }));
  if (!registration.ok) {
    return {
      ok: false,
      registration,
      extensionDirectory: extDir,
      openedExtensionsPage: false,
      revealedFolder: false,
      errorCode: registration.errorCode,
      error: registration.error,
    };
  }
  const [openedExtensionsPage, revealedFolder] = await Promise.all([
    openChromeExtensionsPage(),
    extDir ? revealChromeExtensionDirectory(extDir) : Promise.resolve(false),
  ]);
  return {
    ok: true,
    registration,
    extensionDirectory: extDir,
    openedExtensionsPage,
    revealedFolder,
  };
}
