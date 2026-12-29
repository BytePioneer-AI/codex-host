import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const RELEASE_MANIFEST_FILENAME = "release-manifest.json";
export const RELEASE_MANIFEST_SCHEMA_VERSION = 1;
export const RELEASE_ANNOUNCEMENT_MAX_THEMES = 12;
export const RELEASE_ANNOUNCEMENT_MAX_VISUAL_SVG_BYTES = 8_192;

const ANNOUNCEMENT_VISUAL_LANGUAGES = ["zh", "en"];

function compareAscii(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function parseBooleanFlag(option, raw) {
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new Error(`${option} must be "true" or "false": ${raw}`);
}

function normalizePublishedAt(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return new Date().toISOString();
  }
  const timestamp = Date.parse(raw);
  if (!Number.isFinite(timestamp)) {
    throw new Error(`--published-at must be a valid ISO timestamp: ${raw}`);
  }
  return new Date(timestamp).toISOString();
}

export async function computeFileIntegrity(filePath) {
  const info = await stat(filePath);
  if (!info.isFile()) {
    throw new Error(`release asset is not a regular file: ${filePath}`);
  }
  if (info.size <= 0) {
    throw new Error(`release asset is empty: ${filePath}`);
  }

  const hash = createHash("sha256");
  let streamedBytes = 0;

  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => {
      streamedBytes += chunk.length;
      hash.update(chunk);
    });
    stream.once("error", reject);
    stream.once("end", resolve);
  });

  if (streamedBytes !== info.size) {
    throw new Error(
      `release asset size changed while hashing ${filePath}: expected ${info.size}, read ${streamedBytes}`,
    );
  }

  return {
    size: info.size,
    sha256: hash.digest("hex"),
  };
}

export async function collectAssetPaths({ dir, files = [] } = {}) {
  const candidates = [];

  if (dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name === RELEASE_MANIFEST_FILENAME) continue;
      candidates.push(path.join(dir, entry.name));
    }
  }

  for (const filePath of files) {
    if (path.basename(filePath) === RELEASE_MANIFEST_FILENAME) continue;
    candidates.push(filePath);
  }

  const byName = new Map();
  for (const filePath of candidates) {
    const resolved = path.resolve(filePath);
    const name = path.basename(resolved);
    const existing = byName.get(name);
    if (existing && existing !== resolved) {
      throw new Error(`duplicate release asset filename "${name}": ${existing} and ${resolved}`);
    }
    byName.set(name, resolved);
  }

  return [...byName.entries()]
    .sort(([left], [right]) => compareAscii(left, right))
    .map(([, filePath]) => filePath);
}

async function safeRealpath(filePath) {
  try {
    return await realpath(filePath);
  } catch {
    return null;
  }
}

export async function assertOutputDoesNotCollideWithAssets(outputPath, assetPaths) {
  const resolvedOutput = path.resolve(outputPath);
  const realOutput = await safeRealpath(resolvedOutput);
  for (const assetPath of assetPaths) {
    const resolvedAsset = path.resolve(assetPath);
    if (resolvedAsset === resolvedOutput) {
      throw new Error(`--output path collides with input release asset: ${resolvedOutput}`);
    }
    if (realOutput) {
      const realAsset = await safeRealpath(resolvedAsset);
      if (realAsset && realAsset === realOutput) {
        throw new Error(`--output path collides with input release asset: ${resolvedOutput}`);
      }
    }
  }
}

