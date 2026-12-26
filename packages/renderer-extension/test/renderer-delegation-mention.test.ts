// @vitest-environment jsdom
import { stripDelegationMentions } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DELEGATION_MENTION_MENU_SELECTOR,
  DELEGATION_MENTION_STYLE_SELECTOR,
  filterDelegationCommands,
  filterDelegationRoles,
  filterDelegationTargets,
  findDelegationTrigger,
  harnessCommandDisplayName,
  installRendererDelegationMention,
  type RendererDelegationRoleTarget,
} from "../src/renderer-delegation-mention.js";
import { isSafeRoleAvatarDataUrl } from "../src/renderer-delegation-role-mention.js";
import { mutationMayAffectComposer } from "../src/renderer-binding-probe.js";

describe("delegation mention trigger", () => {
  it("detects # at a word start or after CJK text before the caret", () => {
    expect(findDelegationTrigger("#")).toEqual({ query: "", start: 0 });
    expect(findDelegationTrigger("please #cla")).toEqual({ query: "cla", start: 7 });
    for (const [text, query, start] of [
      ["请#", "", 1],
      ["帮我，#cla", "cla", 3],
      ["「#cla", "cla", 1],
      ["カタカナで#cla", "cla", 5],
      ["ラー#cla", "cla", 2],
      ["\u{20000}#cla", "cla", 2],
      ["＃", "", 0],
      ["请＃cla", "cla", 1],
      ["```py\nx\n```\n#cla", "cla", 12],
      ["```foo```\n#cla", "cla", 10],
      ["```foo``` #cla", "cla", 10],
      ["use `a` #cla", "cla", 8],
      ["use \\` literal #cla", "cla", 15],
      ["use \\\\\\` literal #cla", "cla", 17],
      ["`a\\` #cla", "cla", 5],
      ["`alpha\nbeta` #cla", "cla", 13],
      ["`alpha\n\n#cla", "cla", 8],
      ["`alpha\n```py\n```\n#cla", "cla", 17],
    ] as const) {
      expect(findDelegationTrigger(text), text).toEqual({ query, start });
    }
  });

  it("ignores # inside words, issue numbers, finished tokens and Markdown code", () => {
    expect(findDelegationTrigger("a#cla")).toBeNull();
    expect(findDelegationTrigger("fix #123")).toBeNull();
    expect(findDelegationTrigger("#claude ")).toBeNull();
    for (const text of [
      "C#",
      "issue#12",
      "&#39;",
      "x/#a",
      "한국어#cla",
      "Ａ#cla",
      "１#cla",
      "·#cla",
      "##",
      "＃＃",
      "#＃",
      "＃#",
      "fix ＃123",
      "```py\n#cla",
      "~~~\n#",
      "~~~foo~~~\n#cla",
      "```#",
      "use `#cla",
      "use \\\\`code #cla",
      "`alpha\n#cla",
      "`alpha\n  #cla",
    ]) {
      expect(findDelegationTrigger(text), text).toBeNull();
    }
  });
});

describe("delegation target filtering", () => {
  const targets = [
    { agent: "codex", label: "Codex" },
    { agent: "claude-code", label: "Claude Code" },
    { agent: "omp", label: "Oh My Pi" },
  ] as const;

  it("prefers prefix matches over substring matches", () => {
    expect(filterDelegationTargets(targets, "c").map(({ agent }) => agent)).toEqual([
      "codex",
      "claude-code",
    ]);
    expect(filterDelegationTargets(targets, "pi").map(({ agent }) => agent)).toEqual(["omp"]);
    expect(filterDelegationTargets(targets, "")).toHaveLength(3);
    expect(filterDelegationTargets(targets, "zzz")).toEqual([]);
  });
});

describe("delegation command filtering", () => {
  const commands = [
    { id: "compact", invocation: "/compact", label: "Compact", argumentMode: "text" },
    { id: "init", invocation: "/init", label: "Init", argumentMode: "none" },
    { id: "recap", invocation: "/recap", label: "Session recap", argumentMode: "none" },
  ] as unknown as Parameters<typeof filterDelegationCommands>[0];

  it("matches invocations with or without the slash and labels", () => {
    expect(filterDelegationCommands(commands, "").map(({ id }) => id)).toEqual([
      "compact",
      "init",
      "recap",
    ]);
    expect(filterDelegationCommands(commands, "/in").map(({ id }) => id)).toEqual(["init"]);
    expect(filterDelegationCommands(commands, "session").map(({ id }) => id)).toEqual(["recap"]);
    expect(filterDelegationCommands(commands, "c").map(({ id }) => id)).toEqual([
      "compact",
      "recap",
    ]);
  });
});

describe("Harness command display names", () => {
  it("humanizes slugs and keeps readable labels", () => {
    expect(harnessCommandDisplayName("/skill:writing-for-agents")).toBe("Writing For Agents");
    expect(harnessCommandDisplayName("frontend-design:frontend-design")).toBe("Frontend Design");
    expect(harnessCommandDisplayName("code_review")).toBe("Code Review");
    expect(harnessCommandDisplayName("Initialize CLAUDE.md")).toBe("Initialize CLAUDE.md");
    expect(harnessCommandDisplayName("压缩上下文")).toBe("压缩上下文");
  });
});

