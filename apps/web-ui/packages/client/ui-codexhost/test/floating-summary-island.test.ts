import { describe, expect, it } from "vitest";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { ThreadRoleSnapshot } from "@codexhost/shared-contracts";
import { INITIAL_GIT_SESSION_STATE, type GitSessionState } from "../src/client/git/git-store.ts";
import {
  SUMMARY_ISLAND_SHIFT_RESERVE,
  SUMMARY_ISLAND_STORAGE_KEY,
  buildSummaryIslandSections,
  computeSummaryIslandLayout,
  createSummaryIslandPreferenceStore,
  deriveGitChangesSummary,
  deriveSessionActiveSubsessions,
  extractMemoryBriefSummary,
  extractMemoryDisplayTitle,
  parseSummaryIslandChatWidthPx,
  readSummaryIslandOpenPreference,
  resolveSummaryIslandState,
  selectActiveSubsessionsForIsland,
  writeSummaryIslandOpenPreference,
  type SummaryIslandStorageLike,
} from "../src/client/summary-island/model.ts";
import {
  sameActiveSubsessions,
  sameDescendantDescriptors,
  selectActiveSubsessionsForDescendants,
  selectSessionDescendants,
} from "../src/client/summary-island/SessionSummaryIsland.tsx";

function memoryStorage(initial: Record<string, string> = {}): SummaryIslandStorageLike & {
  readonly data: Record<string, string>;
} {
  const data: Record<string, string> = { ...initial };
  return {
    data,
    getItem: (key) => (key in data ? data[key]! : null),
    setItem: (key, value) => {
      data[key] = value;
    },
  };
}

function makeSummary(
  id: string,
  options: {
    readonly title?: string;
    readonly running?: boolean;
    readonly updatedAt?: number;
    readonly origin?: SessionSummary["origin"];
    readonly parentId?: string;
    readonly threadTreeParent?: string | null;
    readonly hostId?: string;
    readonly remoteState?: "connected" | "disconnected";
    readonly harnessIdentity?: { readonly id: string; readonly name: string } | null;
    readonly roleSnapshot?: ThreadRoleSnapshot | null;
    readonly draftRoleSlug?: string | null;
    readonly activeFlags?: readonly string[];
  } = {},
): SessionSummary {
  const sid = id as SessionId;
  return {
    id: sid,
    title: options.title ?? id,
    displayTitle: options.title ?? id,
    cwd: "/repo/app",
    blank: false,
    running: options.running ?? false,
    updatedAt: options.updatedAt ?? 1000,
    retainedBy: {},
    ...(options.origin !== undefined ? { origin: options.origin } : {}),
    ...(options.parentId !== undefined ? { parentId: options.parentId as SessionId } : {}),
    projectionValues: {
      ...(options.threadTreeParent !== undefined
        ? { threadTreeParent: options.threadTreeParent }
        : {}),
      ...(options.hostId !== undefined ? { threadReference: { hostId: options.hostId } } : {}),
      ...(options.hostId !== undefined && options.remoteState !== undefined
        ? { remoteHost: { hostId: options.hostId, state: options.remoteState } }
        : {}),
      ...(options.harnessIdentity !== undefined
        ? { harnessIdentity: options.harnessIdentity }
        : {}),
      ...(options.roleSnapshot !== undefined ? { roleSnapshot: options.roleSnapshot } : {}),
      ...(options.draftRoleSlug !== undefined ? { draftRoleSlug: options.draftRoleSlug } : {}),
      ...(options.activeFlags !== undefined ? { activeFlags: options.activeFlags } : {}),
    },
  } as unknown as SessionSummary;
}

function makeList(items: readonly SessionSummary[]): SessionListState {
  const byId: Record<string, SessionSummary> = {};
  for (const item of items) byId[item.id] = item;
  return {
    phase: "ready",
    order: items.map((item) => item.id),
    byId,
  } as unknown as SessionListState;
}

