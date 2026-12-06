import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import {
  GROUP_CONTEXT_MAX_BYTES,
  GROUPS_CREATE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_MEMORY_CONSOLIDATE_METHOD,
  GROUPS_MEMORY_HISTORY_METHOD,
  GROUPS_MEMORY_ITEM_ADD_METHOD,
  GROUPS_MEMORY_ITEM_GET_METHOD,
  GROUPS_MEMORY_ITEM_REINFORCE_METHOD,
  GROUPS_MEMORY_ITEM_TRANSITION_METHOD,
  GROUPS_MEMORY_ITEMS_LIST_METHOD,
  GROUPS_MEMORY_PROMOTE_APPLY_METHOD,
  GROUPS_MEMORY_PROMOTE_PLAN_METHOD,
  GROUPS_MEMORY_ROLLBACK_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_REFLECT_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  ROLES_GET_METHOD,
  ROLES_SAVE_METHOD,
  formatGroupMemberMentionLink,
  groupsCreateResultSchema,
  groupsGetResultSchema,
  groupsMemoryConsolidateResultSchema,
  groupsMemoryHistoryResultSchema,
  groupsMemoryItemAddResultSchema,
  groupsMemoryItemGetResultSchema,
  groupsMemoryItemReinforceResultSchema,
  groupsMemoryItemTransitionResultSchema,
  groupsMemoryItemsListResultSchema,
  groupsMemoryPromoteApplyResultSchema,
  groupsMemoryPromotePlanResultSchema,
  groupsMemoryRollbackResultSchema,
  groupsReadMemoryResultSchema,
  groupsReflectResultSchema,
  parseGroupContextMessage,
  type GroupMemoryItem,
  type GroupMemoryStoreState,
} from "@codexhost/shared-contracts";
import { expect, it } from "vitest";
import { boundDelegationToken } from "../src/bearer-token.js";
import { cliCredentialsPath } from "../src/cli-credentials.js";
import { runDelegationCli } from "../src/delegation-cli.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import { externalClientRouter } from "../src/external-client-routes.js";
import {
  externalClientDescriptorPath,
  startExternalClientServer,
} from "../src/external-client-server.js";
import { ExternalClientRegistry } from "../src/external-clients.js";
import { ExternalThreadRepository } from "../src/external-thread-repository.js";
import { packGroupContextWithImages } from "../src/group-context-packer.js";
import {
  buildGroupReflectContext,
  computeGroupImprovementHint,
  projectGroupMemoryForContext,
  scoreGroupMemoryItem,
} from "../src/group-memory-engine.js";
import { GroupRoomHost, type GroupRoomStore } from "../src/group-room-host.js";
import { createFixture, messageParams, stopFixture, turnEvent } from "./app-server-host-fixture.js";
import { groupMember, groupMessage, groupRoom } from "./group-chat-fixture.js";

async function cli(environment: NodeJS.ProcessEnv, arguments_: string[], text?: string) {
  const output = new PassThrough();
  const diagnosticOutput = new PassThrough();
  const code = await runDelegationCli({
    arguments: arguments_,
    environment,
    output,
    diagnosticOutput,
    ...(text === undefined ? {} : { stdin: Readable.from([text]) }),
  });
  return {
    code,
    output: output.read()?.toString() ?? "",
    error: diagnosticOutput.read()?.toString() ?? "",
  };
}

