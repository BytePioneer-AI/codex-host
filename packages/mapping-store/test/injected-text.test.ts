import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  harnessIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  nativeSessionRefSchema,
  threadRoleSnapshotSchema,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it } from "vitest";

import { MappingStore } from "../src/index.js";

const harnessId = harnessIdSchema.parse("pi");
const hostThreadId = hostThreadIdSchema.parse("side-chat");
const directories: string[] = [];
const stores: MappingStore[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function open(
  directory: string,
  diagnose?: (message: string) => void,
): Promise<MappingStore> {
  const store = new MappingStore({ directory, ...(diagnose ? { diagnose } : {}) });
  stores.push(store);
  await store.initialize();
  return store;
}

async function setup(
  roleSnapshot?: ThreadRoleSnapshot,
): Promise<{ directory: string; store: MappingStore }> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-injected-"));
  directories.push(directory);
  const store = await open(directory);
  await store.createProvisional({
    hostThreadId,
    createRequestId: "create-side-chat",
    harnessId,
    cwd: "/synthetic",
    transportModelId: "codexhost/pi-native",
    ephemeral: false,
    historyMode: "paginated",
    ...(roleSnapshot ? { roleSnapshot, pendingInjectedText: ["Role instructions"] } : {}),
  });
  await store.commitReady({
    hostThreadId,
    nativeSessionRef: nativeSessionRefSchema.parse({
      harnessId,
      nativeSessionId: "side-chat-session",
      formatVersion: 1,
    }),
  });
  return { directory, store };
}

function prefix(turn: number) {
  return { hostTurnId: hostTurnIdSchema.parse(`turn-${turn}`), length: 9, sha256: "a".repeat(64) };
}

