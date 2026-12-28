import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { BrowserContext } from "playwright-core";
import {
  SIDEBAR_BROWSER_COOKIES_PATH,
  parseSidebarBrowserCookieSyncRequest,
  type SidebarBrowserCookieInput,
} from "@codexhost/shared-contracts/sidebar-browser";

import { LOCAL_CREDENTIAL, type RequestAuth } from "../src/auth.ts";
import {
  PENDING_COOKIE_CLEARS_FILE,
  authorizeLocalCookieSyncRequest,
  domainRegExpForSite,
  serveSidebarBrowserCookies,
  toPlaywrightCookie,
  type PlaywrightCookieInput,
} from "../src/sidebar-browser-cookies.ts";
import { SidebarBrowser } from "../src/sidebar-browser.ts";

function fakeContext(options?: {
  onAdd?: (cookies: readonly PlaywrightCookieInput[]) => Promise<void> | void;
  onClear?: (filter?: { domain?: string | RegExp }) => Promise<void> | void;
}): {
  context: BrowserContext;
  added: PlaywrightCookieInput[][];
  cleared: Array<{ domain?: string | RegExp } | undefined>;
  emitClose: () => void;
} {
  const emitter = new EventEmitter();
  const added: PlaywrightCookieInput[][] = [];
  const cleared: Array<{ domain?: string | RegExp } | undefined> = [];
  const context = {
    on: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.on(event, listener);
      return context;
    },
    once: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.once(event, listener);
      return context;
    },
    addCookies: async (cookies: readonly PlaywrightCookieInput[]) => {
      if (options?.onAdd) await options.onAdd(cookies);
      added.push([...cookies]);
    },
    clearCookies: async (filter?: { domain?: string | RegExp }) => {
      if (options?.onClear) await options.onClear(filter);
      cleared.push(filter);
    },
    close: async () => {
      emitter.emit("close");
    },
  } as unknown as BrowserContext;
  return {
    context,
    added,
    cleared,
    emitClose: () => emitter.emit("close"),
  };
}

function fakeRequest(options: {
  remoteAddress?: string;
  localPort?: number;
  host?: string;
  headers?: Record<string, string>;
}): IncomingMessage {
  const localPort = options.localPort ?? 4400;
  return {
    socket: {
      remoteAddress: options.remoteAddress ?? "127.0.0.1",
      localPort,
    },
    headers: {
      host: options.host ?? `127.0.0.1:${String(localPort)}`,
      ...options.headers,
    },
  } as unknown as IncomingMessage;
}

const localAuth: RequestAuth = {
  credential: LOCAL_CREDENTIAL,
  local: true,
  release: () => undefined,
};

const remoteAuth: RequestAuth = {
  credential: "acc_remote_device",
  local: false,
  release: () => undefined,
};

