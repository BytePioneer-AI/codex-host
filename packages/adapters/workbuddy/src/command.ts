import { randomBytes } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { CodeBuddyError, type CodeBuddyInvocationFactory } from "@codexhost/adapter-codebuddy";
import {
  commandInvocation,
  disclaimedMacosAppInvocation,
  environmentValue,
  isExecutableFile,
  isDirectory,
  resolveHarnessExecutable,
  subdirectoryNames,
  targetPath,
  withNodeRuntimeOnPath,
  type HarnessDiscoverySpec,
} from "@codexhost/harness-discovery";
import { workBuddyDelegationArguments } from "./delegation.js";
import { WORKBUDDY_CREDENTIAL_PRELOAD } from "./credential-bootstrap.js";
import {
  WORKBUDDY_DISTRIBUTIONS,
  rejectForeignWorkBuddyProduct,
  readWorkBuddyProduct,
  readWorkBuddyProductConfiguration,
  verifiedWorkBuddyRootSnapshot,
  workBuddyDistributionOf,
  workBuddyDistributionOfProduct,
  type WorkBuddyDistribution,
} from "./distribution.js";
import {
  resolveWorkBuddyBundle,
  resolveWorkBuddyInstallDirectory,
  WORKBUDDY_MACOS_ELECTRON,
} from "./discovery.js";
export { WORKBUDDY_MACOS_ELECTRON, WORKBUDDY_MACOS_CLI } from "./discovery.js";

export const workBuddyDiscoverySpec: HarnessDiscoverySpec = {
  id: "workbuddy",
  // An absolute app-owned default deliberately prevents discovery of an unrelated PATH codebuddy.
  command: WORKBUDDY_MACOS_ELECTRON,
  commandEnvironmentVariable: "CODEXHOST_WORKBUDDY_COMMAND",
};

interface WorkBuddyInvocationDependencies {
  /** The release this Harness identity runs; the existing `workbuddy` ID is international. */
  distribution?: WorkBuddyDistribution;
  platform?: NodeJS.Platform;
  readProduct?: (cliScript: string) => unknown;
  readText?: (file: string) => string;
  isExecutable?: (candidate: string) => boolean;
  subdirectories?: (candidate: string) => string[];
  isDirectory?: (candidate: string) => boolean;
  lstat?: (candidate: string) => {
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
    mode: number;
    size: number;
    uid: number;
    mtimeMs?: number;
  };
  readDirectory?: (directory: string) => string[];
  realpath?: (candidate: string) => string;
  getuid?: () => number | undefined;
  isFile?: (candidate: string) => boolean;
}

export const WORKBUDDY_PRODUCT_CONFIG_PATH_ENV = "ACC_PRODUCT_CONFIG_PATH";
export const WORKBUDDY_PRODUCT_CONFIG_INLINE_ENVS = [
  "ACC_PRODUCT_CONFIG_V3",
  "ACC_PRODUCT_CONFIG_V2",
  "ACC_PRODUCT_CONFIG",
] as const;

export function platformEnvironmentValue(
  environment: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  return platform === "win32" ? environmentValue(environment, name) : environment[name];
}

function setPlatformEnvironmentValue(
  environment: NodeJS.ProcessEnv,
  name: string,
  value: string,
  platform: NodeJS.Platform,
): void {
  if (platform === "win32") {
    const lowered = name.toLowerCase();
    for (const key of Object.keys(environment)) {
      if (key !== name && key.toLowerCase() === lowered) Reflect.deleteProperty(environment, key);
    }
  }
  environment[name] = value;
}

function hasExplicitProductConfiguration(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): boolean {
  return (
    platformEnvironmentValue(environment, WORKBUDDY_PRODUCT_CONFIG_PATH_ENV, platform) !==
      undefined ||
    WORKBUDDY_PRODUCT_CONFIG_INLINE_ENVS.some(
      (name) => platformEnvironmentValue(environment, name, platform) !== undefined,
    )
  );
}

function forwardableRootFile(
  candidate: string,
  platform: NodeJS.Platform,
  dependencies: WorkBuddyInvocationDependencies,
): string | undefined {
  const paths = targetPath(platform);
  try {
    const inspect = dependencies.lstat ?? lstatSync;
    const resolveRealPath = dependencies.realpath ?? realpathSync;
    const uid = (dependencies.getuid ?? (() => process.getuid?.()))();
    const initialParent = paths.dirname(candidate);
    let root = paths.dirname(initialParent);
    // Windows users commonly relocate .workbuddy off C: via an NTFS junction (reported by lstat as a symlink).
    // Resolve the root directory itself on win32, while still rejecting symlinks on auth/cache or target files.
    if (platform === "win32" && inspect(root).isSymbolicLink()) {
      root = resolveRealPath(root);
    }
    const parent = paths.join(root, paths.basename(initialParent));
    const resolvedCandidate = paths.join(parent, paths.basename(candidate));
    for (const directory of [root, parent]) {
      const metadata = inspect(directory);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) return;
      if (platform !== "win32") {
        if ((metadata.mode & 0o022) !== 0) return;
        if (uid !== undefined && metadata.uid !== uid) return;
      }
    }
    const metadata = inspect(resolvedCandidate);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size <= 0) return;
    if (platform !== "win32") {
      if ((metadata.mode & 0o077) !== 0) return;
      if (uid !== undefined && metadata.uid !== uid) return;
    }
    return resolvedCandidate;
  } catch {
    return;
  }
}

