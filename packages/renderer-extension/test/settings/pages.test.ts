import {
  harnessIdSchema,
  type CodexAccountListResult,
  type CredentialImportsRequest,
  type HarnessAccountInspectResult,
  type HarnessAccountListResult,
  type HarnessAccountSourceListResult,
  type HarnessId,
  type UpdateCheckResult,
  type UpdateStatus,
} from "@codexhost/shared-contracts";
import { assert, describe, expect, it, vi } from "vitest";

vi.mock("../../src/settings/icons.js", () => ({
  createRendererSettingsBrandGlyph: () => ({ classList: { add() {} } }),
  createRendererSettingsIcon: (name: string) => ({
    dataset: { settingsIcon: name },
    classList: { add() {} },
  }),
  isRendererSettingsIconName: () => true,
}));

import { createConsoleConnectionDiagnostics } from "../../src/console/connection-diagnostics.js";
import type { RendererModelClient } from "../../src/renderer-model-client.js";
import { RendererSettingsPageScope } from "../../src/settings/core.js";
import type { CodexSshConnection } from "../../src/codex-ssh-adapter.js";
import type { RemoteConnectionsControl } from "../../src/remote-connections-control.js";
import {
  RENDERER_UPDATE_REQUEST_TIMEOUT_MS,
  RendererUpdateRequestTimeoutError,
} from "../../src/settings/update-request.js";
import {
  defaultImportName,
  mountCredentialImports,
} from "../../src/settings/credential-imports.js";
import { credentialImportChinese } from "../../src/settings/credential-import-messages.js";
import { createHarnessAccounts } from "../../src/settings/harness-accounts.js";
import { createHarnessVersionPanel } from "../../src/settings/harness-version-panel.js";
import { createConnectionUpdates } from "../../src/settings/connection-updates.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";
import {
  CODEXHOST_RELEASES_LATEST_URL,
  createDefaultRendererSettingsPages,
} from "../../src/settings/pages.js";
import type { RendererConnectionDiagnostics } from "../../src/settings/pages.js";
import { createSponsorSettingsPage } from "../../src/settings/sponsor-page.js";

import { pluginDescriptor } from "../../../../tests/fixtures/harness-plugin-descriptors.js";
import { createAgentGroupPreferenceStore } from "../../src/agent-group-preference.js";
import {
  createConnectionsSettingsPage,
  requestConnectionsPageFocus,
} from "../../src/settings/connections-page.js";
import { createHarnessInstallationPanel } from "../../src/settings/harness-installation-panel.js";

class FakeElement {
  readonly children: unknown[] = [];
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, unknown> = {
    setProperty: (name: string, value: string) => {
      this.style[name] = value;
    },
  };
  readonly #listeners = new Map<string, (event?: unknown) => void>();
  className = "";
  readonly classList = {
    add: (...tokens: string[]) => {
      this.className = [
        ...new Set([...this.className.split(/\s+/).filter(Boolean), ...tokens]),
      ].join(" ");
    },
    remove: (...tokens: string[]) => {
      const drop = new Set(tokens);
      this.className = this.className
        .split(/\s+/)
        .filter((token) => Boolean(token) && !drop.has(token))
        .join(" ");
    },
    toggle: (token: string, force?: boolean) => {
      const has = this.classList.contains(token);
      const next = force ?? !has;
      if (next) this.classList.add(token);
      else this.classList.remove(token);
      return next;
    },
    contains: (token: string) => this.className.split(/\s+/u).includes(token),
  };
  hidden = false;
  href = "";
  rel = "";
  target = "";
  textContent = "";
  title = "";
  type = "";
  value = "";
  tabIndex = 0;
  disabled = false;
  checked = false;
  focused = false;
  open = false;
  parent: FakeElement | undefined;
  get isConnected(): boolean {
    return Boolean(this.parent);
  }
  showModal(): void {
    this.open = true;
  }
  close(): void {
    this.open = false;
    this.dispatch("close");
  }
  remove(): void {
    if (this.parent) {
      const index = this.parent.children.indexOf(this);
      if (index >= 0) this.parent.children.splice(index, 1);
    }
    this.parent = undefined;
  }
  querySelector(selector: string): FakeElement | null {
    return (
      descendants(this).find(
        (element) => selector === "[role=alert]" && element.getAttribute("role") === "alert",
      ) ?? null
    );
  }
  scrollLeft = 0;
  scrollTop = 0;
  scrollWidth = 0;
  scrollHeight = 0;
  clientWidth = 0;
  clientHeight = 0;

  get parentElement(): FakeElement | null {
    return this.parent ?? null;
  }

  constructor(
    readonly tagName: string,
    readonly ownerDocument: FakeDocument,
  ) {}

  addEventListener(name: string, listener: (event?: unknown) => void): void {
    this.#listeners.set(name, listener);
  }

  removeEventListener(name: string): void {
    this.#listeners.delete(name);
  }

  append(...children: unknown[]): void {
    for (const child of children) {
      if (child instanceof FakeElement) {
        child.remove();
        child.parent = this;
      }
    }
    this.children.push(...children);
  }

  insertBefore(node: unknown, reference: unknown): unknown {
    if (node instanceof FakeElement) {
      node.remove();
      node.parent = this;
    }
    if (reference === null || reference === undefined) {
      this.children.push(node);
      return node;
    }
    const index = this.children.indexOf(reference);
    if (index >= 0) this.children.splice(index, 0, node);
    else this.children.push(node);
    return node;
  }

  get childElementCount(): number {
    return this.children.filter((child) => child instanceof FakeElement).length;
  }

  dispatch(name: string, event?: unknown): void {
    this.#listeners.get(name)?.(event);
  }

  click(): void {
    if (!this.disabled) this.dispatch("click", new Event("click"));
  }

  focus(): void {
    this.focused = true;
  }

  getRootNode(): FakeDocument {
    return this.ownerDocument;
  }

  scrollBy(options: ScrollToOptions): void {
    this.scrollLeft += Number(options.left ?? 0);
    this.dispatch("scroll");
  }

  scrollIntoView = vi.fn();

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  replaceChildren(...children: unknown[]): void {
    for (const existing of this.children) {
      if (existing instanceof FakeElement) existing.parent = undefined;
    }
    this.children.length = 0;
    this.append(...children);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
}

class FakeDocument {
  readonly clipboardWriteText = vi.fn(async () => undefined);
  readonly defaultView: Window;

  constructor(platform = "MacIntel") {
    this.defaultView = {
      navigator: {
        clipboard: { writeText: this.clipboardWriteText },
        platform,
        userAgent: platform === "Win32" ? "Windows" : "Macintosh",
      },
      setTimeout: vi.fn(() => 0),
      clearTimeout: vi.fn(),
      setInterval: vi.fn(() => 0),
      clearInterval: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as Window;
  }

  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }

  createElementNS(_namespace: string, tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }
}

function descendants(root: FakeElement): FakeElement[] {
  return [
    root,
    ...root.children.flatMap((child) => (child instanceof FakeElement ? descendants(child) : [])),
  ];
}

function visibleNotesText(root: FakeElement): string {
  const parts: string[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === "string") {
      if (node) parts.push(node);
      return;
    }
    if (!(node instanceof FakeElement)) return;
    if (node.children.length === 0) {
      if (node.textContent) parts.push(node.textContent);
      return;
    }
    for (const child of node.children) walk(child);
  };
  walk(root);
  return parts.join(" ");
}

function elementWithClass(root: FakeElement, className: string): FakeElement {
  const element = descendants(root).find((candidate) =>
    candidate.className.split(" ").includes(className),
  );
  if (!element) throw new Error(`Missing .${className}`);
  return element;
}

function updateCheck(status: UpdateStatus | null = null): UpdateCheckResult {
  return {
    currentVersion: "1.2.2",
    installation: "npm",
    latestVersion: "1.2.3",
    updateAvailable: true,
    installationAvailable: true,
    releaseNotes: "Safer updates",
    releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
    status,
    error: null,
  };
}

