import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  harnessIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
} from "@codexhost/shared-contracts";
import { describe, expect, it } from "vitest";

import { MappingStore } from "../src/index.js";

const harnessId = harnessIdSchema.parse("pi");

function makeMapping(sessionId: string, index: number) {
  return {
    hostTurnId: hostTurnIdSchema.parse(`turn-${index}`),
    nativeTurnRef: nativeTurnRefSchema.parse({
      harnessId,
      nativeSessionId: sessionId,
      nativeTurnKey: `native-turn-${index}`,
      formatVersion: 1,
    }),
    nativeCheckpointRef: nativeCheckpointRefSchema.parse({
      harnessId,
      nativeSessionId: sessionId,
      checkpointId: `cp-${index}`,
      formatVersion: 1,
    }),
  };
}

describe("MappingStore.replaceReadySessionPrefix", () => {
  it("replaces a multi-turn history with a strict prefix and clears stale usageSnapshot/failedTurns", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-prefix-rewind-"));
    try {
      const store = new MappingStore({ directory });
      await store.initialize();
      const hostThreadId = hostThreadIdSchema.parse("thread-prefix");
      const originalRef = nativeSessionRefSchema.parse({
        harnessId,
        nativeSessionId: "session-orig",
        formatVersion: 1,
      });
      await store.createProvisional({
        hostThreadId,
        createRequestId: "create-prefix",
        harnessId,
        cwd: "/repo",
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "paginated",
        title: "Keep Title",
      });
      await store.commitReady({
        hostThreadId,
        nativeSessionRef: originalRef,
        turnMappings: [
          makeMapping("session-orig", 0),
          makeMapping("session-orig", 1),
          makeMapping("session-orig", 2),
        ],
      });
      const withUsage = await store.saveUsageSnapshot(hostThreadId, originalRef, {
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
      });
      const rewoundRef = nativeSessionRefSchema.parse({
        harnessId,
        nativeSessionId: "session-rewound-1",
        formatVersion: 1,
      });
      const rewound = await store.replaceReadySessionPrefix({
        hostThreadId,
        expectedRevision: withUsage.revision,
        expectedNativeSessionRef: originalRef,
        nativeSessionRef: rewoundRef,
        turnMappings: [makeMapping("session-rewound-1", 0)],
      });

      expect(rewound.title).toBe("Keep Title");
      expect(rewound.nativeSessionRef).toEqual(rewoundRef);
      expect(rewound.turnMappings).toHaveLength(1);
      expect(rewound.turnMappings[0]?.hostTurnId).toBe("turn-0");
      expect(rewound.usageSnapshot).toBeUndefined();
      expect(store.supersededNativeSessionIds(harnessId)).toContain("session-orig");

      // Rewinding all remaining turns down to 0 turns also succeeds cleanly.
      const emptyRef = nativeSessionRefSchema.parse({
        harnessId,
        nativeSessionId: "session-empty",
        formatVersion: 1,
      });
      const emptied = await store.replaceReadySessionPrefix({
        hostThreadId,
        expectedRevision: rewound.revision,
        expectedNativeSessionRef: rewoundRef,
        nativeSessionRef: emptyRef,
        turnMappings: [],
      });
      expect(emptied.turnMappings).toEqual([]);
      expect(emptied.failedTurns).toBeUndefined();
      expect(emptied.nativeSessionRef).toEqual(emptyRef);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects non-prefix, same-length, and stale-revision replacements", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-prefix-rewind-reject-"));
    try {
      const store = new MappingStore({ directory });
      await store.initialize();
      const hostThreadId = hostThreadIdSchema.parse("thread-reject");
      const originalRef = nativeSessionRefSchema.parse({
        harnessId,
        nativeSessionId: "session-orig",
        formatVersion: 1,
      });
      await store.createProvisional({
        hostThreadId,
        createRequestId: "create-reject",
        harnessId,
        cwd: "/repo",
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "paginated",
      });
      const ready = await store.commitReady({
        hostThreadId,
        nativeSessionRef: originalRef,
        turnMappings: [makeMapping("session-orig", 0), makeMapping("session-orig", 1)],
      });
      const nextRef = nativeSessionRefSchema.parse({
        harnessId,
        nativeSessionId: "session-next",
        formatVersion: 1,
      });

      await expect(
        store.replaceReadySessionPrefix({
          hostThreadId,
          expectedRevision: ready.revision,
          expectedNativeSessionRef: originalRef,
          nativeSessionRef: nextRef,
          turnMappings: [makeMapping("session-next", 0), makeMapping("session-next", 1)],
        }),
      ).rejects.toThrow(/shorter/i);

      await expect(
        store.replaceReadySessionPrefix({
          hostThreadId,
          expectedRevision: ready.revision,
          expectedNativeSessionRef: originalRef,
          nativeSessionRef: nextRef,
          turnMappings: [makeMapping("session-next", 1)],
        }),
      ).rejects.toThrow(/prefix/i);

      await expect(
        store.replaceReadySessionPrefix({
          hostThreadId,
          expectedRevision: ready.revision - 1,
          expectedNativeSessionRef: originalRef,
          nativeSessionRef: nextRef,
          turnMappings: [makeMapping("session-next", 0)],
        }),
      ).rejects.toThrow(/expected record/i);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("MappingStore.removeUnmappedFailedTurns", () => {
  it("removes confirmed-unmapped failed turns, skips live-only no-ops, and rejects mapped/submitted/stale entries", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-rm-failed-"));
    try {
      const store = new MappingStore({ directory });
      await store.initialize();
      const hostThreadId = hostThreadIdSchema.parse("thread-rm-failed");
      const nativeRef = nativeSessionRefSchema.parse({
        harnessId,
        nativeSessionId: "session-orig",
        formatVersion: 1,
      });
      await store.createProvisional({
        hostThreadId,
        createRequestId: "create-rm-failed",
        harnessId,
        cwd: "/repo",
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "paginated",
      });
      let record = await store.commitReady({
        hostThreadId,
        nativeSessionRef: nativeRef,
        turnMappings: [makeMapping("session-orig", 0)],
      });
      record = await store.saveFailedTurn(hostThreadId, {
        hostTurnId: hostTurnIdSchema.parse("fail-unmapped-1"),
        afterTurnId: hostTurnIdSchema.parse("turn-0"),
        error: "executionFailed",
      });
      record = await store.saveFailedTurn(hostThreadId, {
        hostTurnId: hostTurnIdSchema.parse("fail-unmapped-2"),
        afterTurnId: hostTurnIdSchema.parse("turn-0"),
        error: "authenticationRequired",
      });
      record = await store.saveFailedTurn(hostThreadId, {
        hostTurnId: hostTurnIdSchema.parse("fail-with-ref"),
        afterTurnId: hostTurnIdSchema.parse("turn-0"),
        nativeTurnRef: nativeTurnRefSchema.parse({
          harnessId,
          nativeSessionId: "session-orig",
          nativeTurnKey: "native-turn-99",
          formatVersion: 1,
        }),
        error: "executionFailed",
      });
      record = await store.saveFailedTurn(
        hostThreadId,
        {
          hostTurnId: hostTurnIdSchema.parse("fail-with-sub"),
          afterTurnId: hostTurnIdSchema.parse("turn-0"),
          error: "executionFailed",
        },
        "sub-123",
      );

      // Unknown (live-only) ID is a no-op and does not bump revision.
      const unchanged = await store.removeUnmappedFailedTurns(hostThreadId, record.revision, [
        hostTurnIdSchema.parse("live-only"),
      ]);
      expect(unchanged.revision).toBe(record.revision);

      // Rejects stale revision, mapped ID, nativeTurnRef, and submissionId.
      await expect(
        store.removeUnmappedFailedTurns(hostThreadId, record.revision - 1, [
          hostTurnIdSchema.parse("fail-unmapped-1"),
        ]),
      ).rejects.toThrow(/stale/i);
      await expect(
        store.removeUnmappedFailedTurns(hostThreadId, record.revision, [
          hostTurnIdSchema.parse("turn-0"),
        ]),
      ).rejects.toThrow(/Native mapping/i);
      await expect(
        store.removeUnmappedFailedTurns(hostThreadId, record.revision, [
          hostTurnIdSchema.parse("fail-with-ref"),
        ]),
      ).rejects.toThrow(/Native Turn reference/i);
      await expect(
        store.removeUnmappedFailedTurns(hostThreadId, record.revision, [
          hostTurnIdSchema.parse("fail-with-sub"),
        ]),
      ).rejects.toThrow(/submission ID/i);

      // Removes only the confirmed-unmapped target.
      const afterOne = await store.removeUnmappedFailedTurns(hostThreadId, record.revision, [
        hostTurnIdSchema.parse("fail-unmapped-1"),
      ]);
      expect(afterOne.failedTurns?.map((t) => t.hostTurnId)).toEqual([
        "fail-unmapped-2",
        "fail-with-ref",
        "fail-with-sub",
      ]);

      // Clearing all failedTurns omits the field (undefined).
      const singleDir = await mkdtemp(path.join(os.tmpdir(), "codexhost-rm-failed-empty-"));
      try {
        const single = new MappingStore({ directory: singleDir });
        await single.initialize();
        await single.createProvisional({
          hostThreadId,
          createRequestId: "create-empty",
          harnessId,
          cwd: "/repo",
          transportModelId: "codexhost/pi-native",
          ephemeral: false,
          historyMode: "paginated",
        });
        await single.saveFailedTurn(hostThreadId, {
          hostTurnId: hostTurnIdSchema.parse("only-fail"),
          error: "executionFailed",
        });
        const before = await single.getThread(hostThreadId);
        const cleared = await single.removeUnmappedFailedTurns(hostThreadId, before!.revision, [
          hostTurnIdSchema.parse("only-fail"),
        ]);
        expect(cleared.failedTurns).toBeUndefined();
      } finally {
        await rm(singleDir, { recursive: true, force: true });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