describe("installRendererDelegationMention hot-path optimizations", () => {
  const disposers: (() => void)[] = [];

  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  function setupEditor(text: string) {
    const element = document.createElement("div");
    element.setAttribute("contenteditable", "true");
    element.textContent = text;
    document.body.append(element);
    const node = element.firstChild as Text;
    const selection = document.getSelection();
    if (!selection) throw new Error("Missing selection");
    selection.setBaseAndExtent(node, text.length, node, text.length);
    return { element, node };
  }

  it("coalesces same-frame input/selectionchange, skips DOM rebuild on sameQuery with unchanged catalog, and only scrolls on activeIndex change", () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });

    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    const { element } = setupEditor("#c");
    const targets = [
      { agent: "codex" as const, label: "Codex" },
      { agent: "claude-code" as const, label: "Claude Code" },
    ];
    let currentTargets = targets;

    const menu = installRendererDelegationMention(document, {
      readTargets: () => currentTargets.map((item) => ({ ...item })),
      isComposerEditor: () => true,
      readLocale: () => "en",
      anchorForEditor: () => element,
      readCommands: () => null,
    });
    disposers.push(() => menu.dispose());

    const listbox = document.querySelector(
      "[data-codexhost-delegation-mention-menu] [role=listbox]",
    );
    if (!listbox) throw new Error("Missing listbox");
    const replaceSpy = vi.spyOn(listbox, "replaceChildren");

    // Initial input renders once; initial activeIndex stays 0 so scrollIntoView is not called.
    element.dispatchEvent(new Event("input", { bubbles: true }));
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).not.toHaveBeenCalled();

    // Same-frame selectionchange coalesces into the scheduled frame, and when flushed
    // with the same query and unchanged catalog it skips rebuilding DOM completely.
    document.dispatchEvent(new Event("selectionchange"));
    document.dispatchEvent(new Event("selectionchange"));
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    for (const cb of rafCallbacks.splice(0)) cb(16);
    expect(replaceSpy).toHaveBeenCalledTimes(1);

    // Explicit refresh with unchanged catalog also skips render.
    menu.refresh();
    expect(replaceSpy).toHaveBeenCalledTimes(1);

    // Catalog change with sameQuery does re-render.
    currentTargets = [...targets, { agent: "claude-code" as const, label: "Claude Code 2" }];
    menu.refresh();
    expect(replaceSpy).toHaveBeenCalledTimes(2);
    expect(scrollIntoView).not.toHaveBeenCalled();

    // Keyboard navigation changes activeIndex -> scrollIntoView runs once.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", cancelable: true }));
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });
});

describe("mutationMayAffectComposer delegation mention filtering", () => {
  afterEach(() => {
    document.body.replaceChildren();
    document.head.replaceChildren();
  });

  it("ignores mutations inside or mounting the injected delegation mention menu and style", () => {
    const menu = document.createElement("div");
    menu.setAttribute("data-codexhost-delegation-mention-menu", "true");
    const option = document.createElement("div");
    option.setAttribute("role", "option");
    menu.append(option);
    document.body.append(menu);

    const style = document.createElement("style");
    style.setAttribute("data-codexhost-delegation-mention-style", "true");
    document.head.append(style);

    const makeMutation = (overrides: Partial<MutationRecord>): MutationRecord =>
      ({
        type: "childList",
        target: menu,
        addedNodes: [] as unknown as NodeList,
        removedNodes: [] as unknown as NodeList,
        attributeName: null,
        ...overrides,
      }) as MutationRecord;

    expect(mutationMayAffectComposer(makeMutation({ target: menu }))).toBe(false);
    expect(
      mutationMayAffectComposer(
        makeMutation({ target: option, type: "attributes", attributeName: "aria-selected" }),
      ),
    ).toBe(false);
    expect(mutationMayAffectComposer(makeMutation({ target: style, type: "childList" }))).toBe(
      false,
    );
    expect(
      mutationMayAffectComposer(
        makeMutation({
          target: document.body,
          addedNodes: [menu] as unknown as NodeList,
        }),
      ),
    ).toBe(false);

    // Unrelated DOM nodes on document.body still trigger Composer checks.
    const unrelated = document.createElement("div");
    expect(
      mutationMayAffectComposer(
        makeMutation({
          target: document.body,
          addedNodes: [unrelated] as unknown as NodeList,
        }),
      ),
    ).toBe(true);

    // Streaming updates inside .thread-scroll-container are ignored unless a composer is added/removed.
    const scrollContainer = document.createElement("div");
    scrollContainer.className = "thread-scroll-container";
    document.body.append(scrollContainer);
    const streamChunk = document.createElement("span");
    expect(
      mutationMayAffectComposer(
        makeMutation({
          target: scrollContainer,
          addedNodes: [streamChunk] as unknown as NodeList,
        }),
      ),
    ).toBe(false);
    const composer = document.createElement("div");
    composer.setAttribute("data-codex-composer-root", "true");
    expect(
      mutationMayAffectComposer(
        makeMutation({
          target: scrollContainer,
          addedNodes: [composer] as unknown as NodeList,
        }),
      ),
    ).toBe(true);
  });

  it("does not mutate the closed mention menu or invoke onClose during ordinary typing", () => {
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    const text = document.createTextNode("hello world");
    editor.append(text);
    document.body.append(editor);

    const onClose = vi.fn();
    const isComposerEditor = vi.fn(() => true);
    const control = installRendererDelegationMention(document, {
      readTargets: () => [{ agent: "codex", label: "Codex" }],
      isComposerEditor,
      readLocale: () => "en",
      anchorForEditor: () => editor,
      readCommands: () => null,
      onClose,
    });
    const list = document.querySelector<HTMLElement>(
      '[data-codexhost-delegation-mention-menu] [role="listbox"]',
    );
    expect(list).not.toBeNull();
    const replaceSpy = vi.spyOn(list as HTMLElement, "replaceChildren");
    try {
      const selection = document.getSelection();
      const range = document.createRange();
      range.setStart(text, text.data.length);
      range.collapse(true);
      selection?.removeAllRanges();
      selection?.addRange(range);

      editor.dispatchEvent(new Event("input", { bubbles: true }));
      expect(replaceSpy).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(isComposerEditor).not.toHaveBeenCalled();
    } finally {
      replaceSpy.mockRestore();
      control.dispose();
    }
  });
});