describe("Injected text held for the next Turn", () => {
  it("keeps the held texts when an append would pass the limit", async () => {
    const { store } = await setup();
    const texts = Array.from({ length: 64 }, (_, index) => `context ${index}`);
    await store.appendPendingInjectedText(hostThreadId, texts);
    await expect(store.appendPendingInjectedText(hostThreadId, ["one more"])).rejects.toMatchObject(
      { code: "INVALID_RECORD" },
    );
    expect((await store.getThread(hostThreadId))?.pendingInjectedText).toEqual(texts);
  });

  it("releases only the held texts a Turn carried, even when the same text is held again", async () => {
    const { store } = await setup();
    await store.appendPendingInjectedText(hostThreadId, ["A"]);
    // Two Turns carried A. The first release frees it; A is held again, and B, before the second.
    await store.consumePendingInjectedText(hostThreadId, 1, prefix(1));
    await store.appendPendingInjectedText(hostThreadId, ["A", "B"]);
    const record = await store.consumePendingInjectedText(hostThreadId, 1, prefix(2));
    expect(record.pendingInjectedText).toEqual(["A", "B"]);
    expect(record.releasedInjectedTexts).toBe(1);
    expect(record.injectedTurnPrefixes?.map(({ hostTurnId }) => hostTurnId)).toEqual([
      "turn-1",
      "turn-2",
    ]);
  });

  it("keeps creation-time Role snapshots independently of pending instructions and edits", async () => {
    const snapshot = threadRoleSnapshotSchema.parse({
      slug: "reviewer",
      name: "审查官",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
    });
    const { directory, store } = await setup(snapshot);
    expect(await store.getThread(hostThreadId)).toMatchObject({
      roleSnapshot: snapshot,
      pendingInjectedText: ["Role instructions"],
    });
    await store.consumePendingInjectedText(hostThreadId, 1, prefix(1));
    await store.setTitle(hostThreadId, "A new Thread title");
    await store.saveOfficialRoleSnapshot("native:1", snapshot);
    await expect(
      store.saveOfficialRoleSnapshot("native:1", { ...snapshot, name: "Edited" }),
    ).rejects.toMatchObject({ code: "EEXIST" });
    await store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = await open(directory);
    expect(await reopened.getThread(hostThreadId)).toMatchObject({
      title: "A new Thread title",
      roleSnapshot: snapshot,
      injectedTurnPrefixes: [prefix(1)],
    });
    expect((await reopened.getThread(hostThreadId))?.pendingInjectedText).toBeUndefined();
    expect(await reopened.getOfficialRoleSnapshot("native:1")).toEqual(snapshot);
  });

  it("degrades unknown future or corrupt Role snapshots without quarantining Threads or throwing", async () => {
    const { directory, store } = await setup();
    await store.close();
    stores.splice(stores.indexOf(store), 1);

    const threadFile = path.join(directory, "threads", `${hostThreadId}.json`);
    const raw = JSON.parse(await readFile(threadFile, "utf8")) as Record<string, unknown>;
    raw.roleSnapshot = {
      slug: "future-role",
      name: "Future Otter",
      avatar: "builtin:future-17th-otter",
      accentColor: "cobalt",
    };
    await writeFile(threadFile, `${JSON.stringify(raw)}\n`, "utf8");

    const officialDir = path.join(directory, "official-role-snapshots");
    await mkdir(officialDir, { recursive: true });
    await writeFile(path.join(officialDir, "native-corrupt.json"), "{not-json", "utf8");
    await writeFile(
      path.join(officialDir, "native-future.json"),
      JSON.stringify({
        slug: "future-role",
        name: "Future Otter",
        avatar: "builtin:future-17th-otter",
        accentColor: "stone",
      }),
      "utf8",
    );

    const warnings: string[] = [];
    const reopened = await open(directory, (message) => warnings.push(message));
    const thread = await reopened.getThread(hostThreadId);
    expect(thread).not.toBeNull();
    expect(thread?.roleSnapshot).toBeUndefined();
    expect(await reopened.getOfficialRoleSnapshot("native-corrupt")).toBeNull();
    expect(await reopened.getOfficialRoleSnapshot("native-future")).toBeNull();
    expect((await reopened.listOfficialRoleSnapshots()).size).toBe(0);
    expect(warnings.some((entry) => entry.includes("native-corrupt.json"))).toBe(true);
    expect(warnings.some((entry) => entry.includes("native-future.json"))).toBe(true);

    // Repeated listOfficialRoleSnapshots reuses cached directory state without re-emitting parse diagnostics,
    // and invalidates immediately on saveOfficialRoleSnapshot / removeOfficialRoleSnapshot.
    const warnCountBefore = warnings.length;
    expect((await reopened.listOfficialRoleSnapshots()).size).toBe(0);
    expect(warnings.length).toBe(warnCountBefore);
    await reopened.saveOfficialRoleSnapshot("native-valid", {
      slug: "reviewer",
      name: "Reviewer",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
    });
    expect((await reopened.listOfficialRoleSnapshots()).get("native-valid")?.slug).toBe("reviewer");
    await reopened.removeOfficialRoleSnapshot("native-valid");
    expect((await reopened.listOfficialRoleSnapshots()).has("native-valid")).toBe(false);
  });

  it("keeps the prefix of every Turn that delivered injected text", async () => {
    const { directory, store } = await setup();
    for (let turn = 1; turn <= 70; turn++) {
      await store.appendPendingInjectedText(hostThreadId, ["context"]);
      await store.consumePendingInjectedText(hostThreadId, turn, prefix(turn));
    }
    await store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = await open(directory);
    const record = await reopened.getThread(hostThreadId);
    expect(record?.injectedTurnPrefixes).toHaveLength(70);
    expect(record?.pendingInjectedText).toBeUndefined();
  });

  it("persists the injected prefix offset while accepting legacy entries without one", async () => {
    const { directory, store } = await setup();
    await store.appendPendingInjectedText(hostThreadId, ["A", "B"]);
    await store.consumePendingInjectedText(hostThreadId, 1, prefix(1));
    await store.consumePendingInjectedText(hostThreadId, 2, { ...prefix(2), offset: 12 });
    await store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = await open(directory);
    const prefixes = (await reopened.getThread(hostThreadId))?.injectedTurnPrefixes;
    expect(prefixes).toHaveLength(2);
    expect(prefixes?.[0]).toMatchObject(prefix(1));
    expect(prefixes?.[1]).toEqual({ ...prefix(2), offset: 12 });
  });

  it("persists official Codex injected Turn prefixes across reopen and removes them with the Thread snapshot", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-official-prefix-"));
    directories.push(directory);
    const store = await open(directory);
    const snapshot = threadRoleSnapshotSchema.parse({
      slug: "reviewer",
      name: "Reviewer",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
    });
    const first = {
      hostTurnId: hostTurnIdSchema.parse("turn-1"),
      length: 42,
      sha256: "a".repeat(64),
      offset: 0,
    };
    const second = {
      hostTurnId: hostTurnIdSchema.parse("turn-2"),
      length: 64,
      sha256: "b".repeat(64),
      offset: 30,
    };

    await store.saveOfficialRoleSnapshot("native:compact-1", snapshot);
    await store.recordOfficialInjectedTurnPrefix("native:compact-1", first);
    await store.recordOfficialInjectedTurnPrefix("native:compact-1", second);
    expect(store.hasOfficialInjectedTurnPrefixes("native:compact-1")).toBe(true);
    expect(store.getOfficialInjectedTurnPrefix("native:compact-1", "turn-1")).toEqual(first);
    expect(store.getOfficialInjectedTurnPrefixByTurnId("turn-2")).toEqual({
      threadId: "native:compact-1",
      prefix: second,
    });
    await store.close();
    stores.splice(stores.indexOf(store), 1);

    const reopened = await open(directory);
    expect(reopened.hasOfficialInjectedTurnPrefixes("native:compact-1")).toBe(true);
    expect(reopened.getOfficialInjectedTurnPrefix("native:compact-1", "turn-1")).toEqual(first);
    expect(reopened.getOfficialInjectedTurnPrefix("native:compact-1", "turn-2")).toEqual(second);
    expect(reopened.getOfficialInjectedTurnPrefixByTurnId("turn-2")).toEqual({
      threadId: "native:compact-1",
      prefix: second,
    });

    await reopened.removeOfficialRoleSnapshot("native:compact-1");
    expect(reopened.hasOfficialInjectedTurnPrefixes("native:compact-1")).toBe(false);
    expect(reopened.getOfficialInjectedTurnPrefixByTurnId("turn-1")).toBeUndefined();
    await reopened.close();
    stores.splice(stores.indexOf(reopened), 1);

    const afterDelete = await open(directory);
    expect(afterDelete.hasOfficialInjectedTurnPrefixes("native:compact-1")).toBe(false);
  });
});
