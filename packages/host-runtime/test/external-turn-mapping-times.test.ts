import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MappingStore } from "@codexhost/mapping-store";
import {
  harnessIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  nativeTurnRefSchema,
} from "@codexhost/shared-contracts";

import { ExternalThreadRepository } from "../src/external-thread-repository.js";

describe("External turn timing fallback in MappingStore", () => {
  it("persists turn timings and restores them when native snapshots omit timestamps", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ch-turn-times-"));
    const store = new MappingStore({ directory });
    const repository = new ExternalThreadRepository(store);
    try {
      await repository.initialize();
      const harnessId = harnessIdSchema.parse("antigravity");
      const hostThreadId = hostThreadIdSchema.parse("host-thread-1");
      const hostTurnId = hostTurnIdSchema.parse("host-turn-1");
      const nativeSessionRef = {
        harnessId,
        nativeSessionId: "native-session-1",
        formatVersion: 1 as const,
      };
      const nativeTurnRef = nativeTurnRefSchema.parse({
        harnessId,
        nativeSessionId: "native-session-1",
        nativeTurnKey: "turn-1",
        formatVersion: 1,
      });

      const created = await repository.createProvisional({
        hostThreadId,
        createRequestId: "req-1",
        harnessId,
        cwd: "/project",
        transportModelId: "default",
        ephemeral: false,
        historyMode: "paginated",
      });
      const ready = await repository.commitNative(created.hostThreadId, nativeSessionRef, []);
      const persisted = await repository.persistTurn(ready, hostTurnId, nativeTurnRef, undefined, {
        startedAtMs: 1_700_000_000_000,
        completedAtMs: 1_700_000_005_500,
      });

      const aligned = await repository.alignSnapshot(persisted, {
        turns: [
          {
            nativeTurnRef,
            input: [{ type: "text", text: "hello" }],
            items: [
              {
                item: { type: "agentMessage", itemId: "item-1", text: "hi" },
                outcome: { status: "succeeded" },
              },
            ],
            outcome: { status: "succeeded" },
          },
        ],
      });
      expect(aligned.turns[0]).toMatchObject({
        id: hostTurnId,
        startedAt: 1_700_000_000,
        completedAt: 1_700_000_005,
        durationMs: 5_500,
      });

      const nativeTimed = await repository.alignSnapshot(aligned.record, {
        turns: [
          {
            nativeTurnRef,
            startedAtMs: 1_700_000_010_000,
            completedAtMs: 1_700_000_012_000,
            input: [{ type: "text", text: "hello" }],
            items: [
              {
                item: { type: "agentMessage", itemId: "item-1", text: "hi" },
                outcome: { status: "succeeded" },
              },
            ],
            outcome: { status: "succeeded" },
          },
        ],
      });
      expect(nativeTimed.turns[0]).toMatchObject({
        id: hostTurnId,
        startedAt: 1_700_000_010,
        completedAt: 1_700_000_012,
        durationMs: 2_000,
      });

      const partial = await repository.alignSnapshot(nativeTimed.record, {
        turns: [
          {
            nativeTurnRef,
            startedAtMs: 1_700_000_099_000,
            input: [{ type: "text", text: "hello" }],
            items: [
              {
                item: { type: "agentMessage", itemId: "item-1", text: "hi" },
                outcome: { status: "succeeded" },
              },
            ],
            outcome: { status: "succeeded" },
          },
        ],
      });
      expect(partial.turns[0]).toMatchObject({
        id: hostTurnId,
        startedAt: 1_700_000_010,
        completedAt: 1_700_000_012,
        durationMs: 2_000,
      });

      const negativeNative = await repository.alignSnapshot(partial.record, {
        turns: [
          {
            nativeTurnRef,
            startedAtMs: -1,
            completedAtMs: 1_700_000_099_000,
            input: [{ type: "text", text: "hello" }],
            items: [
              {
                item: { type: "agentMessage", itemId: "item-1", text: "hi" },
                outcome: { status: "succeeded" },
              },
            ],
            outcome: { status: "succeeded" },
          },
        ],
      });
      expect(negativeNative.turns[0]).toMatchObject({
        id: hostTurnId,
        startedAt: 1_700_000_010,
        completedAt: 1_700_000_012,
        durationMs: 2_000,
      });

      const fractionalNative = await repository.alignSnapshot(negativeNative.record, {
        turns: [
          {
            nativeTurnRef,
            startedAtMs: 1_700_000_020_000.75,
            completedAtMs: 1_700_000_023_000.25,
            input: [{ type: "text", text: "hello" }],
            items: [
              {
                item: { type: "agentMessage", itemId: "item-1", text: "hi" },
                outcome: { status: "succeeded" },
              },
            ],
            outcome: { status: "succeeded" },
          },
        ],
      });
      expect(fractionalNative.turns[0]).toMatchObject({
        id: hostTurnId,
        startedAt: 1_700_000_020,
        completedAt: 1_700_000_023,
        durationMs: 3_000,
      });
      expect(fractionalNative.record.turnTimes?.[hostTurnId]).toEqual({
        startedAtMs: 1_700_000_020_000,
        completedAtMs: 1_700_000_023_000,
      });

      const threadFile = JSON.parse(
        await readFile(path.join(directory, "threads", `${hostThreadId}.json`), "utf8"),
      ) as Record<string, unknown>;
      expect(threadFile.turnTimes).toBeUndefined();
      expect((threadFile.turnMappings as Array<Record<string, unknown>>)[0]).not.toHaveProperty(
        "startedAtMs",
      );
      expect((threadFile.turnMappings as Array<Record<string, unknown>>)[0]).not.toHaveProperty(
        "completedAtMs",
      );

      const metadataFile = JSON.parse(
        await readFile(path.join(directory, "thread-metadata", `${hostThreadId}.json`), "utf8"),
      ) as Record<string, unknown>;
      expect(metadataFile.turnTimes).toEqual({
        [hostTurnId]: {
          startedAtMs: 1_700_000_020_000,
          completedAtMs: 1_700_000_023_000,
        },
      });
    } finally {
      await repository.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps core turnMappings and rollback commits intact when turnTimes sidecar writes fail", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ch-turn-times-fail-"));
    const store = new MappingStore({ directory });
    const diagnose = vi.fn();
    const repository = new ExternalThreadRepository(store, diagnose);
    try {
      await repository.initialize();
      const harnessId = harnessIdSchema.parse("antigravity");
      const hostThreadId = hostThreadIdSchema.parse("host-thread-fail");
      const turn1Id = hostTurnIdSchema.parse("host-turn-1");
      const turn2Id = hostTurnIdSchema.parse("host-turn-2");
      const session1 = {
        harnessId,
        nativeSessionId: "native-session-1",
        formatVersion: 1 as const,
      };
      const session2 = {
        harnessId,
        nativeSessionId: "native-session-2",
        formatVersion: 1 as const,
      };
      const turn1Ref = nativeTurnRefSchema.parse({
        harnessId,
        nativeSessionId: "native-session-1",
        nativeTurnKey: "turn-1",
        formatVersion: 1,
      });
      const turn2Ref = nativeTurnRefSchema.parse({
        harnessId,
        nativeSessionId: "native-session-1",
        nativeTurnKey: "turn-2",
        formatVersion: 1,
      });

      const created = await repository.createProvisional({
        hostThreadId,
        createRequestId: "req-fail",
        harnessId,
        cwd: "/project",
        transportModelId: "default",
        ephemeral: false,
        historyMode: "paginated",
      });
      const ready = await repository.commitNative(created.hostThreadId, session1, []);
      const withPreview = await repository.updateMetadata(ready.hostThreadId, { preview: "hi" });

      // Block thread-metadata/<id>.json writes with a directory.
      const blockedMetadataPath = path.join(directory, "thread-metadata", `${hostThreadId}.json`);
      await rm(blockedMetadataPath, { force: true });
      await mkdir(blockedMetadataPath, { recursive: true });

      const afterTurn1 = await repository.persistTurn(withPreview, turn1Id, turn1Ref, undefined, {
        startedAtMs: 1_700_000_000_000,
        completedAtMs: 1_700_000_001_000,
      });
      expect(afterTurn1.turnMappings.map((m) => m.hostTurnId)).toEqual([turn1Id]);
      expect(afterTurn1.turnTimes).toBeUndefined();
      expect(diagnose).toHaveBeenCalledTimes(1);

      const afterTurn2 = await repository.persistTurn(afterTurn1, turn2Id, turn2Ref, undefined, {
        startedAtMs: 1_700_000_002_000,
        completedAtMs: 1_700_000_003_000,
      });
      expect(afterTurn2.turnMappings.map((m) => m.hostTurnId)).toEqual([turn1Id, turn2Id]);

      const rolledBack = await repository.commitLastTurnRollback(afterTurn2, session2, {
        turns: [
          {
            nativeTurnRef: { ...turn1Ref, nativeSessionId: session2.nativeSessionId },
            startedAtMs: 1_700_000_000_000,
            completedAtMs: 1_700_000_001_500,
            input: [{ type: "text", text: "hi" }],
            items: [],
            outcome: { status: "succeeded" },
          },
        ],
      });
      expect(rolledBack.record.nativeSessionRef?.nativeSessionId).toBe("native-session-2");
      expect(rolledBack.record.turnMappings.map((m) => m.hostTurnId)).toEqual([turn1Id]);
      expect(diagnose).toHaveBeenCalledTimes(3);
    } finally {
      await repository.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