describe("delegation role filtering", () => {
  const roles: readonly RendererDelegationRoleTarget[] = [
    {
      slug: "reviewer",
      name: "代码审查员",
      description: "高信噪比静态代码审查，严控误报。",
      harnessId: "pi",
      harnessLabel: "Pi",
      avatar: "builtin:reviewer-otter",
    },
    {
      slug: "frontend-designer",
      name: "前端设计师",
      description: "专注独特视觉与交互设计，也做 UI review。",
      harnessId: "antigravity-cli",
      harnessLabel: "Antigravity CLI",
      avatar: "builtin:frontend-otter",
    },
    {
      slug: "custom-otter",
      name: "Custom Otter",
      description: "Uses a curated custom portrait.",
      harnessId: "codex",
      harnessLabel: "Codex",
      avatar: "custom:otter.png",
    },
  ];

  it("matches roles only by name or slug with prefix priority, ignoring description and Harness", () => {
    expect(filterDelegationRoles(roles, "").map(({ slug }) => slug)).toEqual([
      "reviewer",
      "frontend-designer",
      "custom-otter",
    ]);
    // Prefix on slug (`reviewer`) matches, while description (`UI review`) is ignored.
    expect(filterDelegationRoles(roles, "rev").map(({ slug }) => slug)).toEqual(["reviewer"]);
    expect(filterDelegationRoles(roles, "前端").map(({ slug }) => slug)).toEqual([
      "frontend-designer",
    ]);
    // Substring on name/slug still matches, ranked behind prefix matches.
    expect(filterDelegationRoles(roles, "designer").map(({ slug }) => slug)).toEqual([
      "frontend-designer",
    ]);
    // Description and underlying Harness ID/label are never matched.
    expect(filterDelegationRoles(roles, "误报")).toEqual([]);
    expect(filterDelegationRoles(roles, "antigravity")).toEqual([]);
    expect(filterDelegationRoles(roles, "codex")).toEqual([]);
    expect(filterDelegationRoles(roles, "pi")).toEqual([]);
    expect(filterDelegationRoles(roles, "not-found")).toEqual([]);
  });
});

