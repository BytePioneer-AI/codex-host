import { describe, expect, it } from "vitest";
import {
  buildBlankArtifactDraftPrompt,
  isBlankExcalidrawContent,
  isBlankMarkdownDraft,
} from "../src/client/artifacts/viewer/ArtifactBlankAiBar.tsx";

describe("ArtifactBlankAiBar pure helpers", () => {
  describe("isBlankMarkdownDraft", () => {
    it.each<[string, string, boolean]>([
      ["empty string", "", true],
      ["whitespace and newlines only", "   \n\t\n  ", true],
      ["default Chinese heading only", "# 未命名文档", true],
      ["default Chinese heading with trailing blank lines", "# 未命名文档\n\n  \n", true],
      ["default English heading only", "# Untitled document\n", true],
      ["custom single-line H1 heading with no body", "# Q3 系统架构评审", true],
      ["bare hash heading placeholder", "# ", true],
      ["heading with body paragraph", "# 未命名文档\n\n先补充背景说明。", false],
      ["heading with list item", "# 未命名文档\n- 第一项", false],
      ["plain body text without heading", "直接开始记录会议纪要", false],
      ["H2 heading only", "## 背景与目标", false],
      ["two headings without paragraph", "# 标题\n## 小节", false],
    ])("%s -> %s", (_label, input, expected) => {
      expect(isBlankMarkdownDraft(input)).toBe(expected);
    });
  });

  describe("isBlankExcalidrawContent", () => {
    it.each<[string, string, boolean]>([
      ["empty string", "", true],
      ["whitespace only", "  \n ", true],
      [
        "standard empty scene object",
        JSON.stringify({ type: "excalidraw", version: 2, elements: [], appState: {} }),
        true,
      ],
      ["empty element array", "[]", true],
      [
        "scene where every element is deleted",
        JSON.stringify({
          type: "excalidraw",
          elements: [
            { id: "rect-1", type: "rectangle", isDeleted: true },
            { id: "text-1", type: "text", isDeleted: true },
          ],
        }),
        true,
      ],
      [
        "scene with an active element",
        JSON.stringify({
          type: "excalidraw",
          elements: [{ id: "rect-1", type: "rectangle", isDeleted: false }],
        }),
        false,
      ],
      [
        "scene mixing deleted and active elements",
        JSON.stringify({
          type: "excalidraw",
          elements: [
            { id: "rect-1", type: "rectangle", isDeleted: true },
            { id: "arrow-1", type: "arrow" },
          ],
        }),
        false,
      ],
      ["array with active skeleton element", JSON.stringify([{ type: "rectangle" }]), false],
      ["invalid JSON", "{not-valid-json", false],
      ["JSON object missing elements array", JSON.stringify({ type: "excalidraw" }), false],
    ])("%s -> %s", (_label, input, expected) => {
      expect(isBlankExcalidrawContent(input)).toBe(expected);
    });
  });

  describe("buildBlankArtifactDraftPrompt", () => {
    it("builds a Chinese document drafting prompt referencing artifactId, entryPath, and user request", () => {
      const prompt = buildBlankArtifactDraftPrompt({
        kind: "document",
        artifactId: "art_01BLANKDOC00000000000001",
        title: "架构评审 [草稿]",
        entryPath: "document.md",
        userRequest: "起草一份缓存层重构技术方案",
        locale: "zh",
      });

      expect(prompt).toContain(
        "[架构评审 (草稿)](codexhost://artifact/art_01BLANKDOC00000000000001)",
      );
      expect(prompt).toContain("codexhost artifact");
      expect(prompt).toContain("--artifact-id art_01BLANKDOC00000000000001");
      expect(prompt).toContain("document.md");
      expect(prompt).toContain("起草一份缓存层重构技术方案");
    });

    it("builds a whiteboard drafting prompt instructing valid .excalidraw JSON output", () => {
      const zhPrompt = buildBlankArtifactDraftPrompt({
        kind: "whiteboard",
        artifactId: "art_01BLANKWB000000000000002",
        title: "订单流转图",
        entryPath: "board.excalidraw",
        userRequest: "画出支付与退款状态机",
        locale: "zh",
      });
      expect(zhPrompt).toContain("[订单流转图](codexhost://artifact/art_01BLANKWB000000000000002)");
      expect(zhPrompt).toContain(".excalidraw");
      expect(zhPrompt).toContain("--artifact-id art_01BLANKWB000000000000002");
      expect(zhPrompt).toContain("board.excalidraw");
      expect(zhPrompt).toContain("画出支付与退款状态机");

      const enPrompt = buildBlankArtifactDraftPrompt({
        kind: "whiteboard",
        artifactId: "art_01BLANKWB000000000000002",
        entryPath: "board.excalidraw",
        userRequest: "Sketch microservice topology",
        locale: "en",
      });
      expect(enPrompt).toContain(
        "[board.excalidraw](codexhost://artifact/art_01BLANKWB000000000000002)",
      );
      expect(enPrompt).toContain(".excalidraw");
      expect(enPrompt).toContain("codexhost artifact");
      expect(enPrompt).toContain("--artifact-id art_01BLANKWB000000000000002");
      expect(enPrompt).toContain("Sketch microservice topology");
    });

    it("returns empty string when user request is blank", () => {
      expect(
        buildBlankArtifactDraftPrompt({
          kind: "document",
          artifactId: "art_01BLANKDOC00000000000001",
          entryPath: "document.md",
          userRequest: "   \n\t ",
        }),
      ).toBe("");
    });
  });
});
