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
  normalizeArtifactRelPath,
  type ArtifactKind,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "../ch-host-client.ts";
import { RpcError } from "../transport.ts";
import { renderMarkdownToOfflineHtml } from "./export-http.ts";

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

function renderSvgDiagramShellHtml(title: string): string {
  const safeTitle = escapeHtml(title);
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
  header { width: 100%; max-width: 1100px; margin-bottom: 16px; }
  h1 { margin: 0; font-size: 18px; font-weight: 600; }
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
    figure { background: #18181b; border-color: #27272a; }
  }
</style>
</head>
<body>
<header><h1>${safeTitle}</h1></header>
<figure>
  <img src="./diagram.svg" alt="${safeTitle}">
</figure>
</body>
</html>
`;
}

function renderTextDiagramShellHtml(title: string, source: string): string {
  const safeTitle = escapeHtml(title);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
  :root { color-scheme: light dark; }
  body {
    max-width: 920px;
    margin: 36px auto;
    padding: 0 20px 64px;
    font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    color: #18181b;
    background: #ffffff;
  }
  h1 { font-size: 20px; margin: 0 0 16px; }
  pre {
    margin: 0;
    padding: 16px 18px;
    border-radius: 10px;
    overflow-x: auto;
    background: #f4f4f5;
    font: 13.5px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  @media (prefers-color-scheme: dark) {
    body { color: #e4e4e7; background: #111113; }
    pre { background: #1e1e22; }
  }
</style>
</head>
<body>
<h1>${safeTitle}</h1>
<pre><code>${escapeHtml(source)}</code></pre>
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

export async function packArtifactForShare(
  host: Pick<ChHostClient, "request">,
  params: { readonly artifactId: string; readonly version?: number | undefined },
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
    const { bytes } = await readHostFileBytes(host, {
      artifactId: artifact.id,
      version: lockedVersion,
      path: entryPath,
    });
    const html = renderMarkdownToOfflineHtml(artifact.title, bytes.toString("utf8"));
    const files: PackedShareFile[] = [
      {
        path: "index.html",
        mediaType: "text/html; charset=utf-8",
        bytes: Buffer.from(html, "utf8"),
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
      files = [
        {
          path: "index.html",
          mediaType: "text/html; charset=utf-8",
          bytes: Buffer.from(renderSvgDiagramShellHtml(artifact.title), "utf8"),
        },
        {
          path: "diagram.svg",
          mediaType: "image/svg+xml",
          bytes,
        },
      ];
    } else if (lowerEntry.endsWith(".html") || lowerEntry.endsWith(".htm")) {
      files = [
        {
          path: "index.html",
          mediaType: "text/html; charset=utf-8",
          bytes,
        },
      ];
    } else {
      files = [
        {
          path: "index.html",
          mediaType: "text/html; charset=utf-8",
          bytes: Buffer.from(
            renderTextDiagramShellHtml(artifact.title, bytes.toString("utf8")),
            "utf8",
          ),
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

  // kind === "web"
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

  // Ensure an index.html entry exists if the web artifact uses a custom .html entryPath.
  const hasIndexHtml = files.some((f) => f.path === "index.html");
  if (!hasIndexHtml) {
    const entryFile = files.find(
      (f) => f.path === entryPath && (f.path.endsWith(".html") || f.path.endsWith(".htm")),
    );
    if (!entryFile) {
      throw new RpcError(
        ARTIFACT_ERROR_CODES.INVALID_PATH,
        "Web artifact bundle must contain an index.html entry file.",
      );
    }
    files.unshift({
      path: "index.html",
      mediaType: "text/html; charset=utf-8",
      bytes: entryFile.bytes,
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
