import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  SidebarBrowserImportSourcesResult,
  SidebarCookieBrowserId,
  SidebarCookieBrowserProfile,
  SidebarCookieBrowserSource,
  SidebarCookieSourceUnavailableReason,
} from "../../../shared/contracts.js";

export interface SourceDiscoveryEnv {
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  readonly appDataDir?: string;
  readonly localAppDataDir?: string;
}

export interface ResolvedBrowserProfile extends SidebarCookieBrowserProfile {
  readonly cookieDbPath: string;
  readonly engine: "chromium" | "firefox";
  readonly keychainService?: string;
}

export interface ResolvedBrowserSource extends SidebarCookieBrowserSource {
  readonly profiles: readonly ResolvedBrowserProfile[];
}

export interface ResolvedSourcesResult {
  readonly platform: SidebarBrowserImportSourcesResult["platform"];
  readonly sources: readonly ResolvedBrowserSource[];
}

const MAX_PROFILE_ID_LEN = 256;

export function defaultSourceDiscoveryEnv(): SourceDiscoveryEnv {
  return {
    platform: process.platform,
    homeDir: os.homedir(),
    appDataDir: process.env.APPDATA,
    localAppDataDir: process.env.LOCALAPPDATA,
  };
}

function normalizePlatform(
  platform: NodeJS.Platform,
): SidebarBrowserImportSourcesResult["platform"] {
  if (platform === "darwin" || platform === "win32" || platform === "linux") {
    return platform;
  }
  return "other";
}

function isSafeProfileId(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > MAX_PROFILE_ID_LEN ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("..") ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return false;
  }
  return true;
}

function isExistingDir(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isStrictlyInsideDir(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  if (rel.length === 0 || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    return false;
  }
  try {
    const realRoot = fs.realpathSync(resolvedRoot);
    const realCandidate = fs.realpathSync(resolvedCandidate);
    const realRel = path.relative(realRoot, realCandidate);
    if (
      realRel.length === 0 ||
      realRel === "." ||
      realRel.startsWith("..") ||
      path.isAbsolute(realRel)
    ) {
      return false;
    }
  } catch {
    // If realpath fails (missing target), lexical containment above still holds.
  }
  return true;
}

function findChromiumCookieDb(profileDir: string): string | null {
  const modern = path.join(profileDir, "Network", "Cookies");
  if (isExistingFile(modern)) {
    return modern;
  }
  const legacy = path.join(profileDir, "Cookies");
  if (isExistingFile(legacy)) {
    return legacy;
  }
  return null;
}

interface ChromiumLocalStateProfileMeta {
  readonly name?: unknown;
  readonly shortcut_name?: unknown;
  readonly user_name?: unknown;
}

interface ChromiumLocalStateInfo {
  readonly infoCache: Record<string, ChromiumLocalStateProfileMeta>;
  readonly lastActiveProfiles: readonly string[];
  readonly lastUsed: string | null;
}

function readChromiumLocalState(userDataDir: string): ChromiumLocalStateInfo {
  const empty: ChromiumLocalStateInfo = {
    infoCache: {},
    lastActiveProfiles: [],
    lastUsed: null,
  };
  const localStatePath = path.join(userDataDir, "Local State");
  if (!isExistingFile(localStatePath)) {
    return empty;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(localStatePath, "utf8")) as {
      profile?: {
        info_cache?: Record<string, ChromiumLocalStateProfileMeta>;
        last_active_profiles?: unknown;
        last_used?: unknown;
      };
    };
    const profile = parsed?.profile;
    const infoCache =
      profile?.info_cache && typeof profile.info_cache === "object" ? profile.info_cache : {};
    const lastActiveProfiles = Array.isArray(profile?.last_active_profiles)
      ? profile.last_active_profiles.filter((item): item is string => typeof item === "string")
      : [];
    const lastUsed = typeof profile?.last_used === "string" ? profile.last_used : null;
    return { infoCache, lastActiveProfiles, lastUsed };
  } catch {
    return empty;
  }
}

