// Adapted from sduhantao-maker/codexhost-sidebar-thread-tree (v0.1.5), licensed under LGPL-3.0.

import { describe, expect, it } from "vitest";
import { readTextAsset } from "../../../../tests/fixtures/text-asset.js";
import {
  BUILTIN_SIDEBAR_THREAD_TREE_ID,
  SIDEBAR_THREAD_TREE_EXPANDED_KEY,
} from "../../src/builtin-sidebar-thread-tree/sidebar-tree.js";

describe("builtin desktop sidebar tree CSS", () => {
  const desktopCss = readTextAsset(
    new URL("../../src/builtin-sidebar-thread-tree/desktop.css", import.meta.url),
  );

  it("stays clickable inside a native pointer-events:none row", () => {
    const toggleRule = desktopCss.match(/\.cxh-tree-toggle\s*\{([\s\S]*?)\}/u)?.[1];

    expect(toggleRule).toContain("all: unset;");
    expect(toggleRule).toContain("pointer-events: auto;");
  });

  it("isolates all host-managed marker selectors and storage keys under the builtin ID", () => {
    expect(BUILTIN_SIDEBAR_THREAD_TREE_ID).toBe("codexhost-builtin-sidebar-thread-tree");
    expect(SIDEBAR_THREAD_TREE_EXPANDED_KEY).toContain(BUILTIN_SIDEBAR_THREAD_TREE_ID);

    for (const mark of ["hidden", "root-collapsed", "root-expanded", "anchor"]) {
      expect(desktopCss).toContain(`data-cx-${BUILTIN_SIDEBAR_THREAD_TREE_ID}-${mark}`);
      expect(desktopCss).not.toContain(`data-cx-sidebar-thread-tree-${mark}`);
      expect(desktopCss).not.toContain(`data-cx-ext-sidebar-thread-tree-${mark}`);
    }
    expect(desktopCss).not.toContain('data-cx-ext-mount="sidebar-thread-tree"');
  });
});