function updateStatus(
  phase: UpdateStatus["phase"],
  installation: UpdateStatus["installation"] = "npm",
): UpdateStatus {
  return {
    version: "1.2.3",
    installation,
    phase,
    updatedAt: 1_700_000_000,
    error: null,
  };
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

function visibleText(root: FakeElement): string {
  return descendants(root)
    .map(({ textContent }) => textContent)
    .filter(Boolean)
    .join(" ");
}

describe("Credential import controls", () => {
  const source = {
    id: "source-a",
    harnessId: "codex",
    label: "a@example.com",
    provider: "openai-codex" as const,
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 0));
  const buttonNamed = (root: FakeElement, text: string): FakeElement => {
    const button = descendants(root).find(
      (element) => element.tagName === "button" && element.textContent === text,
    );
    if (!button) throw new Error(`Expected button ${text}`);
    return button;
  };
  const mount = (
    imports: () => unknown[],
    sources: unknown[] = [source],
    others: unknown[] = [],
    providers: string[] = ["openai-codex"],
  ) => {
    const doc = new FakeDocument();
    const root = new FakeElement("div", doc);
    const scope = new AbortController();
    const credentialImports = vi.fn(async (request: CredentialImportsRequest) => {
      if (request.action === "import") {
        imports().push({
          name: request.name,
          source,
          importedAt: "2026-01-01T00:00:00Z",
        });
      }
      if (request.action === "remove") {
        imports().splice(
          imports().findIndex((record) => (record as { name: string }).name === request.name),
          1,
        );
      }
      return {
        sources,
        targets: [{ harnessId: "pi", providers, imports: imports(), others }],
      };
    });
    const controls = mountCredentialImports(
      root as unknown as HTMLElement,
      scope.signal,
      () => ({ credentialImports }) as never,
      credentialImportChinese,
      () => {},
    );
    return { root, scope, credentialImports, controls };
  };

  it("renders no target for an incompatible or unknown login", async () => {
    const { controls, scope } = mount(() => []);
    expect(controls.button("codex", source.label)).toBeNull();
    await controls.refresh();
    expect(controls.button("claude-code", "person@example.com")).toBeNull();
    expect(controls.button("codex", source.label)).not.toBeNull();
    scope.abort();
  });

  it("only offers removal when Pi can no longer import a still-current login", async () => {
    const record = { name: "codex", source, importedAt: "2026-01-01T00:00:00Z" };
    const providers: string[] = [];
    const { controls, scope } = mount(() => [record], [source], [], providers);
    const section = controls.section as unknown as FakeElement;
    await controls.refresh();
    expect(controls.button("codex", source.label)).toBeNull();
    expect(elementWithClass(section, "settings-pi-accounts__import").hidden).toBe(true);
    expect(visibleText(section)).not.toContain(credentialImportChinese.rowReimport);
    expect(buttonNamed(section, credentialImportChinese.rowRemove).disabled).toBe(false);
    providers.push(source.provider);
    await controls.refresh();
    expect(buttonNamed(section, credentialImportChinese.rowReimport).disabled).toBe(false);
    scope.abort();
  });

  it("requires confirmation, then lists the copy in the Pi section and removes it", async () => {
    const imports: unknown[] = [];
    const { root, scope, credentialImports, controls } = mount(() => imports);
    const section = controls.section as unknown as FakeElement;
    expect(section.hidden).toBe(true);
    await controls.refresh();
    expect(section.hidden).toBe(false);
    expect(visibleText(section)).toContain(credentialImportChinese.sectionEmpty);
    const first = controls.button("codex", source.label) as unknown as FakeElement;
    expect(first.title).toBe(credentialImportChinese.add);
    expect(first.dataset.state).toBeUndefined();
    first.dispatch("click");
    expect(credentialImports).toHaveBeenCalledTimes(1);
    expect(visibleText(root)).toContain("保留全部已有 Provider 配置");
    buttonNamed(root, credentialImportChinese.confirm).dispatch("click");
    await wait();
    expect(credentialImports).toHaveBeenLastCalledWith(
      { action: "import", sourceId: source.id, name: "codex", confirmed: true },
      "pi",
    );
    expect(visibleText(root)).toContain(credentialImportChinese.doneTitle);
    expect(visibleText(root)).toContain("无需重启");
    buttonNamed(root, credentialImportChinese.close).dispatch("click");

    const imported = controls.button("codex", source.label) as unknown as FakeElement;
    expect(imported.dataset.state).toBe("imported");
    expect(imported.title).toContain("已复制");
    expect(visibleText(section)).toContain(source.label);
    expect(visibleText(section)).toContain("codex/…");
    expect(visibleText(section)).toContain(credentialImportChinese.copied);
    // The icon of an existing copy moves focus to its row instead of opening another dialog.
    imported.dispatch("click");
    expect(descendants(root).filter((element) => element.tagName === "dialog")).toHaveLength(0);

    buttonNamed(section, credentialImportChinese.rowRemove).dispatch("click");
    expect(credentialImports).toHaveBeenCalledTimes(2);
    expect(visibleText(root)).toContain("不影响来源登录");
    const dialog = descendants(root).find((element) => element.tagName === "dialog");
    if (!dialog) throw new Error("Expected remove dialog");
    buttonNamed(dialog, credentialImportChinese.remove).dispatch("click");
    await wait();
    expect(credentialImports).toHaveBeenLastCalledWith(
      {
        action: "remove",
        name: "codex",
        confirmed: true,
        expected: { sourceId: source.id, importedAt: "2026-01-01T00:00:00Z" },
      },
      "pi",
    );
    expect(visibleText(section)).toContain(credentialImportChinese.sectionEmpty);
    expect((controls.button("codex", source.label) as unknown as FakeElement).dataset.state).toBe(
      undefined,
    );
    scope.abort();
  });

  it("hides the whole Pi surface when Pi is not an import target", async () => {
    const doc = new FakeDocument();
    const root = new FakeElement("div", doc);
    const scope = new AbortController();
    // A missing or unconfigured Pi reports no target at all.
    const credentialImports = vi.fn(async () => ({ sources: [source], targets: [] }));
    const controls = mountCredentialImports(
      root as unknown as HTMLElement,
      scope.signal,
      () => ({ credentialImports }) as never,
      credentialImportChinese,
      () => {},
    );
    await controls.refresh();
    expect((controls.section as unknown as FakeElement).hidden).toBe(true);
    expect(controls.button("codex", source.label)).toBeNull();
    scope.abort();
  });

  it("lists every login in Pi in one list, with actions only on codexhost's own copies", async () => {
    const ours = {
      name: "codex",
      source,
      importedAt: "2026-01-01T00:00:00Z",
    };
    const { controls, scope } = mount(
      () => [ours],
      [source],
      [
        { provider: "anthropic", type: "oauth" },
        { provider: "codex1", type: "oauth", label: "me@example.com", vendor: "openai-codex" },
        { provider: "openai-codex", type: "api_key" },
      ],
    );
    const section = controls.section as unknown as FakeElement;
    await controls.refresh();
    const text = visibleText(section);
    // 1 codexhost copy + 3 logins Pi already had.
    expect(text).toContain("4");
    expect(text).toContain(source.label);
    expect(text).toContain("me@example.com");
    expect(text).toContain("codex1");
    expect(text).toContain("anthropic");
    expect(text).toContain("openai-codex");
    expect(text).toContain("API Key");
    // Pi's own logins start collapsed behind a disclosure and carry no actions.
    const group = elementWithClass(section, "settings-pi-accounts__others");
    expect(group.hidden).toBe(true);
    const toggle = elementWithClass(section, "settings-pi-accounts__toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(visibleText(toggle)).toContain(credentialImportChinese.othersTitle);
    expect(visibleText(toggle)).toContain("3");
    toggle.dispatch("click");
    expect(group.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const others = descendants(group).filter((element) =>
      element.className.split(" ").includes("settings-pi-accounts__row--other"),
    );
    expect(others).toHaveLength(3);
    // A recognized vendor gets the account table's own mark; the rest keep the neutral Pi mark.
    expect(others[1]?.getAttribute("aria-label")).toBe("me@example.com · Codex");
    expect(others[1]?.children.find((child) => child instanceof FakeElement)?.dataset.agent).toBe(
      "codex",
    );
    expect(
      others[0]?.children.find((child) => child instanceof FakeElement)?.dataset.agent,
    ).toBeUndefined();
    expect(others[0]?.getAttribute("aria-label")).toBe("anthropic");
    for (const row of others) {
      expect(descendants(row).some((element) => element.tagName === "button")).toBe(false);
    }
    expect(buttonNamed(section, credentialImportChinese.rowRemove).disabled).toBe(false);
    scope.abort();
  });

  it("shows the empty guidance only when Pi has no logins at all", async () => {
    const { controls, scope } = mount(() => []);
    await controls.refresh();
    expect(visibleText(controls.section as unknown as FakeElement)).toContain(
      credentialImportChinese.sectionEmpty,
    );
    scope.abort();
  });

  it("keeps a copy of a non-current login listed without warnings or a re-copy button", async () => {
    const other = {
      name: "codex",
      source: { ...source, id: "gone", label: "old@example.com" },
      importedAt: "2026-01-01T00:00:00Z",
    };
    const { controls, scope } = mount(() => [other]);
    const section = controls.section as unknown as FakeElement;
    await controls.refresh();
    expect(visibleText(section)).toContain("old@example.com");
    expect(visibleText(section)).not.toContain("退出");
    expect(
      descendants(section).some(
        (element) =>
          element.tagName === "button" &&
          element.textContent === credentialImportChinese.rowReimport,
      ),
    ).toBe(false);
    expect(buttonNamed(section, credentialImportChinese.rowRemove).disabled).toBe(false);
    scope.abort();
  });

  it("adds a second account beside the first under an account-specific default name", async () => {
    const first = {
      name: "codex",
      source: { ...source, id: "gone", label: "old@example.com" },
      importedAt: "2026-01-01T00:00:00Z",
    };
    const imports: unknown[] = [first];
    const { root, scope, credentialImports, controls } = mount(() => imports);
    await controls.refresh();
    (controls.button("codex", source.label) as unknown as FakeElement).dispatch("click");
    const input = descendants(root).find((element) => element.tagName === "input");
    expect(input?.value).toBe("codex-a");
    buttonNamed(root, credentialImportChinese.confirm).dispatch("click");
    await wait();
    expect(credentialImports).toHaveBeenLastCalledWith(
      { action: "import", sourceId: source.id, name: "codex-a", confirmed: true },
      "pi",
    );
    const section = controls.section as unknown as FakeElement;
    expect(visibleText(section)).toContain("old@example.com");
    expect(visibleText(section)).toContain("a@example.com");
    scope.abort();
  });
});

describe("Default import entry names", () => {
  const record = (name: string) => ({
    name,
    source: { id: name, harnessId: "codex", label: "x", provider: "openai-codex" as const },
    importedAt: "2026-01-01T00:00:00Z",
  });
  const codex = (label: string) => ({
    id: "s",
    harnessId: "codex",
    label,
    provider: "openai-codex" as const,
  });
  it("uses the plain name first, then the account, then a number", () => {
    expect(defaultImportName(codex("a@x.com"), [])).toBe("codex");
    expect(defaultImportName(codex("Ann.Lee+work@x.com"), [record("codex")])).toBe(
      "codex-ann-lee-work",
    );
    expect(defaultImportName(codex("a@x.com"), [record("codex"), record("codex-a")])).toBe(
      "codex2",
    );
    expect(defaultImportName(codex("Codex"), [record("codex")])).toBe("codex2");
    expect(defaultImportName(codex("___@x.com"), [record("codex")])).toBe("codex2");
    expect(
      defaultImportName({ ...codex("9s74@relay.com"), provider: "xai" }, [record("grok")]),
    ).toBe("grok-9s74");
    expect(
      defaultImportName(codex(`${"a".repeat(80)}@x.com`), [record("codex")]).length,
    ).toBeLessThanOrEqual(48);
  });
});

describe("Read-only Harness accounts", () => {
  const result: HarnessAccountListResult = {
    accounts: [
      {
        harnessId: harnessIdSchema.parse("grok"),
        harnessName: "Grok Build",
        email: "person@example.com",
        credits: { usedPercent: 25, periodType: "weekly" },
      },
    ],
  };
  it("loads native snapshots and discards stale accounts after empty or failed refreshes", async () => {
    const scope = new RendererSettingsPageScope();
    const listHarnessAccounts = vi.fn(async () => result);
    const mounted = createHarnessAccounts(scope.signal, () => ({ listHarnessAccounts }), vi.fn());
    expect(mounted.accounts).toEqual([]);
    await mounted.refresh();
    expect(mounted.accounts).toEqual(result.accounts);
    listHarnessAccounts.mockResolvedValueOnce({ accounts: [] });
    await mounted.refresh();
    expect(mounted.accounts).toEqual([]);
    await mounted.refresh();
    expect(mounted.accounts).toEqual(result.accounts);
    listHarnessAccounts.mockRejectedValueOnce(new Error("unavailable"));
    await mounted.refresh();
    expect(mounted.accounts).toEqual([]);
    expect(mounted.refreshing).toBe(false);
    scope.dispose();
  });

  it("coalesces refreshes and discards late results after page disposal", async () => {
    const scope = new RendererSettingsPageScope();
    const pending = deferred<HarnessAccountListResult>();
    const listHarnessAccounts = vi.fn(() => pending.promise);
    const changed = vi.fn();
    const mounted = createHarnessAccounts(scope.signal, () => ({ listHarnessAccounts }), changed);
    const refresh = mounted.refresh();
    await mounted.refresh();
    expect(listHarnessAccounts).toHaveBeenCalledOnce();
    scope.dispose();
    pending.resolve(result);
    await refresh;
    expect(mounted.accounts).toEqual([]);
    expect(changed).toHaveBeenCalledOnce();
  });

  it("keeps Antigravity after the other Harness account rows", async () => {
    const scope = new RendererSettingsPageScope();
    const mounted = createHarnessAccounts(
      scope.signal,
      () => ({
        listHarnessAccounts: async () => ({
          accounts: [
            {
              harnessId: harnessIdSchema.parse("antigravity"),
              harnessName: "Antigravity CLI",
              credits: { usedPercent: 10, periodType: "weekly" },
            },
            {
              harnessId: harnessIdSchema.parse("grok"),
              harnessName: "Grok",
              credits: { usedPercent: 20, periodType: "weekly" },
            },
            {
              harnessId: harnessIdSchema.parse("claude-code"),
              harnessName: "Claude Code",
              credits: { usedPercent: 30, periodType: "weekly" },
            },
          ],
        }),
      }),
      vi.fn(),
    );
    await mounted.refresh();
    expect(mounted.accounts.map(({ harnessId }) => harnessId)).toEqual([
      "claude-code",
      "grok",
      "antigravity",
    ]);
    scope.dispose();
  });

  it("falls back to the aggregate account request when progressive discovery is unavailable", async () => {
    const scope = new RendererSettingsPageScope();
    const listHarnessAccounts = vi.fn(async () => result);
    const mounted = createHarnessAccounts(
      scope.signal,
      () => ({
        listHarnessAccountSources: vi.fn(async () => {
          throw new Error("unsupported");
        }),
        inspectHarnessAccount: vi.fn(),
        listHarnessAccounts,
      }),
      vi.fn(),
    );
    await mounted.refresh();
    expect(listHarnessAccounts).toHaveBeenCalledOnce();
    expect(mounted.accounts).toEqual(result.accounts);
    scope.dispose();
  });

  it("forces progressive Harness inspection only for an explicit quota refresh", async () => {
    const scope = new RendererSettingsPageScope();
    const inspectHarnessAccount = vi.fn(async ({ harnessId }: { harnessId: HarnessId }) => ({
      harnessId,
      harnessName: "Sample Agent",
      account: {
        email: "person@example.com",
        credits: { usedPercent: 25, periodType: "weekly" as const },
      },
    }));
    const mounted = createHarnessAccounts(
      scope.signal,
      () => ({
        listHarnessAccountSources: async () => ({
          sources: [
            { harnessId: harnessIdSchema.parse("sample-agent"), harnessName: "Sample Agent" },
          ],
        }),
        inspectHarnessAccount,
      }),
      vi.fn(),
    );

    await mounted.refresh();
    expect(inspectHarnessAccount).toHaveBeenLastCalledWith({ harnessId: "sample-agent" });
    await mounted.refresh(true);
    expect(inspectHarnessAccount).toHaveBeenLastCalledWith({
      harnessId: "sample-agent",
      refresh: true,
    });
    scope.dispose();
  });

  it("renders each Harness account as soon as its independent inspection completes", async () => {
    const scope = new RendererSettingsPageScope();
    const sources = deferred<HarnessAccountSourceListResult>();
    const grok = deferred<HarnessAccountInspectResult>();
    const claude = deferred<HarnessAccountInspectResult>();
    const inspectHarnessAccount = vi.fn(({ harnessId }: { harnessId: string }) =>
      harnessId === "grok" ? grok.promise : claude.promise,
    );
    const changed = vi.fn();
    const mounted = createHarnessAccounts(
      scope.signal,
      () => ({
        listHarnessAccountSources: () => sources.promise,
        inspectHarnessAccount,
      }),
      changed,
    );

    const refresh = mounted.refresh();
    sources.resolve({
      sources: [
        { harnessId: harnessIdSchema.parse("grok"), harnessName: "Grok" },
        { harnessId: harnessIdSchema.parse("claude-code"), harnessName: "Claude Code" },
      ],
    });
    await vi.waitFor(() => expect(inspectHarnessAccount).toHaveBeenCalledTimes(2));

    grok.resolve({
      harnessId: harnessIdSchema.parse("grok"),
      harnessName: "Grok",
      account: { credits: { usedPercent: 25, periodType: "weekly" } },
    });
    await vi.waitFor(() =>
      expect(mounted.accounts).toEqual([
        {
          harnessId: "grok",
          harnessName: "Grok",
          credits: { usedPercent: 25, periodType: "weekly" },
        },
      ]),
    );
    expect(mounted.refreshing).toBe(true);

    claude.resolve({
      harnessId: harnessIdSchema.parse("claude-code"),
      harnessName: "Claude Code",
      account: { credits: { usedPercent: 50, periodType: "five_hour" } },
    });
    await refresh;
    expect(mounted.accounts.map(({ harnessId }) => harnessId)).toEqual(["claude-code", "grok"]);
    expect(mounted.refreshing).toBe(false);
    scope.dispose();
  });

  it("shows every Billing Source from one Harness inspection", async () => {
    const scope = new RendererSettingsPageScope();
    const mounted = createHarnessAccounts(
      scope.signal,
      () => ({
        listHarnessAccountSources: async () => ({
          sources: [{ harnessId: harnessIdSchema.parse("pi"), harnessName: "Pi" }],
        }),
        inspectHarnessAccount: async () => ({
          harnessId: harnessIdSchema.parse("pi"),
          harnessName: "Pi",
          account: {
            label: "qingge",
            balance: { amount: 4, currency: "USD", label: "钱包余额" },
          },
          accounts: [
            { label: "qingge", balance: { amount: 4, currency: "USD", label: "钱包余额" } },
            {
              label: "DeepSeek",
              balance: { amount: 12.5, currency: "CNY", label: "DeepSeek API" },
            },
          ],
        }),
      }),
      vi.fn(),
    );
    await mounted.refresh();
    expect(mounted.accounts.map((account) => account.label)).toEqual(["DeepSeek", "qingge"]);
    scope.dispose();
  });
});

describe("Harness CLI version panel", () => {
  const state = {
    currentVersion: "1.0.0",
    latestVersion: "1.1.0",
    updateAvailable: true,
    canUpdate: true,
  };
  const mount = (run: (action: "check" | "update") => Promise<typeof state>) => {
    const document = new FakeDocument();
    const abort = new AbortController();
    const panel = createHarnessVersionPanel(
      document as unknown as Document,
      rendererSettingsMessages("en"),
      abort.signal,
      "pi",
      { run },
    ).element as unknown as FakeElement;
    const button = (action: string) => {
      const element = descendants(panel).find(
        (element) => element.dataset.harnessVersionAction === action,
      );
      if (!element) throw new Error(`Missing version action ${action}`);
      return element;
    };
    return { panel, abort, button };
  };
  it("checks automatically without a check button, updates explicitly, and prevents duplicate clicks", async () => {
    const updated = deferred<typeof state>();
    const run = vi.fn((action: "check" | "update") =>
      action === "check" ? Promise.resolve(state) : updated.promise,
    );
    const { panel, abort, button } = mount(run);
    expect(button("update").disabled).toBe(true);
    await vi.waitFor(() => expect(button("update").disabled).toBe(false));
    expect(visibleText(panel)).toContain("Current version: 1.0.0");
    expect(
      descendants(panel).find((element) => element.dataset.harnessVersionAction === "check"),
    ).toBeUndefined();
    button("update").dispatch("click");
    button("update").dispatch("click");
    expect(run.mock.calls).toEqual([["check"], ["update"]]);
    expect(button("update").disabled).toBe(true);
    updated.resolve({ ...state, currentVersion: "1.1.0", updateAvailable: false });
    await vi.waitFor(() => expect(visibleText(panel)).toContain("Update verified"));
    expect(visibleText(panel)).toContain(
      "may still use the old version until that process restarts",
    );
    expect(button("update").disabled).toBe(true);
    abort.abort();
  });
  it("shows check failures without a duplicate website link, and checks again when the page reopens", async () => {
    const run = vi.fn(async () => state).mockRejectedValueOnce(new Error("secret-native-output"));
    const { panel, button, abort } = mount(run);
    await vi.waitFor(() => expect(visibleText(panel)).toContain("Could not complete"));
    expect(visibleText(panel)).not.toContain("secret-native-output");
    expect(button("update").disabled).toBe(true);
    expect(descendants(panel).some((element) => element.tagName === "a")).toBe(false);
    abort.abort();
    const reopened = mount(run);
    await vi.waitFor(() => expect(reopened.button("update").disabled).toBe(false));
    expect(run.mock.calls).toEqual([["check"], ["check"]]);
    reopened.abort.abort();
  });
  it("keeps unsupported plugins and manual installations from updating", async () => {
    const unsupported = mount(async () => {
      throw { code: -32078 };
    });
    await vi.waitFor(() => expect(visibleText(unsupported.panel)).toContain("does not support"));
    expect(unsupported.button("update").disabled).toBe(true);
    unsupported.abort.abort();
    const manual = mount(async () => ({ ...state, canUpdate: false }));
    await vi.waitFor(() => expect(visibleText(manual.panel)).toContain("original installer"));
    expect(manual.button("update").disabled).toBe(true);
    manual.abort.abort();
  });
  it("shows localized manual-update guidance without claiming an unknown latest version is current", async () => {
    const { panel, button, abort } = mount(async () => ({
      ...state,
      latestVersion: "Unknown",
      updateAvailable: false,
      canUpdate: false,
      message: "This installation belongs to its desktop app.",
    }));
    await vi.waitFor(() => expect(visibleText(panel)).toContain("original installer"));
    expect(visibleText(panel)).not.toContain("belongs to its desktop app");
    expect(button("update").textContent).toBe("Update");
    expect(button("update").disabled).toBe(true);
    abort.abort();
  });
  it("offers a manual installer without submitting an update or claiming installation succeeded", async () => {
    const run = vi.fn(async () => ({
      ...state,
      canUpdate: false,
      manualUpdateUrl: "https://download.codebuddy.ai/WorkBuddy.dmg",
      notice: { en: "Complete installation, then reopen Connections to verify the version." },
    }));
    const { panel, button, abort } = mount(run);
    await vi.waitFor(() => expect(visibleText(panel)).toContain("Download update"));
    const download = button("download-update");
    expect(download.tagName).toBe("a");
    expect(download.href).toBe("https://download.codebuddy.ai/WorkBuddy.dmg");
    expect(download.target).toBe("_blank");
    expect(download.rel).toBe("noopener noreferrer");
    expect(button("update").hidden).toBe(true);
    download.dispatch("click");
    button("update").dispatch("click");
    expect(run.mock.calls).toEqual([["check"]]);
    expect(visibleText(panel)).toContain("Current version: 1.0.0");
    expect(visibleText(panel)).not.toContain("Update verified");
    expect(visibleText(panel)).not.toContain("an update already started continues");
    abort.abort();
    expect(descendants(panel).some(({ tagName }) => tagName === "a")).toBe(false);
  });
  it("does not offer a manual download when the checked application is current", async () => {
    const { panel, button, abort } = mount(async () => ({
      ...state,
      latestVersion: "1.0.0",
      updateAvailable: false,
      canUpdate: false,
      manualUpdateUrl: "https://download.codebuddy.ai/WorkBuddy.dmg",
    }));
    await vi.waitFor(() => expect(visibleText(panel)).toContain("original installer"));
    expect(descendants(panel).some(({ tagName }) => tagName === "a")).toBe(false);
    expect(button("update").textContent).toBe("Update");
    expect(button("update").disabled).toBe(true);
    abort.abort();
  });
  it("does not label an unknown latest version current even when updates are supported", async () => {
    const { panel, button, abort } = mount(async () => ({
      ...state,
      latestVersion: "Unknown",
      updateAvailable: false,
    }));
    await vi.waitFor(() => expect(visibleText(panel)).toContain("Latest version: Unknown"));
    expect(button("update").textContent).toBe("Update");
    expect(button("update").disabled).toBe(true);
    abort.abort();
  });
  it("does not apply late responses after the page closes", async () => {
    const result = deferred<typeof state>();
    const { panel, abort, button } = mount(() => result.promise);
    abort.abort();
    result.resolve(state);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(visibleText(panel)).not.toContain("1.0.0");
    expect(button("update").disabled).toBe(true);
  });
});

describe("Harness installation actions", () => {
  it.each(["codebuddy", "kiro-cli"] as const)(
    "provides one automatic install action for %s",
    (agent) => {
      const document = new FakeDocument();
      const run = vi.fn();
      const panel = createHarnessInstallationPanel(
        document as unknown as Document,
        pluginDescriptor(agent),
        "local",
        rendererSettingsMessages("zh-CN"),
        vi.fn(),
        { run, status: "idle" },
      ) as unknown as FakeElement;
      const installs = descendants(panel).filter(
        ({ dataset }) => dataset.connectionAction === "install",
      );
      expect(installs).toHaveLength(1);
      const install = installs[0];
      assert(install);
      expect(install.textContent).toBe("一键安装");
      if (agent === "codebuddy") {
        const actions = elementWithClass(panel, "settings-harness-installation-actions");
        expect(descendants(actions)).toContain(install);
        expect(
          descendants(actions).some(({ dataset }) => dataset.connectionAction === "copy-install"),
        ).toBe(true);
      } else {
        expect(panel.children).toContain(install);
      }
      install.dispatch("click");
      install.dispatch("click");
      expect(run).toHaveBeenCalledOnce();
      expect(install.disabled).toBe(true);
    },
  );

  it.each(["installing", "checking"] as const)(
    "disables automatic installation while %s",
    (status) => {
      const document = new FakeDocument();
      const run = vi.fn();
      const panel = createHarnessInstallationPanel(
        document as unknown as Document,
        pluginDescriptor("codebuddy"),
        "local",
        rendererSettingsMessages("en"),
        vi.fn(),
        { run, status },
      ) as unknown as FakeElement;
      const install = descendants(panel).find(
        ({ dataset }) => dataset.connectionAction === "install",
      );
      assert(install);
      expect(install.disabled).toBe(true);
      install.dispatch("click");
      expect(run).not.toHaveBeenCalled();
    },
  );
});

describe("Renderer Connections page", () => {
  it.each([
    { hostId: "local", directoryUnsupported: true, showsGuidance: true },
    { hostId: "remote-test", directoryUnsupported: true, showsGuidance: false },
    { hostId: "local", directoryUnsupported: false, showsGuidance: false },
  ])(
    "scopes WSL guidance to missing local Harness RPCs (%j)",
    ({ hostId, directoryUnsupported, showsGuidance }) => {
      const directoryError = directoryUnsupported
        ? "codexhost/harness/plugins/list is unsupported on this Host connection"
        : "Connection timed out";
      const local = {
        hostId: "local",
        active: hostId === "local",
        agents: [],
      };
      const failedHost = {
        hostId,
        active: true,
        directoryError,
        directoryUnsupported,
        agents: [],
      };
      const diagnostics: RendererConnectionDiagnostics = {
        snapshot: () => ({
          adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
          hosts: hostId === "local" ? [failedHost] : [local, failedHost],
        }),
        refresh: vi.fn(async () => undefined),
        subscribe: () => () => undefined,
      };
      const store = createAgentGroupPreferenceStore(null);
      store.setSyncStatus("error");
      const page = createConnectionsSettingsPage(
        rendererSettingsMessages("en"),
        () => diagnostics,
        () => store,
      );
      const document = new FakeDocument("Win32");
      const content = document.createElement("main");
      const scope = new RendererSettingsPageScope();
      const cleanup = page.mount({
        content: content as unknown as HTMLElement,
        signal: scope.signal,
        runLatest: (op, handlers) => scope.runLatest(op, handlers),
      });
      const text = visibleText(content);
      expect(text).toContain("Renderer adapter");
      expect(text).toContain(directoryError);
      if (showsGuidance) {
        expect(text).toMatch(/if .*Agent environment.*WSL/i);
        expect(text).toContain("Remote SSH");
        expect(text).not.toContain("Could not sync Harness order");
      } else {
        expect(text).not.toContain("WSL");
        // A remote Host tab without the RPCs keeps its own order read-only.
        expect(text).toContain(
          directoryUnsupported ? "Harness order is read-only" : "Could not sync Harness order",
        );
      }
      expect(elementWithClass(content, "settings-connection-stderr").textContent).toContain(
        `retryable: ${!directoryUnsupported}`,
      );
      cleanup?.();
      scope.dispose();
    },
  );

  it("keeps the last confirmed Harness order read-only until the selected Host's RPCs are available", async () => {
    let directoryUnsupported = true;
    let notify: () => void = () => undefined;
    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => ({
        adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
        hosts: [
          { hostId: "local", active: false, agents: [] },
          {
            hostId: "remote-test",
            active: true,
            directoryUnsupported,
            agents: [
              { agent: "pi", plugin: pluginDescriptor("pi"), availability: "ready", error: null },
            ],
          },
        ],
      }),
      refresh: vi.fn(async () => undefined),
      subscribe: (listener) => {
        notify = listener;
        return () => undefined;
      },
    };
    const store = createAgentGroupPreferenceStore(null);
    store.replace([{ agent: "pi", section: "more" }]);
    store.setSyncStatus("error");
    const write = vi.fn();
    store.setWriter(write);
    const page = createConnectionsSettingsPage(
      rendererSettingsMessages("en"),
      () => diagnostics,
      () => store,
    );
    const content = new FakeDocument().createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (op, handlers) => scope.runLatest(op, handlers),
    });
    const reset = elementWithClass(content, "settings-connection-group-reset");
    const toggle = elementWithClass(content, "settings-connection-row__group-toggle");
    expect(reset.disabled).toBe(true);
    expect(toggle.disabled).toBe(true);
    expect(
      descendants(content).find(({ dataset }) => dataset.connectionItem === "pi")?.dataset
        .connectionGroupSection,
    ).toBe("more");
    expect(visibleText(content)).toContain("Harness order is read-only");
    expect(visibleText(content)).not.toContain("WSL");
    reset.click();
    toggle.click();
    expect(write).not.toHaveBeenCalled();

    directoryUnsupported = false;
    notify();
    await vi.waitFor(() => {
      expect(reset.disabled).toBe(false);
      expect(toggle.disabled).toBe(false);
      expect(visibleText(content)).not.toContain("Harness order is read-only");
    });
    cleanup?.();
    scope.dispose();
  });

  it("edits the selected Host tab's Harness order, not another Host's order", async () => {
    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => ({
        adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
        hosts: ["local", "remote-test"].map((hostId) => ({
          hostId,
          active: hostId === "local",
          agents: [
            { agent: "pi", plugin: pluginDescriptor("pi"), availability: "ready", error: null },
          ],
        })),
      }),
      refresh: vi.fn(async () => undefined),
      subscribe: () => () => undefined,
    };
    const stores = new Map(
      ["local", "remote-test"].map((hostId) => {
        const store = createAgentGroupPreferenceStore(null);
        store.setSyncStatus("ready");
        store.setWriter((entries) => store.replace(entries));
        return [hostId, store] as const;
      }),
    );
    const page = createConnectionsSettingsPage(
      rendererSettingsMessages("en"),
      () => diagnostics,
      (hostId) => stores.get(hostId) ?? createAgentGroupPreferenceStore(null),
    );
    const content = new FakeDocument().createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (op, handlers) => scope.runLatest(op, handlers),
    });
    const piSection = () =>
      descendants(content).find(({ dataset }) => dataset.connectionItem === "pi")?.dataset
        .connectionGroupSection;
    descendants(content)
      .find(({ dataset }) => dataset.connectionHostTab === "remote-test")
      ?.dispatch("click");
    elementWithClass(content, "settings-connection-row__group-toggle").click();
    await vi.waitFor(() => expect(piSection()).toBe("more"));
    expect(stores.get("remote-test")?.sectionOf("pi")).toBe("more");
    expect(stores.get("local")?.sectionOf("pi")).toBe("main");

    descendants(content)
      .find(({ dataset }) => dataset.connectionHostTab === "local")
      ?.dispatch("click");
    expect(piSection()).toBe("main");
    elementWithClass(content, "settings-connection-group-reset").click();
    expect(stores.get("remote-test")?.sectionOf("pi")).toBe("more");
    cleanup?.();
    scope.dispose();
  });

  it("starts all eligible updates concurrently on the original Host and isolates failures", async () => {
    const first = deferred<{
      currentVersion: string;
      latestVersion: string;
      updateAvailable: boolean;
      canUpdate: boolean;
    }>();
    const last = deferred<{
      currentVersion: string;
      latestVersion: string;
      updateAvailable: boolean;
      canUpdate: boolean;
    }>();
    const installation = vi.fn(async (_host: string, agent: string, action: string) => {
      if (action === "update") {
        if (agent === "pi") return first.promise;
        if (agent === "claude-code") throw new Error("native-failure");
        if (agent === "grok") return last.promise;
      }
      return {
        currentVersion: "1.0.0",
        latestVersion: "1.1.0",
        updateAvailable: agent !== "hermes",
        canUpdate: agent !== "kiro-cli",
      };
    });
    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => ({
        adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
        hosts: ["local", "remote-test"].map((hostId) => ({
          hostId,
          active: hostId === "local",
          agents: ["pi", "claude-code", "omp", "grok", "kiro-cli", "hermes"].map((agent) => ({
            agent,
            availability: "ready" as const,
            error: null,
          })),
        })),
      }),
      installation,
      refresh: async () => undefined,
      subscribe: () => () => undefined,
    };
    const content = new FakeDocument().createElement("main");
    const scope = new RendererSettingsPageScope();
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("en"),
      () => null,
      () => diagnostics,
    ).find(({ id }) => id === "connections");
    assert(page);
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (op, handlers) => scope.runLatest(op, handlers),
    });
    const bulk = () => {
      const button = descendants(content).find(
        ({ dataset }) => dataset.connectionAction === "update-all",
      );
      assert(button);
      return button;
    };
    const switchHost = (host: string) =>
      descendants(content)
        .find(({ dataset }) => dataset.connectionHostTab === host)
        ?.dispatch("click");
    const updates = () => installation.mock.calls.filter(([, , action]) => action === "update");
    await vi.waitFor(() => expect(visibleNotesText(bulk())).toContain("Update all (4)"));
    const button = bulk();
    button.dispatch("click");
    button.dispatch("click");
    expect(updates()).toEqual(
      ["pi", "claude-code", "omp", "grok"].map((agent) => ["local", agent, "update"]),
    );
    await vi.waitFor(() => expect(bulk().disabled).toBe(true));
    switchHost("remote-test");
    await vi.waitFor(() => expect(visibleNotesText(bulk())).toContain("Update all (4)"));
    expect(bulk().disabled).toBe(false);
    switchHost("local");
    expect(visibleNotesText(bulk())).toContain("Updating 2/4");
    last.resolve({
      currentVersion: "1.1.0",
      latestVersion: "1.1.0",
      updateAvailable: false,
      canUpdate: true,
    });
    await vi.waitFor(() => expect(updates()).toHaveLength(4));
    await vi.waitFor(() => expect(visibleNotesText(bulk())).toContain("Updating 3/4"));
    first.resolve({
      currentVersion: "1.1.0",
      latestVersion: "1.1.0",
      updateAvailable: false,
      canUpdate: true,
    });
    await vi.waitFor(() => expect(visibleText(content)).toContain("Updated 2; failed 2."));
    expect(updates()).toEqual(
      ["pi", "claude-code", "omp", "grok"].map((agent) => ["local", agent, "update"]),
    );
    expect(visibleText(content)).not.toContain("native-failure");
    switchHost("remote-test");
    expect(visibleText(content)).not.toContain("Updated 2; failed 2.");
    if (typeof cleanup === "function") cleanup();
    scope.dispose();
  });

  it.each([
    { choice: "Skip this update" },
    { choice: "Escape" },
    { choice: "Update anyway" },
    { choice: "Update anyway", newTarget: { version: "3.0.0", choice: "Skip this update" } },
    { choice: "Update anyway", newTarget: { version: "1.5.0", choice: "Update" } },
  ])(
    "requires confirmation for the exact target even if it changes during a batch update: %j",
    async ({ choice, newTarget }) => {
      const installation = vi.fn(
        async (_host: string, agent: string, action: string, confirmedVersion?: string) => {
          const isDeepSeek = agent === "deepseek-harness";
          const latestVersion =
            (isDeepSeek && action === "update" && newTarget?.version) || "2.0.0";
          const confirmationRequired =
            isDeepSeek && action === "update" && confirmedVersion !== latestVersion;
          const updateAvailable = action === "check" || confirmationRequired;
          return {
            currentVersion: updateAvailable ? "1.0.0" : latestVersion,
            latestVersion,
            canUpdate: true,
            updateAvailable,
            ...(confirmationRequired ? { confirmationRequired: true as const } : {}),
            ...(isDeepSeek && updateAvailable && latestVersion !== "1.5.0"
              ? { latestVerifiedVersion: "1.5.0" }
              : {}),
          };
        },
      );
      const diagnostics: RendererConnectionDiagnostics = {
        snapshot: () => ({
          adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
          hosts: [
            {
              hostId: "local",
              active: true,
              agents: ["pi", "deepseek-harness"].map((agent) => ({
                agent,
                availability: "ready" as const,
                error: null,
              })),
            },
          ],
        }),
        installation,
        refresh: async () => undefined,
        subscribe: () => () => undefined,
      };
      const content = new FakeDocument().createElement("main");
      const scope = new RendererSettingsPageScope();
      try {
        const page = createDefaultRendererSettingsPages(
          rendererSettingsMessages("en"),
          () => null,
          () => diagnostics,
        ).find(({ id }) => id === "connections");
        assert(page);
        page.mount({
          content: content as unknown as HTMLElement,
          signal: scope.signal,
          runLatest: (op, handlers) => scope.runLatest(op, handlers),
        });
        const bulk = () => {
          const button = descendants(content).find(
            ({ dataset }) => dataset.connectionAction === "update-all",
          );
          assert(button);
          return button;
        };
        const updates = () => installation.mock.calls.filter(([, , action]) => action === "update");
        await vi.waitFor(() => expect(visibleNotesText(bulk())).toContain("Update all (2)"));
        const deepSeekRow = descendants(content).find(
          ({ dataset }) => dataset.connectionItem === "deepseek-harness",
        );
        assert(deepSeekRow);
        deepSeekRow.dispatch("click", { target: null });
        bulk().dispatch("click");
        const firstDialog = descendants(content).find(({ tagName }) => tagName === "dialog");
        assert(firstDialog?.open);
        expect(visibleNotesText(firstDialog)).toContain("2.0.0");
        expect(visibleNotesText(firstDialog)).toContain("1.5.0");
        expect(updates()).toEqual([["local", "pi", "update"]]);
        if (choice === "Escape") {
          const preventDefault = vi.fn();
          const stopPropagation = vi.fn();
          firstDialog.dispatch("keydown", { key: "Escape", preventDefault, stopPropagation });
          expect(preventDefault).toHaveBeenCalledOnce();
          expect(stopPropagation).toHaveBeenCalledOnce();
        } else {
          const button = descendants(firstDialog).find(({ textContent }) => textContent === choice);
          assert(button);
          button.dispatch("click");
        }

        const expectedUpdates = [["local", "pi", "update"]];
        if (choice === "Update anyway")
          expectedUpdates.push(["local", "deepseek-harness", "update", "2.0.0"]);
        if (newTarget) {
          const nextDialog = await vi.waitFor(() => {
            const dialog = descendants(content).find(({ tagName }) => tagName === "dialog");
            assert(dialog?.open);
            expect(dialog).not.toBe(firstDialog);
            expect(visibleNotesText(dialog)).toContain(newTarget.version);
            expect(visibleNotesText(bulk())).toContain("Updating 1/2");
            return dialog;
          });
          expect(updates()).toEqual(expectedUpdates);
          expect(visibleText(content)).toContain("Current version: 1.0.0");
          expect(visibleText(content)).not.toContain("Could not complete");
          const nextChoice = descendants(nextDialog).find(
            ({ textContent }) => textContent === newTarget.choice,
          );
          assert(nextChoice);
          nextChoice.dispatch("click");
          if (newTarget.choice === "Update")
            expectedUpdates.push(["local", "deepseek-harness", "update", newTarget.version]);
        }
        const skipped = (newTarget?.choice ?? choice) === "Skip this update" || choice === "Escape";
        await vi.waitFor(() =>
          expect(visibleText(content)).toContain(
            skipped ? "Updated 1; failed 0. Skipped 1." : "Updated 2; failed 0.",
          ),
        );
        expect(updates()).toEqual(expectedUpdates);
      } finally {
        scope.dispose();
      }
    },
  );

  it("reuses a single update in a concurrent batch and stops notifying after the page closes", async () => {
    const document = new FakeDocument();
    const abort = new AbortController();
    const pending = deferred<{
      currentVersion: string;
      latestVersion: string;
      updateAvailable: boolean;
      canUpdate: boolean;
    }>();
    const state = {
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      updateAvailable: true,
      canUpdate: true,
    };
    const firstRun = vi.fn((action: "check" | "update") =>
      action === "check" ? Promise.resolve(state) : pending.promise,
    );
    const secondPending = deferred<typeof state>();
    const secondRun = vi.fn((action: "check" | "update") =>
      action === "check" ? Promise.resolve(state) : secondPending.promise,
    );
    const panels = [firstRun, secondRun].map((run, index) =>
      createHarnessVersionPanel(
        document as unknown as Document,
        rendererSettingsMessages("en"),
        abort.signal,
        index === 0 ? "pi" : "grok",
        { run },
      ),
    );
    await vi.waitFor(() => expect(panels.every((panel) => panel.state)).toBe(true));
    const notify = vi.fn();
    const updates = createConnectionUpdates(
      document as unknown as Document,
      rendererSettingsMessages("en"),
      abort.signal,
      notify,
    );
    const firstPanel = panels[0];
    const secondPanel = panels[1];
    assert(firstPanel);
    assert(secondPanel);
    const single = firstPanel.update();
    const controls = updates.createControls("local", panels);
    expect(controls.button.disabled).toBe(false);
    (controls.button as unknown as FakeElement).dispatch("click");
    const other = secondPanel.update();
    expect(firstRun.mock.calls).toEqual([["check"], ["update"]]);
    expect(secondRun.mock.calls).toEqual([["check"], ["update"]]);
    abort.abort();
    notify.mockClear();
    pending.resolve({ ...state, currentVersion: "1.1.0", updateAvailable: false });
    secondPending.resolve({ ...state, currentVersion: "1.1.0", updateAvailable: false });
    await Promise.all([single, other]);
    await Promise.resolve();
    expect(notify).not.toHaveBeenCalled();
    (controls.button as unknown as FakeElement).dispatch("click");
    expect(firstRun).toHaveBeenCalledTimes(2);
    expect(secondRun).toHaveBeenCalledTimes(2);
  });

  it("checks eligible rows automatically, isolates failures, and updates only on an explicit click", async () => {
    const updated = deferred<{
      currentVersion: string;
      latestVersion: string;
      updateAvailable: boolean;
      canUpdate: boolean;
    }>();
    const installation = vi.fn(async (_host: string, agent: string, action: string) => {
      if (action === "update") return updated.promise;
      if (agent === "grok") throw { code: -32078 };
      if (agent === "omp") throw new Error("private-native-output");
      return {
        currentVersion: "1.0.0",
        latestVersion: "1.1.0",
        updateAvailable: agent !== "claude-code",
        canUpdate: agent !== "kiro-cli",
      };
    });
    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => ({
        adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
        hosts: [
          {
            hostId: "local",
            active: true,
            agents: [
              ...["pi", "claude-code", "kiro-cli", "grok", "omp"].map((agent) => ({
                agent,
                availability: "ready" as const,
                error: null,
              })),
              { agent: "deepseek-harness", availability: "notInstalled", error: null },
              { agent: "qoder", availability: "checking", error: null },
            ],
          },
        ],
      }),
      installation,
      refresh: async () => undefined,
      subscribe: () => () => undefined,
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("en"),
      () => null,
      () => diagnostics,
    ).find(({ id }) => id === "connections");
    assert(page);
    const doc = new FakeDocument();
    const content = doc.createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (op, handlers) => scope.runLatest(op, handlers),
    });
    const row = (agent: string) => {
      const element = descendants(content).find(({ dataset }) => dataset.connectionItem === agent);
      assert(element);
      return element;
    };
    const updateButton = (agent: string) =>
      descendants(row(agent)).find(({ dataset }) => dataset.connectionAction === "update");
    await vi.waitFor(() => expect(updateButton("pi")).toBeDefined());
    expect(installation.mock.calls).toEqual(
      ["pi", "claude-code", "kiro-cli", "grok", "omp"].map((agent) => ["local", agent, "check"]),
    );
    for (const agent of ["pi", "kiro-cli"]) {
      const action = descendants(row(agent)).find(
        ({ className }) => className === "settings-connection-row__action",
      );
      assert(action);
      const hint = action.children.find(
        (child) => (child as FakeElement).className === "settings-connection-version-available",
      ) as FakeElement | undefined;
      expect(hint?.textContent).toBe("Update available");
      expect(hint?.title).toBe("Current version: 1.0.0\nLatest version: 1.1.0");
      expect(visibleText(row(agent))).not.toContain("1.1.0");
      if (agent === "pi") {
        expect(action.children.indexOf(updateButton(agent))).toBe(
          action.children.indexOf(hint) + 1,
        );
      }
    }
    for (const agent of ["claude-code", "kiro-cli", "grok", "omp"]) {
      expect(updateButton(agent)).toBeUndefined();
    }
    row("omp").dispatch("click", { target: null });
    expect(visibleText(content)).toContain("Could not complete");
    expect(visibleText(content)).not.toContain("private-native-output");
    const update = updateButton("pi");
    assert(update);
    update.dispatch("click", { stopPropagation() {} });
    update.dispatch("click", { stopPropagation() {} });
    await vi.waitFor(() => expect(visibleText(row("pi"))).toContain("Updating"));
    expect(installation.mock.calls.filter(([, , action]) => action === "update")).toEqual([
      ["local", "pi", "update"],
    ]);
    expect(updateButton("pi")?.disabled).toBe(true);
    updated.resolve({
      currentVersion: "1.1.0",
      latestVersion: "1.1.0",
      updateAvailable: false,
      canUpdate: true,
    });
    await vi.waitFor(() => expect(updateButton("pi")).toBeUndefined());
    expect(visibleText(row("pi"))).not.toContain("Update available");
    expect(visibleText(content)).toContain("Current version: 1.1.0");
    if (typeof cleanup === "function") cleanup();
    scope.dispose();
  });

  it("checks Harnesses when diagnostics finish, but ignores late results after closing", async () => {
    let ready = false;
    let notify = () => {};
    const result = deferred<{
      currentVersion: string;
      latestVersion: string;
      updateAvailable: boolean;
      canUpdate: boolean;
    }>();
    const installation = vi.fn(() => result.promise);
    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => ({
        adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
        hosts: [
          {
            hostId: "local",
            active: true,
            agents: [{ agent: "pi", availability: ready ? "ready" : "checking", error: null }],
          },
        ],
      }),
      installation,
      refresh: async () => undefined,
      subscribe: (listener) => {
        notify = listener;
        return () => {};
      },
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("en"),
      () => null,
      () => diagnostics,
    ).find(({ id }) => id === "connections");
    assert(page);
    const content = new FakeDocument().createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (op, handlers) => scope.runLatest(op, handlers),
    });
    expect(installation).not.toHaveBeenCalled();
    ready = true;
    notify();
    await vi.waitFor(() => expect(installation).toHaveBeenCalledOnce());
    if (typeof cleanup === "function") cleanup();
    scope.dispose();
    result.resolve({
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      updateAvailable: true,
      canUpdate: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(visibleText(content)).not.toContain("Update available");
  });

  it("places version controls in the selected Host's inspector and preserves them across diagnostics", async () => {
    const installation = vi.fn(async () => ({
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      updateAvailable: true,
      canUpdate: true,
    }));
    let notify: () => void = () => undefined;
    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => ({
        adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
        hosts: ["local", "remote-test"].map((hostId) => ({
          hostId,
          active: hostId === "local",
          agents: [{ agent: "pi" as const, availability: "ready" as const, error: null }],
        })),
      }),
      installation,
      refresh: async () => undefined,
      subscribe: (listener) => {
        notify = listener;
        return () => undefined;
      },
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("en"),
      () => null,
      () => diagnostics,
    ).find(({ id }) => id === "connections");
    if (!page) throw new Error("Expected Connections page");
    const doc = new FakeDocument();
    const content = doc.createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (op, handlers) => scope.runLatest(op, handlers),
    });
    await vi.waitFor(() => expect(installation).toHaveBeenCalledWith("local", "pi", "check"));
    expect(installation).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(visibleText(content)).toContain("Update available"));
    const row = descendants(content).find((element) => element.dataset.connectionItem === "pi");
    if (!row) throw new Error("Expected Pi row");
    row.dispatch("click", { target: null });
    const first = descendants(content).find((element) => element.dataset.harnessVersion === "pi");
    expect(first).toBeDefined();
    notify();
    expect(descendants(content).find((element) => element.dataset.harnessVersion === "pi")).toBe(
      first,
    );
    expect(installation).toHaveBeenCalledTimes(1);
    const remoteTab = descendants(content).find(
      (element) => element.dataset.connectionHostTab === "remote-test",
    );
    if (!remoteTab) throw new Error("Expected remote Host tab");
    remoteTab.dispatch("click");
    await vi.waitFor(() => expect(installation).toHaveBeenCalledWith("remote-test", "pi", "check"));
    expect(
      descendants(content).find((element) => element.dataset.harnessVersion === "pi"),
    ).not.toBe(first);
    if (typeof cleanup === "function") cleanup();
    scope.dispose();
  });
  it.each(["empty", "existing", "changed", "unreadable", "stale", "missing", "source changed"])(
    "guides a saved WorkBuddy path without overwriting settings (%s)",
    async (scenario) => {
      const messages = rendererSettingsMessages(scenario === "existing" ? "en" : "zh-CN");
      const path = "D:/Apps/WorkBuddy";
      const source = scenario === "existing" ? "workbuddy-cn" : "workbuddy";
      const target = source === "workbuddy" ? "workbuddy-cn" : "workbuddy";
      const from = pluginDescriptor(source).name;
      const to = pluginDescriptor(target).name;
      let original = scenario === "missing" ? null : scenario === "stale" ? "D:/New" : path;
      let destination = scenario === "existing" ? "D:/Other" : null;
      const writes: unknown[] = [];
      const diagnostics: RendererConnectionDiagnostics = {
        snapshot: () => ({
          adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
          hosts: [
            {
              hostId: "local",
              active: true,
              agents: [
                {
                  agent: source,
                  plugin: pluginDescriptor(source),
                  availability: "unavailable",
                  error: {
                    code: "invalidRequest",
                    retryable: false,
                    message: `${from}: ${path} is ${to}, not ${from}; select the ${target} Harness for it`,
                  },
                },
                {
                  agent: target,
                  plugin: pluginDescriptor(target),
                  availability: "notInstalled",
                  error: null,
                },
              ],
            },
          ],
        }),
        refresh: async () => undefined,
        subscribe: () => () => undefined,
        getLaunchSettings: async (_, agent) => {
          if (agent === target && scenario === "unreadable") throw new Error("read failed");
          return { path: agent === source ? original : destination, restartRequired: false };
        },
        setLaunchSettings: async (host, agent, value) => {
          writes.push([host, agent, value]);
          return { path: value, restartRequired: true };
        },
      };
      const page = createConnectionsSettingsPage(messages, () => diagnostics);
      const content = new FakeDocument("Win32").createElement("main");
      const scope = new RendererSettingsPageScope();
      const cleanup = page.mount({
        content: content as unknown as HTMLElement,
        signal: scope.signal,
        runLatest: (op, handlers) => scope.runLatest(op, handlers),
      });
      try {
        const find = (label: string) => descendants(content).find((el) => el.textContent === label);
        descendants(content)
          .find((el) => el.dataset.connectionItem === source)!
          .dispatch("click", { target: null });
        const input = () =>
          descendants(content).find((el) => el.tagName === "input" && el.type === "text")!;
        await vi.waitFor(() => expect(input().disabled).toBe(false));
        const open = find((scenario === "existing" ? "Go to " : "前往 ") + to);
        if (scenario === "stale" || scenario === "missing") {
          expect(open).toBeUndefined();
          return;
        }
        expect(open).toBeDefined();
        open!.click();
        await vi.waitFor(() => expect(find(messages.launchPathLoading)).toBeUndefined());
        expect(input().value).toBe(scenario === "unreadable" ? "" : (destination ?? path));
        expect(writes).toEqual([]);
        expect(find(messages.launchPathReset)?.disabled).toBe(true);
        if (scenario === "existing" || scenario === "unreadable") {
          expect(find(messages.launchPathSave)?.disabled).toBe(true);
          expect(
            find(
              scenario === "existing"
                ? messages.launchPathOccupied
                : messages.launchPathCheckFailed,
            ),
          ).toBeDefined();
          return;
        }
        if (scenario === "source changed") original = null;
        if (scenario === "changed") destination = "D:/Other";
        find(messages.launchPathSave)!.click();
        await vi.waitFor(() => expect(find(messages.launchPathSaving)).toBeUndefined());
        expect(writes).toEqual(destination || !original ? [] : [["local", target, path]]);
        expect(input().value).toBe(destination ?? path);
        if (scenario === "empty")
          expect(find(messages.launchPathCleanup.replace("{source}", from))).toBeDefined();
      } finally {
        if (typeof cleanup === "function") cleanup();
        scope.dispose();
      }
    },
  );
  it.each(["workbuddy", "workbuddy-cn", "zcode"] as const)(
    "edits %s launch settings in the local right-side inspector",
    async (agent) => {
      const messages = rendererSettingsMessages("zh-CN");
      let changed: () => void = () => undefined;
      const diagnostics: RendererConnectionDiagnostics = {
        snapshot: () => ({
          adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
          hosts: ["local", "remote-test"].map((hostId) => ({
            hostId,
            active: hostId === "local",
            agents: [
              { agent, plugin: pluginDescriptor(agent), availability: "notInstalled", error: null },
            ],
          })),
        }),
        refresh: vi.fn(async () => undefined),
        getLaunchSettings: vi.fn(async () => ({ path: null, restartRequired: false })),
        setLaunchSettings: vi.fn(async (_hostId, _agent, path) => ({
          path,
          restartRequired: true,
        })),
        subscribe: (listener) => {
          changed = listener;
          return () => undefined;
        },
      };
      const page = createDefaultRendererSettingsPages(
        messages,
        () => null,
        () => diagnostics,
      ).find(({ id }) => id === "connections");
      if (!page) throw new Error("Expected connections page");
      const document = new FakeDocument("Win32");
      const content = document.createElement("main");
      const scope = new RendererSettingsPageScope();
      const cleanup = page.mount({
        content: content as unknown as HTMLElement,
        signal: scope.signal,
        runLatest: (op, handlers) => scope.runLatest(op, handlers),
      });
      const row = descendants(content).find(({ dataset }) => dataset.connectionItem === agent);
      if (!row) throw new Error("Expected Harness row");
      row.dispatch("click", { target: null });
      const panel = elementWithClass(content, "settings-connection-inspector__body");
      const input = descendants(panel).find(({ tagName }) => tagName === "input");
      if (!input) throw new Error("Expected launch path input");
      expect(visibleText(panel)).toContain("安装目录");
      await vi.waitFor(() => expect(input.disabled).toBe(false));
      expect(diagnostics.getLaunchSettings).toHaveBeenCalledWith("local", agent);
      const save = descendants(panel).find(
        ({ textContent }) => textContent === messages.launchPathSave,
      );
      if (!save) throw new Error("Expected save button");
      expect(save.disabled).toBe(true);
      input.value = "D:\\Custom Apps";
      input.dispatch("input");
      changed();
      expect(descendants(content).find(({ tagName }) => tagName === "input")).toBe(input);
      expect(input.value).toBe("D:\\Custom Apps");
      save.dispatch("click");
      save.dispatch("click");
      await vi.waitFor(() => expect(visibleText(panel)).toContain(messages.launchPathRestart));
      expect(diagnostics.setLaunchSettings).toHaveBeenCalledExactlyOnceWith(
        "local",
        agent,
        input.value,
      );
      const reset = descendants(panel).find(
        ({ textContent }) => textContent === messages.launchPathReset,
      );
      if (!reset) throw new Error("Expected reset button");
      reset.dispatch("click");
      await vi.waitFor(() => expect(input.value).toBe(""));
      expect(diagnostics.setLaunchSettings).toHaveBeenLastCalledWith("local", agent, null);
      if (!diagnostics.setLaunchSettings) throw new Error("Expected settings writer");
      vi.mocked(diagnostics.setLaunchSettings).mockRejectedValueOnce(new Error("no access"));
      input.value = "missing";
      input.dispatch("input");
      save.dispatch("click");
      await vi.waitFor(() => expect(visibleText(panel)).toContain(messages.launchPathSaveError));
      expect(input.value).toBe("missing");
      const remote = descendants(content).find(
        ({ dataset }) => dataset.connectionHostTab === "remote-test",
      );
      if (!remote) throw new Error("Expected remote tab");
      remote.dispatch("click");
      expect(descendants(content).some(({ dataset }) => dataset.harnessLaunch)).toBe(false);
      cleanup?.();
      scope.dispose();
    },
  );
  it("keeps launch settings replaceable after they fail to load", async () => {
    const agent = "zcode";
    const messages = rendererSettingsMessages("en");
    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => ({
        adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
        hosts: [
          {
            hostId: "local",
            active: true,
            agents: [
              { agent, plugin: pluginDescriptor(agent), availability: "notInstalled", error: null },
            ],
          },
        ],
      }),
      refresh: vi.fn(async () => undefined),
      getLaunchSettings: vi.fn(async () => {
        throw new Error("unreadable");
      }),
      setLaunchSettings: vi.fn(async () => ({ path: null, restartRequired: true })),
      subscribe: () => () => undefined,
    };
    const page = createDefaultRendererSettingsPages(
      messages,
      () => null,
      () => diagnostics,
    ).find(({ id }) => id === "connections");
    if (!page) throw new Error("Expected connections page");
    const document = new FakeDocument("Win32");
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (op, handlers) => scope.runLatest(op, handlers),
    });
    const row = descendants(content).find(({ dataset }) => dataset.connectionItem === agent);
    if (!row) throw new Error("Expected Harness row");
    row.dispatch("click", { target: null });
    const panel = elementWithClass(content, "settings-connection-inspector__body");
    await vi.waitFor(() => expect(visibleText(panel)).toContain(messages.launchPathLoadError));
    const reset = descendants(panel).find(
      ({ textContent }) => textContent === messages.launchPathReset,
    );
    if (!reset) throw new Error("Expected reset button");
    expect(reset.disabled).toBe(false);
    reset.dispatch("click");
    await vi.waitFor(() => expect(visibleText(panel)).toContain(messages.launchPathRestart));
    expect(diagnostics.setLaunchSettings).toHaveBeenCalledExactlyOnceWith("local", agent, null);
    cleanup?.();
    scope.dispose();
  });
  it("offers automatic installation only for Harnesses with an install command", () => {
    const installation = vi.fn(async () => {
      throw new Error("not expected");
    });
    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => ({
        adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
        hosts: [
          {
            hostId: "local",
            active: true,
            agents: (["kiro-cli", "workbuddy", "zcode"] as const).map((agent) => ({
              agent,
              plugin: pluginDescriptor(agent),
              availability: "notInstalled" as const,
              error: null,
            })),
          },
        ],
      }),
      refresh: vi.fn(async () => undefined),
      installation,
      subscribe: () => () => undefined,
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("zh-CN"),
      () => null,
      () => diagnostics,
    ).find(({ id }) => id === "connections");
    if (!page) throw new Error("Expected connections page");
    const content = new FakeDocument().createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (op, handlers) => scope.runLatest(op, handlers),
    });
    const offersInstall = (agent: string): boolean => {
      const row = descendants(content).find(({ dataset }) => dataset.connectionItem === agent);
      if (!row) throw new Error("Expected Harness row");
      return descendants(row).some(
        ({ className }) => className === "settings-connection-install-link",
      );
    };
    expect(offersInstall("kiro-cli")).toBe(true);
    // Desktop apps are downloaded by the user; their plugins expose no installer.
    expect(offersInstall("workbuddy")).toBe(false);
    expect(offersInstall("zcode")).toBe(false);
    expect(installation).not.toHaveBeenCalled();
    cleanup?.();
    scope.dispose();
  });
  it("opens managed DSH Web only for the local Host and coalesces repeated clicks", async () => {
    const opened = deferred<undefined>();
    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => ({
        adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
        hosts: [
          {
            hostId: "local",
            active: true,
            agents: [
              {
                agent: "deepseek-harness",
                plugin: pluginDescriptor("deepseek-harness"),
                availability: "ready",
                error: null,
                webUiAvailable: true,
              },
            ],
          },
          {
            hostId: "remote-ssh-codex-managed:fixture",
            active: false,
            agents: [
              {
                agent: "deepseek-harness",
                plugin: pluginDescriptor("deepseek-harness"),
                availability: "ready",
                error: null,
                webUiAvailable: true,
              },
            ],
          },
        ],
      }),
      refresh: vi.fn(() => Promise.resolve()),
      openWebUi: vi.fn(() => opened.promise),
      subscribe: vi.fn(() => () => undefined),
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("zh-CN"),
      () => null,
      () => diagnostics,
    ).find(({ id }) => id === "connections");
    if (!page) throw new Error("Connections page is not registered");
    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });

    const dshRow = descendants(content).find(
      ({ dataset }) => dataset.connectionItem === "deepseek-harness",
    );
    if (!dshRow) throw new Error("DeepSeek Harness row is not rendered");
    dshRow.dispatch("click", { target: null });
    expect(visibleText(content)).toContain("0.3.0-rc.3");
    expect(visibleText(content)).toContain(
      pluginDescriptor("deepseek-harness").notice?.["zh-CN"] ?? "missing plugin notice",
    );
    const open = descendants(content).find(
      ({ dataset }) => dataset.connectionAction === "open-web-ui",
    );
    if (!open) throw new Error("DeepSeek Harness Web action is not rendered");
    expect(visibleNotesText(open)).toContain("打开 DeepSeek Harness Web");
    expect(descendants(content).some(({ href }) => href.includes("token="))).toBe(false);

    open.dispatch("click");
    open.dispatch("click");
    expect(diagnostics.openWebUi).toHaveBeenCalledOnce();
    expect(diagnostics.openWebUi).toHaveBeenCalledWith("local", "deepseek-harness");
    expect(open.disabled).toBe(true);
    opened.resolve(undefined);
    await vi.waitFor(() => expect(open.disabled).toBe(false));

    const remoteTab = descendants(content).find(
      ({ dataset }) => dataset.connectionHostTab === "remote-ssh-codex-managed:fixture",
    );
    if (!remoteTab) throw new Error("Remote Host tab is not rendered");
    remoteTab.dispatch("click");
    expect(
      descendants(content).find(({ dataset }) => dataset.connectionAction === "open-web-ui"),
    ).toBeUndefined();

    cleanup?.();
    scope.dispose();
  });

  it.each(["loaded", "failed", "unmounted"] as const)(
    "uses configured remote Host names without changing IDs (%s)",
    async (result) => {
      const hostId = "remote-ssh-codex-managed:8185b421-eeec-4f3b-bca7-21ea95341381";
      const request = Promise.withResolvers<CodexSshConnection[]>();
      const control: RemoteConnectionsControl = {
        ssh: {
          list: vi.fn(() => request.promise),
          save: vi.fn(),
          remove: vi.fn(),
          connect: vi.fn(),
          state: vi.fn(),
        },
        setup: vi.fn(),
        runtime: vi.fn(),
        update: vi.fn(),
      };
      const diagnostics: RendererConnectionDiagnostics = {
        snapshot: () => ({
          adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
          hosts: ["local", hostId, "remote-ssh-discovered:legacy"].map((id) => ({
            hostId: id,
            active: id === hostId,
            agents: [],
          })),
        }),
        refresh: vi.fn(),
        subscribe: () => () => undefined,
      };
      const page = createDefaultRendererSettingsPages(
        rendererSettingsMessages("zh-CN"),
        undefined,
        () => diagnostics,
        undefined,
        undefined,
        undefined,
        undefined,
        () => control,
      ).find(({ id }) => id === "connections");
      assert(page);
      const document = new FakeDocument();
      const content = document.createElement("main");
      const scope = new RendererSettingsPageScope();
      const cleanup = page.mount({
        content: content as unknown as HTMLElement,
        signal: scope.signal,
        runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
      });
      expect(control.ssh.list).toHaveBeenCalledWith(scope.signal);
      if (result === "unmounted") {
        scope.dispose();
        cleanup?.();
      }
      if (result === "failed") request.reject(new Error("Native connection list unavailable"));
      else
        request.resolve([
          {
            hostId,
            displayName: "公司电脑",
            source: "codex-managed",
            sshHost: "user@office",
            sshAlias: null,
            sshPort: null,
            identity: null,
            autoConnect: true,
          },
        ]);
      await request.promise.catch(() => undefined);
      const tabs = descendants(content).filter(({ dataset }) => dataset.connectionHostTab);
      expect(tabs.map(({ textContent }) => textContent)).toEqual([
        "本地",
        result === "loaded" ? "公司电脑" : hostId.split(":")[1],
        "legacy",
      ]);
      const remoteTab = tabs.find(({ dataset }) => dataset.connectionHostTab === hostId);
      assert(remoteTab);
      expect(remoteTab.getAttribute("aria-selected")).toBe("true");
      expect(remoteTab.title).toContain(remoteTab.textContent);
      if (result !== "unmounted") {
        cleanup?.();
        scope.dispose();
      }
    },
  );

  it("preserves in-flight Harness update status and batch progress when closing and reopening Settings", async () => {
    const ompUpdate = deferred<{
      currentVersion: string;
      latestVersion: string;
      updateAvailable: boolean;
      canUpdate: boolean;
    }>();
    const installation = vi.fn(async (_hostId: string, agent: string, action: string) => {
      if (action === "update" && agent === "omp") return ompUpdate.promise;
      if (action === "update") {
        return {
          currentVersion: "1.2.0",
          latestVersion: "1.2.0",
          updateAvailable: false,
          canUpdate: true,
        };
      }
      return {
        currentVersion: "0.85.1",
        latestVersion: "0.85.2",
        updateAvailable: agent === "omp" || agent === "pi",
        canUpdate: true,
      };
    });
    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => ({
        adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
        hosts: [
          {
            hostId: "local",
            active: true,
            agents: [
              {
                agent: "omp",
                plugin: pluginDescriptor("omp"),
                availability: "ready",
                error: null,
              },
              {
                agent: "pi",
                plugin: pluginDescriptor("pi"),
                availability: "ready",
                error: null,
              },
            ],
          },
        ],
      }),
      installation,
      refresh: vi.fn(async () => undefined),
      subscribe: () => () => undefined,
    };
    const store = createAgentGroupPreferenceStore(null);
    store.setSyncStatus("ready");
    const page = createConnectionsSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => diagnostics,
      () => store,
    );

    // Mount #1: start batch update, wait until Pi finishes (1/2) while Oh My Pi is still updating, then close Settings.
    const firstContent = new FakeDocument().createElement("main");
    const firstScope = new RendererSettingsPageScope();
    const firstCleanup = page.mount({
      content: firstContent as unknown as HTMLElement,
      signal: firstScope.signal,
      runLatest: (operation, handlers) => firstScope.runLatest(operation, handlers),
    });
    const bulkOf = (root: FakeElement) => {
      const button = descendants(root).find(
        ({ dataset }) => dataset.connectionAction === "update-all",
      );
      if (!button) throw new Error("Missing update-all button");
      return button;
    };
    await vi.waitFor(() =>
      expect(visibleNotesText(bulkOf(firstContent))).toContain("全部更新 (2)"),
    );
    bulkOf(firstContent).dispatch("click");
    await vi.waitFor(() => expect(visibleNotesText(bulkOf(firstContent))).toContain("更新中 1/2"));
    firstCleanup?.();
    firstScope.dispose();

    // Mount #2: reopen Settings while Oh My Pi is still updating.
    const secondContent = new FakeDocument().createElement("main");
    const secondScope = new RendererSettingsPageScope();
    const secondCleanup = page.mount({
      content: secondContent as unknown as HTMLElement,
      signal: secondScope.signal,
      runLatest: (operation, handlers) => secondScope.runLatest(operation, handlers),
    });

    const ompRow = descendants(secondContent).find(
      ({ dataset }) => dataset.connectionItem === "omp",
    );
    if (!ompRow) throw new Error("Missing Oh My Pi row on reopened page");
    expect(visibleText(ompRow)).toContain("更新中");
    expect(visibleNotesText(bulkOf(secondContent))).toContain("更新中 1/2");
    expect(bulkOf(secondContent).disabled).toBe(true);

    ompRow.dispatch("click", { target: null });
    expect(
      visibleText(elementWithClass(secondContent, "settings-connection-inspector__header")),
    ).toContain("更新中");
    const versionPanel = descendants(secondContent).find(
      ({ dataset }) => dataset.harnessVersion === "omp",
    );
    if (!versionPanel) throw new Error("Missing Oh My Pi version panel on reopened page");
    expect(visibleText(versionPanel)).toContain("当前版本: 0.85.1");
    expect(visibleText(versionPanel)).toContain("最新版本: 0.85.2");
    expect(visibleText(versionPanel)).toContain("正在更新…");
    expect(visibleText(versionPanel)).not.toContain("正在检查版本");
    expect(
      installation.mock.calls.filter(([, agent, action]) => agent === "omp" && action === "check"),
    ).toHaveLength(1);

    // Finish the pending Oh My Pi update while the reopened page is open.
    ompUpdate.resolve({
      currentVersion: "0.85.2",
      latestVersion: "0.85.2",
      updateAvailable: false,
      canUpdate: true,
    });
    await vi.waitFor(() => expect(visibleText(ompRow)).toContain("正常"));
    expect(visibleText(versionPanel)).toContain("当前版本: 0.85.2");
    expect(visibleText(versionPanel)).toContain("已确认更新成功");
    expect(visibleText(versionPanel)).toContain("可能要等该进程重启后才能使用新版本");
    expect(visibleText(secondContent)).toContain("已更新 2 项，0 项失败。");

    secondCleanup?.();
    secondScope.dispose();
  });
});