export function discoverChromiumProfiles(
  userDataDir: string,
  keychainService?: string,
  indexPaths?: Set<string>,
): ResolvedBrowserProfile[] {
  indexPaths?.add(userDataDir);
  indexPaths?.add(path.join(userDataDir, "Local State"));
  if (!isExistingDir(userDataDir)) {
    return [];
  }

  const localState = readChromiumLocalState(userDataDir);
  const candidateNames = new Set<string>();
  for (const key of Object.keys(localState.infoCache)) {
    if (isSafeProfileId(key)) {
      candidateNames.add(key);
    }
  }
  for (const active of localState.lastActiveProfiles) {
    if (isSafeProfileId(active)) {
      candidateNames.add(active);
    }
  }
  if (localState.lastUsed && isSafeProfileId(localState.lastUsed)) {
    candidateNames.add(localState.lastUsed);
  }

  try {
    for (const entry of fs.readdirSync(userDataDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (
        (entry.name === "Default" || /^Profile \d+$/.test(entry.name)) &&
        isSafeProfileId(entry.name)
      ) {
        candidateNames.add(entry.name);
      }
    }
  } catch {
    // Ignore directory listing failures and rely on Local State entries.
  }

  const found: ResolvedBrowserProfile[] = [];
  for (const dirName of candidateNames) {
    const profileDir = path.join(userDataDir, dirName);
    if (!isStrictlyInsideDir(userDataDir, profileDir)) {
      continue;
    }
    indexPaths?.add(path.join(profileDir, "Network", "Cookies"));
    indexPaths?.add(path.join(profileDir, "Cookies"));
    if (!isExistingDir(profileDir)) {
      continue;
    }
    const cookieDbPath = findChromiumCookieDb(profileDir);
    if (!cookieDbPath) {
      continue;
    }
    const meta = localState.infoCache[dirName];
    const rawName =
      typeof meta?.name === "string" && meta.name.trim().length > 0
        ? meta.name.trim()
        : typeof meta?.shortcut_name === "string" && meta.shortcut_name.trim().length > 0
          ? meta.shortcut_name.trim()
          : dirName;
    const email =
      typeof meta?.user_name === "string" && meta.user_name.trim().length > 0
        ? meta.user_name.trim()
        : undefined;
    found.push({
      id: dirName,
      name: rawName,
      ...(email ? { email } : {}),
      cookieDbPath,
      engine: "chromium",
      ...(keychainService ? { keychainService } : {}),
    });
  }

  const rankOf = (id: string): number => {
    const activeIdx = localState.lastActiveProfiles.indexOf(id);
    if (activeIdx !== -1) {
      return activeIdx;
    }
    if (localState.lastUsed === id) {
      return 1000;
    }
    if (id === "Default") {
      return 2000;
    }
    return 3000;
  };

  found.sort((a, b) => {
    const diff = rankOf(a.id) - rankOf(b.id);
    return diff !== 0 ? diff : a.id.localeCompare(b.id);
  });

  return found.map((profile, idx) => (idx === 0 ? { ...profile, isDefault: true } : profile));
}

interface IniSection {
  readonly header: string;
  readonly values: Record<string, string>;
}

function parseIni(content: string): IniSection[] {
  const sections: IniSection[] = [];
  let current: IniSection | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) {
      continue;
    }
    if (line.startsWith("[") && line.endsWith("]")) {
      current = { header: line.slice(1, -1).trim(), values: {} };
      sections.push(current);
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx > 0 && current) {
      const key = line.slice(0, eqIdx).trim();
      const val = line.slice(eqIdx + 1).trim();
      current.values[key] = val;
    }
  }
  return sections;
}

