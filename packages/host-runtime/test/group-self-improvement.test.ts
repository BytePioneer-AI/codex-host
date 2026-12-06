import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  groupsReflectResultSchema,
  parseGroupContextMessage,
  type GroupMemoryItem,
  type GroupMemoryStoreState,
} from "@codexhost/shared-contracts";
import { expect, it, vi } from "vitest";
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
import { packGroupContextWithImages } from "../src/group-context-packer.js";
import {
  computeGroupImprovementHint,
  projectGroupMemoryForContext,
  scoreGroupMemoryItem,
} from "../src/group-memory-engine.js";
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

    const waitTurnStarted = async (threadId: string) => {
      const event = await fixture.collector.waitFor((message) => {
        const params = messageParams(message);
        const turn = params.turn as Record<string, unknown> | undefined;
        return (
          message.method === "turn/started" &&
          params.threadId === threadId &&
          typeof turn?.id === "string"
        );
      });
      return String((messageParams(event).turn as Record<string, unknown>).id);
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

    // Read-scope external client and muted member can list/get/plan, but cannot mutate or reflect.
    expect((await cli(readEnv, ["group", "memory", "list", roomId, "--format", "text"])).code).toBe(
      0,
    );
    expect((await cli(bobEnv, ["group", "memory", "get", roomId, "COR-001"])).code).toBe(0);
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

    // 3. Path traversal outside workspace or into .git is rejected.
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

    // 4. Stale confirmation hash is rejected with CONFLICT if the target file changed since preview.
    await writeFile(
      path.join(workspaceDir, "LESSONS.md"),
      "# Lessons\n\n## Existing\n- Keep it clean\n",
    );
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

    // 5. Re-plan against current file, then human confirms apply -> appends cleanly and records provenance.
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
    const lessonsText = await readFile(path.join(workspaceDir, "LESSONS.md"), "utf8");
    expect(lessonsText).toContain("## Existing");
    expect(lessonsText).toContain("## Group Learnings");
    expect(lessonsText).toContain("COR-001");

    // 6. Human promotes the same learning into a project Agent Skill (SKILL.md) and a Custom Role.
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
      rolePlan.planHash,
    ]);
    expect(appliedRole.code, appliedRole.error).toBe(0);
    const roleAfter = await fixture.host.handleClientRequest(ROLES_GET_METHOD, {
      slug: "reviewer",
    });
    if ("error" in roleAfter) throw new Error(roleAfter.error.message);
    expect(
      (roleAfter.result as { role: { instructions: string; harnessId: string } }).role,
    ).toMatchObject({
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
