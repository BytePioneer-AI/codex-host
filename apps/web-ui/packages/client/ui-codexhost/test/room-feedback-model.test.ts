import { describe, expect, it } from "vitest";
import { hostThreadIdSchema } from "@codexhost/shared-contracts";
import type { RoomFeedbackResult, WebGitDiffResult } from "@codexhost/shared-contracts";
import {
  applyRoomFeedbackPreviewResult,
  applyRoomFeedbackRequestFailure,
  applyRoomFeedbackSendResult,
  beginRoomFeedbackPreview,
  beginRoomFeedbackSend,
  buildRoomFeedbackPreviewParams,
  buildRoomFeedbackSendParams,
  canConfirmRoomFeedbackSend,
  canDraftRoomFeedback,
  classifyRoomFeedbackFailure,
  createRoomFeedbackFlowState,
  deriveRoomFeedbackPreviewView,
  finishRoomFeedbackSend,
  isRoomFeedbackEligibleDiff,
  normalizeHeadSha,
  resolveRoomFeedbackIdentity,
  roomFeedbackIdentityKey,
  roomFeedbackRequiresReselection,
  roomFeedbackSelectionKey,
  shouldAutoResubmitRoomFeedback,
  shouldClearRoomFeedback,
  type RoomFeedbackReceipt,
} from "../src/client/git/room-feedback-model.ts";

const headSha = "a".repeat(40);
const previewId = "11111111-1111-4111-8111-111111111111";
const roomId = "22222222-2222-4222-8222-222222222222";
const taskId = "33333333-3333-4333-8333-333333333333";
const patch = "diff --git a/src/app.ts b/src/app.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n";

function diff(partial: Partial<WebGitDiffResult> = {}): WebGitDiffResult {
  return {
    path: "src/app.ts",
    status: "modified",
    scope: "unstaged",
    binary: false,
    tooLarge: false,
    totalLines: 4,
    additions: 1,
    deletions: 1,
    patch,
    oldContent: "old\n",
    newContent: "new\n",
    ...partial,
  };
}

const source = {
  diff: diff(),
  repoRoot: "C:/repo",
  branch: "main",
  headSha,
};

const identity = resolveRoomFeedbackIdentity(source)!;

describe("room feedback eligibility", () => {
  it("requires file line numbers even when a patch contains a valid hunk", () => {
    const offsetPatch = "@@ -80 +80 @@\n-old\n+new\n";
    const fallback = diff({ patch: offsetPatch, oldContent: undefined, newContent: undefined });
    expect(resolveRoomFeedbackIdentity({ ...source, diff: fallback })).toBeUndefined();
    const added = diff({ status: "added", oldContent: undefined });
    const deleted = diff({ status: "deleted", newContent: undefined });
    expect(isRoomFeedbackEligibleDiff({ ...source, diff: added })).toBe(true);
    expect(isRoomFeedbackEligibleDiff({ ...source, diff: deleted })).toBe(true);
  });

  it("offers draft only for staged, unstaged, or head tracked text diffs", () => {
    expect(isRoomFeedbackEligibleDiff(source)).toBe(true);
    expect(isRoomFeedbackEligibleDiff({ ...source, diff: diff({ scope: "staged" }) })).toBe(true);
    expect(isRoomFeedbackEligibleDiff({ ...source, diff: diff({ scope: "head" }) })).toBe(true);
    expect(isRoomFeedbackEligibleDiff({ ...source, diff: diff({ scope: "commit" }) })).toBe(false);
    expect(isRoomFeedbackEligibleDiff({ ...source, diff: diff({ status: "untracked" }) })).toBe(
      false,
    );
    expect(isRoomFeedbackEligibleDiff({ ...source, diff: diff({ binary: true }) })).toBe(false);
    expect(isRoomFeedbackEligibleDiff({ ...source, diff: diff({ tooLarge: true }) })).toBe(false);
    expect(isRoomFeedbackEligibleDiff({ ...source, diff: diff({ patch: "" }) })).toBe(false);
    expect(isRoomFeedbackEligibleDiff({ ...source, headSha: "abc" })).toBe(false);
    expect(isRoomFeedbackEligibleDiff({ ...source, repoRoot: "" })).toBe(false);
    expect(isRoomFeedbackEligibleDiff({ ...source, branch: "", detached: false })).toBe(false);
    expect(isRoomFeedbackEligibleDiff({ ...source, branch: "", detached: true, headSha })).toBe(
      false,
    );
    expect(isRoomFeedbackEligibleDiff({ ...source, branch: "HEAD" })).toBe(false);
  });

  it("normalizes HEAD to lowercase hex and keeps the actual diff patch", () => {
    expect(normalizeHeadSha(headSha.toUpperCase())).toBe(headSha);
    const params = buildRoomFeedbackPreviewParams({
      identity,
      side: "old",
      lineStart: 4,
      lineEnd: 6,
      note: "  keep the null check  ",
    });
    expect(params).toEqual({
      action: "preview",
      selection: {
        repoRoot: "C:/repo",
        branch: "main",
        headSha,
        scope: "unstaged",
        path: "src/app.ts",
        patch,
        side: "old",
        lineStart: 4,
        lineEnd: 6,
        note: "keep the null check",
      },
    });
    expect(buildRoomFeedbackSendParams(previewId)).toEqual({
      action: "send",
      previewId,
    });
    expect(
      canDraftRoomFeedback({
        identity,
        lineStart: 1,
        lineEnd: 100,
        note: "ok",
        phase: "idle",
        unsupported: false,
      }),
    ).toBe(true);
    expect(
      canDraftRoomFeedback({
        identity,
        lineStart: 1,
        lineEnd: 101,
        note: "too long",
        phase: "idle",
        unsupported: false,
      }),
    ).toBe(false);
  });
});