describe("extractMemoryBriefSummary", () => {
  it("prioritizes in-progress sections and strips markdown formatting", () => {
    const markdown = [
      "# 项目总览",
      "- 背景说明：已完成架构评审",
      "",
      "## 进行中",
      "- 实现 **FloatingSummaryIsland** 浮岛组件并补齐 `Vitest` 校验",
      "- 拍摄 6 张亮暗色验收截图",
      "",
      "```ts",
      "const ignored = true;",
      "```",
    ].join("\n");

    const summary = extractMemoryBriefSummary(markdown);
    expect(summary).toBe("实现 FloatingSummaryIsland 浮岛组件并补齐 Vitest 校验");
    expect(summary).not.toContain("const ignored");
    expect(summary).not.toContain("**");
  });

  it("prioritizes unchecked tasks over completed checklist items", () => {
    const markdown = ["## Checklist", "- [x] 清理旧图标", "- [ ] 验证窄屏自动隐藏与零偏移"].join(
      "\n",
    );

    expect(extractMemoryBriefSummary(markdown)).toBe("验证窄屏自动隐藏与零偏移");
  });

  it("combines two short leading points and returns empty string for blank markdown", () => {
    expect(extractMemoryBriefSummary("   \n\n  ")).toBe("");
    const shortBullets = ["# 决策", "- 复用单套浮岛", "- 保留星芒图标"].join("\n");
    expect(extractMemoryBriefSummary(shortBullets)).toBe("复用单套浮岛；保留星芒图标");
  });

  it("extracts a clean single-line document title from H1/headings for the island row", () => {
    expect(
      extractMemoryDisplayTitle("# CH小队 工作台账\n\n## 已合入远程 main（8）\n- 旧条目 #1800"),
    ).toBe("CH小队 工作台账");
    expect(extractMemoryDisplayTitle("## 进行中\n- 调整样式")).toBe("进行中");
    expect(extractMemoryDisplayTitle("- 纯文本备忘录")).toBe("纯文本备忘录");
    expect(extractMemoryDisplayTitle("   \n")).toBe("");
  });
});

describe("selectActiveSubsessionsForIsland", () => {
  it("filters out idle/completed/failed items, sorts needsYou first, and folds overflow into +N", () => {
    const selection = selectActiveSubsessionsForIsland(
      [
        { threadId: "s-done" as SessionId, title: "Done", status: "completed", updatedAt: 900 },
        { threadId: "s-fail" as SessionId, title: "Failed", status: "failed", updatedAt: 950 },
        { threadId: "s-run-1" as SessionId, title: "Run older", status: "running", updatedAt: 100 },
        { threadId: "s-run-2" as SessionId, title: "Run newer", status: "running", updatedAt: 500 },
        {
          threadId: "s-wait-1" as SessionId,
          title: "Needs confirm",
          status: "needsYou",
          updatedAt: 200,
        },
        { threadId: "s-run-3" as SessionId, title: "Run mid", status: "running", updatedAt: 300 },
      ],
      3,
    );

    expect(selection.totalActive).toBe(4);
    expect(selection.overflowCount).toBe(1);
    expect(selection.visible.map((item) => item.threadId)).toEqual([
      "s-wait-1",
      "s-run-2",
      "s-run-3",
    ]);
    // The folded item stays addressable so the island can expand `+N` on demand.
    expect(selection.overflow.map((item) => item.threadId)).toEqual(["s-run-1"]);
  });

  it("returns empty selection when all subsessions are idle", () => {
    const selection = selectActiveSubsessionsForIsland([
      { threadId: "s-1" as SessionId, title: "Done", status: "completed", updatedAt: 100 },
    ]);
    expect(selection).toEqual({ visible: [], overflow: [], overflowCount: 0, totalActive: 0 });
  });
});

