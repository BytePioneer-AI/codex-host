import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { parseCliOptions, parseCodexHostUrl } from "../../src/main/core/cli.js";
import {
  EMBEDDED_HTML_CSP,
  buildEmbeddedResponseHeaders,
} from "../../src/main/core/embedded-protocol.js";
import {
  APP_ORIGIN,
  IPC_COMMAND_PERMISSIONS,
  LOADING_PATH,
  ONBOARDING_PATH,
  allowNavigation,
  applyHostRoute,
  authorizeIpcCommand,
  classifyNavigation,
  classifyNewWindow,
  classifyOriginTier,
  embeddedUrl,
  isAllowedShellPermission,
  isInPageSessionRoute,
  normalizeRegisteredOrigin,
  shouldDispatchInPageRoute,
  validHostRoute,
} from "../../src/main/core/security.js";
import { SHELL_IPC_COMMANDS, type ShellIpcCommand } from "../../src/shared/contracts.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-sec-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("cli option & codexhost:// URL parsing", () => {
  it("parses flags, preserves dataDir precedence, and ignores Chromium / macOS launch args", () => {
    const parsed = parseCliOptions(
      ["-psn_0_12345", "--disable-gpu", "--onboarding", "--data-dir", "/tmp/custom-data"],
      { HOME: "/Users/alice", CODEXHOST_DATA_DIR: "/tmp/env-data" },
      "darwin",
    );
    expect(parsed).toEqual({
      onboarding: true,
      tray: false,
      route: null,
      dataDir: "/tmp/custom-data",
      explicitDataDir: true,
    });

    const fallbackHome = parseCliOptions(
      [],
      { HOME: "/Users/alice", CODEXHOST_DATA_DIR: "rel" },
      "darwin",
    );
    expect(fallbackHome.dataDir).toBe("/Users/alice/.codexhost");
    expect(fallbackHome.explicitDataDir).toBe(false);

    expect(() =>
      parseCliOptions(["--onboarding", "--tray"], { HOME: "/Users/alice" }, "darwin"),
    ).toThrow();
    expect(() =>
      parseCliOptions(["--tray", "--route", "/?session=t1"], { HOME: "/Users/alice" }, "darwin"),
    ).toThrow();
    expect(() =>
      parseCliOptions(["--route", "/settings"], { HOME: "/Users/alice" }, "darwin"),
    ).toThrow();
    expect(() => parseCliOptions(["unexpected"], { HOME: "/Users/alice" }, "darwin")).toThrow();

    // Unknown Chromium / Electron internal flags (including under --tray) are skipped transparently
    const trayWithChromiumFlags = parseCliOptions(
      [
        "--tray",
        "--allow-file-access-from-files",
        "--force-renderer-accessibility",
        "--user-data-dir=/tmp/electron-profile",
        "--original-process-start-time=987654321",
        "--unknown-electron-switch",
      ],
      { HOME: "/Users/alice" },
      "darwin",
    );
    expect(trayWithChromiumFlags.tray).toBe(true);
    expect(trayWithChromiumFlags.onboarding).toBe(false);
    expect(trayWithChromiumFlags.route).toBeNull();
  });

  it("sets strict Content-Security-Policy header on embedded HTML responses only", () => {
    const htmlHeaders = buildEmbeddedResponseHeaders(".html");
    expect(htmlHeaders["content-type"]).toBe("text/html; charset=utf-8");
    expect(htmlHeaders["cache-control"]).toBe("no-store");
    expect(htmlHeaders["content-security-policy"]).toBe(EMBEDDED_HTML_CSP);
    expect(EMBEDDED_HTML_CSP).toContain("default-src 'self'");
    expect(EMBEDDED_HTML_CSP).toContain("script-src 'self'");
    expect(EMBEDDED_HTML_CSP).toContain("object-src 'none'");
    expect(EMBEDDED_HTML_CSP).toContain("base-uri 'none'");

    const jsHeaders = buildEmbeddedResponseHeaders(".js");
    expect(jsHeaders["content-security-policy"]).toBeUndefined();
  });

  it("parses valid codexhost://new links and rejects malformed/unsafe links", () => {
    const folder = makeTempDir();
    const url = new URL("codexhost://new");
    url.searchParams.set("path", folder);
    url.searchParams.set("agent", "claude-code");
    url.searchParams.set("model", "a/model");
    url.searchParams.set("prompt", "Review this.\nThen summarize.");

    const ok = parseCodexHostUrl(url.toString());
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      const target = new URL(ok.route, "http://127.0.0.1/");
      expect(target.searchParams.get("newSessionPath")).toBe(folder);
      expect(target.searchParams.get("newSessionHarness")).toBe("claude-code");
      expect(target.searchParams.get("newSessionModel")).toBe("a/model");
      expect(target.searchParams.get("newSessionPrompt")).toBe("Review this.\nThen summarize.");
    }

    for (const invalid of [
      "codexhost://new",
      "codexhost://new?path=relative/dir",
      "codexhost://new?path=/definitely/does/not/exist/codexhost",
      `codexhost://new?path=${encodeURIComponent(folder)}&agent=a&harness=b`,
      `codexhost://user:pass@new?path=${encodeURIComponent(folder)}`,
      `codexhost://new:1234?path=${encodeURIComponent(folder)}`,
      `https://new?path=${encodeURIComponent(folder)}`,
    ]) {
      expect(parseCodexHostUrl(invalid).ok, invalid).toBe(false);
    }
  });
});