describe("room feedback preview and send flow", () => {
  const previewResult: Extract<RoomFeedbackResult, { status: "preview" }> = {
    status: "preview",
    previewId,
    roomId,
    roomTitle: "Wave 2",
    taskId,
    deliverable: "Ship the patch",
    owner: "Ada",
    threadId: hostThreadIdSchema.parse("thread-ada"),
    branch: "main",
    path: "src/app.ts",
    lineStart: 4,
    lineEnd: 6,
    message: "Please keep the null check.",
  };

  it("shows owner, thread, task, message, and range from the host preview", () => {
    const view = deriveRoomFeedbackPreviewView(previewResult);
    expect(view.owner).toBe("Ada");
    expect(view.threadId).toBe("thread-ada");
    expect(view.deliverable).toBe("Ship the patch");
    expect(view.message).toBe("Please keep the null check.");
    expect(view.rangeLabel).toBe("L4–L6");
    expect(view.path).toBe("src/app.ts");
  });

  it.each([
    ["sent", "replacement", "replacement"],
    ["unknown", "replacement", "replacement"],
    ["timeout", "replacement", "replacement"],
    ["sent", "original", "closed"],
    ["unknown", "original", "blocked"],
  ] as const)(
    "reports %s to the workbench with the %s draft active",
    async (outcome, activeDraft, expected) => {
      const previewing = beginRoomFeedbackPreview(createRoomFeedbackFlowState(), {
        identityKey: roomFeedbackIdentityKey(identity),
        selectionKey: "original",
      });
      const sending = beginRoomFeedbackSend(
        applyRoomFeedbackPreviewResult(previewing, previewResult),
      );
      const receipts: RoomFeedbackReceipt[] = [];
      const request = Promise.withResolvers<RoomFeedbackResult>();
      let draft = "original";
      const completion = finishRoomFeedbackSend(sending, request.promise, {
        onReceipt: (receipt) => receipts.push(receipt),
        isCurrent: () => draft === "original",
        onSent: () => {
          draft = "closed";
        },
        onBlocked: () => {
          draft = "blocked";
        },
      });
      draft = activeDraft;
      if (outcome === "timeout") request.reject(new Error("timeout"));
      else if (outcome === "unknown") request.resolve({ status: "unknown" });
      else request.resolve({ status: "sent", threadId: previewResult.threadId, turnId: "turn-1" });
      await completion;
      expect(draft).toBe(expected);
      expect(receipts).toEqual([
        {
          status: outcome === "sent" ? "sent" : "unknown",
          owner: "Ada",
          path: "src/app.ts",
          rangeLabel: "L4–L6",
        },
      ]);
    },
  );

  it("sends once, ignores duplicates, and never auto-resubmits a lost acknowledgment", () => {
    const identityKey = roomFeedbackIdentityKey(identity);
    const selectionKey = roomFeedbackSelectionKey({
      identityKey,
      side: "new",
      lineStart: 4,
      lineEnd: 6,
      note: "keep the null check",
    });
    let state = beginRoomFeedbackPreview(createRoomFeedbackFlowState(), {
      identityKey,
      selectionKey,
    });
    state = applyRoomFeedbackPreviewResult(state, previewResult);
    expect(canConfirmRoomFeedbackSend(state)).toBe(true);
    state = beginRoomFeedbackSend(state);
    expect(canConfirmRoomFeedbackSend(state)).toBe(false);
    expect(beginRoomFeedbackSend(state)).toEqual(state);
    const lost = applyRoomFeedbackRequestFailure(state, new Error("network"), "send");
    expect(lost.phase).toBe("blocked");
    expect(lost.block).toBe("unknown");
    expect(lost.preview).toBeUndefined();
    expect(canConfirmRoomFeedbackSend(lost)).toBe(false);
    expect(shouldAutoResubmitRoomFeedback(lost)).toBe(false);
    expect(roomFeedbackRequiresReselection(lost)).toBe(true);
    expect(beginRoomFeedbackSend(lost).phase).toBe("blocked");
  });

  it("requires reselection for stale or ambiguous drafts and clears when the diff changes", () => {
    const identityKey = roomFeedbackIdentityKey(identity);
    const selectionKey = roomFeedbackSelectionKey({
      identityKey,
      side: "new",
      lineStart: 4,
      lineEnd: 4,
      note: "fix",
    });
    let state = beginRoomFeedbackPreview(createRoomFeedbackFlowState(), {
      identityKey,
      selectionKey,
    });
    state = applyRoomFeedbackPreviewResult(state, { status: "stale" });
    expect(state.phase).toBe("blocked");
    expect(roomFeedbackRequiresReselection(state)).toBe(true);
    expect(canConfirmRoomFeedbackSend(state)).toBe(false);

    state = beginRoomFeedbackPreview(createRoomFeedbackFlowState(), {
      identityKey,
      selectionKey,
    });
    state = applyRoomFeedbackPreviewResult(state, previewResult);
    const nextPatchKey = roomFeedbackIdentityKey({ ...identity, patch: `${patch}+` });
    expect(shouldClearRoomFeedback(state, { identityKey: nextPatchKey, selectionKey })).toBe(true);
    expect(
      shouldClearRoomFeedback(state, {
        identityKey,
        selectionKey: roomFeedbackSelectionKey({
          identityKey,
          side: "old",
          lineStart: 4,
          lineEnd: 4,
          note: "fix",
        }),
      }),
    ).toBe(true);
  });

  it("treats a missing Host method as unsupported so quoting can remain", () => {
    expect(classifyRoomFeedbackFailure({ code: -32601, message: "Not found" })).toBe("unsupported");
    expect(classifyRoomFeedbackFailure({ code: 404, message: "HTTP 404" })).toBe("unsupported");
    const identityKey = roomFeedbackIdentityKey(identity);
    const selectionKey = roomFeedbackSelectionKey({
      identityKey,
      side: "new",
      lineStart: 1,
      lineEnd: 1,
      note: "fix",
    });
    const previewing = beginRoomFeedbackPreview(createRoomFeedbackFlowState(), {
      identityKey,
      selectionKey,
    });
    const failed = applyRoomFeedbackRequestFailure(
      previewing,
      { code: -32601, message: "unknown method" },
      "preview",
    );
    expect(failed.phase).toBe("idle");
    expect(failed.block).toBe("unsupported");
    expect(
      canDraftRoomFeedback({
        identity,
        lineStart: 1,
        lineEnd: 1,
        note: "fix",
        phase: "idle",
        unsupported: true,
      }),
    ).toBe(false);
  });

  it("records a confirmed send without allowing a second confirmation of the same preview", () => {
    const identityKey = roomFeedbackIdentityKey(identity);
    const selectionKey = roomFeedbackSelectionKey({
      identityKey,
      side: "new",
      lineStart: 4,
      lineEnd: 6,
      note: "keep the null check",
    });
    let state = beginRoomFeedbackPreview(createRoomFeedbackFlowState(), {
      identityKey,
      selectionKey,
    });
    state = applyRoomFeedbackPreviewResult(state, previewResult);
    state = beginRoomFeedbackSend(state);
    state = applyRoomFeedbackSendResult(state, {
      status: "sent",
      threadId: hostThreadIdSchema.parse("thread-ada"),
      turnId: "turn-1",
    });
    expect(state.phase).toBe("sent");
    expect(state.sentPreviewId).toBe(previewId);
    expect(canConfirmRoomFeedbackSend(state)).toBe(false);
    expect(beginRoomFeedbackSend(state).phase).toBe("sent");
  });
});
