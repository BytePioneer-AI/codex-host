import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const appFrameCss = readFileSync(
  path.resolve(import.meta.dirname, "../src/client/AppFrame.module.css"),
  "utf8",
);

describe("AppFrame macOS top clearance", () => {
  it("scopes in-frame macOS top clearance to absent-sidebar states while preserving root overlay tokens", () => {
    expect(appFrameCss).toMatch(
      /:global\(html\[data-platform="darwin"\]\)\s*\{\s*--dsh-frame-top-clearance:\s*48px;\s*\}/u,
    );
    expect(appFrameCss).toMatch(
      /:global\(html\[data-platform="darwin"\]\)\s+\.frame\s*\{\s*--dsh-frame-top-clearance:\s*0px;\s*\}/u,
    );
    expect(appFrameCss).toMatch(
      /:global\(html\[data-platform="darwin"\]\)\s+\.frame:is\(\[data-sidebar-hidden\],\s*\[data-phone\]\)\s*\{\s*--dsh-frame-top-clearance:\s*48px;\s*\}/u,
    );
    expect(appFrameCss).toMatch(
      /:global\(html\[data-windows-titlebar\]\)\s*\{[^}]*--dsh-frame-top-clearance:\s*var\(--dsh-windows-titlebar-height\);/u,
    );
    expect(appFrameCss).toMatch(
      /--dsh-frame-overlay-top:\s*calc\(var\(--dsh-frame-top-clearance\)\s*\+\s*20px\);/u,
    );
  });

  it("offsets phone leading seat and leading clearance by horizontal safe-area-inset-left", () => {
    expect(appFrameCss).toMatch(
      /\.frame\[data-phone\]\s+\.leadingSeat\s*\{[^}]*left:\s*calc\(var\(--dsh-mac-lights-end,\s*-8px\)\s*\+\s*20px\s*\+\s*env\(safe-area-inset-left,\s*0px\)\);/u,
    );
    expect(appFrameCss).toMatch(
      /\.frame\[data-phone\]:has\(\[data-group-chat-page\]\)\s+\.leadingSeat\s*\{[^}]*left:\s*calc\(var\(--dsh-mac-lights-end,\s*0px\)\s*\+\s*8px\s*\+\s*env\(safe-area-inset-left,\s*0px\)\);/u,
    );
    expect(appFrameCss).toMatch(
      /\.frame\[data-phone\]\s*\{\s*--dsh-frame-leading-clearance:\s*calc\(\s*var\(--dsh-mac-lights-end,\s*0px\)\s*\+\s*env\(safe-area-inset-left,\s*0px\)\s*\+\s*58px\s*\);/u,
    );
    expect(appFrameCss).toMatch(
      /--dsh-phone-page-top:\s*calc\(env\(safe-area-inset-top,\s*0px\)\s*\+\s*52px\);/u,
    );
  });
});
