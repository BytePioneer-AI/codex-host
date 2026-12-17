import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  harnessIdSchema,
  hostThreadIdSchema,
  nativeSessionRefSchema,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it } from "vitest";

import { MappingStore, type StoredSectionPlacementV1 } from "../src/index.js";

const temporaryDirectories: string[] = [];
const harnessId = harnessIdSchema.parse("pi");

async function openStore(directory: string, instanceId: string): Promise<MappingStore> {
  const store = new MappingStore({ directory, instanceId });
  await store.initialize();
  return store;
}

async function createThread(store: MappingStore, value: string) {
  const hostThreadId = hostThreadIdSchema.parse(value);
  await store.createProvisional({
    hostThreadId,
    createRequestId: `create-${value}`,
    harnessId,
    cwd: "/synthetic",
    transportModelId: "codexhost/pi-native",
    ephemeral: false,
    historyMode: "legacy",
  });
  // Provisional records do not survive restart; placements belong to ready Threads.
  await store.commitReady({
    hostThreadId,
    nativeSessionRef: nativeSessionRefSchema.parse({
      harnessId,
      nativeSessionId: `native-${value}`,
      locator: { sessionFile: `/synthetic/${value}.jsonl` },
      formatVersion: 1,
    }) as NativeSessionRef,
  });
  return hostThreadId;
}

function placement(hostThreadId: string, beforeThreadId: string | null): StoredSectionPlacementV1 {
  return {
    hostThreadId: hostThreadIdSchema.parse(hostThreadId),
    section: { id: "section-pinned", name: "Pinned", appearance: null },
    enteredAt: "2026-09-30T00:00:00.000Z",
    beforeThreadId,
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("Mapping Store section placements", () => {
  it("persists placements beside Thread records without changing them", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-sections-"));
    temporaryDirectories.push(directory);
    const first = await openStore(directory, "first");
    const a = await createThread(first, "thread-a");
    const b = await createThread(first, "thread-b");
    const before = await first.getThread(a);
    await first.replaceSectionPlacements([placement(a, b), placement(b, null)]);
    // Presentation state must not bump Thread revision or recency.
    await expect(first.getThread(a)).resolves.toEqual(before);
    await first.close();

    const record = JSON.parse(await readFile(path.join(directory, "threads", `${a}.json`), "utf8"));
    expect(record).not.toHaveProperty("section");

    const second = await openStore(directory, "second");
    await expect(second.listSectionPlacements()).resolves.toEqual([
      placement(a, b),
      placement(b, null),
    ]);
    await second.removeThread(b);
    // A was anchored to the removed B, so it inherits B's anchor (last in the section).
    await expect(second.listSectionPlacements()).resolves.toEqual([placement(a, null)]);
    await second.close();
  });

  it("keeps order when an anchoring Thread is removed", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-sections-"));
    temporaryDirectories.push(directory);
    const store = await openStore(directory, "only");
    const a = await createThread(store, "thread-a");
    const b = await createThread(store, "thread-b");
    const c = await createThread(store, "thread-c");
    const d = await createThread(store, "thread-d");
    // Order [a, b, d, c, official-o]: a -> b -> c -> official-o, and d -> c.
    await store.replaceSectionPlacements([
      placement(a, b),
      placement(b, c),
      placement(c, "official-o"),
      placement(d, c),
    ]);
    // A reorder redirects the chain to a new official Thread before the deletions finish.
    const reordered = (await store.listSectionPlacements()).map((entry) =>
      entry.hostThreadId === c ? placement(c, "official-next") : entry,
    );
    await store.removeThread(b);
    await store.removeThread(c);
    // a follows b -> c -> official-o; d follows c -> official-o.
    await expect(store.listSectionPlacements()).resolves.toEqual([
      placement(a, "official-o"),
      placement(d, "official-o"),
    ]);
    // Committing the older snapshot must follow its new anchors before dropping b and c.
    await store.replaceSectionPlacements(reordered);
    await store.close();

    const reopened = await openStore(directory, "reopened");
    await expect(reopened.listSectionPlacements()).resolves.toEqual([
      placement(a, "official-next"),
      placement(d, "official-next"),
    ]);
    await reopened.close();
  });

  it("stops at a cycle of removed anchors", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-sections-"));
    temporaryDirectories.push(directory);
    const store = await openStore(directory, "only");
    const a = await createThread(store, "thread-a");
    const b = await createThread(store, "thread-b");
    const c = await createThread(store, "thread-c");
    await store.replaceSectionPlacements([placement(a, b), placement(b, c), placement(c, b)]);
    await store.removeThread(b);
    await store.removeThread(c);
    await expect(store.listSectionPlacements()).resolves.toEqual([placement(a, null)]);
    await store.close();
  });

  it("drops placements of unknown Threads and rejects duplicates", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-sections-"));
    temporaryDirectories.push(directory);
    const store = await openStore(directory, "only");
    const a = await createThread(store, "thread-a");
    await expect(
      store.replaceSectionPlacements([placement(a, null), placement("thread-unknown", null)]),
    ).resolves.toEqual([placement(a, null)]);
    await expect(
      store.replaceSectionPlacements([placement(a, null), placement(a, null)]),
    ).rejects.toMatchObject({ code: "IO_ERROR" });
    await expect(store.listSectionPlacements()).resolves.toEqual([placement(a, null)]);
    await store.close();
  });

  it("quarantines an invalid placement file without blocking Thread access", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-sections-"));
    temporaryDirectories.push(directory);
    const first = await openStore(directory, "first");
    const a = await createThread(first, "thread-a");
    await first.close();
    await writeFile(path.join(directory, "sections", "placements.json"), "{not json");

    const second = await openStore(directory, "second");
    await expect(second.getThread(a)).resolves.toMatchObject({ hostThreadId: a });
    await expect(second.listSectionPlacements()).resolves.toEqual([]);
    expect(
      (await readdir(path.join(directory, "quarantine"))).some((name) =>
        name.startsWith("section-placements.json."),
      ),
    ).toBe(true);
    await second.close();
  });
});

