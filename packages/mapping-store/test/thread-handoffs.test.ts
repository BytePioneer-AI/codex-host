import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  harnessIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  nativeSessionRefSchema,
  threadHandoffMetadataSchema,
  threadHandoffReturnMetadataSchema,
  type NativeSessionRef,
  type ThreadHandoffMetadata,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it } from "vitest";

import { MappingStore } from "../src/index.js";

const temporaryDirectories: string[] = [];
const piHarness = harnessIdSchema.parse("pi");
const codexHarness = harnessIdSchema.parse("codex");

async function openStore(directory: string, instanceId: string): Promise<MappingStore> {
  const store = new MappingStore({ directory, instanceId });
  await store.initialize();
  return store;
}

async function createExternalThread(store: MappingStore, value: string, ready = true) {
  const hostThreadId = hostThreadIdSchema.parse(value);
  await store.createProvisional({
    hostThreadId,
    createRequestId: `create-${value}`,
    harnessId: piHarness,
    cwd: "/synthetic",
    transportModelId: "codexhost/pi-native",
    ephemeral: false,
    historyMode: "paginated",
  });
  if (!ready) return hostThreadId;
  await store.commitReady({
    hostThreadId,
    nativeSessionRef: nativeSessionRefSchema.parse({
      harnessId: piHarness,
      nativeSessionId: `native-${value}`,
      locator: { sessionFile: `/synthetic/${value}.jsonl` },
      formatVersion: 1,
    }) as NativeSessionRef,
  });
  return hostThreadId;
}