describe("deriveSessionActiveSubsessions", () => {
  it("collects active delegated descendants and native subagents while ignoring idle or cross-host threads", () => {
    const root = makeSummary("root", { hostId: "local" });
    const childRunning = makeSummary("child-run", {
      title: "排查边界检查",
      running: true,
      updatedAt: 200,
      threadTreeParent: "root",
      hostId: "local",
    });
    const grandChildNeedsYou = makeSummary("grand-wait", {
      title: "确认发布方案",
      running: false,
      updatedAt: 150,
      threadTreeParent: "child-run",
      hostId: "local",
    });
    const nativeSubagent = makeSummary("subagent-run", {
      title: "并发检索引用",
      origin: "subagent",
      parentId: "root",
      running: true,
      updatedAt: 300,
      hostId: "local",
    });
    const idleChild = makeSummary("child-idle", {
      title: "已完成任务",
      running: false,
      updatedAt: 400,
      threadTreeParent: "root",
      hostId: "local",
    });
    const remoteChild = makeSummary("remote-run", {
      title: "远程子会话",
      running: true,
      updatedAt: 500,
      threadTreeParent: "root",
      hostId: "peer-1",
    });

    const list = makeList([
      root,
      childRunning,
      grandChildNeedsYou,
      nativeSubagent,
      idleChild,
      remoteChild,
    ]);
    const statuses: SessionStatusSnapshot = new Map([
      [
        "grand-wait" as SessionId,
        { running: false, pendingInteraction: { kind: "approval" } } as never,
      ],
    ]);

    const active = deriveSessionActiveSubsessions("root" as SessionId, list, statuses);
    expect(active.map((item) => [item.threadId, item.status])).toEqual([
      ["grand-wait", "needsYou"],
      ["subagent-run", "running"],
      ["child-run", "running"],
    ]);
  });

  it("classifies Host active flags on unopened delegated children as needsYou", () => {
    const root = makeSummary("root", { hostId: "local" });
    const pendingApproval = makeSummary("child-approval", {
      title: "确认写入",
      running: false,
      updatedAt: 300,
      threadTreeParent: "root",
      hostId: "local",
      activeFlags: ["waitingOnApproval"],
    });
    const pendingQuestion = makeSummary("child-question", {
      title: "回答问题",
      running: true,
      updatedAt: 200,
      threadTreeParent: "root",
      hostId: "local",
      activeFlags: ["waitingOnUserInput"],
    });
    const list = makeList([root, pendingApproval, pendingQuestion]);

    const active = deriveSessionActiveSubsessions("root" as SessionId, list, new Map());
    expect(active.map((item) => [item.threadId, item.status])).toEqual([
      ["child-approval", "needsYou"],
      ["child-question", "needsYou"],
    ]);
  });

  it("propagates Harness and Role identity for delegated subsessions while keeping native subagents on default fallback", () => {
    const reviewerRole: ThreadRoleSnapshot = {
      slug: "reviewer",
      name: "Code Reviewer",
      avatar: "builtin:reviewer-otter",
      accentColor: "mist",
    };
    const root = makeSummary("root", { hostId: "local" });
    const delegatedWithRole = makeSummary("del-role", {
      title: "审查摘要岛改动",
      running: true,
      updatedAt: 300,
      threadTreeParent: "root",
      hostId: "local",
      harnessIdentity: { id: "antigravity", name: "Antigravity" },
      roleSnapshot: reviewerRole,
    });
    const delegatedPlainHarness = makeSummary("del-harness", {
      title: "跑构建与测试",
      running: true,
      updatedAt: 200,
      threadTreeParent: "root",
      hostId: "local",
      harnessIdentity: { id: "claude-code", name: "Claude Code" },
    });
    const nativeSubagent = makeSummary("sub-native", {
      title: "检索代码引用",
      origin: "subagent",
      parentId: "root",
      running: true,
      updatedAt: 100,
      hostId: "local",
      harnessIdentity: { id: "codex", name: "Codex" },
    });

    const list = makeList([root, delegatedWithRole, delegatedPlainHarness, nativeSubagent]);
    const active = deriveSessionActiveSubsessions("root" as SessionId, list, new Map());

    expect(active).toEqual([
      {
        threadId: "del-role",
        title: "审查摘要岛改动",
        status: "running",
        updatedAt: 300,
        delegated: true,
        harnessId: "antigravity",
        harnessName: "Antigravity",
        roleSnapshot: reviewerRole,
      },
      {
        threadId: "del-harness",
        title: "跑构建与测试",
        status: "running",
        updatedAt: 200,
        delegated: true,
        harnessId: "claude-code",
        harnessName: "Claude Code",
      },
      {
        threadId: "sub-native",
        title: "检索代码引用",
        status: "running",
        updatedAt: 100,
      },
    ]);

    // `selectActiveSubsessionsForIsland` preserves delegated identity metadata without stripping.
    const selected = selectActiveSubsessionsForIsland(active, 3);
    expect(selected.visible).toEqual(active);
  });

  it("detects harness and role changes in sameDescendantDescriptors and sameActiveSubsessions", () => {
    const baseRole: ThreadRoleSnapshot = {
      slug: "architect",
      name: "Architect",
      avatar: "builtin:architect-otter",
      accentColor: "sage",
    };
    const updatedRole: ThreadRoleSnapshot = {
      ...baseRole,
      avatar: "builtin:builder-otter",
      accentColor: "amber",
    };
    const root = makeSummary("root", { hostId: "local" });
    const listA = makeList([
      root,
      makeSummary("child-1", {
        title: "设计评审",
        running: true,
        updatedAt: 100,
        threadTreeParent: "root",
        hostId: "local",
        harnessIdentity: { id: "codex", name: "Codex" },
        roleSnapshot: baseRole,
      }),
    ]);
    const listSame = makeList([
      root,
      makeSummary("child-1", {
        title: "设计评审",
        running: true,
        updatedAt: 100,
        threadTreeParent: "root",
        hostId: "local",
        harnessIdentity: { id: "codex", name: "Codex" },
        roleSnapshot: { ...baseRole },
      }),
    ]);
    const listChangedHarness = makeList([
      root,
      makeSummary("child-1", {
        title: "设计评审",
        running: true,
        updatedAt: 100,
        threadTreeParent: "root",
        hostId: "local",
        harnessIdentity: { id: "antigravity", name: "Antigravity" },
        roleSnapshot: baseRole,
      }),
    ]);
    const listChangedRole = makeList([
      root,
      makeSummary("child-1", {
        title: "设计评审",
        running: true,
        updatedAt: 100,
        threadTreeParent: "root",
        hostId: "local",
        harnessIdentity: { id: "codex", name: "Codex" },
        roleSnapshot: updatedRole,
      }),
    ]);

    const descA = selectSessionDescendants(listA, "root" as SessionId);
    const descSame = selectSessionDescendants(listSame, "root" as SessionId);
    const descHarness = selectSessionDescendants(listChangedHarness, "root" as SessionId);
    const descRole = selectSessionDescendants(listChangedRole, "root" as SessionId);

    expect(sameDescendantDescriptors(descA, descSame)).toBe(true);
    expect(sameDescendantDescriptors(descA, descHarness)).toBe(false);
    expect(sameDescendantDescriptors(descA, descRole)).toBe(false);

    const activeA = selectActiveSubsessionsForDescendants(descA, new Map());
    const activeSame = selectActiveSubsessionsForDescendants(descSame, new Map());
    const activeHarness = selectActiveSubsessionsForDescendants(descHarness, new Map());
    const activeRole = selectActiveSubsessionsForDescendants(descRole, new Map());

    expect(sameActiveSubsessions(activeA, activeSame)).toBe(true);
    expect(sameActiveSubsessions(activeA, activeHarness)).toBe(false);
    expect(sameActiveSubsessions(activeA, activeRole)).toBe(false);
    expect(activeHarness[0]).toMatchObject({
      delegated: true,
      harnessId: "antigravity",
      harnessName: "Antigravity",
      roleSnapshot: baseRole,
    });
  });

  it("derives needsYou from Host active flags and tracks flag changes for unopened descendants", () => {
    const root = makeSummary("root", { hostId: "local" });
    const waiting = makeSummary("child-wait", {
      title: "等待确认",
      running: false,
      updatedAt: 50,
      threadTreeParent: "root",
      hostId: "local",
      activeFlags: ["waitingOnApproval"],
    });
    const list = makeList([root, waiting]);
    const descendants = selectSessionDescendants(list, "root" as SessionId);
    expect(
      selectActiveSubsessionsForDescendants(descendants, new Map()).map((item) => [
        item.threadId,
        item.status,
      ]),
    ).toEqual([["child-wait", "needsYou"]]);

    const changed = makeList([
      root,
      makeSummary("child-wait", {
        title: "等待确认",
        running: false,
        updatedAt: 50,
        threadTreeParent: "root",
        hostId: "local",
      }),
    ]);
    expect(
      sameDescendantDescriptors(
        descendants,
        selectSessionDescendants(changed, "root" as SessionId),
      ),
    ).toBe(false);
  });
});