function makeItem(overrides: Partial<GroupMemoryItem> = {}): GroupMemoryItem {
  const createdAt = "2026-01-01T00:00:00.000Z";
  return {
    id: "DEC-001",
    kind: "decision",
    status: "verified",
    summary: "Default decision summary",
    tags: [],
    helpfulCount: 0,
    harmfulCount: 0,
    authorType: "user",
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

it("scores reinforcement, anti-poisoning suppression, type-specific decay, progressive projection, and high-signal hints", () => {
  const nowMs = Date.parse("2026-01-20T00:00:00.000Z"); // 19 days after createdAt
  const rule = scoreGroupMemoryItem(makeItem({ id: "RUL-001", kind: "rule" }), {
    nowMs,
    roomLastSeq: 200,
  });
  const staleState = scoreGroupMemoryItem(
    makeItem({ id: "STA-002", kind: "state", status: "candidate", sourceSeqs: [10] }),
    { nowMs, roomLastSeq: 200 },
  );
  const reinforcedPattern = scoreGroupMemoryItem(
    makeItem({
      id: "PAT-003",
      kind: "pattern",
      status: "verified",
      helpfulCount: 3,
      lastReinforcedAt: "2026-01-19T12:00:00.000Z",
    }),
    { nowMs, roomLastSeq: 200 },
  );
  const poisoned = scoreGroupMemoryItem(
    makeItem({
      id: "ERR-004",
      kind: "error",
      status: "candidate",
      helpfulCount: 0,
      harmfulCount: 2,
      flaggedHarmful: true,
    }),
    { nowMs, roomLastSeq: 200 },
  );

  expect(rule.effectiveActive).toBe(true);
  expect(rule.decayed).toBe(false);
  expect(staleState.decayed).toBe(true);
  expect(staleState.effectiveActive).toBe(false);
  expect(reinforcedPattern.promotionCandidate).toBe(true);
  expect(reinforcedPattern.salience).toBeGreaterThan(rule.salience);
  expect(poisoned.effectiveActive).toBe(false);
  expect(poisoned.promotionCandidate).toBe(false);

  // Progressive disclosure keeps top-ranked items within a tight budget and emits an omission hint.
  const roomId = "2fa2c08a-d0af-42e5-bc88-a391787ea685";
  const items: GroupMemoryItem[] = [
    makeItem({
      id: "RUL-001",
      kind: "rule",
      status: "pinned",
      summary: "Always preserve schema compatibility",
    }),
    makeItem({
      id: "PAT-002",
      kind: "pattern",
      helpfulCount: 3,
      summary: "Verify fixes with focused vitest runs",
    }),
    ...Array.from({ length: 12 }, (_, idx) =>
      makeItem({
        id: `DEC-${String(idx + 3).padStart(3, "0")}`,
        summary: `Decision entry number ${idx + 3} with extra context padding`,
      }),
    ),
  ];
  const itemsState: GroupMemoryStoreState = {
    version: 5,
    nextSequence: 15,
    lastConsolidatedSeq: 0,
    items,
    updatedAt: "2026-01-19T12:00:00.000Z",
  };

  const projected = projectGroupMemoryForContext({
    roomId,
    notes: "# Manual Notes\nKeep diffs small.",
    itemsState,
    roomLastSeq: 40,
    maxEscapedBytes: 600,
    nowMs,
  });
  expect(projected.shownItems).toBeGreaterThan(0);
  expect(projected.omittedItems).toBeGreaterThan(0);
  expect(projected.content).toContain("# Manual Notes");
  expect(projected.content).toContain("[RUL-001][pinned]");
  expect(projected.content).toContain(`group memory list ${roomId}`);

  // When no active items exist, projection returns raw notes verbatim.
  const notesOnly = projectGroupMemoryForContext({
    roomId,
    notes: "# Plain Notes",
    itemsState: { ...itemsState, items: [poisoned.item] },
    roomLastSeq: 40,
    maxEscapedBytes: 2_048,
    nowMs,
  });
  expect(notesOnly.content).toBe("# Plain Notes");
  expect(notesOnly.totalActiveItems).toBe(0);

  // High-signal hint fires on harmful items, compaction, or unconsolidated threshold without spamming.
  const self = groupMember("lead", { lastRosterVersion: 1, lastMemoryVersion: 4 });
  const room = groupRoom([self], { roomId, lastSeq: 30, memoryVersion: 5 });
  const hint = computeGroupImprovementHint({
    room,
    member: self,
    itemsState,
    compacted: false,
    lastHintedSeq: 0,
    nowMs,
  });
  expect(hint).toContain(`group memory consolidate ${roomId} --through-seq 30`);

  const debouncedHint = computeGroupImprovementHint({
    room,
    member: self,
    itemsState,
    compacted: false,
    lastHintedSeq: 25,
    nowMs,
  });
  expect(debouncedHint).toBeUndefined();

  const packed = packGroupContextWithImages(room, self, [groupMessage(roomId, 30, "status?")], {
    memory: { version: 5, content: "# Manual", itemsState, nowMs },
    improvementHint: hint,
  });
  expect(Buffer.byteLength(packed.context, "utf8")).toBeLessThanOrEqual(GROUP_CONTEXT_MAX_BYTES);
  expect(packed.context).toContain('<memory version="5">');
  expect(packed.context).toContain("[RUL-001][pinned]");
  expect(packed.context).toContain("<improvement_hint>");
  expect(parseGroupContextMessage(packed.context)?.messages[0]?.content).toBe("status?");

  // Oversized notes with active items keep both notes read and structured memory list hints.
  const oversizedNotesProjected = projectGroupMemoryForContext({
    roomId,
    notes: `# Notes\n${"N".repeat(2_000)}`,
    itemsState,
    roomLastSeq: 40,
    maxEscapedBytes: 500,
    nowMs,
  });
  expect(oversizedNotesProjected.budgetExhaustedWithActiveItems).toBe(false);
  expect(oversizedNotesProjected.content).toContain(`group memory read ${roomId}`);
  expect(oversizedNotesProjected.content).toContain(`group memory list ${roomId}`);

  // When budget fits cleared="true" (~44B) but cannot fit even the active-item list pointer (~100B),
  // the packer must omit <memory> completely (never emit cleared="true") and set memoryDelivered=false.
  const impossibleBudget = projectGroupMemoryForContext({
    roomId,
    notes: "# Notes",
    itemsState,
    roomLastSeq: 40,
    maxEscapedBytes: 40,
    nowMs,
  });
  expect(impossibleBudget.budgetExhaustedWithActiveItems).toBe(true);
  // Build a roster that leaves ~70 bytes of optional budget (enough for cleared="true", too small for list hint).
  let tightPacked = packGroupContextWithImages(room, self, [groupMessage(roomId, 30, "hi")]);
  let foundTightWindow = false;
  for (let noteLen = 650; noteLen <= 850; noteLen += 2) {
    const candidateRoom = groupRoom(
      [
        self,
        ...Array.from({ length: 18 }, (_, i) =>
          groupMember(`peer${i}`, { note: "X".repeat(noteLen) }),
        ),
      ],
      { roomId, lastSeq: 30, memoryVersion: 5 },
    );
    const clearedProbe = packGroupContextWithImages(
      candidateRoom,
      { ...self, lastRosterVersion: 0, lastMemoryVersion: 0 },
      [groupMessage(roomId, 30, "hi")],
      { memory: { version: 5, content: "", nowMs }, includeMemory: true },
    );
    const activeProbe = packGroupContextWithImages(
      candidateRoom,
      { ...self, lastRosterVersion: 0, lastMemoryVersion: 0 },
      [groupMessage(roomId, 30, "hi")],
      { memory: { version: 5, content: "", itemsState, nowMs }, includeMemory: true },
    );
    if (
      clearedProbe.context.includes('cleared="true"') &&
      !activeProbe.context.includes("<memory")
    ) {
      tightPacked = activeProbe;
      foundTightWindow = true;
      break;
    }
  }
  expect(foundTightWindow).toBe(true);
  expect(Buffer.byteLength(tightPacked.context, "utf8")).toBeLessThanOrEqual(
    GROUP_CONTEXT_MAX_BYTES,
  );
  expect(tightPacked.context).not.toContain("<memory");
  expect(tightPacked.memoryDelivered).toBe(false);

  // <memory> is budgeted before <improvement_hint>: find a budget window where <memory> alone fits
  // AND <improvement_hint> alone fits, but both together exceed the remaining budget; when passed
  // together, <memory> must be retained and <improvement_hint> omitted.
  const largeHint = `Context compacted: rely on <memory> above. ${"H".repeat(220)}`;
  let foundPriorityWindow = false;
  let prioritizedPack = packGroupContextWithImages(room, self, [groupMessage(roomId, 30, "hi")]);
  for (let noteLen = 650; noteLen <= 850; noteLen += 2) {
    const candidateRoom = groupRoom(
      [
        self,
        ...Array.from({ length: 18 }, (_, i) =>
          groupMember(`peer${i}`, { note: "X".repeat(noteLen) }),
        ),
      ],
      { roomId, lastSeq: 30, memoryVersion: 5 },
    );
    const memOnly = packGroupContextWithImages(
      candidateRoom,
      { ...self, lastRosterVersion: 0, lastMemoryVersion: 0 },
      [groupMessage(roomId, 30, "hi")],
      { memory: { version: 5, content: "", itemsState, nowMs }, includeMemory: true },
    );
    const hintOnly = packGroupContextWithImages(
      candidateRoom,
      { ...self, lastRosterVersion: 0, lastMemoryVersion: 0 },
      [groupMessage(roomId, 30, "hi")],
      { includeMemory: false, improvementHint: largeHint },
    );
    if (!memOnly.context.includes('<memory version="5">')) continue;
    if (!hintOnly.context.includes("<improvement_hint>")) continue;
    const both = packGroupContextWithImages(
      candidateRoom,
      { ...self, lastRosterVersion: 0, lastMemoryVersion: 0 },
      [groupMessage(roomId, 30, "hi")],
      {
        memory: { version: 5, content: "", itemsState, nowMs },
        includeMemory: true,
        improvementHint: largeHint,
      },
    );
    if (
      both.context.includes('<memory version="5">') &&
      !both.context.includes("<improvement_hint>")
    ) {
      prioritizedPack = both;
      foundPriorityWindow = true;
      break;
    }
  }
  expect(foundPriorityWindow).toBe(true);
  expect(prioritizedPack.context).toContain('<memory version="5">');
  expect(prioritizedPack.context).not.toContain("<improvement_hint>");
  expect(prioritizedPack.memoryDelivered).toBe(true);

  // Reflect context stays <= 16 KiB even with huge room title, 500-quote focus, and oversized messages,
  // never splits XML entities, and requires reading omitted ranges before advancing consolidate.
  const hugeTitleRoom = groupRoom([self], {
    roomId,
    title: "T".repeat(13_000),
    lastSeq: 25,
    memoryVersion: 5,
  });
  const reflectMessages = Array.from({ length: 25 }, (_, i) =>
    groupMessage(roomId, i + 1, `Message ${i + 1}: ${"Z".repeat(900)}`),
  );
  const reflectContext = buildGroupReflectContext({
    room: hugeTitleRoom,
    curator: self,
    messages: reflectMessages,
    notes: "# Notes\n" + "Y".repeat(3_000),
    itemsState,
    fromSeq: 1,
    focus: '"'.repeat(500),
    nowMs,
  });
  expect(Buffer.byteLength(reflectContext, "utf8")).toBeLessThanOrEqual(GROUP_CONTEXT_MAX_BYTES);
  expect(reflectContext).not.toMatch(/&(?:quot|amp|lt|gt)?\.\.\./u);
  expect(reflectContext).toContain("group read");
  expect(reflectContext).toContain("BEFORE advancing consolidation");

  // Single oversized message truncated in place (with zero whole-message omissions) must still
  // require reading that truncated sequence before advancing consolidation.
  const truncatedSingleReflect = buildGroupReflectContext({
    room,
    curator: self,
    messages: [groupMessage(roomId, 30, "L".repeat(6_000))],
    notes: "# Notes",
    itemsState: { ...itemsState, lastConsolidatedSeq: 29 },
    fromSeq: 30,
    nowMs,
  });
  expect(truncatedSingleReflect).toContain("truncated message(s) (seq 30)");
  expect(truncatedSingleReflect).toContain("BEFORE advancing consolidation");

  // Explicit --from that skips unconsolidated messages (seq 11..19) must instruct reading the gap
  // before advancing consolidation, even when all requested messages (20..30) fit in full.
  const skippedGapReflect = buildGroupReflectContext({
    room: { ...room, lastConsolidatedSeq: 10 },
    curator: self,
    messages: [groupMessage(roomId, 20, "msg 20"), groupMessage(roomId, 30, "msg 30")],
    notes: "# Notes",
    itemsState: { ...itemsState, lastConsolidatedSeq: 10 },
    fromSeq: 20,
    nowMs,
  });
  expect(skippedGapReflect).toContain("seq 11..19");
  expect(skippedGapReflect).toContain("BEFORE advancing consolidation");

  // Without skipped gaps, omissions, or truncations, reflect step 4 allows consolidating directly.
  const smallReflect = buildGroupReflectContext({
    room: { ...room, lastConsolidatedSeq: 29 },
    curator: self,
    messages: [groupMessage(roomId, 30, "short msg")],
    notes: "# Notes",
    itemsState: { ...itemsState, lastConsolidatedSeq: 29 },
    fromSeq: 30,
    nowMs,
  });
  expect(smallReflect).toContain(`group memory consolidate ${roomId} --through-seq 30`);
  expect(smallReflect).not.toContain("BEFORE advancing consolidation");
});

it("runs the full closed loop over RPC: incremental capture, reinforcement, supersession, reflection, crash reconciliation, and version rollback", async () => {
  const fixture = createFixture();
  try {
    await fixture.ready;
    const call = async (method: string, params: Record<string, unknown>) => {
      const response = await fixture.host.handleClientRequest(method, params);
      if ("error" in response) {
        throw new Error(`${response.error.code}: ${response.error.message}`);
      }
      return response.result;
    };

    const created = groupsCreateResultSchema.parse(
      await call(GROUPS_CREATE_METHOD, {
        title: "Self-Improving Squad",
        defaultCwd: fixture.mappingStoreDirectory,
        leaderMemberIndex: 0,
        members: [
          { kind: "harness", harnessId: "pi", handle: "lead", displayName: "Lead" },
          { kind: "harness", harnessId: "pi", handle: "dev", displayName: "Dev" },
        ],
      }),
    );
    const { roomId, members } = created.room;
    const [lead, dev] = members;

    // 1. Add manual notes + structured reinforced items (including supersession & bidirectional links).
    await call(GROUPS_UPDATE_MEMORY_METHOD, { roomId, content: "# Room Charter\nShip safely." });
    const first = groupsMemoryItemAddResultSchema.parse(
      await call(GROUPS_MEMORY_ITEM_ADD_METHOD, {
        roomId,
        kind: "error",
        summary: "Old timeout workaround fails on Windows pipes",
        detail: "Always check pipe EOF before retrying.",
        tags: ["windows", "ipc"],
        sourceSeqs: [1],
      }),
    );
    expect(first.scored.item.id).toBe("ERR-001");
    expect(first.memoryVersion).toBe(2);

    const second = groupsMemoryItemAddResultSchema.parse(
      await call(GROUPS_MEMORY_ITEM_ADD_METHOD, {
        roomId,
        kind: "pattern",
        summary: "Use bounded backoff retries with stop-generation guards",
        detail: "Prevents stale wakes from firing after stop().",
        tags: ["reliability"],
        supersedes: [first.scored.item.id],
      }),
    );
    expect(second.supersededIds).toEqual(["ERR-001"]);
    expect(second.scored.item.id).toBe("PAT-002");

    // 2. Reinforce PAT-002 twice -> promotionCandidate becomes true.
    await call(GROUPS_MEMORY_ITEM_REINFORCE_METHOD, {
      roomId,
      itemId: "PAT-002",
      signal: "helpful",
      note: "Prevented race in PR #1",
    });
    const reinforced = groupsMemoryItemReinforceResultSchema.parse(
      await call(GROUPS_MEMORY_ITEM_REINFORCE_METHOD, {
        roomId,
        itemId: "PAT-002",
        signal: "helpful",
        note: "Also verified in replay tests",
      }),
    );
    expect(reinforced.scored.item.helpfulCount).toBe(2);
    expect(reinforced.scored.promotionCandidate).toBe(true);

    // 3. Add an item that gets flagged harmful twice -> suppressed from active projection.
    const bad = groupsMemoryItemAddResultSchema.parse(
      await call(GROUPS_MEMORY_ITEM_ADD_METHOD, {
        roomId,
        kind: "decision",
        summary: "Skip lock around memory writes",
      }),
    );
    await call(GROUPS_MEMORY_ITEM_REINFORCE_METHOD, {
      roomId,
      itemId: bad.scored.item.id,
      signal: "harmful",
    });
    const flagged = groupsMemoryItemReinforceResultSchema.parse(
      await call(GROUPS_MEMORY_ITEM_REINFORCE_METHOD, {
        roomId,
        itemId: bad.scored.item.id,
        signal: "harmful",
      }),
    );
    expect(flagged.scored.item.flaggedHarmful).toBe(true);
    expect(flagged.scored.effectiveActive).toBe(false);

    const seenTurnIds = new Set<string>();
    const waitTurnStarted = async (threadId: string) => {
      const event = await fixture.collector.waitFor((message) => {
        const params = messageParams(message);
        const turn = params.turn as Record<string, unknown> | undefined;
        return (
          message.method === "turn/started" &&
          params.threadId === threadId &&
          typeof turn?.id === "string" &&
          !seenTurnIds.has(turn.id)
        );
      });
      const id = String((messageParams(event).turn as Record<string, unknown>).id);
      seenTurnIds.add(id);
      return id;
    };
    const finishAndReadPrompt = async (
      threadId: string,
      sessionIndex: number,
      turnIndex: number,
      replyText: string,
    ): Promise<string> => {
      const turnId = await waitTurnStarted(threadId);
      fixture.adapter.sessions[sessionIndex]!.appendText(replyText);
      fixture.adapter.sessions[sessionIndex]!.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
      const snap = await fixture.adapter.sessions[sessionIndex]!.readSnapshot();
      if (!snap.ok) throw new Error(snap.error.message);
      const input = snap.value.turns[turnIndex]?.input[0]?.text;
      expect(input).toBeDefined();
      return input!;
    };

    // 4. Wake @dev and verify projected reinforced memory + anti-poisoning suppression + hygiene hint.
    await call(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Dev", dev!.memberId)} please check the retry guard`,
    });
    const devWakePrompt = await finishAndReadPrompt(dev!.threadId, 1, 0, "Checked and confirmed.");
    expect(devWakePrompt).toContain("# Room Charter");
    expect(devWakePrompt).toContain("[PAT-002][verified][+2]");
    expect(devWakePrompt).toContain("promote?");
    expect(devWakePrompt).not.toContain("Old timeout workaround fails");
    expect(devWakePrompt).not.toContain("Skip lock around memory writes");
    expect(devWakePrompt).toContain("<improvement_hint>");
    expect(devWakePrompt).toContain(bad.scored.item.id);

    // 5. Trigger reflection -> picks Leader (@lead) automatically and delivers <reflect_task> without skipping first-wake roster later.
    const reflected = groupsReflectResultSchema.parse(
      await call(GROUPS_REFLECT_METHOD, {
        roomId,
        focus: "Archive harmful items and check promotion candidates",
      }),
    );
    expect(reflected.curatorMemberId).toBe(lead!.memberId);
    expect(reflected.flaggedHarmfulCount).toBe(1);
    expect(reflected.promotionCandidateCount).toBe(1);
    const reflectPrompt = await finishAndReadPrompt(
      lead!.threadId,
      0,
      0,
      "Consolidated [[NO_REPLY]]",
    );
    expect(reflectPrompt).toContain("<reflect_task");
    expect(reflectPrompt).toContain("Focus: Archive harmful items and check promotion candidates");
    expect(reflectPrompt).toContain("NEVER edit project docs/skills/roles directly");
    expect(reflectPrompt).toContain(bad.scored.item.id);
    expect(Buffer.byteLength(reflectPrompt, "utf8")).toBeLessThanOrEqual(GROUP_CONTEXT_MAX_BYTES);
    // Lead's first-wake roster metadata must remain unsynced so its first normal turn still receives rules & roster.
    const afterReflectRoom = groupsGetResultSchema.parse(
      await call(GROUPS_GET_METHOD, { roomId }),
    ).room!;
    expect(afterReflectRoom.members[0]?.lastRosterVersion).toBe(0);

    // 6. Consolidate memory (archiving the flagged item) and inspect history.
    const consolidated = groupsMemoryConsolidateResultSchema.parse(
      await call(GROUPS_MEMORY_CONSOLIDATE_METHOD, {
        roomId,
        archiveIds: [bad.scored.item.id],
        note: "Cleaned up harmful item",
      }),
    );
    expect(consolidated.archivedIds).toEqual([bad.scored.item.id]);
    expect(consolidated.promotionCandidateIds).toEqual(["PAT-002"]);

    const history = groupsMemoryHistoryResultSchema.parse(
      await call(GROUPS_MEMORY_HISTORY_METHOD, { roomId }),
    );
    expect(history.entries[0]?.version).toBe(0);
    expect(history.entries.at(-1)?.action).toBe("consolidate");

    // 7. Roll back 1 step (undoing the archive/consolidation) -> memoryVersion advances monotonically.
    const rolled = groupsMemoryRollbackResultSchema.parse(
      await call(GROUPS_MEMORY_ROLLBACK_METHOD, { roomId, steps: 1 }),
    );
    expect(rolled.memoryVersion).toBe(consolidated.memoryVersion + 1);
    const badAfterRollback = groupsMemoryItemGetResultSchema.parse(
      await call(GROUPS_MEMORY_ITEM_GET_METHOD, { roomId, itemId: bad.scored.item.id }),
    );
    expect(badAfterRollback.scored.item.status).toBe("candidate");

    // 8. Transition pin + unpin works and list filters accurately.
    const pinned = groupsMemoryItemTransitionResultSchema.parse(
      await call(GROUPS_MEMORY_ITEM_TRANSITION_METHOD, {
        roomId,
        itemId: "PAT-002",
        action: "pin",
      }),
    );
    expect(pinned.scored.item.status).toBe("pinned");
    const listedCandidates = groupsMemoryItemsListResultSchema.parse(
      await call(GROUPS_MEMORY_ITEMS_LIST_METHOD, {
        roomId,
        promotionCandidatesOnly: true,
      }),
    );
    expect(listedCandidates.items.map((entry) => entry.item.id)).toEqual(["PAT-002"]);

    // 9. Crash recovery reconciles orphan changes to .memory-items.json automatically.
    const currentVersion = pinned.memoryVersion;
    const diskItems = await fixture.mappingStore.readGroupMemoryItems(roomId);
    expect(diskItems).not.toBeNull();
    await fixture.mappingStore.writeGroupMemoryItems(roomId, {
      ...diskItems!,
      lastConsolidatedSeq: 99,
    });
    const reconciledList = groupsMemoryItemsListResultSchema.parse(
      await call(GROUPS_MEMORY_ITEMS_LIST_METHOD, { roomId }),
    );
    expect(reconciledList.memoryVersion).toBe(currentVersion + 1);
    expect(reconciledList.lastConsolidatedSeq).toBe(99);

    void dev;
  } finally {
    await stopFixture(fixture);
  }
});

it("enforces CLI scoping and human-only two-step diff confirmation when promoting to project docs, skills, and custom roles", async () => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "codexhost-group-promote-"));
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const environment = {
    HOME: fixture.mappingStoreDirectory,
    CODEXHOST_DATA_DIR: fixture.mappingStoreDirectory,
  };
  const token = "test-control-token";
  const localToken = `chc_${"c".repeat(43)}`;
  const internal = await startDelegationControlServer({ api: registry, token });
  const clients = new ExternalClientRegistry(
    path.join(fixture.mappingStoreDirectory, "clients.json"),
    localToken,
  );
  const readClient = await clients.add("reader", "read");
  const local = await startExternalClientServer({
    port: 0,
    route: externalClientRouter({ api: registry }),
    descriptorPath: externalClientDescriptorPath(environment),
    clients,
    cliCredentials: { path: cliCredentialsPath(environment), token: localToken },
  });
  const readEnv = { ...environment, CODEXHOST_CLIENT_TOKEN: readClient.token };

  try {
    await fixture.ready;
    // Help covers new memory & reflect commands without requiring a Host.
    expect(await cli({}, ["group", "memory", "--help"])).toMatchObject({
      code: 0,
      output: expect.stringContaining("codexhost group memory promote-plan"),
    });
    expect(await cli({}, ["group", "reflect", "--help"])).toMatchObject({
      code: 0,
      output: expect.stringContaining("codexhost group reflect <roomId>"),
    });

    // Save a custom role to test role promotion target.
    const roleSaved = await fixture.host.handleClientRequest(ROLES_SAVE_METHOD, {
      slug: "reviewer",
      name: "Reviewer",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
      description: "Reviews pull requests",
      harnessId: "pi",
      instructions: "# Reviewer\nCheck correctness carefully.\n",
    });
    if ("error" in roleSaved) throw new Error(roleSaved.error.message);

    const created = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      title: "Promotion Lab",
      defaultCwd: workspaceDir,
      members: [
        { kind: "harness", harnessId: "pi", handle: "alice" },
        { kind: "harness", harnessId: "pi", handle: "bob" },
      ],
    });
    if ("error" in created) throw new Error(created.error.message);
    const {
      roomId,
      members: [alice, bob],
    } = groupsCreateResultSchema.parse(created.result).room;

    // Mute @bob to verify muted member read/write boundaries.
    await fixture.host.handleClientRequest(GROUPS_UPDATE_MEMBER_METHOD, {
      roomId,
      memberId: bob!.memberId,
      status: "muted",
    });

    const aliceEnv = {
      ...environment,
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, alice!.threadId),
      CODEXHOST_THREAD_ID: alice!.threadId,
    };
    const bobEnv = {
      ...environment,
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, bob!.threadId),
      CODEXHOST_THREAD_ID: bob!.threadId,
    };

    // Active agent (@alice) captures a learning incrementally with stdin detail.
    const added = await cli(
      aliceEnv,
      [
        "group",
        "memory",
        "add",
        roomId,
        "--kind",
        "correction",
        "--summary",
        "Keep persisted schemas forward-compatible with z.object",
        "--detail-file",
        "-",
        "--tags",
        "contracts,compat",
        "--source-seq",
        "3,5",
      ],
      "Published clients may read newer files; avoid strictObject for persisted state.\n",
    );
    expect(added.code, added.error).toBe(0);
    const addedData = groupsMemoryItemAddResultSchema.parse(JSON.parse(added.output));
    expect(addedData.scored.item.id).toBe("COR-001");
    expect(addedData.scored.item.authorType).toBe("agent");
    expect(addedData.scored.item.status).toBe("candidate");

    // Read-scope external client and muted member can list/get/history, but cannot mutate, reflect, or promote-plan.
    expect((await cli(readEnv, ["group", "memory", "list", roomId, "--format", "text"])).code).toBe(
      0,
    );
    expect((await cli(bobEnv, ["group", "memory", "get", roomId, "COR-001"])).code).toBe(0);
    expect(
      (
        await cli(readEnv, [
          "group",
          "memory",
          "promote-plan",
          roomId,
          "COR-001",
          "--target",
          "project_doc",
          "--doc",
          "LESSONS.md",
        ])
      ).error,
    ).toContain("FORBIDDEN");
    expect(
      (
        await cli(bobEnv, [
          "group",
          "memory",
          "promote-plan",
          roomId,
          "COR-001",
          "--target",
          "role",
          "--role-slug",
          "reviewer",
        ])
      ).error,
    ).toContain("FORBIDDEN");
    expect(
      (
        await cli(readEnv, [
          "group",
          "memory",
          "reinforce",
          roomId,
          "COR-001",
          "--signal",
          "helpful",
        ])
      ).error,
    ).toContain("FORBIDDEN");
    expect(
      (
        await cli(bobEnv, [
          "group",
          "memory",
          "reinforce",
          roomId,
          "COR-001",
          "--signal",
          "helpful",
        ])
      ).error,
    ).toContain("FORBIDDEN");

    // Edit CLI distinguishes omitted --tags vs explicit empty --tags "" / "," to clear tags.
    const clearedTagsCli = await cli(aliceEnv, [
      "group",
      "memory",
      "edit",
      roomId,
      "COR-001",
      "--tags",
      "",
    ]);
    expect(clearedTagsCli.code, clearedTagsCli.error).toBe(0);
    expect(
      groupsMemoryItemTransitionResultSchema.parse(JSON.parse(clearedTagsCli.output)).scored.item
        .tags,
    ).toEqual([]);
    const restoredTagsCli = await cli(aliceEnv, [
      "group",
      "memory",
      "edit",
      roomId,
      "COR-001",
      "--tags",
      "contracts,compat",
    ]);
    expect(restoredTagsCli.code, restoredTagsCli.error).toBe(0);
    const clearedCommaCli = await cli(aliceEnv, [
      "group",
      "memory",
      "edit",
      roomId,
      "COR-001",
      "--tags",
      ",",
    ]);
    expect(clearedCommaCli.code, clearedCommaCli.error).toBe(0);
    expect(
      groupsMemoryItemTransitionResultSchema.parse(JSON.parse(clearedCommaCli.output)).scored.item
        .tags,
    ).toEqual([]);
    await cli(aliceEnv, [
      "group",
      "memory",
      "edit",
      roomId,
      "COR-001",
      "--tags",
      "contracts,compat",
    ]);

    // Missing --tags value followed by another option must fail instead of swallowing the option as a tag.
    const missingTagsValue = await cli(aliceEnv, [
      "group",
      "memory",
      "edit",
      roomId,
      "COR-001",
      "--tags",
      "--format=text",
    ]);
    expect(missingTagsValue.code).not.toBe(0);
    expect(missingTagsValue.error).toContain("--tags requires a value");

    // 1. Agent previews a project doc promotion diff (read-only: does not create LESSONS.md).
    const docPlanCli = await cli(aliceEnv, [
      "group",
      "memory",
      "promote-plan",
      roomId,
      "COR-001",
      "--target",
      "project-doc",
      "--doc",
      "LESSONS.md",
    ]);
    expect(docPlanCli.code, docPlanCli.error).toBe(0);
    const docPlan = groupsMemoryPromotePlanResultSchema.parse(JSON.parse(docPlanCli.output));
    expect(docPlan.exists).toBe(false);
    expect(docPlan.diff).toContain("+++ b/LESSONS.md");
    expect(docPlan.diff).toContain("+## Group Learnings");
    await expect(readFile(path.join(workspaceDir, "LESSONS.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });

    // 2. Agent is strictly FORBIDDEN from applying promotions directly, even with the right hash.
    const agentApply = await cli(aliceEnv, [
      "group",
      "memory",
      "promote-apply",
      roomId,
      "COR-001",
      "--target",
      "project_doc",
      "--doc",
      "LESSONS.md",
      "--confirm-hash",
      docPlan.planHash,
    ]);
    expect(agentApply.code).not.toBe(0);
    expect(agentApply.error).toContain("FORBIDDEN");

    // 3. Path traversal outside workspace or via symlink into .git is rejected.
    const escaped = await cli(environment, [
      "group",
      "memory",
      "promote-plan",
      roomId,
      "COR-001",
      "--target",
      "project_doc",
      "--doc",
      "../escape.md",
    ]);
    expect(escaped.code).not.toBe(0);
    expect(escaped.error).toContain("INVALID_ARGUMENT");

    if (process.platform !== "win32") {
      await mkdir(path.join(workspaceDir, ".git"), { recursive: true });
      await writeFile(path.join(workspaceDir, ".git", "secret.md"), "# Secret\n");
      await symlink(
        path.join(workspaceDir, ".git", "secret.md"),
        path.join(workspaceDir, "git-link.md"),
      );
      const gitSymlinkPlan = await cli(environment, [
        "group",
        "memory",
        "promote-plan",
        roomId,
        "COR-001",
        "--target",
        "project_doc",
        "--doc",
        "git-link.md",
      ]);
      expect(gitSymlinkPlan.code).not.toBe(0);
      expect(gitSymlinkPlan.error).toContain("INVALID_ARGUMENT");
    }

    // Document ending inside an unclosed fenced code block is rejected rather than appending inside code,
    // while fence markers inside a closed HTML comment do not trigger false positives.
    await writeFile(path.join(workspaceDir, "UNCLOSED.md"), "# Doc\n\n```ts\nconst x = 1;\n");
    const unclosedFencePlan = await cli(environment, [
      "group",
      "memory",
      "promote-plan",
      roomId,
      "COR-001",
      "--target",
      "project_doc",
      "--doc",
      "UNCLOSED.md",
    ]);
    expect(unclosedFencePlan.code).not.toBe(0);
    expect(unclosedFencePlan.error).toContain("unclosed fenced code block");

    await writeFile(
      path.join(workspaceDir, "HTML_COMMENT.md"),
      "# Doc\n\n<!--\n~~~\nnot a real fence\n-->\n",
    );
    const htmlCommentPlan = await cli(environment, [
      "group",
      "memory",
      "promote-plan",
      roomId,
      "COR-001",
      "--target",
      "project_doc",
      "--doc",
      "HTML_COMMENT.md",
    ]);
    expect(htmlCommentPlan.code, htmlCommentPlan.error).toBe(0);

    // Inline code containing `<!--` must not open an HTML comment and hide subsequent headings,
    // while an actual unclosed HTML comment at EOF must be rejected so promoted items stay visible.
    await writeFile(
      path.join(workspaceDir, "INLINE_COMMENT_CODE.md"),
      "# Doc\n\nUse `<!--` to open a comment.\n\n## Group Learnings\n\n- Existing entry\n",
    );
    const inlineCodeCommentPlan = await cli(environment, [
      "group",
      "memory",
      "promote-plan",
      roomId,
      "COR-001",
      "--target",
      "project_doc",
      "--doc",
      "INLINE_COMMENT_CODE.md",
    ]);
    expect(inlineCodeCommentPlan.code, inlineCodeCommentPlan.error).toBe(0);
    const inlineCodePlanParsed = groupsMemoryPromotePlanResultSchema.parse(
      JSON.parse(inlineCodeCommentPlan.output),
    );
    expect(inlineCodePlanParsed.diff).not.toContain("+## Group Learnings");

    await writeFile(
      path.join(workspaceDir, "UNCLOSED_COMMENT.md"),
      "# Doc\n\n<!-- unclosed comment at EOF\n",
    );
    const unclosedCommentPlan = await cli(environment, [
      "group",
      "memory",
      "promote-plan",
      roomId,
      "COR-001",
      "--target",
      "project_doc",
      "--doc",
      "UNCLOSED_COMMENT.md",
    ]);
    expect(unclosedCommentPlan.code).not.toBe(0);
    expect(unclosedCommentPlan.error).toContain("unclosed HTML comment");

    // A backtick inside a closed HTML comment must not mask `-->`, and a multi-line code span
    // within a paragraph containing `<!--` must not open an HTML comment.
    await writeFile(
      path.join(workspaceDir, "COMMENT_BACKTICK_AND_MULTILINE_SPAN.md"),
      "# Doc\n\nNote <!-- ` --> `\n\nUse `alpha\nbeta <!-- not a comment\n`\n",
    );
    const commentEdgePlan = await cli(environment, [
      "group",
      "memory",
      "promote-plan",
      roomId,
      "COR-001",
      "--target",
      "project_doc",
      "--doc",
      "COMMENT_BACKTICK_AND_MULTILINE_SPAN.md",
    ]);
    expect(commentEdgePlan.code, commentEdgePlan.error).toBe(0);

    // 4. Stale confirmation hash is rejected with CONFLICT if the target file changed since preview.
    // Also verify CRLF preservation, 0600 mode preservation, and ignoring headings inside fenced code blocks.
    const lessonsPath = path.join(workspaceDir, "LESSONS.md");
    await writeFile(
      lessonsPath,
      "# Lessons\r\n\r\n## Existing\r\n- Keep it clean\r\n\r\n```md\r\n## Group Learnings\r\n- fake heading inside code block\r\n```\r\n",
    );
    if (process.platform !== "win32") {
      await chmod(lessonsPath, 0o600);
    }
    const staleApply = await cli(environment, [
      "group",
      "memory",
      "promote-apply",
      roomId,
      "COR-001",
      "--target",
      "project_doc",
      "--doc",
      "LESSONS.md",
      "--confirm-hash",
      docPlan.planHash,
    ]);
    expect(staleApply.code).not.toBe(0);
    expect(staleApply.error).toContain("CONFLICT");

    // 5. Re-plan against current file, then human confirms apply -> preserves CRLF, mode, and skips fenced heading.
    const freshPlan = groupsMemoryPromotePlanResultSchema.parse(
      JSON.parse(
        (
          await cli(environment, [
            "group",
            "memory",
            "promote-plan",
            roomId,
            "COR-001",
            "--target",
            "project_doc",
            "--doc",
            "LESSONS.md",
          ])
        ).output,
      ),
    );
    const appliedDocCli = await cli(environment, [
      "group",
      "memory",
      "promote-apply",
      roomId,
      "COR-001",
      "--target",
      "project_doc",
      "--doc",
      "LESSONS.md",
      "--confirm-hash",
      freshPlan.planHash,
    ]);
    expect(appliedDocCli.code, appliedDocCli.error).toBe(0);
    const appliedDoc = groupsMemoryPromoteApplyResultSchema.parse(JSON.parse(appliedDocCli.output));
    expect(appliedDoc.applied).toBe(true);
    expect(appliedDoc.item.status).toBe("verified");
    expect(appliedDoc.item.promotedTo).toEqual([
      expect.objectContaining({ target: "project_doc", ref: "LESSONS.md" }),
    ]);
    const lessonsText = await readFile(lessonsPath, "utf8");
    expect(lessonsText).toContain("## Existing\r\n");
    expect(lessonsText).not.toMatch(/(?<!\r)\n/u);
    expect(lessonsText).toContain("```\r\n\r\n## Group Learnings\r\n");
    expect(lessonsText).toContain("COR-001");
    if (process.platform !== "win32") {
      expect((await stat(lessonsPath)).mode & 0o777).toBe(0o600);
    }

    // 6. Text preview preserves validated target flags in the confirmation command; human applies skill & role.
    const skillTextPreview = await cli(environment, [
      "group",
      "memory",
      "promote-plan",
      roomId,
      "COR-001",
      "--target",
      "skill",
      "--skill-slug",
      "schema-forward-compat",
      "--scope",
      "project",
      "--section",
      "## Extra Notes",
      "--format",
      "text",
    ]);
    expect(skillTextPreview.code, skillTextPreview.error).toBe(0);
    expect(skillTextPreview.output).toContain("--skill-slug schema-forward-compat");
    expect(skillTextPreview.output).toContain("--scope project");
    expect(skillTextPreview.output).toContain("--section '## Extra Notes'");

    // Values with shell expansion characters emit structured parameters instead of a copy-paste command.
    const unsafeSectionPreview = await cli(environment, [
      "group",
      "memory",
      "promote-plan",
      roomId,
      "COR-001",
      "--target",
      "project_doc",
      "--doc",
      "LESSONS.md",
      "--section",
      "## Notes $(id)",
      "--format",
      "text",
    ]);
    expect(unsafeSectionPreview.code, unsafeSectionPreview.error).toBe(0);
    expect(unsafeSectionPreview.output).not.toContain("Human confirmation command:");
    expect(unsafeSectionPreview.output).toContain("Human confirmation parameters");
    expect(unsafeSectionPreview.output).toContain("confirmHash:");

    const skillPlan = groupsMemoryPromotePlanResultSchema.parse(
      JSON.parse(
        (
          await cli(environment, [
            "group",
            "memory",
            "promote-plan",
            roomId,
            "COR-001",
            "--target",
            "skill",
            "--skill-slug",
            "schema-forward-compat",
          ])
        ).output,
      ),
    );
    const appliedSkill = await cli(environment, [
      "group",
      "memory",
      "promote-apply",
      roomId,
      "COR-001",
      "--target",
      "skill",
      "--skill-slug",
      "schema-forward-compat",
      "--confirm-hash",
      skillPlan.planHash,
    ]);
    expect(appliedSkill.code, appliedSkill.error).toBe(0);
    const skillText = await readFile(
      path.join(workspaceDir, ".agents", "skills", "schema-forward-compat", "SKILL.md"),
      "utf8",
    );
    expect(skillText).toContain("name: schema-forward-compat");
    expect(skillText).toContain("Keep persisted schemas forward-compatible with z.object");

    // Active agent previewing a role target gets a redacted diff without existing Role instructions,
    // while sharing the same confirmation hash with a human reviewer.
    const agentRolePlanCli = await cli(aliceEnv, [
      "group",
      "memory",
      "promote-plan",
      roomId,
      "COR-001",
      "--target",
      "role",
      "--role-slug",
      "reviewer",
    ]);
    expect(agentRolePlanCli.code, agentRolePlanCli.error).toBe(0);
    const agentRolePlan = groupsMemoryPromotePlanResultSchema.parse(
      JSON.parse(agentRolePlanCli.output),
    );
    expect(agentRolePlan.diff).not.toContain("Check correctness carefully.");
    expect(agentRolePlan.diff).toContain("+## Learned Guidelines");

    const rolePlan = groupsMemoryPromotePlanResultSchema.parse(
      JSON.parse(
        (
          await cli(environment, [
            "group",
            "memory",
            "promote-plan",
            roomId,
            "COR-001",
            "--target",
            "role",
            "--role-slug",
            "reviewer",
          ])
        ).output,
      ),
    );
    expect(rolePlan.diff).toContain("Check correctness carefully.");
    expect(rolePlan.planHash).toBe(agentRolePlan.planHash);

    // Concurrent roles/save modification invalidates the role promotion baseline with CONFLICT
    // and preserves the user's concurrent metadata update.
    const roleConcurrentEdit = await fixture.host.handleClientRequest(ROLES_SAVE_METHOD, {
      slug: "reviewer",
      name: "Senior Reviewer",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
      description: "Reviews pull requests with extra care",
      harnessId: "pi",
      instructions: "# Reviewer\nCheck correctness carefully.\n",
    });
    if ("error" in roleConcurrentEdit) throw new Error(roleConcurrentEdit.error.message);

    const staleRoleApply = await cli(environment, [
      "group",
      "memory",
      "promote-apply",
      roomId,
      "COR-001",
      "--target",
      "role",
      "--role-slug",
      "reviewer",
      "--confirm-hash",
      rolePlan.planHash,
    ]);
    expect(staleRoleApply.code).not.toBe(0);
    expect(staleRoleApply.error).toContain("CONFLICT");

    // Re-plan after concurrent save, then apply cleanly without clobbering Senior Reviewer metadata.
    const freshRolePlan = groupsMemoryPromotePlanResultSchema.parse(
      JSON.parse(
        (
          await cli(environment, [
            "group",
            "memory",
            "promote-plan",
            roomId,
            "COR-001",
            "--target",
            "role",
            "--role-slug",
            "reviewer",
          ])
        ).output,
      ),
    );
    const appliedRole = await cli(environment, [
      "group",
      "memory",
      "promote-apply",
      roomId,
      "COR-001",
      "--target",
      "role",
      "--role-slug",
      "reviewer",
      "--confirm-hash",
      freshRolePlan.planHash,
    ]);
    expect(appliedRole.code, appliedRole.error).toBe(0);
    const roleAfter = await fixture.host.handleClientRequest(ROLES_GET_METHOD, {
      slug: "reviewer",
    });
    if ("error" in roleAfter) throw new Error(roleAfter.error.message);
    expect(
      (roleAfter.result as { role: { name: string; instructions: string; harnessId: string } })
        .role,
    ).toMatchObject({
      name: "Senior Reviewer",
      harnessId: "pi",
      instructions: expect.stringContaining("## Learned Guidelines"),
    });
  } finally {
    await local?.close();
    await internal.close();
    await stopFixture(fixture);
    await rm(workspaceDir, { recursive: true, force: true });
  }
});

