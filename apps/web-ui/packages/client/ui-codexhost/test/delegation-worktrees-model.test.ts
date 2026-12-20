import { describe, expect, it } from "vitest";
import { formatDelegationMentionLink } from "@codexhost/shared-contracts/mentions";
import {
  applyWorktreeBlock,
  applyWorktreeLaunchResult,
  applyWorktreePreviewSuccess,
  beginWorktreeLaunch,
  worktreeStatusRequest,
  beginWorktreePreview,
  buildWorktreeDraftTargets,
  buildWorktreePreviewParams,
  canConfirmLaunch,
  canRequestPreview,
  classifyWorktreeRequestError,
  clientOverlapOwnerIds,
  countLocalHarnessMentions,
  createWorktreeFlowState,
  extractLocalHarnessMentionsFromDraft,
  formatWorktreeFileClaims,
  parseWorktreeFileClaims,
  pendingWorktreeTargets,
  previewHasBlockingIssues,
  returnToWorktreeEdit,
  replaceWorktreeTargets,
  sharedTaskFromDraftText,
  shouldOfferSeparateWorktrees,
  suggestWorktreeBranch,
  updateWorktreeTarget,
  validateWorktreeDraft,
  type WorktreeDraftTarget,
  type WorktreeFlowState,
} from "../src/client/delegation-worktrees/delegation-worktrees-model.ts";

const claude = formatDelegationMentionLink({ harnessId: "claude-code", label: "Claude" });
const codex = formatDelegationMentionLink({ harnessId: "codex", label: "Codex" });
const role = formatDelegationMentionLink({ roleSlug: "reviewer", label: "Reviewer" });

const baseTargets = buildWorktreeDraftTargets(
  [
    { harnessId: "claude-code", label: "Claude" },
    { harnessId: "codex", label: "Codex" },
  ],
  "do the work",
);

function previewReadyFor(
  state: WorktreeFlowState,
  remaining: WorktreeDraftTarget,
): WorktreeFlowState {
  return {
    ...state,
    phase: "preview",
    preview: {
      revision: "i".repeat(64),
      base: "j".repeat(40),
      cwd: "/repo",
      dirty: false,
      execution: "unattended-full-access",
      targets: [
        {
          id: remaining.id,
          branch: remaining.branch,
          path: `/wt/${remaining.id}`,
          issues: [],
        },
      ],
    },
    pendingLaunch: undefined,
  };
}

describe("separate worktrees draft extraction", () => {
  it("keeps # insert text-only and only reads local Harness carriers", () => {
    const text = `Please split work ${claude} and ${codex} with ${role}`;
    const mentions = extractLocalHarnessMentionsFromDraft(text);
    expect(mentions.map((row) => row.harnessId)).toEqual(["claude-code", "codex"]);
    expect(shouldOfferSeparateWorktrees(mentions)).toBe(true);
    expect(countLocalHarnessMentions(mentions)).toBe(2);
  });

  it("does not offer the action for a single local Harness or Role-only draft", () => {
    expect(
      shouldOfferSeparateWorktrees(extractLocalHarnessMentionsFromDraft(`only ${claude}`)),
    ).toBe(false);
    expect(shouldOfferSeparateWorktrees(extractLocalHarnessMentionsFromDraft(`only ${role}`))).toBe(
      false,
    );
  });

  it("prefers chip refs and builds editable tasks, branches, and file claims", () => {
    expect(sharedTaskFromDraftText([claude, codex].join(" "))).toBe("");
    expect(sharedTaskFromDraftText(claude + " " + codex + " Check\n  details")).toBe(
      "Check\n  details",
    );
    const mentions = extractLocalHarnessMentionsFromDraft("shared task body", [
      { ref: claude, label: "Claude" },
      { ref: codex, label: "Codex" },
    ]);
    const targets = buildWorktreeDraftTargets(mentions, "shared task body");
    expect(targets).toHaveLength(2);
    expect(targets[0]?.task).toBe("shared task body");
    expect(targets[0]?.branch.startsWith("codexhost/")).toBe(true);
    expect(suggestWorktreeBranch("claude-code", "Claude Code", 0)).toBe("codexhost/claude-code");
    const files = ["src/a", "src/b, v2.ts"];
    expect(parseWorktreeFileClaims(formatWorktreeFileClaims(files))).toEqual(files);
    expect(parseWorktreeFileClaims("src/a\r\nsrc/b, v2.ts\r\nsrc/a")).toEqual(files);
  });
});

