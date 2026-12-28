import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import type { Cookie, CookiesSetDetails } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createCollabCookieSyncClient,
  extractedCookieToCollabInput,
} from "../../src/main/native/cookie-import/collab-sync.js";
import {
  createSidebarCookieImportController,
  type SidebarCookieSessionLike,
} from "../../src/main/native/cookie-import/index.js";
import type { ExtractedCookie } from "../../src/main/native/cookie-import/types.js";
import type { CookieImportTaskRunner } from "../../src/main/native/cookie-import/worker-runner.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-collab-sync-test-"));
  tempDirs.push(dir);
  return dir;
}

function createFakeCookieSession() {
  const stored: Cookie[] = [];
  const setCalls: CookiesSetDetails[] = [];
  const removeCalls: Array<{ url: string; name: string }> = [];
  const session: SidebarCookieSessionLike = {
    cookies: {
      async get() {
        return [...stored];
      },
      async set(details) {
        setCalls.push(details);
        stored.push({
          name: details.name ?? "",
          value: details.value ?? "",
          domain: details.domain ?? new URL(details.url).hostname,
          hostOnly: details.domain === undefined,
          path: details.path ?? "/",
          secure: details.secure ?? false,
          httpOnly: details.httpOnly ?? false,
          session: details.expirationDate === undefined,
          sameSite: details.sameSite ?? "unspecified",
          ...(details.expirationDate === undefined
            ? {}
            : { expirationDate: details.expirationDate }),
        });
      },
      async remove(url, name) {
        removeCalls.push({ url, name });
      },
      async flushStore() {},
    },
  };
  return { session, stored, setCalls, removeCalls };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("extractedCookieToCollabInput", () => {
  it("maps host-only, dot-domain, __Host-, session, and sameSite cookies accurately", () => {
    const hostCookie = extractedCookieToCollabInput({
      site: "github.com",
      hostKey: ".github.com",
      name: "__Host-session",
      value: "s1",
      path: "/sub",
      secure: false,
      httpOnly: true,
      sameSite: "lax",
    });
    expect(hostCookie).toEqual({
      site: "github.com",
      name: "__Host-session",
      value: "s1",
      domain: "github.com",
      hostOnly: true,
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    });

    const dotCookie = extractedCookieToCollabInput({
      site: "example.com",
      hostKey: ".example.com",
      name: "prefs",
      value: "v2",
      path: "/",
      secure: false,
      httpOnly: false,
      sameSite: "no_restriction",
      expirationDate: 1_900_000_000,
    });
    expect(dotCookie).toEqual({
      site: "example.com",
      name: "prefs",
      value: "v2",
      domain: ".example.com",
      hostOnly: false,
      path: "/",
      secure: false,
      httpOnly: false,
      expires: 1_900_000_000,
    });
  });
});

describe("createCollabCookieSyncClient", () => {
  it("posts sync and clear payloads with Bearer token and no Origin header", async () => {
    const received: Array<{
      method: string | undefined;
      url: string | undefined;
      auth: string | undefined;
      origin: string | undefined;
      body: unknown;
    }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push({
          method: req.method,
          url: req.url,
          auth: req.headers.authorization,
          origin: req.headers.origin,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const warn = vi.fn();
      const client = createCollabCookieSyncClient({
        getHomeLogin: () => `http://127.0.0.1:${String(port)}/?token=local-secret-tok`,
        logger: { warn },
      });
      const cookie: ExtractedCookie = {
        site: "github.com",
        hostKey: ".github.com",
        name: "user_session",
        value: "super-secret-cookie-value",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "strict",
      };
      expect(await client.syncImportedCookies(["github.com"], [cookie])).toBe(true);
      expect(await client.syncImportedCookies(["github.com"], [cookie], { replace: true })).toBe(
        true,
      );
      expect(await client.clearImportedSite("github.com")).toBe(true);
      expect(warn).not.toHaveBeenCalled();

      expect(received).toHaveLength(3);
      expect((received[0]!.body as Record<string, unknown>).replace).toBeUndefined();
      expect(received[0]).toMatchObject({
        method: "POST",
        url: "/api/sidebar-browser/cookies",
        auth: "Bearer local-secret-tok",
        origin: undefined,
        body: {
          action: "sync",
          sites: ["github.com"],
          cookies: [
            {
              site: "github.com",
              name: "user_session",
              value: "super-secret-cookie-value",
              domain: ".github.com",
              hostOnly: false,
              path: "/",
              secure: true,
              httpOnly: true,
              sameSite: "Strict",
            },
          ],
        },
      });
      expect(received[1]).toMatchObject({
        method: "POST",
        url: "/api/sidebar-browser/cookies",
        auth: "Bearer local-secret-tok",
        origin: undefined,
        body: {
          action: "sync",
          sites: ["github.com"],
          replace: true,
        },
      });
      expect(received[2]).toMatchObject({
        method: "POST",
        url: "/api/sidebar-browser/cookies",
        auth: "Bearer local-secret-tok",
        origin: undefined,
        body: { action: "clear", site: "github.com" },
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refuses non-loopback homeLogin and degrades gracefully without leaking secrets", async () => {
    const warn = vi.fn();
    const requestImpl = vi.fn() as unknown as typeof http.request;
    const client = createCollabCookieSyncClient({
      getHomeLogin: () => "https://remote.example.com/?token=never-leak-this-token",
      requestImpl,
      logger: { warn },
    });
    const ok = await client.syncImportedCookies(
      ["github.com"],
      [
        {
          site: "github.com",
          hostKey: ".github.com",
          name: "secret_cookie_name",
          value: "never-leak-this-value",
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "lax",
        },
      ],
    );
    expect(ok).toBe(false);
    expect(requestImpl).not.toHaveBeenCalled();
    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).not.toContain("never-leak-this-token");
    expect(logged).not.toContain("never-leak-this-value");
    expect(logged).not.toContain("secret_cookie_name");
  });

  it("degrades gracefully when the local web server returns 500 or is unreachable", async () => {
    const warn = vi.fn();
    const server = http.createServer((_req, res) => {
      res.writeHead(500);
      res.end("boom");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const client = createCollabCookieSyncClient({
        getHomeLogin: () => `http://127.0.0.1:${String(port)}/?token=tok-secret`,
        logger: { warn },
      });
      const ok = await client.syncImportedCookies(
        ["github.com"],
        [
          {
            site: "github.com",
            hostKey: "github.com",
            name: "sid",
            value: "val-secret",
            path: "/",
            secure: true,
            httpOnly: true,
            sameSite: "lax",
          },
        ],
      );
      expect(ok).toBe(false);
      const logged = warn.mock.calls.flat().join(" ");
      expect(logged).toContain("HTTP 500");
      expect(logged).not.toContain("tok-secret");
      expect(logged).not.toContain("val-secret");
      expect(logged).not.toContain("sid");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("createSidebarCookieImportController collab sync wiring", () => {
  it("syncs imported cookies and clears removed sites even if collab sync rejects", async () => {
    const dataDir = makeTempDir();
    const fake = createFakeCookieSession();
    const extracted: ExtractedCookie[] = [
      {
        site: "github.com",
        hostKey: ".github.com",
        name: "user_session",
        value: "gh-secret",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "lax",
      },
    ];
    const syncImportedCookies = vi.fn(async () => {
      throw new Error("sync down");
    });
    const clearImportedSite = vi.fn(async () => {
      throw new Error("clear down");
    });

    const runWorkerTask = (async (task: Parameters<CookieImportTaskRunner>[0]) => {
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
        collabCookieSync: { syncImportedCookies, clearImportedSite },
        runWorkerTask,
      },
    );

    const importResult = await controller.importSites("chrome", "Default", ["github.com"]);
    expect(importResult.status).toBe("imported");
    expect(importResult.importedSites).toEqual(["github.com"]);
    expect(fake.setCalls).toHaveLength(1);
    expect(syncImportedCookies).toHaveBeenCalledTimes(1);
    expect(syncImportedCookies).toHaveBeenCalledWith(["github.com"], extracted);

    const remaining = await controller.removeImportedSite("github.com");
    expect(remaining).toEqual([]);
    expect(fake.removeCalls).toHaveLength(1);
    expect(clearImportedSite).toHaveBeenCalledTimes(1);
    expect(clearImportedSite).toHaveBeenCalledWith("github.com");
  });
});