it("protects memory integrity across long member names, supersede cycles, corrupt files, rollback invariants, promotion retry recovery, and reflection wake scheduling", async () => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "codexhost-group-integrity-"));
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const token = "integrity-control-token";
  const internal = await startDelegationControlServer({ api: registry, token });
  const call = async (method: string, params: Record<string, unknown>) => {
    const response = await fixture.host.handleClientRequest(method, params);
    if ("error" in response) {
      throw new Error(`${response.error.code}: ${response.error.message}`);
    }
    return response.result;
  };

  try {
    await fixture.ready;
    const longDisplayName = `Member-${"A".repeat(135)}`;
    const created = groupsCreateResultSchema.parse(
      await call(GROUPS_CREATE_METHOD, {
        title: "Integrity Squad",
        defaultCwd: workspaceDir,
        leaderMemberIndex: 0,
        members: [
          { kind: "harness", harnessId: "pi", handle: "long", displayName: longDisplayName },
          { kind: "harness", harnessId: "pi", handle: "dev", displayName: "Dev" },
        ],
      }),
    );
    const { roomId, members } = created.room;
    const [longMember, dev] = members;

    // 1. Display names > 128 bytes are truncated safely to <= 128 UTF-8 bytes in stored copies while
    //    preserving authorMemberId / actorMemberId.
    const longMemberEnv = {
      HOME: fixture.mappingStoreDirectory,
      CODEXHOST_DATA_DIR: fixture.mappingStoreDirectory,
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, longMember!.threadId),
      CODEXHOST_THREAD_ID: longMember!.threadId,
    };
    const longAdd = await cli(longMemberEnv, [
      "group",
      "memory",
      "add",
      roomId,
      "--kind",
      "decision",
      "--summary",
      "First decision from long display name",
    ]);
    expect(longAdd.code, longAdd.error).toBe(0);
    const itemA = groupsMemoryItemAddResultSchema.parse(JSON.parse(longAdd.output)).scored.item;
    expect(itemA.id).toBe("DEC-001");
    expect(itemA.authorMemberId).toBe(longMember!.memberId);
    expect(Buffer.byteLength(itemA.authorName ?? "", "utf8")).toBeLessThanOrEqual(128);
    expect(itemA.authorName).toMatch(/…$/u);
    const historyAfterLongAdd = groupsMemoryHistoryResultSchema.parse(
      await call(GROUPS_MEMORY_HISTORY_METHOD, { roomId }),
    );
    expect(historyAfterLongAdd.entries.at(-1)?.actorMemberId).toBe(longMember!.memberId);
    expect(
      Buffer.byteLength(historyAfterLongAdd.entries.at(-1)?.actorName ?? "", "utf8"),
    ).toBeLessThanOrEqual(128);

    // First structured-item commit establishes a notes SHA-256 baseline (even when notes were empty)
    // so subsequent out-of-band edits to `.memory.md` are caught by expectedVersion checks.
    const roomAfterFirstItem = groupsGetResultSchema.parse(
      await call(GROUPS_GET_METHOD, { roomId }),
    ).room!;
    expect(roomAfterFirstItem.memorySha256).toMatch(/^[0-9a-f]{64}$/u);
    const earlyNotesPath = path.join(
      fixture.mappingStoreDirectory,
      "groups",
      `${roomId}.memory.md`,
    );
    await writeFile(earlyNotesPath, "# Out-of-band note after first item\n", "utf8");
    await expect(
      call(GROUPS_UPDATE_MEMORY_METHOD, {
        roomId,
        content: "# Stale note write\n",
        expectedVersion: roomAfterFirstItem.memoryVersion,
      }),
    ).rejects.toThrow(/version mismatch/iu);
    await call(GROUPS_UPDATE_MEMORY_METHOD, { roomId, content: "" });

    // 2. Supersede rejects cycles and archived/superseded replacements, while allowing A -> B -> C.
    const itemB = groupsMemoryItemAddResultSchema.parse(
      await call(GROUPS_MEMORY_ITEM_ADD_METHOD, {
        roomId,
        kind: "decision",
        summary: "Second decision",
        supersedes: [itemA.id],
      }),
    ).scored.item;
    const itemC = groupsMemoryItemAddResultSchema.parse(
      await call(GROUPS_MEMORY_ITEM_ADD_METHOD, {
        roomId,
        kind: "decision",
        summary: "Third decision",
      }),
    ).scored.item;
    await expect(
      call(GROUPS_MEMORY_ITEM_TRANSITION_METHOD, {
        roomId,
        itemId: itemB.id,
        action: "supersede",
        supersededById: itemA.id,
      }),
    ).rejects.toThrow(/superseded|cycle/iu);
    await call(GROUPS_MEMORY_ITEM_TRANSITION_METHOD, {
      roomId,
      itemId: itemB.id,
      action: "supersede",
      supersededById: itemC.id,
    });
    const archivedItem = groupsMemoryItemAddResultSchema.parse(
      await call(GROUPS_MEMORY_ITEM_ADD_METHOD, {
        roomId,
        kind: "state",
        summary: "Temporary state",
      }),
    ).scored.item;
    await call(GROUPS_MEMORY_ITEM_TRANSITION_METHOD, {
      roomId,
      itemId: archivedItem.id,
      action: "archive",
    });
    await expect(
      call(GROUPS_MEMORY_ITEM_TRANSITION_METHOD, {
        roomId,
        itemId: itemC.id,
        action: "supersede",
        supersededById: archivedItem.id,
      }),
    ).rejects.toThrow(/archived/iu);

    // 3. Rollback --steps counts strictly before current memoryVersion even after disk reconciliation,
    //    and preserves nextSequence high-water mark so old IDs are never reused.
    await call(GROUPS_UPDATE_MEMORY_METHOD, { roomId, content: "# Notes vA\n" });
    const historyBeforeDrift = groupsMemoryHistoryResultSchema.parse(
      await call(GROUPS_MEMORY_HISTORY_METHOD, { roomId }),
    );
    const latestSnapshotVersion = historyBeforeDrift.entries.at(-1)!.version;
    const notesPath = path.join(fixture.mappingStoreDirectory, "groups", `${roomId}.memory.md`);
    await writeFile(notesPath, "# Drifted external note edit\n", "utf8");
    const rolledToLatestSnapshot = groupsMemoryRollbackResultSchema.parse(
      await call(GROUPS_MEMORY_ROLLBACK_METHOD, { roomId, steps: 1 }),
    );
    expect(rolledToLatestSnapshot.restoredFromVersion).toBe(latestSnapshotVersion);
    const notesAfterStepRollback = groupsReadMemoryResultSchema.parse(
      await call(GROUPS_READ_MEMORY_METHOD, { roomId }),
    );
    expect(notesAfterStepRollback.content).toBe("# Notes vA\n");

    const rolledToInitial = groupsMemoryRollbackResultSchema.parse(
      await call(GROUPS_MEMORY_ROLLBACK_METHOD, { roomId, targetVersion: 0 }),
    );
    expect(rolledToInitial.activeItemCount).toBe(0);
    const afterInitialAdd = groupsMemoryItemAddResultSchema.parse(
      await call(GROUPS_MEMORY_ITEM_ADD_METHOD, {
        roomId,
        kind: "decision",
        summary: "Fresh decision after rollback",
      }),
    );
    expect(afterInitialAdd.scored.item.id).toBe("DEC-005");

    // 4. Corrupt .memory-items.json keeps notes readable/writable, refuses silent overwrite on add
    //    with an executable recovery hint, and recovers via rollback while quarantining the corrupt file.
    const itemsPath = path.join(
      fixture.mappingStoreDirectory,
      "groups",
      `${roomId}.memory-items.json`,
    );
    await writeFile(itemsPath, '{"corrupt": [', "utf8");
    const notesReadWhileCorrupt = groupsReadMemoryResultSchema.parse(
      await call(GROUPS_READ_MEMORY_METHOD, { roomId }),
    );
    expect(notesReadWhileCorrupt.content).toBe("");
    await call(GROUPS_UPDATE_MEMORY_METHOD, { roomId, content: "# Notes still writable\n" });
    await expect(
      call(GROUPS_MEMORY_ITEM_ADD_METHOD, {
        roomId,
        kind: "rule",
        summary: "Must not overwrite corrupt file",
      }),
    ).rejects.toThrow(/group memory history.*--version <version>/u);
    expect(await readFile(itemsPath, "utf8")).toBe('{"corrupt": [');

    // Rollback intent cleanup failure after saveRoom commits must not revert the newly restored snapshot,
    // AND subsequent commits must never be overwritten by the lingering stale intent.
    const originalWriteIntent = fixture.mappingStore.writeGroupMemoryRollbackIntent.bind(
      fixture.mappingStore,
    );
    let failIntentClearCount = 2;
    fixture.mappingStore.writeGroupMemoryRollbackIntent = async (id, intent) => {
      if (intent === null && failIntentClearCount > 0) {
        failIntentClearCount--;
        throw new Error("simulated intent cleanup failure after commit");
      }
      return originalWriteIntent(id, intent);
    };
    let recoveredFromCorrupt: ReturnType<typeof groupsMemoryRollbackResultSchema.parse>;
    try {
      recoveredFromCorrupt = groupsMemoryRollbackResultSchema.parse(
        await call(GROUPS_MEMORY_ROLLBACK_METHOD, { roomId, steps: 1 }),
      );
      // Verify directly on disk BEFORE any read triggers replay that the committed rollback snapshot
      // survived intent cleanup failure and the lingering intent is still present.
      const diskRoomPostRollback = await fixture.mappingStore.getGroupRoom(roomId);
      expect(diskRoomPostRollback?.memoryVersion).toBe(recoveredFromCorrupt.memoryVersion);
      const diskItemsPostRollback = await fixture.mappingStore.readGroupMemoryItems(roomId);
      expect(diskItemsPostRollback?.items.some((entry) => entry.id === "DEC-005")).toBe(true);
      expect(await fixture.mappingStore.readGroupMemoryRollbackIntent(roomId)).not.toBeNull();

      // Commit a newer note update while intent deletion fails once more; then allow cleanup and
      // confirm reading the room retains the newer v+1 note instead of replaying the older intent.
      const newerNotes = await call(GROUPS_UPDATE_MEMORY_METHOD, {
        roomId,
        content: "# Post-rollback newer note\n",
      });
      const newerVersion = (newerNotes as { memoryVersion: number }).memoryVersion;
      expect(newerVersion).toBe(recoveredFromCorrupt.memoryVersion + 1);
    } finally {
      fixture.mappingStore.writeGroupMemoryRollbackIntent = originalWriteIntent;
    }
    expect(recoveredFromCorrupt.activeItemCount).toBeGreaterThanOrEqual(1);
    const readAfterNewerCommit = groupsReadMemoryResultSchema.parse(
      await call(GROUPS_READ_MEMORY_METHOD, { roomId }),
    );
    expect(readAfterNewerCommit.content).toBe("# Post-rollback newer note\n");
    expect(readAfterNewerCommit.memoryVersion).toBe(recoveredFromCorrupt.memoryVersion + 1);
    expect(await fixture.mappingStore.readGroupMemoryRollbackIntent(roomId)).toBeNull();

    // If saveRoom fails after rollback intent is persisted, caller receives an explicit
    // pending-rollback error (distinct from "restored old state") and the next access finishes it.
    const originalSaveForPending = fixture.mappingStore.saveGroupRoom.bind(fixture.mappingStore);
    const versionBeforePendingRollback = (await fixture.mappingStore.getGroupRoom(roomId))!
      .memoryVersion;
    let failRollbackSaveOnce = true;
    fixture.mappingStore.saveGroupRoom = async (room) => {
      if (failRollbackSaveOnce) {
        failRollbackSaveOnce = false;
        throw new Error("simulated saveRoom crash during rollback");
      }
      return originalSaveForPending(room);
    };
    try {
      await expect(call(GROUPS_MEMORY_ROLLBACK_METHOD, { roomId, steps: 1 })).rejects.toThrow(
        /rollback remains pending/iu,
      );
    } finally {
      fixture.mappingStore.saveGroupRoom = originalSaveForPending;
    }
    expect(await fixture.mappingStore.readGroupMemoryRollbackIntent(roomId)).not.toBeNull();
    const afterPendingReplay = groupsReadMemoryResultSchema.parse(
      await call(GROUPS_READ_MEMORY_METHOD, { roomId }),
    );
    expect(afterPendingReplay.memoryVersion).toBe(versionBeforePendingRollback + 1);
    expect(await fixture.mappingStore.readGroupMemoryRollbackIntent(roomId)).toBeNull();
    // Replayed rollback must also backfill its history snapshot (deduplicated by version).
    const historyAfterPendingReplay = groupsMemoryHistoryResultSchema.parse(
      await call(GROUPS_MEMORY_HISTORY_METHOD, { roomId }),
    );
    expect(
      historyAfterPendingReplay.entries.filter(
        (entry) => entry.version === afterPendingReplay.memoryVersion,
      ),
    ).toHaveLength(1);
    expect(
      await fixture.mappingStore.readGroupMemoryHistorySnapshot(
        roomId,
        afterPendingReplay.memoryVersion,
      ),
    ).not.toBeNull();

    // Unreconciled disk write to .memory-items.json advances version before expectedVersion check on updateNotes.
    const preDriftRoom = groupsGetResultSchema.parse(
      await call(GROUPS_GET_METHOD, { roomId }),
    ).room!;
    const diskStateBeforeNote = await fixture.mappingStore.readGroupMemoryItems(roomId);
    await fixture.mappingStore.writeGroupMemoryItems(roomId, {
      ...diskStateBeforeNote!,
      lastConsolidatedSeq: 77,
    });
    await expect(
      call(GROUPS_UPDATE_MEMORY_METHOD, {
        roomId,
        content: "# Stale expectedVersion update\n",
        expectedVersion: preDriftRoom.memoryVersion,
      }),
    ).rejects.toThrow(/version mismatch/iu);

    // 5. Pending rollback intent with quarantineCorruptItems=true preserves the corrupt file on replay.
    const groupsDir = path.join(fixture.mappingStoreDirectory, "groups");
    const corruptBeforeReplay = new Set(
      (await readdir(groupsDir)).filter((name) => name.includes(`${roomId}.memory-items.corrupt-`)),
    );
    const intentNotes = "# Intent Notes\n";
    const intentState: GroupMemoryStoreState = {
      version: preDriftRoom.memoryVersion + 3,
      nextSequence: 12,
      lastConsolidatedSeq: 0,
      items: [afterInitialAdd.scored.item],
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    await writeFile(itemsPath, '{"broken-before-replay":', "utf8");
    await fixture.mappingStore.writeGroupMemoryRollbackIntent(roomId, {
      restoredFromVersion: latestSnapshotVersion,
      targetVersion: intentState.version,
      notes: intentNotes,
      itemsState: intentState,
      notesSha256: sha256(intentNotes),
      itemsSha256: sha256(JSON.stringify(intentState)),
      quarantineCorruptItems: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const afterIntentNotes = groupsReadMemoryResultSchema.parse(
      await call(GROUPS_READ_MEMORY_METHOD, { roomId }),
    );
    expect(afterIntentNotes.content).toBe(intentNotes);
    expect(afterIntentNotes.memoryVersion).toBe(intentState.version);
    expect(await fixture.mappingStore.readGroupMemoryRollbackIntent(roomId)).toBeNull();
    const newCorruptCopies = (await readdir(groupsDir)).filter(
      (name) => name.includes(`${roomId}.memory-items.corrupt-`) && !corruptBeforeReplay.has(name),
    );
    expect(newCorruptCopies).toHaveLength(1);
    expect(await readFile(path.join(groupsDir, newCorruptCopies[0]!), "utf8")).toBe(
      '{"broken-before-replay":',
    );

    // Bulk archiving >64 items (up to the 100-item consolidate limit) produces a valid history entry.
    const bulkRoom = groupsCreateResultSchema.parse(
      await call(GROUPS_CREATE_METHOD, {
        title: "Bulk Archive Room",
        defaultCwd: workspaceDir,
        members: [{ kind: "harness", harnessId: "pi", handle: "solo", displayName: "Solo" }],
      }),
    ).room;
    const bulkIds: string[] = [];
    for (let idx = 0; idx < 70; idx++) {
      const addedBulk = groupsMemoryItemAddResultSchema.parse(
        await call(GROUPS_MEMORY_ITEM_ADD_METHOD, {
          roomId: bulkRoom.roomId,
          kind: "state",
          summary: `Temporary item ${idx + 1}`,
        }),
      );
      bulkIds.push(addedBulk.scored.item.id);
    }
    const bulkConsolidated = groupsMemoryConsolidateResultSchema.parse(
      await call(GROUPS_MEMORY_CONSOLIDATE_METHOD, {
        roomId: bulkRoom.roomId,
        archiveIds: bulkIds,
      }),
    );
    expect(bulkConsolidated.archivedIds).toHaveLength(70);
    const bulkHistory = groupsMemoryHistoryResultSchema.parse(
      await call(GROUPS_MEMORY_HISTORY_METHOD, { roomId: bulkRoom.roomId, limit: 1 }),
    );
    expect(bulkHistory.entries.at(-1)?.action).toBe("consolidate");
    expect(bulkHistory.entries.at(-1)?.itemIds).toHaveLength(70);

    // 6. Promotion retry recovers provenance without duplicating content when item is unchanged,
    //    and rejects stale provenance recovery if the item content changed after the failed attempt.
    const retryPlan = groupsMemoryPromotePlanResultSchema.parse(
      await call(GROUPS_MEMORY_PROMOTE_PLAN_METHOD, {
        roomId,
        itemId: afterInitialAdd.scored.item.id,
        target: "project_doc",
        doc: "RECOVERY.md",
      }),
    );
    const originalSaveGroupRoom = fixture.mappingStore.saveGroupRoom.bind(fixture.mappingStore);
    let failOnce = true;
    fixture.mappingStore.saveGroupRoom = async (room) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("simulated disk failure after external promotion write");
      }
      return originalSaveGroupRoom(room);
    };
    try {
      await expect(
        call(GROUPS_MEMORY_PROMOTE_APPLY_METHOD, {
          roomId,
          itemId: afterInitialAdd.scored.item.id,
          target: "project_doc",
          doc: "RECOVERY.md",
          confirmHash: retryPlan.planHash,
        }),
      ).rejects.toThrow(/-32603|could not handle/u);
    } finally {
      fixture.mappingStore.saveGroupRoom = originalSaveGroupRoom;
    }
    expect(await readFile(path.join(workspaceDir, "RECOVERY.md"), "utf8")).toContain("DEC-005");
    const recoveredApply = groupsMemoryPromoteApplyResultSchema.parse(
      await call(GROUPS_MEMORY_PROMOTE_APPLY_METHOD, {
        roomId,
        itemId: afterInitialAdd.scored.item.id,
        target: "project_doc",
        doc: "RECOVERY.md",
        confirmHash: retryPlan.planHash,
      }),
    );
    expect(recoveredApply.applied).toBe(true);
    const recoveryDoc = await readFile(path.join(workspaceDir, "RECOVERY.md"), "utf8");
    expect(recoveryDoc.match(/DEC-005/gu)).toHaveLength(1);

    // If item content is edited after external write succeeded + room save failed, old hash must conflict.
    const editedRetryPlan = groupsMemoryPromotePlanResultSchema.parse(
      await call(GROUPS_MEMORY_PROMOTE_PLAN_METHOD, {
        roomId,
        itemId: afterInitialAdd.scored.item.id,
        target: "project_doc",
        doc: "RECOVERY2.md",
      }),
    );
    let failSecond = true;
    fixture.mappingStore.saveGroupRoom = async (room) => {
      if (failSecond) {
        failSecond = false;
        throw new Error("simulated second failure");
      }
      return originalSaveGroupRoom(room);
    };
    try {
      await expect(
        call(GROUPS_MEMORY_PROMOTE_APPLY_METHOD, {
          roomId,
          itemId: afterInitialAdd.scored.item.id,
          target: "project_doc",
          doc: "RECOVERY2.md",
          confirmHash: editedRetryPlan.planHash,
        }),
      ).rejects.toThrow(/-32603|could not handle/u);
    } finally {
      fixture.mappingStore.saveGroupRoom = originalSaveGroupRoom;
    }
    const recovery2Path = path.join(workspaceDir, "RECOVERY2.md");
    const recovery2BeforeEdit = await readFile(recovery2Path, "utf8");
    expect(recovery2BeforeEdit).toContain(editedRetryPlan.appendedBlock);
    await call(GROUPS_MEMORY_ITEM_TRANSITION_METHOD, {
      roomId,
      itemId: afterInitialAdd.scored.item.id,
      action: "update",
      summary: "Mutated summary that was never promoted",
    });
    await expect(
      call(GROUPS_MEMORY_PROMOTE_APPLY_METHOD, {
        roomId,
        itemId: afterInitialAdd.scored.item.id,
        target: "project_doc",
        doc: "RECOVERY2.md",
        confirmHash: editedRetryPlan.planHash,
      }),
    ).rejects.toThrow(/CONFLICT|hash does not match/iu);
    expect(await readFile(recovery2Path, "utf8")).toBe(recovery2BeforeEdit);

    // ExternalThreadRepository exposes history fallbacks for legacy stores and omits rollback intent
    // methods unless the backing store implements both read and write.
    const legacyRepo = new ExternalThreadRepository({
      initialize: async () => undefined,
      close: async () => undefined,
      listThreads: async () => [],
      listThreadSummaries: async () => [],
      getThread: async () => null,
      findSubagentThread: async () => null,
      listSubagentThreads: async () => [],
      createProvisional: async () => {
        throw new Error("unused");
      },
      commitReady: async () => {
        throw new Error("unused");
      },
      removeProvisional: async () => undefined,
      saveThread: async () => {
        throw new Error("unused");
      },
      saveTurnMapping: async () => {
        throw new Error("unused");
      },
      listTurnMappings: async () => [],
      listGroupRooms: () => fixture.mappingStore.listGroupRooms(),
      getGroupRoom: (id) => fixture.mappingStore.getGroupRoom(id),
      saveGroupRoom: (room) => fixture.mappingStore.saveGroupRoom(room),
      deleteGroupRoom: (id) => fixture.mappingStore.deleteGroupRoom(id),
      appendGroupMessage: (msg) => fixture.mappingStore.appendGroupMessage(msg),
      readGroupMessages: (id, opts) => fixture.mappingStore.readGroupMessages(id, opts),
      readGroupMemory: (id) => fixture.mappingStore.readGroupMemory(id),
      writeGroupMemory: (id, content) => fixture.mappingStore.writeGroupMemory(id, content),
      readGroupMemoryHistory: (id, limit) => fixture.mappingStore.readGroupMemoryHistory(id, limit),
    } as unknown as ConstructorParameters<typeof ExternalThreadRepository>[0]);
    expect(legacyRepo.readGroupMemoryRollbackIntent).toBeUndefined();
    expect(legacyRepo.writeGroupMemoryRollbackIntent).toBeUndefined();
    const legacySummaries = await legacyRepo.readGroupMemoryHistorySummaries(roomId);
    expect(legacySummaries.length).toBeGreaterThan(0);
    expect(
      await legacyRepo.readGroupMemoryHistorySnapshot(roomId, legacySummaries[0]!.version),
    ).not.toBeNull();

    // 7. Reflection wake uses an independent slot from normal wakes and does not advance lastDeliveredSeq.
    // Start a busy turn on @dev first so both reflect and a normal human @mention queue while busy.
    await call(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Dev", dev!.memberId)} turn one`,
    });
    const seenTurnIds = new Set<string>();
    const waitTurnStarted = async (threadId: string) => {
      const event = await fixture.collector.waitFor((message) => {
        const params = messageParams(message);
        const turn = params.turn as Record<string, unknown> | undefined;
        return (
          message.method === "turn/started" &&
          params.threadId === threadId &&
          typeof turn?.id === "string" &&
          !seenTurnIds.has(turn.id)
        );
      });
      const id = String((messageParams(event).turn as Record<string, unknown>).id);
      seenTurnIds.add(id);
      return id;
    };
    const devSession = fixture.adapter.sessions[1]!;
    const devTurn1 = await waitTurnStarted(dev!.threadId);
    // While @dev is busy on turn 1, queue a reflection wake and then a normal human @dev message.
    await call(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: "unmentioned context msg",
    });
    await call(GROUPS_REFLECT_METHOD, {
      roomId,
      memberId: dev!.memberId,
      fromSeq: 2,
      focus: "Review only seq 2+",
    });
    await call(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Dev", dev!.memberId)} urgent follow-up`,
    });
    // Finish turn 1 -> reflection turn runs first without advancing lastDeliveredSeq, then normal turn runs.
    devSession.appendText("[[NO_REPLY]]");
    devSession.succeedTurn();
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", devTurn1));

    const devTurn2 = await waitTurnStarted(dev!.threadId);
    const roomDuringReflect = groupsGetResultSchema.parse(
      await call(GROUPS_GET_METHOD, { roomId }),
    ).room!;
    expect(roomDuringReflect.members[1]?.lastDeliveredSeq).toBe(1);
    devSession.appendText("[[NO_REPLY]]");
    devSession.succeedTurn();
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", devTurn2));

    const devTurn3 = await waitTurnStarted(dev!.threadId);
    devSession.appendText("[[NO_REPLY]]");
    devSession.succeedTurn();
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", devTurn3));

    const devSnap = await devSession.readSnapshot();
    if (!devSnap.ok) throw new Error(devSnap.error.message);
    expect(devSnap.value.turns[1]?.input[0]?.text).toContain("<reflect_task");
    expect(devSnap.value.turns[2]?.input[0]?.text).toContain("unmentioned context msg");
    expect(devSnap.value.turns[2]?.input[0]?.text).toContain("urgent follow-up");
    const roomAfterFollowUp = groupsGetResultSchema.parse(
      await call(GROUPS_GET_METHOD, { roomId }),
    ).room!;
    expect(roomAfterFollowUp.members[1]?.lastDeliveredSeq).toBe(3);

    // 8. Transient prepare read failures on queued reflections retry with bounded backoff and eventually
    //    succeed on recovery or drop cleanly after exhaustion without wedging normal wakes.
    let skipReflectReadCalls = 1;
    let failNextReflectReads = 1;
    let failItemsRead = false;
    let activeTurnId: string | null = null;
    const startedContexts: string[] = [];
    const diagnosed: unknown[] = [];
    const wrappedStore: GroupRoomStore = {
      listGroupRooms: () => fixture.mappingStore.listGroupRooms(),
      getGroupRoom: (id) => fixture.mappingStore.getGroupRoom(id),
      saveGroupRoom: (room) => fixture.mappingStore.saveGroupRoom(room),
      deleteGroupRoom: (id) => fixture.mappingStore.deleteGroupRoom(id),
      appendGroupMessage: (msg) => fixture.mappingStore.appendGroupMessage(msg),
      readGroupMessages: async (id, options) => {
        if (options?.toSeq !== undefined) {
          if (skipReflectReadCalls > 0) {
            skipReflectReadCalls--;
          } else if (failNextReflectReads > 0) {
            failNextReflectReads--;
            throw new Error("transient reflect read I/O failure");
          }
        }
        return fixture.mappingStore.readGroupMessages(id, options);
      },
      readGroupMemory: (id) => fixture.mappingStore.readGroupMemory(id),
      writeGroupMemory: (id, content) => fixture.mappingStore.writeGroupMemory(id, content),
      readGroupMemoryItems: async (id) => {
        if (failItemsRead) throw new Error("transient items read failure");
        return fixture.mappingStore.readGroupMemoryItems(id);
      },
      writeGroupMemoryItems: (id, state) => fixture.mappingStore.writeGroupMemoryItems(id, state),
      quarantineCorruptGroupMemoryItems: (id) =>
        fixture.mappingStore.quarantineCorruptGroupMemoryItems(id),
      readGroupMemoryHistory: (id, limit) => fixture.mappingStore.readGroupMemoryHistory(id, limit),
      readGroupMemoryHistorySummaries: (id, limit) =>
        fixture.mappingStore.readGroupMemoryHistorySummaries(id, limit),
      readGroupMemoryHistorySnapshot: (id, version) =>
        fixture.mappingStore.readGroupMemoryHistorySnapshot(id, version),
      appendGroupMemoryHistory: (id, entry) =>
        fixture.mappingStore.appendGroupMemoryHistory(id, entry),
      readGroupMemoryRollbackIntent: (id) => fixture.mappingStore.readGroupMemoryRollbackIntent(id),
      writeGroupMemoryRollbackIntent: (id, intent) =>
        fixture.mappingStore.writeGroupMemoryRollbackIntent(id, intent),
    };
    const retryHost = new GroupRoomHost({
      store: wrappedStore,
      reflectRetryDelaysMs: [10, 10],
      getThread: async () => null,
      createThread: async () => {
        throw new Error("unused");
      },
      startTurn: async (_threadId, context, claimWake) => {
        if (!claimWake()) return null;
        startedContexts.push(context);
        const turnId = `retry-turn-${startedContexts.length}`;
        activeTurnId = turnId;
        queueMicrotask(() => {
          activeTurnId = null;
          retryHost.turnCompleted(dev!.threadId, turnId, () => "[[NO_REPLY]]");
        });
        return turnId;
      },
      activeTurn: () => activeTurnId,
      changed: () => undefined,
      diagnose: (error) => {
        diagnosed.push(error);
      },
    });
    try {
      // Fail once during reflect prepare -> retries automatically after 10ms and succeeds.
      await retryHost.reflect({ roomId, memberId: dev!.memberId, fromSeq: 2 });
      // Wait for retry timer to fire and start the reflection turn.
      for (let i = 0; i < 40 && startedContexts.length < 1; i++) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(startedContexts).toHaveLength(1);
      expect(startedContexts[0]).toContain("<reflect_task");
      expect(diagnosed).toHaveLength(1);

      // Persistent failures exhaust bounded retries (initial + 2 retries = 3 diagnostics) and clear the slot
      // so subsequent normal wakes still run cleanly.
      skipReflectReadCalls = 1;
      failNextReflectReads = 10;
      await retryHost.reflect({ roomId, memberId: dev!.memberId, fromSeq: 2 });
      for (let i = 0; i < 40 && diagnosed.length < 4; i++) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(diagnosed).toHaveLength(4);
      failNextReflectReads = 0;
      await retryHost.post({
        roomId,
        content: `${formatGroupMemberMentionLink("Dev", dev!.memberId)} after exhausted reflect`,
      });
      for (let i = 0; i < 40 && startedContexts.length < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(startedContexts).toHaveLength(2);
      expect(startedContexts[1]).toContain("after exhausted reflect");

      // 9. Degraded wake when `.memory-items.json` fails to load with empty notes must neither emit
      //    `cleared="true"` nor advance `lastMemoryVersion`; once items recover, next wake delivers them.
      const waitMemberSavedSeq = async (minSeq: number) => {
        for (let i = 0; i < 60; i++) {
          const latest = await fixture.mappingStore.getGroupRoom(roomId);
          if ((latest?.members[1]?.lastDeliveredSeq ?? 0) >= minSeq) return latest!;
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        return (await fixture.mappingStore.getGroupRoom(roomId))!;
      };
      await call(GROUPS_UPDATE_MEMORY_METHOD, { roomId, content: "" });
      const roomAfterClearNotes = (await fixture.mappingStore.getGroupRoom(roomId))!;
      const versionBeforeDegraded = roomAfterClearNotes.memoryVersion;
      failItemsRead = true;
      const degradedPost = await retryHost.post({
        roomId,
        content: `${formatGroupMemberMentionLink("Dev", dev!.memberId)} wake while items degraded`,
      });
      for (let i = 0; i < 40 && startedContexts.length < 3; i++) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(startedContexts).toHaveLength(3);
      expect(startedContexts[2]).not.toContain('cleared="true"');
      const roomAfterDegradedWake = await waitMemberSavedSeq(degradedPost.message.seq);
      expect(roomAfterDegradedWake.members[1]?.lastDeliveredSeq).toBe(degradedPost.message.seq);
      expect(roomAfterDegradedWake.members[1]?.lastMemoryVersion).toBeLessThan(
        versionBeforeDegraded,
      );

      failItemsRead = false;
      const recoveredPost = await retryHost.post({
        roomId,
        content: `${formatGroupMemberMentionLink("Dev", dev!.memberId)} wake after items recover`,
      });
      for (let i = 0; i < 40 && startedContexts.length < 4; i++) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(startedContexts).toHaveLength(4);
      expect(startedContexts[3]).toContain("<memory");
      expect(startedContexts[3]).toContain("DEC-005");
      const roomAfterRecoveredWake = await waitMemberSavedSeq(recoveredPost.message.seq);
      expect(roomAfterRecoveredWake.members[1]?.lastDeliveredSeq).toBe(recoveredPost.message.seq);
      expect(roomAfterRecoveredWake.members[1]?.lastMemoryVersion).toBe(versionBeforeDegraded);
    } finally {
      retryHost.close();
    }
  } finally {
    await internal.close();
    await stopFixture(fixture);
    await rm(workspaceDir, { recursive: true, force: true });
  }
});
