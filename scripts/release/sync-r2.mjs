import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  RELEASE_MANIFEST_FILENAME,
  RELEASE_MANIFEST_SCHEMA_VERSION,
  computeFileIntegrity,
} from "./release-manifest.mjs";
import { compareReleasesNewestFirst } from "./sync-cnb.mjs";

const execFileAsync = promisify(execFile);

export const DEFAULT_R2_KEEP_RELEASES = 5;
export const MAX_LIST_PAGES = 50;

const VERSION_PREFIX_PATTERN = /^releases\/(v[^/]+)\/$/u;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/u;

function compareAscii(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

async function walkFilesRecursive(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await walkFilesRecursive(fullPath)));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

async function readAndValidateReleaseManifest(manifestPath) {
  const raw = await readFile(manifestPath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `invalid JSON in release manifest ${manifestPath}: ${error instanceof Error ? error.message : error}`,
      { cause: error },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`release manifest must be a JSON object: ${manifestPath}`);
  }
  if (parsed.schemaVersion !== RELEASE_MANIFEST_SCHEMA_VERSION) {
    throw new Error(
      `unsupported release manifest schemaVersion (${parsed.schemaVersion}) in ${manifestPath}`,
    );
  }
  if (
    typeof parsed.tagName !== "string" ||
    !parsed.tagName.startsWith("v") ||
    parsed.tagName.includes("/")
  ) {
    throw new Error(`release manifest missing valid tagName: ${manifestPath}`);
  }
  if (typeof parsed.version !== "string" || parsed.version.trim().length === 0) {
    throw new Error(`release manifest missing valid version: ${manifestPath}`);
  }
  if (!Array.isArray(parsed.assets) || parsed.assets.length === 0) {
    throw new Error(`release manifest missing non-empty assets list: ${manifestPath}`);
  }
  for (const asset of parsed.assets) {
    if (
      !asset ||
      typeof asset !== "object" ||
      typeof asset.name !== "string" ||
      asset.name.trim().length === 0 ||
      asset.name.includes("/") ||
      asset.name.includes("\\") ||
      !Number.isSafeInteger(asset.size) ||
      asset.size <= 0 ||
      typeof asset.sha256 !== "string" ||
      !SHA256_HEX_PATTERN.test(asset.sha256)
    ) {
      throw new Error(`release manifest contains an invalid asset entry: ${manifestPath}`);
    }
  }
  return parsed;
}

export async function resolveR2UploadPlan({ dir, manifestPath }) {
  if (typeof dir !== "string" || dir.trim().length === 0) {
    throw new Error("--dir is required");
  }
  if (typeof manifestPath !== "string" || manifestPath.trim().length === 0) {
    throw new Error("--manifest is required");
  }
  const resolvedDir = path.resolve(dir);
  const resolvedManifest = path.resolve(manifestPath);
  const manifest = await readAndValidateReleaseManifest(resolvedManifest);

  const allFiles = await walkFilesRecursive(resolvedDir);
  const byName = new Map();
  for (const filePath of allFiles) {
    const fileName = path.basename(filePath);
    const list = byName.get(fileName) ?? [];
    list.push(filePath);
    byName.set(fileName, list);
  }

  const sortedAssets = [...manifest.assets]
    .filter((asset) => asset.name !== RELEASE_MANIFEST_FILENAME)
    .sort((left, right) => compareAscii(left.name, right.name));

  const verifiedAssets = [];
  for (const asset of sortedAssets) {
    const matches = byName.get(asset.name) ?? [];
    if (matches.length !== 1) {
      throw new Error(
        `expected exactly one file named "${asset.name}" under ${resolvedDir}, found ${matches.length}`,
      );
    }
    const filePath = matches[0];
    const { size, sha256 } = await computeFileIntegrity(filePath);
    if (size !== asset.size) {
      throw new Error(
        `asset size mismatch for "${asset.name}": manifest expects ${asset.size} bytes, found ${size} bytes`,
      );
    }
    if (sha256 !== asset.sha256) {
      throw new Error(
        `asset sha256 mismatch for "${asset.name}": manifest expects ${asset.sha256}, found ${sha256}`,
      );
    }
    verifiedAssets.push({ name: asset.name, path: filePath, size, sha256 });
  }

  const manifestStat = await stat(resolvedManifest);
  if (!manifestStat.isFile() || manifestStat.size <= 0) {
    throw new Error(`release manifest file is missing or empty: ${resolvedManifest}`);
  }

  return {
    tag: manifest.tagName.trim(),
    version: manifest.version.trim(),
    prerelease: Boolean(manifest.prerelease),
    manifestPath: resolvedManifest,
    assets: verifiedAssets,
  };
}

