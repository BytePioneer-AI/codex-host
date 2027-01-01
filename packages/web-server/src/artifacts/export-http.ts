/**
 * Non-executing local attachment export endpoint for Artifacts:
 * `GET /api/artifacts/:artifactId/export?version=<N>&format=md|html|zip[&hostId=...]`
 *
 * Every export response carries strict download-only security headers so exported bytes never
 * execute inline in the main Web UI origin.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { deflateRawSync } from "node:zlib";
import {
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_READ_FILE_METHOD,
  ARTIFACT_DISK_FILE_MAX_BYTES,
  ARTIFACT_VERSION_MAX_BYTES,
  ARTIFACT_VERSION_MAX_FILES,
  artifactDetailSchema,
  artifactReadFileResultSchema,
  isValidArtifactId,
  normalizeArtifactRelPath,
  remotePeerHostIdSchema,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "../ch-host-client.ts";
import { RpcError } from "../transport.ts";
import { renderDataArtifactHtml } from "./share-data-html.ts";

export const ARTIFACT_EXPORT_PREFIX = "/api/artifacts/";

const EXPORT_SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "sandbox; default-src 'none'",
} as const;

export type ArtifactExportFormat = "md" | "html" | "zip";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let crc = i;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Build a standard ZIP archive (UTF-8 paths, deflate/store per file) with zero external deps. */
export function buildZipArchive(
  entries: readonly { readonly path: string; readonly data: Buffer }[],
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.path, "utf8");
    const checksum = crc32(entry.data);
    const deflated = deflateRawSync(entry.data);
    const useDeflate = deflated.byteLength < entry.data.byteLength;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : entry.data;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10); // Mod time
    localHeader.writeUInt16LE(0x0021, 12); // Mod date (1980-01-01)
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.byteLength, 18);
    localHeader.writeUInt32LE(entry.data.byteLength, 22);
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE(20, 4); // Version made by
    centralHeader.writeUInt16LE(20, 6); // Version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x0021, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.byteLength, 20);
    centralHeader.writeUInt32LE(entry.data.byteLength, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra length
    centralHeader.writeUInt16LE(0, 32); // Comment length
    centralHeader.writeUInt16LE(0, 34); // Disk start
    centralHeader.writeUInt16LE(0, 36); // Internal attrs
    centralHeader.writeUInt32LE(0, 38); // External attrs
    centralHeader.writeUInt32LE(offset, 42); // Local header offset

    localParts.push(localHeader, nameBuf, payload);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.byteLength + nameBuf.byteLength + payload.byteLength;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4); // Disk number
  eocd.writeUInt16LE(0, 6); // Central dir start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // Comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export interface ArtifactExportHttpOptions {
  readonly resolvePeerHost?: (hostId: string) => Pick<ChHostClient, "request"> | undefined;
}

export function parseArtifactExportPath(pathname: string): string | undefined {
  if (!pathname.startsWith(ARTIFACT_EXPORT_PREFIX)) return undefined;
  const suffix = pathname.slice(ARTIFACT_EXPORT_PREFIX.length);
  const parts = suffix.split("/");
  if (parts.length !== 2 || parts[1] !== "export") return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(parts[0]!);
  } catch {
    return undefined;
  }
  return isValidArtifactId(decoded) ? decoded : undefined;
}

