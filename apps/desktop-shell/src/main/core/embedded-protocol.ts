import fs from "node:fs";
import path from "node:path";

import { protocol } from "electron";

import { DEFAULT_APP_ICON, type AppIconPreset } from "../../shared/contracts.js";
import { resolveDockIconFilename } from "./app-icon.js";
import { APP_SCHEME } from "./security.js";
import { resolveIconsDir } from "./shell-paths.js";

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export function registerEmbeddedSchemePrivilege(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
      },
    },
  ]);
}

export function resolveEmbeddedAssetPath(uiDir: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const normalized = decoded.replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0")) {
    return null;
  }

  let realUiDir: string;
  try {
    realUiDir = fs.realpathSync(uiDir);
  } catch {
    return null;
  }

  const candidate = path.resolve(realUiDir, normalized);
  let realCandidate: string;
  try {
    realCandidate = fs.realpathSync(candidate);
  } catch {
    return null;
  }

  const rel = path.relative(realUiDir, realCandidate);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }

  try {
    if (!fs.statSync(realCandidate).isFile()) {
      return null;
    }
  } catch {
    return null;
  }

  return realCandidate;
}

export const EMBEDDED_HTML_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'";

export function buildEmbeddedResponseHeaders(ext: string): Record<string, string> {
  const normalizedExt = ext.toLowerCase();
  const contentType = MIME_TYPES[normalizedExt] ?? "application/octet-stream";
  const headers: Record<string, string> = {
    "content-type": contentType,
    "cache-control": "no-store",
  };
  if (normalizedExt === ".html") {
    headers["content-security-policy"] = EMBEDDED_HTML_CSP;
  }
  return headers;
}

export function installEmbeddedProtocolHandler(
  uiDir: string,
  getAppIcon: () => AppIconPreset,
): void {
  protocol.handle(APP_SCHEME, (request) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
    if (url.hostname !== "localhost" || url.port !== "") {
      return new Response("Forbidden", { status: 403 });
    }
    // Loading and onboarding request the same mark before the Web UI is available.
    // Only the preset, never a request path, selects a file outside the UI directory.
    const preset = url.pathname === "/codexhost-logo.png" ? getAppIcon() : DEFAULT_APP_ICON;
    const selected =
      preset === DEFAULT_APP_ICON
        ? null
        : resolveEmbeddedAssetPath(resolveIconsDir(), resolveDockIconFilename(preset));
    const assetPath = selected ?? resolveEmbeddedAssetPath(uiDir, url.pathname);
    if (!assetPath) {
      return new Response("Not Found", { status: 404 });
    }
    try {
      const body = fs.readFileSync(assetPath);
      const ext = path.extname(assetPath).toLowerCase();
      return new Response(body, {
        status: 200,
        headers: buildEmbeddedResponseHeaders(ext),
      });
    } catch {
      return new Response("Internal Server Error", { status: 500 });
    }
  });
}