export function shouldUpdateLatestManifest({ npmTag, version, prerelease }) {
  return npmTag === "latest" && !version.includes("-") && prerelease === false;
}

/**
 * Selects old `releases/v*\/` prefixes to prune, keeping the newest `keep` version prefixes
 * plus `currentTag` and `latestTag` (when present). Never returns `releases/latest/` or any
 * non-`releases/v*\/` prefix.
 */
export function selectR2PrefixesToPrune(
  prefixes,
  { keep = DEFAULT_R2_KEEP_RELEASES, currentTag, latestTag } = {},
) {
  if (!Array.isArray(prefixes) || prefixes.length === 0) return [];
  const uniqueEntries = new Map();
  for (const prefix of prefixes) {
    if (typeof prefix !== "string") continue;
    const match = VERSION_PREFIX_PATTERN.exec(prefix);
    if (!match) continue;
    const tagName = match[1];
    if (!uniqueEntries.has(prefix)) {
      uniqueEntries.set(prefix, { prefix, tag_name: tagName });
    }
  }
  const sorted = [...uniqueEntries.values()].sort(compareReleasesNewestFirst);
  if (sorted.length <= keep) return [];

  const protectedPrefixes = new Set();
  if (currentTag) protectedPrefixes.add(`releases/${currentTag}/`);
  if (latestTag) protectedPrefixes.add(`releases/${latestTag}/`);
  return sorted
    .slice(keep)
    .map((entry) => entry.prefix)
    .filter((prefix) => !protectedPrefixes.has(prefix) && VERSION_PREFIX_PATTERN.test(prefix));
}

async function defaultRunAws(args) {
  const { stdout } = await execFileAsync("aws", args, { maxBuffer: 10 * 1024 * 1024 });
  return stdout;
}

async function readR2LatestTag({ bucket, endpoint, runAws }) {
  const latestUri = `s3://${bucket}/releases/latest/${RELEASE_MANIFEST_FILENAME}`;
  let raw;
  try {
    raw = await runAws(["s3", "cp", latestUri, "-", "--endpoint-url", endpoint]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/NoSuchKey|NotFound|404|does not exist/iu.test(message)) {
      return null;
    }
    throw error;
  }
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof parsed.tagName === "string" &&
      parsed.tagName.startsWith("v") &&
      !parsed.tagName.includes("/")
    ) {
      return parsed.tagName.trim();
    }
  } catch {
    return null;
  }
  return null;
}

export async function listR2ReleasePrefixes({ bucket, endpoint, runAws = defaultRunAws }) {
  const prefixes = [];
  let continuationToken = null;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const args = [
      "s3api",
      "list-objects-v2",
      "--bucket",
      bucket,
      "--prefix",
      "releases/",
      "--delimiter",
      "/",
      "--endpoint-url",
      endpoint,
      "--output",
      "json",
    ];
    if (continuationToken) {
      args.push("--continuation-token", continuationToken);
    }
    const raw = await runAws(args);
    const parsed = raw.trim().length > 0 ? JSON.parse(raw) : {};
    for (const entry of parsed.CommonPrefixes ?? []) {
      if (typeof entry?.Prefix === "string") {
        prefixes.push(entry.Prefix);
      }
    }
    if (!parsed.IsTruncated || typeof parsed.NextContinuationToken !== "string") {
      break;
    }
    continuationToken = parsed.NextContinuationToken;
  }
  return prefixes;
}

