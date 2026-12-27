import { describe, expect, it } from "vitest";
import { detectEnvironment } from "../src/client/dom.ts";

function makeDocument(options?: {
  platform?: string;
  tauriShell?: boolean;
  codexhostShell?: boolean;
  defaultView?: Record<string, unknown>;
}): Document {
  return {
    documentElement: {
      dataset: options?.platform === undefined ? {} : { platform: options.platform },
      hasAttribute: (name: string) =>
        (name === "data-tauri-shell" && Boolean(options?.tauriShell)) ||
        (name === "data-codexhost-shell" && Boolean(options?.codexhostShell)),
    },
    defaultView: options?.defaultView ?? {},
  } as unknown as Document;
}

describe("detectEnvironment", () => {
  it("resolves plain Windows browsers as web runtime even if a stale data-platform attribute is present", () => {
    const navigator = { platform: "Win32" } as Navigator;

    expect(detectEnvironment(makeDocument(), navigator)).toEqual({
      runtime: "web",
      platform: "windows",
    });
    expect(detectEnvironment(makeDocument({ platform: "win32" }), navigator)).toEqual({
      runtime: "web",
      platform: "windows",
    });
  });

  it("resolves Electron desktop sessions with a desktop bridge as desktop runtime", () => {
    const navigator = { platform: "Win32" } as Navigator;

    expect(
      detectEnvironment(
        makeDocument({ platform: "win32", defaultView: { dshDesktop: {} } }),
        navigator,
      ),
    ).toEqual({
      runtime: "desktop",
      platform: "windows",
    });
    expect(
      detectEnvironment(makeDocument({ platform: "darwin", defaultView: { dshDesktopBoot: {} } }), {
        platform: "MacIntel",
      } as Navigator),
    ).toEqual({
      runtime: "desktop",
      platform: "macos",
    });
  });

  it("keeps CodexHost desktop shells on web runtime even when data-platform is stamped", () => {
    expect(
      detectEnvironment(
        makeDocument({ platform: "darwin", tauriShell: true, defaultView: { dshDesktop: {} } }),
        { platform: "MacIntel" } as Navigator,
      ),
    ).toEqual({
      runtime: "web",
      platform: "macos",
    });
    expect(
      detectEnvironment(
        makeDocument({ platform: "darwin", codexhostShell: true, defaultView: { dshDesktop: {} } }),
        { platform: "MacIntel" } as Navigator,
      ),
    ).toEqual({
      runtime: "web",
      platform: "macos",
    });
  });
});
