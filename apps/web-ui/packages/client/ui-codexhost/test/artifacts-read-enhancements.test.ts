// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  applyDocumentReadEnhancements,
  classifyBlockquoteCallout,
} from "../src/client/artifacts/viewer/document-read-enhancements.ts";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("classifyBlockquoteCallout", () => {
  it("classifies GFM alert markers with positive stripPrefixLength", () => {
    expect(classifyBlockquoteCallout("[!NOTE]\nBackground context")).toEqual({
      tone: "info",
      label: "Note",
      stripPrefixLength: 8,
    });
    expect(classifyBlockquoteCallout("[!TIP] Pack light layers")).toEqual({
      tone: "tip",
      label: "Tip",
      stripPrefixLength: 7,
    });
    expect(classifyBlockquoteCallout("[!IMPORTANT]\nKey requirement")).toEqual({
      tone: "important",
      label: "Important",
      stripPrefixLength: 13,
    });
    expect(classifyBlockquoteCallout("[!WARNING]\nWeather shifts quickly")).toEqual({
      tone: "warn",
      label: "Warning",
      stripPrefixLength: 11,
    });
    expect(classifyBlockquoteCallout("[!CAUTION] Do not skip hydration")).toEqual({
      tone: "danger",
      label: "Caution",
      stripPrefixLength: 11,
    });
  });

  it("classifies Chinese and Emoji semantic prefixes while preserving prose (stripPrefixLength: 0)", () => {
    expect(classifyBlockquoteCallout("出行提示：提前预约入园门票")).toEqual({
      tone: "tip",
      label: "出行提示",
      stripPrefixLength: 0,
    });
    expect(classifyBlockquoteCallout("💡 提示：准备轻便雨衣")).toEqual({
      tone: "tip",
      label: "提示",
      stripPrefixLength: 0,
    });
    expect(classifyBlockquoteCallout("❗ 小心：夜间山顶降温明显")).toEqual({
      tone: "danger",
      label: "小心",
      stripPrefixLength: 0,
    });
    expect(classifyBlockquoteCallout("⚠️ 注意：雨后石阶湿滑")).toEqual({
      tone: "warn",
      label: "注意",
      stripPrefixLength: 0,
    });
    expect(classifyBlockquoteCallout("📌 重点：本周五前确认人数")).toEqual({
      tone: "info",
      label: "重点",
      stripPrefixLength: 0,
    });
    expect(classifyBlockquoteCallout("✅ 建议：穿防滑徒步鞋")).toEqual({
      tone: "tip",
      label: "建议",
      stripPrefixLength: 0,
    });
    expect(classifyBlockquoteCallout("警告：严禁携带明火进山")).toEqual({
      tone: "danger",
      label: "警告",
      stripPrefixLength: 0,
    });
    expect(classifyBlockquoteCallout("这是一段普通引用文本，不应触发提示卡")).toBeNull();
  });
});

