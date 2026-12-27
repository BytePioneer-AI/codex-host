// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  PREVIEW_IMAGE_ACTIVATE_PATH,
  PREVIEW_IMAGE_INSECURE_CONTEXT_CODE,
  PREVIEW_IMAGE_RELEASE_PATH,
  PREVIEW_IMAGE_REGISTER_PATH,
} from "@codexhost/shared-contracts";
import { createHtmlImageRegistrar } from "../src/client/html/preview-image-client.ts";

const BASE = "http://127.0.0.1:4400/";
const PREVIEW_ID = "pv-0123456789abcdef";
const HANDLE_ID = "handle0123456789abcd";
const HANDLE_ID_2 = "handle0123456789abcd-2";
const PREVIEW_ID_2 = "pv-1123456789abcdef";
const TICKET = "ticket0123456789abcdefghijklm";
const TICKET_A = "ticket-a-0123456789abcdefghij";
const TICKET_B = "ticket-b-0123456789abcdefghij";
const TOKEN_KEY = "a".repeat(64);
const DATA = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]);

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface MockFetchOptions {
  registerBodies?: Array<Record<string, unknown>>;
  outsideStatus?: number;
}

function mockTransport(options: MockFetchOptions = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let registerIndex = 0;
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const pathname = new URL(url).pathname;
    if (pathname === PREVIEW_IMAGE_REGISTER_PATH) {
      const body = options.registerBodies?.[registerIndex] ?? {
        id: HANDLE_ID,
        ticket: TICKET,
        tokenKey: TOKEN_KEY,
      };
      registerIndex += 1;
      return jsonResponse(200, body);
    }
    if (pathname === PREVIEW_IMAGE_RELEASE_PATH) {
      return jsonResponse(200, { ok: true });
    }
    return new Response("image unavailable", {
      status: options.outsideStatus ?? 401,
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("preview image HTTP client", () => {
  it("registers, activates in sandbox, proves top-level non-delivery and releases", async () => {
    const { fetchImpl, calls } = mockTransport();
    const activations: Array<{ url: string; ticket: string }> = [];
    const probes: string[] = [];
    const client = createHtmlImageRegistrar(
      BASE,
      fetchImpl,
      async (url) => {
        probes.push(url);
        return true;
      },
      async (url, ticket) => {
        activations.push({ url, ticket });
        return true;
      },
    );
    const signal = new AbortController().signal;
    const result = await client.registerPreviewImage(PREVIEW_ID, "image/png", DATA, signal);
    const expectedUrl = new URL(`api/preview-images/${PREVIEW_ID}/${HANDLE_ID}`, BASE).href;
    expect(result).toEqual({ url: expectedUrl });
    expect(activations).toEqual([
      { url: new URL(PREVIEW_IMAGE_ACTIVATE_PATH, BASE).href, ticket: TICKET },
    ]);
    expect(probes).toEqual([expectedUrl]);
    const topLevelGets = calls.filter(
      (call) => call.url === expectedUrl && call.init.method === "GET",
    );
    expect(topLevelGets).toHaveLength(1);
    expect(topLevelGets[0]?.init).toMatchObject({ credentials: "include", cache: "no-store" });
    const registerCall = calls.find((call) => call.url.includes(PREVIEW_IMAGE_REGISTER_PATH));
    expect(registerCall?.init).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
    });

    client.releasePreviewImages(PREVIEW_ID);
    const release = calls.find((call) => call.url.includes(PREVIEW_IMAGE_RELEASE_PATH));
    expect(release?.init).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
    });
    expect(JSON.parse(String(release?.init.body))).toEqual({ previewId: PREVIEW_ID });
  });

  it("reuses an activated cookie token and reactivates when the cached cookie stops working", async () => {
    const { fetchImpl, calls } = mockTransport({
      registerBodies: [
        { id: HANDLE_ID, ticket: TICKET, tokenKey: TOKEN_KEY },
        { id: HANDLE_ID_2, ticket: "second-ticket-0123456789abcdef", tokenKey: TOKEN_KEY },
        { id: HANDLE_ID_2, ticket: "third-ticket-0123456789abcdefg", tokenKey: TOKEN_KEY },
      ],
    });
    let activateCalls = 0;
    let probeCalls = 0;
    const client = createHtmlImageRegistrar(
      BASE,
      fetchImpl,
      async () => {
        probeCalls += 1;
        // First image probe ok, cached-cookie probe for second image fails once, retry ok.
        return probeCalls !== 2;
      },
      async () => {
        activateCalls += 1;
        return true;
      },
    );
    const signal = new AbortController().signal;
    expect(await client.registerPreviewImage(PREVIEW_ID, "image/png", DATA, signal)).toMatchObject({
      url: expect.stringContaining(HANDLE_ID),
    });
    expect(await client.registerPreviewImage(PREVIEW_ID, "image/png", DATA, signal)).toMatchObject({
      url: expect.stringContaining(HANDLE_ID_2),
    });
    expect(activateCalls).toBe(2);
    // Top-level non-delivery GET runs once per fresh activation, not once per image.
    const topLevelGets = calls.filter((call) => call.init.method === "GET");
    expect(topLevelGets).toHaveLength(2);
  });

  it("fails closed as unavailable when Partitioned is ignored and top-level request sends cookie", async () => {
    // Simulate a browser that ignores Partitioned: cookie set by activation is unpartitioned, so a
    // non-sandboxed top-level GET also carries it and gets 200 instead of 401.
    const { fetchImpl } = mockTransport({ outsideStatus: 200 });
    let activateCalls = 0;
    const client = createHtmlImageRegistrar(
      BASE,
      fetchImpl,
      async () => true,
      async () => {
        activateCalls += 1;
        return true;
      },
    );
    const signal = new AbortController().signal;
    expect(await client.registerPreviewImage(PREVIEW_ID, "image/png", DATA, signal)).toEqual({
      failure: "unavailable",
    });
    expect(await client.registerPreviewImage(PREVIEW_ID, "image/png", DATA, signal)).toEqual({
      failure: "unavailable",
    });
    expect(activateCalls).toBe(2);
  });

  it("returns unavailable when sandbox activation or sandbox probe fails without caching token", async () => {
    const { fetchImpl } = mockTransport();
    let activateResult = false;
    const client = createHtmlImageRegistrar(
      BASE,
      fetchImpl,
      async () => false,
      async () => activateResult,
    );
    const signal = new AbortController().signal;
    expect(await client.registerPreviewImage(PREVIEW_ID, "image/png", DATA, signal)).toEqual({
      failure: "unavailable",
    });
    activateResult = true;
    expect(await client.registerPreviewImage(PREVIEW_ID, "image/png", DATA, signal)).toEqual({
      failure: "unavailable",
    });
  });

  it("propagates abort from sandbox activation instead of reporting unavailable", async () => {
    const { fetchImpl } = mockTransport();
    const controller = new AbortController();
    const client = createHtmlImageRegistrar(
      BASE,
      fetchImpl,
      async () => true,
      async (_url, _ticket, signal) => {
        controller.abort();
        signal.throwIfAborted();
        return false;
      },
    );
    await expect(
      client.registerPreviewImage(PREVIEW_ID, "image/png", DATA, controller.signal),
    ).rejects.toThrow();
  });

  it("maps insecure-context rejection explicitly without a cookie probe", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(409, {
        error: { code: PREVIEW_IMAGE_INSECURE_CONTEXT_CODE, message: "HTTPS or loopback required" },
      }),
    ) as unknown as typeof fetch;
    const activateTicket = vi.fn(async () => true);
    const client = createHtmlImageRegistrar(BASE, fetchImpl, async () => true, activateTicket);
    const result = await client.registerPreviewImage(
      PREVIEW_ID,
      "image/png",
      DATA,
      new AbortController().signal,
    );
    expect(result).toEqual({ failure: "insecure-context" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(activateTicket).not.toHaveBeenCalled();
  });

  it("separates per-image rejection from systemic failure and validates handle ids", async () => {
    let nextResponse: Response = jsonResponse(413, {
      error: { code: "preview-image/too-large", message: "too large" },
    });
    const fetchImpl = vi.fn(async () => nextResponse) as unknown as typeof fetch;
    const client = createHtmlImageRegistrar(
      BASE,
      fetchImpl,
      async () => true,
      async () => true,
    );
    const signal = new AbortController().signal;
    expect(await client.registerPreviewImage(PREVIEW_ID, "image/png", DATA, signal)).toEqual({
      failure: "image",
    });

    nextResponse = jsonResponse(500, { error: { code: "x", message: "boom" } });
    expect(await client.registerPreviewImage(PREVIEW_ID, "image/png", DATA, signal)).toEqual({
      failure: "unavailable",
    });

    nextResponse = jsonResponse(200, { id: "bad" });
    expect(await client.registerPreviewImage(PREVIEW_ID, "image/png", DATA, signal)).toEqual({
      failure: "unavailable",
    });
  });

  it("keeps concurrent previews independent when one preview is cancelled and released", async () => {
    const { fetchImpl: baseFetch, calls } = mockTransport({
      registerBodies: [
        { id: HANDLE_ID, ticket: TICKET_A, tokenKey: TOKEN_KEY },
        { id: HANDLE_ID_2, ticket: TICKET_B, tokenKey: TOKEN_KEY },
      ],
    });
    let releasedA = false;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(input)).pathname === PREVIEW_IMAGE_RELEASE_PATH) {
        releasedA = true;
      }
      return baseFetch(input, init);
    }) as typeof fetch;

    const redeemed = new Set<string>();
    const activatedTickets: string[] = [];
    let cookieSet = false;
    let bothActivating!: () => void;
    const concurrent = new Promise<void>((resolve) => {
      bothActivating = resolve;
    });

    const client = createHtmlImageRegistrar(
      BASE,
      fetchImpl,
      async (url) => {
        const handleId = new URL(url).pathname.split("/").pop();
        return cookieSet && !(releasedA && handleId === HANDLE_ID);
      },
      async (_url, ticket, signal) => {
        activatedTickets.push(ticket);
        if (activatedTickets.length === 2) {
          bothActivating();
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        signal.throwIfAborted();
        if ((ticket === TICKET_A && releasedA) || redeemed.has(ticket)) {
          return false;
        }
        redeemed.add(ticket);
        cookieSet = true;
        return true;
      },
    );

    const controllerA = new AbortController();
    const previewA = client.registerPreviewImage(PREVIEW_ID, "image/png", DATA, controllerA.signal);
    // B starts concurrently and is already inside its own activation before A aborts/releases.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const previewB = client.registerPreviewImage(
      PREVIEW_ID_2,
      "image/png",
      DATA,
      new AbortController().signal,
    );
    await concurrent;

    client.releasePreviewImages(PREVIEW_ID);
    controllerA.abort(new Error("preview A closed"));

    await expect(previewA).rejects.toThrow("preview A closed");
    expect(await previewB).toEqual({
      url: new URL(`api/preview-images/${PREVIEW_ID_2}/${HANDLE_ID_2}`, BASE).href,
    });
    expect(activatedTickets).toEqual([TICKET_A, TICKET_B]);
    expect(calls.filter((call) => call.url.includes(PREVIEW_IMAGE_RELEASE_PATH))).toHaveLength(1);
    expect(
      JSON.parse(
        String(calls.find((call) => call.url.includes(PREVIEW_IMAGE_RELEASE_PATH))?.init.body),
      ),
    ).toEqual({ previewId: PREVIEW_ID });
  });
});
