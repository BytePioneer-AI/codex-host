import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  existsSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  readdirSync,
  lstatSync,
  renameSync,
  rmdirSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve as resolveModule } from "import-meta-resolve";
import type {
  HarnessCredentialImports,
  HarnessCredentialTransfer,
} from "@codexhost/harness-adapter";
import {
  credentialImportNameSchema,
  credentialImportRecordSchema,
  type CredentialImportRecord,
  type CredentialOtherLogin,
} from "@codexhost/shared-contracts";
import { findPiCliEntry, findPiPackageDirectory, resolvePiExecutable } from "./command.js";
import { resolvePiAgentDir } from "./pi-agent-dir.js";

type LockBackend = {
  withLock<T>(fn: (current: string | undefined) => { result: T; next?: string }): T;
};
export interface PiCredentialInstallation {
  backend: LockBackend;
  providerModules: Record<"openai-codex" | "xai", string>;
  reservedNames: string[];
  configuredProviderNames?(): Promise<string[]>;
  assertCurrent?(): void;
}
interface RecordFile {
  version: 1;
  owner: string;
  record: CredentialImportRecord;
  extension: string;
}
const PREFIX = "codexhost-account-";

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function parseAuth(raw: string | undefined): Record<string, unknown> {
  const value: unknown = JSON.parse(raw ?? "{}");
  if (!object(value)) throw new Error("Invalid Pi auth store");
  return value;
}
/**
 * What an OAuth credential in Pi actually is, read from its access token's own claims. Issuer plus
 * client id are the same pair the Codex and Grok exporters verify, so a credential is only labelled
 * when it is the kind codexhost already understands, whatever the user named the Pi entry. The
 * token itself never leaves this function.
 */
const OAUTH_VENDORS = [
  {
    issuer: "https://auth.openai.com",
    client: "app_EMoamEEZ73f0CkXaXp7hrann",
    vendor: "openai-codex",
  },
  { issuer: "https://auth.x.ai", client: "b1a00492-073a-47ea-816f-4c329264a828", vendor: "xai" },
] as const;
function describeOauth(credential: unknown): { label?: string; vendor?: "openai-codex" | "xai" } {
  if (!object(credential) || credential.type !== "oauth") return {};
  const token = credential.access;
  if (typeof token !== "string") return {};
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
  } catch {
    return {};
  }
  if (!object(claims)) return {};
  const match = OAUTH_VENDORS.find(
    (candidate) => claims.iss === candidate.issuer && claims.client_id === candidate.client,
  );
  const profile = claims["https://api.openai.com/profile"];
  const email = object(profile) ? profile.email : claims.email;
  return {
    ...(typeof email === "string" && email.length > 0 && email.length <= 512
      ? { label: email }
      : {}),
    ...(match ? { vendor: match.vendor } : {}),
  };
}
function writeAuth(filename: string, content: string): void {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
    renameSync(temporary, filename);
  } finally {
    rmSync(temporary, { force: true });
  }
}
function removeOwnedFiles(dir: string): void {
  rmSync(path.join(dir, "index.ts"), { force: true });
  rmSync(path.join(dir, "import.json"), { force: true });
  try {
    rmdirSync(dir);
  } catch {
    /* Preserve user-added files. */
  }
}

function resolvePiProviders(directory: string) {
  const parent = pathToFileURL(path.join(directory, "package.json")).href;
  const nested = path.join(directory, "node_modules/@earendil-works/pi-ai");
  const sibling = path.join(path.dirname(directory), "pi-ai");
  const root = realpathSync(existsSync(nested) ? nested : sibling);
  // Honor import-only exports, but never follow Node's upward search beyond this installation.
  function provider(id: string) {
    const url = resolveModule(`@earendil-works/pi-ai/providers/${id}`, parent);
    const local = path.relative(root, realpathSync(fileURLToPath(url)));
    if (local === ".." || local.startsWith(`..${path.sep}`) || path.isAbsolute(local))
      throw new Error("Pi provider is outside the selected Pi installation");
    return url;
  }
  return { all: provider("all"), "openai-codex": provider("openai-codex"), xai: provider("xai") };
}

/** Removing an owned import needs Pi's native lock, even when a Provider is unavailable. */
async function openPiStorage(
  command: string | undefined,
  environment: NodeJS.ProcessEnv,
  authPath: string,
) {
  const executable = resolvePiExecutable({ ...(command ? { command } : {}), environment });
  const directory = findPiPackageDirectory(executable);
  const cliEntry = directory ? findPiCliEntry(directory) : undefined;
  if (!directory || !cliEntry)
    throw new Error(
      "Pi credential import requires the official Pi installer or an npm installation",
    );
  const storage = await import(
    pathToFileURL(path.join(directory, "dist/core/auth-storage.js")).href
  );
  const backend: LockBackend = new storage.FileAuthStorageBackend(authPath);
  if (typeof backend.withLock !== "function") throw new Error("Pi auth storage lock unavailable");
  return { backend, directory, cliEntry, executable };
}

