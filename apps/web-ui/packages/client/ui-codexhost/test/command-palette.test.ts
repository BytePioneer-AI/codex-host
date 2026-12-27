import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { findMatchingMessageElement } from "../src/client/command-palette/message-locator.ts";
import {
  COMMAND_PALETTE_MODAL_ID,
  COMMAND_PALETTE_SCOPES,
  PALETTE_QUERY_MAX_CODE_UNITS,
  buildCommandPaletteResults,
  resolvePaletteKeyAction,
  sanitizePaletteQuery,
  scoreSearchMatch,
  shouldTriggerWebModK,
  splitHighlightSegments,
  splitWorkspaceFilePath,
  stepScope,
  stepSelectionIndex,
  type CommandPaletteSources,
} from "../src/client/command-palette/model.ts";
import en from "../src/client/command-palette/locales/en.json";
import zh from "../src/client/command-palette/locales/zh.json";
import { createCommandPaletteController } from "../src/client/command-palette/store.ts";
import {
  createImeGuard,
  DEFAULT_POST_COMPOSITION_WINDOW_MS,
} from "../src/client/groups/ime-guard.ts";

function sampleSources(): CommandPaletteSources {
  return {
    threads: [
      {
        id: "t-active-old",
        title: "Refactor auth middleware",
        workspaceName: "codex-host",
        updatedAt: 1_000,
        archived: false,
        current: false,
        harnessId: "codex",
        harnessName: "Codex",
      },
      {
        id: "t-active-new",
        title: "Auth token refresh bug",
        workspaceName: "codex-host",
        updatedAt: 5_000,
        archived: false,
        current: true,
        harnessId: "claude-code",
        harnessName: "Claude Code",
      },
      {
        id: "t-archived",
        title: "Auth token refresh bug",
        workspaceName: "legacy-api",
        updatedAt: 9_000,
        archived: true,
        current: false,
        harnessId: "codex",
        harnessName: "Codex",
      },
    ],
    messages: [
      {
        sessionId: "t-active-old",
        sessionTitle: "Refactor auth middleware",
        workspaceName: "codex-host",
        snippet: "Updated the auth middleware to validate bearer tokens cleanly.",
        role: "assistant",
        messageId: "msg-1",
        archived: false,
        updatedAt: 1_000,
      },
      {
        sessionId: "t-archived",
        sessionTitle: "Auth token refresh bug",
        workspaceName: "legacy-api",
        snippet: "Token refresh failed after reconnect.",
        role: "user",
        messageId: "msg-2",
        archived: true,
        updatedAt: 9_000,
      },
    ],
    projects: [
      {
        id: "ws-1",
        title: "codex-host",
        path: "/Users/dev/codex-host",
        sessionCount: 12,
        latestSessionId: "t-active-new",
        remote: false,
      },
      {
        id: "ws-2",
        title: "auth-service",
        path: "/srv/auth-service",
        sessionCount: 2,
        remote: true,
        hostLabel: "prod-ssh",
      },
    ],
    files: [
      {
        path: "packages/web-server/src/auth.ts",
        name: "auth.ts",
        directory: "packages/web-server/src",
        kind: "file",
        sessionId: "t-active-new",
      },
      {
        path: "packages/web-server/src/auth-page.ts",
        name: "auth-page.ts",
        directory: "packages/web-server/src",
        kind: "file",
        sessionId: "t-active-new",
      },
    ],
    settings: [
      {
        id: "codexhost-accounts",
        title: "Accounts & Auth",
        category: "settings",
        sectionId: "codexhost-accounts",
        keywords: ["accounts", "login", "auth", "账号"],
      },
      {
        id: "codexhost-roles",
        title: "Roles",
        category: "panel",
        panelId: "codexhost-roles",
        keywords: ["roles", "persona", "角色"],
      },
      {
        id: "git:guide",
        title: "Git Changes",
        subtitle: "Inspect diffs and stage hunks",
        category: "sidebar-tab",
        tabKind: "codexhost-git",
        keywords: ["git", "diff", "source control"],
      },
    ],
  };
}

