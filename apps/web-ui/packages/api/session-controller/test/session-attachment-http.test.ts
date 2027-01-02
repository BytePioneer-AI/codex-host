import type { AttachmentIdType, ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SESSION_ATTACHMENT_ENDPOINT_HEADER,
  SESSION_ATTACHMENT_ENDPOINT_VALUE,
  SESSION_ATTACHMENT_META_HEADER,
  SESSION_ATTACHMENT_PREVIEW_HEADER,
  SESSION_ATTACHMENT_PREVIEW_THUMBNAIL,
} from "../src/client/sessions/attachment-http.ts";
import type { SessionRemotes } from "../src/client/sessions/remotes.ts";
import { Session } from "../src/client/sessions/session.ts";

// Load Gateway client source directly in Node instead of the browser loader bundle.
vi.mock("@deepseek-ai/dsh-api-gateway/client", () => import("../../gateway/src/client/index.ts"));

const SESSION_ID = SessionId("thread-binary-attachment");
const ATTACHMENT_ID = "ch-image:abc123" as AttachmentIdType;
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
const PNG_BASE64 = Buffer.from(PNG_BYTES).toString("base64");
const NON_ASCII_NAME = '屏幕截图 🎨 "日本語".png';

function encodeMetaHeader(meta: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(meta), "utf8").toString("base64url");
}

function createRemotes(rpcImpl?: ReturnType<typeof vi.fn>) {
  const attachment =
    rpcImpl ??
    vi.fn(async () => ({
      ok: true as const,
      value: {
        attachment: {
          attachmentId: ATTACHMENT_ID,
          mediaType: "image/png" as const,
          bytes: PNG_BYTES.byteLength,
          width: 1,
          height: 1,
          name: NON_ASCII_NAME,
        } satisfies ImageAttachmentRef,
        data: PNG_BASE64,
      },
    }));
  const remotes = {
    session: { attachment },
  } as unknown as SessionRemotes;
  return { remotes, attachment };
}

function setBrowserLocation(
  value: { protocol: string; origin: string; href: string } | undefined,
  transport?: { streamBaseUrl?: string; binaryAttachmentHttp?: boolean },
) {
  const globals = globalThis as Record<string, unknown>;
  if (value === undefined) {
    delete globals.location;
  } else {
    globals.location = value;
  }
  if (transport === undefined) {
    delete globals.__DSH_TRANSPORT__;
  } else {
    globals.__DSH_TRANSPORT__ = transport;
  }
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  setBrowserLocation(undefined, undefined);
});