export async function syncR2Release({
  dir,
  manifestPath,
  npmTag = "",
  bucket,
  endpoint,
  keep = DEFAULT_R2_KEEP_RELEASES,
  dryRun = false,
  runAws = defaultRunAws,
  log = console.log,
} = {}) {
  const safeBucket = typeof bucket === "string" ? bucket.trim() : "";
  const safeEndpoint = typeof endpoint === "string" ? endpoint.trim() : "";
  if (!safeBucket || !safeEndpoint) {
    const missing = [];
    if (!safeEndpoint) missing.push("R2_ENDPOINT");
    if (!safeBucket) missing.push("R2_BUCKET");
    const reason = `missing ${missing.join(" and ")}`;
    log(`Skipping R2 release sync (${reason}).`);
    return { skipped: true, reason };
  }

  const plan = await resolveR2UploadPlan({ dir, manifestPath });
  const versionPrefix = `releases/${plan.tag}`;
  const uploadedKeys = [];

  for (const asset of plan.assets) {
    const key = `${versionPrefix}/${asset.name}`;
    const destination = `s3://${safeBucket}/${key}`;
    if (dryRun) {
      log(`[dry-run] would upload ${asset.name} (${asset.size} bytes) -> ${destination}`);
    } else {
      await runAws([
        "s3",
        "cp",
        asset.path,
        destination,
        "--endpoint-url",
        safeEndpoint,
        "--content-type",
        "application/octet-stream",
        "--cache-control",
        "public, max-age=31536000, immutable",
      ]);
      log(`Uploaded ${asset.name} -> ${destination}`);
    }
    uploadedKeys.push(key);
  }

  // Upload versioned release-manifest.json last so it never references missing assets.
  const versionedManifestKey = `${versionPrefix}/${RELEASE_MANIFEST_FILENAME}`;
  const versionedManifestDest = `s3://${safeBucket}/${versionedManifestKey}`;
  if (dryRun) {
    log(`[dry-run] would upload ${RELEASE_MANIFEST_FILENAME} -> ${versionedManifestDest}`);
  } else {
    await runAws([
      "s3",
      "cp",
      plan.manifestPath,
      versionedManifestDest,
      "--endpoint-url",
      safeEndpoint,
      "--content-type",
      "application/json; charset=utf-8",
      "--cache-control",
      "public, max-age=31536000, immutable",
    ]);
    log(`Uploaded ${RELEASE_MANIFEST_FILENAME} -> ${versionedManifestDest}`);
  }
  uploadedKeys.push(versionedManifestKey);

  const existingPrefixes = await listR2ReleasePrefixes({
    bucket: safeBucket,
    endpoint: safeEndpoint,
    runAws,
  });
  const existingLatestTag = existingPrefixes.includes("releases/latest/")
    ? await readR2LatestTag({ bucket: safeBucket, endpoint: safeEndpoint, runAws })
    : null;

  let updateLatest = shouldUpdateLatestManifest({
    npmTag,
    version: plan.version,
    prerelease: plan.prerelease,
  });
  if (
    updateLatest &&
    existingLatestTag &&
    compareReleasesNewestFirst({ tag_name: plan.tag }, { tag_name: existingLatestTag }) > 0
  ) {
    updateLatest = false;
    log(
      `Skipping R2 latest manifest update: ${plan.tag} is older than current latest ${existingLatestTag}.`,
    );
  }
  if (updateLatest) {
    const latestKey = `releases/latest/${RELEASE_MANIFEST_FILENAME}`;
    const latestDest = `s3://${safeBucket}/${latestKey}`;
    if (dryRun) {
      log(`[dry-run] would update latest manifest -> ${latestDest}`);
    } else {
      await runAws([
        "s3",
        "cp",
        plan.manifestPath,
        latestDest,
        "--endpoint-url",
        safeEndpoint,
        "--content-type",
        "application/json; charset=utf-8",
        "--cache-control",
        "public, max-age=60",
      ]);
      log(`Updated ${latestDest}`);
    }
    uploadedKeys.push(latestKey);
  }

  const prefixesToPrune = selectR2PrefixesToPrune(existingPrefixes, {
    keep,
    currentTag: plan.tag,
    ...(updateLatest ? {} : existingLatestTag ? { latestTag: existingLatestTag } : {}),
  });
  for (const prefix of prefixesToPrune) {
    const target = `s3://${safeBucket}/${prefix}`;
    if (dryRun) {
      log(`[dry-run] would prune ${target}`);
    } else {
      await runAws(["s3", "rm", target, "--recursive", "--endpoint-url", safeEndpoint]);
      log(`Pruned old R2 release prefix ${target}`);
    }
  }

  return {
    skipped: false,
    tag: plan.tag,
    version: plan.version,
    updatedLatest: updateLatest,
    uploadedKeys,
    prunedPrefixes: prefixesToPrune,
  };
}