function migratedAuthPath(
  root: string,
  distribution: WorkBuddyDistribution,
  platform: NodeJS.Platform,
  dependencies: WorkBuddyInvocationDependencies,
): string | undefined {
  const file = `${WORKBUDDY_DISTRIBUTIONS[distribution].authenticationId}.info`;
  const auth = targetPath(platform).join(root, "auth", file);
  try {
    (dependencies.lstat ?? lstatSync)(auth);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    // After logout the migrated root remains authoritative even without a session file.
    for (const suffix of [".migrated", ".logged-out"]) {
      const resolvedMarker = forwardableRootFile(auth + suffix, platform, dependencies);
      if (resolvedMarker) return resolvedMarker.slice(0, -suffix.length);
    }
    return;
  }
  return forwardableRootFile(auth, platform, dependencies);
}

/** Explicit inherited product configuration must belong to the selected release. */
function verifyExplicitProductConfiguration(
  environment: NodeJS.ProcessEnv,
  distribution: WorkBuddyDistribution,
  platform: NodeJS.Platform,
  readText: (file: string) => string,
): void {
  const path = platformEnvironmentValue(
    environment,
    WORKBUDDY_PRODUCT_CONFIG_PATH_ENV,
    platform,
  )?.trim();
  const sources: [string, () => string][] = [
    ...(path
      ? [[WORKBUDDY_PRODUCT_CONFIG_PATH_ENV, () => readText(path)] as [string, () => string]]
      : []),
    ...WORKBUDDY_PRODUCT_CONFIG_INLINE_ENVS.flatMap((name) => {
      const value = platformEnvironmentValue(environment, name, platform);
      return value?.trim() ? [[name, () => value] as [string, () => string]] : [];
    }),
  ];
  for (const [name, read] of sources) {
    let product: unknown;
    try {
      product = JSON.parse(read());
    } catch {
      // The value is never echoed: product configuration may carry account data.
      throw new CodeBuddyError(
        "invalidRequest",
        `${name} cannot be verified as ${WORKBUDDY_DISTRIBUTIONS[distribution].displayName} product configuration`,
      );
    }
    rejectForeignWorkBuddyProduct(name, product, distribution);
  }
}

export function workBuddyEnvironment(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  distribution: WorkBuddyDistribution = "global",
) {
  const paths = targetPath(platform);
  const { configDirectoryEnvironmentVariable, dataFolderName } =
    WORKBUDDY_DISTRIBUTIONS[distribution];
  const configuredRoot = platformEnvironmentValue(
    environment,
    configDirectoryEnvironmentVariable,
    platform,
  );
  const root = paths.resolve(
    configuredRoot?.trim()
      ? configuredRoot
      : paths.join(
          platformEnvironmentValue(environment, "HOME", platform) ||
            platformEnvironmentValue(environment, "USERPROFILE", platform) ||
            homedir(),
          dataFolderName,
        ),
  );
  const rootedEnvironment = { ...environment };
  setPlatformEnvironmentValue(rootedEnvironment, "CODEBUDDY_CONFIG_DIR", root, platform);
  setPlatformEnvironmentValue(rootedEnvironment, "WORKBUDDY_CONFIG_DIR", root, platform);
  return {
    ...rootedEnvironment,
    // The native CLI runs one product and reads WORKBUDDY_CONFIG_DIR/CODEBUDDY_CONFIG_DIR.
    // Force both to this release's root so neither a global CodeBuddy nor the other
    // release's Host override can leak history, authentication or settings.
    CODEBUDDY_CONFIG_DIR: root,
    WORKBUDDY_CONFIG_DIR: root,
    DISABLE_AUTOUPDATER: environment.DISABLE_AUTOUPDATER ?? "1",
  };
}