describe("route validation & navigation classification", () => {
  const homeLogin = "http://127.0.0.1:4400/?token=secret";
  const remotePeer = normalizeRegisteredOrigin("https://mac.example.com/#token=abc");

  it("validates root-only host routes and preserves auth token", () => {
    expect(validHostRoute("/")).toBe(true);
    expect(validHostRoute("/?session=thread-1")).toBe(true);
    expect(validHostRoute("/#connect-devices")).toBe(true);
    expect(validHostRoute("/settings")).toBe(false);
    expect(validHostRoute("/?token=leak")).toBe(false);
    expect(validHostRoute("/?TOKEN=leak")).toBe(false);
    expect(applyHostRoute(homeLogin, "/?session=thread-1")).toBe(
      "http://127.0.0.1:4400/?session=thread-1&token=secret",
    );

    expect(isInPageSessionRoute("/?session=t1#sidechat=sc1")).toBe(true);
    expect(isInPageSessionRoute("/?room=r1")).toBe(true);
    expect(isInPageSessionRoute("/?session=t1&newSessionPath=%2Ftmp")).toBe(false);
    expect(
      shouldDispatchInPageRoute(
        { kind: "web" },
        true,
        "http://127.0.0.1:4400/?session=old",
        homeLogin,
        "/?session=new",
      ),
    ).toBe(true);
    expect(
      shouldDispatchInPageRoute({ kind: "web" }, true, homeLogin, homeLogin, "/?session=new"),
    ).toBe(false);
  });

  it("classifies navigation and new windows strictly across protocols and origins", () => {
    expect(classifyNavigation(embeddedUrl(ONBOARDING_PATH), homeLogin, null)).toBe("embedded");
    expect(classifyNavigation(embeddedUrl(LOADING_PATH, "status=starting"), homeLogin, null)).toBe(
      "embedded",
    );
    expect(classifyNavigation(`${APP_ORIGIN}/untrusted.html`, homeLogin, null)).toBe("block");
    expect(classifyNavigation("http://127.0.0.1:4400/?session=1", homeLogin, null)).toBe("web");
    expect(classifyNavigation("https://mac.example.com/?session=1", homeLogin, remotePeer)).toBe(
      "web",
    );
    expect(classifyNavigation("https://example.com/", homeLogin, remotePeer)).toBe("browser");
    expect(classifyNavigation("file:///etc/passwd", homeLogin, remotePeer)).toBe("block");
    expect(classifyNavigation("javascript:alert(1)", homeLogin, remotePeer)).toBe("block");
    expect(classifyNavigation("data:text/html,<script>1</script>", homeLogin, remotePeer)).toBe(
      "block",
    );
    expect(
      classifyNavigation("http://127.0.0.1:4400/api/file?path=/tmp/a.png", homeLogin, null),
    ).toBe("web_preview_resource");
    expect(
      classifyNavigation(
        "http://127.0.0.1:4400/api/preview-images/pv-0123456789abcdef/handle0123456789abcd",
        homeLogin,
        null,
      ),
    ).toBe("web_preview_resource");
    expect(
      classifyNavigation("http://127.0.0.1:4400/api/preview-images/register", homeLogin, null),
    ).toBe("web");

    expect(classifyNewWindow("blob:http://127.0.0.1:4400/uuid-1", homeLogin, null)).toBe(
      "preview_window",
    );
    expect(classifyNewWindow("blob:http://127.0.0.1:4400/uuid-1", null, null)).toBe("deny");
    expect(classifyNewWindow("https://docs.example.com", homeLogin, null)).toBe("browser");
    expect(classifyNewWindow("http://127.0.0.1:4400/index.html", homeLogin, null)).toBe("main_web");
    expect(classifyNewWindow("http://127.0.0.1:4400/api/ch/v1/threads", homeLogin, null)).toBe(
      "deny",
    );
    expect(classifyNewWindow("file:///etc/passwd", homeLogin, null)).toBe("deny");
    expect(classifyNewWindow("javascript:void(0)", homeLogin, null)).toBe("deny");
    expect(classifyNewWindow("data:image/png;base64,abc", homeLogin, null)).toBe("deny");

    // In-flight pending remote switch is allowed through will-navigate without changing activeOrigin
    expect(
      allowNavigation({ kind: "web" }, homeLogin, null, remotePeer, "https://mac.example.com/"),
    ).toBe("web");
    // While in loading state, stale Web redirects must be blocked
    expect(
      allowNavigation(
        { kind: "loading", status: "reconnecting", message: null },
        homeLogin,
        null,
        null,
        "http://127.0.0.1:4400/",
      ),
    ).toBe("block");
  });
});