async function installation(
  command: string | undefined,
  environment: NodeJS.ProcessEnv,
  authPath: string,
): Promise<PiCredentialInstallation> {
  const { backend, directory, cliEntry, executable } = await openPiStorage(
    command,
    environment,
    authPath,
  );
  const { all: catalog, ...providerModules } = resolvePiProviders(directory);
  const all = await import(catalog);
  const providers = all.getBuiltinProviders();
  for (const [id, url] of Object.entries(providerModules)) {
    const module = await import(url);
    const provider = id === "xai" ? module.xaiProvider() : module.openaiCodexProvider();
    if (!provider.auth?.oauth || !provider.getModels().length)
      throw new Error("Pi version does not support subscription imports");
  }
  return {
    backend,
    providerModules,
    assertCurrent() {
      if (findPiPackageDirectory(executable) !== directory)
        throw new Error("Pi installation changed during import. Refresh and try again.");
    },
    reservedNames: providers.map((p: { id: string } | string) =>
      typeof p === "string" ? p : p.id,
    ),
    async configuredProviderNames() {
      // Native offline catalog includes providers registered by installed extensions.
      // This creates no Turn and passes no credential material on the command line.
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [cliEntry, "--offline", "--no-approve", "--list-models"],
        {
          cwd: existsSync(path.dirname(authPath)) ? path.dirname(authPath) : os.homedir(),
          env: { ...environment, PI_CODING_AGENT_DIR: path.dirname(authPath), PI_OFFLINE: "1" },
          timeout: 15_000,
          maxBuffer: 4 * 1024 * 1024,
        },
      );
      return stdout
        .split(/\r?\n/)
        .map((line) => line.trim().split(/\s+/)[0] ?? "")
        .filter(Boolean);
    },
  };
}

function extensionSource(
  moduleUrl: string,
  provider: "openai-codex" | "xai",
  name: string,
  owner: string,
): string {
  return `// Managed by codexhost. Removing this file disables the imported Provider.\nexport default async function (pi) {\n  const moduleUrl = ${JSON.stringify(moduleUrl)};\n  const nativeModule = await import(moduleUrl);\n  const native = nativeModule.${provider === "xai" ? "xaiProvider" : "openaiCodexProvider"}();\n  const oauth = native.auth.oauth;\n  const models = native.getModels().map(model => ({ ...model, provider: ${JSON.stringify(name)} }));\n  pi.registerProvider({\n    ...native, id: ${JSON.stringify(name)}, name: ${JSON.stringify(name)},\n    auth: { oauth: { ...oauth,\n      async refresh(credential, signal) {\n        return { ...await oauth.refresh(credential, signal), codexhostImportId: ${JSON.stringify(owner)} };\n      }\n    } },\n    getModels: () => models\n  });\n}\n`;
}

