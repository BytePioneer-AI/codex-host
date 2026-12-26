import { Context } from "@deepseek-ai/cordis";
import Loader from "@deepseek-ai/cordis-plugin-loader";
import { describe, expect, it, vi } from "vitest";
import {
  assertEntriesActive,
  bootStaticBuiltins,
  loadDeferredBuiltins,
} from "../src/boot-client.ts";
import { FIBER_STATE } from "../src/loader-status.ts";
import { LocaleRuntime } from "../../locale/src/client/index.ts";
import bowser from "../../../../apps/web/src/bowser-stub.ts";

describe("assertEntriesActive", () => {
  it("includes the captured error message when a real Cordis plugin fiber fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const ctx = new Context();
      await ctx.plugin(Loader);
      const pluginId = "@deepseek-ai/dsh-client-ui-workspace";
      const brokenPlugin = {
        name: "broken-workspace",
        apply() {
          throw new TypeError("AbortSignal.any is not a function");
        },
      };

      ctx.loader.internal = {
        import: async () => brokenPlugin,
      } as never;

      await ctx.loader.create({ name: pluginId });
      await ctx.loader.await();

      expect(() =>
        assertEntriesActive(ctx, { importError: () => undefined }, new Set([pluginId])),
      ).toThrowError(
        `web boot: 1 entry did not activate\n${pluginId}: failed: AbortSignal.any is not a function`,
      );

      await ctx.fiber.dispose();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("falls back to bare failed when a failed fiber has no captured error object", () => {
    const fakeCtx = {
      get: () => undefined,
      loader: {
        entries: () => [
          {
            options: { name: "@deepseek-ai/dsh-client-ui-workspace" },
            fiber: {
              state: FIBER_STATE.FAILED,
              inject: {},
            },
          },
          {
            options: { name: "@deepseek-ai/dsh-client-ui-string-error" },
            fiber: {
              state: FIBER_STATE.FAILED,
              inject: {},
              _error: "plain failure reason",
            },
          },
          {
            options: { name: "@deepseek-ai/dsh-client-ui-empty-error" },
            fiber: {
              state: FIBER_STATE.FAILED,
              inject: {},
              _error: new RangeError(),
            },
          },
          {
            options: { name: "@deepseek-ai/dsh-client-ui-null-proto-error" },
            fiber: {
              state: FIBER_STATE.FAILED,
              inject: {},
              _error: Object.create(null) as unknown,
            },
          },
        ],
      },
    } as unknown as Context;

    expect(() => assertEntriesActive(fakeCtx, { importError: () => undefined })).toThrowError(
      [
        "web boot: 4 entries did not activate",
        "@deepseek-ai/dsh-client-ui-workspace: failed",
        "@deepseek-ai/dsh-client-ui-string-error: failed: plain failure reason",
        "@deepseek-ai/dsh-client-ui-empty-error: failed: RangeError",
        "@deepseek-ai/dsh-client-ui-null-proto-error: failed",
      ].join("\n"),
    );
  });
});

describe("unified static & deferred built-in boot", () => {
  it("activates eager built-in plugins statically, loads deferred plugins lazily with failure isolation, and delegates external ids to fallback", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const ctx = new Context();
      const activated: string[] = [];
      const deferredLoad = vi.fn(async () => ({
        name: "deferred-ok",
        apply() {
          activated.push("deferred-ok");
        },
      }));
      const deferredBrokenLoad = vi.fn(async () => {
        throw new Error("chunk failed");
      });

      const internal = await bootStaticBuiltins({
        ctx,
        eager: [
          {
            id: "@deepseek-ai/dsh-client-ui-renderer",
            module: {
              name: "eager-renderer",
              apply() {
                activated.push("eager-renderer");
              },
            },
          },
        ],
        deferred: [
          { id: "@deepseek-ai/dsh-client-ui-sidebar-right", load: deferredLoad },
          { id: "@deepseek-ai/dsh-client-ui-sidebar-files", load: deferredBrokenLoad },
        ],
      });

      // Deferred loaders must NOT execute during Tier-0 boot.
      expect(activated).toEqual(["eager-renderer"]);
      expect(deferredLoad).not.toHaveBeenCalled();
      expect(deferredBrokenLoad).not.toHaveBeenCalled();

      // Activate deferred batch: good plugin succeeds while broken plugin is isolated.
      await loadDeferredBuiltins(ctx, [
        { id: "@deepseek-ai/dsh-client-ui-sidebar-right", load: deferredLoad },
        { id: "@deepseek-ai/dsh-client-ui-sidebar-files", load: deferredBrokenLoad },
      ]);
      expect(activated).toEqual(["eager-renderer", "deferred-ok"]);
      expect(deferredLoad).toHaveBeenCalledTimes(1);
      expect(deferredBrokenLoad).toHaveBeenCalledTimes(1);

      // Unknown external plugin ids delegate cleanly to the lazy external fallback loader.
      const externalModule = { name: "third-party-ext", apply() {} };
      const fallbackImport = vi.fn(async () => externalModule);
      internal.setFallback({ import: fallbackImport, importError: () => undefined });
      await expect(internal.import("community-external-plugin")).resolves.toBe(externalModule);
      expect(fallbackImport).toHaveBeenCalledWith("community-external-plugin");

      await ctx.fiber.dispose();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

it("defaults Web to Simplified Chinese and respects an explicit language selection", () => {
  const locale = new LocaleRuntime(new Context());
  expect(locale.getLocale().active).toBe("zh");
  locale.setLocale("es");
  expect(locale.getLocale().active).toBe("es");
});

describe("LocaleRuntime.registerLazy", () => {
  it("fetches only the active locale on boot and loads alternate locales on demand", async () => {
    const ctx = new Context();
    const locale = new LocaleRuntime(ctx, undefined, { languages: ["zh-CN"], preference: null });
    const zhLoader = vi.fn(async () => ({ greeting: "你好" }));
    const enLoader = vi.fn(async () => ({ greeting: "Hello" }));

    const dispose = locale.registerLazy("testNs", { zh: zhLoader, en: enLoader });
    await locale.awaitReady();

    expect(zhLoader).toHaveBeenCalledTimes(1);
    expect(enLoader).not.toHaveBeenCalled();
    expect(locale.bind("testNs")("greeting")).toBe("你好");

    locale.setLocale("en");
    await locale.awaitReady("en");

    expect(enLoader).toHaveBeenCalledTimes(1);
    expect(locale.bind("testNs")("greeting")).toBe("Hello");

    dispose();
    await ctx.fiber.dispose();
  });

  it("maps Traditional Chinese browser tags (zh-TW/zh-HK/zh-MO/zh-Hant) to zh-TW and falls back to zh when a namespace lacks zh-TW", async () => {
    for (const tag of ["zh-TW", "zh-HK", "zh-MO", "zh-Hant", "zh-Hant-HK"]) {
      const ctx = new Context();
      const locale = new LocaleRuntime(ctx, undefined, { languages: [tag], preference: null });
      expect(locale.getLocale().active).toBe("zh-TW");

      const zhLoader = vi.fn(async () => ({ onlyInZh: "简体兜底" }));
      const enLoader = vi.fn(async () => ({ onlyInZh: "English fallback" }));
      const dispose = locale.registerLazy("missingTwNs", { zh: zhLoader, en: enLoader });
      await locale.awaitReady();

      expect(zhLoader).toHaveBeenCalledTimes(1);
      expect(enLoader).not.toHaveBeenCalled();
      expect(locale.bind("missingTwNs")("onlyInZh")).toBe("简体兜底");

      dispose();
      await ctx.fiber.dispose();
    }
  });

  it("maps browser tags to built-in international locales and falls back to en on missing keys", async () => {
    for (const [tag, expectedId, sampleText] of [
      ["ja-JP", "ja", "こんにちは"],
      ["ko-KR", "ko", "안녕하세요"],
      ["ru-RU", "ru", "Привет"],
      ["es-MX", "es", "Hola"],
      ["pt-BR", "pt-BR", "Olá"],
      ["pt-PT", "pt-BR", "Olá"],
      ["fr-CA", "fr", "Bonjour"],
      ["de-DE", "de", "Hallo"],
    ] as const) {
      const ctx = new Context();
      const locale = new LocaleRuntime(ctx, undefined, { languages: [tag], preference: null });
      expect(locale.getLocale().active).toBe(expectedId);

      const targetLoader = vi.fn(async () => ({ present: sampleText }));
      const enLoader = vi.fn(async () => ({
        present: "Hello",
        missingInTarget: "English fallback",
      }));
      const dispose = locale.registerLazy("intlNs", {
        [expectedId]: targetLoader,
        en: enLoader,
      });
      await locale.awaitReady();

      expect(targetLoader).toHaveBeenCalledTimes(1);
      expect(enLoader).not.toHaveBeenCalled();

      const t = locale.bind("intlNs");
      expect(t("present")).toBe(sampleText);
      expect(t("missingInTarget")).toBe("missingInTarget");
      await vi.waitFor(() => {
        expect(t("missingInTarget")).toBe("English fallback");
      });
      expect(enLoader).toHaveBeenCalledTimes(1);

      dispose();
      await ctx.fiber.dispose();
    }
  });

  it("self-heals sparse derived dictionaries by loading the fallback locale on key miss", async () => {
    const ctx = new Context();
    const locale = new LocaleRuntime(ctx, undefined, { languages: ["zh-TW"], preference: null });
    const twLoader = vi.fn(async () => ({ present: "繁體文案" }));
    const zhLoader = vi.fn(async () => ({ present: "简体文案", missingInTw: "简体兜底文案" }));
    const enLoader = vi.fn(async () => ({ present: "English", missingInTw: "English fallback" }));

    const dispose = locale.registerLazy("sparseNs", {
      "zh-TW": twLoader,
      zh: zhLoader,
      en: enLoader,
    });
    await locale.awaitReady();

    expect(twLoader).toHaveBeenCalledTimes(1);
    expect(zhLoader).not.toHaveBeenCalled();

    const t = locale.bind("sparseNs");
    expect(t("present")).toBe("繁體文案");
    expect(zhLoader).not.toHaveBeenCalled();

    // First lookup of a missing key triggers async fallback load of `zh`
    const revisions: number[] = [];
    const unsubscribe = locale.subscribe(() => revisions.push(locale.getSnapshot().revision));
    expect(t("missingInTw")).toBe("missingInTw");
    await vi.waitFor(() => {
      expect(t("missingInTw")).toBe("简体兜底文案");
    });
    expect(zhLoader).toHaveBeenCalledTimes(1);
    expect(enLoader).not.toHaveBeenCalled();
    expect(revisions.length).toBeGreaterThan(0);

    unsubscribe();
    dispose();
    await ctx.fiber.dispose();
  });

  it("defers post-paint lazy registrations past awaitReady and hydrates registerTieredLazy without re-fetching core", async () => {
    const ctx = new Context();
    const locale = new LocaleRuntime(ctx, undefined, { languages: ["zh-CN"], preference: null });

    const deferredNsLoader = vi.fn(async () => ({ secondary: "二级页" }));
    const coreZhLoader = vi.fn(async () => ({ coreKey: "核心" }));
    const extraZhLoader = vi.fn(async () => ({ settingsKey: "设置" }));
    const coreEnLoader = vi.fn(async () => ({ coreKey: "Core" }));
    const extraEnLoader = vi.fn(async () => ({ settingsKey: "Settings" }));

    const disposeDeferred = locale.registerLazy(
      "secondaryNs",
      { zh: deferredNsLoader, en: async () => ({ secondary: "Secondary" }) },
      { defer: "post-paint" },
    );
    const disposeTiered = locale.registerTieredLazy("tieredNs", {
      core: { zh: coreZhLoader, en: coreEnLoader },
      deferred: { zh: extraZhLoader, en: extraEnLoader },
    });

    await locale.awaitReady();
    expect(coreZhLoader).toHaveBeenCalledTimes(1);
    expect(extraZhLoader).not.toHaveBeenCalled();
    expect(deferredNsLoader).not.toHaveBeenCalled();
    expect(locale.bind("tieredNs")("coreKey")).toBe("核心");

    // Wait for post-paint timer to hydrate deferred keys and register secondary namespace
    await vi.waitFor(() => {
      expect(locale.bind("tieredNs")("settingsKey")).toBe("设置");
      expect(locale.bind("secondaryNs")("secondary")).toBe("二级页");
    });
    expect(coreZhLoader).toHaveBeenCalledTimes(1);
    expect(extraZhLoader).toHaveBeenCalledTimes(1);
    expect(deferredNsLoader).toHaveBeenCalledTimes(1);

    // Switching language after hydration loads both core and deferred for the new locale
    locale.setLocale("en");
    await locale.awaitReady("en");
    expect(locale.bind("tieredNs")("coreKey")).toBe("Core");
    expect(locale.bind("tieredNs")("settingsKey")).toBe("Settings");
    expect(coreEnLoader).toHaveBeenCalledTimes(1);
    expect(extraEnLoader).toHaveBeenCalledTimes(1);

    disposeDeferred();
    disposeTiered();
    await ctx.fiber.dispose();
  });
});

describe("bowser-stub", () => {
  it("classifies mobile, tablet, and desktop User-Agents accurately", () => {
    expect(
      bowser.parse(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
      ).platform.type,
    ).toBe("mobile");
    expect(
      bowser.parse(
        "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1",
      ).platform.type,
    ).toBe("tablet");
    expect(
      bowser.parse(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/128.0.0.0",
      ).platform.type,
    ).toBe("desktop");
  });
});