export function sanitizeExportFilename(
  title: string,
  artifactId: string,
  format: ArtifactExportFormat,
): string {
  const cleaned = title
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/gu, "")
    .replace(/[\\/:*?"<>|]/gu, "-")
    .replace(/\s+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^[.-]+|[.-]+$/gu, "")
    .slice(0, 80);
  const stem = cleaned.length > 0 ? cleaned : artifactId;
  return `${stem}.${format}`;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sanitizeHref(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith("#")) return trimmed;
  if (/^(?:https?:|mailto:)/iu.test(trimmed)) return trimmed;
  return null;
}

function renderInlineMarkdown(text: string): string {
  const tokens: string[] = [];
  const stash = (html: string): string => {
    const idx = tokens.length;
    tokens.push(html);
    return `\u0000T${idx}\u0000`;
  };

  // Extract inline code spans first so contents are never parsed as formatting or links.
  let out = text.replace(/`([^`\n]+)`/gu, (_m, code: string) =>
    stash(`<code>${escapeHtml(code)}</code>`),
  );

  // Extract markdown links with strict URL protocol allowlist.
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/gu, (_m, label: string, url: string) => {
    const safeUrl = sanitizeHref(url);
    const safeLabel = escapeHtml(label);
    if (!safeUrl) return safeLabel;
    return stash(`<a href="${escapeHtml(safeUrl)}" rel="noopener noreferrer">${safeLabel}</a>`);
  });

  out = escapeHtml(out);
  out = out.replace(/\*\*([^*]+)\*\*/gu, "<strong>$1</strong>");
  out = out.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/gu, "<em>$1</em>");
  out = out.replace(/~~([^~]+)~~/gu, "<del>$1</del>");

  return out.replace(/\u0000T(\d+)\u0000/gu, (_m, idx: string) => tokens[Number(idx)] ?? "");
}

/**
 * Convert Markdown into a self-contained static offline HTML snapshot with no scripts,
 * no external assets, and zero raw HTML pass-through.
 */
export function renderMarkdownToOfflineHtml(title: string, markdown: string): string {
  const lines = markdown.replace(/\r\n/gu, "\n").split("\n");
  const blocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    const fence = /^```([^\n]*)$/u.exec(line.trim());
    if (fence) {
      const rawLang = (fence[1] ?? "").trim().split(/\s+/u)[0] ?? "";
      const safeLang = rawLang.replace(/[^a-zA-Z0-9_+#.-]/gu, "");
      const lang = safeLang ? ` class="language-${escapeHtml(safeLang)}"` : "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(`<pre><code${lang}>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    const heading = /^(#{1,6})(?:\s+(.*))?$/u.exec(line);
    if (heading && (heading[2] !== undefined || line.trim().length <= 6)) {
      const level = heading[1]!.length;
      const headingText = (heading[2] ?? "").trim();
      blocks.push(`<h${level}>${renderInlineMarkdown(headingText)}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^(?:---|\*\*\*|___)\s*$/u.test(line.trim())) {
      blocks.push("<hr>");
      i += 1;
      continue;
    }

    if (line.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.startsWith(">")) {
        quoteLines.push(lines[i]!.replace(/^>\s?/u, ""));
        i += 1;
      }
      blocks.push(`<blockquote><p>${renderInlineMarkdown(quoteLines.join("\n"))}</p></blockquote>`);
      continue;
    }

    if (/^\s*[-*+]\s+/u.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/u.test(lines[i]!)) {
        items.push(`<li>${renderInlineMarkdown(lines[i]!.replace(/^\s*[-*+]\s+/u, ""))}</li>`);
        i += 1;
      }
      blocks.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    if (/^\s*\d+\.\s+/u.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/u.test(lines[i]!)) {
        items.push(`<li>${renderInlineMarkdown(lines[i]!.replace(/^\s*\d+\.\s+/u, ""))}</li>`);
        i += 1;
      }
      blocks.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim().length > 0 &&
      !/^(?:#{1,6}(?:\s+|$)|```|>|\s*[-*+]\s+|\s*\d+\.\s+|(?:---|\*\*\*|___)\s*$)/u.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    if (paraLines.length === 0) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push(`<p>${renderInlineMarkdown(paraLines.join("\n")).replaceAll("\n", "<br>")}</p>`);
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body {
    max-width: 780px;
    margin: 40px auto;
    padding: 0 20px 64px;
    font: 16px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    color: #18181b;
    background: #ffffff;
  }
  @media (prefers-color-scheme: dark) {
    body { color: #e4e4e7; background: #111113; }
    pre, code { background: #1e1e22; }
    blockquote { border-left-color: #3f3f46; color: #a1a1aa; }
    hr { border-color: #27272a; }
    a { color: #60a5fa; }
  }
  h1, h2, h3, h4 { line-height: 1.3; margin-top: 1.6em; }
  pre { padding: 14px 16px; border-radius: 8px; overflow-x: auto; background: #f4f4f5; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em; padding: 0.15em 0.35em; border-radius: 4px; background: #f4f4f5; }
  pre code { padding: 0; background: transparent; }
  blockquote { margin: 1em 0; padding-left: 1em; border-left: 3px solid #d4d4d8; color: #52525b; }
  hr { border: 0; border-top: 1px solid #e4e4e7; margin: 2em 0; }
</style>
</head>
<body>
<article>
${blocks.join("\n")}
</article>
</body>
</html>
`;
}

function isNotFoundError(error: unknown): boolean {
  if (error instanceof RpcError) {
    const details = error.details as { hostCode?: unknown; code?: unknown; httpStatus?: unknown };
    if (
      error.code === "host/method-unavailable" ||
      error.code === "remote/unsupported" ||
      error.code === "rpc/method-not-found" ||
      error.code === "gateway/not-found" ||
      details.httpStatus === 404 ||
      details.hostCode === -32004 ||
      details.hostCode === -32601 ||
      details.code === "ARTIFACT_NOT_FOUND"
    ) {
      return true;
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return /not found|enoent|method not found|unsupported ch method/iu.test(message);
}

function isHostUnavailableError(error: unknown): boolean {
  if (error instanceof RpcError) {
    return (
      error.code === "host/offline" ||
      error.code === "host/disconnected" ||
      error.code === "host/unavailable" ||
      error.code === "remote/offline" ||
      error.code === "remote/timeout" ||
      error.code === "remote/host-unavailable"
    );
  }
  return false;
}

/**
 * Serve `GET` / `HEAD /api/artifacts/:artifactId/export?version=<N>&format=md|html|zip[&hostId=...]`.
 * Callers MUST gate this handler behind Web Server authentication.
 */
export async function serveArtifactExport(
  localHost: Pick<ChHostClient, "request"> | undefined,
  request: IncomingMessage,
  response: ServerResponse,
  options?: ArtifactExportHttpOptions,
): Promise<void> {
  const isHead = request.method === "HEAD";
  if (request.method !== "GET" && !isHead) {
    response.writeHead(405, EXPORT_SECURITY_HEADERS).end();
    return;
  }

  const url = new URL(request.url ?? "/", "http://localhost");
  const artifactId = parseArtifactExportPath(url.pathname);
  if (artifactId === undefined) {
    response.writeHead(400, EXPORT_SECURITY_HEADERS).end();
    return;
  }

  const rawFormat = url.searchParams.get("format")?.trim().toLowerCase();
  if (rawFormat !== "md" && rawFormat !== "html" && rawFormat !== "zip") {
    response.writeHead(400, EXPORT_SECURITY_HEADERS).end();
    return;
  }
  const format: ArtifactExportFormat = rawFormat;

  let version: number | undefined;
  const rawVersion = url.searchParams.get("version")?.trim();
  if (rawVersion !== undefined && rawVersion.length > 0) {
    if (!/^[1-9]\d*$/u.test(rawVersion)) {
      response.writeHead(400, EXPORT_SECURITY_HEADERS).end();
      return;
    }
    const parsedVersion = Number.parseInt(rawVersion, 10);
    if (!Number.isSafeInteger(parsedVersion) || parsedVersion < 1) {
      response.writeHead(400, EXPORT_SECURITY_HEADERS).end();
      return;
    }
    version = parsedVersion;
  }

  let targetHost: Pick<ChHostClient, "request"> | undefined = localHost;
  const rawHostId = url.searchParams.get("hostId")?.trim();
  if (rawHostId && rawHostId !== "local") {
    const parsedHostId = remotePeerHostIdSchema.safeParse(rawHostId);
    if (!parsedHostId.success) {
      response.writeHead(400, EXPORT_SECURITY_HEADERS).end();
      return;
    }
    targetHost = options?.resolvePeerHost?.(parsedHostId.data);
  }

  if (!targetHost) {
    response.writeHead(503, EXPORT_SECURITY_HEADERS).end();
    return;
  }

  let rawDetail: unknown;
  try {
    rawDetail = await targetHost.request(ARTIFACTS_GET_METHOD, {
      artifactId,
      ...(version !== undefined ? { version } : {}),
    });
  } catch (error) {
    if (isNotFoundError(error)) {
      response.writeHead(404, EXPORT_SECURITY_HEADERS).end();
      return;
    }
    if (isHostUnavailableError(error)) {
      response.writeHead(503, EXPORT_SECURITY_HEADERS).end();
      return;
    }
    response.writeHead(502, EXPORT_SECURITY_HEADERS).end();
    return;
  }

  const parsedDetail = artifactDetailSchema.safeParse(rawDetail);
  if (!parsedDetail.success) {
    response.writeHead(502, EXPORT_SECURITY_HEADERS).end();
    return;
  }
  const detail = parsedDetail.data;
  if (
    detail.artifact.id !== artifactId ||
    (version !== undefined && version !== detail.version.version)
  ) {
    response.writeHead(502, EXPORT_SECURITY_HEADERS).end();
    return;
  }

  if (format === "zip") {
    if (
      detail.files.length === 0 ||
      detail.files.length > ARTIFACT_VERSION_MAX_FILES ||
      detail.version.totalBytes > ARTIFACT_VERSION_MAX_BYTES
    ) {
      response.writeHead(502, EXPORT_SECURITY_HEADERS).end();
      return;
    }

    const zipEntries: Array<{ readonly path: string; readonly data: Buffer }> = [];
    let totalBytes = 0;
    try {
      for (const fileEntry of detail.files) {
        const safeRelPath = normalizeArtifactRelPath(fileEntry.path);
        if (!safeRelPath) {
          response.writeHead(502, EXPORT_SECURITY_HEADERS).end();
          return;
        }
        const rawFile = await targetHost.request(ARTIFACTS_READ_FILE_METHOD, {
          artifactId,
          version: detail.version.version,
          path: safeRelPath,
          encoding: "base64",
          limit: ARTIFACT_DISK_FILE_MAX_BYTES,
        });
        const parsedFile = artifactReadFileResultSchema.safeParse(rawFile);
        if (!parsedFile.success || parsedFile.data.truncated) {
          response.writeHead(502, EXPORT_SECURITY_HEADERS).end();
          return;
        }
        const data =
          parsedFile.data.encoding === "base64"
            ? Buffer.from(parsedFile.data.content, "base64")
            : Buffer.from(parsedFile.data.content, "utf8");
        totalBytes += data.byteLength;
        if (totalBytes > ARTIFACT_VERSION_MAX_BYTES) {
          response.writeHead(502, EXPORT_SECURITY_HEADERS).end();
          return;
        }
        zipEntries.push({ path: safeRelPath, data });
      }
    } catch (error) {
      if (isNotFoundError(error)) {
        response.writeHead(404, EXPORT_SECURITY_HEADERS).end();
        return;
      }
      if (isHostUnavailableError(error)) {
        response.writeHead(503, EXPORT_SECURITY_HEADERS).end();
        return;
      }
      response.writeHead(502, EXPORT_SECURITY_HEADERS).end();
      return;
    }

    const zipBuffer = buildZipArchive(zipEntries);
    const filename = sanitizeExportFilename(detail.artifact.title, artifactId, "zip");
    response
      .writeHead(200, {
        ...EXPORT_SECURITY_HEADERS,
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(zipBuffer.byteLength),
        Vary: "Authorization, Cookie",
      })
      .end(isHead ? undefined : zipBuffer);
    return;
  }

  const dataHtml = format === "html" && detail.artifact.kind === "data";
  let rawFile: unknown;
  try {
    rawFile = await targetHost.request(ARTIFACTS_READ_FILE_METHOD, {
      artifactId,
      version: detail.version.version,
      encoding: dataHtml ? "base64" : "utf8",
      limit: ARTIFACT_DISK_FILE_MAX_BYTES,
    });
  } catch (error) {
    if (isNotFoundError(error)) {
      response.writeHead(404, EXPORT_SECURITY_HEADERS).end();
      return;
    }
    if (isHostUnavailableError(error)) {
      response.writeHead(503, EXPORT_SECURITY_HEADERS).end();
      return;
    }
    response.writeHead(502, EXPORT_SECURITY_HEADERS).end();
    return;
  }

  const parsedFile = artifactReadFileResultSchema.safeParse(rawFile);
  if (
    !parsedFile.success ||
    parsedFile.data.truncated ||
    parsedFile.data.artifactId !== artifactId ||
    parsedFile.data.version !== detail.version.version ||
    (!dataHtml && parsedFile.data.encoding !== "utf8")
  ) {
    response.writeHead(502, EXPORT_SECURITY_HEADERS).end();
    return;
  }

  const file = parsedFile.data;
  const { title } = detail.artifact;
  const payload = dataHtml
    ? renderDataArtifactHtml({
        title,
        entryPath: file.path,
        mediaType: file.mediaType,
        bytes: Buffer.from(file.content, file.encoding),
      })
    : format === "md"
      ? file.content
      : renderMarkdownToOfflineHtml(title, file.content);
  const buffer = Buffer.from(payload, "utf8");
  const filename = sanitizeExportFilename(title, artifactId, format);

  response
    .writeHead(200, {
      ...EXPORT_SECURITY_HEADERS,
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Content-Length": String(buffer.byteLength),
      Vary: "Authorization, Cookie",
    })
    .end(isHead ? undefined : buffer);
}
