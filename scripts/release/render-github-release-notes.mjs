import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const GITHUB_RELEASE_DOWNLOAD_ANCHOR = "download";
export const GITHUB_RELEASE_TOP_LINK = `[⬇️ 前往下载 / Download](#${GITHUB_RELEASE_DOWNLOAD_ANCHOR})`;
export const GITHUB_RELEASE_NAV_START_MARKER = "<!-- codexhost:github-release-nav:start -->";
export const GITHUB_RELEASE_NAV_END_MARKER = "<!-- codexhost:github-release-nav:end -->";
export const GITHUB_RELEASE_DOWNLOAD_START_MARKER =
  "<!-- codexhost:github-release-download:start -->";
export const GITHUB_RELEASE_DOWNLOAD_END_MARKER = "<!-- codexhost:github-release-download:end -->";
export const OFFICIAL_DOWNLOAD_PAGE_URL = "https://chost.dev/download";

const semverPattern =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

export function normalizeReleaseVersion(rawVersion) {
  if (typeof rawVersion !== "string" || rawVersion.trim().length === 0) {
    throw new Error("release version is required");
  }
  const normalized = rawVersion.trim().replace(/^v/u, "");
  if (!semverPattern.test(normalized) || normalized === "0.0.0") {
    throw new Error(`release version '${rawVersion}' must be valid semver`);
  }
  return normalized;
}

export function renderDownloadSection(rawVersion) {
  const version = normalizeReleaseVersion(rawVersion);
  const windowsInstaller = `codexhost-${version}-windows-x64.exe`;
  const macosArmInstaller = `codexhost-${version}-macos-arm64.dmg`;
  const officialUrl = `${OFFICIAL_DOWNLOAD_PAGE_URL}?src=gh_release&v=${encodeURIComponent(version)}`;

  return [
    GITHUB_RELEASE_DOWNLOAD_START_MARKER,
    "---",
    "",
    `## <a id="${GITHUB_RELEASE_DOWNLOAD_ANCHOR}"></a>⬇️ 下载 / Download`,
    "",
    "- **常用版本**（在下方 Assets 直接点击下载）：",
    `  - Windows 64位：\`${windowsInstaller}\``,
    `  - macOS M芯片：\`${macosArmInstaller}\``,
    `- **国内高速下载**：[前往官网下载 →](${officialUrl})`,
    GITHUB_RELEASE_DOWNLOAD_END_MARKER,
  ].join("\n");
}

export function renderGitHubReleaseNotes({ version, body }) {
  const normalizedVersion = normalizeReleaseVersion(version);
  if (typeof body !== "string") {
    throw new Error("release notes body must be a string");
  }
  const trimmedBody = body.replaceAll("\r\n", "\n").trim();
  if (!trimmedBody) {
    throw new Error("release notes body must not be empty");
  }

  return [
    GITHUB_RELEASE_NAV_START_MARKER,
    GITHUB_RELEASE_TOP_LINK,
    GITHUB_RELEASE_NAV_END_MARKER,
    "",
    trimmedBody,
    "",
    renderDownloadSection(normalizedVersion),
    "",
  ].join("\n");
}

export function parseRenderGitHubReleaseNotesArguments(arguments_) {
  let version;
  let tag;
  let body;
  let notesFile;
  let output;

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    const readValue = (option) => {
      const value = arguments_[++index];
      if (value === undefined) throw new Error(`${option} requires a value`);
      return value;
    };

    if (argument === "--version") {
      version = readValue(argument);
    } else if (argument.startsWith("--version=")) {
      version = argument.slice("--version=".length);
    } else if (argument === "--tag") {
      tag = readValue(argument);
    } else if (argument.startsWith("--tag=")) {
      tag = argument.slice("--tag=".length);
    } else if (argument === "--body") {
      body = readValue(argument);
    } else if (argument.startsWith("--body=")) {
      body = argument.slice("--body=".length);
    } else if (argument === "--notes-file") {
      notesFile = readValue(argument);
    } else if (argument.startsWith("--notes-file=")) {
      notesFile = argument.slice("--notes-file=".length);
    } else if (argument === "--output" || argument === "-o") {
      output = readValue(argument);
    } else if (argument.startsWith("--output=")) {
      output = argument.slice("--output=".length);
    } else if (argument === "--help" || argument === "-h") {
      return { help: true };
    } else {
      throw new Error(`unknown option: ${argument}`);
    }
  }

  if (body !== undefined && notesFile !== undefined) {
    throw new Error("--body and --notes-file cannot be combined");
  }
  if (body === undefined && notesFile === undefined) {
    throw new Error("--notes-file or --body is required");
  }

  const normalizedVersion = normalizeReleaseVersion(version ?? tag);

  return {
    help: false,
    version: normalizedVersion,
    body,
    notesFile,
    output,
  };
}

export async function runRenderGitHubReleaseNotesCli(arguments_, { stdout = process.stdout } = {}) {
  const parsed = parseRenderGitHubReleaseNotesArguments(arguments_);
  if (parsed.help) {
    stdout.write(
      [
        "usage: node scripts/release/render-github-release-notes.mjs (--version <semver> | --tag <tag>)",
        "         (--notes-file <path> | --body <text>) [--output <path>]",
      ].join("\n") + "\n",
    );
    return null;
  }

  const rawBody =
    parsed.body !== undefined ? parsed.body : await readFile(parsed.notesFile, "utf8");
  const rendered = renderGitHubReleaseNotes({ version: parsed.version, body: rawBody });

  if (parsed.output) {
    const resolvedOutput = path.resolve(parsed.output);
    await mkdir(path.dirname(resolvedOutput), { recursive: true });
    await writeFile(resolvedOutput, rendered, "utf8");
  } else {
    stdout.write(rendered);
  }
  return rendered;
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invoked === import.meta.url) {
  runRenderGitHubReleaseNotesCli(process.argv.slice(2)).catch((error) => {
    console.error(
      `codexhost github release notes: ${error instanceof Error ? error.message : error}`,
    );
    process.exitCode = 1;
  });
}