describe("three-tier origin IPC permission matrix", () => {
  const homeLogin = "http://127.0.0.1:4400/?token=secret";
  const remoteOrigin = "https://remote-peer.example.com/";
  const homePrivilegedCommands: ShellIpcCommand[] = [
    "host_switch_navigate",
    "window_allow_foreground",
    "window_set_media_activity",
    "window_set_memory_draft",
    "resolve_host_route_dispatch",
    "startup_diagnostic_report",
    "memory_diagnostic_report",
    "menu_bar_icon_get",
    "menu_bar_icon_set",
    "notification_take_click",
    "notification_get_state",
    "notification_request_permission",
    "notification_set_enabled",
    "notification_set_mode",
    "notification_set_sound",
    "notification_preview_sound",
    "notification_pick_sound_file",
    "notification_set_badge_count",
    "notification_send",
    "notification_stream_handoff",
    "notification_open_settings",
    "download_start",
    "download_cancel",
    "download_reveal",
    "codex_desktop_installed",
    "open_codex_desktop",
    "sidebar_browser_ensure",
    "sidebar_browser_navigate",
    "sidebar_browser_set_bounds",
    "sidebar_browser_nav_action",
    "sidebar_browser_close",
    "sidebar_browser_import_list_sources",
    "sidebar_browser_import_list_sites",
    "sidebar_browser_import_run",
    "sidebar_browser_import_cancel",
    "sidebar_browser_import_manage",
    "sidebar_browser_import_find_offer",
    "list_system_fonts",
  ];

  it("covers every command in SHELL_IPC_COMMANDS", () => {
    expect(Object.keys(IPC_COMMAND_PERMISSIONS).sort()).toEqual([...SHELL_IPC_COMMANDS].sort());
  });

  it("allows embedded commands only on matching embedded pages and blocks privileged commands", () => {
    const onboardingCtx = {
      page: { kind: "onboarding" } as const,
      homeLogin: null,
      activeOrigin: null,
      isMainWindow: true,
    };
    const onboardingUrl = embeddedUrl(ONBOARDING_PATH);
    expect(classifyOriginTier(onboardingUrl, onboardingCtx)).toBe("embedded");
    expect(authorizeIpcCommand("choose_surface", onboardingUrl, onboardingCtx).ok).toBe(true);
    expect(authorizeIpcCommand("get_state", onboardingUrl, onboardingCtx).ok).toBe(true);
    expect(authorizeIpcCommand("window_zoom_get", onboardingUrl, onboardingCtx).ok).toBe(true);
    expect(authorizeIpcCommand("host_switch_state", onboardingUrl, onboardingCtx).ok).toBe(false);
    expect(authorizeIpcCommand("download_start", onboardingUrl, onboardingCtx).ok).toBe(false);
    // Loading page URL while page state is onboarding is untrusted
    expect(classifyOriginTier(embeddedUrl(LOADING_PATH), onboardingCtx)).toBe("untrusted");
  });

  it("allows all HomeWeb privileged commands only on the authenticated home origin in main window", () => {
    const homeCtx = {
      page: { kind: "web" } as const,
      homeLogin,
      activeOrigin: null,
      isMainWindow: true,
    };
    const homeUrl = "http://127.0.0.1:4400/?session=s1";
    expect(classifyOriginTier(homeUrl, homeCtx)).toBe("home_web");
    for (const cmd of homePrivilegedCommands) {
      expect(authorizeIpcCommand(cmd, homeUrl, homeCtx).ok, cmd).toBe(true);
    }
    expect(authorizeIpcCommand("host_switch_navigate", homeUrl, homeCtx).ok).toBe(true);
    expect(authorizeIpcCommand("choose_surface", homeUrl, homeCtx).ok).toBe(false);
  });

  it("blocks EVERY HomeWeb privileged command when switched to a remote Peer (active_web)", () => {
    const remoteCtx = {
      page: { kind: "web" } as const,
      homeLogin,
      activeOrigin: remoteOrigin,
      isMainWindow: true,
    };
    const remoteUrl = "https://remote-peer.example.com/?session=remote-1";
    expect(classifyOriginTier(remoteUrl, remoteCtx)).toBe("active_web");

    for (const cmd of homePrivilegedCommands) {
      expect(authorizeIpcCommand(cmd, remoteUrl, remoteCtx).ok, `must block ${cmd}`).toBe(false);
    }
    // Host switch state / return home and window chrome remain allowed on active_web
    expect(authorizeIpcCommand("host_switch_state", remoteUrl, remoteCtx).ok).toBe(true);
    expect(authorizeIpcCommand("host_switch_navigate", remoteUrl, remoteCtx).ok).toBe(false);
    expect(authorizeIpcCommand("host_switch_return_home", remoteUrl, remoteCtx).ok).toBe(true);
    expect(authorizeIpcCommand("window_zoom_step", remoteUrl, remoteCtx).ok).toBe(true);
    expect(authorizeIpcCommand("window_open_session", remoteUrl, remoteCtx).ok).toBe(true);
  });

  it("enforces strict home_web main-frame audio-only browser permissions", () => {
    const homeCtx = {
      page: { kind: "web" } as const,
      homeLogin,
      activeOrigin: null,
      isMainWindow: true,
    };
    const remoteCtx = {
      page: { kind: "web" } as const,
      homeLogin,
      activeOrigin: remoteOrigin,
      isMainWindow: true,
    };
    const homeUrl = "http://127.0.0.1:4400/?session=s1";
    const remoteUrl = "https://remote-peer.example.com/?session=r1";

    // Local home_web main frame audio capture is allowed
    expect(
      isAllowedShellPermission({
        permission: "media",
        pageUrl: homeUrl,
        details: {
          isMainFrame: true,
          requestingUrl: homeUrl,
          securityOrigin: "http://127.0.0.1:4400",
          mediaTypes: ["audio"],
        },
        context: homeCtx,
      }),
    ).toBe(true);
    expect(
      isAllowedShellPermission({
        permission: "media",
        pageUrl: homeUrl,
        requestingOrigin: "http://127.0.0.1:4400",
        details: {
          isMainFrame: true,
          mediaType: "audio",
        },
        context: homeCtx,
      }),
    ).toBe(true);
    expect(
      isAllowedShellPermission({
        permission: "audioCapture",
        pageUrl: homeUrl,
        requestingOrigin: "http://127.0.0.1:4400",
        details: { isMainFrame: true },
        context: homeCtx,
      }),
    ).toBe(true);

    // Untyped media requests (missing/null/empty mediaTypes and mediaType) are denied by default
    expect(
      isAllowedShellPermission({
        permission: "media",
        pageUrl: homeUrl,
        requestingOrigin: "http://127.0.0.1:4400",
        details: {
          isMainFrame: true,
          requestingUrl: homeUrl,
        },
        context: homeCtx,
      }),
    ).toBe(false);
    expect(
      isAllowedShellPermission({
        permission: "media",
        pageUrl: homeUrl,
        requestingOrigin: "http://127.0.0.1:4400",
        details: {
          isMainFrame: true,
          requestingUrl: homeUrl,
          mediaTypes: null,
          mediaType: null,
        },
        context: homeCtx,
      }),
    ).toBe(false);
    expect(
      isAllowedShellPermission({
        permission: "media",
        pageUrl: homeUrl,
        requestingOrigin: "http://127.0.0.1:4400",
        details: {
          isMainFrame: true,
          mediaTypes: [],
        },
        context: homeCtx,
      }),
    ).toBe(false);
    expect(
      isAllowedShellPermission({
        permission: "media",
        pageUrl: homeUrl,
        requestingOrigin: "http://127.0.0.1:4400",
        details: {
          isMainFrame: true,
          mediaType: "",
        },
        context: homeCtx,
      }),
    ).toBe(false);

    // Video, mixed audio+video, subframes, and non-media permissions are denied even on home_web
    expect(
      isAllowedShellPermission({
        permission: "media",
        pageUrl: homeUrl,
        details: {
          isMainFrame: true,
          requestingUrl: homeUrl,
          mediaTypes: ["video"],
        },
        context: homeCtx,
      }),
    ).toBe(false);
    expect(
      isAllowedShellPermission({
        permission: "media",
        pageUrl: homeUrl,
        details: {
          isMainFrame: true,
          requestingUrl: homeUrl,
          mediaTypes: ["audio", "video"],
        },
        context: homeCtx,
      }),
    ).toBe(false);
    expect(
      isAllowedShellPermission({
        permission: "media",
        pageUrl: homeUrl,
        requestingOrigin: "http://127.0.0.1:4400",
        details: { isMainFrame: true, mediaType: "video" },
        context: homeCtx,
      }),
    ).toBe(false);
    expect(
      isAllowedShellPermission({
        permission: "media",
        pageUrl: homeUrl,
        requestingOrigin: "http://127.0.0.1:4400",
        details: { isMainFrame: false, mediaTypes: ["audio"] },
        context: homeCtx,
      }),
    ).toBe(false);
    expect(
      isAllowedShellPermission({
        permission: "geolocation",
        pageUrl: homeUrl,
        requestingOrigin: "http://127.0.0.1:4400",
        details: { isMainFrame: true },
        context: homeCtx,
      }),
    ).toBe(false);

    // Remote Peer active_web is denied all media permissions
    expect(
      isAllowedShellPermission({
        permission: "media",
        pageUrl: remoteUrl,
        requestingOrigin: "https://remote-peer.example.com",
        details: {
          isMainFrame: true,
          requestingUrl: remoteUrl,
          mediaTypes: ["audio"],
        },
        context: remoteCtx,
      }),
    ).toBe(false);
    expect(
      isAllowedShellPermission({
        permission: "media",
        pageUrl: remoteUrl,
        requestingOrigin: "https://remote-peer.example.com",
        details: {
          isMainFrame: true,
          mediaType: "audio",
        },
        context: remoteCtx,
      }),
    ).toBe(false);
  });

  it("allows clipboard and fullscreen on home_web/active_web main frame and clipboard-sanitized-write on embedded only", () => {
    const homeCtx = {
      page: { kind: "web" } as const,
      homeLogin,
      activeOrigin: null,
      isMainWindow: true,
    };
    const remoteCtx = {
      page: { kind: "web" } as const,
      homeLogin,
      activeOrigin: remoteOrigin,
      isMainWindow: true,
    };
    const onboardingCtx = {
      page: { kind: "onboarding" } as const,
      homeLogin: null,
      activeOrigin: null,
      isMainWindow: true,
    };
    const homeUrl = "http://127.0.0.1:4400/?session=s1";
    const remoteUrl = "https://remote-peer.example.com/?session=r1";
    const onboardingUrl = embeddedUrl(ONBOARDING_PATH);

    for (const perm of ["clipboard-sanitized-write", "clipboard-read", "fullscreen"]) {
      // Main frame on home_web and active_web is allowed when same-origin
      expect(
        isAllowedShellPermission({
          permission: perm,
          pageUrl: homeUrl,
          requestingOrigin: "http://127.0.0.1:4400",
          details: {
            isMainFrame: true,
            requestingUrl: homeUrl,
            securityOrigin: "http://127.0.0.1:4400",
          },
          context: homeCtx,
        }),
        `home_web ${perm}`,
      ).toBe(true);

      expect(
        isAllowedShellPermission({
          permission: perm,
          pageUrl: remoteUrl,
          requestingOrigin: "https://remote-peer.example.com",
          details: {
            isMainFrame: true,
            requestingUrl: remoteUrl,
            securityOrigin: "https://remote-peer.example.com",
          },
          context: remoteCtx,
        }),
        `active_web ${perm}`,
      ).toBe(true);

      // Subframes are denied
      expect(
        isAllowedShellPermission({
          permission: perm,
          pageUrl: homeUrl,
          requestingOrigin: "http://127.0.0.1:4400",
          details: { isMainFrame: false, requestingUrl: homeUrl },
          context: homeCtx,
        }),
        `subframe ${perm}`,
      ).toBe(false);

      // Cross-origin requestingOrigin / securityOrigin / requestingUrl / embeddingOrigin is denied
      expect(
        isAllowedShellPermission({
          permission: perm,
          pageUrl: homeUrl,
          requestingOrigin: "https://evil.example.com",
          details: { isMainFrame: true, requestingUrl: homeUrl },
          context: homeCtx,
        }),
        `cross-origin requestingOrigin ${perm}`,
      ).toBe(false);
      expect(
        isAllowedShellPermission({
          permission: perm,
          pageUrl: remoteUrl,
          requestingOrigin: "https://remote-peer.example.com",
          details: {
            isMainFrame: true,
            securityOrigin: "https://evil.example.com",
            requestingUrl: remoteUrl,
          },
          context: remoteCtx,
        }),
        `cross-origin securityOrigin ${perm}`,
      ).toBe(false);
      expect(
        isAllowedShellPermission({
          permission: perm,
          pageUrl: homeUrl,
          requestingOrigin: "http://127.0.0.1:4400",
          details: {
            isMainFrame: true,
            embeddingOrigin: "https://evil.example.com",
          },
          context: homeCtx,
        }),
        `cross-origin embeddingOrigin ${perm}`,
      ).toBe(false);
    }

    // Embedded onboarding page: clipboard-sanitized-write allowed, clipboard-read/fullscreen/media denied
    expect(
      isAllowedShellPermission({
        permission: "clipboard-sanitized-write",
        pageUrl: onboardingUrl,
        requestingOrigin: APP_ORIGIN,
        details: {
          isMainFrame: true,
          requestingUrl: onboardingUrl,
          securityOrigin: APP_ORIGIN,
        },
        context: onboardingCtx,
      }),
    ).toBe(true);
    expect(
      isAllowedShellPermission({
        permission: "clipboard-sanitized-write",
        pageUrl: onboardingUrl,
        requestingOrigin: "https://evil.example.com",
        details: { isMainFrame: true, requestingUrl: onboardingUrl },
        context: onboardingCtx,
      }),
    ).toBe(false);
    for (const deniedOnEmbedded of ["clipboard-read", "fullscreen", "media", "audioCapture"]) {
      expect(
        isAllowedShellPermission({
          permission: deniedOnEmbedded,
          pageUrl: onboardingUrl,
          requestingOrigin: APP_ORIGIN,
          details: { isMainFrame: true, requestingUrl: onboardingUrl, mediaTypes: ["audio"] },
          context: onboardingCtx,
        }),
        `embedded ${deniedOnEmbedded}`,
      ).toBe(false);
    }

    // Other sensitive permissions remain denied everywhere
    for (const denied of ["notifications", "pointerLock", "midi", "hid", "geolocation"]) {
      expect(
        isAllowedShellPermission({
          permission: denied,
          pageUrl: homeUrl,
          requestingOrigin: "http://127.0.0.1:4400",
          details: { isMainFrame: true, requestingUrl: homeUrl },
          context: homeCtx,
        }),
        `denied ${denied}`,
      ).toBe(false);
    }
  });

  it("restricts session windows and rejects untrusted / userinfo / preview media frames", () => {
    const sessionCtx = {
      page: { kind: "web" } as const,
      homeLogin,
      activeOrigin: homeLogin,
      isMainWindow: false,
    };
    const homeUrl = "http://127.0.0.1:4400/?session=s2";
    expect(authorizeIpcCommand("window_zoom_set", homeUrl, sessionCtx).ok).toBe(true);
    expect(authorizeIpcCommand("window_open_session", homeUrl, sessionCtx).ok).toBe(true);
    expect(authorizeIpcCommand("shortcut_recording_set", homeUrl, sessionCtx).ok).toBe(true);
    expect(authorizeIpcCommand("host_switch_navigate", homeUrl, sessionCtx).ok).toBe(false);
    expect(authorizeIpcCommand("download_start", homeUrl, sessionCtx).ok).toBe(false);

    const homeCtx = {
      page: { kind: "web" } as const,
      homeLogin,
      activeOrigin: remoteOrigin,
      isMainWindow: true,
    };
    for (const badUrl of [
      "https://evil.example.com/",
      "http://user:pass@127.0.0.1:4400/",
      "http://127.0.0.1:4400/api/file?path=/tmp/pic.png",
      "file:///etc/passwd",
      "javascript:alert(1)",
    ]) {
      expect(classifyOriginTier(badUrl, homeCtx), badUrl).toBe("untrusted");
      for (const cmd of SHELL_IPC_COMMANDS) {
        expect(authorizeIpcCommand(cmd, badUrl, homeCtx).ok, `${cmd} on ${badUrl}`).toBe(false);
      }
    }
  });
});
