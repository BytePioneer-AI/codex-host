import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

import {
  createAuthSlotStore,
  type AuthSlotFileBundle,
  type AuthSlotMetadata,
  type AuthSlotStore,
  type HarnessAuthCapability,
} from "@codexhost/harness-adapter";
import { commandInvocation } from "@codexhost/harness-discovery";
import {
  harnessAuthStatusSchema,
  harnessIdSchema,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import { getKimiCodeHome } from "./history.js";
import { stripAnsi } from "./slash-commands.js";

const KIMI_HARNESS_ID = harnessIdSchema.parse("kimi-code");
const KIMI_DEVICE_METHOD_ID = "kimi-device";
const KIMI_API_KEY_METHOD_ID = "kimi-api-key";
const KIMI_REGIONS = ["mainland-cn", "global"] as const;
export type KimiRegion = (typeof KIMI_REGIONS)[number];

const GLOBAL_CREDENTIAL_PATTERN = /^kimi-code-env-[A-Za-z0-9._-]+\.json$/u;
const GLOBAL_CREDENTIAL_REL_PATTERN = /^credentials\/kimi-code-env-[A-Za-z0-9._-]+\.json$/u;
export const MAINLAND_CREDENTIAL_REL = "credentials/kimi-code.json";
const REGION_FILE_RELS = ["region", "region.json"] as const;
const MANAGED_PROVIDER_BUNDLE_KEY = "managed-provider.toml";
const API_KEY_SECRET_FILE = "secret.json";
const LOGIN_START_PROBE_MS = 2_500;
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60_000;
const KILL_GRACE_MS = 2_000;

const KIMI_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: KIMI_DEVICE_METHOD_ID,
    label: "Kimi Account (Device Code)",
    description: "Sign in with a Kimi Code OAuth account using a browser verification code.",
    primitive: "device-code",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [
      {
        id: "region",
        label: "Region",
        type: "select",
        required: true,
        defaultValue: "mainland-cn",
        options: [
          { value: "mainland-cn", label: "Mainland China (kimi.com)" },
          { value: "global", label: "Global" },
        ],
      },
    ],
  },
  {
    id: KIMI_API_KEY_METHOD_ID,
    label: "Kimi API Key",
    description: "Authenticate using a Kimi Code API key injected via KIMI_CODE_API_KEY.",
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [
      {
        id: "apiKey",
        label: "API Key",
        type: "secret",
        placeholder: "sk-kimi-...",
        required: true,
      },
      {
        id: "region",
        label: "Region (Optional)",
        type: "select",
        required: false,
        defaultValue: "mainland-cn",
        options: [
          { value: "mainland-cn", label: "Mainland China (kimi.com)" },
          { value: "global", label: "Global" },
        ],
      },
      {
        id: "label",
        label: "Account Label (Optional)",
        type: "text",
        placeholder: "Work API Key",
        required: false,
      },
    ],
  },
];

interface KimiApiKeyPayload {
  apiKey: string;
  region?: KimiRegion;
}

type KimiSlotPayload =
  | { kind: "oauth"; files: AuthSlotFileBundle }
  | { kind: "api-key"; apiKey: string; region?: KimiRegion };

export interface KimiAuthRuntimeOverlay {
  apiKey?: string;
  suppressEnvApiKeys: boolean;
}

export interface KimiAuthDependencies {
  environment: () => NodeJS.ProcessEnv;
  homeDirectory?: string;
  authSlotsDir?: string;
  resolveExecutable: (environment: NodeJS.ProcessEnv) => string;
  runAcpLogout: (environment: NodeJS.ProcessEnv) => Promise<void>;
  prepareForAuthMutation: () => Promise<void>;
  invalidateAfterAuthMutation: () => void;
  loginTimeoutMs?: number;
  now?: () => Date;
}

interface ActiveKimiLogin {
  loginId: string;
  methodId: string;
  region: KimiRegion;
  kimiHome: string;
  addAsNewSlot: boolean;
  state: HarnessAuthActiveLogin["state"];
  verificationUri?: string;
  userCode?: string;
  instructions?: string;
  error?: string;
  child: ChildProcessWithoutNullStreams;
  timeout: ReturnType<typeof setTimeout>;
  cancelled: boolean;
  preLoginBackup?: AuthSlotFileBundle | null;
  preLoginActiveSlotId?: string;
  restorePromise?: Promise<void>;
  settled: Promise<void>;
  notifyOutput: () => void;
  waitForProgress: (timeoutMs: number) => Promise<void>;
}

function isKimiRegion(value: unknown): value is KimiRegion {
  return typeof value === "string" && (KIMI_REGIONS as readonly string[]).includes(value);
}

function validateHttpUrl(candidate: string): string | undefined {
  const trimmed = candidate.trim().replace(/[),.;]+$/u, "");
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    // Ignore non-URL matches.
  }
  return undefined;
}