describe("Renderer Codex Accounts page", () => {
  const accountSnapshot = (
    accounts: { accountId: string; label: string; email?: string }[],
    currentAccountId: string | null = accounts[0]?.accountId ?? null,
    revision = 1,
  ) => ({
    version: 2 as const,
    currentAccountId,
    phase: "ready" as const,
    revision,
    instanceId: "settings-host",
    accounts: [...accounts],
  });

  it("renders cached Accounts before live metadata refresh completes", async () => {
    const refresh = Promise.withResolvers<CodexAccountListResult>();
    const cachedAccount = { accountId: "default", label: "Default" };
    const client = {
      listCodexAccounts: vi.fn(async () => accountSnapshot([cachedAccount])),
      refreshCodexAccounts: vi.fn(() => refresh.promise),
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("en"),
      () => null,
      () => null,
      () => client,
    ).find(({ id }) => id === "accounts");
    if (!page) throw new Error("Accounts page is not registered");
    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });
    await vi.waitFor(() => expect(visibleText(content)).toContain("Default"));
    expect(client.refreshCodexAccounts).toHaveBeenCalledOnce();
    expect(
      descendants(content).some(
        ({ tagName, children }) => tagName === "button" && children.includes("Add Codex account"),
      ),
    ).toBe(false);
    refresh.resolve(
      accountSnapshot([{ ...cachedAccount, email: "cached@example.com" }], "default", 2),
    );
    await vi.waitFor(() =>
      expect(descendants(content).some((element) => element.title === "cached@example.com")).toBe(
        true,
      ),
    );
    expect(visibleText(content)).toContain("cached");
    expect(visibleText(content)).not.toContain("CODEX_HOME");
    scope.dispose();
  });

  it("renders current Account quota and reset-card confirmation flow without login actions", async () => {
    const inspectCodexAccountUsage = vi.fn(async ({ accountId }: { accountId: string }) => ({
      accountId,
      usage: null,
      accountCredits: {
        usedPercent: 85,
        periodType: "five_hour" as const,
        resetsAt: "2026-09-10T03:32:00.000Z",
        resetCredits: { availableCount: 2 },
      },
      freshness: "cached" as const,
      observedAt: "2026-09-10T03:32:00.000Z",
    }));
    const consumeCodexResetCredit = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("Expired"), { jsonRpcCode: -32041 }))
      .mockRejectedValueOnce(Object.assign(new Error("Rate limited"), { code: -32043 }))
      .mockResolvedValueOnce({
        outcome: "reset" as const,
        accountId: "work",
        usage: null,
        accountCredits: {
          usedPercent: 0,
          periodType: "five_hour" as const,
          resetsAt: "2026-09-10T08:32:00.000Z",
          resetCredits: { availableCount: 1 },
        },
        freshness: "live" as const,
        observedAt: "2026-09-10T03:33:00.000Z",
      });
    const client = {
      listCodexAccounts: vi.fn(async () =>
        accountSnapshot([{ accountId: "work", label: "Work", email: "work@example.com" }], "work"),
      ),
      inspectCodexAccountUsage,
      consumeCodexResetCredit,
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("zh-CN"),
      () => null,
      () => null,
      () => client,
    ).find(({ id }) => id === "accounts");
    if (!page) throw new Error("Accounts page is not registered");
    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });
    await vi.waitFor(() =>
      expect(inspectCodexAccountUsage).toHaveBeenCalledWith({ accountId: "work" }),
    );
    expect(visibleText(content)).toContain("work@example.com");
    expect(visibleText(content)).toContain("2 张");
    expect(
      descendants(content)
        .filter((element) => element.tagName === "button")
        .map((element) => element.textContent),
    ).not.toContain("登录");
    expect(visibleText(content)).not.toContain("添加 Codex 账号");

    // Expand reset-card details and click "使用重置卡"
    const summaryButton = descendants(content).find(
      (element) =>
        element.tagName === "button" && element.className === "settings-account-reset-summary",
    );
    summaryButton?.dispatch("click");
    const useButton = descendants(content).find(
      (element) => element.tagName === "button" && element.textContent === "使用重置卡",
    );
    expect(useButton).toBeDefined();
    useButton?.dispatch("click");

    const dialog = descendants(content).find((element) => element.tagName === "dialog");
    expect(dialog?.open).toBe(true);
    expect(visibleText(dialog!)).toContain("不可撤销");

    // First confirm fails with Desktop-style jsonRpcCode -32041 -> localized auth error
    const confirmButton = descendants(dialog!).find(
      (element) => element.tagName === "button" && element.textContent === "确认使用",
    );
    confirmButton?.dispatch("click");
    await vi.waitFor(() => expect(consumeCodexResetCredit).toHaveBeenCalledTimes(1));
    const firstKey = consumeCodexResetCredit.mock.calls[0]?.[0]?.idempotencyKey;
    expect(typeof firstKey).toBe("string");
    expect(firstKey.length).toBeGreaterThan(0);
    await vi.waitFor(() => expect(visibleText(dialog!)).toContain("Codex 登录已过期"));
    expect(dialog?.open).toBe(true);

    // Second confirm fails with Web-style code -32043 -> localized rate-limit error, reusing key
    confirmButton?.dispatch("click");
    await vi.waitFor(() => expect(consumeCodexResetCredit).toHaveBeenCalledTimes(2));
    expect(consumeCodexResetCredit.mock.calls[1]?.[0]?.idempotencyKey).toBe(firstKey);
    await vi.waitFor(() => expect(visibleText(dialog!)).toContain("请求过于频繁"));

    // Third confirm succeeds inside the same dialog, reusing idempotencyKey and refreshing quota
    confirmButton?.dispatch("click");
    await vi.waitFor(() => expect(consumeCodexResetCredit).toHaveBeenCalledTimes(3));
    expect(consumeCodexResetCredit.mock.calls[2]?.[0]?.idempotencyKey).toBe(firstKey);
    await vi.waitFor(() => expect(visibleText(dialog!)).toContain("已使用 1 张重置卡，额度已重置"));
    expect(visibleText(content)).toContain("1 张");
    expect(visibleText(content)).toContain("100%");
    scope.dispose();
  });

  it("falls back to forced usage reload when consume returns stale cached accountCredits", async () => {
    const inspectCodexAccountUsage = vi
      .fn()
      .mockResolvedValueOnce({
        accountId: "work",
        usage: null,
        accountCredits: {
          usedPercent: 85,
          periodType: "five_hour" as const,
          resetsAt: "2026-09-10T03:32:00.000Z",
          resetCredits: { availableCount: 2 },
        },
        freshness: "live" as const,
        observedAt: "2026-09-10T03:32:00.000Z",
      })
      .mockResolvedValueOnce({
        accountId: "work",
        usage: null,
        accountCredits: {
          usedPercent: 0,
          periodType: "five_hour" as const,
          resetsAt: "2026-09-10T08:32:00.000Z",
          resetCredits: { availableCount: 1 },
        },
        freshness: "live" as const,
        observedAt: "2026-09-10T03:33:10.000Z",
      });
    const consumeCodexResetCredit = vi.fn(async () => ({
      outcome: "reset" as const,
      accountId: "work",
      usage: null,
      // Stale pre-redeem snapshot returned when immediate post-redeem refresh failed.
      accountCredits: {
        usedPercent: 85,
        periodType: "five_hour" as const,
        resetsAt: "2026-09-10T03:32:00.000Z",
        resetCredits: { availableCount: 2 },
      },
      freshness: "cached" as const,
      observedAt: "2026-09-10T03:32:00.000Z",
    }));
    const client = {
      listCodexAccounts: vi.fn(async () =>
        accountSnapshot([{ accountId: "work", label: "Work", email: "work@example.com" }], "work"),
      ),
      inspectCodexAccountUsage,
      consumeCodexResetCredit,
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("zh-CN"),
      () => null,
      () => null,
      () => client,
    ).find(({ id }) => id === "accounts");
    if (!page) throw new Error("Accounts page is not registered");
    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });
    await vi.waitFor(() =>
      expect(inspectCodexAccountUsage).toHaveBeenCalledWith({ accountId: "work" }),
    );
    const summaryButton = descendants(content).find(
      (element) =>
        element.tagName === "button" && element.className === "settings-account-reset-summary",
    );
    summaryButton?.dispatch("click");
    const useButton = descendants(content).find(
      (element) => element.tagName === "button" && element.textContent === "使用重置卡",
    );
    useButton?.dispatch("click");
    const dialog = descendants(content).find((element) => element.tagName === "dialog");
    const confirmButton = descendants(dialog!).find(
      (element) => element.tagName === "button" && element.textContent === "确认使用",
    );
    confirmButton?.dispatch("click");
    await vi.waitFor(() =>
      expect(inspectCodexAccountUsage).toHaveBeenCalledWith({ accountId: "work", refresh: true }),
    );
    await vi.waitFor(() => expect(visibleText(content)).toContain("100%"));
    expect(visibleText(content)).toContain("1 张");
    scope.dispose();
  });

  it("invalidates in-flight SWR usage refresh after a live reset-credit redemption", async () => {
    const inFlightRefresh = deferred<{
      accountId: string;
      usage: null;
      accountCredits: {
        usedPercent: number;
        periodType: "five_hour";
        resetsAt: string;
        resetCredits: { availableCount: number };
      };
      freshness: "live";
      observedAt: string;
    }>();
    const inspectCodexAccountUsage = vi
      .fn()
      .mockResolvedValueOnce({
        accountId: "work",
        usage: null,
        accountCredits: {
          usedPercent: 85,
          periodType: "five_hour" as const,
          resetsAt: "2026-09-10T03:32:00.000Z",
          resetCredits: { availableCount: 2 },
        },
        freshness: "live" as const,
        observedAt: "2026-09-10T03:32:00.000Z",
      })
      .mockImplementationOnce(() => inFlightRefresh.promise);
    const consumeCodexResetCredit = vi.fn(async () => ({
      outcome: "reset" as const,
      accountId: "work",
      usage: null,
      accountCredits: {
        usedPercent: 0,
        periodType: "five_hour" as const,
        resetsAt: "2026-09-10T08:32:00.000Z",
        resetCredits: { availableCount: 1 },
      },
      freshness: "live" as const,
      observedAt: "2026-09-10T03:33:00.000Z",
    }));
    const client = {
      listCodexAccounts: vi.fn(async () =>
        accountSnapshot([{ accountId: "work", label: "Work", email: "work@example.com" }], "work"),
      ),
      inspectCodexAccountUsage,
      consumeCodexResetCredit,
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("zh-CN"),
      () => null,
      () => null,
      () => client,
    ).find(({ id }) => id === "accounts");
    if (!page) throw new Error("Accounts page is not registered");
    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });

    await vi.waitFor(() => expect(visibleText(content)).toContain("2 张"));

    // Start a manual usage refresh that remains in flight during reset-credit redemption.
    const refreshButton = descendants(content).find(
      (element) =>
        element.tagName === "button" && element.getAttribute("aria-label") === "刷新额度",
    );
    expect(refreshButton).toBeDefined();
    refreshButton!.dispatch("click");
    await vi.waitFor(() => expect(inspectCodexAccountUsage).toHaveBeenCalledTimes(2));
    expect(refreshButton!.disabled).toBe(true);

    // Redeem a reset credit while the earlier usage refresh is still pending.
    const summaryButton = descendants(content).find(
      (element) =>
        element.tagName === "button" && element.className === "settings-account-reset-summary",
    );
    summaryButton?.dispatch("click");
    const useButton = descendants(content).find(
      (element) => element.tagName === "button" && element.textContent === "使用重置卡",
    );
    useButton?.dispatch("click");
    const dialog = descendants(content).find((element) => element.tagName === "dialog");
    const confirmButton = descendants(dialog!).find(
      (element) => element.tagName === "button" && element.textContent === "确认使用",
    );
    confirmButton?.dispatch("click");

    await vi.waitFor(() => expect(visibleText(content)).toContain("100%"));
    expect(visibleText(content)).toContain("1 张");
    expect(refreshButton!.disabled).toBe(false);

    // Resolve the earlier pre-redemption usage refresh: it must NOT overwrite live redemption state.
    inFlightRefresh.resolve({
      accountId: "work",
      usage: null,
      accountCredits: {
        usedPercent: 85,
        periodType: "five_hour",
        resetsAt: "2026-09-10T03:32:00.000Z",
        resetCredits: { availableCount: 2 },
      },
      freshness: "live",
      observedAt: "2026-09-10T03:32:10.000Z",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(visibleText(content)).toContain("100%");
    expect(visibleText(content)).toContain("1 张");
    expect(visibleText(content)).not.toContain("2 张");
    scope.dispose();
  });
});

