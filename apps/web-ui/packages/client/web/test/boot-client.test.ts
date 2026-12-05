import { Context } from "@deepseek-ai/cordis";
import Loader from "@deepseek-ai/cordis-plugin-loader";
import { describe, expect, it, vi } from "vitest";
import { assertEntriesActive } from "../src/boot-client.ts";
import { FIBER_STATE } from "../src/loader-status.ts";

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
