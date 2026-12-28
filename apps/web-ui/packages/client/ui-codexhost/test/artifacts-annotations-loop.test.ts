// @vitest-environment jsdom
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArtifactCommentRecord } from "@codexhost/shared-contracts/artifacts";
import { ArtifactCommentsDrawer } from "../src/client/artifacts/annotations/ArtifactCommentsDrawer.tsx";
import { artifactsStore, type ArtifactAskTarget } from "../src/client/artifacts/artifacts-store.ts";
import type { ArtifactsLocaleKey, ArtifactsTranslate } from "../src/client/artifacts/locales.ts";
import zhLocale from "../src/client/artifacts/locales/zh.json";
import {
  ArtifactAskAgentPill,
  canSubmitAskAgentPill,
} from "../src/client/artifacts/viewer/ArtifactAskAgentPill.tsx";
import {
  applyDocumentAnnotationHighlights,
  buildDocumentAnnotationIndexMap,
  scrollToDocumentAnnotationHighlight,
} from "../src/client/artifacts/viewer/document-annotation-highlights.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ARTIFACT_ID = "art_01JXYZ1234567890ABCDEFGHJK";

const t: ArtifactsTranslate = (
  key: ArtifactsLocaleKey,
  params?: Record<string, string | number>,
) => {
  let template: string = zhLocale[key] ?? key;
  if (params !== undefined) {
    for (const [paramKey, value] of Object.entries(params)) {
      template = template.replaceAll(`{${paramKey}}`, String(value));
    }
  }
  return template;
};

function makeComment(
  overrides: Partial<ArtifactCommentRecord> & { readonly id: string },
): ArtifactCommentRecord {
  return {
    artifactId: ARTIFACT_ID,
    anchorVersion: 1,
    anchor: {
      kind: "document_text",
      filePath: "document.md",
      quote: "水与电解质：准备 1.5L–2L 饮",
    },
    anchorStatus: "active",
    body: "建议夏季提高到 2.5L",
    status: "draft",
    targetScope: null,
    sentAt: null,
    resolvedAt: null,
    resolvedBy: null,
    replies: [],
    createdAt: "2026-12-28T10:00:00.000Z",
    updatedAt: "2026-12-28T10:00:00.000Z",
    ...overrides,
  };
}

const activeRoots: Array<{ readonly root: Root; readonly host: HTMLElement }> = [];

function mount(node: ReturnType<typeof createElement>): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(node);
  });
  activeRoots.push({ root, host });
  return host;
}

afterEach(() => {
  while (activeRoots.length > 0) {
    const entry = activeRoots.pop()!;
    act(() => {
      entry.root.unmount();
    });
    entry.host.remove();
  }
  document.body.innerHTML = "";
  artifactsStore.reset();
  vi.restoreAllMocks();
});

