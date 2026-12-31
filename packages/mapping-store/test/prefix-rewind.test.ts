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

  it("removes unmapped failedTurns with CAS checks and honors removeFailedTurnIds on prefix replacement", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-failed-turn-prune-"));
    try {
      const store = new MappingStore({ directory });
      await store.initialize();
      const hostThreadId = hostThreadIdSchema.parse("thread-failed-prune");
      const originalRef = nativeSessionRefSchema.parse({
        harnessId,
        nativeSessionId: "session-orig",
        formatVersion: 1,
      });
      await store.createProvisional({
        hostThreadId,
        createRequestId: "create-failed-prune",
        harnessId,
        cwd: "/repo",
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "paginated",
      });
      await store.commitReady({
        hostThreadId,
        nativeSessionRef: originalRef,
        turnMappings: [makeMapping("session-orig", 0), makeMapping("session-orig", 1)],
      });
      const failedMid = hostTurnIdSchema.parse("failed-mid");
      const failedTail = hostTurnIdSchema.parse("failed-tail");
      await store.saveFailedTurn(
        hostThreadId,
        {
          hostTurnId: failedMid,
          afterTurnId: hostTurnIdSchema.parse("turn-0"),
          error: "executionFailed",
        },
        "sub-mid",
      );
      const withTail = await store.saveFailedTurn(hostThreadId, {
        hostTurnId: failedTail,
        afterTurnId: hostTurnIdSchema.parse("turn-1"),
        error: "executionFailed",
      });

      // Stale revision and mapped turn removals must fail closed.
      await expect(
        store.removeFailedTurns({
          hostThreadId,
          expectedRevision: withTail.revision - 1,
          hostTurnIds: [failedTail],
        }),
      ).rejects.toThrow(/stale/i);
      await expect(
        store.removeFailedTurns({
          hostThreadId,
          expectedRevision: withTail.revision,
          hostTurnIds: [hostTurnIdSchema.parse("turn-1")],
        }),
      ).rejects.toThrow(/Native history/i);

      const prunedTail = await store.removeFailedTurns({
        hostThreadId,
        expectedRevision: withTail.revision,
        hostTurnIds: [failedTail],
      });
      expect(prunedTail.failedTurns?.map((f) => f.hostTurnId)).toEqual([failedMid]);
      expect(prunedTail.turnMappings.map((m) => m.hostTurnId)).toEqual(["turn-0", "turn-1"]);

      // Rewinding to failedMid drops both turn-1 and failedMid (whose afterTurnId is retained turn-0).
      const rewoundRef = nativeSessionRefSchema.parse({
        harnessId,
        nativeSessionId: "session-after-mid",
        formatVersion: 1,
      });
      const rewound = await store.replaceReadySessionPrefix({
        hostThreadId,
        expectedRevision: prunedTail.revision,
        expectedNativeSessionRef: originalRef,
        nativeSessionRef: rewoundRef,
        turnMappings: [makeMapping("session-after-mid", 0)],
        removeFailedTurnIds: [failedMid],
      });
      expect(rewound.turnMappings.map((m) => m.hostTurnId)).toEqual(["turn-0"]);
      expect(rewound.failedTurns).toBeUndefined();
      expect(rewound.failedTurnSubmissions).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
