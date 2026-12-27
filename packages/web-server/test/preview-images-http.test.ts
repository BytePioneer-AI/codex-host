/** Host preview-image handles: cookie-bound reads, strict headers, validation and lifecycle. */
import assert from "node:assert/strict";
import {
  request as httpRequest,
  createServer,
  type ClientRequest,
  type IncomingMessage,
} from "node:http";
import { resolve } from "node:path";
import { it } from "node:test";
import { startServer } from "./support/server.ts";
import { PNG } from "./support/image.ts";
import { PreviewImages } from "../src/preview-images.ts";
import { PreviewImageHttp } from "../src/preview-image-http.ts";
import type { AccessAuth } from "../src/auth.ts";
import type { RequestTrust } from "../src/request-trust.ts";
import {
  PREVIEW_IMAGE_ACTIVATE_PATH,
  PREVIEW_IMAGE_COOKIE_NAME,
  PREVIEW_IMAGE_COOKIE_PATH,
  PREVIEW_IMAGE_MAX_PREVIEWS_PER_CREDENTIAL,
  PREVIEW_IMAGE_RELEASE_PATH,
  PREVIEW_IMAGE_REGISTER_PATH,
  PREVIEW_IMAGE_TOO_MANY_PREVIEWS_CODE,
} from "@codexhost/shared-contracts";

const PNG_BYTES = Buffer.from(PNG, "base64");
const VALID_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>',
);
const PREVIEW_ID = "pv-0123456789abcdef";

it("isolates preview cookies for separate servers on the same hostname", async (t) => {
  const firstBase = await start(t);
  const secondBase = await start(t);
  const first = await registerHandle(firstBase, "first-server-preview-1234");
  const second = await registerHandle(secondBase, "second-server-preview-123");
  assert.notEqual(first.cookiePair.split("=")[0], second.cookiePair.split("=")[0]);
  const cookie = `${first.cookiePair}; ${second.cookiePair}`;
  for (const [base, preview, handle] of [
    [firstBase, "first-server-preview-1234", first.id],
    [secondBase, "second-server-preview-123", second.id],
  ] as const) {
    const response = await fetch(new URL(`/api/preview-images/${preview}/${handle}`, base), {
      headers: { cookie },
    });
    assert.equal(response.status, 200);
  }
});

it("keeps previews for different credentials available in one browser", async (t) => {
  const base = await start(t);
  const tokenResponse = await fetch(new URL("/api/codexhost/accessTokenGet", base), {
    method: "POST",
    headers: { ...bearer(base), origin: base.origin, "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: "get",
      method: "codexhost/accessTokenGet",
      payload: { args: {} },
    }),
  });
  const tokenBody = (await tokenResponse.json()) as { result: { value: { secret: string } } };
  const first = await registerHandle(base, "pv-local-01234567890");
  const remote = await register(base, "pv-remote-0123456789", PNG_BYTES, "image/png", {
    authorization: `Bearer ${tokenBody.result.value.secret}`,
    cookie: first.cookiePair,
  });
  assert.equal(remote.status, 200);
  assert.deepEqual(previewSetCookies(remote), []);
  const remoteBody = (await remote.json()) as { id: string; ticket: string };
  const remoteActivate = await activate(base, remoteBody.ticket);
  assert.equal(remoteActivate.status, 204);
  const secondCookie = previewCookie(remoteActivate).split(";")[0]!;
  const second = remoteBody;
  assert.notEqual(first.cookiePair.split("=")[0], secondCookie.split("=")[0]);
  const cookie = `${first.cookiePair}; ${secondCookie}`;
  const firstUrl = new URL(`/api/preview-images/pv-local-01234567890/${first.id}`, base);
  const secondUrl = new URL(`/api/preview-images/pv-remote-0123456789/${second.id}`, base);
  assert.equal((await fetch(firstUrl, { headers: { cookie } })).status, 200);
  assert.equal((await fetch(secondUrl, { headers: { cookie } })).status, 200);
});

async function start(
  t: Parameters<typeof startServer>[0],
  authenticated = true,
  extraArgs: string[] = [],
): Promise<URL> {
  const url = await startServer(
    t,
    resolve(import.meta.dirname, ".."),
    ["--import", "tsx", "src/main.ts"],
    extraArgs,
    { authenticated },
  );
  return new URL(url);
}

function bearer(url: URL): Record<string, string> {
  const token = url.searchParams.get("token");
  return token === null ? {} : { authorization: `Bearer ${token}` };
}

async function register(
  base: URL,
  previewId: string,
  body: Uint8Array,
  mediaType: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(
    new URL(`${PREVIEW_IMAGE_REGISTER_PATH}?previewId=${encodeURIComponent(previewId)}`, base),
    {
      method: "POST",
      headers: { ...bearer(base), "content-type": mediaType, ...headers },
      body,
    },
  );
}

function previewSetCookies(response: Response): string[] {
  return (response.headers.getSetCookie?.() ?? []).filter((value) =>
    value.startsWith(`${PREVIEW_IMAGE_COOKIE_NAME}_`),
  );
}

function previewCookie(response: Response): string {
  const cookie = previewSetCookies(response)[0];
  assert.ok(cookie, `missing preview cookie in ${JSON.stringify(response.headers.getSetCookie())}`);
  return cookie;
}

async function activate(
  base: URL,
  ticket: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(new URL(PREVIEW_IMAGE_ACTIVATE_PATH, base), {
    method: "POST",
    headers: { "content-type": "text/plain;charset=UTF-8", ...headers },
    body: ticket,
  });
}

interface RegisteredHandle {
  readonly id: string;
  readonly ticket: string;
  readonly tokenKey: string;
  readonly cookie: string;
  readonly cookiePair: string;
  readonly setCookie: string[];
  readonly registerSetCookie: string[];
}