export async function loadAnnouncementVisuals(filePath, expectedVersion) {
  if (!filePath) return null;

  let rawText;
  try {
    rawText = await readFile(filePath, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(
      `invalid JSON in announcement visuals file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`announcement visuals file ${filePath} must contain a JSON object`);
  }

  if (parsed.version !== expectedVersion) {
    return null;
  }

  const visuals = {};
  for (const lang of ANNOUNCEMENT_VISUAL_LANGUAGES) {
    const entries = parsed[lang];
    if (entries === undefined) continue;
    if (!Array.isArray(entries)) {
      throw new Error(`announcement visuals "${lang}" must be an array`);
    }
    if (entries.length > RELEASE_ANNOUNCEMENT_MAX_THEMES) {
      throw new Error(
        `announcement visuals "${lang}" exceeds maximum of ${RELEASE_ANNOUNCEMENT_MAX_THEMES} entries`,
      );
    }

    const normalized = [];
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry === null) {
        normalized.push(null);
        continue;
      }
      if (typeof entry !== "string" || entry.trim().length === 0) {
        throw new Error(
          `announcement visuals "${lang}[${index}]" must be null or a non-empty string`,
        );
      }
      const byteLength = Buffer.byteLength(entry, "utf8");
      if (byteLength > RELEASE_ANNOUNCEMENT_MAX_VISUAL_SVG_BYTES) {
        throw new Error(
          `announcement visuals "${lang}[${index}]" exceeds ${RELEASE_ANNOUNCEMENT_MAX_VISUAL_SVG_BYTES} UTF-8 bytes (${byteLength} bytes)`,
        );
      }
      normalized.push(entry);
    }

    if (normalized.some((item) => item !== null)) {
      visuals[lang] = normalized;
    }
  }

  return Object.keys(visuals).length > 0 ? visuals : null;
}

export async function buildReleaseManifest({
  tagName,
  version,
  name,
  body,
  notesFile,
  announcementVisualsFile,
  publishedAt,
  prerelease = false,
  dir,
  files = [],
  outputPath,
}) {
  if (typeof tagName !== "string" || tagName.trim().length === 0) {
    throw new Error("--tag is required");
  }
  const normalizedTag = tagName.trim();
  const normalizedVersion =
    typeof version === "string" && version.trim().length > 0
      ? version.trim()
      : normalizedTag.replace(/^v/u, "");
  if (!normalizedVersion) {
    throw new Error("release version could not be determined from --tag or --version");
  }

  const normalizedName =
    typeof name === "string" && name.trim().length > 0 ? name.trim() : normalizedTag;

  let resolvedBody = "";
  if (body !== undefined) {
    resolvedBody = String(body);
  } else if (notesFile) {
    resolvedBody = await readFile(notesFile, "utf8");
  }

  const assetPaths = await collectAssetPaths({ dir, files });
  if (assetPaths.length === 0) {
    throw new Error("no release assets found to include in release-manifest.json");
  }
  if (outputPath) {
    await assertOutputDoesNotCollideWithAssets(outputPath, assetPaths);
  }

  const assets = [];
  for (const filePath of assetPaths) {
    const { size, sha256 } = await computeFileIntegrity(filePath);
    assets.push({
      name: path.basename(filePath),
      size,
      sha256,
    });
  }

  const announcementVisuals = await loadAnnouncementVisuals(
    announcementVisualsFile,
    normalizedVersion,
  );

  return {
    schemaVersion: RELEASE_MANIFEST_SCHEMA_VERSION,
    tagName: normalizedTag,
    version: normalizedVersion,
    name: normalizedName,
    body: resolvedBody,
    publishedAt: normalizePublishedAt(publishedAt),
    prerelease: Boolean(prerelease),
    ...(announcementVisuals ? { announcementVisuals } : {}),
    assets,
  };
}

export async function writeReleaseManifest(outputPath, manifest) {
  const resolvedOutput = path.resolve(outputPath);
  await mkdir(path.dirname(resolvedOutput), { recursive: true });
  await writeFile(resolvedOutput, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return resolvedOutput;
}

export function parseReleaseManifestArguments(arguments_) {
  let tagName;
  let version;
  let name;
  let body;
  let notesFile;
  let announcementVisualsFile;
  let publishedAt;
  let prerelease = false;
  let dir;
  let output;
  const files = [];

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    const readValue = (option) => {
      const value = arguments_[++index];
      if (value === undefined) throw new Error(`${option} requires a value`);
      return value;
    };

    if (argument === "--") {
      files.push(...arguments_.slice(index + 1));
      break;
    } else if (argument === "--tag") {
      tagName = readValue(argument);
    } else if (argument.startsWith("--tag=")) {
      tagName = argument.slice(6);
    } else if (argument === "--version") {
      version = readValue(argument);
    } else if (argument.startsWith("--version=")) {
      version = argument.slice(10);
    } else if (argument === "--name") {
      name = readValue(argument);
    } else if (argument.startsWith("--name=")) {
      name = argument.slice(7);
    } else if (argument === "--body") {
      body = readValue(argument);
    } else if (argument.startsWith("--body=")) {
      body = argument.slice(7);
    } else if (argument === "--notes-file") {
      notesFile = readValue(argument);
    } else if (argument.startsWith("--notes-file=")) {
      notesFile = argument.slice(13);
    } else if (argument === "--announcement-visuals") {
      announcementVisualsFile = readValue(argument);
    } else if (argument.startsWith("--announcement-visuals=")) {
      announcementVisualsFile = argument.slice(23);
    } else if (argument === "--published-at") {
      publishedAt = readValue(argument);
    } else if (argument.startsWith("--published-at=")) {
      publishedAt = argument.slice(15);
    } else if (argument === "--prerelease") {
      const next = arguments_[index + 1];
      if (next === "true" || next === "false" || next === "1" || next === "0") {
        prerelease = parseBooleanFlag(argument, next);
        index += 1;
      } else {
        prerelease = true;
      }
    } else if (argument.startsWith("--prerelease=")) {
      prerelease = parseBooleanFlag("--prerelease", argument.slice(13));
    } else if (argument === "--dir") {
      dir = readValue(argument);
    } else if (argument.startsWith("--dir=")) {
      dir = argument.slice(6);
    } else if (argument === "--file") {
      files.push(readValue(argument));
    } else if (argument.startsWith("--file=")) {
      files.push(argument.slice(7));
    } else if (argument === "--output" || argument === "-o") {
      output = readValue(argument);
    } else if (argument.startsWith("--output=")) {
      output = argument.slice(9);
    } else if (argument === "--help" || argument === "-h") {
      return { help: true };
    } else if (argument.startsWith("-")) {
      throw new Error(`unknown release manifest option: ${argument}`);
    } else {
      files.push(argument);
    }
  }

  if (body !== undefined && notesFile !== undefined) {
    throw new Error("--body and --notes-file cannot be combined");
  }
  if (!tagName) {
    throw new Error("--tag is required");
  }
  if (!dir && files.length === 0) {
    throw new Error("at least one asset file or --dir is required");
  }

  return {
    help: false,
    tagName,
    version,
    name,
    body,
    notesFile,
    announcementVisualsFile,
    publishedAt,
    prerelease,
    dir,
    files,
    output,
  };
}

export async function runReleaseManifestCli(arguments_, { stdout = process.stdout } = {}) {
  const parsed = parseReleaseManifestArguments(arguments_);
  if (parsed.help) {
    stdout.write(
      [
        "usage: node scripts/release/release-manifest.mjs --tag <tag> [--version <semver>] [--name <title>]",
        "         [--notes-file <path> | --body <text>] [--announcement-visuals <path>]",
        "         [--published-at <iso>] [--prerelease[=true|false]]",
        "         [--dir <dir>] [--output <path>] [asset-file ...]",
      ].join("\n") + "\n",
    );
    return null;
  }

  const manifest = await buildReleaseManifest({ ...parsed, outputPath: parsed.output });
  if (parsed.output) {
    await writeReleaseManifest(parsed.output, manifest);
  } else {
    stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
  }
  return manifest;
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invoked === import.meta.url) {
  runReleaseManifestCli(process.argv.slice(2)).catch((error) => {
    console.error(`codexhost release manifest: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  });
}