describe("buildSummaryIslandSections & deriveGitChangesSummary", () => {
  it("omits empty sections and returns [] when a session has neither Git repo nor active subsessions", () => {
    expect(deriveGitChangesSummary(INITIAL_GIT_SESSION_STATE, 0, "/tmp/plain")).toBeNull();
    expect(
      buildSummaryIslandSections({
        order: ["changes", "subsessions"],
        changes: null,
        subsessions: [
          { threadId: "s-1" as SessionId, title: "Idle", status: "completed", updatedAt: 10 },
        ],
      }),
    ).toEqual([]);
  });

  it("formats Git repository and branch cleanly and preserves section order", () => {
    const gitState: GitSessionState = {
      ...INITIAL_GIT_SESSION_STATE,
      reposLoaded: true,
      activeRepoRoot: "/workspace/codex-host",
      repos: [
        {
          repoRoot: "/workspace/codex-host",
          name: "codex-host",
          kind: "current",
          branch: "feat/floating-summary-island",
        } as never,
      ],
      status: {
        isGitRepo: true,
        repoRoot: "/workspace/codex-host",
        branch: "feat/floating-summary-island",
        ahead: 0,
        behind: 0,
        staged: [],
        unstaged: [],
        conflicted: [],
        stagedTotals: { additions: 120, deletions: 18 },
        unstagedTotals: { additions: 11059, deletions: 2005 },
        canWrite: true,
      },
    };

    const changes = deriveGitChangesSummary(gitState, 3);
    expect(changes).toEqual({
      kind: "changes",
      repoName: "codex-host",
      branch: "feat/floating-summary-island",
      label: "codex-host · feat/floating-summary-island",
      changeCount: 3,
      additions: 11179,
      deletions: 2023,
    });

    const sections = buildSummaryIslandSections({
      order: ["memory", "subsessions", "changes"],
      memory: { version: 22, markdown: "## 进行中\n- 对齐 Codex 浮岛" },
      subsessions: [
        { threadId: "t1" as SessionId, title: "跑单测", status: "running", updatedAt: 50 },
      ],
      changes,
    });
    expect(sections.map((section) => section.kind)).toEqual(["memory", "subsessions", "changes"]);
  });
});