test("authorizeLocalCookieSyncRequest allows only direct loopback local requests without Origin", () => {
  assert.deepEqual(
    authorizeLocalCookieSyncRequest(fakeRequest({}), { isRelay: () => false }, localAuth, true),
    { ok: true },
  );

  // Remote credential on loopback must be rejected.
  const remoteCred = authorizeLocalCookieSyncRequest(
    fakeRequest({}),
    { isRelay: () => false },
    remoteAuth,
    true,
  );
  assert.equal(remoteCred.ok, false);
  assert.equal(remoteCred.status, 403);

  // Missing auth when auth is enabled must be rejected with 401.
  const missingAuth = authorizeLocalCookieSyncRequest(
    fakeRequest({}),
    { isRelay: () => false },
    undefined,
    true,
  );
  assert.equal(missingAuth.ok, false);
  assert.equal(missingAuth.status, 401);

  // Non-loopback peer IP must be rejected even with local credential or --no-auth.
  const nonLoopback = authorizeLocalCookieSyncRequest(
    fakeRequest({ remoteAddress: "192.168.1.42" }),
    { isRelay: () => false },
    localAuth,
    true,
  );
  assert.equal(nonLoopback.ok, false);
  assert.equal(nonLoopback.status, 403);

  const nonLoopbackNoAuth = authorizeLocalCookieSyncRequest(
    fakeRequest({ remoteAddress: "10.0.0.2" }),
    { isRelay: () => false },
    undefined,
    false,
  );
  assert.equal(nonLoopbackNoAuth.ok, false);
  assert.equal(nonLoopbackNoAuth.status, 403);

  // Forwarded headers disqualify loopback connections.
  const forwarded = authorizeLocalCookieSyncRequest(
    fakeRequest({ headers: { "x-forwarded-for": "203.0.113.5" } }),
    { isRelay: () => false },
    localAuth,
    true,
  );
  assert.equal(forwarded.ok, false);
  assert.equal(forwarded.status, 403);

  // Relay sockets must be rejected.
  const relay = authorizeLocalCookieSyncRequest(
    fakeRequest({}),
    { isRelay: () => true },
    localAuth,
    true,
  );
  assert.equal(relay.ok, false);
  assert.equal(relay.status, 403);

  // Browser requests (including same-origin localhost) must be rejected.
  const browserOrigin = authorizeLocalCookieSyncRequest(
    fakeRequest({ headers: { origin: "http://127.0.0.1:4400" } }),
    { isRelay: () => false },
    localAuth,
    true,
  );
  assert.equal(browserOrigin.ok, false);
  assert.equal(browserOrigin.status, 403);
});

test("toPlaywrightCookie preserves host-only, dot-domain, __Host-, session, and sameSite semantics", () => {
  const nowSec = 1_800_000_000;

  // Host-only root cookie uses url without domain/path.
  const hostRoot = toPlaywrightCookie(
    {
      site: "github.com",
      name: "__Host-user_session_same_site",
      value: "secret-host",
      domain: ".github.com",
      path: "/ignored",
      secure: false,
      httpOnly: true,
      sameSite: "Lax",
    },
    nowSec,
  );
  assert.deepEqual(hostRoot, {
    name: "__Host-user_session_same_site",
    value: "secret-host",
    url: "https://github.com/",
    httpOnly: true,
    sameSite: "Lax",
  });
  assert.equal("expires" in hostRoot!, false);
  assert.equal("domain" in hostRoot!, false);

  // Host-only non-root path cookie preserves exact path and omits leading dot.
  const hostScoped = toPlaywrightCookie(
    {
      site: "example.com",
      name: "scoped",
      value: "v1",
      domain: "app.example.com",
      hostOnly: true,
      path: "/api",
      secure: true,
      httpOnly: false,
      expires: nowSec + 3600,
    },
    nowSec,
  );
  assert.deepEqual(hostScoped, {
    name: "scoped",
    value: "v1",
    domain: "app.example.com",
    path: "/api",
    secure: true,
    httpOnly: false,
    expires: nowSec + 3600,
  });

  // Dot-domain cookie keeps leading dot and drops SameSite=None when insecure.
  const dotDomain = toPlaywrightCookie(
    {
      site: "example.com",
      name: "shared",
      value: "v2",
      domain: ".example.com",
      path: "/",
      secure: false,
      httpOnly: true,
      sameSite: "None",
    },
    nowSec,
  );
  assert.deepEqual(dotDomain, {
    name: "shared",
    value: "v2",
    domain: ".example.com",
    path: "/",
    secure: false,
    httpOnly: true,
  });

  // Expired cookie is skipped.
  assert.equal(
    toPlaywrightCookie(
      {
        site: "example.com",
        name: "stale",
        value: "x",
        domain: ".example.com",
        path: "/",
        expires: nowSec - 1,
      },
      nowSec,
    ),
    null,
  );

  // Cross-site domain mismatch is skipped.
  assert.equal(
    toPlaywrightCookie(
      {
        site: "github.com",
        name: "evil",
        value: "x",
        domain: ".evil.com",
        path: "/",
      },
      nowSec,
    ),
    null,
  );
});

