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