describe("Mapping Store local section definitions", () => {
  it("persists local section CRUD atomically and syncs or prunes placements", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-section-defs-"));
    temporaryDirectories.push(directory);
    const first = await openStore(directory, "first");
    const a = await createThread(first, "thread-a");
    const b = await createThread(first, "thread-b");

    const created = await first.createSectionDefinition({
      id: "local-1",
      name: "Work",
      appearance: null,
    });
    expect(created).toEqual({ id: "local-1", name: "Work", appearance: null });
    await expect(
      first.createSectionDefinition({ id: "local-1", name: "Duplicate", appearance: null }),
    ).rejects.toMatchObject({ code: "IO_ERROR" });
    await expect(
      first.createSectionDefinition({ id: "local-blank", name: "   ", appearance: null }),
    ).rejects.toMatchObject({ code: "IO_ERROR" });

    await first.replaceSectionPlacements([
      {
        hostThreadId: a,
        section: created,
        enteredAt: "2026-09-30T00:00:00.000Z",
        beforeThreadId: null,
      },
      {
        hostThreadId: b,
        section: { id: "official-1", name: "Official", appearance: null },
        enteredAt: "2026-09-30T00:00:00.000Z",
        beforeThreadId: null,
      },
    ]);

    const appearance = { icon: "folder", color: "blue" };
    const updated = await first.updateSectionDefinition("local-1", {
      name: "Renamed",
      appearance,
    });
    expect(updated).toEqual({ id: "local-1", name: "Renamed", appearance });
    await expect(first.updateSectionDefinition("missing", { name: "Nope" })).resolves.toBeNull();
    await expect(first.listSectionPlacements()).resolves.toMatchObject([
      { hostThreadId: a, section: { id: "local-1", name: "Renamed", appearance } },
      { hostThreadId: b, section: { id: "official-1", name: "Official", appearance: null } },
    ]);
    await first.close();

    const second = await openStore(directory, "second");
    await expect(second.listSectionDefinitions()).resolves.toEqual([
      { id: "local-1", name: "Renamed", appearance },
    ]);
    await expect(second.deleteSectionDefinition("missing")).resolves.toBe(false);
    await expect(second.deleteSectionDefinition("local-1")).resolves.toBe(true);
    await expect(second.listSectionDefinitions()).resolves.toEqual([]);
    // Deleting the local section removes placements pointing to it while leaving other sections intact.
    await expect(second.listSectionPlacements()).resolves.toMatchObject([
      { hostThreadId: b, section: { id: "official-1", name: "Official", appearance: null } },
    ]);
    await second.close();
  });

  it("quarantines a corrupt definitions.json without blocking Thread access", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-section-defs-"));
    temporaryDirectories.push(directory);
    const first = await openStore(directory, "first");
    const a = await createThread(first, "thread-a");
    await first.close();
    await writeFile(path.join(directory, "sections", "definitions.json"), "{corrupt json");

    const second = await openStore(directory, "second");
    await expect(second.getThread(a)).resolves.toMatchObject({ hostThreadId: a });
    await expect(second.listSectionDefinitions()).resolves.toEqual([]);
    expect(
      (await readdir(path.join(directory, "quarantine"))).some((name) =>
        name.startsWith("section-definitions.json."),
      ),
    ).toBe(true);
    await second.close();
  });

  it("rolls back placements and keeps state consistent if the second file write fails", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-section-defs-rollback-"));
    temporaryDirectories.push(directory);
    const store = await openStore(directory, "only");
    const a = await createThread(store, "thread-a");
    const created = await store.createSectionDefinition({
      id: "local-1",
      name: "Original",
      appearance: null,
    });
    const originalPlacement: StoredSectionPlacementV1 = {
      hostThreadId: a,
      section: created,
      enteredAt: "2026-09-30T00:00:00.000Z",
      beforeThreadId: null,
    };
    await store.replaceSectionPlacements([originalPlacement]);

    const definitionsPath = path.join(directory, "sections", "definitions.json");
    const placementsPath = path.join(directory, "sections", "placements.json");
    const savedDefinitionsBytes = await readFile(definitionsPath, "utf8");

    // Block the second write (definitions.json) with a directory so placements.json writes first
    // and must roll back cleanly on failure.
    await rm(definitionsPath);
    await mkdir(definitionsPath);
    await expect(
      store.updateSectionDefinition("local-1", { name: "Renamed" }),
    ).rejects.toMatchObject({ code: "IO_ERROR" });
    await expect(store.listSectionDefinitions()).resolves.toEqual([created]);
    await expect(store.listSectionPlacements()).resolves.toEqual([originalPlacement]);
    expect(JSON.parse(await readFile(placementsPath, "utf8")).placements).toEqual([
      originalPlacement,
    ]);

    await expect(store.deleteSectionDefinition("local-1")).rejects.toMatchObject({
      code: "IO_ERROR",
    });
    await expect(store.listSectionDefinitions()).resolves.toEqual([created]);
    await expect(store.listSectionPlacements()).resolves.toEqual([originalPlacement]);
    expect(JSON.parse(await readFile(placementsPath, "utf8")).placements).toEqual([
      originalPlacement,
    ]);

    // Restore definitions.json, then block placements.json (first write) and verify definitions remain intact.
    await rm(definitionsPath, { recursive: true });
    await writeFile(definitionsPath, savedDefinitionsBytes);
    const savedPlacementsBytes = await readFile(placementsPath, "utf8");
    await rm(placementsPath);
    await mkdir(placementsPath);
    await expect(store.deleteSectionDefinition("local-1")).rejects.toMatchObject({
      code: "IO_ERROR",
    });
    await expect(store.listSectionDefinitions()).resolves.toEqual([created]);
    expect(JSON.parse(await readFile(definitionsPath, "utf8")).sections).toEqual([created]);

    // Once placements.json is writable again, retrying delete removes both definition and placement.
    await rm(placementsPath, { recursive: true });
    await writeFile(placementsPath, savedPlacementsBytes);
    await expect(store.deleteSectionDefinition("local-1")).resolves.toBe(true);
    await expect(store.listSectionDefinitions()).resolves.toEqual([]);
    await expect(store.listSectionPlacements()).resolves.toEqual([]);
    await store.close();
  });
});