test("domainRegExpForSite matches apex, dot-domain, and subdomains without suffix collisions", () => {
  const re = domainRegExpForSite("github.com");
  assert.equal(re.test("github.com"), true);
  assert.equal(re.test(".github.com"), true);
  assert.equal(re.test("gist.github.com"), true);
  assert.equal(re.test(".api.github.com"), true);
  assert.equal(re.test("notgithub.com"), false);
  assert.equal(re.test("github.com.evil.com"), false);
});

test("SidebarBrowser stages cookies when stopped, consumes them on launch, and drops cleared sites", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codexhost-cookie-stage-"));
  let launchCount = 0;
  const ctx1 = fakeContext();
  const ctx2 = fakeContext();
  const browser = new SidebarBrowser({
    profileDirectory: dir,
    now: () => 1_800_000_000_000,
    launchContext: async () => {
      launchCount += 1;
      return launchCount === 1 ? ctx1.context : ctx2.context;
    },
  });
  try {
    const githubCookie: SidebarBrowserCookieInput = {
      site: "github.com",
      name: "user_session",
      value: "gh-v1",
      domain: ".github.com",
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    };
    const linearCookie: SidebarBrowserCookieInput = {
      site: "linear.app",
      name: "session",
      value: "lin-v1",
      domain: "linear.app",
      hostOnly: true,
      path: "/",
      secure: true,
    };

    // Re-importing github.com while stopped replaces staged entry without launching Chrome.
    const staged1 = await browser.syncCookies(["github.com"], [githubCookie]);
    assert.deepEqual(staged1, { mode: "staged", appliedCount: 0, stagedCount: 1, skippedCount: 0 });
    assert.equal(launchCount, 0);

    const staged2 = await browser.syncCookies(
      ["github.com", "linear.app"],
      [{ ...githubCookie, value: "gh-v2" }, linearCookie],
    );
    assert.deepEqual(staged2, { mode: "staged", appliedCount: 0, stagedCount: 2, skippedCount: 0 });
    assert.equal(launchCount, 0);

    // Clearing linear.app while stopped removes only linear.app from staging.
    const clearedStopped = await browser.clearSiteCookies("linear.app");
    assert.deepEqual(clearedStopped, { clearedLive: false, removedStaged: true });
    assert.equal(launchCount, 0);

    // Launching injects only the latest github.com cookie and consumes staging.
    assert.equal(await browser.available(), true);
    assert.equal(launchCount, 1);
    assert.equal(ctx1.added.length, 1);
    assert.equal(ctx1.added[0]!.length, 1);
    assert.equal(ctx1.added[0]![0]!.value, "gh-v2");

    // Re-launching after context close must not re-inject already consumed cookies.
    ctx1.emitClose();
    assert.equal(await browser.available(), true);
    assert.equal(launchCount, 2);
    assert.equal(ctx2.added.length, 0);

    // Live sync and clear operate directly on the active context.
    const applied = await browser.syncCookies(["linear.app"], [linearCookie]);
    assert.deepEqual(applied, {
      mode: "applied",
      appliedCount: 1,
      stagedCount: 0,
      skippedCount: 0,
    });
    assert.equal(ctx2.added.length, 1);
    assert.equal(ctx2.added[0]![0]!.url, "https://linear.app/");

    const clearedLive = await browser.clearSiteCookies("linear.app");
    assert.deepEqual(clearedLive, { clearedLive: true, removedStaged: false });
    assert.equal(ctx2.cleared.length, 1);
    assert.ok(ctx2.cleared[0]?.domain instanceof RegExp);
    assert.equal(ctx2.cleared[0]!.domain.test("linear.app"), true);
    assert.equal(ctx2.cleared[0]!.domain.test("github.com"), false);
  } finally {
    await browser.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("SidebarBrowser clears persisted cookies on next launch after idle exit and supports clear-then-resync", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codexhost-cookie-pending-clear-"));
  const events: string[] = [];
  let launchCount = 0;
  const makeTrackedContext = () =>
    fakeContext({
      onAdd: (cookies) => {
        for (const c of cookies) events.push(`add:${c.name}=${c.value}`);
      },
      onClear: (filter) => {
        events.push(
          `clear:${filter?.domain instanceof RegExp ? filter.domain.source : String(filter?.domain)}`,
        );
      },
    });
  const ctx1 = makeTrackedContext();
  const ctx2 = makeTrackedContext();
  const ctx3 = makeTrackedContext();

  const browser = new SidebarBrowser({
    profileDirectory: dir,
    now: () => 1_800_000_000_000,
    launchContext: async () => {
      launchCount += 1;
      if (launchCount === 1) return ctx1.context;
      if (launchCount === 2) return ctx2.context;
      return ctx3.context;
    },
  });
  let restarted: SidebarBrowser | undefined;
  try {
    const githubV1: SidebarBrowserCookieInput = {
      site: "github.com",
      name: "user_session",
      value: "v1",
      domain: ".github.com",
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    };

    // 1. Inject while running, then simulate idle exit.
    assert.equal(await browser.available(), true);
    assert.deepEqual(await browser.syncCookies(["github.com"], [githubV1]), {
      mode: "applied",
      appliedCount: 1,
      stagedCount: 0,
      skippedCount: 0,
    });
    ctx1.emitClose();

    // 2. Remove site while Chrome is stopped: must NOT cold-start Chrome.
    assert.deepEqual(await browser.clearSiteCookies("github.com"), {
      clearedLive: false,
      removedStaged: false,
    });
    assert.equal(launchCount, 1);

    // 3. Re-launch: old persisted cookies for github.com are cleared automatically.
    events.length = 0;
    assert.equal(await browser.available(), true);
    assert.equal(launchCount, 2);
    assert.equal(ctx2.cleared.length, 1);
    assert.ok(ctx2.cleared[0]?.domain instanceof RegExp);
    assert.equal(ctx2.cleared[0]!.domain.test("github.com"), true);
    assert.equal(ctx2.cleared[0]!.domain.test("example.com"), false);
    assert.equal(ctx2.added.length, 0);

    // 4. Close again, clear github.com, then re-sync github.com before launch.
    // On restart (simulated with a new SidebarBrowser instance reading persisted pending clears),
    // the old persisted cookie is cleared FIRST and the new cookie is injected right AFTER.
    ctx2.emitClose();
    await browser.clearSiteCookies("github.com");
    await browser.close();

    events.length = 0;
    restarted = new SidebarBrowser({
      profileDirectory: dir,
      now: () => 1_800_000_000_000,
      launchContext: async () => ctx3.context,
    });
    assert.deepEqual(await restarted.syncCookies(["github.com"], [{ ...githubV1, value: "v2" }]), {
      mode: "staged",
      appliedCount: 0,
      stagedCount: 1,
      skippedCount: 0,
    });
    assert.equal(await restarted.available(), true);
    assert.equal(events.length, 2);
    assert.ok(events[0]!.startsWith("clear:"));
    assert.equal(events[1], "add:user_session=v2");
  } finally {
    await restarted?.close();
    await browser.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("SidebarBrowser falls back to per-cookie addCookies when a batch fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codexhost-cookie-fallback-"));
  const ctx = fakeContext({
    onAdd: (cookies) => {
      if (cookies.some((c) => c.name === "bad")) {
        throw new Error("rejected cookie");
      }
    },
  });
  const browser = new SidebarBrowser({
    profileDirectory: dir,
    now: () => 1_800_000_000_000,
    launchContext: async () => ctx.context,
  });
  try {
    assert.equal(await browser.available(), true);
    const result = await browser.syncCookies(
      ["example.com"],
      [
        { site: "example.com", name: "good", value: "ok", domain: ".example.com", path: "/" },
        { site: "example.com", name: "bad", value: "nope", domain: ".example.com", path: "/" },
      ],
    );
    assert.deepEqual(result, { mode: "applied", appliedCount: 1, stagedCount: 0, skippedCount: 1 });
    assert.equal(ctx.added.length, 1);
    assert.equal(ctx.added[0]![0]!.name, "good");
  } finally {
    await browser.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("serveSidebarBrowserCookies enforces HTTP method, auth, validation, and dispatches sync/clear", async () => {
  const calls: Array<{ kind: string; payload: unknown }> = [];
  let mode: "local" | "remote" | "relay" = "local";
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void serveSidebarBrowserCookies(
      {
        syncCookies: async (sites, cookies) => {
          calls.push({ kind: "sync", payload: { sites, cookies } });
          return {
            mode: "staged",
            appliedCount: 0,
            stagedCount: cookies.length,
            skippedCount: 0,
          };
        },
        clearSiteCookies: async (site) => {
          calls.push({ kind: "clear", payload: { site } });
          return { clearedLive: false, removedStaged: true };
        },
      },
      req,
      res,
      { isRelay: () => mode === "relay" },
      mode === "remote" ? remoteAuth : localAuth,
      true,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const endpoint = `http://127.0.0.1:${String(port)}${SIDEBAR_BROWSER_COOKIES_PATH}`;
  try {
    assert.equal((await fetch(endpoint)).status, 405);

    mode = "remote";
    const remoteRes = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "clear", site: "github.com" }),
    });
    assert.equal(remoteRes.status, 403);

    mode = "relay";
    const relayRes = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "clear", site: "github.com" }),
    });
    assert.equal(relayRes.status, 403);

    mode = "local";
    const badRes = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "sync",
        sites: ["github.com"],
        cookies: [{ site: "other.com", name: "a", value: "b", domain: "other.com" }],
      }),
    });
    assert.equal(badRes.status, 400);

    const syncRes = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "sync",
        sites: ["github.com"],
        cookies: [
          {
            site: "github.com",
            name: "sid",
            value: "tok",
            domain: ".github.com",
            path: "/",
            secure: true,
            httpOnly: true,
            sameSite: "Lax",
          },
        ],
      }),
    });
    assert.equal(syncRes.status, 200);
    assert.deepEqual(await syncRes.json(), {
      ok: true,
      mode: "staged",
      appliedCount: 0,
      stagedCount: 1,
      skippedCount: 0,
    });

    const clearRes = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "clear", site: "github.com" }),
    });
    assert.equal(clearRes.status, 200);
    assert.deepEqual(await clearRes.json(), { ok: true, clearedLive: false, removedStaged: true });

    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.kind, "sync");
    assert.equal(calls[1]!.kind, "clear");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("parseSidebarBrowserCookieSyncRequest rejects malformed payloads", () => {
  assert.equal(
    parseSidebarBrowserCookieSyncRequest({ action: "clear", site: "localhost" }),
    undefined,
  );
  assert.equal(
    parseSidebarBrowserCookieSyncRequest({ action: "sync", sites: [], cookies: [] }),
    undefined,
  );
  assert.equal(
    parseSidebarBrowserCookieSyncRequest({
      action: "sync",
      sites: ["github.com"],
      cookies: [{ site: "github.com", name: "a", value: "v" }],
    }),
    undefined,
  );
  assert.equal(
    parseSidebarBrowserCookieSyncRequest({
      action: "sync",
      sites: ["github.com"],
      cookies: [
        { site: "github.com", name: "a", value: "v", domain: "github.com", path: "no-slash" },
      ],
    }),
    undefined,
  );
  assert.equal(
    parseSidebarBrowserCookieSyncRequest({
      action: "sync",
      sites: ["github.com"],
      cookies: [],
      replace: "yes",
    }),
    undefined,
  );
  assert.deepEqual(
    parseSidebarBrowserCookieSyncRequest({
      action: "sync",
      sites: ["github.com"],
      cookies: [],
      replace: true,
    }),
    { action: "sync", sites: ["github.com"], cookies: [], replace: true },
  );
});

