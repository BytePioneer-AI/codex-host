/**
 * Controlled HTTP proxy for UI Card binary image assets (`GET /api/ui-cards/assets/:assetId`).
 *
 * Fetches image bytes strictly through the Host ClientChannel RPC (`codexhost/uiCards/readAsset`),
 * routing optional `?hostId=remote-peer:<id>` queries to the corresponding Peer Host so no local
 * filesystem path is ever exposed to the browser.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  UI_CARDS_READ_ASSET_METHOD,
  UI_CARD_ASSET_MEDIA_TYPES,
  UI_CARD_MAX_ASSET_BYTES,
  remotePeerHostIdSchema,
  uiCardAssetIdSchema,
  uiCardsReadAssetResultSchema,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { PEER_IMAGE_SECURITY_HEADERS } from "./peer-image-http.ts";
import { RpcError } from "./transport.ts";

export const UI_CARD_ASSETS_PREFIX = "/api/ui-cards/assets/";

const ALLOWED_MEDIA_TYPES: ReadonlySet<string> = new Set(UI_CARD_ASSET_MEDIA_TYPES);

const ASSET_ERROR_HEADERS = {
  "Cache-Control": "no-store",
  ...PEER_IMAGE_SECURITY_HEADERS,
} as const;

export interface UiCardAssetsHttpOptions {
  readonly resolvePeerHost?: (hostId: string) => Pick<ChHostClient, "request"> | undefined;
}

function isAssetNotFoundError(error: unknown): boolean {
  if (error instanceof RpcError) {
    const details = error.details as { hostCode?: unknown; httpStatus?: unknown };
    if (
      error.code === "host/method-unavailable" ||
      error.code === "remote/unsupported" ||
      error.code === "rpc/method-not-found" ||
      error.code === "gateway/not-found" ||
      details.httpStatus === 404 ||
      details.hostCode === -32004 ||
      details.hostCode === -32601
    ) {
      return true;
    }
  }
  if (typeof error === "object" && error !== null) {
    const record = error as { code?: unknown; status?: unknown };
    if (
      record.code === "ENOENT" ||
      record.code === -32004 ||
      record.code === -32601 ||
      record.status === 404
    ) {
      return true;
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return /not found|enoent|unknown asset|missing asset|does not exist|unsupported ch method|method not found/iu.test(
    message,
  );
}

function isHostUnavailableError(error: unknown): boolean {
  if (error instanceof RpcError) {
    return (
      error.code === "host/offline" ||
      error.code === "host/disconnected" ||
      error.code === "host/unavailable" ||
      error.code === "remote/offline" ||
      error.code === "remote/timeout"
    );
  }
  return false;
}

function parseAssetIdFromPathname(pathname: string): string | undefined {
  if (!pathname.startsWith(UI_CARD_ASSETS_PREFIX)) return undefined;
  const rawSegment = pathname.slice(UI_CARD_ASSETS_PREFIX.length);
  if (rawSegment.length === 0 || rawSegment.includes("/") || rawSegment.includes("\\")) {
    return undefined;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return undefined;
  }
  const parsed = uiCardAssetIdSchema.safeParse(decoded);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Serve `GET` / `HEAD /api/ui-cards/assets/:assetId` (with optional `?hostId=<peerHostId>`).
 * Callers MUST gate this handler behind Web Server authentication.
 */
export async function serveUiCardAsset(
  localHost: Pick<ChHostClient, "request"> | undefined,
  request: IncomingMessage,
  response: ServerResponse,
  options?: UiCardAssetsHttpOptions,
): Promise<void> {
  const isHead = request.method === "HEAD";
  if (request.method !== "GET" && !isHead) {
    response.writeHead(405, ASSET_ERROR_HEADERS).end();
    return;
  }

  const url = new URL(request.url ?? "/", "http://localhost");
  const assetId = parseAssetIdFromPathname(url.pathname);
  if (assetId === undefined) {
    response.writeHead(400, ASSET_ERROR_HEADERS).end();
    return;
  }

  let targetHost: Pick<ChHostClient, "request"> | undefined = localHost;
  const rawHostId = url.searchParams.get("hostId")?.trim();
  if (rawHostId && rawHostId !== "local") {
    const parsedHostId = remotePeerHostIdSchema.safeParse(rawHostId);
    if (!parsedHostId.success) {
      response.writeHead(400, ASSET_ERROR_HEADERS).end();
      return;
    }
    targetHost = options?.resolvePeerHost?.(parsedHostId.data);
  }

  if (!targetHost) {
    response.writeHead(503, ASSET_ERROR_HEADERS).end();
    return;
  }

  let rawResult: unknown;
  try {
    rawResult = await targetHost.request(UI_CARDS_READ_ASSET_METHOD, { assetId });
  } catch (error) {
    if (isAssetNotFoundError(error)) {
      response.writeHead(404, ASSET_ERROR_HEADERS).end();
      return;
    }
    if (isHostUnavailableError(error)) {
      response.writeHead(503, ASSET_ERROR_HEADERS).end();
      return;
    }
    response.writeHead(502, ASSET_ERROR_HEADERS).end();
    return;
  }

  if (rawResult === null || rawResult === undefined) {
    response.writeHead(404, ASSET_ERROR_HEADERS).end();
    return;
  }

  const parsed = uiCardsReadAssetResultSchema.safeParse(rawResult);
  if (
    !parsed.success ||
    parsed.data.assetId !== assetId ||
    !ALLOWED_MEDIA_TYPES.has(parsed.data.mediaType)
  ) {
    response.writeHead(502, ASSET_ERROR_HEADERS).end();
    return;
  }

  const buffer = Buffer.from(parsed.data.base64, "base64");
  if (
    buffer.byteLength > UI_CARD_MAX_ASSET_BYTES ||
    (parsed.data.byteLength > 0 && buffer.byteLength !== parsed.data.byteLength)
  ) {
    response.writeHead(502, ASSET_ERROR_HEADERS).end();
    return;
  }

  response
    .writeHead(200, {
      ...PEER_IMAGE_SECURITY_HEADERS,
      "Content-Type": parsed.data.mediaType,
      "Content-Length": String(buffer.byteLength),
      "Cache-Control": "private, max-age=3600",
      "Content-Disposition": "inline",
      Vary: "Authorization, Cookie",
    })
    .end(isHead ? undefined : buffer);
}
