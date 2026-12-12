import { describe, expect, it } from "vitest";
import type { RelatedThreadCollabItem, RelatedThreadSummary } from "@codexhost/shared-contracts";
import {
  SUBAGENT_AVATAR_COUNT,
  subagentAvatarIndex,
} from "../src/client/related-threads/SubagentAvatar.tsx";
import {
  buildSubagentGroupModel,
  formatElapsedDuration,
  formatRelatedRelativeTime,
  formatSubagentGroupSummary,
  isEmptySubagentWait,
  normalizeSubagentBucket,
  type SubagentStatusBucketKey,
} from "../src/client/related-threads/subagent-group-model.ts";
import {
  buildSummaryIslandSections,
  deriveRelatedSubagentsSummary,
} from "../src/client/summary-island/model.ts";

function makeCollab(overrides: Partial<RelatedThreadCollabItem>): RelatedThreadCollabItem {
  return {
    type: "collabAgentToolCall",
    itemId: "item-1",
    tool: "spawnAgent",
    status: "completed",
    senderThreadId: "parent-1",
    receiverThreadIds: [],
    prompt: null,
    model: null,
    reasoningEffort: null,
    agentsStates: {},
    ...overrides,
  };
}

function makeSummary(
  childId: string,
  overrides: Partial<RelatedThreadSummary> = {},
): RelatedThreadSummary {
  return {
    hostId: "local",
    parentId: "parent-1",
    childId,
    kind: "subagent",
    title: childId,
    harnessId: "codex",
    harnessName: "Codex",
    status: "completed",
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("SubagentAvatar deterministic hashing", () => {
  it("maps identical seeds to the same index within [0, 12) and distributes varied seeds", () => {
    const a1 = subagentAvatarIndex("thread-alpha-01");
    const a2 = subagentAvatarIndex("thread-alpha-01");
    expect(a1).toBe(a2);
    expect(a1).toBeGreaterThanOrEqual(0);
    expect(a1).toBeLessThan(SUBAGENT_AVATAR_COUNT);

    const distinct = new Set(
      Array.from({ length: 40 }, (_, i) => subagentAvatarIndex(`subagent-seed-${i}`)),
    );
    expect(distinct.size).toBeGreaterThan(6);
  });
});

describe("subagent-group-model", () => {
  it("filters empty-target wait collab calls while preserving non-empty wait and other actions", () => {
    expect(isEmptySubagentWait(makeCollab({ tool: "wait" }))).toBe(true);
    expect(isEmptySubagentWait(makeCollab({ tool: "wait", receiverThreadIds: ["child-1"] }))).toBe(
      false,
    );
    expect(
      isEmptySubagentWait(
        makeCollab({
          tool: "wait",
          agentsStates: { "child-1": { status: "running", message: null } },
        }),
      ),
    ).toBe(false);
    expect(isEmptySubagentWait(makeCollab({ tool: "spawnAgent" }))).toBe(false);
  });

  it("aggregates multiple Turn collab calls, deduplicates up to 3 avatars, and buckets final statuses", () => {
    const summaries = new Map<string, RelatedThreadSummary>([
      ["c1", makeSummary("c1", { title: "AI News Researcher", status: "completed" })],
      ["c2", makeSummary("c2", { title: "Agent Ecosystem Analyst", status: "completed" })],
      ["c3", makeSummary("c3", { title: "Open-Source LLM Analyst", status: "completed" })],
      ["c4", makeSummary("c4", { title: "Extra Reviewer", status: "running" })],
    ]);

    const model = buildSubagentGroupModel(
      [
        makeCollab({
          itemId: "spawn-1",
          tool: "spawnAgent",
          receiverThreadIds: ["c1", "c2"],
          prompt: "Research latest AI news\nwith details",
        }),
        makeCollab({
          itemId: "empty-wait",
          tool: "wait",
          receiverThreadIds: [],
          agentsStates: {},
        }),
        makeCollab({
          itemId: "send-1",
          tool: "sendInput",
          receiverThreadIds: ["c1"],
          prompt: "Double check citations",
        }),
        makeCollab({
          itemId: "spawn-2",
          tool: "spawnAgent",
          receiverThreadIds: ["c3", "c4"],
          agentsStates: {
            c3: { status: "completed", message: null },
            c4: { status: "running", message: "Reviewing diff" },
          },
        }),
      ],
      (id) => summaries.get(id),
    );

    expect(model.avatarIds).toEqual(["c1", "c2", "c3"]);
    expect(model.allReceiverIds).toEqual(["c1", "c2", "c3", "c4"]);
    expect(model.hasActive).toBe(true);
    expect(model.buckets).toEqual([
      { status: "active", members: [{ id: "c4", name: "Extra Reviewer" }] },
      {
        status: "completed",
        members: [
          { id: "c1", name: "AI News Researcher" },
          { id: "c2", name: "Agent Ecosystem Analyst" },
          { id: "c3", name: "Open-Source LLM Analyst" },
        ],
      },
    ]);
    // Empty wait is excluded; sendInput is tagged as message row with single-line cleaned prompt.
    expect(model.rows.some((r) => r.key.startsWith("empty-wait"))).toBe(false);
    expect(model.rows.find((r) => r.key === "send-1:c1")?.kind).toBe("message");
    expect(model.rows.find((r) => r.key === "spawn-1:c1")?.prompt).toBe(
      "Research latest AI news with details",
    );
  });

  it("formats <=3 named members with Intl.ListFormat and falls back to counts for >3 or unnamed", () => {
    const zhLabels = {
      named: (status: SubagentStatusBucketKey, names: string) =>
        `${names} ${status === "completed" ? "已完成" : "正在工作"}`,
      counted: (status: SubagentStatusBucketKey, count: number) =>
        `${count} 个子智能体${status === "completed" ? "已完成" : "正在工作"}`,
      pendingActive: "正在启动子智能体",
      pendingFallback: "子智能体活动",
    };

    const threeNamed = formatSubagentGroupSummary(
      [
        {
          status: "completed",
          members: [
            { id: "c1", name: "AI News Researcher" },
            { id: "c2", name: "Agent Ecosystem Analyst" },
            { id: "c3", name: "Open-Source LLM Analyst" },
          ],
        },
      ],
      false,
      "zh-CN",
      zhLabels,
    );
    expect(threeNamed).toBe(
      "AI News Researcher、Agent Ecosystem Analyst和Open-Source LLM Analyst 已完成",
    );

    const fourCounted = formatSubagentGroupSummary(
      [
        {
          status: "completed",
          members: [
            { id: "c1", name: "A" },
            { id: "c2", name: "B" },
            { id: "c3", name: "C" },
            { id: "c4", name: "D" },
          ],
        },
      ],
      false,
      "zh-CN",
      zhLabels,
    );
    expect(fourCounted).toBe("4 个子智能体已完成");

    const unnamedCounted = formatSubagentGroupSummary(
      [
        {
          status: "completed",
          members: [
            { id: "c1", name: "A" },
            { id: "c2", name: null },
          ],
        },
      ],
      false,
      "en",
      {
        named: (_s, names) => `${names} finished`,
        counted: (_s, count) => `${count} agents finished`,
        pendingActive: "Starting an agent",
        pendingFallback: "Subagent activity",
      },
    );
    expect(unnamedCounted).toBe("2 agents finished");
  });

  it("normalizes protocol statuses and formats elapsed / relative times cleanly", () => {
    expect(normalizeSubagentBucket("pendingInit")).toBe("active");
    expect(normalizeSubagentBucket("errored")).toBe("failed");
    expect(normalizeSubagentBucket("shutdown")).toBe("stopped");
    expect(normalizeSubagentBucket("notFound")).toBe("unavailable");

    const now = 1_700_000_000_000;
    expect(formatElapsedDuration(now - 45_000, now)).toBe("45s");
    expect(formatElapsedDuration(now - 185_000, now)).toBe("3m 05s");
    expect(formatRelatedRelativeTime(now - 10_000, now, "zh-CN")).toBe("刚刚");
    expect(formatRelatedRelativeTime(now - 2 * 3_600_000, now, "en")).toBe("2h ago");
  });
});

describe("deriveRelatedSubagentsSummary for FloatingSummaryIsland", () => {
  it("caps avatars at 4 prioritizing active subagents and renders island even without git changes", () => {
    const subagents = [
      makeSummary("d1", { status: "completed" }),
      makeSummary("d2", { status: "completed" }),
      makeSummary("r1", { status: "running" }),
      makeSummary("d3", { status: "completed" }),
      makeSummary("r2", { status: "running" }),
    ];
    const sidechats = [makeSummary("sc1", { kind: "sidechat", status: "idle" })];

    const summary = deriveRelatedSubagentsSummary(subagents, sidechats);
    expect(summary).not.toBeNull();
    expect(summary!.activeCount).toBe(2);
    expect(summary!.doneCount).toBe(3);
    expect(summary!.sidechatCount).toBe(1);
    expect(summary!.avatars.map((a) => a.id)).toEqual(["r1", "r2", "d1", "d2"]);

    const sections = buildSummaryIslandSections({
      order: ["subagents", "changes", "subsessions"],
      subagents: summary,
      changes: null,
      subsessions: [],
    });
    expect(sections).toHaveLength(1);
    expect(sections[0]?.kind).toBe("subagents");

    expect(deriveRelatedSubagentsSummary([], [])).toBeNull();
  });
});