function sampleHandoff(overrides: Partial<ThreadHandoffMetadata> = {}): ThreadHandoffMetadata {
  return threadHandoffMetadataSchema.parse({
    sourceThreadId: hostThreadIdSchema.parse("source-thread"),
    sourceHarnessId: codexHarness,
    sourceHarnessLabel: "Codex",
    sourceModel: "gpt-5.4",
    targetHarnessId: piHarness,
    targetHarnessLabel: "Pi",
    targetModel: "claude-sonnet-4-5",
    totalTurns: 5,
    boundaryTurnNumber: 4,
    includedTurnNumbers: [1, 3, 4],
    omittedTurns: 1,
    preview: "<handoff_context>\nsummary\n</handoff_context>",
    createdAtMs: 1_700_000_000_000,
    ...overrides,
  });
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("Mapping Store thread handoffs", () => {
  it("persists handoff metadata for both official Codex and external targets across restarts", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-handoffs-"));
    temporaryDirectories.push(directory);
    const first = await openStore(directory, "first");
    const externalTarget = await createExternalThread(first, "external-target");
    const officialTarget = hostThreadIdSchema.parse("official-codex-target");
    const before = await first.getThread(externalTarget);

    const externalHandoff = sampleHandoff();
    const officialHandoff = sampleHandoff({
      sourceHarnessId: piHarness,
      sourceHarnessLabel: "Pi",
      targetHarnessId: codexHarness,
      targetHarnessLabel: "Codex",
    });

    await first.saveThreadHandoff(externalTarget, externalHandoff);
    await first.saveThreadHandoff(officialTarget, officialHandoff);
    // Sidecar metadata must not mutate the external Thread record revision or recency.
    await expect(first.getThread(externalTarget)).resolves.toEqual(before);
    await first.close();

    const rawThread = JSON.parse(
      await readFile(path.join(directory, "threads", `${externalTarget}.json`), "utf8"),
    );
    expect(rawThread).not.toHaveProperty("handoff");

    const second = await openStore(directory, "second");
    await expect(second.getThreadHandoff(externalTarget)).resolves.toEqual(externalHandoff);
    await expect(second.getThreadHandoff(officialTarget)).resolves.toEqual(officialHandoff);
    await expect(second.listThreadHandoffs()).resolves.toEqual(
      expect.arrayContaining([
        { targetThreadId: externalTarget, handoff: externalHandoff },
        { targetThreadId: officialTarget, handoff: officialHandoff },
      ]),
    );
    await expect(
      second.getThreadHandoff(hostThreadIdSchema.parse("unknown-thread")),
    ).resolves.toBeNull();
    await second.close();
  });

  it("preserves creation order, providers and independent return history across restarts", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-handback-"));
    temporaryDirectories.push(directory);
    const store = await openStore(directory, "first");
    const origin = hostThreadIdSchema.parse("origin");
    const middle = hostThreadIdSchema.parse("middle");
    const last = hostThreadIdSchema.parse("last");
    const first = sampleHandoff({ sourceThreadId: origin });
    const link = {
      sourceThreadId: middle,
      targetThreadId: last,
      provider: "test-baton",
      createdAtMs: first.createdAtMs,
    };
    const handback = threadHandoffReturnMetadataSchema.parse({
      sourceThreadId: last,
      sourceHarnessId: piHarness,
      targetHarnessId: codexHarness,
      includedTurns: 3,
      omittedTurns: 0,
      preview: "Recent progress",
      createdAtMs: first.createdAtMs,
    });
    await store.saveThreadHandoff(middle, first);
    await store.linkThreadHandoff(link);
    await expect(
      store.saveThreadHandoffReturn(middle, handback, async () => {
        throw new Error("Injection failed");
      }),
    ).rejects.toThrow("Injection failed");
    expect(await store.getThreadHandoffReturn(middle)).toBeNull();
    expect(await readdir(path.join(directory, "handoffs"))).toEqual(
      expect.not.arrayContaining([expect.stringMatching(/\.tmp-/u)]),
    );
    await store.saveThreadHandoffReturn(middle, handback);
    await store.saveThreadHandoff(origin, sampleHandoff({ sourceThreadId: middle }));
    await store.saveThreadHandoffReturn(middle, { ...handback, preview: "Later progress" });
    await store.close();

    const reopened = await openStore(directory, "second");
    const links = await reopened.listHandoffLinks();
    expect(links.map(({ kind, targetThreadId }) => [kind, targetThreadId])).toEqual([
      ["handoff", middle],
      ["handoff", last],
      ["return", middle],
      ["handoff", origin],
      ["return", middle],
    ]);
    expect(links[1]).toMatchObject(link);
    expect(links[0]).not.toHaveProperty("provider");
    expect(await reopened.getThreadHandoff(middle)).toEqual(first);
    expect(await reopened.getThreadHandoffReturn(middle)).toEqual({
      ...handback,
      preview: "Later progress",
    });
    await reopened.removeThreadHandoff(middle);
    await reopened.saveThreadHandoff(middle, first);
    expect(await reopened.listHandoffLinks()).toEqual([...links.slice(1), links[0]]);
    await reopened.close();
  });

  it("publishes a previously injected handback once when the link rename is retried after restart", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-handback-recovery-"));
    temporaryDirectories.push(directory);
    const first = await openStore(directory, "first");
    const target = hostThreadIdSchema.parse("original");
    const handback = threadHandoffReturnMetadataSchema.parse({
      sourceThreadId: "successor",
      sourceHarnessId: piHarness,
      targetHarnessId: codexHarness,
      includedTurns: 1,
      omittedTurns: 0,
      createdAtMs: 100,
      preview: "Reviewed the plan",
    });
    const delivered: string[] = [];
    const linksFile = path.join(directory, "handoffs", "links.json");
    try {
      await expect(
        first.saveThreadHandoffReturn(target, handback, async () => {
          delivered.push(handback.preview);
          // A directory at the destination prevents publishing the edge after injection.
          await mkdir(linksFile);
        }),
      ).rejects.toThrow();
      expect(await first.getThreadHandoffReturn(target)).toBeNull();
    } finally {
      await first.close();
    }
    await rm(linksFile, { recursive: true });
    const reopened = await openStore(directory, "second");
    try {
      await reopened.saveThreadHandoffReturn(
        target,
        { ...handback, createdAtMs: 200 },
        async () => {
          delivered.push(handback.preview);
        },
      );
      expect(delivered).toEqual([handback.preview]);
      expect(await reopened.getThreadHandoffReturn(target)).toEqual(handback);
      expect(await reopened.listHandoffLinks()).toEqual([
        {
          kind: "return",
          targetThreadId: target,
          sourceThreadId: handback.sourceThreadId,
          createdAtMs: handback.createdAtMs,
        },
      ]);
    } finally {
      await reopened.close();
    }
  });

  it("uses the external queue receipt even after the packet was consumed and the Host restarted", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "handback-queue-recovery-"));
    temporaryDirectories.push(directory);
    const store = await openStore(directory, "first");
    const target = await createExternalThread(store, "original");
    const handback = threadHandoffReturnMetadataSchema.parse({
      sourceThreadId: "successor",
      sourceHarnessId: codexHarness,
      targetHarnessId: piHarness,
      includedTurns: 1,
      omittedTurns: 0,
      createdAtMs: 100,
      preview: "Checked",
    });
    const delivered: string[] = [];
    try {
      await expect(
        store.saveThreadHandoffReturn(target, handback, async (id) => {
          const record = await store.appendPendingInjectedText(
            target,
            [handback.preview],
            true,
            id,
          );
          expect(record.lastHandoffInjection?.groupPosition).toBe(1);
          delivered.push(handback.preview);
          throw new Error("Restarted before the journal recorded acceptance");
        }),
      ).rejects.toThrow("Restarted");
      await store.consumePendingInjectedText(target, 1, {
        hostTurnId: hostTurnIdSchema.parse("next-turn"),
        length: 7,
        sha256: "a".repeat(64),
      });
      expect((await store.getThread(target))?.pendingInjectedText).toBeUndefined();
    } finally {
      await store.close();
    }
    const reopened = await openStore(directory, "second");
    try {
      const position = await reopened.saveThreadHandoffReturn(target, handback, async () => {
        delivered.push(handback.preview);
      });
      expect(position).toBe(1);
      expect(delivered).toEqual(["Checked"]);
      expect(await reopened.getThreadHandoffReturn(target)).toEqual(handback);
    } finally {
      await reopened.close();
    }
  });

  it("keeps one source per target and permits only its registering provider to remove it", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-handback-"));
    temporaryDirectories.push(directory);
    const store = await openStore(directory, "test");
    const source = hostThreadIdSchema.parse("source");
    const target = await createExternalThread(store, "target");
    const next = hostThreadIdSchema.parse("next");
    const link = {
      sourceThreadId: source,
      targetThreadId: target,
      provider: "test-baton",
      createdAtMs: 42,
    };
    await Promise.all([
      store.linkThreadHandoff(link),
      store.linkThreadHandoff({ ...link, createdAtMs: 50 }),
      store.linkThreadHandoff({ ...link, provider: "other" }),
    ]);
    await expect(store.linkThreadHandoff({ ...link, sourceThreadId: next })).rejects.toMatchObject({
      code: "MAPPING_CONFLICT",
    });
    await expect(
      store.unlinkThreadHandoff({ targetThreadId: target, provider: "other" }),
    ).rejects.toMatchObject({ code: "MAPPING_CONFLICT" });
    expect(await store.listHandoffLinks()).toEqual([{ kind: "handoff", ...link }]);
    await store.unlinkThreadHandoff(link);
    expect(await store.listHandoffLinks()).toEqual([]);
    await store.saveThreadHandoff(target, sampleHandoff({ sourceThreadId: source }));
    await store.linkThreadHandoff(link);
    await expect(store.unlinkThreadHandoff(link)).rejects.toMatchObject({
      code: "MAPPING_CONFLICT",
    });
    await store.linkThreadHandoff({ ...link, sourceThreadId: target, targetThreadId: next });
    await store.removeThread(target);
    expect(await store.listHandoffLinks()).toEqual([]);
    await store.close();
  });

  it("removes handoff metadata when an external Thread is deleted or removed explicitly", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-handoffs-"));
    temporaryDirectories.push(directory);
    const first = await openStore(directory, "first");
    const externalTarget = await createExternalThread(first, "external-target");
    const officialTarget = hostThreadIdSchema.parse("official-target");
    await first.saveThreadHandoff(externalTarget, sampleHandoff());
    await first.saveThreadHandoff(officialTarget, sampleHandoff({ targetHarnessId: codexHarness }));

    await first.removeThread(externalTarget);
    await expect(first.getThreadHandoff(externalTarget)).resolves.toBeNull();
    await expect(first.getThreadHandoff(officialTarget)).resolves.not.toBeNull();

    await first.removeThreadHandoff(officialTarget);
    await expect(first.getThreadHandoff(officialTarget)).resolves.toBeNull();
    await first.close();

    const second = await openStore(directory, "second");
    await expect(second.getThreadHandoff(externalTarget)).resolves.toBeNull();
    await expect(second.getThreadHandoff(officialTarget)).resolves.toBeNull();
    await second.close();
  });

  it("prunes links despite an unreadable or vanished unrelated return journal", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "handoff-cleanup-"));
    temporaryDirectories.push(directory);
    const store = await openStore(directory, "cleanup");
    try {
      const source = await createExternalThread(store, "former");
      const target = hostThreadIdSchema.parse("next");
      await store.saveThreadHandoff(target, sampleHandoff({ sourceThreadId: source }));
      await store.linkThreadHandoff({
        sourceThreadId: target,
        targetThreadId: source,
        provider: "example-plugin",
      });
      const journals = path.join(directory, "handoffs");
      await writeFile(path.join(journals, `pending-return-${"a".repeat(64)}.json`), "{broken");
      if (process.platform !== "win32") {
        // The directory entry exists, but opening it returns ENOENT just like a concurrently cleared journal.
        await symlink(
          "already-cleared",
          path.join(journals, `pending-return-${"b".repeat(64)}.json`),
        );
      }
      await store.removeThread(source);
      expect(await store.listHandoffLinks()).toEqual([]);
      expect(await store.getThreadHandoff(target)).toBeNull();
    } finally {
      await store.close();
    }
  });

  it.each(["ready", "provisional"] as const)(
    "reports a committed %s deletion even if its handoff links cannot be written",
    async (kind) => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "handoff-delete-"));
      temporaryDirectories.push(directory);
      const diagnostics: string[] = [];
      const store = new MappingStore({
        directory,
        diagnose: (message) => diagnostics.push(message),
      });
      await store.initialize();
      try {
        const target = await createExternalThread(store, "deleted", kind === "ready");
        await store.linkThreadHandoff({
          sourceThreadId: hostThreadIdSchema.parse("origin"),
          targetThreadId: target,
          provider: "example-plugin",
        });
        const links = path.join(directory, "handoffs", "links.json");
        await rm(links);
        await mkdir(links);
        const deletion =
          kind === "ready" ? store.removeThread(target) : store.removeProvisional(target);
        await expect(deletion).resolves.toBeUndefined();
        expect(await store.getThread(target)).toBeNull();
        expect(diagnostics).toContainEqual(expect.stringContaining("handoff"));
      } finally {
        await store.close();
      }
    },
  );

  it("quarantines a corrupt handoffs file without blocking Thread access", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-handoffs-"));
    temporaryDirectories.push(directory);
    const first = await openStore(directory, "first");
    const externalTarget = await createExternalThread(first, "external-target");
    await first.close();

    await writeFile(path.join(directory, "handoffs", "handoffs.json"), "{corrupt json");

    const second = await openStore(directory, "second");
    await expect(second.getThread(externalTarget)).resolves.toMatchObject({
      hostThreadId: externalTarget,
    });
    await expect(second.getThreadHandoff(externalTarget)).resolves.toBeNull();
    expect(
      (await readdir(path.join(directory, "quarantine"))).some((name) =>
        name.startsWith("thread-handoffs.json."),
      ),
    ).toBe(true);
    await second.close();
  });

  it("retains creating Threads with pendingInjectedText across restart while still cleaning abandoned creating records", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-handoffs-"));
    temporaryDirectories.push(directory);
    const first = await openStore(directory, "first");

    const handoffTargetId = hostThreadIdSchema.parse("deferred-handoff-target");
    await first.createProvisional({
      hostThreadId: handoffTargetId,
      createRequestId: "create-deferred-handoff",
      harnessId: piHarness,
      cwd: "/synthetic",
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "paginated",
    });
    await first.appendPendingInjectedText(handoffTargetId, [
      "<handoff_context>\ncontext\n</handoff_context>",
    ]);
    await first.saveThreadHandoff(handoffTargetId, sampleHandoff());

    const abandonedId = hostThreadIdSchema.parse("abandoned-creating-draft");
    await first.createProvisional({
      hostThreadId: abandonedId,
      createRequestId: "create-abandoned",
      harnessId: piHarness,
      cwd: "/synthetic",
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "paginated",
    });
    await first.close();

    const second = await openStore(directory, "second");
    const survived = await second.getThread(handoffTargetId);
    expect(survived).toMatchObject({
      hostThreadId: handoffTargetId,
      state: "creating",
      pendingInjectedText: ["<handoff_context>\ncontext\n</handoff_context>"],
    });
    await expect(second.getThreadHandoff(handoffTargetId)).resolves.toEqual(sampleHandoff());
    await expect(second.getThread(abandonedId)).resolves.toBeNull();
    await second.close();
  });
});