test("SidebarBrowser syncCookies with replace:true clears before injecting both live and across restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codexhost-cookie-replace-"));
  const events: string[] = [];
  let launchCount = 0;
  const makeTrackedContext = () =>
    fakeContext({
      onAdd: (cookies) => {
        for (const c of cookies) events.push(`add:${c.name}=${c.value}`);
      },
      onClear: (filter) => {
        events.push(
          `clear:${filter?.domain instanceof RegExp ? filter.domain.source : String(filter?.domain)}`,
        );
      },
    });
  const ctx1 = makeTrackedContext();
  const ctx2 = makeTrackedContext();

  const browser = new SidebarBrowser({
    profileDirectory: dir,
    now: () => 1_800_000_000_000,
    launchContext: async () => {
      launchCount += 1;
      return launchCount === 1 ? ctx1.context : ctx2.context;
    },
  });
  let restarted: SidebarBrowser | undefined;
  try {
    const analyticsCookie: SidebarBrowserCookieInput = {
      site: "example.com",
      name: "analytics",
      value: "keep-me",
      domain: ".example.com",
      path: "/",
      secure: true,
      httpOnly: false,
      sameSite: "Lax",
    };

    // 1. Live replace clears the site first, then injects only the remaining cookie.
    assert.equal(await browser.available(), true);
    events.length = 0;
    const liveResult = await browser.syncCookies(["example.com"], [analyticsCookie], {
      replace: true,
    });
    assert.deepEqual(liveResult, {
      mode: "applied",
      appliedCount: 1,
      stagedCount: 0,
      skippedCount: 0,
    });
    assert.equal(events.length, 2);
    assert.ok(events[0]!.startsWith("clear:"));
    assert.ok(ctx1.cleared[0]?.domain instanceof RegExp);
    assert.equal(ctx1.cleared[0]!.domain.test("example.com"), true);
    assert.equal(ctx1.cleared[0]!.domain.test("github.com"), false);
    assert.equal(events[1], "add:analytics=keep-me");

    // 2. Stopped replace persists pending clear and stages replacement cookies without launching.
    ctx1.emitClose();
    await browser.close();

    events.length = 0;
    restarted = new SidebarBrowser({
      profileDirectory: dir,
      now: () => 1_800_000_000_000,
      launchContext: async () => {
        launchCount += 1;
        return ctx2.context;
      },
    });
    const stagedResult = await restarted.syncCookies(
      ["example.com"],
      [{ ...analyticsCookie, value: "keep-me-v2" }],
      { replace: true },
    );
    assert.deepEqual(stagedResult, {
      mode: "staged",
      appliedCount: 0,
      stagedCount: 1,
      skippedCount: 0,
    });
    assert.equal(launchCount, 1);

    // 3. On next launch, clear executes before the replacement cookies are injected.
    assert.equal(await restarted.available(), true);
    assert.equal(launchCount, 2);
    assert.equal(events.length, 2);
    assert.ok(events[0]!.startsWith("clear:"));
    assert.equal(events[1], "add:analytics=keep-me-v2");
  } finally {
    await restarted?.close();
    await browser.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("serveSidebarBrowserCookies forwards replace:true to SidebarBrowser.syncCookies", async () => {
  const receivedOptions: Array<{ replace?: boolean } | undefined> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void serveSidebarBrowserCookies(
      {
        syncCookies: async (_sites, cookies, options) => {
          receivedOptions.push(options);
          return {
            mode: "staged",
            appliedCount: 0,
            stagedCount: cookies.length,
            skippedCount: 0,
          };
        },
        clearSiteCookies: async () => ({ clearedLive: false, removedStaged: false }),
      },
      req,
      res,
      { isRelay: () => false },
      localAuth,
      true,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const endpoint = `http://127.0.0.1:${String(port)}${SIDEBAR_BROWSER_COOKIES_PATH}`;
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "sync",
        sites: ["example.com"],
        replace: true,
        cookies: [
          {
            site: "example.com",
            name: "analytics",
            value: "keep",
            domain: ".example.com",
            path: "/",
          },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(receivedOptions, [{ replace: true }]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("SidebarBrowser stopped replace:true does not persist bare clear across web-server restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codexhost-cookie-replace-restart-"));
  const ctx = fakeContext();
  const browser = new SidebarBrowser({
    profileDirectory: dir,
    now: () => 1_800_000_000_000,
    launchContext: async () => ctx.context,
  });
  let restarted: SidebarBrowser | undefined;
  try {
    const staged = await browser.syncCookies(
      ["example.com"],
      [
        {
          site: "example.com",
          name: "analytics",
          value: "keep-me",
          domain: ".example.com",
          path: "/",
          secure: true,
        },
      ],
      { replace: true },
    );
    assert.deepEqual(staged, { mode: "staged", appliedCount: 0, stagedCount: 1, skippedCount: 0 });
    assert.equal(existsSync(join(dir, PENDING_COOKIE_CLEARS_FILE)), false);

    // Simulate web-server restart before Chrome launches: cookies must NOT be wiped.
    await browser.close();
    restarted = new SidebarBrowser({
      profileDirectory: dir,
      now: () => 1_800_000_000_000,
      launchContext: async () => ctx.context,
    });
    assert.equal(await restarted.available(), true);
    assert.equal(ctx.cleared.length, 0);
    assert.equal(ctx.added.length, 0);
  } finally {
    await restarted?.close();
    await browser.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("SidebarBrowser live replace:true keeps full replacement staged when clearCookies fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codexhost-cookie-replace-clear-fail-"));
  const events: string[] = [];
  let shouldFailClear = true;
  let launchCount = 0;
  const makeTrackedContext = () =>
    fakeContext({
      onAdd: (cookies) => {
        for (const c of cookies) events.push(`add:${c.name}=${c.value}`);
      },
      onClear: (filter) => {
        if (shouldFailClear) throw new Error("clear failed");
        events.push(
          `clear:${filter?.domain instanceof RegExp ? filter.domain.source : String(filter?.domain)}`,
        );
      },
    });
  const ctx1 = makeTrackedContext();
  const ctx2 = makeTrackedContext();
  const ctx3 = makeTrackedContext();
  const browser = new SidebarBrowser({
    profileDirectory: dir,
    now: () => 1_800_000_000_000,
    launchContext: async () => {
      launchCount += 1;
      if (launchCount === 1) return ctx1.context;
      if (launchCount === 2) return ctx2.context;
      return ctx3.context;
    },
  });
  try {
    assert.equal(await browser.available(), true);
    const result = await browser.syncCookies(
      ["example.com"],
      [
        {
          site: "example.com",
          name: "analytics",
          value: "keep-me",
          domain: ".example.com",
          path: "/",
          secure: true,
        },
      ],
      { replace: true },
    );
    assert.deepEqual(result, { mode: "staged", appliedCount: 0, stagedCount: 1, skippedCount: 0 });
    assert.equal(ctx1.added.length, 0);
    assert.equal(existsSync(join(dir, PENDING_COOKIE_CLEARS_FILE)), false);

    // Next launch also fails to clear: retained replacement must remain queued without injecting.
    ctx1.emitClose();
    assert.equal(await browser.available(), true);
    assert.equal(ctx2.added.length, 0);

    // Once clear succeeds on a later launch, clear runs first and the retained cookie is injected.
    ctx2.emitClose();
    shouldFailClear = false;
    events.length = 0;
    assert.equal(await browser.available(), true);
    assert.equal(events.length, 2);
    assert.ok(events[0]!.startsWith("clear:"));
    assert.equal(events[1], "add:analytics=keep-me");
  } finally {
    await browser.close();
    await rm(dir, { recursive: true, force: true });
  }
});
