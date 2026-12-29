// @vitest-environment jsdom
import type { ReleaseAnnouncement } from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openReleaseAnnouncementDialog } from "../../src/settings/release-announcement-dialog.js";
import { sanitizeReleaseAnnouncementSvg } from "../../src/settings/release-announcement-svg.js";

function patchJsdomDialog(): void {
  if (typeof HTMLDialogElement === "undefined") return;
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
  }
  if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
      this.dispatchEvent(new Event("close"));
    };
  }
}

beforeEach(() => {
  patchJsdomDialog();
});

afterEach(() => {
  document.body.replaceChildren();
});

describe("sanitizeReleaseAnnouncementSvg", () => {
  it("renders valid token-driven static SVGs via createElementNS with normalized root attributes and scoped clipPath IDs", () => {
    const raw = `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 88" width="999" height="999">
        <defs>
          <clipPath id="panel-clip">
            <rect x="4" y="4" width="152" height="80" rx="8"/>
          </clipPath>
        </defs>
        <g clip-path="url(#panel-clip)">
          <rect x="4" y="4" width="152" height="80" rx="8" fill="var(--announcement-mini-surface)" stroke="var(--settings-border)" stroke-width="1"/>
          <text x="16" y="30" font-size="9" font-weight="600" fill="var(--settings-text)">Codex<tspan fill="var(--announcement-state-green)">OK</tspan></text>
        </g>
      </svg>
    `;

    const svg = sanitizeReleaseAnnouncementSvg(raw, document, { idPrefix: "theme-0-" });
    expect(svg).not.toBeNull();
    expect(svg?.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(svg?.getAttribute("viewBox")).toBe("0 0 160 88");
    expect(svg?.getAttribute("width")).toBe("100%");
    expect(svg?.getAttribute("height")).toBe("100%");
    expect(svg?.getAttribute("preserveAspectRatio")).toBe("xMidYMid meet");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");

    const clipPath = svg?.querySelector("clipPath");
    expect(clipPath?.getAttribute("id")).toBe("theme-0-panel-clip");
    const group = svg?.querySelector("g");
    expect(group?.getAttribute("clip-path")).toBe("url(#theme-0-panel-clip)");
    const rect = group?.querySelector("rect");
    expect(rect?.getAttribute("fill")).toBe("var(--announcement-mini-surface)");
    expect(rect?.getAttribute("stroke")).toBe("var(--settings-border)");
    const tspan = svg?.querySelector("tspan");
    expect(tspan?.getAttribute("fill")).toBe("var(--announcement-state-green)");
    expect(svg?.querySelector("text")?.textContent).toBe("CodexOK");
  });

  it("strips disallowed tags, event handlers, external URLs, javascript:/data: payloads, and arbitrary CSS variables", () => {
    const raw = `
      <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 160 88" onload="alert(1)">
        <script>alert("xss")</script>
        <style>rect { fill: red; }</style>
        <foreignObject width="100" height="50"><div xmlns="http://www.w3.org/1999/xhtml">html</div></foreignObject>
        <image href="https://evil.example/a.png" width="10" height="10"/>
        <use xlink:href="https://evil.example/sprite.svg#a"/>
        <a href="javascript:alert(1)"><rect width="10" height="10"/></a>
        <filter id="f"><feGaussianBlur stdDeviation="2"/></filter>
        <animate attributeName="x" from="0" to="10" dur="1s"/>
        <set attributeName="fill" to="red"/>
        <rect
          x="10"
          y="10"
          width="40"
          height="20"
          onclick="alert(2)"
          fill="var(--evil-token)"
          stroke="var(--announcement-mini-border, red)"
          clip-path="url(https://evil.example/clip.svg#x)"
          transform="javascript:alert(3)"
          font-family="expression(alert(4))"
          opacity="data:text/plain,1"
        />
      </svg>
    `;

    const svg = sanitizeReleaseAnnouncementSvg(raw, document);
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("onload")).toBeNull();
    for (const forbidden of [
      "script",
      "style",
      "foreignObject",
      "image",
      "use",
      "a",
      "filter",
      "animate",
      "set",
    ]) {
      expect(svg?.querySelector(forbidden)).toBeNull();
    }

    const rect = svg?.querySelector("rect");
    expect(rect).not.toBeNull();
    expect(rect?.getAttribute("x")).toBe("10");
    expect(rect?.getAttribute("onclick")).toBeNull();
    expect(rect?.getAttribute("fill")).toBeNull();
    expect(rect?.getAttribute("stroke")).toBeNull();
    expect(rect?.getAttribute("clip-path")).toBeNull();
    expect(rect?.getAttribute("transform")).toBeNull();
    expect(rect?.getAttribute("font-family")).toBeNull();
    expect(rect?.getAttribute("opacity")).toBeNull();
  });

  it("rejects CSS backslash escapes, normalizes quoted/spaced local fragment URLs, and removes dangling fragment refs", () => {
    const raw = `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 88">
        <defs>
          <clipPath id="clip-a"><rect width="80" height="80"/></clipPath>
          <clipPath id="clip-b"><rect width="80" height="80"/></clipPath>
          <clipPath id="clip-c"><rect width="80" height="80"/></clipPath>
          <linearGradient id="stripped-grad"><stop offset="0%" stop-color="#000"/></linearGradient>
        </defs>
        <rect id="escaped" width="10" height="10" fill="u\\72l(https://evil.example/a.svg#x)" stroke="\\76ar(--settings-text)"/>
        <rect id="quoted-single" width="10" height="10" clip-path="url('#clip-a')"/>
        <rect id="quoted-double" width="10" height="10" clip-path='url("#clip-b")'/>
        <rect id="spaced" width="10" height="10" clip-path="url( #clip-c )"/>
        <rect id="mismatched" width="10" height="10" clip-path="url('#clip-a&quot;)"/>
        <rect id="dangling" width="10" height="10" fill="url(#stripped-grad)" clip-path="url(#missing-id)"/>
      </svg>
    `;

    const svg = sanitizeReleaseAnnouncementSvg(raw, document, { idPrefix: "p-" });
    expect(svg).not.toBeNull();

    const escaped = svg?.querySelector("#p-escaped");
    expect(escaped?.getAttribute("fill")).toBeNull();
    expect(escaped?.getAttribute("stroke")).toBeNull();

    expect(svg?.querySelector("#p-quoted-single")?.getAttribute("clip-path")).toBe(
      "url(#p-clip-a)",
    );
    expect(svg?.querySelector("#p-quoted-double")?.getAttribute("clip-path")).toBe(
      "url(#p-clip-b)",
    );
    expect(svg?.querySelector("#p-spaced")?.getAttribute("clip-path")).toBe("url(#p-clip-c)");
    expect(svg?.querySelector("#p-mismatched")?.getAttribute("clip-path")).toBeNull();

    const dangling = svg?.querySelector("#p-dangling");
    expect(dangling?.getAttribute("fill")).toBeNull();
    expect(dangling?.getAttribute("clip-path")).toBeNull();
  });

  it("returns null on malformed XML, non-svg roots, empty svgs, or disallowed-only payloads", () => {
    expect(sanitizeReleaseAnnouncementSvg("", document)).toBeNull();
    expect(sanitizeReleaseAnnouncementSvg("<svg><rect", document)).toBeNull();
    expect(sanitizeReleaseAnnouncementSvg("<div>not svg</div>", document)).toBeNull();
    expect(sanitizeReleaseAnnouncementSvg("<svg viewBox='0 0 10 10'></svg>", document)).toBeNull();
    expect(
      sanitizeReleaseAnnouncementSvg("<svg><script>alert(1)</script></svg>", document),
    ).toBeNull();
    expect(
      sanitizeReleaseAnnouncementSvg(
        "<svg><foreignObject><div>evil</div></foreignObject></svg>",
        document,
      ),
    ).toBeNull();
    expect(
      sanitizeReleaseAnnouncementSvg(
        "<svg><defs><clipPath id='c'><rect width='10' height='10'/></clipPath></defs></svg>",
        document,
      ),
    ).toBeNull();
  });
});