export function createPiCredentialImports(
  options: {
    command?: string;
    environment?: NodeJS.ProcessEnv;
    resolveInstallation?: (authPath: string) => Promise<PiCredentialInstallation>;
    writeAuth?: (filename: string, content: string) => void;
  } = {},
): HarnessCredentialImports {
  const env = { ...process.env, ...options.environment };
  const agentDir = resolvePiAgentDir(env);
  const authPath = path.join(agentDir, "auth.json");
  const extensionsDir = path.join(agentDir, "extensions");
  const saveAuth = (auth: Record<string, unknown>) =>
    (options.writeAuth ?? writeAuth)(authPath, JSON.stringify(auth, null, 2) + "\n");
  const resolve = () =>
    options.resolveInstallation?.(authPath) ?? installation(options.command, env, authPath);
  const storage = () =>
    options.resolveInstallation?.(authPath) ?? openPiStorage(options.command, env, authPath);
  const location = (name: string) =>
    path.join(extensionsDir, `${PREFIX}${credentialImportNameSchema.parse(name)}`);
  const readRecord = (name: string): RecordFile => {
    const dir = location(name);
    const metadata = path.join(dir, "import.json");
    const entry = path.join(dir, "index.ts");
    if (
      lstatSync(dir).isSymbolicLink() ||
      !lstatSync(metadata).isFile() ||
      !lstatSync(entry).isFile()
    )
      throw new Error("Imported configuration was changed; manage it in Pi");
    const value = JSON.parse(readFileSync(metadata, "utf8"));
    if (
      value.version !== 1 ||
      typeof value.owner !== "string" ||
      typeof value.extension !== "string"
    )
      throw new Error("Invalid import metadata");
    const record: unknown = value.record;
    if (!object(record)) throw new Error("Invalid import metadata");
    // Pick fields explicitly: metadata written by earlier versions carries extra keys.
    const parsed = credentialImportRecordSchema.parse({
      name: record.name,
      source: record.source,
      importedAt: record.importedAt,
    });
    if (parsed.name !== name) throw new Error("Import identity mismatch");
    // A rebind interrupted by process exit can leave either exact extension on disk.
    const extension = readFileSync(entry, "utf8");
    if (extension !== value.extension && extension !== value.pendingExtension)
      throw new Error("Imported configuration was changed; manage it in Pi");
    return { version: 1, owner: value.owner, record: parsed, extension };
  };
  const owned = (meta: RecordFile, auth: Record<string, unknown>) => {
    const credential = auth[meta.record.name];
    return (
      object(credential) &&
      credential.type === "oauth" &&
      credential.codexhostImportId === meta.owner
    );
  };
  const readAuth = (): Record<string, unknown> =>
    existsSync(authPath) ? parseAuth(readFileSync(authPath, "utf8")) : {};
  /**
   * Imports codexhost still owns. An entry the user rewrote or deleted in Pi is no longer ours, so
   * it drops out of this list silently and, when a credential remains, shows up as a Pi login.
   */
  const ownedRecords = (auth: Record<string, unknown>): CredentialImportRecord[] => {
    if (!existsSync(extensionsDir)) return [];
    const result: CredentialImportRecord[] = [];
    for (const entry of readdirSync(extensionsDir)) {
      if (!entry.startsWith(PREFIX)) continue;
      const name = entry.slice(PREFIX.length);
      if (!credentialImportNameSchema.safeParse(name).success) continue;
      if (!existsSync(path.join(location(name), "import.json"))) continue;
      try {
        const meta = readRecord(name);
        if (owned(meta, auth)) result.push(meta.record);
      } catch {
        // Unreadable or externally rewritten metadata is not ours to list.
      }
    }
    return result;
  };
  const providers = ["openai-codex", "xai"] as const;
  const snapshot = async () => {
    if (!existsSync(agentDir)) throw new Error("Pi has no configuration directory");
    try {
      await resolve();
    } catch (error) {
      // Cleanup still requires the native lock, but not a working Provider catalog.
      await storage();
      const imports = ownedRecords(readAuth());
      if (!imports.length) throw error;
      return { providers: [], imports };
    }
    return { providers, imports: ownedRecords(readAuth()) };
  };
  return {
    providers,
    snapshot,
    list: async () => (await snapshot()).imports,
    async listOthers() {
      // Provider, type, and a locally derived account label and vendor. No values, no expiries.
      const auth = readAuth();
      const ours = new Set(ownedRecords(auth).map((record) => record.name));
      const result = new Map<string, CredentialOtherLogin>();
      const usable = (provider: string) =>
        Boolean(provider) && provider.length <= 128 && !ours.has(provider) && !result.has(provider);
      for (const [provider, credential] of Object.entries(auth)) {
        if (!usable(provider)) continue;
        const type = object(credential) ? credential.type : undefined;
        result.set(provider, {
          provider,
          type: type === "oauth" || type === "api_key" ? type : "unknown",
          ...describeOauth(credential),
        });
      }
      // Custom Providers can keep their key in models.json instead. Providers configured there that
      // authenticate through auth.json are already listed above, so only keyed ones are added.
      const modelsPath = path.join(agentDir, "models.json");
      if (existsSync(modelsPath)) {
        const models: unknown = JSON.parse(readFileSync(modelsPath, "utf8"));
        const providers = object(models) && object(models.providers) ? models.providers : {};
        for (const [provider, definition] of Object.entries(providers)) {
          if (!usable(provider) || !object(definition) || !definition.apiKey) continue;
          const name = definition.name;
          const label = typeof name === "string" && name && name !== provider ? name : undefined;
          result.set(provider, { provider, type: "api_key", ...(label ? { label } : {}) });
        }
      }
      return [...result.values()].sort((a, b) => a.provider.localeCompare(b.provider));
    },
    async add(name: string, transfer: HarnessCredentialTransfer) {
      credentialImportNameSchema.parse(name);
      const sdk = await resolve();
      if (!this.providers.includes(transfer.source.provider))
        throw new Error("Unsupported credential source");
      if (
        sdk.reservedNames.includes(name) ||
        (await sdk.configuredProviderNames?.())?.includes(name)
      )
        throw new Error("Provider name already exists; choose another name");
      const owner = randomUUID();
      const record = credentialImportRecordSchema.parse({
        name,
        source: transfer.source,
        importedAt: new Date().toISOString(),
      });
      const extension = extensionSource(
        sdk.providerModules[transfer.source.provider],
        transfer.source.provider,
        name,
        owner,
      );
      const dir = location(name);
      let created = false;
      let committed = false;
      try {
        sdk.backend.withLock((current) => {
          const auth = parseAuth(current);
          const modelsPath = path.join(agentDir, "models.json");
          const models = existsSync(modelsPath) ? JSON.parse(readFileSync(modelsPath, "utf8")) : {};
          if (
            Object.hasOwn(auth, name) ||
            Object.hasOwn(models.providers ?? {}, name) ||
            existsSync(dir) ||
            existsSync(path.join(extensionsDir, `${name}-provider.ts`))
          )
            throw new Error("Provider name already exists; choose another name");
          mkdirSync(extensionsDir, { recursive: true, mode: 0o700 });
          mkdirSync(dir, { mode: 0o700 });
          created = true;
          writeFileSync(
            path.join(dir, "import.json"),
            JSON.stringify({ version: 1, owner, record, extension }),
            { flag: "wx", mode: 0o600 },
          );
          writeFileSync(path.join(dir, "index.ts"), extension, { flag: "wx", mode: 0o600 });
          auth[name] = { type: "oauth", ...transfer.oauth, codexhostImportId: owner };
          // The offline catalog check can outlive the release that supplied its modules.
          sdk.assertCurrent?.();
          saveAuth(auth);
          committed = true;
          return { result: undefined };
        });
      } catch (error) {
        if (created && !committed) removeOwnedFiles(dir);
        throw error;
      }
    },
    async reimport(name: string, transfer: HarnessCredentialTransfer) {
      const sdk = await resolve();
      sdk.backend.withLock((current) => {
        const meta = readRecord(name);
        const auth = parseAuth(current);
        if (
          !owned(meta, auth) ||
          meta.record.source.id !== transfer.source.id ||
          meta.record.source.provider !== transfer.source.provider
        )
          throw new Error("Import ownership or source account changed; refusing replacement");
        const metadataPath = path.join(location(name), "import.json");
        const extensionPath = path.join(location(name), "index.ts");
        const previous = readFileSync(metadataPath, "utf8");
        const extension = extensionSource(
          sdk.providerModules[transfer.source.provider],
          transfer.source.provider,
          name,
          meta.owner,
        );
        const final = JSON.stringify({
          ...meta,
          extension,
          record: { ...meta.record, importedAt: new Date().toISOString() },
        });
        const rebind = extension !== meta.extension;
        // Older Hosts compare only extension. Match the new file as soon as it is installed.
        const staged = rebind
          ? JSON.stringify({ ...meta, extension, pendingExtension: meta.extension })
          : final;
        sdk.assertCurrent?.();
        writeAuth(metadataPath, staged);
        try {
          if (rebind) {
            writeAuth(extensionPath, extension);
            writeAuth(metadataPath, final);
          }
          // Commit credentials last. No metadata writes may fail after this point.
          saveAuth({
            ...auth,
            [name]: { type: "oauth", ...transfer.oauth, codexhostImportId: meta.owner },
          });
        } catch (error) {
          try {
            const currentMetadata = readFileSync(metadataPath, "utf8");
            if (currentMetadata !== staged && currentMetadata !== final)
              throw new Error("Import metadata changed during rollback");
            if (rebind && readRecord(name).extension === extension) {
              // Cover both files during rollback too, even if recovery itself is interrupted.
              if (currentMetadata === final) writeAuth(metadataPath, staged);
              writeAuth(extensionPath, meta.extension);
            }
            writeAuth(metadataPath, previous);
          } catch (rollbackError) {
            throw new AggregateError([error, rollbackError], "Pi reimport and rollback failed");
          }
          throw error;
        }
        return { result: undefined };
      });
    },
    async remove(name, expected) {
      const { backend } = await storage();
      backend.withLock((current) => {
        const meta = readRecord(name);
        const auth = parseAuth(current);
        if (
          !owned(meta, auth) ||
          (expected &&
            (meta.record.source.id !== expected.sourceId ||
              meta.record.importedAt !== expected.importedAt))
        )
          throw new Error("Imported configuration was changed; manage it in Pi");
        saveAuth(Object.fromEntries(Object.entries(auth).filter(([key]) => key !== name)));
        removeOwnedFiles(location(name));
        return { result: undefined };
      });
    },
  };
}