async function registerHandle(
  base: URL,
  previewId: string,
  body: Uint8Array = PNG_BYTES,
  cookieHeader?: string,
  mediaType = "image/png",
): Promise<RegisteredHandle> {
  const response = await register(base, previewId, body, mediaType, {
    ...(cookieHeader === undefined ? {} : { cookie: cookieHeader }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(previewSetCookies(response), [], "register must never set the preview cookie");
  const parsed = (await response.json()) as { id: string; ticket: string; tokenKey: string };
  const activated = await activate(base, parsed.ticket);
  assert.equal(activated.status, 204);
  const setCookie = previewSetCookies(activated);
  const cookie = previewCookie(activated);
  return {
    id: parsed.id,
    ticket: parsed.ticket,
    tokenKey: parsed.tokenKey,
    cookie,
    cookiePair: cookie.split(";")[0]!,
    setCookie,
    registerSetCookie: response.headers.getSetCookie?.() ?? [],
  };
}

function rawRegister(base: URL, host: string): Promise<number> {
  return new Promise((done, fail) => {
    const request = httpRequest(
      new URL(`${PREVIEW_IMAGE_REGISTER_PATH}?previewId=` + PREVIEW_ID, base),
      {
        method: "POST",
        headers: {
          ...bearer(base),
          host,
          "content-type": "image/png",
          "content-length": String(PNG_BYTES.length),
        },
        agent: false,
      },
      (response) => {
        response.resume();
        response.on("end", () => done(response.statusCode ?? 0));
      },
    );
    request.on("error", fail);
    request.end(PNG_BYTES);
  });
}

it("serves preview images only with a path-scoped preview cookie and strict no-CORS headers", async (t) => {
  const base = await start(t);
  const previewId = PREVIEW_ID;
  const { id, cookie, cookiePair: pair } = await registerHandle(base, previewId);
  assert.match(cookie, /;\s*Path=\/api\/preview-images\/(?:;|$)/u);
  assert.match(cookie, /;\s*HttpOnly(?:;|$)/u);
  assert.match(cookie, /;\s*SameSite=None(?:;|$)/u);
  assert.match(cookie, /;\s*Secure(?:;|$)/u);
  assert.match(cookie, /Max-Age=86400/u);
  assert.match(cookie, /;\s*Partitioned(?:;|$)/u);
  const cookieHeader = pair;
  const imageUrl = new URL(`/api/preview-images/${previewId}/${id}`, base);

  // The opaque handle ID is not a credential.
  const anonymous = await fetch(imageUrl);
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("cache-control"), "private, no-store");
  assert.equal(anonymous.headers.get("x-content-type-options"), "nosniff");
  assert.equal(anonymous.headers.get("access-control-allow-origin"), null);
  assert.equal(anonymous.headers.get("access-control-allow-credentials"), null);
  assert.equal((await fetch(imageUrl, { headers: bearer(base) })).status, 401);

  // The main Web session cookie is Lax and is not accepted by the preview endpoint.
  const login = await fetch(new URL("/api/auth/login", base), {
    method: "POST",
    headers: { "content-type": "application/json", origin: base.origin },
    body: JSON.stringify({ token: base.searchParams.get("token") }),
  });
  assert.equal(login.status, 200);
  const mainCookie = (login.headers.getSetCookie?.() ?? [])[0]?.split(";")[0];
  assert.ok(mainCookie);
  assert.equal((await fetch(imageUrl, { headers: { cookie: mainCookie } })).status, 401);

  const wrongCookie = await fetch(imageUrl, {
    headers: { cookie: `${pair.split("=")[0]}=wrong` },
  });
  assert.equal(wrongCookie.status, 401);

  const image = await fetch(imageUrl, { headers: { cookie: cookieHeader } });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal(image.headers.get("cache-control"), "private, no-store");
  assert.equal(image.headers.get("x-content-type-options"), "nosniff");
  assert.equal(image.headers.get("cross-origin-resource-policy"), "cross-origin");
  assert.equal(image.headers.get("referrer-policy"), "no-referrer");
  assert.equal(image.headers.get("access-control-allow-origin"), null);
  assert.equal(image.headers.get("access-control-allow-credentials"), null);
  const csp = image.headers.get("content-security-policy") ?? "";
  assert.match(csp, /sandbox/u);
  assert.match(csp, /default-src 'none'/u);
  assert.match(csp, /script-src 'none'/u);
  assert.match(csp, /frame-ancestors 'none'/u);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), PNG_BYTES);

  const head = await fetch(imageUrl, { method: "HEAD", headers: { cookie: cookieHeader } });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "image/png");
  assert.equal(Number(head.headers.get("content-length")), PNG_BYTES.length);
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  const wrongHandle = await fetch(
    new URL(`/api/preview-images/${previewId}/unknown-handle-id`, base),
    { headers: { cookie: cookieHeader } },
  );
  assert.equal(wrongHandle.status, 404);
  assert.equal(wrongHandle.headers.get("cache-control"), "private, no-store");

  const otherPreview = "pv-fedcba9876543210";
  assert.equal(
    (await fetch(new URL(`/api/preview-images/${otherPreview}/${id}`, base))).status,
    401,
  );

  const release = await fetch(new URL(PREVIEW_IMAGE_RELEASE_PATH, base), {
    method: "POST",
    headers: { ...bearer(base), "content-type": "application/json" },
    body: JSON.stringify({ previewId }),
  });
  assert.equal(release.status, 200);
  // A late release response must not clear the cookie set by a newer preview.
  assert.equal(
    (release.headers.getSetCookie?.() ?? []).some((value) =>
      value.startsWith(`${PREVIEW_IMAGE_COOKIE_NAME}_`),
    ),
    false,
  );
  assert.equal((await fetch(imageUrl, { headers: { cookie: cookieHeader } })).status, 401);
  assert.equal((await fetch(new URL(PREVIEW_IMAGE_REGISTER_PATH, base))).status, 405);
});

it("validates preview image registration, type, caps and origin", async (t) => {
  const base = await start(t);

  const unauthenticated = await fetch(
    new URL(`${PREVIEW_IMAGE_REGISTER_PATH}?previewId=${PREVIEW_ID}`, base),
    { method: "POST", headers: { "content-type": "image/png" }, body: PNG_BYTES },
  );
  assert.equal(unauthenticated.status, 401);

  const crossOrigin = await register(base, PREVIEW_ID, PNG_BYTES, "image/png", {
    origin: "https://evil.example",
  });
  assert.equal(crossOrigin.status, 403);
  const nullOrigin = await register(base, PREVIEW_ID, PNG_BYTES, "image/png", {
    origin: "null",
  });
  assert.equal(nullOrigin.status, 403);
  assert.equal((await register(base, "bad id", PNG_BYTES, "image/png")).status, 400);
  assert.equal(
    (await register(base, PREVIEW_ID, Buffer.from("not an image"), "image/png")).status,
    400,
  );
  assert.equal(
    (await register(base, PREVIEW_ID, Buffer.from("<html></html>"), "image/svg+xml")).status,
    400,
  );
  assert.equal(
    (
      await register(
        base,
        PREVIEW_ID,
        Buffer.from(
          '<!DOCTYPE svg [<!ENTITY x "hello">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>',
        ),
        "image/svg+xml",
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await register(
        base,
        PREVIEW_ID,
        Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><script>alert(1)</script></svg>',
        ),
        "image/svg+xml",
      )
    ).status,
    400,
  );

  const svgHandle = await registerHandle(base, PREVIEW_ID, VALID_SVG, undefined, "image/svg+xml");
  const served = await fetch(new URL(`/api/preview-images/${PREVIEW_ID}/${svgHandle.id}`, base), {
    headers: { cookie: svgHandle.cookiePair },
  });
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("content-type"), "image/svg+xml");
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), VALID_SVG);

  const oversized = await register(
    base,
    PREVIEW_ID,
    new Uint8Array(4 * 1024 * 1024 + 1),
    "image/png",
  );
  assert.equal(oversized.status, 413);

  const capPreview = "pv-count-0123456789";
  let capCookie: string | undefined;
  for (let index = 0; index < 64; index += 1) {
    const handle = await registerHandle(base, capPreview, PNG_BYTES, capCookie);
    capCookie ??= handle.cookiePair;
  }
  const overCount = await register(base, capPreview, PNG_BYTES, "image/png", {
    cookie: capCookie!,
  });
  assert.equal(overCount.status, 413);
});

