import type { Context } from "@deepseek-ai/cordis";
import { composeAnnotatedMessage } from "@codexhost/shared-contracts/annotations";
import {
  BROWSER_ANNOTATION_LIMITS,
  MAX_BROWSER_ANNOTATIONS,
  formatBrowserAnnotationsPrompt,
  type BrowserElementAnnotation,
} from "@codexhost/shared-contracts/browser-annotation";
import { describe, expect, it } from "vitest";
import {
  addBrowserAnnotationItem,
  mergeRestoredBrowserAnnotations,
  normalizeBrowserAnnotationNote,
  updateBrowserAnnotationNoteItem,
} from "../src/client/input/browser-annotations.ts";
import { SessionInputShell } from "../src/client/input/facade.ts";
import { restoreQueuedTextAndAnnotations } from "../src/client/queue/edit-queue.ts";

function makeElement(
  overrides: Partial<BrowserElementAnnotation> & { readonly id: string; readonly selector: string },
): BrowserElementAnnotation {
  return {
    url: "https://example.com/dashboard",
    pageTitle: "Dashboard",
    tag: "button",
    domId: null,
    role: "button",
    accessibleName: "Save",
    text: "Save",
    attributes: { type: "button" },
    rect: { x: 10, y: 20, width: 120, height: 36 },
    viewport: { width: 1280, height: 800 },
    ...overrides,
  };
}

function createShell(options?: {
  onSubmit?: (text: string) => Promise<{ kind: "success" | "error"; text?: string }>;
}): SessionInputShell {
  return new SessionInputShell({
    actx: {} as Context,
    defaultSink: async (text) =>
      options?.onSubmit ? await options.onSubmit(text) : { kind: "success" },
    commandAttachments: {
      serialize: async () => [],
      release: () => {},
      unsupportedNotice: (token) => `unsupported ${token}`,
    },
  });
}

describe("browser-annotations pure helpers", () => {
  it("deduplicates by canonical URL + selector, preserving original id and existing note", () => {
    const first = makeElement({
      id: "el-1",
      selector: "#submit",
      url: "https://example.com/a#top",
      note: "Keep aligned",
    });
    const step1 = addBrowserAnnotationItem([], first);
    expect(step1.result).toEqual({ status: "added", id: "el-1" });
    expect(addBrowserAnnotationItem(step1.next, { ...first, selector: "" })).toEqual({
      next: step1.next,
      result: { status: "invalid" },
    });

    const updatedIncoming = makeElement({
      id: "el-2",
      selector: "#submit",
      url: "https://example.com/a#bottom",
      text: "Save changes",
    });
    const step2 = addBrowserAnnotationItem(step1.next, updatedIncoming);
    expect(step2.result).toEqual({ status: "updated", id: "el-1" });
    expect(step2.next).toHaveLength(1);
    expect(step2.next[0]?.id).toBe("el-1");
    expect(step2.next[0]?.text).toBe("Save changes");
    expect(step2.next[0]?.note).toBe("Keep aligned");
  });

  it("enforces MAX_BROWSER_ANNOTATIONS and caps/trims notes", () => {
    let list: readonly BrowserElementAnnotation[] = [];
    for (let i = 0; i < MAX_BROWSER_ANNOTATIONS; i += 1) {
      const step = addBrowserAnnotationItem(
        list,
        makeElement({ id: `el-${i}`, selector: `#btn-${i}` }),
      );
      expect(step.result.status).toBe("added");
      list = step.next;
    }
    const overflow = addBrowserAnnotationItem(
      list,
      makeElement({ id: "el-overflow", selector: "#btn-overflow" }),
    );
    expect(overflow.result).toEqual({ status: "limit" });
    expect(overflow.next).toHaveLength(MAX_BROWSER_ANNOTATIONS);

    const longNote = "x".repeat(BROWSER_ANNOTATION_LIMITS.note + 40);
    expect(normalizeBrowserAnnotationNote(`  ${longNote}  `)?.length).toBe(
      BROWSER_ANNOTATION_LIMITS.note,
    );
    expect(normalizeBrowserAnnotationNote("   ")).toBeUndefined();

    const edited = updateBrowserAnnotationNoteItem(list, "el-0", "  Fix spacing  ");
    expect(edited.updated?.note).toBe("Fix spacing");
    const cleared = updateBrowserAnnotationNoteItem(edited.next, "el-0", "   ");
    expect(cleared.updated?.note).toBeUndefined();
  });

  it("prepends restored items ahead of current ones without duplicates and preserves current draft on overflow", () => {
    const a = makeElement({ id: "a", selector: "#a", note: "Old note" });
    const b = makeElement({ id: "b", selector: "#b" });
    const aNew = makeElement({ id: "a-new", selector: "#a", note: "Fresh note" });
    const c = makeElement({ id: "c", selector: "#c" });
    const merged = mergeRestoredBrowserAnnotations([a, b], [aNew, c]);
    expect(merged.droppedCount).toBe(0);
    expect(merged.annotations.map((item) => item.id)).toEqual(["b", "a-new", "c"]);
    expect(merged.annotations.find((item) => item.id === "a-new")?.note).toBe("Fresh note");

    // When restored + current exceeds MAX_BROWSER_ANNOTATIONS, current items and their notes survive intact.
    const tenRestored = Array.from({ length: MAX_BROWSER_ANNOTATIONS }, (_, i) =>
      makeElement({ id: `restored-${i}`, selector: `#restored-${i}` }),
    );
    const freshCurrent = makeElement({
      id: "fresh-1",
      selector: "#fresh-1",
      note: "Keep my current draft note",
    });
    const overflowMerge = mergeRestoredBrowserAnnotations(tenRestored, [freshCurrent]);
    expect(overflowMerge.annotations).toHaveLength(MAX_BROWSER_ANNOTATIONS);
    expect(overflowMerge.droppedCount).toBe(1);
    expect(overflowMerge.annotations.at(-1)).toEqual(freshCurrent);

    // When current draft is already at capacity, none of the current items are overwritten.
    const tenCurrent = Array.from({ length: MAX_BROWSER_ANNOTATIONS }, (_, i) =>
      makeElement({ id: `cur-${i}`, selector: `#cur-${i}`, note: `Current ${i}` }),
    );
    const fullMerge = mergeRestoredBrowserAnnotations([a, b], tenCurrent);
    expect(fullMerge.annotations).toEqual(tenCurrent);
    expect(fullMerge.droppedCount).toBe(2);
  });
});

