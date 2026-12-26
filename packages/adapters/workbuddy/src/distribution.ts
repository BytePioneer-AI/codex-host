import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { CodeBuddyError } from "@codexhost/adapter-codebuddy";
import { targetPath } from "@codexhost/harness-discovery";
import { harnessIdSchema } from "@codexhost/shared-contracts";

export type WorkBuddyDistribution = "global" | "cn";

// The international and China releases are separate products with their own
// authentication, services and native data root. Each is an independent Harness.
// Host-side overrides are keyed per release; only the spawned native CLI sees its
// single-product WORKBUDDY_CONFIG_DIR/CODEBUDDY_CONFIG_DIR.
export const WORKBUDDY_DISTRIBUTIONS = {
  global: {
    harnessId: harnessIdSchema.parse("workbuddy"),
    displayName: "WorkBuddy",
    commandEnvironmentVariable: "CODEXHOST_WORKBUDDY_COMMAND",
    configDirectoryEnvironmentVariable: "WORKBUDDY_CONFIG_DIR",
    dataFolderName: ".workbuddy-ai",
    endpoint: "https://www.workbuddy.ai",
    authenticationId: "workbuddy-desktop-ai",
  },
  cn: {
    harnessId: harnessIdSchema.parse("workbuddy-cn"),
    displayName: "WorkBuddy CN",
    commandEnvironmentVariable: "CODEXHOST_WORKBUDDYCN_COMMAND",
    configDirectoryEnvironmentVariable: "WORKBUDDYCN_CONFIG_DIR",
    dataFolderName: ".workbuddy",
    endpoint: "https://www.workbuddy.cn",
    authenticationId: "workbuddy-desktop",
  },
} as const;

const RELEASES = Object.keys(WORKBUDDY_DISTRIBUTIONS) as WorkBuddyDistribution[];

/** Product metadata shipped next to a native CLI script (`<package>/bin/codebuddy` → `<package>/product.json`). */
export function readWorkBuddyProduct(cliScript: string): unknown {
  const packageRoot = path.dirname(path.dirname(realpathSync(cliScript)));
  return JSON.parse(readWorkBuddyProductConfiguration(path.join(packageRoot, "product.json")));
}

/** Follow links to regular files, without opening special nodes such as FIFOs. */
export function readWorkBuddyProductConfiguration(file: string): string {
  if (!statSync(file).isFile())
    throw new CodeBuddyError(
      "invalidRequest",
      "WorkBuddy product configuration is not a regular file",
    );
  return readFileSync(file, "utf8");
}

function serviceOrigin(endpoint: unknown): string | undefined {
  if (typeof endpoint !== "string") return;
  try {
    // URL semantics: host case and trailing slashes do not change the declared service.
    return new URL(endpoint).origin;
  } catch {
    return;
  }
}

/**
 * Releases whose public identity a product file or snapshot declares: its native data folder,
 * service endpoint or authentication identity. A partial configuration without these fields,
 * or with an unrecognized custom service, declares no release.
 */
export function workBuddyReleasesDeclaredBy(product: unknown): WorkBuddyDistribution[] {
  if (product === null || typeof product !== "object") return [];
  const { dataFolderName, endpoint, authentication } = product as Record<string, unknown>;
  const service = serviceOrigin(endpoint);
  const authenticationId =
    authentication !== null && typeof authentication === "object"
      ? (authentication as Record<string, unknown>).id
      : undefined;
  return RELEASES.filter((release) => {
    const identity = WORKBUDDY_DISTRIBUTIONS[release];
    return (
      identity.dataFolderName === dataFolderName ||
      new URL(identity.endpoint).origin === service ||
      identity.authenticationId === authenticationId
    );
  });
}

/**
 * Product identity a configuration declares that is not `distribution`: the other release, or
 * a native data root of another product such as plain CodeBuddy's `.codebuddy`.
 */
export function foreignWorkBuddyProduct(
  product: unknown,
  distribution: WorkBuddyDistribution,
): WorkBuddyDistribution | "other" | undefined {
  const foreign = workBuddyReleasesDeclaredBy(product).find((release) => release !== distribution);
  if (foreign) return foreign;
  const dataFolderName =
    product !== null && typeof product === "object"
      ? (product as Record<string, unknown>).dataFolderName
      : undefined;
  return dataFolderName !== undefined &&
    dataFolderName !== WORKBUDDY_DISTRIBUTIONS[distribution].dataFolderName
    ? "other"
    : undefined;
}