describe("global search 5-scope taxonomy and cross-resource aggregation", () => {
  it("exposes exactly the 5 agreed scopes without a Commands tab", () => {
    expect(COMMAND_PALETTE_SCOPES).toEqual(["all", "threads", "messages", "projects", "settings"]);
    expect(zh["scope.all"]).toBe("全部");
    expect(zh["scope.threads"]).toBe("会话");
    expect(zh["scope.messages"]).toBe("消息");
    expect(zh["scope.projects"]).toBe("项目与文件");
    expect(zh["scope.settings"]).toBe("设置");
    expect(en["scope.all"]).toBe("All");
    expect(en["scope.threads"]).toBe("Threads");
    expect(en["scope.messages"]).toBe("Messages");
    expect(en["scope.projects"]).toBe("Projects & Files");
    expect(en["scope.settings"]).toBe("Settings");
    expect(zh["messages.idle"]).toBe("检索近期聊过或打开过的本机对话正文");
    expect(en["messages.idle"]).toBe("Search recent or opened local conversation messages.");
  });

  it("filters accurately across all 5 scopes and merges projects with workspace files", () => {
    const sources = sampleSources();

    const all = buildCommandPaletteResults(sources, "auth", "all");
    expect(all.groups.map((g) => g.scope)).toEqual(["threads", "messages", "projects", "settings"]);
    expect(all.counts.threads).toBe(3);
    expect(all.counts.messages).toBe(2);
    // 1 matching project ("auth-service") + 2 workspace files ("auth.ts", "auth-page.ts")
    expect(all.counts.projects).toBe(3);
    expect(all.counts.settings).toBe(1);
    expect(all.counts.all).toBe(9);

    for (const scope of ["threads", "messages", "projects", "settings"] as const) {
      const scoped = buildCommandPaletteResults(sources, "auth", scope);
      expect(scoped.groups.length).toBe(1);
      expect(scoped.groups[0]?.scope).toBe(scope);
      expect(scoped.flatItems.every((item) => item.scope === scope)).toBe(true);
    }

    const projectsAndFiles = buildCommandPaletteResults(sources, "auth", "projects");
    expect(projectsAndFiles.flatItems.some((item) => item.kind === "project")).toBe(true);
    expect(projectsAndFiles.flatItems.some((item) => item.kind === "file")).toBe(true);
  });

  it("ranks prefix matches above substring matches and active threads above equal archived threads", () => {
    const sources = sampleSources();
    const res = buildCommandPaletteResults(sources, "auth", "threads");
    const ids = res.flatItems.map((item) => (item.kind === "thread" ? item.source.id : ""));
    // "Auth token refresh bug" (prefix) beats "Refactor auth middleware" (substring),
    // and active beats archived when titles tie.
    expect(ids).toEqual(["t-active-new", "t-archived", "t-active-old"]);
  });

  it("omits messages and workspace files on empty query while surfacing threads, projects, and settings", () => {
    const sources = sampleSources();
    const res = buildCommandPaletteResults(sources, "   ", "all");
    expect(res.groups.map((g) => g.scope)).toEqual(["threads", "projects", "settings"]);
    expect(res.counts.messages).toBe(0);
    // Only projects (2), no workspace files on empty query.
    expect(res.counts.projects).toBe(2);
    expect(res.flatItems.every((item) => item.kind !== "file")).toBe(true);
    // Current active thread should appear first among active threads on empty query.
    expect(res.groups[0]?.items[0]?.key).toBe("thread:t-active-new");
  });

  it("splits workspace file paths into display name and parent directory", () => {
    expect(splitWorkspaceFilePath("packages/web-server/src/auth.ts")).toEqual({
      name: "auth.ts",
      directory: "packages/web-server/src",
    });
    expect(splitWorkspaceFilePath("README.md")).toEqual({
      name: "README.md",
      directory: "",
    });
    expect(splitWorkspaceFilePath("packages/web-server/src/")).toEqual({
      name: "src",
      directory: "packages/web-server",
    });
  });

  it("supports multi-token and alias/keyword matching across resources", () => {
    expect(
      scoreSearchMatch("git diff", "Git Changes", ["Inspect diffs and stage hunks"]),
    ).toBeGreaterThan(0);
    expect(scoreSearchMatch("nonexistent", "Git Changes", ["diff"])).toBe(0);

    const sources = sampleSources();
    const settingsRes = buildCommandPaletteResults(sources, "diff", "settings");
    expect(settingsRes.flatItems.map((i) => i.key)).toEqual(["setting:sidebar-tab:git:guide"]);
  });

  it("highlights overlapping and multi-token snippet matches safely", () => {
    const segments = splitHighlightSegments(
      "Updated auth middleware for Auth token refresh",
      "auth token",
    );
    expect(segments).toEqual([
      { text: "Updated ", highlighted: false },
      { text: "auth", highlighted: true },
      { text: " middleware for ", highlighted: false },
      { text: "Auth", highlighted: true },
      { text: " ", highlighted: false },
      { text: "token", highlighted: true },
      { text: " refresh", highlighted: false },
    ]);
  });

  it("keeps highlights in place after a dotted capital I", () => {
    expect(splitHighlightSegments("İzmir ve İstanbul, sonra Ankara", "sonra istanbul")).toEqual([
      { text: "İzmir ve ", highlighted: false },
      { text: "İstanbul", highlighted: true },
      { text: ", ", highlighted: false },
      { text: "sonra", highlighted: true },
      { text: " Ankara", highlighted: false },
    ]);
    expect(scoreSearchMatch("istanbul", "İstanbul")).toBe(scoreSearchMatch("istanbul", "istanbul"));

    // The same letter written as "i" plus a combining dot, as "İ".toLowerCase() returns it.
    expect(scoreSearchMatch("i\u0307stanbul", "İstanbul")).toBeGreaterThan(0);
    expect(splitHighlightSegments("i\u0307zmir ve i\u0307stanbul", "İstanbul")).toEqual([
      { text: "i\u0307zmir ve ", highlighted: false },
      { text: "i\u0307stanbul", highlighted: true },
    ]);
  });

  it("locates a message with a dotted capital I", () => {
    const dom = new JSDOM("<main><p>Ankara</p><p>İzmir ve İstanbul</p></main>");
    const main = dom.window.document.querySelector("main")!;
    expect(findMatchingMessageElement(main, "İstanbul", "")?.textContent).toBe("İzmir ve İstanbul");
  });

  it("sanitizes NUL characters and preserves surrogate pairs at the wire limit", () => {
    expect(sanitizePaletteQuery("ab\0cd")).toBe("abcd");
    const longWithEmoji = `${"a".repeat(PALETTE_QUERY_MAX_CODE_UNITS - 1)}😀`;
    const clamped = sanitizePaletteQuery(longWithEmoji);
    expect(clamped.length).toBe(PALETTE_QUERY_MAX_CODE_UNITS - 1);
  });
});