describe("SessionInputShell browser annotations integration", () => {
  it("submits element-only drafts, restores on failure, and round-trips queue edits with response annotations", async () => {
    let nextOutcome: { kind: "success" | "error"; text?: string } = {
      kind: "error",
      text: "offline",
    };
    const sent: string[] = [];
    const shell = createShell({
      onSubmit: async (text) => {
        sent.push(text);
        return nextOutcome;
      },
    });
    try {
      const elem = makeElement({ id: "el-1", selector: ".hero-cta", note: "Make primary" });
      expect(shell.addBrowserAnnotation(elem)).toEqual({
        status: "added",
        id: "el-1",
      });
      // Element-only draft is sendable and restores cleanly when send fails.
      shell.submit("queue");
      await Promise.resolve();
      await Promise.resolve();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toBe(formatBrowserAnnotationsPrompt("", [elem]));
      expect(shell.state.getSnapshot().browserAnnotations).toHaveLength(1);
      expect(shell.state.getSnapshot().browserAnnotations[0]?.id).toBe("el-1");

      // Successful send with response annotation + body + browser element.
      nextOutcome = { kind: "success" };
      shell.addResponseAnnotation({ text: "Earlier quote", annotation: "Check" });
      shell.setDraft("Adjust this button");
      shell.submit("queue");
      await Promise.resolve();
      expect(shell.state.getSnapshot().browserAnnotations).toEqual([]);
      const combined = sent.at(-1)!;
      expect(combined).toBe(
        formatBrowserAnnotationsPrompt(
          composeAnnotatedMessage(
            [{ text: "Earlier quote", annotation: "Check" }],
            "Adjust this button",
          ),
          [elem],
        ),
      );

      // Queue edit restores body, response annotations, and browser elements separately.
      restoreQueuedTextAndAnnotations(shell, combined);
      expect(shell.draftSnapshot.text).toBe("Adjust this button");
      expect(shell.state.getSnapshot().responseAnnotations).toHaveLength(1);
      expect(shell.state.getSnapshot().browserAnnotations).toHaveLength(1);
      expect(shell.state.getSnapshot().browserAnnotations[0]?.selector).toBe(".hero-cta");
      expect(shell.state.getSnapshot().browserAnnotations[0]?.note).toBe("Make primary");
    } finally {
      shell.dispose();
    }
  });

  it("preserves newly drafted elements and notes when a full 10-element send fails", async () => {
    let rejectSend!: (value: { kind: "error"; text: string }) => void;
    const shell = createShell({
      onSubmit: () =>
        new Promise<{ kind: "error"; text: string }>((resolve) => {
          rejectSend = resolve;
        }),
    });
    try {
      for (let i = 0; i < MAX_BROWSER_ANNOTATIONS; i += 1) {
        expect(
          shell.addBrowserAnnotation(makeElement({ id: `sent-${i}`, selector: `#sent-${i}` }))
            .status,
        ).toBe("added");
      }
      shell.submit("queue");
      expect(shell.state.getSnapshot().browserAnnotations).toEqual([]);

      // While the 10-element send is in flight, user picks a new element and writes a note.
      const fresh = makeElement({
        id: "new-draft-el",
        selector: "#new-cta",
        note: "Do not drop this note",
      });
      expect(shell.addBrowserAnnotation(fresh).status).toBe("added");

      // The earlier 10-element send fails.
      rejectSend({ kind: "error", text: "network timeout" });
      await Promise.resolve();
      await Promise.resolve();

      const restored = shell.state.getSnapshot().browserAnnotations;
      expect(restored).toHaveLength(MAX_BROWSER_ANNOTATIONS);
      const survived = restored.find((item) => item.selector === "#new-cta");
      expect(survived?.id).toBe("new-draft-el");
      expect(survived?.note).toBe("Do not drop this note");
    } finally {
      shell.dispose();
    }
  });

  it("refuses restoreCancelledDraft atomically when browser annotations would exceed the 10-item limit", () => {
    const shell = createShell();
    try {
      for (let i = 0; i < MAX_BROWSER_ANNOTATIONS; i += 1) {
        expect(
          shell.addBrowserAnnotation(makeElement({ id: `cur-${i}`, selector: `#cur-${i}` })).status,
        ).toBe("added");
      }
      const cancelledOnly = makeElement({ id: "cancelled-1", selector: "#cancelled-1" });
      const applied = shell.restoreCancelledDraft({
        text: "",
        occurrences: [],
        responseAnnotations: [],
        browserAnnotations: [cancelledOnly],
        attachmentIds: [],
      });
      expect(applied).toBe(false);
      expect(shell.state.getSnapshot().browserAnnotations).toHaveLength(MAX_BROWSER_ANNOTATIONS);
      expect(
        shell.state
          .getSnapshot()
          .browserAnnotations.some((item) => item.selector === "#cancelled-1"),
      ).toBe(false);

      // Once the user frees a slot, restoring the pending cancelled draft succeeds.
      expect(shell.removeBrowserAnnotation("cur-0")).toBe(true);
      const retried = shell.restoreCancelledDraft({
        text: "",
        occurrences: [],
        responseAnnotations: [],
        browserAnnotations: [cancelledOnly],
        attachmentIds: [],
      });
      expect(retried).toBe(true);
      expect(shell.state.getSnapshot().browserAnnotations).toHaveLength(MAX_BROWSER_ANNOTATIONS);
      expect(
        shell.state
          .getSnapshot()
          .browserAnnotations.some((item) => item.selector === "#cancelled-1"),
      ).toBe(true);
    } finally {
      shell.dispose();
    }
  });

  it("assigns unique IDs when sequentially editing two queued messages containing different browser elements", () => {
    const shell = createShell();
    try {
      const msg1 = formatBrowserAnnotationsPrompt("First task", [
        makeElement({ id: "orig-1", selector: "#first-btn", note: "Note 1" }),
      ]);
      const msg2 = formatBrowserAnnotationsPrompt("Second task", [
        makeElement({ id: "orig-2", selector: "#second-btn", note: "Note 2" }),
      ]);

      restoreQueuedTextAndAnnotations(shell, msg1);
      restoreQueuedTextAndAnnotations(shell, msg2);

      const chips = shell.state.getSnapshot().browserAnnotations;
      expect(chips).toHaveLength(2);
      const [first, second] = chips;
      expect(first!.id).not.toBe(second!.id);

      // Updating note and deleting by ID target only the intended chip.
      expect(shell.updateBrowserAnnotationNote(first!.id, "Updated note 1")).toBe(true);
      expect(shell.state.getSnapshot().browserAnnotations[0]?.note).toBe("Updated note 1");
      expect(shell.state.getSnapshot().browserAnnotations[1]?.note).toBe("Note 2");

      expect(shell.removeBrowserAnnotation(first!.id)).toBe(true);
      expect(shell.state.getSnapshot().browserAnnotations).toHaveLength(1);
      expect(shell.state.getSnapshot().browserAnnotations[0]?.selector).toBe("#second-btn");
    } finally {
      shell.dispose();
    }
  });
});
