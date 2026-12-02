import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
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
});