/** Select the same installation for native startup and application version checks. */
export function resolveWorkBuddyLaunch(
  environment: NodeJS.ProcessEnv,
  dependencies: WorkBuddyInvocationDependencies = {},
) {
  const platform = dependencies.platform ?? process.platform;
  const distribution = dependencies.distribution ?? "global";
  const { displayName, commandEnvironmentVariable } = WORKBUDDY_DISTRIBUTIONS[distribution];
  const releaseOf = (cli: string) => workBuddyDistributionOf(cli, dependencies.readProduct);
  const configured = environmentValue(environment, commandEnvironmentVariable)?.trim() || undefined;
  if (!configured && platform !== "darwin" && platform !== "win32" && platform !== "linux")
    throw new CodeBuddyError(
      "notInstalled",
      `${displayName} app discovery is unavailable on this platform; set ${commandEnvironmentVariable} for a compatible native runtime`,
    );
  const isExecutable =
    dependencies.isExecutable ?? ((candidate: string) => isExecutableFile(candidate, platform));
  const subdirectories = dependencies.subdirectories ?? subdirectoryNames;
  const configuredDirectory =
    configured && (dependencies.isDirectory ?? isDirectory)(configured) ? configured : undefined;
  const explicitExecutable =
    configured && !configuredDirectory
      ? resolveHarnessExecutable(
          workBuddyDiscoverySpec,
          { environment, platform, command: configured },
          { isExecutable },
        )?.executable
      : undefined;
  const explicitBundle = explicitExecutable
    ? resolveWorkBuddyBundle(
        environment,
        platform,
        isExecutable,
        explicitExecutable,
        () => true,
        subdirectories,
      )
    : undefined;
  let explicitCliProduct: unknown;
  let hasExplicitCliProduct = false;
  if (explicitExecutable && !explicitBundle) {
    try {
      explicitCliProduct = (dependencies.readProduct ?? readWorkBuddyProduct)(explicitExecutable);
      hasExplicitCliProduct = true;
    } catch {
      // Desktop executables do not sit in a CLI package; missing bundled CLIs fail below.
    }
  }
  const explicitDesktop =
    explicitExecutable !== undefined &&
    (explicitBundle !== undefined ||
      (!hasExplicitCliProduct &&
        (platform === "linux" ||
          (platform === "win32" &&
            /^(?:WorkBuddy(?:-app)?|WorkBuddy AI|WorkBuddyAI(?:-app)?)\.exe$/iu.test(
              targetPath(platform).basename(explicitExecutable),
            )) ||
          (platform === "darwin" &&
            /\/(?:WorkBuddy|WorkBuddy AI)\.app\/Contents\/MacOS\/Electron$/u.test(
              explicitExecutable,
            )))));
  const bundle = configuredDirectory
    ? resolveWorkBuddyInstallDirectory(
        configuredDirectory,
        environment,
        platform,
        isExecutable,
        subdirectories,
      )
    : !configured
      ? resolveWorkBuddyBundle(
          environment,
          platform,
          isExecutable,
          undefined,
          (cli) => releaseOf(cli) === distribution,
          subdirectories,
        )
      : explicitDesktop
        ? explicitBundle
        : undefined;
  const executable =
    configured && !explicitDesktop && !configuredDirectory
      ? explicitExecutable
      : bundle?.executable;
  if (!executable)
    throw new CodeBuddyError(
      "notInstalled",
      `${displayName} app or its bundled CLI is unavailable`,
    );
  if (configured) {
    // An explicit app, folder or standalone CLI must declare this release; plain CodeBuddy and
    // the other WorkBuddy release are rejected instead of silently changing the Harness.
    const release =
      hasExplicitCliProduct && executable === explicitExecutable
        ? workBuddyDistributionOfProduct(explicitCliProduct)
        : releaseOf(bundle?.cli ?? executable);
    if (release !== distribution)
      throw new CodeBuddyError(
        "invalidRequest",
        release
          ? `${configured} is ${WORKBUDDY_DISTRIBUTIONS[release].displayName}, not ${displayName}; select the ${WORKBUDDY_DISTRIBUTIONS[release].harnessId} Harness for it`
          : `${configured} does not declare ${displayName} product metadata`,
      );
  }

  return { executable, bundle };
}