describe("Renderer Updates page", () => {
  it.each(["succeeded", "failed"] as const)(
    "keeps polling after start/status timeouts until the Host reports %s",
    async (terminalPhase) => {
      vi.useFakeTimers();
      const request = deferred<{ status: UpdateStatus }>();
      const client = {
        // A failed terminal status is re-checked; the Host then reports the same record.
        checkUpdate: vi
          .fn<() => Promise<UpdateCheckResult>>()
          .mockResolvedValueOnce(updateCheck())
          .mockResolvedValue(updateCheck(updateStatus(terminalPhase))),
        startUpdate: vi.fn(() => request.promise),
        readUpdateStatus: vi
          .fn<() => Promise<{ status: UpdateStatus | null }>>()
          .mockRejectedValueOnce(new RendererUpdateRequestTimeoutError())
          .mockResolvedValueOnce({ status: null })
          .mockResolvedValueOnce({ status: updateStatus("prepared") })
          .mockResolvedValueOnce({ status: updateStatus("downloading") })
          .mockResolvedValueOnce({ status: updateStatus(terminalPhase) }),
      };
      const page = createDefaultRendererSettingsPages(undefined, () => client).find(
        ({ id }) => id === "updates",
      );
      if (!page) throw new Error("Updates page is not registered");
      const document = new FakeDocument();
      const content = document.createElement("main");
      const scope = new RendererSettingsPageScope();
      const cleanup = page.mount({
        content: content as unknown as HTMLElement,
        signal: scope.signal,
        runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
      });
      try {
        await vi.advanceTimersByTimeAsync(0);
        const panel = elementWithClass(content, "settings-update-panel");
        const button = descendants(panel).find(({ tagName }) => tagName === "button");
        if (!button) throw new Error("Update button is not rendered");
        button.dispatch("click");
        await vi.advanceTimersByTimeAsync(RENDERER_UPDATE_REQUEST_TIMEOUT_MS);
        expect(panel.dataset.updateState).toBe("pending");
        for (const [index, phase] of [
          "pending",
          "pending",
          "prepared",
          "downloading",
          terminalPhase,
        ].entries()) {
          expect(document.defaultView.setTimeout).toHaveBeenCalledTimes(index + 1);
          const poll = vi.mocked(document.defaultView.setTimeout).mock.calls.at(-1)?.[0];
          if (typeof poll !== "function") throw new Error("Missing status poll callback");
          poll();
          await vi.advanceTimersByTimeAsync(0);
          expect(panel.dataset.updateState).toBe(phase);
        }
        expect(client.startUpdate).toHaveBeenCalledOnce();
        expect(client.readUpdateStatus).toHaveBeenCalledTimes(5);
        expect(document.defaultView.setTimeout).toHaveBeenCalledTimes(5);
        request.resolve({ status: updateStatus("prepared") });
        await vi.advanceTimersByTimeAsync(0);
        expect(panel.dataset.updateState).toBe(terminalPhase);
      } finally {
        cleanup?.();
        scope.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("shows updates as unavailable when the Host has no update capability", async () => {
    const client = {
      checkUpdate: vi.fn(async () => null),
      startUpdate: vi.fn(),
      readUpdateStatus: vi.fn(),
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("zh-CN"),
      () => client,
    ).find(({ id }) => id === "updates");
    if (!page) throw new Error("Updates page is not registered");

    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });

    const panel = elementWithClass(content, "settings-update-panel");
    await vi.waitFor(() => expect(panel.dataset.updateState).toBe("unavailable"));
    expect(visibleText(panel)).toContain("运行时尚未安装该项能力");
    expect(visibleText(panel)).not.toContain("当前已是最新版本");
    expect(descendants(panel).some(({ tagName }) => tagName === "button")).toBe(false);

    cleanup?.();
    scope.dispose();
  });

  it("clears the previous check when Retry finds updates unavailable", async () => {
    const client = {
      checkUpdate: vi
        .fn<() => Promise<UpdateCheckResult | null>>()
        .mockResolvedValueOnce({ ...updateCheck(), error: "network down" })
        .mockResolvedValueOnce(null),
      startUpdate: vi.fn(),
      readUpdateStatus: vi.fn(),
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("zh-CN"),
      () => client,
    ).find(({ id }) => id === "updates");
    if (!page) throw new Error("Updates page is not registered");

    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });

    const panel = elementWithClass(content, "settings-update-panel");
    const metadata = elementWithClass(content, "settings-update-metadata");
    const manualNpm = descendants(content).find(
      ({ className }) => className === "settings-update-manual",
    );
    await vi.waitFor(() => expect(panel.dataset.updateState).toBe("error"));
    expect(visibleText(metadata)).toContain("v1.2.3");
    expect(manualNpm?.hidden).toBe(false);

    const retry = descendants(panel).find(
      ({ tagName, children }) => tagName === "button" && children.includes("重试"),
    );
    if (!retry) throw new Error("Missing Retry button");
    retry.dispatch("click");
    await vi.waitFor(() => expect(panel.dataset.updateState).toBe("unavailable"));
    expect(visibleText(metadata)).not.toMatch(/v1\.2\.[23]/);
    expect(manualNpm?.hidden).toBe(true);
    expect(elementWithClass(content, "settings-update-controls").className).toBe(
      "settings-update-controls",
    );

    cleanup?.();
    scope.dispose();
  });

  it.each([
    [undefined, undefined, "settings-update-error", ["button"]],
    ["restored", "succeeded", "settings-update-summary", ["button"]],
    ["restored", "failed", "settings-update-error", ["button"]],
    ["failed", undefined, "settings-update-error", ["a", "button"]],
  ] as const)(
    "renders update diagnostics when rollback is %s",
    async (rollback, serviceRecovery, diagnosticClass, actionTags) => {
      const serviceStopOutput =
        "Host stopped; interrupted 7 running task(s)\n<script>not markup</script>\n";
      const error = "Installer error";
      const status: UpdateStatus = {
        ...updateStatus("failed", "windows-installer"),
        serviceStopOutput,
        error,
        rollback,
        serviceRecovery,
      };
      const client = {
        checkUpdate: vi.fn(async () => ({
          ...updateCheck(status),
          installation: status.installation,
        })),
        startUpdate: vi.fn(),
        readUpdateStatus: vi.fn(async () => ({ status: null })),
      };
      const page = createDefaultRendererSettingsPages(
        rendererSettingsMessages("zh-CN"),
        () => client,
      ).find(({ id }) => id === "updates");
      if (!page) throw new Error("Updates page is not registered");
      const document = new FakeDocument("Win32");
      const content = document.createElement("main");
      const scope = new RendererSettingsPageScope();
      const cleanup = page.mount({
        content: content as unknown as HTMLElement,
        signal: scope.signal,
        runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
      });
      await vi.waitFor(() =>
        expect(elementWithClass(content, "settings-update-service-stop-output").textContent).toBe(
          serviceStopOutput,
        ),
      );
      const panel = elementWithClass(content, "settings-update-panel");
      expect(panel.dataset.updateState).toBe("failed");
      expect(panel.dataset.inline).toBeUndefined();
      expect(elementWithClass(panel, diagnosticClass).textContent).toBe(error);
      const actions = descendants(elementWithClass(panel, "settings-update-actions")).filter(
        ({ tagName }) => tagName === "a" || tagName === "button",
      );
      expect(actions.map(({ tagName }) => tagName)).toEqual(actionTags);
      expect(actions[0]?.className).toBe("settings-command-button");
      if (rollback === "failed") {
        expect(actions[0]?.href).toMatch(/releases\/download\/v1\.2\.3\/.*\.exe$/u);
        expect(actions[1]?.className).toBe(
          "settings-command-button settings-command-button--secondary",
        );
      }
      cleanup?.();
      scope.dispose();
    },
  );

  const legacyCleanup = "Directory not empty (os error 66); service recovery succeeded";
  const firstRestart = "codexhost services did not become ready after restart (2 minutes)";
  const legacyRestart = `${firstRestart}; service recovery succeeded`;
  const warningTitle = "已更新至 v0.49.0，但更新过程中出现问题。";
  const restartDetail = "更新后首次重启未成功，自动重试后服务已恢复，可继续使用。";
  it.each([
    [
      "legacy cleanup",
      true,
      { error: legacyCleanup },
      warningTitle,
      ".codexhost-backup-*.app",
      false,
    ],
    [
      "legacy cleanup on older version",
      false,
      { error: legacyCleanup },
      "更新失败。服务已恢复，可继续使用。",
      null,
      true,
    ],
    ["legacy restart", true, { error: legacyRestart }, warningTitle, restartDetail, true],
    [
      "structured restart",
      true,
      { error: firstRestart, serviceRecovery: "succeeded" },
      warningTitle,
      restartDetail,
      true,
    ],
    [
      "legacy restart on older version",
      false,
      { error: legacyRestart },
      "服务已恢复，可继续使用。",
      null,
      true,
    ],
    [
      "rollback failed before manual install",
      true,
      { error: "Installer error", rollback: "failed" },
      warningTitle,
      null,
      true,
    ],
  ] as const)(
    "renders the update result for %s",
    async (_scenario, current, outcome, title, detail, showDiagnostic) => {
      const version = current ? "0.49.0" : "0.48.0";
      const status: UpdateStatus = {
        ...updateStatus("failed", "macos-dmg"),
        ...outcome,
        serviceStopOutput: "Shared Host stopped",
        version: "0.49.0",
      };
      const client = {
        checkUpdate: vi.fn(async () => ({
          ...updateCheck(status),
          currentVersion: version,
          installation: "macos-dmg" as const,
          latestVersion: status.version,
          updateAvailable: version !== status.version,
        })),
        startUpdate: vi.fn(),
        readUpdateStatus: vi.fn(async () => ({ status })),
      };
      const page = createDefaultRendererSettingsPages(
        rendererSettingsMessages("zh-CN"),
        () => client,
      ).find(({ id }) => id === "updates");
      if (!page) throw new Error("Updates page is not registered");

      const document = new FakeDocument();
      const content = document.createElement("main");
      const scope = new RendererSettingsPageScope();
      const cleanup = page.mount({
        content: content as unknown as HTMLElement,
        signal: scope.signal,
        runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
      });
      const panel = elementWithClass(content, "settings-update-panel");
      await vi.waitFor(() =>
        expect(panel.dataset.updateState).toBe(current ? "warning" : "failed"),
      );
      const text = visibleText(panel);
      expect(text).toContain(title);
      expect(text.includes(outcome.error)).toBe(showDiagnostic);
      expect(text.includes("Shared Host stopped")).toBe(!current);
      if (detail) expect(text).toContain(detail);
      if (current) {
        expect(text).not.toContain("重新安装");
        expect(
          descendants(panel).some(({ tagName }) => tagName === "a" || tagName === "button"),
        ).toBe(false);
        if (showDiagnostic)
          expect(descendants(panel)).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                className: "settings-update-summary",
                textContent: outcome.error,
              }),
            ]),
          );
      }
      expect(elementWithClass(content, "settings-update-controls").dataset.fallback).toBe(
        String(!current),
      );
      cleanup?.();
      scope.dispose();
    },
  );

  it.each([
    ["the same record", {}, "warning", [warningTitle, restartDetail], null],
    [
      "a release check error",
      { latestVersion: null, updateAvailable: false, error: "GitHub release check failed" },
      "failed",
      [firstRestart],
      "GitHub release check failed",
    ],
    [
      "a failed background download of a newer release",
      { backgroundPhase: "failed" as const, backgroundError: "network reset" },
      "failed",
      ["已发现新版本 v0.50.0，后台自动下载失败", "network reset"],
      warningTitle,
    ],
  ] as const)(
    "re-checks a recovered failure from polling when the check returns %s",
    async (_scenario, recheck, state, shown, hidden) => {
      const recovered: UpdateStatus = {
        ...updateStatus("failed", "macos-dmg"),
        version: "0.49.0",
        error: firstRestart,
        serviceRecovery: "succeeded",
      };
      const check = (status: UpdateStatus, currentVersion: string): UpdateCheckResult => ({
        ...updateCheck(status),
        installation: "macos-dmg",
        currentVersion,
        latestVersion: "0.50.0",
      });
      const client = {
        checkUpdate: vi
          .fn<() => Promise<UpdateCheckResult>>()
          .mockResolvedValueOnce(
            check(
              { ...recovered, phase: "restarting", error: null, serviceRecovery: undefined },
              "0.48.0",
            ),
          )
          .mockResolvedValue({ ...check(recovered, "0.49.0"), ...recheck }),
        startUpdate: vi.fn(),
        readUpdateStatus: vi.fn(async () => ({ status: recovered })),
      };
      const page = createDefaultRendererSettingsPages(
        rendererSettingsMessages("zh-CN"),
        () => client,
      ).find(({ id }) => id === "updates");
      if (!page) throw new Error("Updates page is not registered");
      const document = new FakeDocument();
      const content = document.createElement("main");
      const scope = new RendererSettingsPageScope();
      const cleanup = page.mount({
        content: content as unknown as HTMLElement,
        signal: scope.signal,
        runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
      });
      const panel = elementWithClass(content, "settings-update-panel");
      await vi.waitFor(() => expect(panel.dataset.updateState).toBe("restarting"));
      const poll = vi.mocked(document.defaultView.setTimeout).mock.calls.at(-1)?.[0];
      if (typeof poll !== "function") throw new Error("Missing status poll callback");
      poll();
      await vi.waitFor(() => expect(client.checkUpdate).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(panel.dataset.updateState).toBe(state));
      for (const text of shown) expect(visibleText(panel)).toContain(text);
      if (hidden) expect(visibleText(panel)).not.toContain(hidden);
      if (state === "warning") {
        // The newer release stays installable from the warning.
        const buttons = descendants(panel).filter(({ tagName }) => tagName === "button");
        expect(buttons).toHaveLength(1);
        expect(buttons[0]?.children).toContain("更新");
      }
      cleanup?.();
      scope.dispose();
    },
  );

  it("keeps failed Host stop output visible when release check fails", async () => {
    const serviceStopOutput = "Shared Host stopped; interrupted 2 running task(s)\n";
    const client = {
      checkUpdate: vi.fn(async () => ({
        ...updateCheck({ ...updateStatus("failed"), serviceStopOutput }),
        latestVersion: null,
        updateAvailable: false,
        installationAvailable: false,
        error: "GitHub release check failed",
      })),
      startUpdate: vi.fn(),
      readUpdateStatus: vi.fn(async () => ({ status: null })),
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("zh-CN"),
      () => client,
    ).find(({ id }) => id === "updates");
    if (!page) throw new Error("Updates page is not registered");
    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });
    await vi.waitFor(() => {
      const panel = elementWithClass(content, "settings-update-panel");
      expect(panel.dataset.updateState).toBe("error");
      expect(elementWithClass(content, "settings-update-service-stop-output").textContent).toBe(
        serviceStopOutput,
      );
      expect(visibleText(panel)).toContain("GitHub release check failed");
    });
    expect(elementWithClass(content, "settings-update-panel").dataset.inline).toBeUndefined();
    cleanup?.();
    scope.dispose();
  });

  it("hides Host stop output after a succeeded update when already up to date", async () => {
    const serviceStopOutput = "Shared Host stopped; interrupted 0 running task(s)\n";
    const client = {
      checkUpdate: vi.fn(async () => ({
        ...updateCheck({ ...updateStatus("succeeded", "macos-dmg"), serviceStopOutput }),
        currentVersion: "1.2.3",
        installation: "macos-dmg" as const,
        latestVersion: "1.2.3",
        updateAvailable: false,
      })),
      startUpdate: vi.fn(),
      readUpdateStatus: vi.fn(async () => ({ status: null })),
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("zh-CN"),
      () => client,
    ).find(({ id }) => id === "updates");
    if (!page) throw new Error("Updates page is not registered");
    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });
    await vi.waitFor(() => {
      const panel = elementWithClass(content, "settings-update-panel");
      expect(panel.dataset.updateState).toBe("current");
      expect(visibleText(panel)).toContain("当前已是最新版本。");
    });
    expect(
      descendants(content).find(
        (element) => element.className === "settings-update-service-stop-output",
      ),
    ).toBeUndefined();
    expect(visibleText(elementWithClass(content, "settings-update-panel"))).not.toContain(
      "Shared Host stopped",
    );
    cleanup?.();
    scope.dispose();
  });

  it("shows only the Update action before an update starts and ignores stale success state", async () => {
    const client = {
      checkUpdate: vi.fn(async () => updateCheck(updateStatus("succeeded"))),
      startUpdate: vi.fn(),
      readUpdateStatus: vi.fn(async () => ({ status: null })),
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("zh-CN"),
      () => client,
    ).find(({ id }) => id === "updates");
    if (!page) throw new Error("Updates page is not registered");

    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });

    await vi.waitFor(() => {
      const panel = elementWithClass(content, "settings-update-panel");
      expect(visibleText(panel)).toContain("更新");
      expect(visibleText(panel)).not.toContain("更新安装成功");
      expect(visibleText(panel)).not.toContain("有新版本可用");
    });
    expect(client.startUpdate).not.toHaveBeenCalled();

    cleanup?.();
    scope.dispose();
  });

  it("keeps a manual GitHub Releases download available before discovery and after update failure", async () => {
    const client = {
      checkUpdate: vi.fn(async () => updateCheck()),
      startUpdate: vi.fn(async () => {
        throw new Error("download failed");
      }),
      readUpdateStatus: vi.fn(async () => ({ status: null })),
    };
    const page = createDefaultRendererSettingsPages(undefined, () => client).find(
      ({ id }) => id === "updates",
    );
    if (!page) throw new Error("Updates page is not registered");

    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });

    const releaseLink = descendants(content).find(
      (candidate) =>
        candidate.tagName === "a" &&
        visibleNotesText(candidate).includes("Download from GitHub Releases"),
    );
    if (!releaseLink) throw new Error("GitHub Releases link is not rendered");
    expect(releaseLink.href).toBe(CODEXHOST_RELEASES_LATEST_URL);
    expect(releaseLink.target).toBe("_blank");
    expect(releaseLink.rel).toBe("noopener noreferrer");

    await vi.waitFor(() => {
      expect(releaseLink.href).toBe(
        "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
      );
    });

    const panel = elementWithClass(content, "settings-update-panel");
    const updateButton = descendants(panel).find(({ tagName }) => tagName === "button");
    if (!updateButton) throw new Error("Update command is not rendered");
    updateButton.dispatch("click");

    await vi.waitFor(() => {
      expect(panel.dataset.updateState).toBe("failed");
    });
    expect(descendants(content)).toContain(releaseLink);
    expect(releaseLink.href).toBe(
      "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
    );

    cleanup?.();
    scope.dispose();
  });

  it("points to GitHub Releases without a retry or internal detail when the update request fails", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = {
      checkUpdate: vi.fn(async () => {
        throw new Error("Renderer Model request manager is unavailable");
      }),
      startUpdate: vi.fn(),
      readUpdateStatus: vi.fn(async () => ({ status: null })),
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("zh-CN"),
      () => client,
    ).find(({ id }) => id === "updates");
    if (!page) throw new Error("Updates page is not registered");

    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });

    const panel = elementWithClass(content, "settings-update-panel");
    await vi.waitFor(() => expect(panel.dataset.updateState).toBe("failed"));
    expect(visibleText(panel)).toContain("暂时无法自动更新");
    expect(visibleText(content)).not.toContain("request manager");
    expect(descendants(panel).find(({ tagName }) => tagName === "button")).toBeUndefined();
    expect(
      descendants(content).find(
        (candidate) =>
          candidate.tagName === "a" && visibleNotesText(candidate).includes("GitHub Releases"),
      ),
    ).toBeDefined();
    expect(client.checkUpdate).toHaveBeenCalledOnce();
    expect(consoleError).toHaveBeenCalled();

    consoleError.mockRestore();
    cleanup?.();
    scope.dispose();
  });

  it.each(["npm", "windows-installer"] as const)(
    "distinguishes Windows %s installation update source and download target",
    async (installation) => {
      const client = {
        checkUpdate: vi.fn(async () => ({ ...updateCheck(), installation })),
        startUpdate: vi.fn(),
        readUpdateStatus: vi.fn(async () => ({ status: null })),
      };
      const page = createDefaultRendererSettingsPages(
        rendererSettingsMessages("en"),
        () => client,
      ).find(({ id }) => id === "updates");
      if (!page) throw new Error("Updates page is not registered");

      const document = new FakeDocument("Win32");
      const content = document.createElement("main");
      const scope = new RendererSettingsPageScope();
      const cleanup = page.mount({
        content: content as unknown as HTMLElement,
        signal: scope.signal,
        runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
      });

      await vi.waitFor(() => {
        const update = descendants(elementWithClass(content, "settings-update-panel")).find(
          ({ tagName }) => tagName === "button",
        );
        expect(update).toBeDefined();
      });
      if (installation === "npm") {
        expect(visibleText(content)).toContain("npm install -g @codexhost/cli@latest");
      } else {
        const link = descendants(content).find(
          ({ tagName, href }) =>
            tagName === "a" &&
            href ===
              "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.2.3/codexhost-1.2.3-windows-x64.exe",
        );
        expect(link).toMatchObject({ target: "_blank", rel: "noopener noreferrer" });
      }

      cleanup?.();
      scope.dispose();
    },
  );

  it("offers no update until the npm registry has synced the release", async () => {
    const client = {
      checkUpdate: vi.fn(async () => ({ ...updateCheck(), installationAvailable: false })),
      startUpdate: vi.fn(),
      readUpdateStatus: vi.fn(async () => ({ status: null })),
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("zh-CN"),
      () => client,
    ).find(({ id }) => id === "updates");
    if (!page) throw new Error("Updates page is not registered");
    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });

    const panel = elementWithClass(content, "settings-update-panel");
    await vi.waitFor(() => expect(visibleText(panel)).toContain("npm 源还没有同步"));
    expect(panel.dataset.inline).toBeUndefined();
    expect(descendants(panel).some(({ tagName }) => tagName === "button")).toBe(false);

    cleanup?.();
    scope.dispose();
  });

  it("renders Restart to update when staged ready and prompts confirmation when tasks are running", async () => {
    const client = {
      checkUpdate: vi.fn(async () => ({
        ...updateCheck(),
        stagedVersion: "1.2.3",
        backgroundPhase: "ready" as const,
        backgroundDownload: null,
        backgroundError: null,
        runningTaskCount: 2,
      })),
      startUpdate: vi.fn(async () => ({ status: updateStatus("prepared") })),
      readUpdateStatus: vi.fn(async () => ({ status: updateStatus("prepared") })),
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("zh-CN"),
      () => client,
    ).find(({ id }) => id === "updates");
    if (!page) throw new Error("Updates page is not registered");

    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });

    const panel = elementWithClass(content, "settings-update-panel");
    await vi.waitFor(() => expect(panel.dataset.updateState).toBe("ready"));
    expect(visibleNotesText(panel)).toContain("重启以更新");
    expect(visibleText(panel)).toContain("v1.2.3 已在后台下载并校验完成");

    const restartButton = descendants(panel).find(({ tagName }) => tagName === "button");
    if (!restartButton) throw new Error("Missing Restart to update button");
    restartButton.dispatch("click");

    let dialog: FakeElement | undefined;
    await vi.waitFor(() => {
      dialog = descendants(content).find(({ tagName }) => tagName === "dialog");
      expect(dialog).toBeDefined();
    });
    if (!dialog) throw new Error("Missing running tasks confirmation dialog");
    expect(visibleText(dialog)).toContain("2 个会话正在运行");
    expect(client.startUpdate).not.toHaveBeenCalled();

    // Cancelling keeps the update from starting.
    const cancelButton = descendants(dialog).find(
      ({ tagName, textContent }) => tagName === "button" && textContent === "取消",
    );
    if (!cancelButton) throw new Error("Missing Cancel button");
    cancelButton.dispatch("click");
    await Promise.resolve();
    expect(client.startUpdate).not.toHaveBeenCalled();

    // Refreshing runningTaskCount on click picks up a newly started task before confirming.
    client.checkUpdate.mockResolvedValueOnce({
      ...updateCheck(),
      stagedVersion: "1.2.3",
      backgroundPhase: "ready" as const,
      backgroundDownload: null,
      backgroundError: null,
      runningTaskCount: 4,
    });
    restartButton.dispatch("click");
    let secondDialog: FakeElement | undefined;
    await vi.waitFor(() => {
      secondDialog = descendants(content).find(({ tagName }) => tagName === "dialog");
      expect(secondDialog).toBeDefined();
    });
    if (!secondDialog) throw new Error("Missing second confirmation dialog");
    expect(visibleText(secondDialog)).toContain("4 个会话正在运行");
    const confirmButton = descendants(secondDialog).find(
      ({ tagName, textContent }) => tagName === "button" && textContent === "确认重启并更新",
    );
    if (!confirmButton) throw new Error("Missing Confirm button");
    confirmButton.dispatch("click");
    await vi.waitFor(() => expect(client.startUpdate).toHaveBeenCalledOnce());

    cleanup?.();
    scope.dispose();
  });

  it("surfaces silent background download failure with Retry and highlighted manual fallback", async () => {
    const client = {
      checkUpdate: vi.fn(async () => ({
        ...updateCheck(),
        stagedVersion: null,
        backgroundPhase: "failed" as const,
        backgroundDownload: null,
        backgroundError: "network reset during silent download",
        runningTaskCount: 0,
      })),
      startUpdate: vi.fn(async () => ({ status: updateStatus("downloading") })),
      readUpdateStatus: vi.fn(async () => ({ status: updateStatus("downloading") })),
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("zh-CN"),
      () => client,
    ).find(({ id }) => id === "updates");
    if (!page) throw new Error("Updates page is not registered");

    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });

    const panel = elementWithClass(content, "settings-update-panel");
    await vi.waitFor(() => expect(panel.dataset.updateState).toBe("failed"));
    expect(visibleText(panel)).toContain("已发现新版本 v1.2.3，后台自动下载失败");
    expect(visibleText(panel)).toContain("network reset during silent download");
    // Manual fallback controls are shown at full weight (not .is-quiet).
    expect(elementWithClass(content, "settings-update-controls").className).toBe(
      "settings-update-controls",
    );
    expect(visibleText(content)).toContain("npm install -g @codexhost/cli@latest");

    const retryButton = descendants(panel).find(
      ({ tagName, children }) => tagName === "button" && children.includes("重试"),
    );
    if (!retryButton) throw new Error("Missing Retry button on background failure");
    retryButton.dispatch("click");
    await vi.waitFor(() => expect(client.startUpdate).toHaveBeenCalledOnce());

    cleanup?.();
    scope.dispose();
  });

  it("renders custom progressbar for background byte downloads and keeps release announcement in resources group", async () => {
    const client = {
      checkUpdate: vi.fn(async () => ({
        ...updateCheck(),
        installation: "macos-dmg" as const,
        backgroundPhase: "downloading" as const,
        backgroundDownload: { downloadedBytes: 25 * 1024 * 1024, totalBytes: 50 * 1024 * 1024 },
      })),
      startUpdate: vi.fn(),
      readUpdateStatus: vi.fn(async () => ({ status: null })),
      getReleaseAnnouncement: vi.fn(async () => ({
        announcement: {
          version: "1.2.2",
          publishedAt: "2026-06-01T00:00:00Z",
          url: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.2",
          zh: { summary: "版本亮点", themes: [] },
          en: { summary: "Highlights", themes: [] },
        },
        unread: false,
      })),
    };
    const page = createDefaultRendererSettingsPages(
      rendererSettingsMessages("zh-CN"),
      () => client,
    ).find(({ id }) => id === "updates");
    if (!page) throw new Error("Updates page is not registered");

    const document = new FakeDocument();
    const content = document.createElement("main");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });

    const header = elementWithClass(content, "settings-update-header");
    const panel = elementWithClass(content, "settings-update-panel");
    const controls = elementWithClass(content, "settings-update-controls");
    await vi.waitFor(() => expect(panel.dataset.updateState).toBe("downloading"));

    // Header has no announcement button colliding with Web modal close button.
    expect(descendants(header).some(({ tagName }) => tagName === "button")).toBe(false);
    // Announcement entry lives in the grouped Releases & manual install card.
    const announcementRow = descendants(controls).find((el) =>
      el.className.includes("settings-update-announcement-row"),
    );
    await vi.waitFor(() => expect(announcementRow?.hidden).toBe(false));
    expect(visibleText(announcementRow!)).toContain("本版更新公告");
    expect(visibleText(announcementRow!)).toContain("v1.2.2");

    // Custom progressbar replaces native <progress>.
    expect(descendants(panel).some(({ tagName }) => tagName === "progress")).toBe(false);
    const bar = descendants(panel).find((el) => el.getAttribute("role") === "progressbar");
    expect(bar?.getAttribute("aria-valuenow")).toBe("50");
    expect(visibleText(panel)).toContain("50%");
    expect(visibleText(panel)).toContain("25 MB / 50 MB");

    cleanup?.();
    scope.dispose();
  });
});