describe("openReleaseAnnouncementDialog visual layout", () => {
  it("renders media layout for valid SVG themes and falls back to plain-text layout for missing or invalid SVGs", () => {
    const validVisual =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 88"><defs><clipPath id="clip"><rect width="160" height="88" rx="8"/></clipPath></defs><rect clip-path="url(#clip)" width="160" height="88" fill="var(--announcement-mini-surface)"/></svg>';

    const announcement: ReleaseAnnouncement = {
      version: "0.67.0",
      publishedAt: "2026-12-29T00:00:00Z",
      url: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v0.67.0",
      zh: {
        summary: "本次更新带来微型配图展示。",
        themes: [
          {
            icon: "🧩",
            title: "带配图主题一",
            body: "支持用 `SVG` 展示微型界面示意。",
            contributors: ["alice", "bob"],
            visualSvg: validVisual,
          },
          {
            icon: "🎨",
            title: "带配图主题二",
            body: "第二个配图拥有同名 clipPath ID。",
            contributors: ["carol"],
            visualSvg: validVisual,
          },
          {
            icon: "🛡️",
            title: "无效配图回退纯文本",
            body: "恶意脚本配图应自动降级。",
            contributors: ["dave"],
            visualSvg: "<svg><script>alert(1)</script></svg>",
          },
          {
            icon: "📝",
            title: "纯文本主题",
            body: "没有配图时保持原有排版。",
            contributors: ["erin"],
          },
        ],
      },
      en: null,
    };

    const handle = openReleaseAnnouncementDialog({
      announcement,
      locale: "zh-CN",
      ownerDocument: document,
      colorScheme: "dark",
    });
    expect(handle).not.toBeNull();

    const cards = Array.from(
      handle!.root.shadowRoot!.querySelectorAll<HTMLElement>(".release-announcement__theme"),
    );
    expect(cards).toHaveLength(4);

    // Media themes: split layout, scoped SVG clipPath IDs, suppressed leading emoji icon, contributors inside copy below body.
    const [mediaCard1, mediaCard2, fallbackCard, plainCard] = cards;
    expect(mediaCard1?.classList.contains("release-announcement__theme--with-media")).toBe(true);
    expect(mediaCard1?.querySelector(".release-announcement__media svg")).not.toBeNull();
    expect(mediaCard1?.querySelector(".release-announcement__theme-icon")).toBeNull();
    const copyChildren = Array.from(
      mediaCard1?.querySelector(".release-announcement__theme-copy")?.children ?? [],
    ).map((el) => el.className);
    expect(copyChildren).toEqual([
      "release-announcement__theme-title",
      "release-announcement__theme-body",
      "release-announcement__theme-contributors",
    ]);
    expect(
      mediaCard1?.querySelector(".release-announcement__theme-contributors")?.textContent,
    ).toBe("alice · bob");

    const clipId1 = mediaCard1?.querySelector("clipPath")?.getAttribute("id");
    const clipId2 = mediaCard2?.querySelector("clipPath")?.getAttribute("id");
    expect(clipId1).toBeTruthy();
    expect(clipId2).toBeTruthy();
    expect(clipId1).not.toBe(clipId2);

    // Invalid SVG falls back cleanly to plain-text layout without crashing.
    expect(fallbackCard?.classList.contains("release-announcement__theme--with-media")).toBe(false);
    expect(fallbackCard?.querySelector(".release-announcement__media")).toBeNull();
    expect(fallbackCard?.querySelector(".release-announcement__theme-icon")?.textContent).toBe(
      "🛡️",
    );

    // Plain-text theme preserves existing layout.
    expect(plainCard?.classList.contains("release-announcement__theme--with-media")).toBe(false);
    expect(plainCard?.querySelector(".release-announcement__media")).toBeNull();
    expect(plainCard?.querySelector(".release-announcement__theme-icon")?.textContent).toBe("📝");

    handle!.dispose();
  });
});