it("requires a preview cookie even when authentication is disabled", async (t) => {
  const base = await start(t, false);
  const previewId = "pv-noauth-0123456789";
  assert.equal(await rawRegister(base, `192.0.2.10:${base.port}`), 409);
  assert.equal(await rawRegister(base, `192.168.1.50:${base.port}`), 409);
  assert.equal(await rawRegister(base, `localhost:${base.port}`), 200);
  const { id, cookiePair: cookie } = await registerHandle(base, previewId);
  const imageUrl = new URL(`/api/preview-images/${previewId}/${id}`, base);
  assert.equal((await fetch(imageUrl)).status, 401);
  const image = await fetch(imageUrl, { headers: { cookie } });
  assert.equal(image.status, 200);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), PNG_BYTES);
});

it("revokes preview handles on logout and token regeneration", async (t) => {
  const base = await start(t);
  const token = base.searchParams.get("token");
  assert.ok(token);
  const login = await fetch(new URL("/api/auth/login", base), {
    method: "POST",
    headers: { "content-type": "application/json", origin: base.origin },
    body: JSON.stringify({ token }),
  });
  assert.equal(login.status, 200);
  const mainCookie = (login.headers.getSetCookie?.() ?? [])[0]?.split(";")[0];
  assert.ok(mainCookie);

  const first = await registerHandle(base, "pv-logout-0123456789");
  const imageUrl = new URL(`/api/preview-images/pv-logout-0123456789/${first.id}`, base);
  const previewCookieHeader = first.cookie.split(";")[0]!;
  assert.equal((await fetch(imageUrl, { headers: { cookie: previewCookieHeader } })).status, 200);
  const pendingLogoutTicket = (await (
    await register(base, "pv-pending-logout-01", PNG_BYTES, "image/png")
  ).json()) as { ticket: string };

  const logout = await fetch(new URL("/api/auth/logout", base), {
    method: "POST",
    headers: { cookie: mainCookie, origin: base.origin },
  });
  assert.equal(logout.status, 200);
  const cleared = logout.headers.getSetCookie?.() ?? [];
  assert.ok(
    cleared.some(
      (value) =>
        value.startsWith(`${PREVIEW_IMAGE_COOKIE_NAME}_`) &&
        value.includes("=;") &&
        value.includes(`Path=${PREVIEW_IMAGE_COOKIE_PATH}`) &&
        value.includes("Max-Age=0") &&
        value.includes("Partitioned"),
    ),
  );
  const mainClearIndex = cleared.findIndex(
    (value) => value.includes("Max-Age=0") && !value.startsWith(`${PREVIEW_IMAGE_COOKIE_NAME}_`),
  );
  const previewClearIndex = cleared.findIndex((value) =>
    value.startsWith(`${PREVIEW_IMAGE_COOKIE_NAME}_`),
  );
  assert.ok(mainClearIndex >= 0 && mainClearIndex < previewClearIndex, "main logout cookie order");
  assert.equal((await fetch(imageUrl, { headers: { cookie: previewCookieHeader } })).status, 401);
  assert.equal((await activate(base, pendingLogoutTicket.ticket)).status, 401);

  const remoteToken = await fetch(new URL("/api/codexhost/accessTokenGet", base), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: base.origin,
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      type: "client-request",
      rpcId: "get",
      method: "codexhost/accessTokenGet",
      payload: { args: {} },
    }),
  });
  const { result: tokenResult } = (await remoteToken.json()) as {
    result: { ok?: boolean; value: { secret: string } };
  };
  assert.equal(tokenResult.ok, true);
  const remoteSecret = tokenResult.value.secret;
  const remoteRegister = await fetch(
    new URL(`${PREVIEW_IMAGE_REGISTER_PATH}?previewId=pv-revoke-0123456789`, base),
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${remoteSecret}`,
        "content-type": "image/png",
      },
      body: PNG_BYTES,
    },
  );
  assert.equal(remoteRegister.status, 200);
  const remoteRegistered = (await remoteRegister.json()) as { id: string; ticket: string };
  const secondId = remoteRegistered.id;
  const secondActivate = await activate(base, remoteRegistered.ticket);
  const secondCookie = previewCookie(secondActivate).split(";")[0]!;
  const pendingRevokeTicket = (await (
    await register(base, "pv-pending-revoke-01", PNG_BYTES, "image/png", {
      authorization: `Bearer ${remoteSecret}`,
    })
  ).json()) as { ticket: string };
  const secondUrl = new URL(`/api/preview-images/pv-revoke-0123456789/${secondId}`, base);
  assert.equal((await fetch(secondUrl, { headers: { cookie: secondCookie } })).status, 200);
  const regenerate = await fetch(new URL("/api/codexhost/accessTokenRegenerate", base), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: base.origin,
      authorization: `Bearer ${remoteSecret}`,
    },
    body: JSON.stringify({
      type: "client-request",
      rpcId: "revoke",
      method: "codexhost/accessTokenRegenerate",
      payload: { args: {} },
    }),
  });
  assert.equal(regenerate.status, 200);
  assert.equal(((await regenerate.json()) as { result?: { ok?: boolean } }).result?.ok, true);
  assert.equal((await fetch(secondUrl, { headers: { cookie: secondCookie } })).status, 401);
  assert.equal((await activate(base, pendingRevokeTicket.ticket)).status, 401);
});

for (const action of ["logout", "release"] as const) {
  it(`rejects an image registration still uploading after ${action}`, async (t) => {
    const base = await start(t);
    const login = await fetch(new URL("/api/auth/login", base), {
      method: "POST",
      headers: { "content-type": "application/json", origin: base.origin },
      body: JSON.stringify({ token: base.searchParams.get("token") }),
    });
    const mainCookie = (login.headers.getSetCookie?.() ?? [])[0]?.split(";")[0];
    assert.ok(mainCookie);
    const request = httpRequest(
      new URL(`${PREVIEW_IMAGE_REGISTER_PATH}?previewId=pv-upload-logout-0123456`, base),
      {
        method: "POST",
        headers: {
          cookie: mainCookie,
          origin: base.origin,
          "content-type": "image/png",
          "content-length": String(PNG_BYTES.length),
          expect: "100-continue",
        },
      },
    );
    const response = new Promise<number>((resolve, reject) => {
      request.on("response", (incoming) => {
        incoming.resume();
        incoming.on("end", () => resolve(incoming.statusCode ?? 0));
      });
      request.on("error", reject);
    });
    const ready = new Promise<void>((resolve) => request.once("continue", resolve));
    request.flushHeaders();
    await ready;
    request.write(PNG_BYTES.subarray(0, 8));
    const cancellation = await fetch(
      new URL(action === "logout" ? "/api/auth/logout" : PREVIEW_IMAGE_RELEASE_PATH, base),
      {
        method: "POST",
        headers: { cookie: mainCookie, origin: base.origin, "content-type": "application/json" },
        ...(action === "release"
          ? { body: JSON.stringify({ previewId: "pv-upload-logout-0123456" }) }
          : {}),
      },
    );
    assert.equal(cancellation.status, 200);
    request.end(PNG_BYTES.subarray(8));
    assert.equal(await response, 401);
  });
}

it("does not leave an orphan session when global memory rejects a new preview", () => {
  const images = new PreviewImages(Date.now, 16);
  assert.throws(() =>
    images.register({
      previewId: "pv-orphan-0123456789",
      credential: "first-credential",
      mediaType: "image/png",
      bytes: PNG_BYTES,
    }),
  );
  assert.equal(images.release("pv-orphan-0123456789", "second-credential"), undefined);
  images.close();
});

it("enforces the global byte cap when adding handles to an existing preview", () => {
  const images = new PreviewImages(Date.now, PNG_BYTES.length * 2);
  const previewId = "pv-global-0123456789";
  const add = () =>
    images.register({
      previewId,
      credential: "local",
      mediaType: "image/png",
      bytes: PNG_BYTES,
    });
  add();
  add();
  assert.throws(add, /memory limit reached/u);
  images.close();
});

it("preserves the upgraded main auth Set-Cookie when registering a preview image", async (t) => {
  const base = await start(t);
  const token = base.searchParams.get("token");
  assert.ok(token);
  const previewId = "pv-upgrade-0123456789";
  const response = await register(base, previewId, PNG_BYTES, "image/png", {
    authorization: "",
    cookie: `codexhost_token=${encodeURIComponent(token)}`,
    origin: base.origin,
  });
  assert.equal(response.status, 200);
  const cookies = response.headers.getSetCookie?.() ?? [];
  assert.ok(
    cookies.some((value) => /^codexhost_token_[a-f0-9]{12}=/u.test(value)),
    `missing main cookie upgrade in ${JSON.stringify(cookies)}`,
  );
  assert.equal(
    cookies.some((value) => value.startsWith(`${PREVIEW_IMAGE_COOKIE_NAME}_`)),
    false,
  );
});

it("shares one cookie across previews and releases each preview independently", async (t) => {
  const base = await start(t);
  const count = PREVIEW_IMAGE_MAX_PREVIEWS_PER_CREDENTIAL;
  let cookiePair: string | undefined;
  const handles: Array<{ previewId: string; url: URL }> = [];

  for (let index = 0; index < count; index += 1) {
    const previewId = `pv-shared-${String(index).padStart(6, "0")}`;
    const handle = await registerHandle(base, previewId, PNG_BYTES, cookiePair);
    assert.match(handle.cookie, /HttpOnly/u);
    assert.match(handle.cookie, /Partitioned/u);
    cookiePair ??= handle.cookiePair;
    assert.equal(handle.cookiePair, cookiePair);
    handles.push({
      previewId,
      url: new URL(`/api/preview-images/${previewId}/${handle.id}`, base),
    });
  }

  for (const handle of handles) {
    assert.equal((await fetch(handle.url, { headers: { cookie: cookiePair! } })).status, 200);
  }

  const overCap = await register(base, "pv-over-cap-012345", PNG_BYTES, "image/png", {
    cookie: cookiePair!,
  });
  assert.equal(overCap.status, 429);
  assert.equal(
    ((await overCap.json()) as { error: { code: string } }).error.code,
    PREVIEW_IMAGE_TOO_MANY_PREVIEWS_CODE,
  );
  for (const handle of handles) {
    assert.equal(
      (await fetch(handle.url, { headers: { cookie: cookiePair! } })).status,
      200,
      "existing previews are not evicted by the cap",
    );
  }

  const firstRelease = await fetch(new URL(PREVIEW_IMAGE_RELEASE_PATH, base), {
    method: "POST",
    headers: { ...bearer(base), cookie: cookiePair!, "content-type": "application/json" },
    body: JSON.stringify({ previewId: handles[0]!.previewId }),
  });
  assert.equal(firstRelease.status, 200);
  assert.equal(
    (firstRelease.headers.getSetCookie?.() ?? []).some((value) =>
      value.startsWith(`${PREVIEW_IMAGE_COOKIE_NAME}_`),
    ),
    false,
    "releasing one preview does not clear the shared cookie still used by others",
  );
  assert.equal((await fetch(handles[0]!.url, { headers: { cookie: cookiePair! } })).status, 401);
  assert.equal((await fetch(handles[1]!.url, { headers: { cookie: cookiePair! } })).status, 200);
});

it("keeps the cookie stable across releasing the last preview and opening another", async (t) => {
  const base = await start(t);
  const first = await registerHandle(base, "pv-before-0123456789");
  const release = await fetch(new URL(PREVIEW_IMAGE_RELEASE_PATH, base), {
    method: "POST",
    headers: { ...bearer(base), "content-type": "application/json" },
    body: JSON.stringify({ previewId: "pv-before-0123456789" }),
  });
  assert.equal(release.status, 200);
  const second = await registerHandle(base, "pv-after-01234567890");
  assert.equal(second.cookiePair, first.cookiePair);
});

it("invalidates all handles when the server restarts and rotates stale cookies on next register", async (t) => {
  const token = "restart-test-token-0123456789abcdef";
  const firstBase = await start(t, true, ["--token", token]);
  const stale = await registerHandle(firstBase, "pv-restart-012345");
  const staleUrl = new URL(`/api/preview-images/pv-restart-012345/${stale.id}`, firstBase);
  assert.equal((await fetch(staleUrl, { headers: { cookie: stale.cookiePair } })).status, 200);

  const restartedBase = await start(t, true, ["--token", token]);
  const restartedUrl = new URL(`/api/preview-images/pv-restart-012345/${stale.id}`, restartedBase);
  assert.equal((await fetch(restartedUrl, { headers: { cookie: stale.cookiePair } })).status, 401);

  const fresh = await registerHandle(
    restartedBase,
    "pv-restart-fresh-01",
    PNG_BYTES,
    stale.cookiePair,
  );
  assert.notEqual(fresh.cookiePair, stale.cookiePair);
  const freshUrl = new URL(`/api/preview-images/pv-restart-fresh-01/${fresh.id}`, restartedBase);
  assert.equal((await fetch(freshUrl, { headers: { cookie: fresh.cookiePair } })).status, 200);
  assert.equal((await fetch(freshUrl, { headers: { cookie: stale.cookiePair } })).status, 401);
});

it("converges parallel cookieless registrations onto one browser cookie token", async (t) => {
  const base = await start(t, true);
  const previewIds = Array.from(
    { length: 12 },
    (_, index) => `pv-parallel-${String(index).padStart(4, "0")}`,
  );
  const responses = await Promise.all(
    previewIds.map((previewId) => register(base, previewId, PNG_BYTES, "image/png")),
  );
  const bodies: Array<{ id: string; ticket: string; tokenKey: string }> = [];
  const tokenKeys = new Set<string>();
  const tickets = new Set<string>();
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.deepEqual(previewSetCookies(response), []);
    const body = (await response.json()) as { id: string; ticket: string; tokenKey: string };
    bodies.push(body);
    tokenKeys.add(body.tokenKey);
    tickets.add(body.ticket);
  }
  assert.equal(tokenKeys.size, 1, "parallel registrations share one canonical cookie token");
  assert.equal(tickets.size, 12, "each registration issues its own one-time ticket");

  const activated = await Promise.all(bodies.map((body) => activate(base, body.ticket)));
  const cookiePairs = new Set<string>();
  for (const response of activated) {
    assert.equal(response.status, 204);
    cookiePairs.add(previewCookie(response).split(";")[0]!);
  }
  assert.equal(cookiePairs.size, 1, "parallel activations must all issue the same cookie value");
  const onlyCookie = [...cookiePairs][0]!;
  for (let index = 0; index < bodies.length; index += 1) {
    const previewId = previewIds[index]!;
    const url = new URL(`/api/preview-images/${previewId}/${bodies[index]!.id}`, base);
    assert.equal((await fetch(url, { headers: { cookie: onlyCookie } })).status, 200);
  }
});

it("sets a partitioned cookie only by single-use ticket activation, never on register or GET", async (t) => {
  const base = await start(t);
  const previewId = "pv-activate-01234567";
  const registered = await register(base, previewId, PNG_BYTES, "image/png");
  assert.equal(registered.status, 200);
  assert.deepEqual(previewSetCookies(registered), []);
  const { id, ticket } = (await registered.json()) as { id: string; ticket: string };
  assert.match(ticket, /^[A-Za-z0-9_-]{32,64}$/u);
  assert.equal(ticket.includes(id), false);

  const imageUrl = new URL(`/api/preview-images/${previewId}/${id}`, base);
  assert.equal(imageUrl.search.includes(ticket), false);
  assert.equal((await fetch(imageUrl)).status, 401);
  assert.equal((await fetch(new URL(PREVIEW_IMAGE_ACTIVATE_PATH, base))).status, 405);

  // Activation comes from an opaque sandbox (Origin: null); ticket, not Origin, is the capability.
  const activated = await activate(base, ticket, { origin: "null", cookie: "" });
  assert.equal(activated.status, 204);
  assert.equal(await activated.text(), "");
  const cookie = previewCookie(activated);
  assert.match(cookie, /;\s*Partitioned(?:;|$)/u);
  assert.match(cookie, /;\s*HttpOnly(?:;|$)/u);
  assert.match(cookie, /;\s*SameSite=None(?:;|$)/u);
  assert.match(cookie, /;\s*Secure(?:;|$)/u);
  assert.equal(activated.headers.get("access-control-allow-origin"), null);
  assert.equal(activated.headers.get("access-control-allow-credentials"), null);
  assert.equal(activated.headers.get("cache-control"), "no-store");
  assert.equal((await fetch(imageUrl, { headers: { cookie: cookie.split(";")[0]! } })).status, 200);

  // Single use: replay and concurrent double redemption cannot set the cookie again.
  const replay = await activate(base, ticket, { origin: "null" });
  assert.equal(replay.status, 401);
  assert.deepEqual(previewSetCookies(replay), []);

  const second = await register(base, previewId, PNG_BYTES, "image/png").then(
    (r) => r.json() as Promise<{ ticket: string }>,
  );
  const race = await Promise.all([activate(base, second.ticket), activate(base, second.ticket)]);
  assert.deepEqual(race.map((r) => r.status).sort(), [204, 401]);
  for (const response of race) {
    if (response.status !== 204) {
      assert.deepEqual(previewSetCookies(response), []);
    }
  }

  // Cross-site content types and random tickets are refused without cookies.
  const formBody = await register(base, previewId, PNG_BYTES, "image/png").then(
    (r) => r.json() as Promise<{ ticket: string }>,
  );
  const formPost = await activate(base, `ticket=${formBody.ticket}`, {
    "content-type": "application/x-www-form-urlencoded",
    origin: "https://evil.example",
  });
  assert.ok(formPost.status >= 400 && formPost.status < 500);
  assert.deepEqual(previewSetCookies(formPost), []);
  assert.equal((await activate(base, "random-ticket-0123456789abcdef")).status, 401);
});

it("binds activation tickets to preview release and ticket TTL", async (t) => {
  const base = await start(t);
  const previewA = "pv-ticket-life-a001";
  const previewB = "pv-ticket-life-b001";
  const first = await registerHandle(base, previewA);
  const regA = await register(base, previewA, PNG_BYTES, "image/png");
  const { ticket: ticketA } = (await regA.json()) as { ticket: string };
  const regB = await register(base, previewB, PNG_BYTES, "image/png");
  const { id: idB, ticket: ticketB } = (await regB.json()) as { id: string; ticket: string };

  const release = await fetch(new URL(PREVIEW_IMAGE_RELEASE_PATH, base), {
    method: "POST",
    headers: { ...bearer(base), "content-type": "application/json" },
    body: JSON.stringify({ previewId: previewA }),
  });
  assert.equal(release.status, 200);
  assert.equal((await activate(base, ticketA)).status, 401);
  const sibling = await activate(base, ticketB);
  assert.equal(sibling.status, 204);
  const siblingCookie = previewCookie(sibling).split(";")[0]!;
  assert.equal(
    (
      await fetch(new URL(`/api/preview-images/${previewB}/${idB}`, base), {
        headers: { cookie: siblingCookie },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await fetch(new URL(`/api/preview-images/${previewA}/${first.id}`, base), {
        headers: { cookie: siblingCookie },
      })
    ).status,
    401,
  );

  // Unit-level clock control proves tickets expire after their short lifetime.
  let now = 1_000_000;
  const images = new PreviewImages(() => now);
  const unit = images.register({
    previewId: "pv-ticket-ttl-0001",
    credential: "local",
    mediaType: "image/png",
    bytes: PNG_BYTES,
  });
  assert.ok(unit.ticket);
  now += 61_000;
  assert.throws(
    () => images.activate(unit.ticket),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { status?: number }).status, 401);
      return true;
    },
  );
  images.close();
});

it("bounds activation failure tracking across many client addresses", async (t) => {
  const base = await start(t, true, ["--trusted-proxy", "127.0.0.1"]);
  const activate = (index: number) =>
    fetch(new URL(PREVIEW_IMAGE_ACTIVATE_PATH, base), {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "x-forwarded-proto": "https",
        "x-forwarded-for": `192.0.${Math.floor(index / 256)}.${index % 256}`,
      },
      body: "invalid-ticket",
    });
  for (let index = 0; index < 1000; index += 1) {
    assert.equal((await activate(index)).status, 401);
  }
  assert.equal((await activate(1000)).status, 429);
  assert.equal((await activate(0)).status, 401);
});

it("rate limits repeated invalid activation ticket attempts per client address", async (t) => {
  const base = await start(t);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const response = await activate(base, `bad-ticket-${String(attempt).padStart(20, "0")}`);
    assert.equal(response.status, 401);
  }
  const limited = await activate(base, `bad-ticket-${String(30).padStart(20, "0")}`);
  assert.equal(limited.status, 429);
  assert.equal(
    ((await limited.json()) as { error: { code: string } }).error.code,
    "preview-image/rate-limited",
  );
});

interface RawUploadResponse {
  readonly status: number;
  readonly body: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error as Error);
      },
    );
  });
}

async function startInProcessHandler(
  t: Parameters<typeof startServer>[0],
  handler: PreviewImageHttp,
  credentialFor?: (req: IncomingMessage) => string,
): Promise<URL> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const trust = {
      sameOrigin: () => true,
      secure: () => true,
      clientAddress: () => "127.0.0.1",
    } as unknown as RequestTrust;
    const auth =
      credentialFor === undefined
        ? undefined
        : ({
            gate: async () => ({
              handled: false,
              auth: { credential: credentialFor(req) },
            }),
          } as unknown as AccessAuth);
    handler.serve(req, res, url.pathname, auth, trust).then(
      (handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404).end();
        }
      },
      () => {
        if (!res.writableEnded) {
          res.writeHead(500).end();
        }
      },
    );
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return new URL(`http://127.0.0.1:${address.port}`);
}