it("recovers the Inspector switch and groups disabled Agents below the active list", async () => {
  const claude = pluginDescriptor("claude-code");
  const pi = pluginDescriptor("pi");
  let enabled = true;
  let inventoryAvailable = false;
  let directoryAvailable = true;
  let loadingAdapter = false;
  let writeFails = true;
  let notify: ((id?: string, directoryChanged?: boolean) => void) | undefined;
  const diagnostics = createConsoleConnectionDiagnostics(
    {
      listHarnessPlugins: async () => {
        if (!directoryAvailable) throw new Error("Directory unavailable after enabling");
        return { plugins: enabled && !loadingAdapter ? [claude, pi] : [pi] };
      },
      getHarnessEnablement: async () => {
        if (!inventoryAvailable) throw new Error("Temporary RPC failure");
        return {
          writable: true,
          harnesses: [
            { plugin: claude, enabled, ...(!enabled ? { restartToRelease: true } : {}) },
            { plugin: pi, enabled: true },
          ],
        };
      },
      setHarnessEnablement: async (input: { enabled: boolean }) => {
        if (writeFails) throw new Error("Write failed");
        enabled = input.enabled;
        return { enabled };
      },
      inspectCodexStatus: async () => ({ status: "ready", version: "1.0.0" }),
      inspectHarness: async () => ({
        status: "notInstalled",
        error: { code: "notInstalled", message: "Missing CLI", retryable: false },
      }),
    } as RendererModelClient,
    (listener) => {
      notify = listener;
      return () => {};
    },
  );
  const groups = createAgentGroupPreferenceStore(null);
  groups.setSyncStatus("ready");
  const page = createConnectionsSettingsPage(
    rendererSettingsMessages("en"),
    () => diagnostics,
    () => groups,
  );
  const content = new FakeDocument().createElement("main");
  const scope = new RendererSettingsPageScope();
  const cleanup = page.mount({
    content: content as unknown as HTMLElement,
    signal: scope.signal,
    runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
  });
  const row = (agent: string) =>
    descendants(content).find(({ dataset }) => dataset.connectionItem === agent);
  const switches = (parent: FakeElement) =>
    descendants(parent).filter((element) => element.getAttribute("role") === "switch");
  const inspector = () => elementWithClass(content, "settings-connection-inspector");
  try {
    await vi.waitFor(() => expect(row("claude-code")).toBeDefined());
    row("claude-code")?.dispatch("click", { target: null });
    expect(switches(inspector())).toEqual([]);

    inventoryAvailable = true;
    notify?.("pi", true);
    await vi.waitFor(() => expect(switches(inspector())).toHaveLength(1));
    const control = switches(inspector())[0]!;
    expect(switches(elementWithClass(inspector(), "settings-connection-inspector__body"))).toEqual([
      control,
    ]);
    expect(switches(content)).toEqual([control]);

    control.checked = false;
    control.dispatch("change");
    await vi.waitFor(() =>
      expect(visibleText(inspector())).toContain("Could not save Harness enablement."),
    );
    expect(switches(inspector())[0]?.checked).toBe(true);
    expect(visibleText(elementWithClass(content, "settings-connection-rows"))).not.toContain(
      "Could not save",
    );

    writeFails = false;
    inventoryAvailable = false;
    control.checked = false;
    control.dispatch("change");
    await vi.waitFor(() => expect(row("claude-code")?.dataset.connectionDisabled).toBe("true"));
    const rows = elementWithClass(content, "settings-connection-rows");
    const disabledToggle = descendants(rows).find(
      ({ dataset }) => dataset.connectionDisabledToggle === "true",
    );
    const disabledZone = elementWithClass(rows, "settings-connection-group-disabled");
    expect(disabledToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(visibleText(disabledToggle!)).toContain("Disabled (1)");
    expect(disabledZone.hidden).toBe(false);
    expect(rows.children.at(-1)).toBe(disabledZone);
    expect(disabledZone.children).toContain(row("claude-code"));
    row("codex")?.dispatch("click", { target: null });
    expect(row("claude-code")?.dataset.connectionSelected).toBe("false");
    expect(row("claude-code")?.tabIndex).toBe(0);
    expect(row("claude-code")?.getAttribute("draggable")).not.toBe("true");
    row("claude-code")?.dispatch("keydown", {
      key: "Enter",
      target: row("claude-code"),
      preventDefault() {},
    });
    expect(switches(inspector())[0]?.checked).toBe(false);
    inventoryAvailable = true;
    notify?.("claude-code", true);
    await vi.waitFor(() =>
      expect(visibleText(inspector())).toContain("Restart the Host to release the loaded Harness."),
    );
    expect(visibleText(inspector())).toContain("Restart the Host to release the loaded Harness.");
    expect(switches(inspector())[0]?.checked).toBe(false);

    const disabledControl = switches(inspector())[0]!;
    directoryAvailable = false;
    disabledControl.checked = true;
    disabledControl.dispatch("change");
    await vi.waitFor(() =>
      expect(diagnostics.snapshot().hosts[0]?.directoryError).toBe(
        "Directory unavailable after enabling",
      ),
    );
    expect(row("claude-code")?.dataset.connectionDisabled).toBe("true");
    expect(switches(inspector())).toHaveLength(1);
    directoryAvailable = true;
    loadingAdapter = true;
    notify?.("claude-code", true);
    await vi.waitFor(() => expect(diagnostics.snapshot().hosts[0]?.directoryError).toBeUndefined());
    expect(diagnostics.snapshot().hosts[0]?.agents.map(({ agent }) => agent)).toEqual(["pi"]);
    expect(row("claude-code")).toBeDefined();
    expect(switches(inspector())[0]?.checked).toBe(true);
    loadingAdapter = false;
    notify?.("claude-code", true);
    await vi.waitFor(() =>
      expect(diagnostics.snapshot().hosts[0]?.agents[0]?.availability).toBe("notInstalled"),
    );
    expect(row("claude-code")?.dataset.connectionDisabled).toBe("false");
    expect(switches(inspector())[0]?.checked).toBe(true);
  } finally {
    cleanup?.();
    scope.dispose();
  }
});

it("renders unified panes, compact status indicators, drag-revealed empty More, collapsed Disabled group, mobile back scroll restore, and in-place inspector version badge", async () => {
  const versionCheck = deferred<{
    currentVersion: string;
    latestVersion: string;
    updateAvailable: boolean;
    canUpdate: boolean;
  }>();
  const harnessAuth = vi.fn(async () => ({
    harnessId: "pi" as const,
    mode: "single-slot" as const,
    authenticated: true,
    activeAccountId: "acct-1",
    accounts: [{ id: "acct-1", label: "pi@example.com", authKind: "oauth" as const, active: true }],
    methods: [],
  }));
  const piPlugin = pluginDescriptor("pi");
  const claudePlugin = pluginDescriptor("claude-code");
  const grokPlugin = pluginDescriptor("grok");
  const diagnostics: RendererConnectionDiagnostics = {
    snapshot: () => ({
      adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
      hosts: [
        {
          hostId: "local",
          active: true,
          agents: [
            { agent: "pi", plugin: piPlugin, availability: "ready", error: null },
            {
              agent: "grok",
              plugin: grokPlugin,
              availability: "error",
              error: {
                code: "authenticationRequired",
                message: "Login needed",
                retryable: true,
              },
            },
          ],
          enablement: {
            writable: true,
            harnesses: [
              { plugin: piPlugin, enabled: true, loaded: true, restartToRelease: false },
              { plugin: grokPlugin, enabled: true, loaded: true, restartToRelease: false },
              { plugin: claudePlugin, enabled: false, loaded: false, restartToRelease: false },
            ],
          },
        },
      ],
    }),
    refresh: vi.fn(async () => undefined),
    installation: vi.fn(async (_host, agent) => {
      if (agent === "pi") return versionCheck.promise;
      return {
        currentVersion: "1.0.0",
        latestVersion: "1.0.0",
        updateAvailable: false,
        canUpdate: false,
      };
    }),
    harnessAuth,
    setHarnessEnabled: vi.fn(async () => undefined),
    subscribe: () => () => undefined,
  };
  const store = createAgentGroupPreferenceStore(null);
  store.setSyncStatus("ready");
  store.setWriter((entries) => store.replace(entries));
  const page = createConnectionsSettingsPage(
    rendererSettingsMessages("zh-CN"),
    () => diagnostics,
    () => store,
  );
  const content = new FakeDocument().createElement("main");
  const scope = new RendererSettingsPageScope();
  const cleanup = page.mount({
    content: content as unknown as HTMLElement,
    signal: scope.signal,
    runLatest: (op, handlers) => scope.runLatest(op, handlers),
  });
  try {
    expect(page.label).toBe("Agent 与引擎");
    const layout = elementWithClass(content, "settings-connections-layout");
    const hostHeader = elementWithClass(layout, "settings-connection-host-header");
    const panes = elementWithClass(layout, "settings-connections-panes");
    const list = elementWithClass(panes, "settings-connection-list");
    const inspector = elementWithClass(panes, "settings-connection-inspector");
    expect(layout.children[0]).toBe(hostHeader);
    expect(layout.children.at(-1)).toBe(panes);
    expect(panes.children).toEqual([list, inspector]);
    expect(
      descendants(layout).find((el) => el.className === "settings-connection-table-header"),
    ).toBeUndefined();

    // Compact status indicator: ready is compact dot, authenticationRequired retains short text.
    const rowOf = (key: string) =>
      descendants(list).find(({ dataset }) => dataset.connectionItem === key)!;
    const statusOf = (key: string) =>
      elementWithClass(rowOf(key), "settings-connection-row__status");
    expect(statusOf("pi").dataset.connectionStatusCompact).toBe("true");
    expect(statusOf("grok").dataset.connectionStatusCompact).toBe("false");

    // Empty More (0) is collapsed statically and reveals drop zone during drag.
    const rows = elementWithClass(list, "settings-connection-rows");
    const moreZone = elementWithClass(rows, "settings-connection-group-more");
    expect(moreZone.dataset.connectionEmpty).toBe("true");
    expect(moreZone.hidden).toBe(true);
    rowOf("pi").dispatch("dragstart", {
      dataTransfer: { setData: vi.fn(), effectAllowed: "" },
      preventDefault: vi.fn(),
    });
    expect(rows.dataset.connectionDraggingAny).toBe("true");
    expect(moreZone.hidden).toBe(false);
    rowOf("pi").dispatch("dragend");
    expect(rows.dataset.connectionDraggingAny).toBe("false");
    expect(moreZone.hidden).toBe(true);

    // Disabled (1) defaults to collapsed and toggles on click + deep-link auto-expands.
    const disabledToggle = descendants(rows).find(
      ({ dataset }) => dataset.connectionDisabledToggle === "true",
    )!;
    const disabledZone = elementWithClass(rows, "settings-connection-group-disabled");
    expect(visibleText(disabledToggle)).toContain("已禁用 (1)");
    expect(disabledToggle.getAttribute("aria-expanded")).toBe("false");
    expect(disabledZone.hidden).toBe(true);
    disabledToggle.click();
    expect(disabledToggle.getAttribute("aria-expanded")).toBe("true");
    expect(disabledZone.hidden).toBe(false);
    disabledToggle.click();
    expect(disabledZone.hidden).toBe(true);

    // Mobile list -> detail -> back restores list scroll position.
    expect(layout.dataset.connectionMobileView).toBe("list");
    layout.clientWidth = 390;
    list.scrollTop = 180;
    rowOf("pi").dispatch("click", { target: null });
    expect(layout.dataset.connectionMobileView).toBe("detail");
    expect(list.scrollTop).toBe(0);
    const backBtn = descendants(inspector).find(
      ({ dataset }) => dataset.connectionAction === "mobile-back",
    )!;
    expect(visibleText(backBtn)).toContain("返回 Agent 列表");
    backBtn.click();
    expect(layout.dataset.connectionMobileView).toBe("list");
    expect(list.scrollTop).toBe(180);

    // Async version check updates inspector version pill in-place without recreating auth panel.
    const inspectorHeaderBefore = elementWithClass(
      inspector,
      "settings-connection-inspector__header",
    );
    const versionBadgeBefore = descendants(inspectorHeaderBefore).find(
      ({ dataset }) => dataset.connectionInspectorVersion === "true",
    )!;
    expect(versionBadgeBefore.hidden).toBe(true);
    const authCallsBefore = harnessAuth.mock.calls.length;
    versionCheck.resolve({
      currentVersion: "2.4.1",
      latestVersion: "2.5.0",
      updateAvailable: true,
      canUpdate: true,
    });
    await vi.waitFor(() => {
      expect(versionBadgeBefore.hidden).toBe(false);
      expect(versionBadgeBefore.textContent).toBe("v2.4.1");
    });
    expect(elementWithClass(inspector, "settings-connection-inspector__header")).toBe(
      inspectorHeaderBefore,
    );
    expect(harnessAuth.mock.calls.length).toBe(authCallsBefore);

    // Deep-link to disabled harness auto-expands Disabled group and opens detail on mobile.
    requestConnectionsPageFocus("claude-code");
    await vi.waitFor(() => {
      expect(disabledZone.hidden).toBe(false);
      expect(rowOf("claude-code").dataset.connectionSelected).toBe("true");
      expect(layout.dataset.connectionMobileView).toBe("detail");
    });
  } finally {
    cleanup?.();
    scope.dispose();
  }
});

describe("Renderer Sponsor and About pages", () => {
  it("renders the standalone sponsor page with cost items, QR code, and WeChat copy action", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    const messages = rendererSettingsMessages("zh-CN");
    const page = createDefaultRendererSettingsPages(messages).find((item) => item.id === "sponsor");
    assert(page);

    const writeText = vi.fn().mockResolvedValue(undefined);
    const fakeDocument = new FakeDocument();
    (fakeDocument as unknown as { defaultView: unknown }).defaultView = {
      navigator: { clipboard: { writeText } },
    };
    const content = fakeDocument.createElement("div");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });

    try {
      const text = visibleText(content);
      expect(text).toContain("赞助 CodexHost");
      expect(text).toContain("开发维护");
      expect(text).toContain("AI 订阅与额度");
      expect(text).toContain("服务器与基础设施");
      expect(text).toContain("hello@chost.dev");

      const qrImage = descendants(content).find(
        (el) =>
          el.tagName === "img" &&
          (el as unknown as { alt?: string }).alt === messages.sponsor.personalQrAlt,
      );
      assert(qrImage);
      expect((qrImage as unknown as { src?: string }).src).toBeTruthy();

      const copyButton = descendants(content).find(
        (el) => el.tagName === "button" && visibleText(el).includes(messages.sponsor.copyButton),
      );
      assert(copyButton);
      copyButton.click();

      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledWith("hello@chost.dev");
        expect(visibleText(copyButton)).toContain(messages.sponsor.copiedButton);
      });

      const wechatTab = descendants(content).find(
        (el) => el.tagName === "button" && el.dataset.contactChannel === "wechat",
      );
      assert(wechatTab);
      wechatTab.click();
      expect(visibleText(content)).toContain("a28417416");

      copyButton.click();
      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledWith("a28417416");
        expect(visibleText(copyButton)).toContain(messages.sponsor.copiedButton);
      });

      const creditsToggle = descendants(content).find(
        (el) => el.tagName === "button" && el.dataset.sponsorCreditsToggle === "true",
      );
      assert(creditsToggle);
      const creditsPanel = descendants(content).find((el) =>
        el.className.split(/\s+/).includes("sponsor-credits-panel"),
      );
      assert(creditsPanel);
      expect(creditsToggle.getAttribute("aria-expanded")).toBe("true");
      expect(creditsPanel.hidden).toBe(false);
      const creditsText = visibleText(creditsPanel);
      expect(creditsText).toContain("HanMo-max");
      expect(creditsText).toContain("Make codexhost great");
      expect(creditsText).toContain("Esko");
      expect(creditsText).toContain("¥330");
      expect(creditsText).toContain("核心赞助者");
      expect(creditsText).toContain("共建伙伴");
      expect(creditsText).toContain("咖啡支持者");
      expect(creditsText).toContain("HKK");
      expect(creditsText).toContain("群主 666");
      expect(creditsText).toContain("Iverson.");
      expect(creditsText).toContain("点杯咖啡🥷");
      expect(creditsText).toContain("第181秒.");
      expect(creditsText).toContain("MrXJG");
      creditsToggle.click();
      expect(creditsToggle.getAttribute("aria-expanded")).toBe("false");
      expect(creditsPanel.hidden).toBe(true);
      creditsToggle.click();
      expect(creditsToggle.getAttribute("aria-expanded")).toBe("true");
      expect(creditsPanel.hidden).toBe(false);
    } finally {
      cleanup?.();
      scope.dispose();
      fetchSpy.mockRestore();
    }
  });

  it("refreshes Sponsor credits from remote JSON while falling back safely on failure", async () => {
    const messages = rendererSettingsMessages("zh-CN");
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        version: 1,
        credits: [
          {
            name: "RemoteCore",
            tier: "patron",
            amount: "¥600",
            date: "2026-12-20",
            github: "remote-core",
            message: "Keep shipping",
          },
          {
            name: "RemoteBuilder",
            tier: "community",
            amount: "¥120",
          },
          {
            name: "😀OverlongHandle",
            tier: "coffee",
            github: `@${"a".repeat(40)}`,
          },
        ],
      }),
    }) as unknown as typeof fetch;

    const page = createSponsorSettingsPage(messages, () => null, undefined, {
      remoteCreditsUrl: "https://dl.chost.dev/sponsors.json",
      fetchImpl,
    });

    const fakeDocument = new FakeDocument();
    const content = fakeDocument.createElement("div");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
    });

    try {
      expect(visibleText(content)).toContain("Esko");
      await vi.waitFor(() => {
        const text = visibleText(content);
        expect(text).toContain("RemoteCore");
        expect(text).toContain("¥600");
        expect(text).toContain("@remote-core");
        expect(text).toContain("Keep shipping");
        expect(text).toContain("RemoteBuilder");
        expect(text).toContain("共建伙伴");
        expect(text).toContain("😀OverlongHandle");
      });
      const overlongHandleLink = descendants(content).find(
        (el) => el.tagName === "a" && visibleText(el).includes("a".repeat(39)),
      );
      expect(overlongHandleLink).toBeUndefined();
      const emojiInitial = descendants(content).find(
        (el) =>
          el.className.split(/\s+/).includes("sponsor-avatar-initial") && visibleText(el) === "😀",
      );
      expect(emojiInitial).toBeDefined();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      cleanup?.();
      scope.dispose();
    }
  });

  it("navigates from About page to the standalone Sponsor page", () => {
    const messages = rendererSettingsMessages("zh-CN");
    const page = createDefaultRendererSettingsPages(messages).find((item) => item.id === "about");
    assert(page);

    const navigateToPage = vi.fn().mockReturnValue(true);
    const fakeDocument = new FakeDocument();
    const content = fakeDocument.createElement("div");
    const scope = new RendererSettingsPageScope();
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
      navigateToPage,
    });

    try {
      const sponsorButton = descendants(content).find(
        (el) => el.tagName === "button" && visibleText(el).includes(messages.aboutSponsorButton),
      );
      assert(sponsorButton);
      sponsorButton.click();
      expect(navigateToPage).toHaveBeenCalledWith("sponsor");
    } finally {
      cleanup?.();
      scope.dispose();
    }
  });
});
