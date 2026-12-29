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
});
