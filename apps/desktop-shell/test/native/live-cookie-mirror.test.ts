import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Cookie, CookiesSetDetails, Event } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CollabCookieSyncClient } from "../../src/main/native/cookie-import/collab-sync.js";
import {
  createSidebarCookieImportController,
  type SidebarCookieSessionLike,
} from "../../src/main/native/cookie-import/index.js";
import {
  LIVE_COOKIE_MIRROR_DEBOUNCE_MS,
  createLiveCookieMirror,
  type ElectronCookieChangeCause,
  type ElectronCookieChangedListener,
  type LiveCookieMirrorSessionLike,
} from "../../src/main/native/cookie-import/live-cookie-mirror.js";
import type { ExtractedCookie } from "../../src/main/native/cookie-import/types.js";
import type { CookieImportTaskRunner } from "../../src/main/native/cookie-import/worker-runner.js";

const fakeEvent = {} as Event;
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-live-mirror-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeCookie(overrides: Partial<Cookie> & { name: string; domain: string }): Cookie {
  return {
    value: "v",
    hostOnly: !overrides.domain.startsWith("."),
    path: "/",
    secure: true,
    httpOnly: true,
    session: false,
    sameSite: "lax",
    expirationDate: 1_900_000_000,
    ...overrides,
  };
}

function createFakeMirrorSession(initialCookies: Cookie[] = []) {
  const stored: Cookie[] = [...initialCookies];
  const listeners = new Set<ElectronCookieChangedListener>();

  const emitChange = (cookie: Cookie, cause: ElectronCookieChangeCause, removed: boolean): void => {
    for (const listener of [...listeners]) {
      listener(fakeEvent, cookie, cause, removed);
    }
  };

  const session: LiveCookieMirrorSessionLike & SidebarCookieSessionLike = {
    cookies: {
      async get() {
        return [...stored];
      },
      async set(details: CookiesSetDetails) {
        const domain = details.domain ?? new URL(details.url).hostname;
        const entry: Cookie = {
          name: details.name ?? "",
          value: details.value ?? "",
          domain,
          hostOnly: details.domain === undefined,
          path: details.path ?? "/",
          secure: details.secure ?? false,
          httpOnly: details.httpOnly ?? false,
          session: details.expirationDate === undefined,
          sameSite: details.sameSite ?? "unspecified",
          ...(details.expirationDate === undefined
            ? {}
            : { expirationDate: details.expirationDate }),
        };
        const idx = stored.findIndex((c) => c.name === entry.name && c.domain === entry.domain);
        if (idx >= 0) {
          emitChange(stored[idx]!, "overwrite", true);
          stored[idx] = entry;
        } else {
          stored.push(entry);
        }
        emitChange(entry, "explicit", false);
      },
      async remove(url: string, name: string) {
        const host = new URL(url).hostname;
        for (let i = stored.length - 1; i >= 0; i -= 1) {
          const item = stored[i]!;
          if (item.name === name && (item.domain ?? "").replace(/^\.+/, "") === host) {
            stored.splice(i, 1);
            emitChange(item, "explicit", true);
          }
        }
      },
      async flushStore() {},
      on(_event, listener) {
        listeners.add(listener);
      },
      removeListener(_event, listener) {
        listeners.delete(listener);
      },
    },
  };

  return {
    session,
    stored,
    listeners,
    emitChange,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("createLiveCookieMirror", () => {
  it("debounces multi-cookie login bursts into one replace:true sync per site", async () => {
    const fake = createFakeMirrorSession();
    const syncImportedCookies = vi.fn(async () => true);
    const clearImportedSite = vi.fn(async () => true);
    const mirror = createLiveCookieMirror({
      getSidebarSession: () => fake.session,
      collabSync: { syncImportedCookies, clearImportedSite },
      now: () => 1_800_000_000_000,
    });
    mirror.start();

    const c1 = makeCookie({ name: "oauth_state", domain: "github.com", value: "s1" });
    const c2 = makeCookie({ name: "user_session", domain: ".github.com", value: "s2" });
    const c3 = makeCookie({ name: "dotcom_user", domain: ".api.github.com", value: "alice" });
    fake.stored.push(c1, c2, c3);
    fake.emitChange(c1, "explicit", false);
    await vi.advanceTimersByTimeAsync(400);
    fake.emitChange(c2, "explicit", false);
    await vi.advanceTimersByTimeAsync(400);
    fake.emitChange(c3, "explicit", false);

    expect(syncImportedCookies).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(LIVE_COOKIE_MIRROR_DEBOUNCE_MS);
    expect(clearImportedSite).not.toHaveBeenCalled();
    expect(syncImportedCookies).toHaveBeenCalledTimes(1);
    expect(syncImportedCookies).toHaveBeenCalledWith(
      ["github.com"],
      [
        expect.objectContaining({ site: "github.com", hostKey: "github.com", name: "oauth_state" }),
        expect.objectContaining({
          site: "github.com",
          hostKey: ".github.com",
          name: "user_session",
        }),
        expect.objectContaining({
          site: "github.com",
          hostKey: ".api.github.com",
          name: "dotcom_user",
        }),
      ],
      { replace: true },
    );

    mirror.dispose();
  });

  it("ignores removed overwrite events without scheduling sync", async () => {
    const fake = createFakeMirrorSession([
      makeCookie({ name: "sid", domain: ".example.com", value: "old" }),
    ]);
    const syncImportedCookies = vi.fn(async () => true);
    const clearImportedSite = vi.fn(async () => true);
    const mirror = createLiveCookieMirror({
      getSidebarSession: () => fake.session,
      collabSync: { syncImportedCookies, clearImportedSite },
    });
    mirror.start();

    fake.emitChange(
      makeCookie({ name: "sid", domain: ".example.com", value: "old" }),
      "overwrite",
      true,
    );
    await vi.advanceTimersByTimeAsync(LIVE_COOKIE_MIRROR_DEBOUNCE_MS * 2);

    expect(syncImportedCookies).not.toHaveBeenCalled();
    expect(clearImportedSite).not.toHaveBeenCalled();

    mirror.dispose();
  });

  it("uses replace:true when logout deletes only the auth cookie and keeps analytics cookies", async () => {
    const analytics = makeCookie({
      name: "analytics_id",
      domain: ".example.com",
      value: "keep",
      httpOnly: false,
    });
    const auth = makeCookie({ name: "auth_token", domain: "example.com", value: "secret" });
    const fake = createFakeMirrorSession([analytics]);
    const syncImportedCookies = vi.fn(async () => true);
    const clearImportedSite = vi.fn(async () => true);
    const mirror = createLiveCookieMirror({
      getSidebarSession: () => fake.session,
      collabSync: { syncImportedCookies, clearImportedSite },
      now: () => 1_800_000_000_000,
    });
    mirror.start();

    fake.emitChange(auth, "explicit", true);
    await vi.advanceTimersByTimeAsync(LIVE_COOKIE_MIRROR_DEBOUNCE_MS);

    expect(clearImportedSite).not.toHaveBeenCalled();
    expect(syncImportedCookies).toHaveBeenCalledTimes(1);
    expect(syncImportedCookies).toHaveBeenCalledWith(
      ["example.com"],
      [expect.objectContaining({ site: "example.com", name: "analytics_id", value: "keep" })],
      { replace: true },
    );

    mirror.dispose();
  });

  it("calls clearImportedSite when all cookies for a site are removed or expired", async () => {
    const expired = makeCookie({
      name: "stale",
      domain: ".linear.app",
      expirationDate: 1_700_000_000,
    });
    const fake = createFakeMirrorSession([expired]);
    const syncImportedCookies = vi.fn(async () => true);
    const clearImportedSite = vi.fn(async () => true);
    const mirror = createLiveCookieMirror({
      getSidebarSession: () => fake.session,
      collabSync: { syncImportedCookies, clearImportedSite },
      now: () => 1_800_000_000_000,
    });
    mirror.start();

    fake.emitChange(makeCookie({ name: "session", domain: "linear.app" }), "explicit", true);
    await vi.advanceTimersByTimeAsync(LIVE_COOKIE_MIRROR_DEBOUNCE_MS);

    expect(syncImportedCookies).not.toHaveBeenCalled();
    expect(clearImportedSite).toHaveBeenCalledTimes(1);
    expect(clearImportedSite).toHaveBeenCalledWith("linear.app");

    mirror.dispose();
  });

  it("skips invalid domains, loopback hosts, and CodexHost's own home origin", async () => {
    const fake = createFakeMirrorSession();
    const syncImportedCookies = vi.fn(async () => true);
    const clearImportedSite = vi.fn(async () => true);
    const mirror = createLiveCookieMirror({
      getSidebarSession: () => fake.session,
      collabSync: { syncImportedCookies, clearImportedSite },
      getHomeOrigin: () => "https://codex.mycorp.com:8443",
    });
    mirror.start();

    for (const domain of [
      "",
      "localhost",
      "dev.localhost",
      "127.0.0.1",
      "[::1]",
      "::1",
      "co.uk",
      "codex.mycorp.com",
      ".mycorp.com",
      "other.mycorp.com",
    ]) {
      fake.emitChange(makeCookie({ name: "tok", domain }), "explicit", false);
    }

    await vi.advanceTimersByTimeAsync(LIVE_COOKIE_MIRROR_DEBOUNCE_MS * 2);
    expect(syncImportedCookies).not.toHaveBeenCalled();
    expect(clearImportedSite).not.toHaveBeenCalled();

    mirror.dispose();
  });

  it("caps queued dirty sites and keeps the most recent sites", async () => {
    const fake = createFakeMirrorSession();
    const syncImportedCookies = vi.fn<CollabCookieSyncClient["syncImportedCookies"]>(
      async () => true,
    );
    const clearImportedSite = vi.fn<CollabCookieSyncClient["clearImportedSite"]>(async () => true);
    const mirror = createLiveCookieMirror({
      getSidebarSession: () => fake.session,
      collabSync: { syncImportedCookies, clearImportedSite },
      maxDirtySites: 3,
      now: () => 1_800_000_000_000,
    });
    mirror.start();

    for (const site of ["one.com", "two.com", "three.com", "four.com"]) {
      const c = makeCookie({ name: "sid", domain: site });
      fake.stored.push(c);
      fake.emitChange(c, "explicit", false);
    }
    await vi.advanceTimersByTimeAsync(LIVE_COOKIE_MIRROR_DEBOUNCE_MS);

    expect(syncImportedCookies.mock.calls.map((call) => call[0])).toEqual([
      ["two.com"],
      ["three.com"],
      ["four.com"],
    ]);

    mirror.dispose();
  });

  it("suppresses echo pushes during explicit importSites and removeImportedSite", async () => {
    const dataDir = makeTempDir();
    const fake = createFakeMirrorSession();
    const syncImportedCookies = vi.fn(async () => true);
    const clearImportedSite = vi.fn(async () => true);
    const collabCookieSync = { syncImportedCookies, clearImportedSite };

    const mirror = createLiveCookieMirror({
      getSidebarSession: () => fake.session,
      collabSync: collabCookieSync,
      now: () => 1_800_000_000_000,
    });
    mirror.start();

    const extracted: ExtractedCookie[] = [
      {
        site: "github.com",
        hostKey: ".github.com",
        name: "user_session",
        value: "gh-val",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "lax",
        expirationDate: 1_900_000_000,
      },
    ];
    const runWorkerTask = (async (task: { kind: string }) => {
      if (task.kind === "extractCookies") {
        return {
          ok: true,
          data: {
            browserLabel: "Chrome",
            profileName: "Default",
            cookies: extracted,
            skippedCookieCount: 0,
          },
        };
      }
      return { ok: false, code: "failed", message: "unexpected" };
    }) as CookieImportTaskRunner;

    const controller = createSidebarCookieImportController(
      { dataDir },
      {
        getSidebarSession: () => fake.session,
        collabCookieSync,
        suppressMirrorSites: (sites) => mirror.suppressSites(sites),
        onCleanupSync: () => mirror.dispose(),
        runWorkerTask,
        now: () => 1_800_000_000_000,
      },
    );

    const importRes = await controller.importSites("chrome", "Default", ["github.com"]);
    expect(importRes.status).toBe("imported");
    await vi.advanceTimersByTimeAsync(LIVE_COOKIE_MIRROR_DEBOUNCE_MS * 2);
    expect(syncImportedCookies).toHaveBeenCalledTimes(1);
    expect(syncImportedCookies).toHaveBeenCalledWith(["github.com"], extracted);

    await controller.removeImportedSite("github.com");
    await vi.advanceTimersByTimeAsync(LIVE_COOKIE_MIRROR_DEBOUNCE_MS * 2);
    expect(clearImportedSite).toHaveBeenCalledTimes(1);
    expect(clearImportedSite).toHaveBeenCalledWith("github.com");

    // Subsequent manual login is no longer suppressed.
    const manualCookie = makeCookie({ name: "user_session", domain: ".github.com", value: "new" });
    fake.stored.push(manualCookie);
    fake.emitChange(manualCookie, "explicit", false);
    await vi.advanceTimersByTimeAsync(LIVE_COOKIE_MIRROR_DEBOUNCE_MS);
    expect(syncImportedCookies).toHaveBeenCalledTimes(2);
    expect(syncImportedCookies).toHaveBeenLastCalledWith(
      ["github.com"],
      [expect.objectContaining({ site: "github.com", name: "user_session", value: "new" })],
      { replace: true },
    );

    controller.cleanupSync?.();
    expect(fake.listeners.size).toBe(0);
  });

  it("removes the listener and cancels pending debounce timers on dispose", async () => {
    const fake = createFakeMirrorSession();
    const syncImportedCookies = vi.fn(async () => true);
    const clearImportedSite = vi.fn(async () => true);
    const mirror = createLiveCookieMirror({
      getSidebarSession: () => fake.session,
      collabSync: { syncImportedCookies, clearImportedSite },
    });
    mirror.start();
    mirror.start(); // idempotent
    expect(fake.listeners.size).toBe(1);

    const c = makeCookie({ name: "sid", domain: "github.com" });
    fake.stored.push(c);
    fake.emitChange(c, "explicit", false);

    mirror.dispose();
    expect(fake.listeners.size).toBe(0);

    await vi.advanceTimersByTimeAsync(LIVE_COOKIE_MIRROR_DEBOUNCE_MS * 2);
    expect(syncImportedCookies).not.toHaveBeenCalled();
    expect(clearImportedSite).not.toHaveBeenCalled();
  });
});