describe("global search keyboard navigation and scope cycling", () => {
  it("wraps selection index smoothly at list boundaries and handles empty lists", () => {
    expect(stepSelectionIndex(0, -1, 4)).toBe(3);
    expect(stepSelectionIndex(3, 1, 4)).toBe(0);
    expect(stepSelectionIndex(1, 1, 4)).toBe(2);
    expect(stepSelectionIndex(-1, 1, 4)).toBe(0);
    expect(stepSelectionIndex(-1, -1, 4)).toBe(3);
    expect(stepSelectionIndex(0, 1, 0)).toBe(-1);
  });

  it("cycles across the 5 scopes forward on Tab and backward on Shift+Tab", () => {
    let current = COMMAND_PALETTE_SCOPES[0];
    for (let i = 1; i < COMMAND_PALETTE_SCOPES.length; i += 1) {
      current = stepScope(current, 1);
      expect(current).toBe(COMMAND_PALETTE_SCOPES[i]);
    }
    expect(stepScope(current, 1)).toBe("all");
    expect(stepScope("all", -1)).toBe("settings");
  });

  it("maps ArrowUp/Down, Ctrl+N/P, Tab/Shift+Tab, Enter, and Escape accurately", () => {
    expect(resolvePaletteKeyAction({ key: "ArrowDown" }, false)).toEqual({
      type: "move",
      delta: 1,
    });
    expect(resolvePaletteKeyAction({ key: "ArrowUp" }, false)).toEqual({
      type: "move",
      delta: -1,
    });
    expect(resolvePaletteKeyAction({ key: "n", ctrlKey: true }, false)).toEqual({
      type: "move",
      delta: 1,
    });
    expect(resolvePaletteKeyAction({ key: "p", ctrlKey: true }, false)).toEqual({
      type: "move",
      delta: -1,
    });
    expect(resolvePaletteKeyAction({ key: "Tab" }, false)).toEqual({
      type: "scope",
      direction: 1,
    });
    expect(resolvePaletteKeyAction({ key: "Tab", shiftKey: true }, false)).toEqual({
      type: "scope",
      direction: -1,
    });
    expect(resolvePaletteKeyAction({ key: "Enter" }, false)).toEqual({ type: "confirm" });
    expect(resolvePaletteKeyAction({ key: "Escape" }, false)).toEqual({ type: "close" });
  });
});

