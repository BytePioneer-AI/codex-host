import { describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import {
  ReviewDockStore,
  formatLineRangeLabel,
  formatQuoteAskPrompt,
  formatReviewDockPayload,
  groupReviewCommentsByFile,
  resolveSelectionLineRange,
} from "../src/client/review-dock-store.ts";

describe("TextPreview Review Dock store, multi-file aggregation, and quote formatting", () => {
  it("isolates comments by session and notifies subscribers on add/remove/clear", () => {
    const store = new ReviewDockStore();
    const s1Listener = vi.fn();
    const s2Listener = vi.fn();
    const unsub1 = store.subscribe("s1", s1Listener);
    const unsub2 = store.subscribe("s2", s2Listener);

    const c1 = store.addComment("s1", {
      filePath: "src/a.ts",
      startLine: 10,
      endLine: 12,
      code: "const x = 1;",
      comment: "Rename x",
    });
    expect(s1Listener).toHaveBeenCalledTimes(1);
    expect(s2Listener).toHaveBeenCalledTimes(0);
    expect(store.getComments("s1")).toHaveLength(1);
    expect(store.getComments("s2")).toHaveLength(0);

    expect(store.removeComment("s1", c1.id)).toBe(true);
    expect(store.getComments("s1")).toHaveLength(0);
    expect(s1Listener).toHaveBeenCalledTimes(2);

    store.addComment("s1", {
      filePath: "src/b.ts",
      startLine: 5,
      endLine: 5,
      code: "return;",
      comment: "Handle error",
    });
    store.clearSession("s1");
    expect(store.getComments("s1")).toHaveLength(0);

    unsub1();
    unsub2();
  });

  it("groups multi-file comments by first-seen file order and sorts by line within each file", () => {
    const store = new ReviewDockStore();
    store.addComment("s1", {
      filePath: "src/b.ts",
      startLine: 30,
      endLine: 34,
      code: "doWork();",
      comment: "Check null",
    });
    store.addComment("s1", {
      filePath: "src/a.ts",
      startLine: 4,
      endLine: 4,
      code: "export const A = 1;",
      comment: "Make readonly",
    });
    store.addComment("s1", {
      filePath: "src/b.ts",
      startLine: 8,
      endLine: 10,
      code: "init();",
      comment: "Guard re-entry",
    });

    const comments = store.getComments("s1");
    const groups = groupReviewCommentsByFile(comments);
    expect(groups.map((g) => g.filePath)).toEqual(["src/b.ts", "src/a.ts"]);
    expect(groups[0]?.comments.map((c) => c.startLine)).toEqual([8, 30]);

    const payload = formatReviewDockPayload(comments);
    expect(payload).toContain("### src/b.ts");
    expect(payload).toContain("- **L8-L10**: Guard re-entry");
    expect(payload).toContain("- **L30-L34**: Check null");
    expect(payload).toContain("### src/a.ts");
    expect(payload).toContain("- **L4**: Make readonly");
  });

  it("formats quote-ask prompts and safely fences embedded triple backticks", () => {
    expect(formatLineRangeLabel(7, 7)).toBe("L7");
    expect(formatLineRangeLabel(7, 12)).toBe("L7-L12");

    const prompt = formatQuoteAskPrompt({
      filePath: "docs/example.md",
      startLine: 3,
      endLine: 5,
      text: "```ts\nconst n = 1;\n```",
    });
    expect(prompt).toContain("`docs/example.md:L3-L5`");
    expect(prompt).toContain("````\n```ts\nconst n = 1;\n```\n````");
  });

  it("resolves 1-based line ranges from both TextBody data attributes and CodeBody .line spans", () => {
    const dom = new JSDOM(
      `<!doctype html><div id="plain">
        <div data-textpreview-line="5">alpha</div>
        <div data-textpreview-line="6">beta</div>
        <div data-textpreview-line="7">gamma</div>
      </div>
      <div id="code"><pre><code><span class="line">one</span>\n<span class="line">two</span>\n<span class="line">three</span></code></pre></div>`,
    );
    const { document } = dom.window;

    const plainContainer = document.getElementById("plain")!;
    const plainRange = document.createRange();
    plainRange.setStart(plainContainer.children[0]!.firstChild!, 0);
    plainRange.setEnd(plainContainer.children[2]!.firstChild!, 3);
    expect(resolveSelectionLineRange(plainContainer, plainRange)).toEqual({
      startLine: 5,
      endLine: 7,
    });

    const codeContainer = document.getElementById("code")!;
    const codeLines = codeContainer.querySelectorAll(".line");
    const codeRange = document.createRange();
    codeRange.setStart(codeLines[1]!.firstChild!, 0);
    codeRange.setEnd(codeLines[2]!.firstChild!, 5);
    expect(resolveSelectionLineRange(codeContainer, codeRange)).toEqual({
      startLine: 2,
      endLine: 3,
    });
  });
});