export function parseSyncR2Arguments(arguments_, env = process.env) {
  let dir;
  let manifestPath;
  let npmTag = env.NPM_TAG ?? "";
  let bucket = env.R2_BUCKET ?? "";
  let endpoint = env.R2_ENDPOINT ?? "";
  let keep = DEFAULT_R2_KEEP_RELEASES;
  let dryRun = false;

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    const readValue = (option) => {
      const value = arguments_[++index];
      if (value === undefined) throw new Error(`${option} requires a value`);
      return value;
    };

    if (argument === "--dir") {
      dir = readValue(argument);
    } else if (argument.startsWith("--dir=")) {
      dir = argument.slice(6);
    } else if (argument === "--manifest") {
      manifestPath = readValue(argument);
    } else if (argument.startsWith("--manifest=")) {
      manifestPath = argument.slice(11);
    } else if (argument === "--npm-tag") {
      npmTag = readValue(argument);
    } else if (argument.startsWith("--npm-tag=")) {
      npmTag = argument.slice(10);
    } else if (argument === "--bucket") {
      bucket = readValue(argument);
    } else if (argument.startsWith("--bucket=")) {
      bucket = argument.slice(9);
    } else if (argument === "--endpoint") {
      endpoint = readValue(argument);
    } else if (argument.startsWith("--endpoint=")) {
      endpoint = argument.slice(11);
    } else if (argument === "--keep") {
      const raw = readValue(argument);
      if (!POSITIVE_INT_PATTERN.test(raw)) throw new Error("--keep must be a positive integer");
      keep = Number(raw);
    } else if (argument.startsWith("--keep=")) {
      const raw = argument.slice(7);
      if (!POSITIVE_INT_PATTERN.test(raw)) throw new Error("--keep must be a positive integer");
      keep = Number(raw);
    } else if (argument === "--dry-run") {
      dryRun = true;
    } else if (argument === "--help" || argument === "-h") {
      return { help: true };
    } else {
      throw new Error(`unknown R2 sync option: ${argument}`);
    }
  }

  return {
    help: false,
    dir,
    manifestPath,
    npmTag,
    bucket,
    endpoint,
    keep,
    dryRun,
  };
}

export async function runSyncR2Cli(
  arguments_,
  { env = process.env, stdout = process.stdout } = {},
) {
  const parsed = parseSyncR2Arguments(arguments_, env);
  if (parsed.help) {
    stdout.write(
      [
        "usage: node scripts/release/sync-r2.mjs --dir <assets-dir> --manifest <release-manifest.json>",
        "         [--npm-tag <latest|next|...>] [--keep <n>] [--bucket <name>] [--endpoint <url>] [--dry-run]",
      ].join("\n") + "\n",
    );
    return null;
  }
  return syncR2Release(parsed);
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invoked === import.meta.url) {
  runSyncR2Cli(process.argv.slice(2)).catch((error) => {
    console.error(`codexhost R2 sync: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  });
}