describe("global search CJK IME guard and Web Mod+K boundaries", () => {
  it("suppresses Enter, Arrow, Tab, and Escape during active or post-composition IME window", () => {
    let now = 10_000;
    const guard = createImeGuard({ now: () => now });

    expect(resolvePaletteKeyAction({ key: "Enter", isComposing: true }, false)).toEqual({
      type: "none",
    });
    expect(resolvePaletteKeyAction({ key: "Enter", keyCode: 229 }, false)).toEqual({
      type: "none",
    });

    guard.onCompositionStart();
    expect(resolvePaletteKeyAction({ key: "Enter" }, guard.isComposing({ keyCode: 13 }))).toEqual({
      type: "none",
    });
    expect(
      resolvePaletteKeyAction({ key: "ArrowDown" }, guard.isComposing({ keyCode: 40 })),
    ).toEqual({ type: "none" });

    // Late Enter fired right after compositionend in Safari/WKWebView must also be ignored.
    guard.onCompositionEnd();
    now += DEFAULT_POST_COMPOSITION_WINDOW_MS - 1;
    expect(resolvePaletteKeyAction({ key: "Enter" }, guard.isComposing({ keyCode: 13 }))).toEqual({
      type: "none",
    });

    now += 1;
    expect(resolvePaletteKeyAction({ key: "Enter" }, guard.isComposing({ keyCode: 13 }))).toEqual({
      type: "confirm",
    });
  });

  it("triggers Web Mod+K only on the platform primary modifier and respects terminal and modal ownership", () => {
    const baseGesture = {
      code: "KeyK",
      control: false,
      alt: false,
      shift: false,
      meta: true,
      repeat: false,
      composing: false,
      defaultPrevented: false,
    };

    expect(shouldTriggerWebModK(baseGesture, { region: "page", modal: null }, "macos")).toBe(true);
    expect(shouldTriggerWebModK(baseGesture, { region: "editable", modal: null }, "macos")).toBe(
      true,
    );
    expect(
      shouldTriggerWebModK(
        baseGesture,
        { region: "editable", modal: COMMAND_PALETTE_MODAL_ID },
        "macos",
      ),
    ).toBe(true);

    // Do not hijack terminal Ctrl+K/Cmd+K or unrelated foreground modals or IME composing.
    expect(shouldTriggerWebModK(baseGesture, { region: "terminal", modal: null }, "macos")).toBe(
      false,
    );
    expect(shouldTriggerWebModK(baseGesture, { region: "page", modal: "settings" }, "macos")).toBe(
      false,
    );
    expect(
      shouldTriggerWebModK(
        { ...baseGesture, composing: true },
        { region: "editable", modal: null },
        "macos",
      ),
    ).toBe(false);
    expect(
      shouldTriggerWebModK(
        { ...baseGesture, defaultPrevented: true },
        { region: "page", modal: null },
        "macos",
      ),
    ).toBe(false);

    // Windows / Linux require Ctrl+K, not Meta+K.
    expect(shouldTriggerWebModK(baseGesture, { region: "page", modal: null }, "windows")).toBe(
      false,
    );
    expect(
      shouldTriggerWebModK(
        { ...baseGesture, meta: false, control: true },
        { region: "page", modal: null },
        "windows",
      ),
    ).toBe(true);
    expect(
      shouldTriggerWebModK(
        { ...baseGesture, meta: false, control: true },
        { region: "page", modal: null },
        "linux",
      ),
    ).toBe(true);
  });

  it("tracks open/close/toggle and notice transitions cleanly in the controller store", () => {
    const ctrl = createCommandPaletteController();
    expect(ctrl.state.getSnapshot().open).toBe(false);
    expect(ctrl.notice.getSnapshot()).toBeNull();
    ctrl.open("projects");
    expect(ctrl.state.getSnapshot()).toEqual({ open: true, initialScope: "projects", openSeq: 1 });
    ctrl.toggle();
    expect(ctrl.state.getSnapshot().open).toBe(false);
    ctrl.toggle("threads");
    expect(ctrl.state.getSnapshot()).toEqual({ open: true, initialScope: "threads", openSeq: 2 });
    ctrl.showNotice("Unarchive failed");
    expect(ctrl.notice.getSnapshot()).toEqual({ seq: 1, text: "Unarchive failed" });
    ctrl.clearNotice();
    expect(ctrl.notice.getSnapshot()).toBeNull();
  });

  it("locates user-style bubble messages and avoids highlighting wrong messages when messageId is supplied", () => {
    const dom = new JSDOM(`
      <div data-conversation-session="sess-1">
        <div data-chat-flow-kind="assistant-step" data-message-id="msg-a">
          <div data-selection-answer='["a"]'>
            <p>Short go token in an unrelated assistant reply.</p>
          </div>
        </div>
        <div data-chat-flow-kind="user" data-message-id="msg-u">
          <div>
            <div data-user-bubble="">
              <div>Please check go module cache cleanup</div>
            </div>
          </div>
        </div>
      </div>
    `);
    const container = dom.window.document.querySelector("[data-conversation-session='sess-1']");
    expect(container).not.toBeNull();

    // Even when query is a short token ("go") also present in an assistant block,
    // providing messageId="msg-u" targets the exact user bubble instead of the assistant <p>.
    const userMatch = findMatchingMessageElement(
      container!,
      "go",
      "Please check go module cache cleanup",
      "msg-u",
    );
    expect(userMatch?.hasAttribute("data-user-bubble")).toBe(true);

    // Without messageId, the locator still finds UserStyleBubble div/span structures.
    const fallbackUserMatch = findMatchingMessageElement(
      container!,
      "module cache",
      "Please check go module cache cleanup",
    );
    expect(fallbackUserMatch?.hasAttribute("data-user-bubble")).toBe(true);

    // When target messageId is not mounted yet, do not falsely highlight another message.
    const pendingMount = findMatchingMessageElement(container!, "go", "go", "msg-missing");
    expect(pendingMount).toBeNull();
  });
});