export function workBuddyInvocation(
  environment: NodeJS.ProcessEnv,
  ephemeral: boolean,
  dependenciesOrArguments: WorkBuddyInvocationDependencies | string[] = {},
  argumentsOverride?: string[],
): ReturnType<CodeBuddyInvocationFactory> & {
  /** App-owned CLI script, separate from the Electron executable and preload arguments. */
  bundledCliPath?: string;
} {
  const dependencies = Array.isArray(dependenciesOrArguments) ? {} : dependenciesOrArguments;
  const nativeArguments = Array.isArray(dependenciesOrArguments)
    ? dependenciesOrArguments
    : argumentsOverride;
  const platform = dependencies.platform ?? process.platform;
  const distribution = dependencies.distribution ?? "global";
  const { executable, bundle } = resolveWorkBuddyLaunch(environment, dependencies);
  const paths = targetPath(platform);
  const cliDist = bundle && paths.join(paths.dirname(paths.dirname(bundle.cli)), "dist");
  const isFile =
    dependencies.isFile ??
    ((candidate: string) => {
      try {
        return statSync(candidate).isFile();
      } catch {
        return false;
      }
    });
  const liteOnly = Boolean(
    cliDist &&
    isFile(paths.join(cliDist, "codebuddy-lite-wb.mjs")) &&
    !isFile(paths.join(cliDist, "codebuddy.js")) &&
    !isFile(paths.join(cliDist, "codebuddy-headless.js")),
  );
  const acpArguments = nativeArguments ?? [
    "--acp",
    ...(ephemeral ? ["--no-session-persistence"] : []),
    ...workBuddyDelegationArguments(environment, ephemeral),
  ];
  const serve = liteOnly && acpArguments.includes("--acp") && !acpArguments.includes("--serve");

  const rootEnvironment = workBuddyEnvironment(environment, platform, distribution);
  const configuredEnvironment = withNodeRuntimeOnPath(rootEnvironment, process.execPath, platform);
  const explicitProductConfigPath = platformEnvironmentValue(
    configuredEnvironment,
    WORKBUDDY_PRODUCT_CONFIG_PATH_ENV,
    platform,
  )?.trim();
  if (explicitProductConfigPath)
    setPlatformEnvironmentValue(
      configuredEnvironment,
      WORKBUDDY_PRODUCT_CONFIG_PATH_ENV,
      paths.resolve(explicitProductConfigPath),
      platform,
    );
  const readText = dependencies.readText ?? readWorkBuddyProductConfiguration;
  verifyExplicitProductConfiguration(configuredEnvironment, distribution, platform, readText);
  // Every launch checks the selected root, including standalone CLIs and readable snapshots
  // reached through links or unsuitable permissions. Forwarding eligibility is separate.
  const rootSnapshot = verifiedWorkBuddyRootSnapshot(
    rootEnvironment.WORKBUDDY_CONFIG_DIR,
    distribution,
    platform,
    readText,
    undefined,
    { readDirectory: dependencies.readDirectory, stat: dependencies.lstat },
  );
  const productConfigPath =
    bundle && rootSnapshot && !hasExplicitProductConfiguration(configuredEnvironment, platform)
      ? forwardableRootFile(rootSnapshot, platform, dependencies)
      : undefined;
  const authVariable = "CODEBUDDY_AUTH_FILE_PATH";
  if (bundle && !platformEnvironmentValue(configuredEnvironment, authVariable, platform)?.trim()) {
    const auth = migratedAuthPath(
      rootEnvironment.WORKBUDDY_CONFIG_DIR,
      distribution,
      platform,
      dependencies,
    );
    if (auth) setPlatformEnvironmentValue(configuredEnvironment, authVariable, auth, platform);
  }
  const childEnvironment = bundle
    ? {
        ...configuredEnvironment,
        // EOF-only native Fork copies do no model work. The bundled CLI otherwise
        // waits for its telemetry channel before copying; normal ACP keeps its policy.
        ...(nativeArguments?.includes("--print") &&
        nativeArguments.includes("--fork-session") &&
        configuredEnvironment.DISABLE_TELEMETRY === undefined
          ? { DISABLE_TELEMETRY: "1" }
          : {}),
        ...(productConfigPath ? { [WORKBUDDY_PRODUCT_CONFIG_PATH_ENV]: productConfigPath } : {}),
        ...(liteOnly ? { CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1" } : {}),
        // The bundled CLI generates its `ai-title` only for a TTY or when this flag is set.
        // ACP runs on pipes, so without the flag (which WorkBuddy Desktop passes to the same
        // CLI) sessions never get a generated title and report the first prompt as the title.
        CODEBUDDY_INCLUDE_TOPIC_MESSAGE: "1",
        ...(serve
          ? {
              CODEBUDDY_GATEWAY_AUTH: "password",
              CODEBUDDY_GATEWAY_PASSWORD: randomBytes(32).toString("base64url"),
              CODEBUDDY_GATEWAY_BASE_PATH: "",
            }
          : {}),
        ELECTRON_RUN_AS_NODE: "1",
      }
    : configuredEnvironment;
  const launchArguments = [
    ...(bundle
      ? ["--eval", `${WORKBUDDY_CREDENTIAL_PRELOAD}\nrequire(process.argv[1]);`, bundle.cli]
      : []),
    ...acpArguments,
    ...(serve ? ["--serve", "--host", "127.0.0.1", "--port", "0", "--auth", "password"] : []),
  ];
  const disclaimed = disclaimedMacosAppInvocation(
    executable,
    launchArguments,
    childEnvironment,
    platform,
  );
  return {
    ...commandInvocation(disclaimed.command, disclaimed.arguments, childEnvironment, platform),
    environment: childEnvironment,
    ...(bundle ? { bundledCliPath: bundle.cli } : {}),
  };
}
