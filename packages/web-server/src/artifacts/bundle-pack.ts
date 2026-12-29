/**
 * Fetches an immutable Artifact version from a Host and packs it into a static
 * publishable bundle for public sharing channels (official or Cloudflare BYO).
 */
import { extname } from "node:path";
import {
  ARTIFACTS_GET_MANIFEST_METHOD,
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_READ_FILE_METHOD,
  ARTIFACT_DISK_FILE_MAX_BYTES,
  ARTIFACT_ERROR_CODES,
  ARTIFACT_VERSION_MAX_BYTES,
  ARTIFACT_VERSION_MAX_FILES,
  artifactDetailSchema,
  artifactManifestSchema,
  artifactReadFileResultSchema,
  isBinaryArtifactPath,
  normalizeArtifactRelPath,
  type ArtifactKind,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "../ch-host-client.ts";
import { RpcError } from "../transport.ts";
import { renderMarkdownToOfflineHtml } from "./export-http.ts";
import {
  SHARED_REACT_RUNTIME_PATH,
  compileSharedInlineJsxHtml,
  compileSharedReactEntryHtml,
  hasInlineJsxScript,
  isReactWebEntryPath,
  loadDefaultReactRuntimeBytes,
} from "./web-react-bundle.ts";
import {
  renderDataArtifactHtml,
  renderDiagramFallbackHtml,
  renderInteractiveDiagramHtml,
  sanitizeRenderedSvg,
} from "./share-renderers.ts";

export interface PackedShareFile {
  readonly path: string;
  readonly mediaType: string;
  readonly bytes: Buffer;
}

export interface PackedArtifactBundle {
  readonly artifactId: string;
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly version: number;
  readonly files: readonly PackedShareFile[];
  readonly totalBytes: number;
}

export const ALLOWED_WEB_SHARE_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".css",
  ".js",
  ".mjs",
  ".json",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".txt",
  ".md",
  ".xml",
  ".csv",
  ".tsv",
  ".yaml",
  ".yml",
  ".toml",
  ".excalidraw",
  ".docx",
  ".pptx",
  ".xlsx",
  ".xls",
  ".wasm",
  ".mp3",
  ".wav",
  ".ogg",
  ".mp4",
  ".webm",
  ".pdf",
]);

export const EXCLUDED_DEPLOY_CONTROL_FILES = new Set([
  "_headers",
  "_redirects",
  "_routes.json",
  "_worker.js",
  "wrangler.toml",
  "wrangler.json",
  "wrangler.jsonc",
  "vercel.json",
  "netlify.toml",
  "now.json",
  "package.json",
  "package-lock.json",
]);

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function encodeRelativeHref(relPath: string): string {
  return `./${relPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/")}`;
}

function safeAssetSharePath(rawPath: string, fallback: string): string {
  const normalized = normalizeArtifactRelPath(rawPath);
  if (!normalized || normalized.toLowerCase() === "index.html") return fallback;
  return normalized;
}

function renderImageShellHtml(title: string, assetPath: string, includeDownload = false): string {
  const safeTitle = escapeHtml(title);
  const safeHref = escapeHtml(encodeRelativeHref(assetPath));
  const safeName = escapeHtml(assetPath);
  const downloadHtml = includeDownload
    ? `<a class="dl" href="${safeHref}" download="${safeName}">Download ${safeName}</a>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 24px;
    box-sizing: border-box;
    font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #fafafa;
    color: #18181b;
  }
  header {
    width: 100%;
    max-width: 1100px;
    margin-bottom: 16px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  h1 { margin: 0; font-size: 18px; font-weight: 600; }
  .dl {
    font-size: 13px;
    color: inherit;
    text-decoration: none;
    padding: 6px 12px;
    border: 1px solid #d4d4d8;
    border-radius: 8px;
  }
  figure {
    margin: 0;
    width: 100%;
    max-width: 1100px;
    padding: 20px;
    box-sizing: border-box;
    background: #ffffff;
    border: 1px solid #e4e4e7;
    border-radius: 12px;
    overflow: auto;
    text-align: center;
  }
  img { max-width: 100%; height: auto; display: inline-block; }
  @media (prefers-color-scheme: dark) {
    body { background: #0f0f12; color: #f4f4f5; }
    .dl { border-color: #3f3f46; }
    figure { background: #18181b; border-color: #27272a; }
  }
</style>
</head>
<body>
<header><h1>${safeTitle}</h1>${downloadHtml}</header>
<figure>
  <img src="${safeHref}" alt="${safeTitle}">
</figure>
</body>
</html>
`;
}