/** Check external product metadata without exposing its potentially private contents. */
export function rejectForeignWorkBuddyProduct(
  source: string,
  product: unknown,
  distribution: WorkBuddyDistribution,
): void {
  const foreign = foreignWorkBuddyProduct(product, distribution);
  const { displayName } = WORKBUDDY_DISTRIBUTIONS[distribution];
  if (foreign === "other")
    throw new CodeBuddyError(
      "invalidRequest",
      `${source} declares another product's data root, not ${displayName}`,
    );
  if (foreign)
    throw new CodeBuddyError(
      "invalidRequest",
      `${source} declares ${WORKBUDDY_DISTRIBUTIONS[foreign].displayName}, not ${displayName}; select the ${WORKBUDDY_DISTRIBUTIONS[foreign].harnessId} Harness for it`,
    );
}

/** Testable filesystem inputs for locating account snapshots in the data root. */
export interface WorkBuddySnapshotDependencies {
  /** Directory listing used to find account snapshots written by WorkBuddy 5.13+. */
  readDirectory?: ((directory: string) => string[]) | undefined;
  /** File metadata for ordering snapshots; production defaults to `lstatSync`. */
  stat?: ((file: string) => { mtimeMs?: number }) | undefined;
}

const ACCOUNT_SNAPSHOT = /^acc-product-config-v3-.+\.json$/u;

/** Account snapshots written by WorkBuddy 5.13+ live in `product-snapshots/`; older releases use `cache/`. */
function newestAccountSnapshot(
  root: string,
  platform: NodeJS.Platform,
  dependencies: WorkBuddySnapshotDependencies,
): string | undefined {
  const paths = targetPath(platform);
  const legacy = paths.join(root, "cache", "acc-product-config-v3.json");
  let snapshots: string[];
  try {
    const directory = paths.join(root, "product-snapshots");
    snapshots = (dependencies.readDirectory ?? readdirSync)(directory)
      .filter((name) => ACCOUNT_SNAPSHOT.test(name))
      .map((name) => paths.join(directory, name));
  } catch {
    // Releases before 5.13 keep the account snapshot under cache/ only.
    return legacy;
  }
  if (snapshots.length === 0) return legacy;
  const stat = dependencies.stat ?? lstatSync;
  let best = legacy;
  let bestModified = -1;
  const consider = (file: string) => {
    try {
      const modified = stat(file).mtimeMs ?? 0;
      if (modified > bestModified || (modified === bestModified && file > best)) {
        best = file;
        bestModified = modified;
      }
    } catch {
      // Missing candidates do not hide the other snapshot locations.
    }
  };
  consider(legacy);
  for (const candidate of snapshots) consider(candidate);
  return best;
}

/** The same data-root boundary for native startup, history, import, subagents and usage. */
export function verifiedWorkBuddyRootSnapshot(
  root: string,
  distribution: WorkBuddyDistribution,
  platform: NodeJS.Platform = process.platform,
  readText: (file: string) => string = readWorkBuddyProductConfiguration,
  source?: string,
  dependencies: WorkBuddySnapshotDependencies = {},
): string | undefined {
  if (source) {
    const relative = path.relative(path.join(realpathSync(root), "projects"), realpathSync(source));
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`))
      throw new CodeBuddyError(
        "invalidRequest",
        "WorkBuddy usage source is outside the selected data root",
      );
  }
  const candidate = newestAccountSnapshot(root, platform, dependencies);
  if (!candidate) return;
  let product: unknown;
  try {
    product = JSON.parse(readText(candidate));
  } catch (error) {
    if (error instanceof CodeBuddyError) throw error;
    // Missing, unreadable or unparseable snapshots retain the native built-in configuration.
    return;
  }
  rejectForeignWorkBuddyProduct(
    "The product snapshot in this WorkBuddy root",
    product,
    distribution,
  );
  return candidate;
}

/**
 * The release a native CLI belongs to, from its own product metadata. Both releases ship the
 * same `codebuddy` entry name, and installation folder names are not a reliable region marker.
 * Plain CodeBuddy declares neither release; contradictory metadata identifies none.
 */
export function workBuddyDistributionOfProduct(
  product: unknown,
): WorkBuddyDistribution | undefined {
  const declared = workBuddyReleasesDeclaredBy(product);
  const release = declared.length === 1 ? declared[0] : undefined;
  return release && !foreignWorkBuddyProduct(product, release) ? release : undefined;
}

export function workBuddyDistributionOf(
  cliScript: string,
  readProduct: (cliScript: string) => unknown = readWorkBuddyProduct,
): WorkBuddyDistribution | undefined {
  let product: unknown;
  try {
    product = readProduct(cliScript);
  } catch {
    // Missing or unreadable third-party metadata identifies no WorkBuddy release.
    return undefined;
  }
  return workBuddyDistributionOfProduct(product);
}