export function parseKimiDeviceLoginOutput(text: string): {
  verificationUri?: string;
  userCode?: string;
} {
  const clean = stripAnsi(text);
  let verificationUri: string | undefined;
  let userCode: string | undefined;

  const browserMatch = /Opening browser for Kimi device login:\s*(https?:\/\/[^\s"'<>]+)/iu.exec(
    clean,
  );
  if (browserMatch?.[1]) {
    verificationUri = validateHttpUrl(browserMatch[1]);
  }
  if (!verificationUri) {
    const genericUrl = /(?:visit|open|url|link)[^:\n]*:\s*(https?:\/\/[^\s"'<>]+)/iu.exec(clean);
    if (genericUrl?.[1]) {
      verificationUri = validateHttpUrl(genericUrl[1]);
    }
  }
  if (!verificationUri) {
    const fallbackUrl = /(https?:\/\/[^\s"'<>]+)/iu.exec(clean);
    if (fallbackUrl?.[1]) {
      verificationUri = validateHttpUrl(fallbackUrl[1]);
    }
  }

  const codeMatch =
    /(?:enter\s+code|user\s+code|verification\s+code|device\s+code)\s*[:=]\s*([A-Za-z0-9][A-Za-z0-9-]{2,63})/iu.exec(
      clean,
    );
  if (codeMatch?.[1]) {
    userCode = codeMatch[1].trim();
  }

  return {
    ...(verificationUri ? { verificationUri } : {}),
    ...(userCode ? { userCode } : {}),
  };
}

function parseTomlHeaderSegments(headerBody: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < headerBody.length; i += 1) {
    const ch = headerBody[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ".") {
      segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  segments.push(current.trim());
  return segments.filter((segment) => segment.length > 0);
}

function isManagedKimiProviderHeader(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) return false;
  const isArrayTable = trimmed.startsWith("[[");
  const closeToken = isArrayTable ? "]]" : "]";
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let closeIndex = -1;

  for (let i = isArrayTable ? 2 : 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "]" && (!isArrayTable || trimmed[i + 1] === "]")) {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex < 0) return false;
  const trailing = trimmed.slice(closeIndex + closeToken.length).trim();
  if (trailing.length > 0 && !trailing.startsWith("#")) return false;
  const headerBody = trimmed.slice(isArrayTable ? 2 : 1, closeIndex).trim();
  const segments = parseTomlHeaderSegments(headerBody);
  return segments.length >= 2 && segments[0] === "providers" && segments[1] === "managed:kimi-code";
}

function isAnyTomlTableHeader(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) return false;
  const isArrayTable = trimmed.startsWith("[[");
  const closeToken = isArrayTable ? "]]" : "]";
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let closeIndex = -1;

  for (let i = isArrayTable ? 2 : 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "]" && (!isArrayTable || trimmed[i + 1] === "]")) {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex < 0) return false;
  const trailing = trimmed.slice(closeIndex + closeToken.length).trim();
  return trailing.length === 0 || trailing.startsWith("#");
}

function splitConfigTomlSections(content: string): Array<{ managed: boolean; text: string }> {
  const lines = content.split(/\r?\n/u);
  const sections: Array<{ managed: boolean; lines: string[] }> = [];
  let current: { managed: boolean; lines: string[] } = { managed: false, lines: [] };
  let multilineQuote: '"""' | "'''" | null = null;

  for (const line of lines) {
    if (!multilineQuote && isAnyTomlTableHeader(line)) {
      if (current.lines.length > 0) sections.push(current);
      current = { managed: isManagedKimiProviderHeader(line), lines: [line] };
    } else {
      current.lines.push(line);
    }

    // Track multiline string delimiters so bracket lines inside strings are not treated as headers.
    for (let i = 0; i < line.length; i += 1) {
      if (multilineQuote) {
        if (multilineQuote === '"""' && line[i] === "\\") {
          i += 1;
          continue;
        }
        if (line.startsWith(multilineQuote, i)) {
          multilineQuote = null;
          i += 2;
        }
      } else {
        if (line[i] === "#") break;
        if (line.startsWith('"""', i)) {
          multilineQuote = '"""';
          i += 2;
        } else if (line.startsWith("'''", i)) {
          multilineQuote = "'''";
          i += 2;
        }
      }
    }
  }
  if (current.lines.length > 0) sections.push(current);

  return sections.map((section) => ({
    managed: section.managed,
    text: section.lines.join("\n"),
  }));
}

export function extractManagedKimiProviderBlocks(configContent: string): string | undefined {
  const managed = splitConfigTomlSections(configContent)
    .filter((section) => section.managed)
    .map((section) => section.text.trimEnd())
    .filter((text) => text.trim().length > 0);
  if (managed.length === 0) return undefined;
  return `${managed.join("\n\n")}\n`;
}

export function stripManagedKimiProviderConfig(configContent: string): string {
  const kept = splitConfigTomlSections(configContent)
    .filter((section) => !section.managed)
    .map((section) => section.text.trimEnd())
    .filter((text) => text.trim().length > 0);
  return kept.length > 0 ? `${kept.join("\n\n")}\n` : "";
}

export function mergeManagedKimiProviderConfig(
  existingConfig: string | undefined,
  managedBlocks: string | undefined,
): string {
  const base = existingConfig ? stripManagedKimiProviderConfig(existingConfig).trimEnd() : "";
  const managed = managedBlocks?.trim() ?? "";
  if (base && managed) return `${base}\n\n${managed}\n`;
  if (managed) return `${managed}\n`;
  return base ? `${base}\n` : "";
}

async function assertSafeWriteTarget(filePath: string): Promise<void> {
  if (process.platform === "win32") return;
  const dir = path.dirname(filePath);
  try {
    const dirStats = await lstat(dir);
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
      throw new Error(`Refusing unsafe Kimi credential directory: ${path.basename(dir)}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  try {
    const fileStats = await lstat(filePath);
    if (fileStats.isSymbolicLink() || !fileStats.isFile()) {
      throw new Error(`Refusing unsafe Kimi credential file: ${path.basename(filePath)}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function atomicWritePrivateFile(filePath: string, content: string | Buffer): Promise<void> {
  await assertSafeWriteTarget(filePath);
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    const dirStats = await lstat(dir);
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
      throw new Error(`Refusing unsafe Kimi credential directory: ${path.basename(dir)}`);
    }
    await chmod(dir, 0o700).catch(() => undefined);
  }
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    await rename(temporary, filePath);
    if (process.platform !== "win32") {
      await chmod(filePath, 0o600).catch(() => undefined);
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

function kimiBundlesEqual(a: AuthSlotFileBundle, b: AuthSlotFileBundle): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]!;
    if (key !== keysB[i]) return false;
    const rawA = a[key]!;
    const rawB = b[key]!;
    const bufA = Buffer.isBuffer(rawA) ? rawA : Buffer.from(rawA, "utf8");
    const bufB = Buffer.isBuffer(rawB) ? rawB : Buffer.from(rawB, "utf8");
    if (!bufA.equals(bufB)) return false;
  }
  return true;
}

function isAllowedGlobalCredentialRel(rel: string): boolean {
  return GLOBAL_CREDENTIAL_REL_PATTERN.test(rel) && !rel.includes("..");
}

async function readRegularFileOptional(filePath: string): Promise<Buffer | undefined> {
  try {
    const stats = await lstat(filePath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(`Refusing non-regular Kimi credential file: ${path.basename(filePath)}`);
    }
    return await readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export interface LiveKimiCredentialTarget {
  readonly filePath: string;
  readonly region: KimiRegion;
}

async function listGlobalCredentialNames(kimiHome: string): Promise<string[]> {
  const credentialsDir = path.join(kimiHome, "credentials");
  try {
    if (process.platform !== "win32") {
      const dirStats = await lstat(credentialsDir);
      if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
        throw new Error("Refusing non-directory Kimi credentials path");
      }
    }
    const entries = await readdir(credentialsDir, { withFileTypes: true });
    return entries
      .map((entry) => entry.name)
      .filter((name) => GLOBAL_CREDENTIAL_PATTERN.test(name) && !name.includes(".."))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function captureLiveKimiOAuthBundle(
  kimiHome: string,
): Promise<AuthSlotFileBundle | null> {
  const bundle: AuthSlotFileBundle = {};
  let hasCredentialFile = false;

  const mainland = await readRegularFileOptional(path.join(kimiHome, MAINLAND_CREDENTIAL_REL));
  if (mainland) {
    bundle[MAINLAND_CREDENTIAL_REL] = mainland;
    hasCredentialFile = true;
  }

  const credentialsDir = path.join(kimiHome, "credentials");
  for (const name of await listGlobalCredentialNames(kimiHome)) {
    const content = await readRegularFileOptional(path.join(credentialsDir, name));
    if (content) {
      bundle[`credentials/${name}`] = content;
      hasCredentialFile = true;
    }
  }

  if (!hasCredentialFile) return null;

  for (const rel of REGION_FILE_RELS) {
    const content = await readRegularFileOptional(path.join(kimiHome, rel));
    if (content) bundle[rel] = content;
  }

  const configBuf = await readRegularFileOptional(path.join(kimiHome, "config.toml"));
  if (configBuf) {
    const managed = extractManagedKimiProviderBlocks(configBuf.toString("utf8"));
    if (managed) {
      bundle[MANAGED_PROVIDER_BUNDLE_KEY] = Buffer.from(managed, "utf8");
    }
  }

  return bundle;
}

/**
 * Discovers live native Kimi OAuth credential files (`credentials/kimi-code.json` and
 * `credentials/kimi-code-env-*.json`) ordered by active region hint so quota probing stays
 * aligned with native auth discovery.
 */
export async function discoverLiveKimiCredentialTargets(
  kimiHome: string,
): Promise<LiveKimiCredentialTarget[]> {
  const mainlandPath = path.join(kimiHome, MAINLAND_CREDENTIAL_REL);
  const hasMainland =
    (await readRegularFileOptional(mainlandPath).catch(() => undefined)) !== undefined;

  const globalNames = await listGlobalCredentialNames(kimiHome).catch(() => []);
  const globalTargets: LiveKimiCredentialTarget[] = [];
  for (const name of globalNames) {
    const filePath = path.join(kimiHome, "credentials", name);
    const exists = (await readRegularFileOptional(filePath).catch(() => undefined)) !== undefined;
    if (exists) {
      globalTargets.push({ filePath, region: "global" });
    }
  }

  const mainlandTarget: LiveKimiCredentialTarget | undefined = hasMainland
    ? { filePath: mainlandPath, region: "mainland-cn" }
    : undefined;

  const [rawRegion, rawRegionJson] = await Promise.all(
    REGION_FILE_RELS.map((rel) =>
      readRegularFileOptional(path.join(kimiHome, rel)).catch(() => undefined),
    ),
  );
  const configuredRegion = parseKimiRegionFromContent(rawRegion, rawRegionJson);

  if (configuredRegion === "mainland-cn") {
    return [...(mainlandTarget ? [mainlandTarget] : []), ...globalTargets];
  }
  return [...globalTargets, ...(mainlandTarget ? [mainlandTarget] : [])];
}

export async function clearLiveKimiOAuthFiles(kimiHome: string): Promise<void> {
  await rm(path.join(kimiHome, MAINLAND_CREDENTIAL_REL), { force: true }).catch(() => undefined);

  const credentialsDir = path.join(kimiHome, "credentials");
  const entries = await readdir(credentialsDir).catch(() => []);
  for (const name of entries) {
    if (!GLOBAL_CREDENTIAL_PATTERN.test(name)) continue;
    await rm(path.join(credentialsDir, name), { force: true }).catch(() => undefined);
  }

  for (const rel of REGION_FILE_RELS) {
    await rm(path.join(kimiHome, rel), { force: true }).catch(() => undefined);
  }

  const configPath = path.join(kimiHome, "config.toml");
  const configBuf = await readRegularFileOptional(configPath).catch(() => undefined);
  if (configBuf) {
    const stripped = stripManagedKimiProviderConfig(configBuf.toString("utf8"));
    await atomicWritePrivateFile(configPath, stripped);
  }
}

export async function installLiveKimiOAuthBundle(
  kimiHome: string,
  bundle: AuthSlotFileBundle,
): Promise<void> {
  await clearLiveKimiOAuthFiles(kimiHome);

  for (const [rel, content] of Object.entries(bundle)) {
    if (rel === MANAGED_PROVIDER_BUNDLE_KEY) continue;
    if (
      rel !== MAINLAND_CREDENTIAL_REL &&
      !isAllowedGlobalCredentialRel(rel) &&
      !(REGION_FILE_RELS as readonly string[]).includes(rel)
    ) {
      continue;
    }
    await atomicWritePrivateFile(path.join(kimiHome, ...rel.split("/")), content);
  }

  const managedEntry = bundle[MANAGED_PROVIDER_BUNDLE_KEY];
  if (managedEntry !== undefined) {
    const configPath = path.join(kimiHome, "config.toml");
    const existing = await readRegularFileOptional(configPath).catch(() => undefined);
    const managedText = Buffer.isBuffer(managedEntry)
      ? managedEntry.toString("utf8")
      : managedEntry;
    const merged = mergeManagedKimiProviderConfig(existing?.toString("utf8"), managedText);
    await atomicWritePrivateFile(configPath, merged);
  }
}

function parseKimiRegionFromContent(
  rawRegion: Buffer | string | undefined,
  rawRegionJson: Buffer | string | undefined,
): KimiRegion | undefined {
  if (rawRegion !== undefined) {
    const text = (Buffer.isBuffer(rawRegion) ? rawRegion.toString("utf8") : rawRegion).trim();
    if (isKimiRegion(text)) return text;
  }
  if (rawRegionJson !== undefined) {
    try {
      const parsed = JSON.parse(
        Buffer.isBuffer(rawRegionJson) ? rawRegionJson.toString("utf8") : rawRegionJson,
      ) as Record<string, unknown>;
      if (isKimiRegion(parsed.region)) return parsed.region;
    } catch {
      // Ignore invalid JSON.
    }
  }
  return undefined;
}

function detectRegionFromBundle(bundle: AuthSlotFileBundle): KimiRegion {
  const configured = parseKimiRegionFromContent(bundle.region, bundle["region.json"]);
  if (configured) return configured;
  if (Object.keys(bundle).some((key) => isAllowedGlobalCredentialRel(key))) {
    return "global";
  }
  return "mainland-cn";
}

function labelForKimiOAuth(region: KimiRegion, indexHint?: number): string {
  const regionLabel = region === "global" ? "Global" : "Mainland CN";
  return indexHint && indexHint > 1
    ? `Kimi (${regionLabel}) #${indexHint}`
    : `Kimi (${regionLabel})`;
}

async function terminateChildProcessTree(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  const signalProcess = (signal: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    if (process.platform === "win32") {
      try {
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        child.kill();
      }
      return;
    }
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Process already exited.
      }
    }
  };

  signalProcess("SIGTERM");
  const finished = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), KILL_GRACE_MS)),
  ]);
  if (!finished && child.exitCode === null && child.signalCode === null) {
    signalProcess("SIGKILL");
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 1_000))]);
  }
}