describe("applyDocumentReadEnhancements — semantic callout cards", () => {
  it("upgrades GFM and Chinese/Emoji blockquotes, skips nested quotes, and restores DOM cleanly on cleanup", () => {
    const container = document.createElement("div");
    container.innerHTML = [
      "<blockquote><p>[!NOTE]\n请核对出发时间与集合地点。</p></blockquote>",
      "<blockquote><p>[!WARNING]<br>午后可能有短时阵雨。</p></blockquote>",
      "<blockquote><p>[!CAUTION] 山脊风大请勿靠近悬崖。</p></blockquote>",
      "<blockquote><p><strong>出行提示</strong>：建议提前 30 分钟抵达。</p></blockquote>",
      "<blockquote><p>💡 提示：随身携带 1.5L 饮用水。</p></blockquote>",
      "<blockquote><p>❗ 小心：切勿单独偏离主步道。</p><blockquote><p>[!NOTE] 嵌套引用应跳过</p></blockquote></blockquote>",
      "<blockquote><p>普通名言引用，保持默认样式。</p></blockquote>",
    ].join("");
    document.body.appendChild(container);
    const originalHtml = container.innerHTML;

    const cleanup = applyDocumentReadEnhancements(container, { activeVersion: 1 });

    const quotes = Array.from(container.querySelectorAll("blockquote"));
    expect(quotes[0]?.getAttribute("data-artifact-callout")).toBe("info");
    expect(quotes[0]?.querySelector("[data-artifact-callout-header]")?.textContent).toBe("Note");
    expect(quotes[0]?.querySelector("p")?.textContent).toBe("请核对出发时间与集合地点。");

    expect(quotes[1]?.getAttribute("data-artifact-callout")).toBe("warn");
    expect(quotes[1]?.querySelector("[data-artifact-callout-header]")?.textContent).toBe("Warning");
    expect(quotes[1]?.querySelector("p")?.textContent).toBe("午后可能有短时阵雨。");

    expect(quotes[2]?.getAttribute("data-artifact-callout")).toBe("danger");
    expect(quotes[2]?.querySelector("[data-artifact-callout-header]")?.textContent).toBe("Caution");
    expect(quotes[2]?.querySelector("p")?.textContent).toBe("山脊风大请勿靠近悬崖。");

    // Natural Chinese/Emoji callouts keep full original prose without inserting duplicate headers.
    expect(quotes[3]?.getAttribute("data-artifact-callout")).toBe("tip");
    expect(quotes[3]?.querySelector("[data-artifact-callout-header]")).toBeNull();
    expect(quotes[3]?.textContent).toBe("出行提示：建议提前 30 分钟抵达。");

    expect(quotes[4]?.getAttribute("data-artifact-callout")).toBe("tip");
    expect(quotes[4]?.querySelector("[data-artifact-callout-header]")).toBeNull();
    expect(quotes[4]?.textContent).toBe("💡 提示：随身携带 1.5L 饮用水。");

    expect(quotes[5]?.getAttribute("data-artifact-callout")).toBe("danger");
    // Nested blockquote inside quotes[5] must be skipped.
    expect(quotes[6]?.hasAttribute("data-artifact-callout")).toBe(false);
    // Plain quote must remain untouched.
    expect(quotes[7]?.hasAttribute("data-artifact-callout")).toBe(false);

    cleanup();
    cleanup(); // idempotent
    expect(container.querySelectorAll("[data-artifact-callout]")).toHaveLength(0);
    expect(container.querySelectorAll("[data-artifact-callout-header]")).toHaveLength(0);
    expect(container.innerHTML).toBe(originalHtml);
  });
});