describe("summary island preference persistence", () => {
  it("defaults to open, persists closed state to localStorage, and notifies subscribers", () => {
    const storage = memoryStorage();
    expect(readSummaryIslandOpenPreference(storage)).toBe(true);

    writeSummaryIslandOpenPreference(false, storage);
    expect(storage.data[SUMMARY_ISLAND_STORAGE_KEY]).toBe("false");
    expect(readSummaryIslandOpenPreference(storage)).toBe(false);

    const store = createSummaryIslandPreferenceStore(storage);
    expect(store.getSnapshot()).toBe(false);

    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });
    store.toggle();
    expect(store.getSnapshot()).toBe(true);
    expect(storage.data[SUMMARY_ISLAND_STORAGE_KEY]).toBe("true");
    expect(notifications).toBe(1);

    store.setOpen(false);
    expect(store.getSnapshot()).toBe(false);
    expect(storage.data[SUMMARY_ISLAND_STORAGE_KEY]).toBe("false");
    expect(notifications).toBe(2);
    unsubscribe();
  });
});

describe("parseSummaryIslandChatWidthPx", () => {
  it("parses explicit pixel and percentage widths while rejecting unresolved CSS expressions", () => {
    expect(parseSummaryIslandChatWidthPx("742px", 1160)).toBe(742);
    expect(parseSummaryIslandChatWidthPx("  742.5PX ", 1160)).toBe(742.5);
    expect(parseSummaryIslandChatWidthPx(".5px", 1160)).toBe(0.5);
    expect(parseSummaryIslandChatWidthPx("100%", 430)).toBe(430);
    expect(parseSummaryIslandChatWidthPx(" 80.5% ", 400)).toBeCloseTo(322);

    expect(parseSummaryIslandChatWidthPx("100%", 0)).toBeUndefined();
    expect(parseSummaryIslandChatWidthPx("100%", Number.NaN)).toBeUndefined();
    expect(parseSummaryIslandChatWidthPx("", 430)).toBeUndefined();
    expect(parseSummaryIslandChatWidthPx("100", 430)).toBeUndefined();
    expect(parseSummaryIslandChatWidthPx("0px", 430)).toBeUndefined();
    expect(parseSummaryIslandChatWidthPx("-100px", 430)).toBeUndefined();
    expect(parseSummaryIslandChatWidthPx("0%", 430)).toBeUndefined();
    expect(parseSummaryIslandChatWidthPx("min(calc(100% - 32px), 768px)", 430)).toBeUndefined();
    expect(parseSummaryIslandChatWidthPx("calc(100% - 16px)", 430)).toBeUndefined();
    expect(parseSummaryIslandChatWidthPx("auto", 430)).toBeUndefined();
    expect(parseSummaryIslandChatWidthPx("50rem", 430)).toBeUndefined();
    expect(parseSummaryIslandChatWidthPx("100px 200px", 430)).toBeUndefined();
  });

  it("keeps 430px and 390px mobile viewports in closed-by-default overlay mode when chat width is 100%", () => {
    for (const hostWidth of [430, 390]) {
      const chatWidth = parseSummaryIslandChatWidthPx("100%", hostWidth);
      expect(chatWidth).toBe(hostWidth);
      const layout = computeSummaryIslandLayout(hostWidth, chatWidth);
      expect(layout).toEqual({
        visible: true,
        mode: "overlay",
        width: 300,
        right: 10,
        shiftReserve: 0,
        compact: false,
      });
      expect(resolveSummaryIslandState(layout, true, false, false)).toEqual({
        open: false,
        activeShiftReserve: 0,
        isOverlay: true,
      });
      expect(resolveSummaryIslandState(layout, true, true, false)).toEqual({
        open: true,
        activeShiftReserve: 0,
        isOverlay: true,
      });
    }
  });
});