export function discoverFirefoxProfiles(
  firefoxRootDir: string,
  indexPaths?: Set<string>,
): ResolvedBrowserProfile[] {
  indexPaths?.add(path.join(firefoxRootDir, "profiles.ini"));
  if (!isExistingDir(firefoxRootDir)) {
    return [];
  }
  const profilesIniPath = path.join(firefoxRootDir, "profiles.ini");
  if (!isExistingFile(profilesIniPath)) {
    return [];
  }

  let sections: IniSection[];
  try {
    sections = parseIni(fs.readFileSync(profilesIniPath, "utf8"));
  } catch {
    return [];
  }

  const installDefaults = new Set<string>();
  for (const section of sections) {
    if (section.header.startsWith("Install") && section.values.Default) {
      installDefaults.add(section.values.Default.replaceAll("\\", "/"));
    }
  }

  const usedIds = new Set<string>();
  const resolved: Array<{ profile: ResolvedBrowserProfile; isDefault: boolean }> = [];

  for (const section of sections) {
    if (!section.header.startsWith("Profile")) {
      continue;
    }
    const rawPath = section.values.Path;
    if (!rawPath) {
      continue;
    }
    const isRelative = (section.values.IsRelative ?? "1") === "1";
    const normalizedPath = rawPath.replaceAll("\\", "/");
    let profileDir: string;
    if (isRelative) {
      profileDir = path.resolve(firefoxRootDir, normalizedPath);
      if (!isStrictlyInsideDir(firefoxRootDir, profileDir)) {
        continue;
      }
    } else {
      // eslint-disable-next-line no-control-regex
      if (!path.isAbsolute(rawPath) || /[\u0000-\u001f\u007f]/.test(rawPath)) {
        continue;
      }
      profileDir = path.resolve(rawPath);
    }

    const cookieDbPath = path.join(profileDir, "cookies.sqlite");
    indexPaths?.add(cookieDbPath);
    if (!isExistingFile(cookieDbPath)) {
      continue;
    }

    const baseName = path.basename(profileDir);
    let id = isSafeProfileId(baseName) ? baseName : section.header;
    if (!isSafeProfileId(id)) {
      continue;
    }
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}-${suffix}`)) {
        suffix += 1;
      }
      id = `${id}-${suffix}`;
    }
    usedIds.add(id);

    const name =
      section.values.Name && section.values.Name.trim().length > 0
        ? section.values.Name.trim()
        : baseName;
    const isDefault = section.values.Default === "1" || installDefaults.has(normalizedPath);

    resolved.push({
      profile: {
        id,
        name,
        cookieDbPath,
        engine: "firefox",
      },
      isDefault,
    });
  }

  resolved.sort((a, b) => {
    if (a.isDefault !== b.isDefault) {
      return a.isDefault ? -1 : 1;
    }
    return a.profile.id.localeCompare(b.profile.id);
  });

  return resolved.map((entry, idx) =>
    entry.isDefault || (idx === 0 && !resolved.some((item) => item.isDefault))
      ? { ...entry.profile, isDefault: true }
      : entry.profile,
  );
}

function unavailableSource(
  browserId: SidebarCookieBrowserId,
  label: string,
  unavailableReason: SidebarCookieSourceUnavailableReason,
): ResolvedBrowserSource {
  return {
    browserId,
    label,
    available: false,
    requiresKeychain: false,
    unavailableReason,
    profiles: [],
  };
}

export function discoverBrowserSourcesDetailed(
  envOverrides?: Partial<SourceDiscoveryEnv>,
  indexPaths?: Set<string>,
): ResolvedSourcesResult {
  const defaults = defaultSourceDiscoveryEnv();
  const env: SourceDiscoveryEnv = {
    platform: envOverrides?.platform ?? defaults.platform,
    homeDir: envOverrides?.homeDir ?? defaults.homeDir,
    appDataDir: envOverrides?.appDataDir ?? defaults.appDataDir,
    localAppDataDir: envOverrides?.localAppDataDir ?? defaults.localAppDataDir,
  };
  const platform = normalizePlatform(env.platform);
  const sources: ResolvedBrowserSource[] = [];

  if (platform === "darwin") {
    const appSupport = path.join(env.homeDir, "Library", "Application Support");
    const chromiumDefs: ReadonlyArray<{
      browserId: SidebarCookieBrowserId;
      label: string;
      dir: string;
      keychainService: string;
    }> = [
      {
        browserId: "chrome",
        label: "Google Chrome",
        dir: path.join(appSupport, "Google", "Chrome"),
        keychainService: "Chrome Safe Storage",
      },
      {
        browserId: "arc",
        label: "Arc",
        dir: path.join(appSupport, "Arc", "User Data"),
        keychainService: "Arc Safe Storage",
      },
      {
        browserId: "edge",
        label: "Microsoft Edge",
        dir: path.join(appSupport, "Microsoft Edge"),
        keychainService: "Microsoft Edge Safe Storage",
      },
      {
        browserId: "brave",
        label: "Brave",
        dir: path.join(appSupport, "BraveSoftware", "Brave-Browser"),
        keychainService: "Brave Safe Storage",
      },
      {
        browserId: "ego-lite",
        label: "Ego Lite",
        dir: path.join(appSupport, "Citro Labs", "ego lite"),
        keychainService: "ego safe storage",
      },
    ];

    for (const def of chromiumDefs) {
      const profiles = discoverChromiumProfiles(def.dir, def.keychainService, indexPaths);
      if (profiles.length > 0) {
        sources.push({
          browserId: def.browserId,
          label: def.label,
          available: true,
          requiresKeychain: true,
          keychainItem: def.keychainService,
          profiles,
        });
      }
    }

    const firefoxProfiles = discoverFirefoxProfiles(path.join(appSupport, "Firefox"), indexPaths);
    if (firefoxProfiles.length > 0) {
      sources.push({
        browserId: "firefox",
        label: "Firefox",
        available: true,
        requiresKeychain: false,
        profiles: firefoxProfiles,
      });
    }

    if (isExistingDir(path.join(env.homeDir, "Library", "Safari"))) {
      sources.push(unavailableSource("safari", "Safari", "safari_fda"));
    }
  } else if (platform === "win32") {
    const localAppData = env.localAppDataDir || path.join(env.homeDir, "AppData", "Local");
    const appData = env.appDataDir || path.join(env.homeDir, "AppData", "Roaming");

    const lockedDefs: ReadonlyArray<{
      browserId: SidebarCookieBrowserId;
      label: string;
      dir: string;
    }> = [
      {
        browserId: "chrome",
        label: "Google Chrome",
        dir: path.join(localAppData, "Google", "Chrome", "User Data"),
      },
      {
        browserId: "edge",
        label: "Microsoft Edge",
        dir: path.join(localAppData, "Microsoft", "Edge", "User Data"),
      },
      {
        browserId: "brave",
        label: "Brave",
        dir: path.join(localAppData, "BraveSoftware", "Brave-Browser", "User Data"),
      },
    ];
    for (const def of lockedDefs) {
      if (isExistingDir(def.dir)) {
        sources.push(unavailableSource(def.browserId, def.label, "windows_locked"));
      }
    }

    const firefoxProfiles = discoverFirefoxProfiles(
      path.join(appData, "Mozilla", "Firefox"),
      indexPaths,
    );
    if (firefoxProfiles.length > 0) {
      sources.push({
        browserId: "firefox",
        label: "Firefox",
        available: true,
        requiresKeychain: false,
        profiles: firefoxProfiles,
      });
    }
  } else if (platform === "linux") {
    const configDir = path.join(env.homeDir, ".config");
    const lockedDefs: ReadonlyArray<{
      browserId: SidebarCookieBrowserId;
      label: string;
      dirs: readonly string[];
    }> = [
      {
        browserId: "chrome",
        label: "Google Chrome",
        dirs: [path.join(configDir, "google-chrome"), path.join(configDir, "chromium")],
      },
      {
        browserId: "edge",
        label: "Microsoft Edge",
        dirs: [path.join(configDir, "microsoft-edge")],
      },
      {
        browserId: "brave",
        label: "Brave",
        dirs: [path.join(configDir, "BraveSoftware", "Brave-Browser")],
      },
    ];
    for (const def of lockedDefs) {
      if (def.dirs.some((dir) => isExistingDir(dir))) {
        sources.push(unavailableSource(def.browserId, def.label, "linux_keyring"));
      }
    }

    const firefoxCandidates = [
      path.join(env.homeDir, ".mozilla", "firefox"),
      path.join(env.homeDir, "snap", "firefox", "common", ".mozilla", "firefox"),
    ];
    for (const dir of firefoxCandidates) {
      const firefoxProfiles = discoverFirefoxProfiles(dir, indexPaths);
      if (firefoxProfiles.length > 0) {
        sources.push({
          browserId: "firefox",
          label: "Firefox",
          available: true,
          requiresKeychain: false,
          profiles: firefoxProfiles,
        });
        break;
      }
    }
  }

  return { platform, sources };
}

export function discoverBrowserSources(
  envOverrides?: Partial<SourceDiscoveryEnv>,
): SidebarBrowserImportSourcesResult {
  const detailed = discoverBrowserSourcesDetailed(envOverrides);
  return {
    platform: detailed.platform,
    sources: detailed.sources.map((source) => ({
      browserId: source.browserId,
      label: source.label,
      available: source.available,
      requiresKeychain: source.requiresKeychain,
      ...(source.unavailableReason ? { unavailableReason: source.unavailableReason } : {}),
      ...(source.keychainItem ? { keychainItem: source.keychainItem } : {}),
      profiles: source.profiles.map((profile) => ({
        id: profile.id,
        name: profile.name,
        ...(profile.isDefault ? { isDefault: true } : {}),
        ...(profile.email ? { email: profile.email } : {}),
      })),
    })),
  };
}

export function resolveBrowserProfile(
  browserId: SidebarCookieBrowserId,
  profileId: string,
  envOverrides?: Partial<SourceDiscoveryEnv>,
): { source: ResolvedBrowserSource; profile: ResolvedBrowserProfile } | null {
  const detailed = discoverBrowserSourcesDetailed(envOverrides);
  const source = detailed.sources.find((item) => item.browserId === browserId && item.available);
  if (!source) {
    return null;
  }
  const profile = source.profiles.find((item) => item.id === profileId);
  if (!profile) {
    return null;
  }
  return { source, profile };
}