describe("applyDocumentReadEnhancements — changed gutter bars & vN badges", () => {
  const oldMarkdown = [
    "## 装备清单",
    "",
    "出发前请检查基础装备。",
    "",
    "- 饮用水 1.5L",
    "- 防晒帽",
    "",
    "## 预算明细",
    "",
    "| 项目 | 金额 |",
    "| --- | --- |",
    "| 交通 | 80 元 |",
    "| 餐饮 | 120 元 |",
    "",
    "## 集合说明",
    "",
    "早上 8 点东门集合。",
  ].join("\n");

  const newMarkdown = [
    "## 装备清单",
    "",
    "出发前请检查基础与雨季装备。",
    "",
    "- 饮用水 1.5L",
    "- 防晒帽",
    "- 轻便雨衣（新增）",
    "",
    "## 预算明细",
    "",
    "| 项目 | 金额 |",
    "| --- | --- |",
    "| 交通 | 100 元 |",
    "| 餐饮 | 120 元 |",
    "",
    "## 集合说明",
    "",
    "早上 8 点东门集合。",
  ].join("\n");

  function renderV2Container(): HTMLDivElement {
    const container = document.createElement("div");
    container.innerHTML = [
      "<h2>装备清单</h2>",
      "<p>出发前请检查基础与雨季装备。</p>",
      "<ul><li>饮用水 1.5L</li><li>防晒帽</li><li>轻便雨衣（新增）</li></ul>",
      "<h2>预算明细</h2>",
      "<table><thead><tr><th>项目</th><th>金额</th></tr></thead><tbody><tr><td>交通</td><td>100 元</td></tr><tr><td>餐饮</td><td>120 元</td></tr></tbody></table>",
      "<h2>集合说明</h2>",
      '<p><mark data-artifact-comment-highlight="cmt_1">早上 8 点</mark><button data-artifact-comment-badge="cmt_1">1</button>东门集合。</p>',
    ].join("");
    document.body.appendChild(container);
    return container;
  }

  it("marks modified paragraphs, added list items, and changed tables with gutter bars and v2 heading badges while preserving annotation marks", () => {
    const container = renderV2Container();

    const cleanup = applyDocumentReadEnhancements(container, {
      activeVersion: 2,
      oldText: oldMarkdown,
      newText: newMarkdown,
    });

    const headings = Array.from(container.querySelectorAll("h2"));
    const paragraphs = Array.from(container.querySelectorAll("p"));
    const listItems = Array.from(container.querySelectorAll("li"));
    const table = container.querySelector("table");

    // Modified paragraph & added list item are marked; unchanged items are not.
    expect(paragraphs[0]?.getAttribute("data-artifact-read-changed")).toBe("true");
    expect(listItems[0]?.hasAttribute("data-artifact-read-changed")).toBe(false);
    expect(listItems[1]?.hasAttribute("data-artifact-read-changed")).toBe(false);
    expect(listItems[2]?.getAttribute("data-artifact-read-changed")).toBe("true");

    // Changed table is marked.
    expect(table?.getAttribute("data-artifact-read-changed")).toBe("true");

    // Unchanged paragraph containing an annotation <mark> + badge is NOT falsely marked and keeps its <mark>.
    expect(paragraphs[1]?.hasAttribute("data-artifact-read-changed")).toBe(false);
    expect(container.querySelector('[data-artifact-comment-highlight="cmt_1"]')?.textContent).toBe(
      "早上 8 点",
    );

    // Headings with changed descendant content receive v2 micro-badges; unchanged section does not.
    expect(headings[0]?.querySelector("[data-artifact-read-version-badge]")?.textContent).toBe(
      "v2",
    );
    expect(
      headings[0]?.querySelector("[data-artifact-read-version-badge]")?.getAttribute("aria-hidden"),
    ).toBe("true");
    expect(headings[1]?.querySelector("[data-artifact-read-version-badge]")?.textContent).toBe(
      "v2",
    );
    expect(headings[2]?.querySelector("[data-artifact-read-version-badge]")).toBeNull();

    cleanup();
    expect(container.querySelectorAll("[data-artifact-read-changed]")).toHaveLength(0);
    expect(container.querySelectorAll("[data-artifact-read-version-badge]")).toHaveLength(0);
    expect(container.querySelector('[data-artifact-comment-highlight="cmt_1"]')?.textContent).toBe(
      "早上 8 点",
    );
  });

  it("does not apply change markers when activeVersion is 1, texts are equal, or differences are whitespace-only", () => {
    const container = renderV2Container();

    const cleanupV1 = applyDocumentReadEnhancements(container, {
      activeVersion: 1,
      oldText: oldMarkdown,
      newText: newMarkdown,
    });
    expect(container.querySelectorAll("[data-artifact-read-changed]")).toHaveLength(0);
    expect(container.querySelectorAll("[data-artifact-read-version-badge]")).toHaveLength(0);
    cleanupV1();

    const cleanupSame = applyDocumentReadEnhancements(container, {
      activeVersion: 3,
      oldText: newMarkdown,
      newText: newMarkdown,
    });
    expect(container.querySelectorAll("[data-artifact-read-changed]")).toHaveLength(0);
    expect(container.querySelectorAll("[data-artifact-read-version-badge]")).toHaveLength(0);
    cleanupSame();

    const whitespaceOnlyNew = newMarkdown.replace(
      "出发前请检查基础与雨季装备。",
      "出发前请检查基础与雨季装备。   \n",
    );
    const cleanupWhitespace = applyDocumentReadEnhancements(container, {
      activeVersion: 3,
      oldText: newMarkdown,
      newText: whitespaceOnlyNew,
    });
    expect(container.querySelectorAll("[data-artifact-read-changed]")).toHaveLength(0);
    expect(container.querySelectorAll("[data-artifact-read-version-badge]")).toHaveLength(0);
    cleanupWhitespace();
  });

  it("remains idempotent across repeated mount and cleanup cycles without mutating prose", () => {
    const container = document.createElement("div");
    container.innerHTML = [
      "<h2>行程更新</h2>",
      "<blockquote><p>[!TIP]\n新增轻装方案。</p></blockquote>",
      "<p>第二版补充了雨具建议。</p>",
    ].join("");
    document.body.appendChild(container);
    const snapshot = container.innerHTML;

    const opts = {
      activeVersion: 2,
      oldText: "## 行程更新\n\n> [!TIP]\n> 原始方案。\n\n第一版说明。",
      newText: "## 行程更新\n\n> [!TIP]\n> 新增轻装方案。\n\n第二版补充了雨具建议。",
    };

    for (let round = 0; round < 3; round += 1) {
      const cleanup = applyDocumentReadEnhancements(container, opts);
      expect(container.querySelector("blockquote")?.getAttribute("data-artifact-callout")).toBe(
        "tip",
      );
      expect(
        container.querySelector("blockquote")?.getAttribute("data-artifact-read-changed"),
      ).toBe("true");
      expect(container.querySelector("p")?.textContent).toBe("新增轻装方案。");
      expect(container.querySelector("h2 [data-artifact-read-version-badge]")?.textContent).toBe(
        "v2",
      );

      cleanup();
      cleanup();
      expect(container.innerHTML).toBe(snapshot);
    }
  });
});