describe("separate worktrees preview and launch model", () => {
  it("blocks preview when tasks, branches, or file claims overlap", () => {
    let state = createWorktreeFlowState("thread-1", baseTargets);
    expect(canRequestPreview(state)).toBe(true);

    state = updateWorktreeTarget(state, baseTargets[0]!.id, { task: "" });
    expect(validateWorktreeDraft(state).reasons).toContain("task");
    expect(canRequestPreview(state)).toBe(false);

    state = replaceWorktreeTargets(
      state,
      baseTargets.map((row, index) => ({
        ...row,
        files: index === 0 ? ["src/api"] : ["src/api/routes"],
      })),
    );
    expect([...clientOverlapOwnerIds(state.targets)].sort()).toEqual(
      [baseTargets[0]!.id, baseTargets[1]!.id].sort(),
    );
    expect(validateWorktreeDraft(state).reasons).toContain("overlap");

    state = updateWorktreeTarget(state, baseTargets[1]!.id, {
      files: parseWorktreeFileClaims("src/api,legacy/routes"),
    });
    expect(validateWorktreeDraft(state).overlapIds.size).toBe(0);
    state = updateWorktreeTarget(state, baseTargets[0]!.id, { files: ["src/api,legacy"] });
    expect(validateWorktreeDraft(state).reasons).toContain("overlap");
  });

  it("requires server preview before confirm and rejects stale or unknown outcomes", () => {
    let state = createWorktreeFlowState("thread-1", baseTargets);
    expect(canConfirmLaunch(state)).toBe(false);
    expect(buildWorktreePreviewParams(state)?.targets).toHaveLength(2);

    state = beginWorktreePreview(state);
    expect(state.phase).toBe("previewing");
    state = applyWorktreePreviewSuccess(state, {
      revision: "a".repeat(64),
      base: "b".repeat(40),
      cwd: "D:/repo",
      dirty: true,
      execution: "unattended-full-access",
      targets: [
        {
          id: baseTargets[0]!.id,
          branch: baseTargets[0]!.branch,
          path: "D:/worktrees/claude",
          issues: [],
        },
        {
          id: baseTargets[1]!.id,
          branch: baseTargets[1]!.branch,
          path: "D:/worktrees/codex",
          issues: [],
        },
      ],
    });
    expect(state.preview?.dirty).toBe(true);
    expect(canConfirmLaunch(state)).toBe(true);

    const started = beginWorktreeLaunch(state, "11111111-1111-4111-8111-111111111111");
    expect(started?.params.requestId).toBe("11111111-1111-4111-8111-111111111111");
    expect(started?.params.revision).toBe("a".repeat(64));
    expect(started?.params.acknowledgedExecution).toBe("unattended-full-access");
    state = started!.state;

    for (const message of [
      "Separate worktrees are unavailable in safe mode.",
      "Separate worktrees require the authenticated local owner.",
    ]) {
      const error = Object.assign(new Error(message), { code: -32000, status: 403 });
      const refused = applyWorktreeBlock(state, classifyWorktreeRequestError(error));
      expect(refused.block?.message).toBe(message);
      expect(refused.launchRows).toHaveLength(0);
      expect(canRequestPreview(refused)).toBe(true);
      expect(canConfirmLaunch(refused)).toBe(false);
    }
    const lost = applyWorktreeBlock(state, { kind: "offline", message: "timeout" });
    expect(lost.block?.kind).toBe("unknown");
    expect(worktreeStatusRequest(lost)).toEqual({ ...started!.params, lookupOnly: true });
    expect(worktreeStatusRequest(state)).toBeUndefined();
    expect(lost.launchRows.map((row) => row.path)).toEqual([
      "D:/worktrees/claude",
      "D:/worktrees/codex",
    ]);
    expect(canRequestPreview(returnToWorktreeEdit(lost))).toBe(false);
    expect(worktreeStatusRequest(lost, true)).toBeUndefined();
    const missing = applyWorktreeLaunchResult({ ...lost, phase: "launching" }, { status: "stale" });
    expect(canRequestPreview(missing)).toBe(false);
    expect(worktreeStatusRequest(missing, true)).toEqual({
      ...started!.params,
      retireIfMissing: true,
    });
    const closed = applyWorktreeLaunchResult(
      { ...missing, phase: "launching" },
      { status: "retired" },
    );
    expect(closed.phase).toBe("edit");
    expect(closed.pendingLaunch).toBeUndefined();
    expect(canRequestPreview(closed)).toBe(true);
    expect(canConfirmLaunch(closed)).toBe(false);
    state = applyWorktreeLaunchResult(state, { status: "stale" });
    expect(state.phase).toBe("blocked");
    expect(state.block?.kind).toBe("stale");
    expect(state.preview).toBeUndefined();
  });

  it("never replays completed targets and keeps retained paths visible", () => {
    let state = createWorktreeFlowState("thread-1", baseTargets);
    state = beginWorktreePreview(state);
    state = applyWorktreePreviewSuccess(state, {
      revision: "c".repeat(64),
      base: "d".repeat(40),
      cwd: "/repo",
      dirty: false,
      execution: "unattended-full-access",
      targets: baseTargets.map((row) => ({
        id: row.id,
        branch: row.branch,
        path: `/wt/${row.id}`,
        issues: [],
      })),
    });
    state = beginWorktreeLaunch(state, "22222222-2222-4222-8222-222222222222")!.state;
    state = applyWorktreeLaunchResult(state, {
      status: "result",
      targets: [
        {
          status: "started",
          id: baseTargets[0]!.id,
          branch: baseTargets[0]!.branch,
          path: `/wt/${baseTargets[0]!.id}`,
          threadId: "child-1" as never,
        },
        {
          status: "failed",
          id: baseTargets[1]!.id,
          branch: baseTargets[1]!.branch,
          path: `/wt/${baseTargets[1]!.id}`,
          retained: true,
          message: "drive missing",
        },
      ],
    });
    expect(state.completedIds.has(baseTargets[0]!.id)).toBe(true);
    expect(pendingWorktreeTargets(state).map((row) => row.id)).toEqual([baseTargets[1]!.id]);
    expect(state.launchRows.find((row) => row.id === baseTargets[1]!.id)?.retained).toBe(true);

    const claimed = {
      ...state,
      targets: state.targets.map((row, i) => ({ ...row, files: [i === 0 ? "src" : "tests"] })),
    };
    const conflict = updateWorktreeTarget(returnToWorktreeEdit(claimed), baseTargets[1]!.id, {
      files: ["src/retry.ts"],
    });
    expect(validateWorktreeDraft(conflict).reasons).toContain("overlap");
    expect(buildWorktreePreviewParams(conflict)).toBeUndefined();
    expect(buildWorktreePreviewParams(claimed)?.targets.map((row) => row.id)).toEqual([
      baseTargets[1]!.id,
    ]);
    const retry = previewReadyFor(state, baseTargets[1]!);
    expect(canConfirmLaunch(retry)).toBe(true);
    const second = beginWorktreeLaunch(retry, "33333333-3333-4333-8333-333333333333");
    expect(second?.params.targets.map((row) => row.id)).toEqual([baseTargets[1]!.id]);
  });

  it("blocks launch when preview reports issues or classify maps offline/safe-mode", () => {
    const preview = {
      revision: "e".repeat(64),
      base: "f".repeat(40),
      cwd: "/repo",
      dirty: false,
      execution: "unattended-full-access" as const,
      targets: [
        {
          id: baseTargets[0]!.id,
          branch: "x",
          path: "/a",
          issues: ["overlap" as const],
        },
        {
          id: baseTargets[1]!.id,
          branch: "y",
          path: "/b",
          issues: [],
        },
      ],
    };
    expect(previewHasBlockingIssues(preview, new Set())).toBe(true);
    expect(classifyWorktreeRequestError({ code: "timeout", message: "x" }).kind).toBe("offline");
    expect(classifyWorktreeRequestError({ code: "safe-mode", message: "x" }).kind).toBe(
      "safe-mode",
    );
    expect(classifyWorktreeRequestError({ code: "unsupported", message: "x" }).kind).toBe(
      "unsupported",
    );

    let state = createWorktreeFlowState("thread-1", baseTargets);
    state = beginWorktreePreview(state);
    state = applyWorktreeBlock(
      state,
      classifyWorktreeRequestError({ code: "offline", message: "down" }),
    );
    expect(state.phase).toBe("blocked");
    expect(canConfirmLaunch(state)).toBe(false);
  });

  it("treats unknown launch rows as a hard block without replay", () => {
    let state = createWorktreeFlowState("thread-1", baseTargets);
    state = beginWorktreePreview(state);
    state = applyWorktreePreviewSuccess(state, {
      revision: "g".repeat(64),
      base: "h".repeat(40),
      cwd: "/repo",
      dirty: false,
      execution: "unattended-full-access",
      targets: baseTargets.map((row) => ({
        id: row.id,
        branch: row.branch,
        path: `/wt/${row.id}`,
        issues: [],
      })),
    });
    state = beginWorktreeLaunch(state, "44444444-4444-4444-8444-444444444444")!.state;
    state = applyWorktreeLaunchResult(state, {
      status: "result",
      targets: [
        {
          status: "started",
          id: baseTargets[0]!.id,
          branch: baseTargets[0]!.branch,
          path: `/wt/${baseTargets[0]!.id}`,
          threadId: "child-2" as never,
        },
        {
          status: "unknown",
          id: baseTargets[1]!.id,
          branch: baseTargets[1]!.branch,
          path: `/wt/${baseTargets[1]!.id}`,
          retained: true,
          message: "lost response",
        },
      ],
    });
    expect(state.block?.kind).toBe("unknown");
    expect(canRequestPreview(returnToWorktreeEdit(state))).toBe(false);
    expect(state.completedIds.has(baseTargets[0]!.id)).toBe(true);
    expect(state.preview).toBeUndefined();
    const recovered = applyWorktreeLaunchResult(
      { ...state, phase: "launching" },
      {
        status: "result",
        targets: baseTargets.map((row, index) => ({
          status: "started",
          id: row.id,
          branch: row.branch,
          path: `/wt/${row.id}`,
          threadId: `child-${index + 2}` as never,
        })),
      },
    );
    expect(recovered.launchRows.map((row) => row.threadId)).toEqual(["child-2", "child-3"]);
    expect(worktreeStatusRequest(recovered)).toBeUndefined();
  });
});