function renderDownloadShellHtml(
  title: string,
  assetPath: string,
  mediaType: string,
  byteLength: number,
  embedPdf = false,
): string {
  const safeTitle = escapeHtml(title);
  const safeHref = escapeHtml(encodeRelativeHref(assetPath));
  const safeName = escapeHtml(assetPath);
  const safeMime = escapeHtml(mediaType);
  const safeSize = escapeHtml(formatByteSize(byteLength));
  const embedBlock = embedPdf
    ? `<iframe class="viewer" src="${safeHref}" title="${safeTitle}"></iframe>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
  :root { color-scheme: light dark; }
  body {
    max-width: 1040px;
    margin: 32px auto;
    padding: 0 20px 48px;
    font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    color: #18181b;
    background: #ffffff;
  }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 16px;
  }
  h1 { margin: 0; font-size: 20px; }
  .meta { color: #71717a; font-size: 13px; margin: 4px 0 0; }
  .dl {
    display: inline-block;
    padding: 8px 14px;
    border-radius: 8px;
    border: 1px solid #d4d4d8;
    color: inherit;
    text-decoration: none;
    font-size: 14px;
    font-weight: 500;
  }
  .viewer {
    width: 100%;
    height: 78vh;
    border: 1px solid #e4e4e7;
    border-radius: 10px;
    background: #fafafa;
  }
  @media (prefers-color-scheme: dark) {
    body { color: #e4e4e7; background: #111113; }
    .meta { color: #a1a1aa; }
    .dl { border-color: #3f3f46; }
    .viewer { border-color: #27272a; background: #18181b; }
  }
</style>
</head>
<body>
<header>
  <div>
    <h1>${safeTitle}</h1>
    <p class="meta">${safeName} · ${safeMime} · ${safeSize}</p>
  </div>
  <a class="dl" href="${safeHref}" download="${safeName}">Download file</a>
</header>
${embedBlock}
</body>
</html>
`;
}

function isExcludedWebFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".map")) return true;
  const segments = lower.split("/");
  const baseName = segments[segments.length - 1] ?? "";
  if (EXCLUDED_DEPLOY_CONTROL_FILES.has(baseName)) return true;
  if (segments.some((seg) => seg.startsWith("."))) return true;
  const ext = extname(baseName);
  if (!ext || !ALLOWED_WEB_SHARE_EXTENSIONS.has(ext)) return true;
  return false;
}

function assertBundleLimits(files: readonly PackedShareFile[]): number {
  if (files.length === 0) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.INVALID_PATH,
      "Artifact bundle contains no shareable files.",
    );
  }
  if (files.length > ARTIFACT_VERSION_MAX_FILES) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.TOO_LARGE,
      `Artifact bundle exceeds ${String(ARTIFACT_VERSION_MAX_FILES)} file limit.`,
    );
  }
  let totalBytes = 0;
  for (const file of files) {
    totalBytes += file.bytes.byteLength;
    if (totalBytes > ARTIFACT_VERSION_MAX_BYTES) {
      throw new RpcError(
        ARTIFACT_ERROR_CODES.TOO_LARGE,
        `Artifact bundle exceeds ${String(ARTIFACT_VERSION_MAX_BYTES)} byte limit.`,
      );
    }
  }
  return totalBytes;
}