describe("Session.readAttachment binary HTTP transport and fallback", () => {
  it("reads binary bytes directly from same-origin /api/session-attachment with zero base64/atob and decodes non-ASCII metadata", async () => {
    setBrowserLocation({
      protocol: "https:",
      origin: "https://codexhost.local",
      href: "https://codexhost.local/",
    });
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      expect(url.origin).toBe("https://codexhost.local");
      expect(url.pathname).toBe("/api/session-attachment");
      expect(url.searchParams.get("sessionId")).toBe(SESSION_ID);
      expect(url.searchParams.get("attachmentId")).toBe(ATTACHMENT_ID);
      expect(init?.method).toBe("GET");
      expect(init?.credentials).toBe("same-origin");
      expect(init?.redirect).toBe("error");
      return new Response(PNG_BYTES, {
        status: 200,
        headers: {
          "content-type": "image/png",
          [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
          [SESSION_ATTACHMENT_META_HEADER]: encodeMetaHeader({
            attachmentId: ATTACHMENT_ID,
            mediaType: "image/png",
            bytes: PNG_BYTES.byteLength,
            width: 320,
            height: 240,
            name: NON_ASCII_NAME,
            fingerprint: "deadbeef.png",
          }),
        },
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const atobSpy = vi.spyOn(globalThis, "atob");

    const { remotes, attachment: rpcMock } = createRemotes();
    const session = new Session(SESSION_ID, remotes);
    const result = await session.readAttachment(ATTACHMENT_ID);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.data).toBeInstanceOf(Uint8Array);
      expect(Array.from(result.value.data)).toEqual(Array.from(PNG_BYTES));
      expect(result.value.attachment).toMatchObject({
        attachmentId: ATTACHMENT_ID,
        mediaType: "image/png",
        bytes: PNG_BYTES.byteLength,
        width: 320,
        height: 240,
        name: NON_ASCII_NAME,
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).not.toHaveBeenCalled();
    expect(atobSpy).not.toHaveBeenCalled();
  });

  it.each([404, 405, 501])(
    "falls back to JSON-RPC when legacy gateway returns HTTP %i without endpoint header and remembers fallback per connection",
    async (legacyStatus) => {
      setBrowserLocation({
        protocol: "https:",
        origin: "https://legacy.local",
        href: "https://legacy.local/",
      });
      const fetchMock = vi.fn(
        async () =>
          new Response("not found", {
            status: legacyStatus,
            headers: { "content-type": "text/plain" },
          }),
      );
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const { remotes, attachment: rpcMock } = createRemotes();
      const session = new Session(SESSION_ID, remotes);

      const first = await session.readAttachment(ATTACHMENT_ID);
      expect(first.ok).toBe(true);
      if (first.ok) {
        expect(Array.from(first.value.data)).toEqual(Array.from(PNG_BYTES));
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(rpcMock).toHaveBeenCalledTimes(1);

      // Second read on the same connection skips HTTP and goes straight to RPC.
      const second = await session.readAttachment(ATTACHMENT_ID);
      expect(second.ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(rpcMock).toHaveBeenCalledTimes(2);

      // A brand-new connection probes HTTP independently.
      const { remotes: otherRemotes, attachment: otherRpc } = createRemotes();
      const otherSession = new Session(SESSION_ID, otherRemotes);
      await otherSession.readAttachment(ATTACHMENT_ID);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(otherRpc).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    {
      label: "401 unauthenticated (auth gate without endpoint header)",
      status: 401,
      headers: { "content-type": "text/plain" },
      body: "authentication required",
      expectedCode: "auth/unauthorized",
    },
    {
      label: "403 cross-origin with endpoint header",
      status: 403,
      headers: {
        "content-type": "application/json",
        [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
      },
      body: JSON.stringify({
        error: {
          code: "auth/cross-origin",
          message: "Cross-origin request rejected.",
          details: {},
        },
      }),
      expectedCode: "auth/cross-origin",
    },
    {
      label: "410 from a peer with a non-standard error code",
      status: 410,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ error: { code: "gateway/internal", message: "gone" } }),
      expectedCode: "gateway/internal",
    },
    {
      label: "403 forbidden without endpoint header",
      status: 403,
      headers: { "content-type": "text/plain" },
      body: "forbidden",
      expectedCode: "auth/forbidden",
    },
    {
      label: "413 image too large",
      status: 413,
      headers: {
        "content-type": "application/json",
        [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
      },
      body: JSON.stringify({
        error: {
          code: "session/attachment-invalid",
          message: "Image exceeds 50 MiB.",
          details: { reason: "IMAGE_TOO_LARGE" },
        },
      }),
      expectedCode: "session/attachment-invalid",
    },
    {
      label: "404 business error with endpoint header",
      status: 404,
      headers: {
        "content-type": "application/json",
        [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
      },
      body: JSON.stringify({
        error: {
          code: "session/attachment-not-found",
          message: "The referenced image is unavailable.",
          details: {},
        },
      }),
      expectedCode: "session/attachment-not-found",
    },
    {
      label: "404 business error with structured error body even without endpoint header",
      status: 404,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        error: {
          code: "session/attachment-not-found",
          message: "Fingerprint mismatch.",
          details: {},
        },
      }),
      expectedCode: "session/attachment-not-found",
    },
    {
      label: "400 invalid parameters with endpoint header",
      status: 400,
      headers: {
        "content-type": "application/json",
        [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
      },
      body: JSON.stringify({
        error: {
          code: "session/attachment-invalid",
          message: "Unsupported query parameter: path",
          details: { reason: "INVALID_PARAMETERS" },
        },
      }),
      expectedCode: "session/attachment-invalid",
    },
  ])("NEVER falls back to RPC on $label", async ({ status, headers, body, expectedCode }) => {
    setBrowserLocation({
      protocol: "https:",
      origin: "https://codexhost.local",
      href: "https://codexhost.local/",
    });
    const fetchMock = vi.fn(async () => new Response(body, { status, headers }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { remotes, attachment: rpcMock } = createRemotes();
    const session = new Session(SESSION_ID, remotes);
    const result = await session.readAttachment(ATTACHMENT_ID);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(expectedCode);
      if (status === 410) expect(result.error.details).toMatchObject({ httpStatus: 410 });
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("never sends credentials cross-origin when shell transport targets another origin or non-HTTP scheme", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("fetch must not be called for cross-origin or non-HTTP shell");
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    // Non-HTTP shell scheme (e.g. dsh-app://).
    setBrowserLocation({
      protocol: "dsh-app:",
      origin: "dsh-app://app",
      href: "dsh-app://app/",
    });
    const { remotes: r1, attachment: rpc1 } = createRemotes();
    const res1 = await new Session(SESSION_ID, r1).readAttachment(ATTACHMENT_ID);
    expect(res1.ok).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rpc1).toHaveBeenCalledTimes(1);

    // Cross-origin shell streamBaseUrl.
    setBrowserLocation(
      {
        protocol: "https:",
        origin: "https://app.local",
        href: "https://app.local/",
      },
      { streamBaseUrl: "https://other-host.local/" },
    );
    const { remotes: r2, attachment: rpc2 } = createRemotes();
    const res2 = await new Session(SESSION_ID, r2).readAttachment(ATTACHMENT_ID);
    expect(res2.ok).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rpc2).toHaveBeenCalledTimes(1);
  });

  it("normalizes mid-body arrayBuffer() failure into carrierFailure without rejecting or falling back to RPC", async () => {
    setBrowserLocation({
      protocol: "https:",
      origin: "https://codexhost.local",
      href: "https://codexhost.local/",
    });
    const fakeResponse = {
      status: 200,
      type: "basic",
      url: "https://codexhost.local/api/session-attachment",
      redirected: false,
      headers: new Headers({
        "content-type": "image/png",
        [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
        [SESSION_ATTACHMENT_META_HEADER]: encodeMetaHeader({
          attachmentId: ATTACHMENT_ID,
          mediaType: "image/png",
          bytes: PNG_BYTES.byteLength,
          width: 320,
          height: 240,
        }),
      }),
      arrayBuffer: vi.fn(async () => {
        throw new TypeError("network stream aborted");
      }),
    } as unknown as Response;

    const fetchMock = vi.fn(async () => fakeResponse);
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { remotes, attachment: rpcMock } = createRemotes();
    const session = new Session(SESSION_ID, remotes);
    const result = await session.readAttachment(ATTACHMENT_ID);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("gateway/internal");
      expect(result.error.details).toMatchObject({ carrierFailure: true });
      expect(result.error.message).toContain("network stream aborted");
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("rejects truncated or mismatched body length when metadata.bytes !== buffer.byteLength without RPC fallback", async () => {
    setBrowserLocation({
      protocol: "https:",
      origin: "https://codexhost.local",
      href: "https://codexhost.local/",
    });
    const truncated = PNG_BYTES.subarray(0, PNG_BYTES.byteLength - 4);
    const fetchMock = vi.fn(
      async () =>
        new Response(truncated, {
          status: 200,
          headers: {
            "content-type": "image/png",
            [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
            [SESSION_ATTACHMENT_META_HEADER]: encodeMetaHeader({
              attachmentId: ATTACHMENT_ID,
              mediaType: "image/png",
              bytes: PNG_BYTES.byteLength,
              width: 320,
              height: 240,
            }),
          },
        }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { remotes, attachment: rpcMock } = createRemotes();
    const session = new Session(SESSION_ID, remotes);
    const result = await session.readAttachment(ATTACHMENT_ID);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("gateway/internal");
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("falls back to RPC for unmarked 200 text/html SPA fallback, but never permanently degrades remote on unmarked non-HTML 200", async () => {
    setBrowserLocation({
      protocol: "https:",
      origin: "https://codexhost.local",
      href: "https://codexhost.local/",
    });

    // 1. Legacy SPA HTML fallback (200 text/html without endpoint header) falls back to RPC and caches capability.
    const htmlFetch = vi.fn(
      async () =>
        new Response("<!doctype html><html><body>SPA</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );
    globalThis.fetch = htmlFetch as unknown as typeof fetch;
    const { remotes: legacyRemotes, attachment: legacyRpc } = createRemotes();
    const legacySession = new Session(SESSION_ID, legacyRemotes);
    const htmlFirst = await legacySession.readAttachment(ATTACHMENT_ID);
    expect(htmlFirst.ok).toBe(true);
    expect(htmlFetch).toHaveBeenCalledTimes(1);
    expect(legacyRpc).toHaveBeenCalledTimes(1);

    const htmlSecond = await legacySession.readAttachment(ATTACHMENT_ID);
    expect(htmlSecond.ok).toBe(true);
    expect(htmlFetch).toHaveBeenCalledTimes(1);
    expect(legacyRpc).toHaveBeenCalledTimes(2);

    // 2. Unmarked non-HTML 200 (e.g. proxy stripped endpoint header) returns normalized error
    //    and does NOT poison binaryUnsupportedRemotes for subsequent calls.
    let callCount = 0;
    const proxyFetch = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(PNG_BYTES, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return new Response(PNG_BYTES, {
        status: 200,
        headers: {
          "content-type": "image/png",
          [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
          [SESSION_ATTACHMENT_META_HEADER]: encodeMetaHeader({
            attachmentId: ATTACHMENT_ID,
            mediaType: "image/png",
            bytes: PNG_BYTES.byteLength,
            width: 320,
            height: 240,
          }),
        },
      });
    });
    globalThis.fetch = proxyFetch as unknown as typeof fetch;
    const { remotes: modernRemotes, attachment: modernRpc } = createRemotes();
    const modernSession = new Session(SESSION_ID, modernRemotes);

    const stripped = await modernSession.readAttachment(ATTACHMENT_ID);
    expect(stripped.ok).toBe(false);
    if (!stripped.ok) {
      expect(stripped.error.code).toBe("gateway/internal");
    }
    expect(modernRpc).not.toHaveBeenCalled();

    // Next read on the SAME remote still uses binary HTTP and succeeds.
    const recovered = await modernSession.readAttachment(ATTACHMENT_ID);
    expect(recovered.ok).toBe(true);
    expect(proxyFetch).toHaveBeenCalledTimes(2);
    expect(modernRpc).not.toHaveBeenCalled();
  });

  it("rejects cross-origin redirected responses without falling back to RPC or poisoning remote capability", async () => {
    setBrowserLocation({
      protocol: "https:",
      origin: "https://codexhost.local",
      href: "https://codexhost.local/",
    });
    let calls = 0;
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe("error");
      calls += 1;
      if (calls === 1) {
        return {
          status: 200,
          type: "basic",
          url: "https://evil.example/steal",
          redirected: true,
          headers: new Headers({
            "content-type": "text/html",
          }),
        } as unknown as Response;
      }
      return new Response(PNG_BYTES, {
        status: 200,
        headers: {
          "content-type": "image/png",
          [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
          [SESSION_ATTACHMENT_META_HEADER]: encodeMetaHeader({
            attachmentId: ATTACHMENT_ID,
            mediaType: "image/png",
            bytes: PNG_BYTES.byteLength,
            width: 320,
            height: 240,
          }),
        },
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { remotes, attachment: rpcMock } = createRemotes();
    const session = new Session(SESSION_ID, remotes);

    const redirected = await session.readAttachment(ATTACHMENT_ID);
    expect(redirected.ok).toBe(false);
    if (!redirected.ok) {
      expect(redirected.error.code).toBe("auth/cross-origin");
    }
    expect(rpcMock).not.toHaveBeenCalled();

    // Subsequent call on the same remote is still allowed to use binary HTTP.
    const retry = await session.readAttachment(ATTACHMENT_ID);
    expect(retry.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("returns carrierFailure without RPC fallback or capability poisoning when reading an unmarked 404/405/501 body aborts", async () => {
    setBrowserLocation({
      protocol: "https:",
      origin: "https://codexhost.local",
      href: "https://codexhost.local/",
    });
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          status: 404,
          type: "basic",
          url: "https://codexhost.local/api/session-attachment",
          redirected: false,
          headers: new Headers({ "content-type": "text/plain" }),
          text: vi.fn(async () => {
            throw new TypeError("body stream interrupted");
          }),
        } as unknown as Response;
      }
      return new Response(PNG_BYTES, {
        status: 200,
        headers: {
          "content-type": "image/png",
          [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
          [SESSION_ATTACHMENT_META_HEADER]: encodeMetaHeader({
            attachmentId: ATTACHMENT_ID,
            mediaType: "image/png",
            bytes: PNG_BYTES.byteLength,
            width: 320,
            height: 240,
          }),
        },
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { remotes, attachment: rpcMock } = createRemotes();
    const session = new Session(SESSION_ID, remotes);

    const aborted = await session.readAttachment(ATTACHMENT_ID);
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) {
      expect(aborted.error.code).toBe("gateway/internal");
      expect(aborted.error.details).toMatchObject({ carrierFailure: true, status: 404 });
      expect(aborted.error.message).toContain("body stream interrupted");
    }
    expect(rpcMock).not.toHaveBeenCalled();

    // Next read on the same remote still uses binary HTTP.
    const recovered = await session.readAttachment(ATTACHMENT_ID);
    expect(recovered.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("requests imagePreview=thumbnail&previewWidth on modern hosts, parses X-CodexHost-Image-Preview/ETag/304, and falls back seamlessly on legacy 400 strict-param hosts", async () => {
    setBrowserLocation({
      protocol: "https:",
      origin: "https://codexhost.local",
      href: "https://codexhost.local/",
    });

    const modernFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      expect(url.searchParams.get("imagePreview")).toBe("thumbnail");
      expect(url.searchParams.get("previewWidth")).toBe("768");
      const inm = new Headers(init?.headers).get("if-none-match");
      expect(init?.cache).toBe(inm ? "no-cache" : "reload");
      if (inm === '"thumb-etag-1"') {
        return new Response(null, {
          status: 304,
          headers: {
            etag: '"thumb-etag-1"',
            "cache-control": "private, No-Store",
            [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
            [SESSION_ATTACHMENT_PREVIEW_HEADER]: SESSION_ATTACHMENT_PREVIEW_THUMBNAIL,
          },
        });
      }
      return new Response(PNG_BYTES, {
        status: 200,
        headers: {
          "content-type": "image/webp",
          etag: '"thumb-etag-1"',
          "cache-control": "private, No-Store",
          [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
          [SESSION_ATTACHMENT_PREVIEW_HEADER]: SESSION_ATTACHMENT_PREVIEW_THUMBNAIL,
          [SESSION_ATTACHMENT_META_HEADER]: encodeMetaHeader({
            attachmentId: ATTACHMENT_ID,
            mediaType: "image/webp",
            bytes: PNG_BYTES.byteLength,
            width: 333,
            height: 720,
            originalDimensions: { width: 1170, height: 2532 },
          }),
        },
      });
    });
    globalThis.fetch = modernFetch as unknown as typeof fetch;

    const { remotes } = createRemotes();
    const session = new Session(SESSION_ID, remotes);
    const thumb = await session.readAttachment(ATTACHMENT_ID, {
      imagePreview: "thumbnail",
      previewWidth: 768,
    });
    expect(thumb.ok).toBe(true);
    if (thumb.ok) {
      expect(thumb.value.isPreviewThumbnail).toBe(true);
      expect(thumb.value.noStore).toBe(true);
      expect(thumb.value.etag).toBe('"thumb-etag-1"');
      expect(thumb.value.attachment.width).toBe(333);
    }

    const notModified = await session.readAttachment(ATTACHMENT_ID, {
      imagePreview: "thumbnail",
      previewWidth: 768,
      ifNoneMatch: '"thumb-etag-1"',
    });
    expect(notModified.ok).toBe(true);
    if (notModified.ok) {
      expect(notModified.value.notModified).toBe(true);
      expect(notModified.value.noStore).toBe(true);
      expect(notModified.value.etag).toBe('"thumb-etag-1"');
    }

    // Legacy host rejects unknown query param `imagePreview` with HTTP 400 -> automatic fallback without preview params!
    const legacyUrls: string[] = [];
    const legacyFetch = vi.fn(async (input: string | URL | Request) => {
      const href = typeof input === "string" ? input : input.toString();
      legacyUrls.push(href);
      const url = new URL(href);
      if (url.searchParams.has("imagePreview")) {
        return new Response(
          JSON.stringify({
            error: {
              code: "session/attachment-invalid",
              message: "Unsupported query parameter: imagePreview",
              details: { reason: "INVALID_PARAMETERS" },
            },
          }),
          {
            status: 400,
            headers: {
              "content-type": "application/json",
              [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
            },
          },
        );
      }
      return new Response(PNG_BYTES, {
        status: 200,
        headers: {
          "content-type": "image/png",
          [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
          [SESSION_ATTACHMENT_META_HEADER]: encodeMetaHeader({
            attachmentId: ATTACHMENT_ID,
            mediaType: "image/png",
            bytes: PNG_BYTES.byteLength,
            width: 320,
            height: 240,
          }),
        },
      });
    });
    globalThis.fetch = legacyFetch as unknown as typeof fetch;

    const { remotes: legacyRemotes, attachment: legacyRpc } = createRemotes();
    const legacySession = new Session(SESSION_ID, legacyRemotes);
    const fallback1 = await legacySession.readAttachment(ATTACHMENT_ID, {
      imagePreview: "thumbnail",
      previewWidth: 768,
    });
    expect(fallback1.ok).toBe(true);
    if (fallback1.ok) {
      expect(fallback1.value.isPreviewThumbnail).toBeUndefined();
    }
    expect(legacyRpc).not.toHaveBeenCalled();
    expect(legacyUrls).toHaveLength(2);
    expect(new URL(legacyUrls[0]!).searchParams.get("imagePreview")).toBe("thumbnail");
    expect(new URL(legacyUrls[1]!).searchParams.has("imagePreview")).toBe(false);

    // Subsequent thumbnail request on the same legacy connection skips preview params immediately!
    const fallback2 = await legacySession.readAttachment(ATTACHMENT_ID, {
      imagePreview: "thumbnail",
      previewWidth: 768,
    });
    expect(fallback2.ok).toBe(true);
    expect(legacyUrls).toHaveLength(3);
    expect(new URL(legacyUrls[2]!).searchParams.has("imagePreview")).toBe(false);
  });
});