describe("computeSummaryIslandLayout & resolveSummaryIslandState", () => {
  it("classifies Codex 3-tier modes (overlay / shift / gutter) cleanly across viewport widths", () => {
    expect(computeSummaryIslandLayout(0)).toMatchObject({
      visible: false,
      mode: "overlay",
      shiftReserve: 0,
    });

    // Narrow / mobile viewport -> overlay Popover clamped without horizontal overflow
    expect(computeSummaryIslandLayout(390)).toEqual({
      visible: true,
      mode: "overlay",
      width: 300,
      right: 10,
      shiftReserve: 0,
      compact: false,
    });

    // Ultra-narrow viewport -> clamps width smoothly below compact threshold
    expect(computeSummaryIslandLayout(240)).toEqual({
      visible: true,
      mode: "overlay",
      width: 220,
      right: 10,
      shiftReserve: 0,
      compact: true,
    });

    // Narrow desktop / split pane -> overlay Popover (never squeezes chat column)
    expect(computeSummaryIslandLayout(960)).toEqual({
      visible: true,
      mode: "overlay",
      width: 300,
      right: 14,
      shiftReserve: 0,
      compact: false,
    });

    // Widened 900px chat inside 1160px pane (only 260px slack < 308px) -> overlay Popover to prevent text reflow
    expect(computeSummaryIslandLayout(1160, 900)).toEqual({
      visible: true,
      mode: "overlay",
      width: 300,
      right: 14,
      shiftReserve: 0,
      compact: false,
    });

    // Tight-slack desktop (1180px main, 840px chat -> 340px slack in [308, 376)) -> adaptive zero-squeeze shift
    expect(computeSummaryIslandLayout(1180, 840)).toEqual({
      visible: true,
      mode: "shift",
      width: 264,
      right: 14,
      shiftReserve: 260,
      compact: false,
    });

    // Lower boundary of adaptive zero-squeeze shift (308px slack) -> compact 232px island with 228px reserve
    expect(computeSummaryIslandLayout(1048, 740)).toEqual({
      visible: true,
      mode: "shift",
      width: 232,
      right: 14,
      shiftReserve: 228,
      compact: true,
    });

    // 1440px laptop with ~280px left sidebar -> 1160px main, 742px chat (418px slack >= 376px) -> full 300px zero-squeeze shift
    expect(computeSummaryIslandLayout(1160, 742)).toEqual({
      visible: true,
      mode: "shift",
      width: 300,
      right: 14,
      shiftReserve: SUMMARY_ISLAND_SHIFT_RESERVE,
      compact: false,
    });

    // 1458px window with sidebar collapsed (same width as Codex Desktop screenshot) -> shift mode
    expect(computeSummaryIslandLayout(1458, 920)).toEqual({
      visible: true,
      mode: "shift",
      width: 300,
      right: 14,
      shiftReserve: SUMMARY_ISLAND_SHIFT_RESERVE,
      compact: false,
    });

    // Wide desktop monitor (gutter = 420px >= 400px) -> gutter mode with zero shift
    const desktop = computeSummaryIslandLayout(1760, 920);
    expect(desktop).toEqual({
      visible: true,
      mode: "gutter",
      width: 300,
      right: 14,
      shiftReserve: 0,
      compact: false,
    });
  });

  it("decouples narrow overlay popover state from persisted wide-screen pinned preference", () => {
    const overlay = computeSummaryIslandLayout(960);
    const shift = computeSummaryIslandLayout(1160, 742);
    const gutter = computeSummaryIslandLayout(1760, 920);

    // Narrow overlay stays closed by default even when wide-screen pinned preference is open
    expect(resolveSummaryIslandState(overlay, true, false, false)).toEqual({
      open: false,
      activeShiftReserve: 0,
      isOverlay: true,
    });
    // Explicitly opened overlay popover opens without shifting chat
    expect(resolveSummaryIslandState(overlay, false, true, false)).toEqual({
      open: true,
      activeShiftReserve: 0,
      isOverlay: true,
    });
    // Shift mode applies right-edge reserve only while open and unsuppressed
    expect(resolveSummaryIslandState(shift, true, false, false)).toEqual({
      open: true,
      activeShiftReserve: SUMMARY_ISLAND_SHIFT_RESERVE,
      isOverlay: false,
    });
    expect(resolveSummaryIslandState(shift, false, true, false)).toEqual({
      open: false,
      activeShiftReserve: 0,
      isOverlay: false,
    });
    expect(resolveSummaryIslandState(shift, true, false, true)).toEqual({
      open: false,
      activeShiftReserve: 0,
      isOverlay: false,
    });
    // Gutter mode opens pinned island with zero chat shift
    expect(resolveSummaryIslandState(gutter, true, false, false)).toEqual({
      open: true,
      activeShiftReserve: 0,
      isOverlay: false,
    });
  });
});