export class KimiAuthCapability implements HarnessAuthCapability {
  readonly #deps: KimiAuthDependencies;
  readonly #store: AuthSlotStore | null;
  readonly #now: () => Date;
  readonly #loginTimeoutMs: number;
  #activeLogin: ActiveKimiLogin | null = null;
  #lastTerminalLogin: HarnessAuthActiveLogin | null = null;
  #overlayLoadPromise: Promise<void> | undefined;
  #runtimeOverlay: KimiAuthRuntimeOverlay = { suppressEnvApiKeys: false };
  #disposed = false;

  constructor(deps: KimiAuthDependencies) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => new Date());
    this.#loginTimeoutMs = deps.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    this.#store = deps.authSlotsDir
      ? createAuthSlotStore({
          harnessId: KIMI_HARNESS_ID,
          authSlotsDir: deps.authSlotsDir,
          now: this.#now,
        })
      : null;
  }

  #kimiHome(environment: NodeJS.ProcessEnv = this.#deps.environment()): string {
    return getKimiCodeHome(this.#deps.homeDirectory, environment);
  }

  async resolveRuntimeOverlay(): Promise<KimiAuthRuntimeOverlay> {
    if (!this.#store) {
      return { ...this.#runtimeOverlay };
    }
    if (!this.#overlayLoadPromise) {
      this.#overlayLoadPromise = this.#syncRuntimeOverlayFromStore();
    }
    await this.#overlayLoadPromise;
    return { ...this.#runtimeOverlay };
  }

  async #syncRuntimeOverlayFromStore(): Promise<void> {
    if (!this.#store) return;
    try {
      const index = await this.#store.readIndex();
      if (!index.activeSlotId) {
        this.#runtimeOverlay = { suppressEnvApiKeys: false };
        return;
      }
      const activeSlot = index.slots.find((slot) => slot.id === index.activeSlotId);
      if (!activeSlot) {
        this.#runtimeOverlay = { suppressEnvApiKeys: false };
        return;
      }
      if (activeSlot.authKind === "api-key") {
        const secret = await this.#store.readSlotJson<KimiApiKeyPayload>(
          activeSlot.id,
          API_KEY_SECRET_FILE,
        );
        this.#runtimeOverlay = {
          apiKey: secret.apiKey,
          suppressEnvApiKeys: false,
        };
      } else {
        this.#runtimeOverlay = { suppressEnvApiKeys: true };
      }
    } catch {
      this.#runtimeOverlay = { suppressEnvApiKeys: false };
    }
  }

  async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
    switch (params.action) {
      case "status":
        return this.#status();
      case "loginStart":
        return this.#loginStart(params);
      case "loginStatus":
        return this.#loginStatus(params.loginId);
      case "loginSubmit":
        throw new Error("Kimi Code authentication does not accept submitted codes or callbacks");
      case "loginCancel":
        return this.#loginCancel(params.loginId);
      case "switchAccount":
        return this.#switchAccount(params.accountId);
      case "logout":
        return this.#logout(params.accountId);
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    if (this.#activeLogin) {
      await this.#cancelActiveLogin(true);
    }
  }

  #activeLoginSnapshot(login: ActiveKimiLogin): HarnessAuthActiveLogin {
    return {
      loginId: login.loginId,
      methodId: login.methodId,
      primitive: "device-code",
      state: login.state,
      ...(login.verificationUri ? { verificationUri: login.verificationUri } : {}),
      ...(login.userCode ? { userCode: login.userCode } : {}),
      ...(login.instructions ? { instructions: login.instructions } : {}),
      ...(login.error ? { error: login.error } : {}),
    };
  }

  async #buildStatus(activeLogin?: HarnessAuthActiveLogin): Promise<HarnessAuthStatus> {
    await this.resolveRuntimeOverlay();
    const env = this.#deps.environment();
    const kimiHome = this.#kimiHome(env);
    const liveBundle = await captureLiveKimiOAuthBundle(kimiHome).catch(() => null);
    const envApiKey = env.KIMI_CODE_API_KEY?.trim() || env.KIMI_API_KEY?.trim();

    const accounts: HarnessAuthAccount[] = [];
    let activeAccountId: string | undefined;
    let authenticated = false;

    if (this.#store) {
      const index = await this.#store.readIndex();
      for (const slot of index.slots) {
        const isActive = slot.id === index.activeSlotId;
        const slotAvailable =
          !isActive ||
          (slot.authKind === "api-key"
            ? Boolean(this.#runtimeOverlay.apiKey)
            : liveBundle !== null);
        if (isActive && slotAvailable) {
          activeAccountId = slot.id;
          authenticated = true;
        }
        accounts.push({
          id: slot.id,
          label: slot.label,
          ...(slot.email ? { email: slot.email } : {}),
          ...(slot.plan ? { plan: slot.plan } : {}),
          ...(slot.provider ? { provider: slot.provider } : {}),
          authKind: slot.authKind,
          active: isActive && slotAvailable,
          removable: true,
          switchable: true,
          ...(slot.cachedQuotaSummary ? { cachedQuotaSummary: slot.cachedQuotaSummary } : {}),
          updatedAt: slot.updatedAt,
        });
      }
    }

    if (!authenticated && liveBundle) {
      const region = detectRegionFromBundle(liveBundle);
      authenticated = true;
      activeAccountId = "kimi-native-oauth";
      accounts.unshift({
        id: activeAccountId,
        label: labelForKimiOAuth(region),
        provider: region,
        authKind: "oauth",
        active: true,
        removable: true,
        switchable: false,
      });
    } else if (!authenticated && envApiKey && !this.#runtimeOverlay.suppressEnvApiKeys) {
      authenticated = true;
      activeAccountId = "kimi-env-api-key";
      accounts.unshift({
        id: activeAccountId,
        label: "Kimi API Key (Environment)",
        authKind: "api-key",
        active: true,
        removable: false,
        switchable: false,
      });
    }

    return harnessAuthStatusSchema.parse({
      harnessId: KIMI_HARNESS_ID,
      mode: "single-slot",
      authenticated,
      ...(activeAccountId ? { activeAccountId } : {}),
      accounts,
      methods: [...KIMI_AUTH_METHODS],
      ...(activeLogin ? { activeLogin } : {}),
    });
  }

  async #status(): Promise<HarnessAuthStatus> {
    const active =
      this.#activeLogin &&
      (this.#activeLogin.state === "starting" || this.#activeLogin.state === "waiting")
        ? this.#activeLoginSnapshot(this.#activeLogin)
        : undefined;
    return this.#buildStatus(active);
  }

  async #upsertSlotUnlocked(slot: AuthSlotMetadata, setActive: boolean): Promise<void> {
    if (!this.#store) return;
    const index = await this.#store.readIndex();
    const existingPosition = index.slots.findIndex((entry) => entry.id === slot.id);
    if (existingPosition >= 0) {
      index.slots[existingPosition] = slot;
    } else {
      index.slots.push(slot);
    }
    if (setActive) {
      index.activeSlotId = slot.id;
    }
    await this.#store.writeIndex(index);
  }

  async #captureCurrentSlotUnlocked(): Promise<{
    previousActiveSlotId?: string;
    liveBackup: AuthSlotFileBundle | null;
  }> {
    const kimiHome = this.#kimiHome();
    const liveBundle = await captureLiveKimiOAuthBundle(kimiHome);
    if (!this.#store) {
      return { liveBackup: liveBundle };
    }
    const index = await this.#store.readIndex();
    const activeSlot = index.activeSlotId
      ? index.slots.find((slot) => slot.id === index.activeSlotId)
      : undefined;
    if (activeSlot && activeSlot.authKind === "oauth" && liveBundle) {
      await this.#store.writeSlotFiles(activeSlot.id, liveBundle);
      await this.#upsertSlotUnlocked(
        {
          ...activeSlot,
          updatedAt: this.#now().toISOString(),
        },
        false,
      );
    } else if (liveBundle) {
      for (const slot of index.slots) {
        if (slot.authKind !== "oauth") continue;
        const existingFiles = await this.#store.readSlotFiles(slot.id).catch(() => null);
        if (existingFiles && kimiBundlesEqual(existingFiles, liveBundle)) {
          return {
            ...(index.activeSlotId ? { previousActiveSlotId: index.activeSlotId } : {}),
            liveBackup: liveBundle,
          };
        }
      }
      const region = detectRegionFromBundle(liveBundle);
      const slotId = `oauth-${randomUUID().slice(0, 8)}`;
      await this.#store.writeSlotFiles(slotId, liveBundle);
      await this.#upsertSlotUnlocked(
        {
          id: slotId,
          label: labelForKimiOAuth(region, index.slots.length + 1),
          provider: region,
          authKind: "oauth",
          updatedAt: this.#now().toISOString(),
          extra: { region },
        },
        !activeSlot,
      );
      return {
        previousActiveSlotId: activeSlot ? activeSlot.id : slotId,
        liveBackup: liveBundle,
      };
    }
    return {
      ...(index.activeSlotId ? { previousActiveSlotId: index.activeSlotId } : {}),
      liveBackup: liveBundle,
    };
  }

  async #loginStart(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    if (params.methodId === KIMI_API_KEY_METHOD_ID) {
      return this.#loginWithApiKey(params);
    }
    if (params.methodId === KIMI_DEVICE_METHOD_ID) {
      return this.#loginWithDeviceCode(params);
    }
    throw new Error(`Unsupported Kimi Code auth method: '${params.methodId}'`);
  }

  async #loginWithApiKey(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    const apiKey = params.secrets?.apiKey?.trim();
    if (!apiKey) {
      throw new Error("Kimi Code API key is required");
    }
    const rawRegion = params.options?.region?.trim();
    const region: KimiRegion | undefined =
      rawRegion && rawRegion.length > 0
        ? isKimiRegion(rawRegion)
          ? rawRegion
          : (() => {
              throw new Error(`Unsupported Kimi Code region: '${rawRegion}'`);
            })()
        : undefined;
    const customLabel = params.options?.label?.trim().slice(0, 120);

    if (this.#activeLogin) {
      await this.#cancelActiveLogin(true);
    }
    this.#lastTerminalLogin = null;

    await this.#deps.prepareForAuthMutation();
    const kimiHome = this.#kimiHome();

    const saveAndInstall = async () => {
      await this.#captureCurrentSlotUnlocked();
      await clearLiveKimiOAuthFiles(kimiHome);

      if (this.#store) {
        const index = await this.#store.readIndex();
        const activeSlot = index.activeSlotId
          ? index.slots.find((slot) => slot.id === index.activeSlotId)
          : undefined;
        const slotId =
          !params.addAsNewSlot && activeSlot?.authKind === "api-key"
            ? activeSlot.id
            : `apikey-${randomUUID().slice(0, 8)}`;
        const payload: KimiApiKeyPayload = {
          apiKey,
          ...(region ? { region } : {}),
        };
        await this.#store.writeSlotJson(slotId, payload, API_KEY_SECRET_FILE);
        const defaultLabel = region
          ? `Kimi API Key (${region === "global" ? "Global" : "Mainland CN"})`
          : "Kimi API Key";
        await this.#upsertSlotUnlocked(
          {
            id: slotId,
            label: customLabel || defaultLabel,
            ...(region ? { provider: region } : {}),
            authKind: "api-key",
            updatedAt: this.#now().toISOString(),
            ...(region ? { extra: { region } } : {}),
          },
          true,
        );
      }

      this.#overlayLoadPromise = Promise.resolve();
      this.#runtimeOverlay = { apiKey, suppressEnvApiKeys: false };
    };

    if (this.#store) {
      await this.#store.withLock(saveAndInstall);
    } else {
      await saveAndInstall();
    }

    this.#deps.invalidateAfterAuthMutation();
    return this.#buildStatus();
  }

  async #loginWithDeviceCode(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    const rawRegion = params.options?.region?.trim() || "mainland-cn";
    if (!isKimiRegion(rawRegion)) {
      throw new Error(`Unsupported Kimi Code region: '${rawRegion}'`);
    }
    const region = rawRegion;

    if (this.#activeLogin) {
      await this.#cancelActiveLogin(true);
    }
    this.#lastTerminalLogin = null;

    await this.#deps.prepareForAuthMutation();
    if (this.#disposed) {
      throw new Error("Kimi Code Auth capability is disposed");
    }

    const baseEnv = this.#deps.environment();
    const executable = this.#deps.resolveExecutable(baseEnv);
    const kimiHome = this.#kimiHome(baseEnv);

    let preLoginBackup: AuthSlotFileBundle | null | undefined;
    let preLoginActiveSlotId: string | undefined;

    if (params.addAsNewSlot) {
      const captured = this.#store
        ? await this.#store.withLock(() => this.#captureCurrentSlotUnlocked())
        : await this.#captureCurrentSlotUnlocked();
      if (this.#disposed) {
        throw new Error("Kimi Code Auth capability is disposed");
      }
      preLoginBackup = captured.liveBackup;
      preLoginActiveSlotId = captured.previousActiveSlotId;
      if (preLoginBackup) {
        await clearLiveKimiOAuthFiles(kimiHome);
      }
    } else if (this.#store) {
      const captured = await this.#store.withLock(async () => {
        const index = await this.#store!.readIndex();
        const activeSlot = index.activeSlotId
          ? index.slots.find((slot) => slot.id === index.activeSlotId)
          : undefined;
        if (!activeSlot || activeSlot.authKind !== "oauth") {
          return this.#captureCurrentSlotUnlocked();
        }
        return {
          ...(index.activeSlotId ? { previousActiveSlotId: index.activeSlotId } : {}),
          liveBackup: await captureLiveKimiOAuthBundle(kimiHome).catch(() => null),
        };
      });
      if (this.#disposed) {
        throw new Error("Kimi Code Auth capability is disposed");
      }
      preLoginBackup = captured.liveBackup;
      preLoginActiveSlotId = captured.previousActiveSlotId;
    }

    if (this.#disposed) {
      if (params.addAsNewSlot && preLoginBackup) {
        await installLiveKimiOAuthBundle(kimiHome, preLoginBackup).catch(() => undefined);
      }
      throw new Error("Kimi Code Auth capability is disposed");
    }

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...baseEnv,
      KIMI_CODE_HOME: kimiHome,
    };
    delete childEnv.KIMI_CODE_API_KEY;
    delete childEnv.KIMI_API_KEY;

    const invocation = commandInvocation(executable, ["login", "--region", region], childEnv);
    const child = spawn(invocation.command, invocation.arguments, {
      env: childEnv,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });

    const loginId = randomUUID();
    const progressWaiters = new Set<() => void>();
    const notifyOutput = () => {
      for (const resolve of progressWaiters) resolve();
      progressWaiters.clear();
    };
    const waitForProgress = (timeoutMs: number) =>
      new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          progressWaiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        progressWaiters.add(done);
      });

    let stderrBuffer = "";
    let stdoutBuffer = "";
    let settleFinished!: () => void;
    const settled = new Promise<void>((resolve) => {
      settleFinished = resolve;
    });

    const timeout = setTimeout(() => {
      if (!login.cancelled && (login.state === "starting" || login.state === "waiting")) {
        login.error = "Kimi Code device login timed out";
        login.state = "failed";
        void terminateChildProcessTree(child);
      }
    }, this.#loginTimeoutMs);
    timeout.unref();

    const login: ActiveKimiLogin = {
      loginId,
      methodId: KIMI_DEVICE_METHOD_ID,
      region,
      kimiHome,
      addAsNewSlot: params.addAsNewSlot === true,
      state: "starting",
      instructions: "Waiting for Kimi Code verification link and code...",
      child,
      timeout,
      cancelled: false,
      ...(preLoginBackup !== undefined ? { preLoginBackup } : {}),
      ...(preLoginActiveSlotId ? { preLoginActiveSlotId } : {}),
      settled,
      notifyOutput,
      waitForProgress,
    };

    const handleChunk = (source: "stderr" | "stdout", chunk: Buffer | string) => {
      const text = chunk.toString("utf8");
      if (source === "stderr") {
        stderrBuffer = `${stderrBuffer}${text}`.slice(-16_384);
      } else {
        stdoutBuffer = `${stdoutBuffer}${text}`.slice(-16_384);
      }
      // Prefer stderr (Kimi CLI prints device code prompt on stderr), fall back to stdout.
      const parsedStderr = parseKimiDeviceLoginOutput(stderrBuffer);
      const parsedStdout = parseKimiDeviceLoginOutput(stdoutBuffer);
      const nextUri = parsedStderr.verificationUri ?? parsedStdout.verificationUri;
      const nextCode = parsedStderr.userCode ?? parsedStdout.userCode;
      let changed = false;
      if (nextUri && login.verificationUri !== nextUri) {
        login.verificationUri = nextUri;
        changed = true;
      }
      if (nextCode && login.userCode !== nextCode) {
        login.userCode = nextCode;
        changed = true;
      }
      if ((login.verificationUri || login.userCode) && login.state === "starting") {
        login.state = "waiting";
        login.instructions = login.userCode
          ? `Open the verification URL and enter code ${login.userCode}.`
          : "Open the verification URL to complete Kimi Code sign-in.";
        changed = true;
      }
      if (changed) notifyOutput();
    };

    child.stderr.on("data", (chunk: Buffer | string) => handleChunk("stderr", chunk));
    child.stdout.on("data", (chunk: Buffer | string) => handleChunk("stdout", chunk));

    const finishLogin = async (exitCode: number | null, spawnError?: Error) => {
      clearTimeout(login.timeout);
      try {
        if (login.cancelled || this.#disposed) {
          await this.#restorePreLoginBackup(login);
          return;
        }
        if (spawnError || exitCode !== 0) {
          await this.#restorePreLoginBackup(login);
          login.state = "failed";
          login.error =
            login.error ??
            (spawnError
              ? `Failed to start Kimi Code login: ${spawnError.message}`
              : `Kimi Code login exited with code ${exitCode ?? "unknown"}`);
          this.#lastTerminalLogin = this.#activeLoginSnapshot(login);
          return;
        }

        const newBundle = await captureLiveKimiOAuthBundle(kimiHome);
        if (login.cancelled || this.#disposed || this.#activeLogin !== login) {
          await this.#restorePreLoginBackup(login);
          return;
        }
        if (!newBundle) {
          await this.#restorePreLoginBackup(login);
          login.state = "failed";
          login.error = "Kimi Code login completed without writing credentials";
          this.#lastTerminalLogin = this.#activeLoginSnapshot(login);
          return;
        }

        const detectedRegion = detectRegionFromBundle(newBundle) || login.region;
        if (this.#store) {
          await this.#store.withLock(async () => {
            if (login.cancelled || this.#disposed || this.#activeLogin !== login) return;
            const index = await this.#store!.readIndex();
            const existingActive = index.activeSlotId
              ? index.slots.find((slot) => slot.id === index.activeSlotId)
              : undefined;
            const reuseExistingSlot =
              !login.addAsNewSlot && existingActive && existingActive.authKind === "oauth";
            const slotId = reuseExistingSlot
              ? existingActive.id
              : `oauth-${randomUUID().slice(0, 8)}`;
            await this.#store!.writeSlotFiles(slotId, newBundle);
            if (login.cancelled || this.#disposed || this.#activeLogin !== login) return;
            await this.#upsertSlotUnlocked(
              {
                id: slotId,
                label: reuseExistingSlot
                  ? existingActive.label
                  : labelForKimiOAuth(detectedRegion, index.slots.length + 1),
                provider: detectedRegion,
                authKind: "oauth",
                updatedAt: this.#now().toISOString(),
                extra: { region: detectedRegion },
              },
              true,
            );
          });
        }
        if (login.cancelled || this.#disposed || this.#activeLogin !== login) {
          return;
        }

        this.#overlayLoadPromise = Promise.resolve();
        this.#runtimeOverlay = { suppressEnvApiKeys: true };
        this.#deps.invalidateAfterAuthMutation();
        login.state = "succeeded";
        login.instructions = "Signed in to Kimi Code.";
        this.#lastTerminalLogin = this.#activeLoginSnapshot(login);
      } finally {
        if (this.#activeLogin === login) {
          this.#activeLogin = null;
        }
        notifyOutput();
        settleFinished();
      }
    };

    let handledExit = false;
    child.once("error", (error) => {
      if (handledExit) return;
      handledExit = true;
      void finishLogin(null, error);
    });
    child.once("close", (code) => {
      if (handledExit) return;
      handledExit = true;
      void finishLogin(code);
    });

    this.#activeLogin = login;

    // Wait briefly so verificationUri & userCode are usually available immediately in loginStart.
    const deadline = Date.now() + LOGIN_START_PROBE_MS;
    while (
      this.#activeLogin === login &&
      (login.state === "starting" || login.state === "waiting") &&
      !(login.verificationUri && login.userCode)
    ) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await waitForProgress(remaining);
    }

    const snapshot =
      this.#activeLogin === login
        ? this.#activeLoginSnapshot(login)
        : (this.#lastTerminalLogin ?? this.#activeLoginSnapshot(login));
    return this.#buildStatus(snapshot);
  }

  async #loginStatus(loginId: string): Promise<HarnessAuthStatus> {
    if (this.#activeLogin?.loginId === loginId) {
      return this.#buildStatus(this.#activeLoginSnapshot(this.#activeLogin));
    }
    if (this.#lastTerminalLogin?.loginId === loginId) {
      return this.#buildStatus(this.#lastTerminalLogin);
    }
    throw new Error(`Kimi Code login session '${loginId}' was not found`);
  }

  async #restorePreLoginBackup(login: ActiveKimiLogin): Promise<void> {
    if (!login.restorePromise) {
      login.restorePromise = (async () => {
        if (login.addAsNewSlot && login.preLoginBackup) {
          await installLiveKimiOAuthBundle(login.kimiHome, login.preLoginBackup).catch(
            () => undefined,
          );
        }
      })();
    }
    await login.restorePromise;
  }

  async #cancelActiveLogin(restoreBackup: boolean): Promise<void> {
    const login = this.#activeLogin;
    if (!login) return;
    login.cancelled = true;
    if (!restoreBackup) {
      delete login.preLoginBackup;
    }
    clearTimeout(login.timeout);
    await terminateChildProcessTree(login.child);
    await login.settled.catch(() => undefined);
    if (restoreBackup) {
      await this.#restorePreLoginBackup(login);
    }
    if (this.#activeLogin === login) {
      this.#activeLogin = null;
    }
  }

  async #loginCancel(loginId: string): Promise<HarnessAuthStatus> {
    if (this.#activeLogin?.loginId === loginId) {
      await this.#cancelActiveLogin(true);
    }
    if (this.#lastTerminalLogin?.loginId === loginId) {
      this.#lastTerminalLogin = null;
    }
    return this.#status();
  }

  async #switchAccount(accountId: string): Promise<HarnessAuthStatus> {
    if (!this.#store) {
      throw new Error("Kimi Code Account slot storage is unavailable");
    }
    if (this.#activeLogin) {
      await this.#cancelActiveLogin(true);
    }
    this.#lastTerminalLogin = null;

    await this.#deps.prepareForAuthMutation();
    const kimiHome = this.#kimiHome();

    await this.#store.withLock(async () => {
      const index = await this.#store!.readIndex();
      const targetSlot = index.slots.find((slot) => slot.id === accountId);
      if (!targetSlot) {
        throw new Error(`Kimi Code Account slot '${accountId}' does not exist`);
      }
      if (index.activeSlotId === accountId) {
        if (targetSlot.authKind === "oauth") {
          const liveBundle = await captureLiveKimiOAuthBundle(kimiHome);
          if (!liveBundle) {
            const files = await this.#store!.readSlotFiles(accountId);
            await installLiveKimiOAuthBundle(kimiHome, files);
            this.#overlayLoadPromise = Promise.resolve();
            this.#runtimeOverlay = { suppressEnvApiKeys: true };
          }
        }
        return;
      }
      const activeSlot = index.activeSlotId
        ? index.slots.find((slot) => slot.id === index.activeSlotId)
        : undefined;
      if (!activeSlot || activeSlot.authKind !== "oauth") {
        await this.#captureCurrentSlotUnlocked();
      }
    });

    await this.#store.saveBeforeSwitch<KimiSlotPayload>({
      targetSlotId: accountId,
      captureCurrent: async () => {
        const index = await this.#store!.readIndex();
        const activeSlot = index.activeSlotId
          ? index.slots.find((slot) => slot.id === index.activeSlotId)
          : undefined;
        if (!activeSlot || activeSlot.authKind === "api-key") {
          return null;
        }
        const liveBundle = await captureLiveKimiOAuthBundle(kimiHome);
        return liveBundle ? { kind: "oauth", files: liveBundle } : null;
      },
      saveSlotPayload: async (slotId, payload) => {
        if (payload.kind === "oauth") {
          await this.#store!.writeSlotFiles(slotId, payload.files);
        }
      },
      loadSlotPayload: async (slotId) => {
        const index = await this.#store!.readIndex();
        const slot = index.slots.find((entry) => entry.id === slotId);
        if (!slot) throw new Error(`Kimi Code Account slot '${slotId}' does not exist`);
        if (slot.authKind === "api-key") {
          const secret = await this.#store!.readSlotJson<KimiApiKeyPayload>(
            slotId,
            API_KEY_SECRET_FILE,
          );
          if (!secret?.apiKey?.trim()) {
            throw new Error(`Kimi Code API key slot '${slotId}' is corrupted`);
          }
          return {
            kind: "api-key",
            apiKey: secret.apiKey,
            ...(secret.region ? { region: secret.region } : {}),
          };
        }
        const files = await this.#store!.readSlotFiles(slotId);
        return { kind: "oauth", files };
      },
      installTarget: async (payload: KimiSlotPayload, _targetSlot: AuthSlotMetadata) => {
        if (payload.kind === "oauth") {
          await installLiveKimiOAuthBundle(kimiHome, payload.files);
          this.#overlayLoadPromise = Promise.resolve();
          this.#runtimeOverlay = { suppressEnvApiKeys: true };
        } else {
          await clearLiveKimiOAuthFiles(kimiHome);
          this.#overlayLoadPromise = Promise.resolve();
          this.#runtimeOverlay = { apiKey: payload.apiKey, suppressEnvApiKeys: false };
        }
      },
    });

    this.#deps.invalidateAfterAuthMutation();
    return this.#buildStatus();
  }

  async #logout(accountId?: string): Promise<HarnessAuthStatus> {
    if (accountId !== undefined) {
      const index = this.#store ? await this.#store.readIndex() : undefined;
      const isActiveNative = accountId === "kimi-native-oauth" && (!index || !index.activeSlotId);
      const isActiveSlot = Boolean(index?.activeSlotId && accountId === index.activeSlotId);
      if (!isActiveNative && !isActiveSlot) {
        if (this.#store && index?.slots.some((slot) => slot.id === accountId)) {
          await this.#store.deleteSlot(accountId);
        }
        return this.#status();
      }
    }

    if (this.#activeLogin) {
      await this.#cancelActiveLogin(false);
    }
    this.#lastTerminalLogin = null;

    await this.#deps.prepareForAuthMutation();
    await this.resolveRuntimeOverlay();
    const env = this.#deps.environment();
    const kimiHome = this.#kimiHome(env);

    const index = this.#store ? await this.#store.readIndex() : undefined;
    const activeSlotId = index?.activeSlotId;
    const activeSlot = activeSlotId
      ? index?.slots.find((slot) => slot.id === activeSlotId)
      : undefined;
    const isApiKeyActive =
      activeSlot?.authKind === "api-key" || Boolean(this.#runtimeOverlay.apiKey);

    if (!isApiKeyActive) {
      // Kimi CLI v2.9.1 has no `kimi logout` subcommand; invoke short-lived ACP JSON-RPC `"logout"`.
      const acpEnv: NodeJS.ProcessEnv = {
        ...env,
        KIMI_CODE_HOME: kimiHome,
        KIMI_CODE_API_KEY: undefined,
        KIMI_API_KEY: undefined,
      };
      await this.#deps.runAcpLogout(acpEnv).catch(() => undefined);
      // Always clean native credential files & managed provider block as fallback.
      await clearLiveKimiOAuthFiles(kimiHome);
    }

    if (this.#store) {
      const targetToDelete = accountId ?? activeSlotId;
      if (
        targetToDelete &&
        targetToDelete !== "kimi-native-oauth" &&
        targetToDelete !== "kimi-env-api-key"
      ) {
        await this.#store.deleteSlot(targetToDelete);
      } else {
        await this.#store.setActiveSlot(undefined);
      }
    }

    this.#overlayLoadPromise = Promise.resolve();
    this.#runtimeOverlay = { suppressEnvApiKeys: false };
    this.#deps.invalidateAfterAuthMutation();
    return this.#buildStatus();
  }
}