function openRawUpload(
  t: Parameters<typeof startServer>[0],
  base: URL,
  options: { previewId: string; contentLength: number; credential?: string },
): { request: ClientRequest; response: Promise<RawUploadResponse> } {
  const headers: Record<string, string> = {
    "content-type": "image/png",
    "content-length": String(options.contentLength),
    connection: "close",
  };
  if (options.credential !== undefined) {
    headers["x-test-credential"] = options.credential;
  }
  const request = httpRequest(
    new URL(
      `${PREVIEW_IMAGE_REGISTER_PATH}?previewId=${encodeURIComponent(options.previewId)}`,
      base,
    ),
    { method: "POST", headers, agent: false },
  );
  t.after(() => {
    request.destroy();
  });
  const response = new Promise<RawUploadResponse>((resolve, reject) => {
    request.on("response", (incoming) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      incoming.on("end", () =>
        resolve({
          status: incoming.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
      incoming.on("error", reject);
    });
    request.on("error", reject);
  });
  response.catch(() => {});
  request.flushHeaders();
  return { request, response };
}

function errorCode(body: string): string | undefined {
  try {
    return (JSON.parse(body) as { error?: { code?: string } }).error?.code;
  } catch {
    return undefined;
  }
}

async function waitForStarted(started: string[], ids: string[]): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!ids.every((id) => started.includes(id))) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out: server admission of ${ids.join(", ")}`);
    }
    await delay(5);
  }
  // The budget reservation runs synchronously right after `await auth.gate`.
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function trackPreviewId(started: string[], req: IncomingMessage): string {
  started.push(new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("previewId") ?? "");
  return String(req.headers["x-test-credential"] ?? "cred-a");
}

it("bounds in-flight register bodies by per-credential and global byte budgets", async (t) => {
  const images = new PreviewImages();
  const handler = new PreviewImageHttp(images, {
    maxInFlightBytes: 300,
    maxCredentialInFlightBytes: 200,
    maxInFlightRequests: 10,
    maxCredentialInFlightRequests: 10,
    uploadTimeoutMs: 5_000,
  });
  t.after(() => images.close());
  const started: string[] = [];
  const base = await startInProcessHandler(t, handler, (req) => trackPreviewId(started, req));

  const aId = "pv-budget-a-00001";
  const bId = "pv-budget-b-00001";
  const a = openRawUpload(t, base, {
    previewId: aId,
    contentLength: PNG_BYTES.length,
    credential: "cred-a",
  });
  const b = openRawUpload(t, base, {
    previewId: bId,
    contentLength: PNG_BYTES.length,
    credential: "cred-a",
  });
  a.request.write(PNG_BYTES.subarray(0, 10));
  b.request.write(PNG_BYTES.subarray(0, 10));
  await waitForStarted(started, [aId, bId]);

  const c = openRawUpload(t, base, {
    previewId: "pv-budget-c-00001",
    contentLength: PNG_BYTES.length,
    credential: "cred-a",
  });
  c.request.write(PNG_BYTES.subarray(0, 10));
  const cResponse = await withTimeout(c.response, 1_500, "per-credential byte budget rejection");
  assert.equal(cResponse.status, 429);
  assert.equal(errorCode(cResponse.body), "preview-image/too-many-uploads");
  assert.equal(images.previewCookieName("pv-budget-c-00001"), undefined);

  // Another credential still fits within the remaining global byte budget.
  const d = openRawUpload(t, base, {
    previewId: "pv-budget-d-00001",
    contentLength: PNG_BYTES.length,
    credential: "cred-b",
  });
  d.request.write(PNG_BYTES.subarray(0, 10));
  await waitForStarted(started, [aId, bId, "pv-budget-d-00001"]);
  const dEarly = await Promise.race([
    d.response.then((response) => response.status),
    delay(60).then(() => 0),
  ]);
  assert.equal(dEarly, 0, "credential B upload is not starved by credential A's budget cap");

  // A third credential now exceeds the global byte budget even though its own budget is empty.
  const e = openRawUpload(t, base, {
    previewId: "pv-budget-e-00001",
    contentLength: PNG_BYTES.length,
    credential: "cred-c",
  });
  const eResponse = await withTimeout(e.response, 1_500, "global byte budget rejection");
  assert.equal(eResponse.status, 429);
  assert.equal(errorCode(eResponse.body), "preview-image/too-many-uploads");
  assert.equal(images.previewCookieName("pv-budget-e-00001"), undefined);

  // Finishing A releases its budget and keeps its bytes intact.
  a.request.end(PNG_BYTES.subarray(10));
  const aResponse = await withTimeout(a.response, 2_000, "credential A body completion");
  assert.equal(aResponse.status, 200);
  const aBody = JSON.parse(aResponse.body) as { id: string; ticket: string };
  const aCookie = images.activate(aBody.ticket).cookie.split(";")[0]!;
  const aToken = aCookie.slice(aCookie.indexOf("=") + 1);
  const aRead = images.read(aId, aBody.id, aToken);
  assert.equal(aRead.status, "ok");
  assert.deepEqual(aRead.bytes, PNG_BYTES);

  const f = await register(base, "pv-budget-f-00001", PNG_BYTES, "image/png", {
    "x-test-credential": "cred-c",
  });
  assert.equal(f.status, 200);

  b.request.end(PNG_BYTES.subarray(10));
  d.request.end(PNG_BYTES.subarray(10));
  assert.equal((await withTimeout(b.response, 2_000, "B finish")).status, 200);
  assert.equal((await withTimeout(d.response, 2_000, "D finish")).status, 200);
});

it("bounds in-flight register request counts and releases them on client disconnect", async (t) => {
  const images = new PreviewImages();
  const handler = new PreviewImageHttp(images, {
    maxInFlightBytes: 100_000,
    maxCredentialInFlightBytes: 100_000,
    maxInFlightRequests: 2,
    maxCredentialInFlightRequests: 1,
    uploadTimeoutMs: 2_000,
  });
  t.after(() => images.close());
  const started: string[] = [];
  const base = await startInProcessHandler(t, handler, (req) => trackPreviewId(started, req));

  const a = openRawUpload(t, base, {
    previewId: "pv-count-a-000001",
    contentLength: PNG_BYTES.length,
    credential: "cred-a",
  });
  a.request.write(PNG_BYTES.subarray(0, 10));
  await waitForStarted(started, ["pv-count-a-000001"]);

  // Tiny body (10 bytes) still refused because credential A already has 1 in-flight request.
  const b = openRawUpload(t, base, {
    previewId: "pv-count-b-000001",
    contentLength: 10,
    credential: "cred-a",
  });
  const bResponse = await withTimeout(b.response, 1_500, "per-credential request count cap");
  assert.equal(bResponse.status, 429);
  assert.equal(errorCode(bResponse.body), "preview-image/too-many-uploads");

  const c = openRawUpload(t, base, {
    previewId: "pv-count-c-000001",
    contentLength: 10,
    credential: "cred-b",
  });
  c.request.write(Buffer.from("12345"));
  await waitForStarted(started, ["pv-count-a-000001", "pv-count-c-000001"]);

  const d = openRawUpload(t, base, {
    previewId: "pv-count-d-000001",
    contentLength: 10,
    credential: "cred-c",
  });
  const dResponse = await withTimeout(d.response, 1_500, "global request count cap");
  assert.equal(dResponse.status, 429);
  assert.equal(errorCode(dResponse.body), "preview-image/too-many-uploads");

  // Disconnecting A and completing C must return both slots for later uploads.
  a.request.destroy();
  await a.response.catch(() => undefined);
  c.request.end(Buffer.from("67890"));
  await withTimeout(c.response, 2_000, "C completion");

  const deadline = Date.now() + 1_500;
  let succeeded = false;
  for (let attempt = 0; attempt < 30 && Date.now() < deadline; attempt += 1) {
    const response = await register(
      base,
      `pv-disconnect-${String(attempt).padStart(4, "0")}`,
      PNG_BYTES,
      "image/png",
      { "x-test-credential": "cred-a" },
    );
    if (response.status === 200) {
      succeeded = true;
      await response.arrayBuffer();
      break;
    }
    assert.equal(response.status, 429);
    await response.arrayBuffer();
    await delay(25);
  }
  assert.ok(succeeded, "in-flight count budget is released after client disconnect");
});

it("times out stalled register bodies and releases their in-flight budget", async (t) => {
  const images = new PreviewImages();
  const handler = new PreviewImageHttp(images, {
    maxInFlightBytes: 100,
    maxCredentialInFlightBytes: 100,
    maxInFlightRequests: 2,
    maxCredentialInFlightRequests: 2,
    uploadTimeoutMs: 120,
  });
  t.after(() => images.close());
  const base = await startInProcessHandler(t, handler);

  const stalledId = "pv-stall-000000001";
  const stalled = openRawUpload(t, base, {
    previewId: stalledId,
    contentLength: PNG_BYTES.length,
  });
  stalled.request.write(PNG_BYTES.subarray(0, 10));
  const timedOut = await withTimeout(stalled.response, 1_500, "stalled upload timeout");
  assert.equal(timedOut.status, 408);
  assert.equal(images.previewCookieName(stalledId), undefined);

  const next = await register(base, "pv-after-timeout-0001", PNG_BYTES, "image/png");
  assert.equal(next.status, 200);
});

it("cancels an in-flight register body and frees its budget immediately on release", async (t) => {
  const images = new PreviewImages();
  const handler = new PreviewImageHttp(images, {
    maxInFlightBytes: 100,
    maxCredentialInFlightBytes: 100,
    maxInFlightRequests: 4,
    maxCredentialInFlightRequests: 4,
    uploadTimeoutMs: 5_000,
  });
  t.after(() => images.close());
  const started: string[] = [];
  const base = await startInProcessHandler(t, handler, (req) => trackPreviewId(started, req));

  const previewId = "pv-cancel-upload-001";
  const upload = openRawUpload(t, base, { previewId, contentLength: PNG_BYTES.length });
  upload.request.write(PNG_BYTES.subarray(0, 10));
  await waitForStarted(started, [previewId]);

  const release = await fetch(new URL(PREVIEW_IMAGE_RELEASE_PATH, base), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ previewId }),
  });
  assert.equal(release.status, 200);

  // Client has NOT finished sending the remaining bytes: 401 and budget release must already happen.
  const cancelled = await withTimeout(upload.response, 1_000, "cancelled upload 401");
  assert.equal(cancelled.status, 401);
  assert.equal(errorCode(cancelled.body), "preview-image/revoked");

  const next = await register(base, "pv-after-cancel-00001", PNG_BYTES, "image/png");
  assert.equal(next.status, 200);

  upload.request.end(PNG_BYTES.subarray(10));
  await delay(30);
  assert.equal(images.previewCookieName(previewId), undefined);
});

it("fails ticket allocation atomically at the global cap without evicting other credentials", () => {
  const now = 1_000_000;
  const images = new PreviewImages(() => now, undefined, { maxTotal: 4, maxPerCredential: 4 });
  try {
    const a1 = images.register({
      previewId: "pv-ticket-a-000001",
      credential: "credential-a",
      mediaType: "image/png",
      bytes: PNG_BYTES,
    });
    const a2 = images.register({
      previewId: "pv-ticket-a-000002",
      credential: "credential-a",
      mediaType: "image/png",
      bytes: PNG_BYTES,
    });
    const b1 = images.register({
      previewId: "pv-ticket-b-000001",
      credential: "credential-b",
      mediaType: "image/png",
      bytes: PNG_BYTES,
    });
    const b2 = images.register({
      previewId: "pv-ticket-b-000002",
      credential: "credential-b",
      mediaType: "image/png",
      bytes: PNG_BYTES,
    });

    const isTicketFull = (error: unknown): boolean => {
      assert.equal((error as { status?: number }).status, 429);
      assert.equal((error as { code?: string }).code, "preview-image/too-many-tickets");
      return true;
    };
    const expectPoolFull = () =>
      assert.throws(
        () =>
          images.register({
            previewId: "pv-ticket-c-000001",
            credential: "credential-c",
            mediaType: "image/png",
            bytes: PNG_BYTES,
          }),
        isTicketFull,
      );
    expectPoolFull();

    // B's preview still holds an unredeemed ticket: it reuses it without needing a pool slot.
    const reused = images.register({
      previewId: "pv-ticket-b-000001",
      credential: "credential-b",
      mediaType: "image/png",
      bytes: PNG_BYTES,
    });
    assert.equal(reused.ticket, b1.ticket);
    expectPoolFull();
    assert.equal(images.previewCookieName("pv-ticket-c-000001"), undefined);

    // Once b1's ticket is redeemed, B's session has no pending ticket; refill pool with C's ticket.
    const bCookie = images.activate(b1.ticket).cookie;
    const bToken = bCookie.split(";")[0]!.split("=")[1]!;
    const c1 = images.register({
      previewId: "pv-ticket-c-000001",
      credential: "credential-c",
      mediaType: "image/png",
      bytes: PNG_BYTES,
    });

    // Existing preview now needing a NEW ticket also fails atomically at the full pool.
    assert.throws(
      () =>
        images.register({
          previewId: "pv-ticket-b-000001",
          credential: "credential-b",
          mediaType: "image/png",
          bytes: PNG_BYTES,
        }),
      (error: unknown) => (error as { status?: number }).status === 429,
    );
    assert.deepEqual(images.read("pv-ticket-b-000001", b1.id, bToken).bytes, PNG_BYTES);

    // None of the unexpired tickets belonging to other credentials were silently evicted.
    for (const issued of [a1, a2, b2, c1]) {
      const { cookie } = images.activate(issued.ticket);
      assert.match(cookie, /Partitioned/u);
    }
    const aCookieValue = images.register({
      previewId: "pv-ticket-a-000001",
      credential: "credential-a",
      mediaType: "image/png",
      bytes: PNG_BYTES,
    }).ticket;
    const aToken = images.activate(aCookieValue).cookie.split("=")[1]!.split(";")[0]!;
    assert.equal(images.read("pv-ticket-a-000001", a1.id, aToken).status, "ok");
  } finally {
    images.close();
  }
});

it("enforces a per-credential pending ticket cap so one credential cannot fill the pool", () => {
  const images = new PreviewImages(() => 1_000_000, undefined, {
    maxTotal: 20,
    maxPerCredential: 3,
  });
  try {
    const tickets: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      tickets.push(
        images.register({
          previewId: `pv-quota-a-00000${index}`,
          credential: "credential-a",
          mediaType: "image/png",
          bytes: PNG_BYTES,
        }).ticket,
      );
    }
    assert.throws(
      () =>
        images.register({
          previewId: "pv-quota-a-000099",
          credential: "credential-a",
          mediaType: "image/png",
          bytes: PNG_BYTES,
        }),
      (error: unknown) => {
        assert.equal((error as { status?: number }).status, 429);
        assert.equal((error as { code?: string }).code, "preview-image/too-many-tickets");
        return true;
      },
    );
    assert.equal(images.previewCookieName("pv-quota-a-000099"), undefined);

    // Credential B is unaffected by A reaching its per-credential ticket quota, and A's tickets live.
    const bTicket = images.register({
      previewId: "pv-quota-b-000001",
      credential: "credential-b",
      mediaType: "image/png",
      bytes: PNG_BYTES,
    }).ticket;
    for (const ticket of tickets) {
      assert.match(images.activate(ticket).cookie, /Partitioned/u);
    }
    assert.match(images.activate(bTicket).cookie, /Partitioned/u);
  } finally {
    images.close();
  }
});

it("supports full large-batch image previews with one active cookie and unredeemed tickets", () => {
  let now = 1_000_000;
  const images = new PreviewImages(() => now);
  try {
    const credential = "local-large-batch";
    let cookieToken: string | undefined;
    let expectedTokenKey: string | undefined;
    const lastTickets: string[] = [];

    for (let p = 0; p < PREVIEW_IMAGE_MAX_PREVIEWS_PER_CREDENTIAL; p += 1) {
      const previewId = `pv-large-${String(p).padStart(3, "0")}-preview`;
      for (let h = 0; h < 64; h += 1) {
        now += 50; // 1024 images span ~51.2s, staying inside the 60s ticket TTL window.
        const registered = images.register({
          previewId,
          credential,
          mediaType: "image/png",
          bytes: PNG_BYTES,
        });
        expectedTokenKey ??= registered.tokenKey;
        assert.equal(registered.tokenKey, expectedTokenKey);
        if (cookieToken === undefined) {
          const cookie = images.activate(registered.ticket).cookie.split(";")[0]!;
          cookieToken = cookie.slice(cookie.indexOf("=") + 1);
        } else {
          // Client already holds the cookie: it only probes the handle and never redeems ticket.
          assert.equal(images.read(previewId, registered.id, cookieToken).status, "ok");
        }
        lastTickets[p] = registered.ticket;
      }
    }

    // Unredeemed tickets kept while the cookie was reused remain live and single-use.
    assert.ok(cookieToken);
    assert.match(images.activate(lastTickets[0]!).cookie, /Partitioned/u);
    assert.throws(
      () => images.activate(lastTickets[0]!),
      (error: unknown) => (error as { status?: number }).status === 401,
    );
    assert.match(images.activate(lastTickets[15]!).cookie, /Partitioned/u);

    const otherCredential = images.register({
      previewId: "pv-large-other-credential",
      credential: "other-credential",
      mediaType: "image/png",
      bytes: PNG_BYTES,
    });
    assert.match(images.activate(otherCredential.ticket).cookie, /Partitioned/u);
  } finally {
    images.close();
  }
});

it("registers hundreds of cookie-reusing images over HTTP without ticket-cap 429s", async (t) => {
  const base = await start(t);
  const first = await registerHandle(base, "pv-http-batch-0001");

  const previewIds = [
    "pv-http-batch-0001",
    "pv-http-batch-0002",
    "pv-http-batch-0003",
    "pv-http-batch-0004",
  ];
  const outstandingTickets: string[] = [];
  for (const previewId of previewIds) {
    for (let batch = 0; batch < 5; batch += 1) {
      const responses = await Promise.all(
        Array.from({ length: 8 }, () => register(base, previewId, PNG_BYTES, "image/png")),
      );
      for (const response of responses) {
        assert.equal(response.status, 200, await response.clone().text());
        const body = (await response.json()) as { ticket: string; tokenKey: string };
        assert.equal(body.tokenKey, first.tokenKey);
        outstandingTickets.push(body.ticket);
      }
    }
  }

  // A still-unredeemed ticket redeems once for the same canonical cookie; siblings stay valid.
  const lastTicket = outstandingTickets[outstandingTickets.length - 1]!;
  const activated = await activate(base, lastTicket);
  assert.equal(activated.status, 204);
  assert.equal(previewCookie(activated).split(";")[0], first.cookiePair);
  assert.equal((await activate(base, lastTicket)).status, 401);
  const siblingTicket = outstandingTickets[0]!;
  assert.equal((await activate(base, siblingTicket)).status, 204);
});
