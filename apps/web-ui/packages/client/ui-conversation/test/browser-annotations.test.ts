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
    expect(step1.result).toEqual({ added: true, updated: false, limitReached: false, id: "el-1" });

    const updatedIncoming = makeElement({
      id: "el-2",
      selector: "#submit",
      url: "https://example.com/a#bottom",
      text: "Save changes",
    });
    const step2 = addBrowserAnnotationItem(step1.next, updatedIncoming);
    expect(step2.result).toEqual({ added: false, updated: true, limitReached: false, id: "el-1" });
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
      expect(step.result.added).toBe(true);
      list = step.next;
    }
    const overflow = addBrowserAnnotationItem(
      list,
      makeElement({ id: "el-overflow", selector: "#btn-overflow" }),
    );
    expect(overflow.result).toEqual({ added: false, updated: false, limitReached: true });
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

  it("prepends restored items ahead of current ones without duplicates", () => {
    const a = makeElement({ id: "a", selector: "#a" });
    const b = makeElement({ id: "b", selector: "#b" });
    const aNew = makeElement({ id: "a-new", selector: "#a" });
    const c = makeElement({ id: "c", selector: "#c" });
    const merged = mergeRestoredBrowserAnnotations([a, b], [aNew, c]);
    expect(merged.map((item) => item.id)).toEqual(["a", "b", "c"]);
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
        added: true,
        updated: false,
        limitReached: false,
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
});