async function readHostFileBytes(
  host: Pick<ChHostClient, "request">,
  params: { artifactId: string; version: number; path: string },
): Promise<{ bytes: Buffer; mediaType: string }> {
  const raw = await host.request(ARTIFACTS_READ_FILE_METHOD, {
    artifactId: params.artifactId,
    version: params.version,
    path: params.path,
    encoding: "base64",
    limit: ARTIFACT_DISK_FILE_MAX_BYTES,
  });
  const parsed = artifactReadFileResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      `Invalid artifact file response for ${params.path}`,
    );
  }
  if (parsed.data.truncated) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.TOO_LARGE,
      `Artifact file ${params.path} exceeds maximum shareable file size.`,
    );
  }
  const bytes =
    parsed.data.encoding === "base64"
      ? Buffer.from(parsed.data.content, "base64")
      : Buffer.from(parsed.data.content, "utf8");
  return { bytes, mediaType: parsed.data.mediaType };
}

function renderNestedEntryRedirectHtml(title: string, entryPath: string): string {
  const safeTitle = escapeHtml(title);
  const href = encodeRelativeHref(entryPath);
  const safeHref = escapeHtml(href);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="0; url=${safeHref}">
<title>${safeTitle}</title>
<script>window.location.replace(${JSON.stringify(href)});</script>
</head>
<body>
<p>Redirecting to <a href="${safeHref}">${escapeHtml(entryPath)}</a>…</p>
</body>
</html>
`;
}

function relativeRuntimeSrcForEntry(entryPath: string): string {
  const depth = Math.max(0, entryPath.split("/").length - 1);
  return depth === 0
    ? `./${SHARED_REACT_RUNTIME_PATH}`
    : `${"../".repeat(depth)}${SHARED_REACT_RUNTIME_PATH}`;
}

export async function packArtifactForShare(
  host: Pick<ChHostClient, "request">,
  params: {
    readonly artifactId: string;
    readonly version?: number | undefined;
    readonly reactRuntimeDistDir?: string | undefined;
    readonly reactRuntimeBytes?: Buffer | undefined;
    readonly renderedSvg?: string | undefined;
  },
): Promise<PackedArtifactBundle> {
  const [rawDetail, rawManifest] = await Promise.all([
    host.request(ARTIFACTS_GET_METHOD, {
      artifactId: params.artifactId,
      ...(params.version !== undefined ? { version: params.version } : {}),
    }),
    host.request(ARTIFACTS_GET_MANIFEST_METHOD, {
      artifactId: params.artifactId,
      ...(params.version !== undefined ? { version: params.version } : {}),
    }),
  ]);

  const parsedDetail = artifactDetailSchema.safeParse(rawDetail);
  const parsedManifest = artifactManifestSchema.safeParse(rawManifest);
  if (!parsedDetail.success || !parsedManifest.success) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      "Host returned an invalid artifact detail or manifest payload.",
    );
  }

  const { artifact, version: versionInfo } = parsedDetail.data;
  if (artifact.deletedAt !== null) {
    throw new RpcError(ARTIFACT_ERROR_CODES.DELETED, "Cannot share a deleted artifact.");
  }

  const lockedVersion = versionInfo.version;
  const manifest = parsedManifest.data;
  const entryPath = manifest.entryPath || artifact.entryPath;

  if (artifact.kind === "document") {
    const { bytes, mediaType } = await readHostFileBytes(host, {
      artifactId: artifact.id,
      version: lockedVersion,
      path: entryPath,
    });
    let files: PackedShareFile[];
    if (isBinaryArtifactPath(entryPath)) {
      const assetPath = safeAssetSharePath(entryPath, "document.pdf");
      const embedPdf = assetPath.toLowerCase().endsWith(".pdf");
      files = [
        {
          path: "index.html",
          mediaType: "text/html; charset=utf-8",
          bytes: Buffer.from(
            renderDownloadShellHtml(
              artifact.title,
              assetPath,
              mediaType,
              bytes.byteLength,
              embedPdf,
            ),
            "utf8",
          ),
        },
        {
          path: assetPath,
          mediaType,
          bytes,
        },
      ];
    } else {
      const html = renderMarkdownToOfflineHtml(artifact.title, bytes.toString("utf8"));
      files = [
        {
          path: "index.html",
          mediaType: "text/html; charset=utf-8",
          bytes: Buffer.from(html, "utf8"),
        },
      ];
    }
    const totalBytes = assertBundleLimits(files);
    return {
      artifactId: artifact.id,
      kind: artifact.kind,
      title: artifact.title,
      version: lockedVersion,
      files,
      totalBytes,
    };
  }

  if (artifact.kind === "image") {
    const { bytes, mediaType } = await readHostFileBytes(host, {
      artifactId: artifact.id,
      version: lockedVersion,
      path: entryPath,
    });
    const assetPath = safeAssetSharePath(entryPath, "image.png");
    const isSvg =
      assetPath.toLowerCase().endsWith(".svg") || mediaType.toLowerCase().includes("image/svg+xml");
    let finalBytes = bytes;
    let finalMediaType = mediaType;
    if (isSvg) {
      const cleaned = sanitizeRenderedSvg(bytes.toString("utf8"));
      if (cleaned !== null) {
        finalBytes = Buffer.from(cleaned, "utf8");
        finalMediaType = "image/svg+xml";
      } else {
        finalMediaType = "application/octet-stream";
      }
    }
    const files: PackedShareFile[] = [
      {
        path: "index.html",
        mediaType: "text/html; charset=utf-8",
        bytes: Buffer.from(renderImageShellHtml(artifact.title, assetPath, true), "utf8"),
      },
      {
        path: assetPath,
        mediaType: finalMediaType,
        bytes: finalBytes,
      },
    ];
    const totalBytes = assertBundleLimits(files);
    return {
      artifactId: artifact.id,
      kind: artifact.kind,
      title: artifact.title,
      version: lockedVersion,
      files,
      totalBytes,
    };
  }

  if (artifact.kind === "data") {
    const { bytes, mediaType } = await readHostFileBytes(host, {
      artifactId: artifact.id,
      version: lockedVersion,
      path: entryPath,
    });
    const assetPath = safeAssetSharePath(entryPath, "data.json");
    const shellHtml = renderDataArtifactHtml({
      title: artifact.title,
      entryPath,
      assetPath,
      mediaType,
      bytes,
    });
    const files: PackedShareFile[] = [
      {
        path: "index.html",
        mediaType: "text/html; charset=utf-8",
        bytes: Buffer.from(shellHtml, "utf8"),
      },
      {
        path: assetPath,
        mediaType,
        bytes,
      },
    ];
    const totalBytes = assertBundleLimits(files);
    return {
      artifactId: artifact.id,
      kind: artifact.kind,
      title: artifact.title,
      version: lockedVersion,
      files,
      totalBytes,
    };
  }

  if (artifact.kind === "diagram") {
    const { bytes, mediaType } = await readHostFileBytes(host, {
      artifactId: artifact.id,
      version: lockedVersion,
      path: entryPath,
    });
    const lowerEntry = entryPath.toLowerCase();
    let files: PackedShareFile[];
    if (lowerEntry.endsWith(".svg") || mediaType.toLowerCase().includes("image/svg+xml")) {
      const cleanedSvg = sanitizeRenderedSvg(bytes.toString("utf8"));
      if (cleanedSvg !== null) {
        files = [
          {
            path: "index.html",
            mediaType: "text/html; charset=utf-8",
            bytes: Buffer.from(
              renderInteractiveDiagramHtml({
                title: artifact.title,
                formatLabel: "SVG",
                svgAssetPath: "diagram.svg",
              }),
              "utf8",
            ),
          },
          {
            path: "diagram.svg",
            mediaType: "image/svg+xml",
            bytes: Buffer.from(cleanedSvg, "utf8"),
          },
        ];
      } else {
        const assetPath = safeAssetSharePath(entryPath, "diagram.svg");
        const fallbackMediaType = "application/octet-stream";
        files = [
          {
            path: "index.html",
            mediaType: "text/html; charset=utf-8",
            bytes: Buffer.from(
              renderDiagramFallbackHtml({
                title: artifact.title,
                assetPath,
                formatLabel: "SVG",
                mediaType: fallbackMediaType,
                byteLength: bytes.byteLength,
                textSource: bytes.toString("utf8"),
              }),
              "utf8",
            ),
          },
          {
            path: assetPath,
            mediaType: fallbackMediaType,
            bytes,
          },
        ];
      }
    } else if (lowerEntry.endsWith(".html") || lowerEntry.endsWith(".htm")) {
      files = [
        {
          path: "index.html",
          mediaType: "text/html; charset=utf-8",
          bytes,
        },
      ];
    } else {
      const isExcalidraw =
        lowerEntry.endsWith(".excalidraw") ||
        lowerEntry.endsWith(".excalidraw.json") ||
        mediaType.toLowerCase().includes("excalidraw");
      const isMermaid =
        lowerEntry.endsWith(".mmd") ||
        lowerEntry.endsWith(".mermaid") ||
        mediaType.toLowerCase().includes("mermaid");
      const formatLabel = isExcalidraw ? "Excalidraw" : isMermaid ? "Mermaid" : "Diagram";
      const fallbackName = isExcalidraw
        ? "diagram.excalidraw"
        : isMermaid
          ? "diagram.mmd"
          : "diagram.txt";
      const rawSourcePath = safeAssetSharePath(entryPath, fallbackName);
      const sourceAssetPath =
        rawSourcePath.toLowerCase() === "diagram.svg" ? fallbackName : rawSourcePath;
      const cleanedSvg =
        typeof params.renderedSvg === "string" ? sanitizeRenderedSvg(params.renderedSvg) : null;

      if (cleanedSvg !== null) {
        files = [
          {
            path: "index.html",
            mediaType: "text/html; charset=utf-8",
            bytes: Buffer.from(
              renderInteractiveDiagramHtml({
                title: artifact.title,
                formatLabel,
                svgAssetPath: "diagram.svg",
                sourceAssetPath,
              }),
              "utf8",
            ),
          },
          {
            path: "diagram.svg",
            mediaType: "image/svg+xml",
            bytes: Buffer.from(cleanedSvg, "utf8"),
          },
          {
            path: sourceAssetPath,
            mediaType,
            bytes,
          },
        ];
      } else {
        files = [
          {
            path: "index.html",
            mediaType: "text/html; charset=utf-8",
            bytes: Buffer.from(
              renderDiagramFallbackHtml({
                title: artifact.title,
                assetPath: sourceAssetPath,
                formatLabel,
                mediaType,
                byteLength: bytes.byteLength,
                ...(isExcalidraw ? {} : { textSource: bytes.toString("utf8") }),
              }),
              "utf8",
            ),
          },
          {
            path: sourceAssetPath,
            mediaType,
            bytes,
          },
        ];
      }
    }
    const totalBytes = assertBundleLimits(files);
    return {
      artifactId: artifact.id,
      kind: artifact.kind,
      title: artifact.title,
      version: lockedVersion,
      files,
      totalBytes,
    };
  }

  // kind === "web"
  const manifestPathSet = new Set(
    manifest.files
      .map((entry) => normalizeArtifactRelPath(entry.path))
      .filter((p): p is string => p !== null),
  );
  const textCache = new Map<string, string | null>();
  const readArtifactText = async (resolvedPath: string): Promise<string | null> => {
    const normalized = normalizeArtifactRelPath(resolvedPath);
    if (!normalized || !manifestPathSet.has(normalized)) return null;
    if (textCache.has(normalized)) return textCache.get(normalized) ?? null;
    const { bytes } = await readHostFileBytes(host, {
      artifactId: artifact.id,
      version: lockedVersion,
      path: normalized,
    });
    const text = bytes.toString("utf8");
    textCache.set(normalized, text);
    return text;
  };

  const includedEntries = manifest.files.filter((entry) => {
    const normalized = normalizeArtifactRelPath(entry.path);
    return normalized !== null && !isExcludedWebFile(normalized);
  });

  if (includedEntries.length > ARTIFACT_VERSION_MAX_FILES) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.TOO_LARGE,
      `Artifact bundle exceeds ${String(ARTIFACT_VERSION_MAX_FILES)} file limit.`,
    );
  }

  const files: PackedShareFile[] = [];
  let runningBytes = 0;

  for (const entry of includedEntries) {
    const normalized = normalizeArtifactRelPath(entry.path);
    if (!normalized) continue;
    const { bytes, mediaType } = await readHostFileBytes(host, {
      artifactId: artifact.id,
      version: lockedVersion,
      path: normalized,
    });
    runningBytes += bytes.byteLength;
    if (runningBytes > ARTIFACT_VERSION_MAX_BYTES) {
      throw new RpcError(
        ARTIFACT_ERROR_CODES.TOO_LARGE,
        `Artifact bundle exceeds ${String(ARTIFACT_VERSION_MAX_BYTES)} byte limit.`,
      );
    }
    files.push({
      path: normalized,
      mediaType: mediaType || entry.mediaType,
      bytes,
    });
  }

  const normalizedEntry = normalizeArtifactRelPath(entryPath) ?? entryPath;
  let needsReactRuntime = false;

  if (isReactWebEntryPath(normalizedEntry)) {
    const entryCode = await readArtifactText(normalizedEntry);
    if (entryCode === null) {
      throw new RpcError(
        ARTIFACT_ERROR_CODES.INVALID_PATH,
        `React web artifact entry file not found: ${normalizedEntry}`,
      );
    }
    const compiledHtml = await compileSharedReactEntryHtml({
      title: artifact.title,
      entryPath: normalizedEntry,
      entryCode,
      runtimeSrc: `./${SHARED_REACT_RUNTIME_PATH}`,
      readText: readArtifactText,
    });
    needsReactRuntime = true;
    const existingIndexPos = files.findIndex((f) => f.path === "index.html");
    const indexFile: PackedShareFile = {
      path: "index.html",
      mediaType: "text/html; charset=utf-8",
      bytes: Buffer.from(compiledHtml, "utf8"),
    };
    if (existingIndexPos >= 0) files[existingIndexPos] = indexFile;
    else files.unshift(indexFile);
  } else {
    for (let idx = 0; idx < files.length; idx += 1) {
      const file = files[idx]!;
      const lower = file.path.toLowerCase();
      if (!lower.endsWith(".html") && !lower.endsWith(".htm")) continue;
      const htmlText = file.bytes.toString("utf8");
      if (!hasInlineJsxScript(htmlText)) continue;
      const compiledHtml = await compileSharedInlineJsxHtml({
        html: htmlText,
        entryPath: file.path,
        runtimeSrc: relativeRuntimeSrcForEntry(file.path),
        readText: readArtifactText,
      });
      files[idx] = {
        ...file,
        bytes: Buffer.from(compiledHtml, "utf8"),
      };
      needsReactRuntime = true;
    }
  }

  if (needsReactRuntime && !files.some((f) => f.path === SHARED_REACT_RUNTIME_PATH)) {
    const runtimeBytes =
      params.reactRuntimeBytes ?? loadDefaultReactRuntimeBytes(params.reactRuntimeDistDir);
    files.push({
      path: SHARED_REACT_RUNTIME_PATH,
      mediaType: "application/javascript; charset=utf-8",
      bytes: runtimeBytes,
    });
  }

  // Ensure an index.html entry exists if the web artifact uses a custom .html entryPath.
  const hasIndexHtml = files.some((f) => f.path === "index.html");
  if (!hasIndexHtml) {
    const entryFile = files.find(
      (f) => f.path === normalizedEntry && (f.path.endsWith(".html") || f.path.endsWith(".htm")),
    );
    if (!entryFile) {
      throw new RpcError(
        ARTIFACT_ERROR_CODES.INVALID_PATH,
        "Web artifact bundle must contain an index.html entry file.",
      );
    }
    const isNestedEntry = entryFile.path.includes("/");
    files.unshift({
      path: "index.html",
      mediaType: "text/html; charset=utf-8",
      bytes: isNestedEntry
        ? Buffer.from(renderNestedEntryRedirectHtml(artifact.title, entryFile.path), "utf8")
        : entryFile.bytes,
    });
  }

  const totalBytes = assertBundleLimits(files);
  return {
    artifactId: artifact.id,
    kind: artifact.kind,
    title: artifact.title,
    version: lockedVersion,
    files,
    totalBytes,
  };
}
