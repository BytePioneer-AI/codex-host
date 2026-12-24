import type { AttachmentIdType, ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SESSION_ATTACHMENT_ENDPOINT_HEADER,
  SESSION_ATTACHMENT_ENDPOINT_VALUE,
  SESSION_ATTACHMENT_META_HEADER,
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
});
