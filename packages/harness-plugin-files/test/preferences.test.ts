import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { harnessPreferencePatchSchema } from "@codexhost/shared-contracts";
import { HarnessPreferencesStore } from "../src/preferences.js";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof FsPromises>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

describe("shared Harness preferences", () => {
  it.each(["newThread", "delegation", "favorite"])(
    "invalidates all versions on initialize-only %s imports",
    async (kind) => {
      const directory = await mkdtemp(join(tmpdir(), "harness-preferences-"));
      const store = new HarnessPreferencesStore(directory);
      try {
        const key = "model-ref-migration-v1";
        await writeFile(
          store.file,
          JSON.stringify({
            version: 1,
            revision: 0,
            scopes: { [key]: ["pi", "pi:model:2", "pi:thinking:1", "pico:model:2"] },
          }),
        );
        await store.patch(
          harnessPreferencePatchSchema.parse({
            initializeOnly: true,
            operations: [
              kind === "favorite"
                ? { kind, harnessId: "pi", modelId: "old", enabled: true }
                : { kind, harnessId: "pi", configuration: { thinkingOptionId: "old" } },
            ],
          }),
        );
        expect(JSON.parse(await readFile(store.file, "utf8")).scopes[key]).toEqual([
          "pico:model:2",
        ]);
      } finally {
        await store.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("merges granular writes, migrates only missing values, and survives restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "harness-preferences-"));
    const store = new HarnessPreferencesStore(directory);
    const patch = (input: unknown) => store.patch(harnessPreferencePatchSchema.parse(input));
    try {
      await Promise.all([
        patch({ operations: [{ kind: "favorite", harnessId: "pi", modelId: "a", enabled: true }] }),
        patch({ operations: [{ kind: "favorite", harnessId: "pi", modelId: "b", enabled: true }] }),
      ]);
      await patch({
        operations: [
          {
            kind: "newThread",
            lastHarness: "pi",
            harnessId: "pi",
            configuration: { model: { id: "new" } },
          },
          { kind: "idleRelease", value: { enabled: true, timeoutMinutes: 15 } },
        ],
      });
      const confirmed = await store.get();
      await patch({
        initializeOnly: true,
        operations: [
          { kind: "favorites", harnessId: "pi", modelIds: ["stale"] },
          {
            kind: "newThread",
            lastHarness: "claude-code",
            harnessId: "pi",
            configuration: { model: { id: "stale" } },
          },
          { kind: "idleRelease", value: { enabled: false, timeoutMinutes: 30 } },
        ],
      });
      expect(await store.get()).toEqual(confirmed);
      await store.close();
      const reopened = new HarnessPreferencesStore(directory);
      expect(await reopened.get()).toEqual(confirmed);
      expect(confirmed.values.favorites.pi).toEqual(["a", "b"]);
      expect(JSON.parse(await readFile(store.file, "utf8")).version).toBe(1);
      await reopened.close();
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("retries a Windows rename blocked by a reader and publishes the saved revision", async () => {
    const directory = await mkdtemp(join(tmpdir(), "harness-preferences-"));
    const store = new HarnessPreferencesStore(directory);
    const platform = process.platform;
    const previous = JSON.stringify({ version: 1, revision: 7, scopes: {} });
    try {
      await writeFile(store.file, previous);
      Object.defineProperty(process, "platform", { value: "win32" });
      vi.mocked(rename).mockImplementationOnce(async () => {
        expect(await readFile(store.file, "utf8")).toBe(previous);
        throw Object.assign(new Error("Windows sharing violation"), { code: "EPERM" });
      });

      const updated = await store.patch(
        harnessPreferencePatchSchema.parse({
          expectedRevision: 7,
          operations: [{ kind: "favorite", harnessId: "pi", modelId: "model", enabled: true }],
        }),
      );
      expect(updated).toMatchObject({ revision: 8, values: { favorites: { pi: ["model"] } } });
      expect(await store.get()).toEqual(updated);
      expect(await readdir(directory)).toEqual(["harness-preferences-v1.json"]);
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("accepts official Codex preferences in the shared external scope but rejects retired scopes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "harness-pref-scopes-"));
    const store = new HarnessPreferencesStore(directory);
    try {
      expect(
        harnessPreferencePatchSchema.safeParse({
          operations: [{ kind: "favorite", harnessId: "codex", modelId: "m", enabled: true }],
        }).success,
      ).toBe(true);
      expect(() =>
        harnessPreferencePatchSchema.parse({ scope: "web-codex:" + "a".repeat(64) }),
      ).toThrow();
      expect((await store.get()).values.favorites).toEqual({});
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("stores, replaces and clears delegation defaults independently of new Thread defaults", async () => {
    const directory = await mkdtemp(join(tmpdir(), "harness-preferences-"));
    const store = new HarnessPreferencesStore(directory);
    const patch = (operations: unknown[], initializeOnly = false) =>
      store.patch(harnessPreferencePatchSchema.parse({ operations, initializeOnly }));
    const delegation = (harnessId: string, configuration: unknown) => ({
      kind: "delegation",
      harnessId,
      configuration,
    });
    try {
      expect(await patch([delegation("codex", null)])).toMatchObject({ revision: 0 });
      const normal = await patch([
        {
          kind: "newThread",
          lastHarness: "codex",
          harnessId: "codex",
          configuration: { model: { id: "normal" } },
        },
      ]);
      const codex = { model: { id: "delegated" }, thinkingOptionId: "high" };
      const external = { thinkingOptionId: "low" };
      const written = await patch([
        delegation("codex", codex),
        delegation("local-agent", external),
      ]);
      expect(written.revision).toBe(normal.revision + 1);
      expect(written.values.delegation?.byHarness).toEqual({ codex, "local-agent": external });

      const replacement = { model: { id: "replacement" } };
      const replaced = await patch([delegation("codex", replacement)]);
      expect(replaced.revision).toBe(written.revision + 1);
      expect(replaced.values.delegation?.byHarness).toEqual({
        codex: replacement,
        "local-agent": external,
      });
      expect(await patch([delegation("codex", replacement)])).toEqual(replaced);

      const initialized = await patch(
        [delegation("codex", codex), delegation("local-agent", null), delegation("pi", external)],
        true,
      );
      expect(initialized.values.delegation?.byHarness).toEqual({
        codex: replacement,
        "local-agent": external,
        pi: external,
      });
      const cleared = await patch([delegation("codex", null)]);
      expect(cleared.revision).toBe(initialized.revision + 1);
      expect(cleared.values.delegation?.byHarness).toEqual({
        "local-agent": external,
        pi: external,
      });
      expect(cleared.values.newThread).toEqual(normal.values.newThread);
      expect(await patch([delegation("codex", null)])).toEqual(cleared);
      const reopened = new HarnessPreferencesStore(directory);
      try {
        expect(await reopened.get()).toEqual(cleared);
      } finally {
        await reopened.close();
      }
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([undefined, {}, { model: { id: "m" }, permissionModeId: "default" }])(
    "rejects an incomplete or non-delegation configuration: %j",
    (configuration) => {
      expect(
        harnessPreferencePatchSchema.safeParse({
          operations: [{ kind: "delegation", harnessId: "codex", configuration }],
        }).success,
      ).toBe(false);
    },
  );

  it("reads external preferences beside retired scopes and keeps those scopes on write", async () => {
    const directory = await mkdtemp(join(tmpdir(), "harness-preferences-"));
    const store = new HarnessPreferencesStore(directory);
    const retired = { favorites: { codex: ["gpt"] }, newThread: { byHarness: {} } };
    const legacyScope = "web-codex:" + "a".repeat(64);
    try {
      await writeFile(
        join(directory, "harness-preferences-v1.json"),
        JSON.stringify({
          version: 1,
          revision: 7,
          scopes: { external: { favorites: { pi: ["a"] } }, [legacyScope]: retired },
        }),
      );
      expect(await store.get()).toMatchObject({
        revision: 7,
        values: { favorites: { pi: ["a"] } },
      });
      await store.patch(
        harnessPreferencePatchSchema.parse({
          operations: [{ kind: "favorite", harnessId: "pi", modelId: "b", enabled: true }],
        }),
      );
      const saved = JSON.parse(
        await readFile(join(directory, "harness-preferences-v1.json"), "utf8"),
      ) as { revision: number; scopes: Record<string, unknown> };
      expect(saved.revision).toBe(8);
      expect(saved.scopes[legacyScope]).toEqual(retired);
      expect(saved.scopes.external).toEqual({ favorites: { pi: ["a", "b"] } });
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects corrupt files without overwriting them and recovers after repair", async () => {
    const directory = await mkdtemp(join(tmpdir(), "harness-pref-corrupt-"));
    const store = new HarnessPreferencesStore(directory);
    try {
      await writeFile(store.file, "broken");
      const input = harnessPreferencePatchSchema.parse({
        operations: [{ kind: "idleRelease", value: { enabled: true, timeoutMinutes: 10 } }],
      });
      await expect(store.patch(input)).rejects.toThrow("Could not read");
      expect(await readFile(store.file, "utf8")).toBe("broken");
      await writeFile(store.file, JSON.stringify({ version: 1, revision: 0, scopes: {} }));
      expect((await store.patch(input)).values.idleRelease?.enabled).toBe(true);
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("persists groupChatsSidebar outside scopes.external so v0.33.0 strict readers stay compatible", async () => {
    const directory = await mkdtemp(join(tmpdir(), "harness-pref-group-sidebar-"));
    const store = new HarnessPreferencesStore(directory);
    const patch = (input: unknown) => store.patch(harnessPreferencePatchSchema.parse(input));
    try {
      const hidden = await patch({
        operations: [{ kind: "groupChatsSidebar", visible: false }],
      });
      expect(hidden.revision).toBe(1);
      expect(hidden.values.showGroupChatsInSidebar).toBe(false);

      // Persisted `scopes.external` must only carry keys known to v0.33.0's strictObject schema.
      const saved = JSON.parse(await readFile(store.file, "utf8")) as {
        version: number;
        revision: number;
        scopes: Record<string, Record<string, unknown>>;
      };
      expect(saved.scopes.external).not.toHaveProperty("showGroupChatsInSidebar");
      expect(Object.keys(saved.scopes.external ?? {}).sort()).toEqual(["favorites"]);
      expect(saved.scopes["group-chats-sidebar-v1"]).toEqual({ visible: false });

      // initializeOnly must not overwrite an existing value.
      const kept = await patch({
        initializeOnly: true,
        operations: [{ kind: "groupChatsSidebar", visible: true }],
      });
      expect(kept.revision).toBe(1);
      expect(kept.values.showGroupChatsInSidebar).toBe(false);

      await store.close();
      const reopened = new HarnessPreferencesStore(directory);
      expect((await reopened.get()).values.showGroupChatsInSidebar).toBe(false);
      await reopened.close();
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("persists updateBackgroundStaging outside scopes.external so older strict readers stay compatible", async () => {
    const directory = await mkdtemp(join(tmpdir(), "harness-pref-update-staging-"));
    const store = new HarnessPreferencesStore(directory);
    const patch = (input: unknown) => store.patch(harnessPreferencePatchSchema.parse(input));
    try {
      const disabled = await patch({
        operations: [{ kind: "updateBackgroundStaging", enabled: false }],
      });
      expect(disabled.revision).toBe(1);
      expect(disabled.values.updateBackgroundStaging).toBe(false);

      const saved = JSON.parse(await readFile(store.file, "utf8")) as {
        scopes: Record<string, Record<string, unknown>>;
      };
      expect(saved.scopes.external).not.toHaveProperty("updateBackgroundStaging");
      expect(saved.scopes["update-background-staging-v1"]).toEqual({ enabled: false });

      await store.close();
      const reopened = new HarnessPreferencesStore(directory);
      expect((await reopened.get()).values.updateBackgroundStaging).toBe(false);
      const reenabled = await reopened.patch(
        harnessPreferencePatchSchema.parse({
          operations: [{ kind: "updateBackgroundStaging", enabled: true }],
        }),
      );
      expect(reenabled.values.updateBackgroundStaging).toBe(true);
      await reopened.close();
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("persists muteGroupMemberNotifications outside scopes.external so older strict readers stay compatible", async () => {
    const directory = await mkdtemp(join(tmpdir(), "harness-pref-group-notif-"));
    const store = new HarnessPreferencesStore(directory);
    const patch = (input: unknown) => store.patch(harnessPreferencePatchSchema.parse(input));
    try {
      const muted = await patch({
        operations: [{ kind: "groupMemberNotifications", muted: true }],
      });
      expect(muted.revision).toBe(1);
      expect(muted.values.muteGroupMemberNotifications).toBe(true);

      const saved = JSON.parse(await readFile(store.file, "utf8")) as {
        scopes: Record<string, Record<string, unknown>>;
      };
      expect(saved.scopes.external).not.toHaveProperty("muteGroupMemberNotifications");
      expect(saved.scopes["group-member-notifications-v1"]).toEqual({ muted: true });

      const kept = await patch({
        initializeOnly: true,
        operations: [{ kind: "groupMemberNotifications", muted: false }],
      });
      expect(kept.revision).toBe(1);
      expect(kept.values.muteGroupMemberNotifications).toBe(true);

      await store.close();
      const reopened = new HarnessPreferencesStore(directory);
      expect((await reopened.get()).values.muteGroupMemberNotifications).toBe(true);
      await reopened.close();
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