describe("document-annotation-highlights", () => {
  it("wraps cross-node selections with <mark> and numbered pills, skips code blocks/stale/resolved, and cleans up cleanly", () => {
    const container = document.createElement("div");
    container.innerHTML = [
      "<p><strong>饮水与电解质</strong>：准备 1.5L–2L 饮用水</p>",
      "<pre><code>饮水与电解质：准备 1.5L–2L 饮用水</code></pre>",
      "<table><tbody><tr><td>应急电源</td><td><code>10000mAh</code></td></tr></tbody></table>",
    ].join("");
    document.body.appendChild(container);

    const comments: ArtifactCommentRecord[] = [
      makeComment({
        id: "cmt_01",
        anchor: {
          kind: "document_text",
          filePath: "document.md",
          quote: "水与电解质：准备 1.5L–2L 饮",
        },
      }),
      makeComment({
        id: "cmt_stale",
        anchorStatus: "stale",
        anchor: { kind: "document_text", filePath: "document.md", quote: "饮用水" },
      }),
      makeComment({
        id: "cmt_resolved",
        status: "resolved",
        anchor: { kind: "document_text", filePath: "document.md", quote: "应急电源" },
      }),
      makeComment({ id: "cmt_general", anchor: { kind: "general" } }),
      makeComment({
        id: "cmt_02",
        status: "sent",
        anchor: { kind: "document_text", filePath: "document.md", quote: "应急电源\t10000mAh" },
      }),
    ];

    const indexMap = buildDocumentAnnotationIndexMap(comments);
    expect([...indexMap.entries()]).toEqual([
      ["cmt_01", 1],
      ["cmt_02", 2],
    ]);

    const selectedIds: string[] = [];
    const cleanup = applyDocumentAnnotationHighlights(container, comments, {
      selectedCommentId: "cmt_02",
      onSelectComment: (id) => selectedIds.push(id),
    });

    const marks1 = container.querySelectorAll('[data-artifact-comment-highlight="cmt_01"]');
    expect(marks1.length).toBe(2);
    expect(marks1[0]?.textContent).toBe("水与电解质");
    expect(marks1[1]?.textContent).toBe("：准备 1.5L–2L 饮");
    expect(marks1[0]?.getAttribute("data-artifact-highlight-index")).toBe("1");

    // Pre/code block must remain untouched
    expect(container.querySelector("pre mark")).toBeNull();

    // Table cell normalized match gets index #2 and selected state
    const marks2 = container.querySelectorAll('[data-artifact-comment-highlight="cmt_02"]');
    expect(marks2.length).toBe(2);
    expect(marks2[0]?.getAttribute("data-selected")).toBe("true");
    expect(marks2[0]?.getAttribute("data-artifact-highlight-index")).toBe("2");

    // Numbered badges exist and trigger onSelectComment
    const badge1 = container.querySelector<HTMLButtonElement>(
      '[data-artifact-comment-badge="cmt_01"]',
    );
    const badge2 = container.querySelector<HTMLButtonElement>(
      '[data-artifact-comment-badge="cmt_02"]',
    );
    expect(badge1?.textContent).toBe("1");
    expect(badge2?.textContent).toBe("2");
    expect(badge2?.getAttribute("data-selected")).toBe("true");

    badge1?.click();
    (marks2[0] as HTMLElement).click();
    expect(selectedIds).toEqual(["cmt_01", "cmt_02"]);

    // scrollToDocumentAnnotationHighlight finds active highlight
    const scrollSpy = vi.fn();
    (marks1[0] as HTMLElement).scrollIntoView = scrollSpy;
    expect(scrollToDocumentAnnotationHighlight(container, "cmt_01")).toBe(true);
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollToDocumentAnnotationHighlight(container, "cmt_missing")).toBe(false);

    // Cleanup restores original DOM with zero leftover marks/badges and normalized text nodes
    cleanup();
    cleanup(); // idempotent
    expect(container.querySelectorAll("mark")).toHaveLength(0);
    expect(container.querySelectorAll("[data-artifact-comment-badge]")).toHaveLength(0);
    expect(container.querySelector("strong")?.childNodes).toHaveLength(1);
    expect(container.querySelector("strong")?.textContent).toBe("饮水与电解质");
    expect(container.querySelector("p")?.textContent).toBe("饮水与电解质：准备 1.5L–2L 饮用水");
  });
});

describe("ArtifactCommentsDrawer batch send & numbering loop", () => {
  it("renders numbered badges, locates comment on card click, sends drafts to chosen target, and shows resolved replies", async () => {
    const disposeThread = artifactsStore.setHasCurrentThreadResolver(() => true);
    const disposeLibrary = artifactsStore.setIsLibraryActiveResolver(() => false);

    const onSelectComment = vi.fn();
    const onSendDrafts = vi.fn(async (_target: ArtifactAskTarget) => {});

    const comments: ArtifactCommentRecord[] = [
      makeComment({ id: "cmt_draft_1", body: "补充电解质品牌" }),
      makeComment({
        id: "cmt_draft_2",
        anchor: { kind: "document_text", filePath: "document.md", quote: "应急电源" },
        body: "标明最低容量",
      }),
      makeComment({
        id: "cmt_resolved_1",
        status: "resolved",
        resolvedAt: "2026-12-28T10:30:00.000Z",
        body: "已修正容量说明",
        replies: [
          {
            id: "cmr_01",
            authorKind: "agent",
            authorId: "thr_origin",
            body: "已更新到 v2，将容量改为 2.5L。",
            createdAt: "2026-12-28T10:29:00.000Z",
          },
        ],
      }),
    ];

    try {
      const host = mount(
        createElement(ArtifactCommentsDrawer, {
          comments,
          loading: false,
          isDeleted: false,
          selectedCommentId: "cmt_draft_1",
          surface: "rail",
          originThreadId: "thr_origin",
          onSendDrafts,
          onSelectComment,
          onCreateGeneral: vi.fn(async () => {}),
          onUpdateDraft: vi.fn(async () => {}),
          onDeleteDraft: vi.fn(async () => {}),
          onReply: vi.fn(async () => {}),
          onToggleResolve: vi.fn(async () => {}),
          onClose: vi.fn(),
          t,
        }),
      );

      // Numbered index badges match active document_text comments (#1, #2)
      const indexBadges = [...host.querySelectorAll("[data-artifact-comment-index]")].map(
        (el) => el.textContent,
      );
      expect(indexBadges).toEqual(["#1", "#2"]);

      // Clicking card body invokes onSelectComment
      const card2 = host.querySelector<HTMLElement>('[data-artifact-comment="cmt_draft_2"]');
      act(() => {
        card2?.click();
      });
      expect(onSelectComment).toHaveBeenCalledWith("cmt_draft_2");

      // Send bar shows all 3 targets and send button with draft count
      const sendBtn = host.querySelector<HTMLButtonElement>("[data-artifact-comments-send-btn]");
      expect(sendBtn?.textContent).toContain("发送 2 条批注");

      const originTargetBtn = host.querySelector<HTMLButtonElement>(
        '[data-artifact-comments-target="origin"]',
      );
      act(() => {
        originTargetBtn?.click();
      });
      expect(originTargetBtn?.getAttribute("aria-checked")).toBe("true");

      await act(async () => {
        sendBtn?.click();
      });
      expect(onSendDrafts).toHaveBeenCalledTimes(1);
      expect(onSendDrafts).toHaveBeenCalledWith("origin");

      // Resolved card renders agent reply and resolved tag
      const resolvedCard = host.querySelector<HTMLElement>(
        '[data-artifact-comment="cmt_resolved_1"]',
      );
      expect(resolvedCard?.textContent).toContain("已解决");
      expect(resolvedCard?.textContent).toContain("已更新到 v2，将容量改为 2.5L。");
    } finally {
      disposeThread();
      disposeLibrary();
    }
  });
});