describe("delegation mention roles section and selection", () => {
  const disposers: (() => void)[] = [];

  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
    delete (window as unknown as { __codexhostDesktopRoleAvatarUrlV1?: unknown })
      .__codexhostDesktopRoleAvatarUrlV1;
    delete (window as unknown as { __codexhostBuiltinRoleAvatarsV1?: unknown })
      .__codexhostBuiltinRoleAvatarsV1;
    document.body.replaceChildren();
    document.head.replaceChildren();
    vi.restoreAllMocks();
  });

  function setupEditor(text: string) {
    const element = document.createElement("div");
    element.setAttribute("contenteditable", "true");
    element.textContent = text;
    document.body.append(element);
    const node = element.firstChild as Text;
    const selection = document.getSelection();
    if (!selection) throw new Error("Missing selection");
    selection.setBaseAndExtent(node, text.length, node, text.length);
    return { element, node };
  }

  function attachNativeController(editor: HTMLElement, text: string) {
    const nodeType = { name: "agentMention" };
    const insertMentionNodeInRange = vi.fn();
    const controller = {
      view: {
        dom: editor,
        state: {
          doc: {
            textBetween: (from: number, to: number) => text.slice(from, to),
          },
          schema: { nodes: { agentMention: nodeType } },
          selection: { from: text.length, to: text.length },
          tr: {
            delete: vi.fn(),
            insertText: vi.fn(),
          },
        },
        posAtDOM: (_node: Node, offset: number) => offset,
        dispatch: vi.fn(),
      },
      insertMentionNodeInRange,
    };
    (editor as unknown as Record<string, unknown>).__reactFiber$test = {
      memoizedProps: { composerController: controller },
      return: null,
    };
    return { nodeType, insertMentionNodeInRange };
  }

  const sampleRoles: readonly RendererDelegationRoleTarget[] = [
    {
      slug: "reviewer",
      name: "代码审查员",
      description: "高信噪比静态代码审查",
      harnessId: "pi",
      harnessLabel: "Pi",
      avatar: "builtin:reviewer-otter",
    },
    {
      slug: "custom-otter",
      name: "Custom [Otter]",
      description: "Uses a curated custom portrait.",
      harnessId: "codex",
      harnessLabel: "Codex",
      avatar: "custom:otter.png",
    },
  ];

  it("renders Roles above Agents with avatar portraits, SVG fallback, descriptions, and Harness labels", () => {
    const portraitUrl = "data:image/webp;base64,UklGRh4AAABXRUJQ";
    (
      window as unknown as {
        __codexhostDesktopRoleAvatarUrlV1?: (avatar: string) => string;
      }
    ).__codexhostDesktopRoleAvatarUrlV1 = (avatar: string) =>
      avatar === "builtin:reviewer-otter" ? portraitUrl : "";

    const { element } = setupEditor("#");
    const menu = installRendererDelegationMention(document, {
      readRoles: () => sampleRoles,
      readTargets: () => [
        { agent: "codex", label: "Codex" },
        { agent: "pi", label: "Pi" },
      ],
      isComposerEditor: () => true,
      readLocale: () => "zh-CN",
      anchorForEditor: () => element,
      readCommands: () => null,
    });
    disposers.push(() => menu.dispose());

    element.dispatchEvent(new Event("input", { bubbles: true }));

    const listbox = document.querySelector<HTMLElement>(
      `${DELEGATION_MENTION_MENU_SELECTOR} [role="listbox"]`,
    );
    expect(listbox).not.toBeNull();
    const headers = [...(listbox?.querySelectorAll("[data-codexhost-source]") ?? [])].map(
      (source) => source.parentElement?.firstElementChild?.textContent,
    );
    expect(headers).toEqual(["角色", "委派给 Agent"]);

    const options = [...(listbox?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
    expect(options).toHaveLength(4);

    // Built-in avatar uses circular <img>, description, and Harness label.
    const firstRole = options[0];
    expect(firstRole?.querySelector("[data-role-slug]")?.getAttribute("data-role-slug")).toBe(
      "reviewer",
    );
    expect(firstRole?.querySelector<HTMLImageElement>("img")?.src).toBe(portraitUrl);
    expect(firstRole?.querySelector("[data-role-description]")?.textContent).toBe(
      "高信噪比静态代码审查",
    );
    expect(firstRole?.querySelector("[data-role-harness]")?.textContent).toBe("Pi");

    // Unresolved custom avatar falls back to a crisp inline SVG badge (never text initials).
    const secondRole = options[1];
    expect(secondRole?.querySelector("img")).toBeNull();
    expect(secondRole?.querySelector("svg")).not.toBeNull();
    expect(secondRole?.querySelector("[data-role-harness]")?.textContent).toBe("Codex");

    // Chip stylesheet styles role carriers with default badge icon and equal-specificity
    // per-role portrait override placed AFTER the default rule so the portrait always wins.
    const styleText =
      document.querySelector<HTMLStyleElement>(DELEGATION_MENTION_STYLE_SELECTOR)?.textContent ??
      "";
    const defaultRule =
      '[agent-mention-path^="subagent://codexhost-role/"][agent-mention-display-name]::before';
    const overrideRule =
      '[agent-mention-path="subagent://codexhost-role/reviewer"][agent-mention-display-name]::before';
    expect(styleText).toContain(defaultRule);
    expect(styleText).toContain(overrideRule);
    expect(styleText.indexOf(overrideRule)).toBeGreaterThan(styleText.indexOf(defaultRule));
    expect(styleText).toContain(portraitUrl);
  });

  it("syncs builtin and custom role chip styles eagerly while menu is closed without requiring desktop-surfaces", () => {
    const builtinUrl = "data:image/webp;base64,UklGRh4AAABXRUJQ";
    const customUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
    (
      window as unknown as {
        __codexhostBuiltinRoleAvatarsV1?: Readonly<Record<string, string>>;
      }
    ).__codexhostBuiltinRoleAvatarsV1 = { "reviewer-otter": builtinUrl };

    let loadedRoles: readonly RendererDelegationRoleTarget[] = [];
    const menu = installRendererDelegationMention(document, {
      readRoles: () => loadedRoles,
      readTargets: () => [],
      isComposerEditor: () => true,
      readLocale: () => "zh-CN",
      anchorForEditor: () => document.body,
      readCommands: () => null,
    });
    disposers.push(() => menu.dispose());

    // Before roles arrive, no style element is mounted.
    menu.syncStyles();
    expect(document.querySelector(DELEGATION_MENTION_STYLE_SELECTOR)).toBeNull();

    // Once roles + custom avatar arrive asynchronously, syncStyles updates chip rules immediately
    // even though the `#` menu has never been opened and __codexhostDesktopRoleAvatarUrlV1 is absent.
    loadedRoles = [
      {
        slug: "reviewer",
        name: "代码审查员",
        description: "静态代码审查",
        harnessId: "pi",
        harnessLabel: "Pi",
        avatar: "builtin:reviewer-otter",
      },
      {
        slug: "custom-otter",
        name: "Custom Otter",
        description: "Custom portrait",
        harnessId: "codex",
        harnessLabel: "Codex",
        avatar: "custom:otter.png",
        avatarUrl: customUrl,
      },
    ];
    menu.syncStyles();

    const styleText =
      document.querySelector<HTMLStyleElement>(DELEGATION_MENTION_STYLE_SELECTOR)?.textContent ??
      "";
    expect(styleText).toContain(
      `[agent-mention-path="subagent://codexhost-role/reviewer"][agent-mention-display-name]::before{background:url("${builtinUrl}")`,
    );
    expect(styleText).toContain(
      `[agent-mention-path="subagent://codexhost-role/custom-otter"][agent-mention-display-name]::before{background:url("${customUrl}")`,
    );

    expect(isSafeRoleAvatarDataUrl(builtinUrl)).toBe(true);
    expect(isSafeRoleAvatarDataUrl(customUrl)).toBe(true);
    expect(isSafeRoleAvatarDataUrl("data:image/svg+xml;base64,PHN2Zz4=")).toBe(false);
    expect(isSafeRoleAvatarDataUrl("javascript:alert(1)")).toBe(false);
  });

  it("omits the Roles section when no roles are configured", () => {
    const { element } = setupEditor("#");
    const menu = installRendererDelegationMention(document, {
      readRoles: () => [],
      readTargets: () => [{ agent: "codex", label: "Codex" }],
      isComposerEditor: () => true,
      readLocale: () => "en",
      anchorForEditor: () => element,
      readCommands: () => null,
    });
    disposers.push(() => menu.dispose());

    element.dispatchEvent(new Event("input", { bubbles: true }));

    const listbox = document.querySelector<HTMLElement>(
      `${DELEGATION_MENTION_MENU_SELECTOR} [role="listbox"]`,
    );
    const headers = [...(listbox?.querySelectorAll("[data-codexhost-source]") ?? [])].map(
      (source) => source.parentElement?.firstElementChild?.textContent,
    );
    expect(headers).toEqual(["Delegate to agent"]);
    expect(listbox?.querySelectorAll('[role="option"]')).toHaveLength(1);
  });

  it("keeps the menu open for role-only queries and inserts a native role agentMention chip on keyboard Enter", () => {
    const text = "帮我找 #审查";
    const { element } = setupEditor(text);
    const { nodeType, insertMentionNodeInRange } = attachNativeController(element, text);

    const menu = installRendererDelegationMention(document, {
      readRoles: () => sampleRoles,
      readTargets: () => [{ agent: "codex", label: "Codex" }],
      isComposerEditor: () => true,
      readLocale: () => "zh-CN",
      anchorForEditor: () => element,
      readCommands: () => null,
    });
    disposers.push(() => menu.dispose());

    element.dispatchEvent(new Event("input", { bubbles: true }));

    const options = document.querySelectorAll(
      `${DELEGATION_MENTION_MENU_SELECTOR} [role="option"]`,
    );
    expect(options).toHaveLength(1);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));

    expect(insertMentionNodeInRange).toHaveBeenCalledWith(
      nodeType,
      {
        conversationId: null,
        name: "代码审查员",
        displayName: "代码审查员",
        path: "subagent://codexhost-role/reviewer",
      },
      4,
      text.length,
      true,
    );
  });

  it("does not intercept IME composition keys or WebKit keyCode 229 commit Enter while the menu is open", () => {
    const text = "帮我找 #审查";
    const { element } = setupEditor(text);
    const { insertMentionNodeInRange } = attachNativeController(element, text);

    const menu = installRendererDelegationMention(document, {
      readRoles: () => sampleRoles,
      readTargets: () => [{ agent: "codex", label: "Codex" }],
      isComposerEditor: () => true,
      readLocale: () => "zh-CN",
      anchorForEditor: () => element,
      readCommands: () => null,
    });
    disposers.push(() => menu.dispose());

    element.dispatchEvent(new Event("input", { bubbles: true }));
    expect(
      document.querySelectorAll(`${DELEGATION_MENTION_MENU_SELECTOR} [role="option"]`),
    ).toHaveLength(1);

    // 1. Active composition tracked via compositionstart (even if isComposing is false).
    element.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    const duringCompEnter = new KeyboardEvent("keydown", { key: "Enter", cancelable: true });
    window.dispatchEvent(duringCompEnter);
    expect(duringCompEnter.defaultPrevented).toBe(false);
    const duringCompArrow = new KeyboardEvent("keydown", { key: "ArrowDown", cancelable: true });
    window.dispatchEvent(duringCompArrow);
    expect(duringCompArrow.defaultPrevented).toBe(false);
    expect(insertMentionNodeInRange).not.toHaveBeenCalled();

    // 2. Post-compositionend WebKit/macOS IME commit keydown with keyCode 229.
    element.dispatchEvent(new Event("compositionend", { bubbles: true }));
    const webkitCommitEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      keyCode: 229,
      cancelable: true,
    });
    window.dispatchEvent(webkitCommitEnter);
    expect(webkitCommitEnter.defaultPrevented).toBe(false);
    expect(insertMentionNodeInRange).not.toHaveBeenCalled();

    // 3. Process key from IME.
    const processKey = new KeyboardEvent("keydown", { key: "Process", cancelable: true });
    window.dispatchEvent(processKey);
    expect(processKey.defaultPrevented).toBe(false);

    // 4. Real Enter after composition still picks the highlighted role.
    const realEnter = new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, cancelable: true });
    window.dispatchEvent(realEnter);
    expect(realEnter.defaultPrevented).toBe(true);
    expect(insertMentionNodeInRange).toHaveBeenCalledTimes(1);
  });

  it("sanitizes link-breaking role labels on click selection and falls back to the canonical carrier link when no native controller exists", async () => {
    // 1) Native controller path: brackets in role name are sanitized for valid Markdown serialization.
    const nativeText = "#custom";
    const nativeSetup = setupEditor(nativeText);
    const { nodeType, insertMentionNodeInRange } = attachNativeController(
      nativeSetup.element,
      nativeText,
    );

    const nativeMenu = installRendererDelegationMention(document, {
      readRoles: () => sampleRoles,
      readTargets: () => [],
      isComposerEditor: () => true,
      readLocale: () => "en",
      anchorForEditor: () => nativeSetup.element,
      readCommands: () => null,
    });
    disposers.push(() => nativeMenu.dispose());

    nativeSetup.element.dispatchEvent(new Event("input", { bubbles: true }));
    const roleOption = document.querySelector<HTMLElement>(
      `${DELEGATION_MENTION_MENU_SELECTOR} [role="option"]`,
    );
    expect(roleOption).not.toBeNull();
    roleOption?.click();

    expect(insertMentionNodeInRange).toHaveBeenCalledWith(
      nodeType,
      {
        conversationId: null,
        name: "Custom Otter",
        displayName: "Custom Otter",
        path: "subagent://codexhost-role/custom-otter",
      },
      0,
      nativeText.length,
      true,
    );
    nativeMenu.dispose();

    // 2) Fallback path without native controller: inserts canonical carrier link parsed by Host rewrite.
    const fallbackText = "#rev";
    const fallbackSetup = setupEditor(fallbackText);
    let insertedText = "";
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn((command: string, _showUi?: boolean, value?: string) => {
        if (command === "insertText" && typeof value === "string") insertedText = value;
        return true;
      }),
    });

    const fallbackMenu = installRendererDelegationMention(document, {
      readRoles: () => sampleRoles,
      readTargets: () => [],
      isComposerEditor: () => true,
      readLocale: () => "zh-CN",
      anchorForEditor: () => fallbackSetup.element,
      readCommands: () => null,
    });
    disposers.push(() => fallbackMenu.dispose());

    fallbackSetup.element.dispatchEvent(new Event("input", { bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(insertedText).toBe("[@代码审查员](subagent://codexhost-role/reviewer) ");
    expect(stripDelegationMentions(insertedText)).toEqual({
      text: "@代码审查员 ",
      mentions: [{ roleSlug: "reviewer", label: "代码审查员" }],
    });
  });

  it("isolates qoder and qoder-cn chip CSS selectors, dismisses on Shift+Tab, and supports 3-level Model/Thinking drill-down with retry", async () => {
    const setup = setupEditor("#cla");
    const inspectTarget = vi.fn();
    let failOnce = true;
    inspectTarget.mockImplementation(
      async (
        _editor: HTMLElement,
        target: { agent: string },
        opts?: { readonly refresh?: boolean },
      ) => {
        if (failOnce) {
          failOnce = false;
          return {
            harnessId: target.agent,
            status: "error" as const,
            error: { code: "unavailable", message: "timed out", retryable: true },
          };
        }
        expect(opts?.refresh).toBe(true);
        return {
          harnessId: target.agent,
          status: "ready" as const,
          capabilities: { configuration: { selectModel: true, selectThinkingOption: true } },
          catalog: {
            defaultModel: { id: "claude-opus-4-6" },
            defaultThinkingOptionId: "high",
            thinkingOptions: [
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
            ],
            models: [
              {
                ref: { id: "claude-opus-4-6" },
                label: "Opus 5.5",
                fastModel: { id: "claude-opus-4-6", serviceTier: "priority" as const },
                supportedThinkingOptionIds: ["high", "xhigh"],
              },
              {
                ref: { id: "ollama/qwen2.5:32b" },
                label: "Qwen 2.5 32B",
                supportedThinkingOptionIds: [],
              },
            ],
          },
        };
      },
    );

    const targets = [
      {
        agent: "qoder" as const,
        label: "Qoder",
        plugin: { icon: "data:image/png;base64,AA==" } as never,
      },
      {
        agent: "qoder-cn" as const,
        label: "Qoder CN",
        plugin: { icon: "data:image/png;base64,BB==" } as never,
      },
      {
        agent: "claude-code" as const,
        label: "Claude Code",
        plugin: { icon: "data:image/png;base64,CC==" } as never,
      },
    ];
    const menu = installRendererDelegationMention(document, {
      readTargets: () => targets,
      inspectTarget,
      readTargetScopeKey: () => "local\0thread:t-1",
      isComposerEditor: () => true,
      readLocale: () => "en",
      anchorForEditor: () => setup.element,
      readCommands: () => null,
    });
    disposers.push(() => menu.dispose());

    // 1. Opening `#cla` does NOT pre-inspect any Harness; chip CSS uses delimiter-anchored prefix.
    setup.element.dispatchEvent(new Event("input", { bubbles: true }));
    expect(inspectTarget).not.toHaveBeenCalled();

    const styleEl = document.querySelector<HTMLStyleElement>(DELEGATION_MENTION_STYLE_SELECTOR);
    expect(styleEl?.textContent).toContain(
      '[agent-mention-path="subagent://codexhost.qoder"]::before,[agent-mention-path^="subagent://codexhost.qoder/"]::before',
    );
    expect(styleEl?.textContent).not.toContain(
      '[agent-mention-path^="subagent://codexhost.qoder"]',
    );
    expect(styleEl?.textContent).toContain(
      '[agent-mention-path="subagent://codexhost.qoder-cn"]::before,[agent-mention-path^="subagent://codexhost.qoder-cn/"]::before',
    );

    // 2. Shift+Tab closes the menu cleanly without picking or drilling.
    const menuEl = document.querySelector<HTMLElement>(DELEGATION_MENTION_MENU_SELECTOR)!;
    expect(menuEl.style.display).toBe("flex");
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, cancelable: true }),
    );
    expect(menuEl.style.display).toBe("none");
    expect(inspectTarget).not.toHaveBeenCalled();

    // 3. Re-open and press ArrowRight to drill into Claude Code -> clears `#cla` to `#` and inspects on demand.
    setup.element.dispatchEvent(new Event("input", { bubbles: true }));
    expect(menuEl.style.display).toBe("flex");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", cancelable: true }));
    expect(inspectTarget).toHaveBeenCalledTimes(1);
    expect(setup.node.data).toBe("#");

    // Wait for first (failed) inspect promise -> shows Retry row.
    await new Promise((resolve) => setTimeout(resolve, 20));
    menu.refresh();
    const afterFailOptions = [...menuEl.querySelectorAll<HTMLElement>('[role="option"]')].map(
      (el) => el.textContent ?? "",
    );
    expect(afterFailOptions.some((text) => text.includes("Retry model catalog"))).toBe(true);

    // 4. Move to Retry row and press Enter -> inspects with refresh: true and renders models.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    menu.refresh();
    expect(inspectTarget).toHaveBeenCalledTimes(2);
    const modelRefs = [...menuEl.querySelectorAll<HTMLElement>("[data-model-ref]")].map((el) =>
      el.getAttribute("data-model-ref"),
    );
    expect(modelRefs).toEqual(["claude-opus-4-6", "claude-opus-4-6~fast", "ollama/qwen2.5:32b"]);

    // 5. Move from Default model -> Opus 5.5 -> ArrowRight enters Thinking -> ArrowLeft steps back -> Tab re-enters -> pick Extra High.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", cancelable: true }));
    const thinkingIds = [...menuEl.querySelectorAll<HTMLElement>("[data-thinking-id]")].map((el) =>
      el.getAttribute("data-thinking-id"),
    );
    expect(thinkingIds).toEqual(["high", "xhigh"]);

    // ArrowLeft on empty query returns to Model level.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", cancelable: true }));
    expect(menuEl.querySelectorAll("[data-model-ref]").length).toBe(3);

    // Re-enter Opus 5.5 with Tab, pick Extra High with Enter -> inserts native chip with model & thinking.
    const { nodeType: finalNodeType, insertMentionNodeInRange: finalInsert } =
      attachNativeController(setup.element, "#");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(finalInsert).toHaveBeenCalledWith(
      finalNodeType,
      {
        conversationId: null,
        name: "Claude Code · Opus 5.5 · Extra High",
        displayName: "Claude Code · Opus 5.5 · Extra High",
        path: "subagent://codexhost.claude-code/m/claude-opus-4-6/t/xhigh",
      },
      0,
      1,
      true,
    );
  });

  it("scopes model cache by composer scope, skips unobserved activeModel thinking, disambiguates colliding labels, and supports digit-leading drill queries", async () => {
    const setup = setupEditor("#");
    let currentScope = "local\0thread:proj-a";
    const inspectTarget = vi.fn(async (_editor: HTMLElement, target: { agent: string }) => ({
      harnessId: target.agent,
      status: "ready" as const,
      capabilities: { configuration: { selectModel: true, selectThinkingOption: true } },
      catalog: {
        thinkingOptionsScope: "activeModel" as const,
        thinkingOptions: [{ id: "high", label: "High" }],
        models:
          currentScope === "local\0thread:proj-a"
            ? [
                {
                  ref: { id: "claude-opus-5-5" },
                  label: "Opus 5.5",
                  supportedThinkingOptionIds: ["high"],
                },
                {
                  ref: { id: "claude-sonnet-4-6" },
                  label: "Sonnet 4.6",
                  // Omitted supportedThinkingOptionIds under activeModel scope must not drill.
                },
                {
                  ref: { id: "provider-a/m1" },
                  label: "Model A (1m)",
                  supportedThinkingOptionIds: [],
                },
                {
                  ref: { id: "provider-b/m2" },
                  label: "Model A [1m]",
                  supportedThinkingOptionIds: [],
                },
              ]
            : [
                {
                  ref: { id: "project-b/custom-model" },
                  label: "Project B Model",
                  supportedThinkingOptionIds: [],
                },
              ],
      },
    }));

    const menu = installRendererDelegationMention(document, {
      readTargets: () => [{ agent: "claude-code" as const, label: "Claude Code" }],
      inspectTarget: inspectTarget as never,
      readTargetScopeKey: () => currentScope,
      isComposerEditor: () => true,
      readLocale: () => "en",
      anchorForEditor: () => setup.element,
      readCommands: () => null,
    });
    disposers.push(() => menu.dispose());

    const menuEl = document.querySelector<HTMLElement>(DELEGATION_MENTION_MENU_SELECTOR)!;

    // 1. Open and drill into Claude Code on proj-a.
    setup.element.dispatchEvent(new Event("input", { bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    menu.refresh();
    expect(inspectTarget).toHaveBeenCalledTimes(1);

    // Unobserved model under activeModel scope has NO drill arrow; Opus 5.5 does.
    const opusRow = menuEl.querySelector<HTMLElement>('[data-model-ref="claude-opus-5-5"]');
    const sonnetRow = menuEl.querySelector<HTMLElement>('[data-model-ref="claude-sonnet-4-6"]');
    expect(opusRow?.querySelector("[data-codexhost-drill]")).not.toBeNull();
    expect(sonnetRow?.querySelector("[data-codexhost-drill]")).toBeNull();

    // Colliding sanitized labels are disambiguated with their model ref.
    const modelARow = menuEl.querySelector<HTMLElement>('[data-model-ref="provider-a/m1"]');
    const modelBRow = menuEl.querySelector<HTMLElement>('[data-model-ref="provider-b/m2"]');
    expect(modelARow?.textContent).toContain("Model A (1m) · provider-a/m1");
    expect(modelBRow?.textContent).toContain("Model A [1m] · provider-b/m2");

    // 2. Typing `#5` while drilled filters `Opus 5.5` instead of closing the menu.
    setup.node.data = "#5";
    document.getSelection()?.setBaseAndExtent(setup.node, 2, setup.node, 2);
    setup.element.dispatchEvent(new Event("input", { bubbles: true }));
    expect(menuEl.style.display).toBe("flex");
    const filteredRefs = [...menuEl.querySelectorAll<HTMLElement>("[data-model-ref]")].map((el) =>
      el.getAttribute("data-model-ref"),
    );
    expect(filteredRefs).toEqual(["claude-opus-5-5"]);

    // 3. Switching composer scope (proj-a -> proj-b) invalidates active drill state and re-inspects.
    setup.node.data = "#";
    document.getSelection()?.setBaseAndExtent(setup.node, 1, setup.node, 1);
    setup.element.dispatchEvent(new Event("input", { bubbles: true }));
    currentScope = "local\0thread:proj-b";
    menu.refresh();
    // Drill state exited back to root Agents menu on scope switch.
    expect(menuEl.querySelector("[data-codexhost-breadcrumb]")).toBeNull();

    // Re-drilling in proj-b inspects again instead of serving proj-a's cached catalog.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    menu.refresh();
    expect(inspectTarget).toHaveBeenCalledTimes(2);
    const projBRefs = [...menuEl.querySelectorAll<HTMLElement>("[data-model-ref]")].map((el) =>
      el.getAttribute("data-model-ref"),
    );
    expect(projBRefs).toEqual(["project-b/custom-model"]);
  });
});
