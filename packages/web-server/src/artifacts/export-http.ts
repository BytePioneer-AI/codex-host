/**
 * Non-executing local attachment export endpoint for Artifacts:
 * `GET /api/artifacts/:artifactId/export?version=<N>&format=md|html[&hostId=...]`
 *
 * Every export response carries strict download-only security headers so exported bytes never
 * execute inline in the main Web UI origin.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_READ_FILE_METHOD,
  ARTIFACT_DISK_FILE_MAX_BYTES,
  artifactDetailSchema,
  artifactReadFileResultSchema,
  isValidArtifactId,
  remotePeerHostIdSchema,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "../ch-host-client.ts";
import { RpcError } from "../transport.ts";

export const ARTIFACT_EXPORT_PREFIX = "/api/artifacts/";

const EXPORT_SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "sandbox; default-src 'none'",
} as const;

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
  format: "md" | "html",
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

    const fence = /^```([a-zA-Z0-9_-]*)\s*$/u.exec(line.trim());
    if (fence) {
      const lang = fence[1] ? ` class="language-${escapeHtml(fence[1])}"` : "";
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

    const heading = /^(#{1,6})\s+(.+)$/u.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      blocks.push(`<h${level}>${renderInlineMarkdown(heading[2]!.trim())}</h${level}>`);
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
      !/^(?:#{1,6}\s+|```|>|\s*[-*+]\s+|\s*\d+\.\s+|(?:---|\*\*\*|___)\s*$)/u.test(lines[i]!)
    ) {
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
 * Serve `GET` / `HEAD /api/artifacts/:artifactId/export?version=<N>&format=md|html[&hostId=...]`.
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
  if (rawFormat !== "md" && rawFormat !== "html") {
    response.writeHead(400, EXPORT_SECURITY_HEADERS).end();
    return;
  }
  const format: "md" | "html" = rawFormat;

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
  let rawFile: unknown;
  try {
    [rawDetail, rawFile] = await Promise.all([
      targetHost.request(ARTIFACTS_GET_METHOD, {
        artifactId,
        ...(version !== undefined ? { version } : {}),
      }),
      targetHost.request(ARTIFACTS_READ_FILE_METHOD, {
        artifactId,
        ...(version !== undefined ? { version } : {}),
        encoding: "utf8",
        limit: ARTIFACT_DISK_FILE_MAX_BYTES,
      }),
    ]);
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
  const parsedFile = artifactReadFileResultSchema.safeParse(rawFile);
  if (!parsedDetail.success || !parsedFile.success || parsedFile.data.encoding !== "utf8") {
    response.writeHead(502, EXPORT_SECURITY_HEADERS).end();
    return;
  }

  const payload =
    format === "md"
      ? parsedFile.data.content
      : renderMarkdownToOfflineHtml(parsedDetail.data.artifact.title, parsedFile.data.content);
  const buffer = Buffer.from(payload, "utf8");
  const filename = sanitizeExportFilename(parsedDetail.data.artifact.title, artifactId, format);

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