describe("ArtifactAskAgentPill pending drafts integration", () => {
  it("computes submit eligibility correctly with and without pending drafts", () => {
    expect(
      canSubmitAskAgentPill({
        draft: "",
        submitting: false,
        pendingDraftCount: 0,
        hasSendPendingDraftsHandler: true,
      }),
    ).toBe(false);
    expect(
      canSubmitAskAgentPill({
        draft: "   ",
        submitting: false,
        pendingDraftCount: 2,
        hasSendPendingDraftsHandler: true,
      }),
    ).toBe(true);
    expect(
      canSubmitAskAgentPill({
        draft: "",
        submitting: false,
        pendingDraftCount: 2,
        hasSendPendingDraftsHandler: false,
      }),
    ).toBe(false);
    expect(
      canSubmitAskAgentPill({
        draft: "check this",
        submitting: true,
        pendingDraftCount: 2,
        hasSendPendingDraftsHandler: true,
      }),
    ).toBe(false);
  });

  it("displays pending count badge, attached hint bar, and allows sending drafts with empty prompt", async () => {
    const disposeThread = artifactsStore.setHasCurrentThreadResolver(() => true);
    const disposeLibrary = artifactsStore.setIsLibraryActiveResolver(() => false);
    const onNotify = vi.fn();
    const onSendPendingDrafts = vi.fn(async () => true);

    try {
      const host = mount(
        createElement(ArtifactAskAgentPill, {
          artifactId: ARTIFACT_ID,
          title: "徒步清单",
          version: 1,
          variant: "floating",
          pendingDraftCount: 3,
          onSendPendingDrafts,
          onNotify,
          t,
        }),
      );

      const badge = host.querySelector<HTMLElement>("[data-artifact-ask-pending-count]");
      expect(badge?.textContent).toBe("3");

      // Open popover
      const trigger = host.querySelector<HTMLButtonElement>("[data-artifact-ask-agent-trigger]");
      act(() => {
        trigger?.click();
      });

      const popover = document.body.querySelector<HTMLElement>("[data-artifact-ask-agent-popover]");
      expect(popover).not.toBeNull();
      expect(popover?.querySelector("[data-artifact-ask-attached-hint]")?.textContent).toContain(
        "已附带 3 条待发批注",
      );

      // Send button is enabled even though the text input is empty
      const sendBtn = popover?.querySelector<HTMLButtonElement>(
        `button[aria-label="${zhLocale["viewer.askAgentDirectSend"]}"]`,
      );
      expect(sendBtn).not.toBeNull();
      expect(sendBtn?.disabled).toBe(false);

      await act(async () => {
        sendBtn?.click();
      });

      expect(onSendPendingDrafts).toHaveBeenCalledTimes(1);
      expect(onSendPendingDrafts).toHaveBeenCalledWith("current", "");
      expect(onNotify).toHaveBeenCalledWith("已发送 3 条批注", "success");
      // Popover closes after successful send
      expect(document.body.querySelector("[data-artifact-ask-agent-popover]")).toBeNull();
    } finally {
      disposeThread();
      disposeLibrary();
    }
  });
});
