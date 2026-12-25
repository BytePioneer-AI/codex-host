import type { Context as ClientContext } from "@deepseek-ai/cordis";
import { describe, expect, it } from "vitest";
import { ShortcutRegistry } from "../../shortcuts/src/client/registry.ts";
import {
  createWorkspaceShortcutControls,
  installWorkspaceShortcuts,
} from "../../ui-workspace/src/client/shortcuts.ts";
import type { GitStoreHandle } from "../src/client/git/git-store-loader.ts";
import { GIT_SHORTCUT_ID, registerGitSidebar } from "../src/client/git/register-git-sidebar.ts";

function createRegistrationContext(registry: ShortcutRegistry): ClientContext {
  const noop = () => {};
  const ctx = {
    shortcuts: registry,
    locale: {
      bind: () => (key: string) => key,
      register: () => noop,
      registerLazy: () => noop,
      registerTieredLazy: () => noop,
      getLocale: () => ({ active: "en" }),
    },
    effect: (run: () => unknown) => run(),
    inject: (_services: readonly string[], callback: (scope: ClientContext) => void) =>
      callback(ctx as unknown as ClientContext),
    sidebarRightTabs: { register: () => noop },
    slots: {
      inject: (_name: string, callback: () => unknown) => callback(),
      register: () => noop,
    },
  };
  return ctx as unknown as ClientContext;
}

describe("registerGitSidebar shortcut defaults", () => {
  it.each(["macos", "windows"] as const)(
    "coexists with session.rename without default conflicts on web:%s",
    (platform) => {
      const registry = new ShortcutRegistry("web", platform);
      const ctx = createRegistrationContext(registry);
      const gitModifiers = platform === "macos" ? ["shift", "meta"] : ["control", "shift"];
      const renameModifiers = platform === "macos" ? ["alt", "meta"] : ["control", "alt"];

      installWorkspaceShortcuts(
        ctx,
        {
          startSession: () => {},
          forkSession: async () => {
            throw new Error("unused");
          },
        },
        createWorkspaceShortcutControls(),
        () => {},
      );
      expect(() => registerGitSidebar(ctx, {} as GitStoreHandle)).not.toThrow();

      const rows = new Map(registry.catalog.getSnapshot().map((row) => [row.id, row]));
      const gitRow = rows.get(GIT_SHORTCUT_ID);
      const renameRow = rows.get("session.rename" as typeof GIT_SHORTCUT_ID);

      expect(gitRow?.binding).toEqual({ code: "KeyG", modifiers: gitModifiers });
      expect(gitRow?.issue).toBeNull();
      expect(gitRow?.conflicts).toEqual([]);
      expect(renameRow?.binding).toEqual({ code: "KeyG", modifiers: renameModifiers });
      expect(renameRow?.issue).toBeNull();
      expect(renameRow?.conflicts).toEqual([]);
    },
  );
});
