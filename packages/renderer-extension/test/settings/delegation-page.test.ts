import {
  officialCodexModelRef,
  harnessModelRefKey,
  type HarnessModelRef,
  harnessIdSchema,
  harnessModelRefIdSchema,
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  type HarnessDelegationDefault,
  type HarnessInspection,
  type HarnessPreferencePatch,
  type HarnessPreferenceSnapshot,
} from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/settings/icons.js", () => ({
  createRendererSettingsIcon: () => ({ classList: { add() {} } }),
  isRendererSettingsIconName: () => true,
}));

import { createAgentGroupPreferenceStore } from "../../src/agent-group-preference.js";
import { RendererSettingsPageScope } from "../../src/settings/core.js";
import {
  createDelegationSettingsPage,
  type RendererDelegationClient,
} from "../../src/settings/delegation-page.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";
import {
  type RendererConnectionDiagnostics,
  type RendererConnectionSnapshot,
} from "../../src/settings/pages.js";
import { pluginDescriptor } from "../../../../tests/fixtures/harness-plugin-descriptors.js";

class FakeElement {
  readonly children: unknown[] = [];
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  readonly #listeners = new Map<string, Array<(event?: unknown) => void>>();
  readonly #classes = new Set<string>();
  hidden = false;
  textContent = "";
  title = "";
  type = "";
  value = "";
  id = "";
  disabled = false;
  tabIndex = 0;
  parent: FakeElement | undefined;

  get parentElement(): FakeElement | null {
    return this.parent ?? null;
  }

  readonly classList = {
    add: (...names: string[]) => {
      for (const name of names) if (name) this.#classes.add(name);
    },
    remove: (...names: string[]) => {
      for (const name of names) this.#classes.delete(name);
    },
    toggle: (name: string, force?: boolean) => {
      const next = force ?? !this.#classes.has(name);
      if (next) this.#classes.add(name);
      else this.#classes.delete(name);
      return next;
    },
    contains: (name: string) => this.#classes.has(name),
  };

  get className(): string {
    return [...this.#classes].join(" ");
  }

  set className(value: string) {
    this.#classes.clear();
    for (const part of value.split(/\s+/u)) {
      if (part) this.#classes.add(part);
    }
  }

  constructor(
    readonly tagName: string,
    readonly ownerDocument: FakeDocument,
  ) {}

  addEventListener(name: string, listener: (event?: unknown) => void): void {
    const existing = this.#listeners.get(name) ?? [];
    existing.push(listener);
    this.#listeners.set(name, existing);
  }

  removeEventListener(name: string, listener: (event?: unknown) => void): void {
    const existing = this.#listeners.get(name);
    if (!existing) return;
    const index = existing.indexOf(listener);
    if (index >= 0) existing.splice(index, 1);
  }

  dispatch(name: string, event?: unknown): void {
    for (const listener of [...(this.#listeners.get(name) ?? [])]) {
      listener(event);
    }
  }

  remove(): void {
    if (this.parent) {
      const index = this.parent.children.indexOf(this);
      if (index >= 0) this.parent.children.splice(index, 1);
    }
    this.parent = undefined;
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

  replaceChildren(...children: unknown[]): void {
    for (const existing of this.children) {
      if (existing instanceof FakeElement) existing.parent = undefined;
    }
    this.children.length = 0;
    this.append(...children);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "class") this.className = value;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    for (const child of this.children) {
      if (child === target) return true;
      if (child instanceof FakeElement && child.contains(target)) return true;
    }
    return false;
  }

  focus(): void {}

  getAttribute(name: string): string | null {
    if (name === "class") return this.className;
    if (name.startsWith("data-")) {
      const key = name.slice(5).replace(/-([a-z])/gu, (_, ch: string) => ch.toUpperCase());
      return this.dataset[key] ?? this.attributes.get(name) ?? null;
    }
    return this.attributes.get(name) ?? null;
  }
}

class FakeDocument {
  readonly clipboardWriteText = vi.fn(async () => undefined);
  readonly timers: Array<() => void> = [];
  readonly defaultView: Window;
  readonly body: FakeElement;
  readonly #listeners = new Map<string, Array<(event?: unknown) => void>>();

  constructor() {
    this.body = new FakeElement("body", this);
    this.defaultView = {
      innerWidth: 1440,
      innerHeight: 900,
      navigator: {
        clipboard: { writeText: this.clipboardWriteText },
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setTimeout: vi.fn((fn: () => void) => {
        this.timers.push(fn);
        return this.timers.length;
      }),
      clearTimeout: vi.fn(),
    } as unknown as Window;
  }

  addEventListener(name: string, listener: (event?: unknown) => void): void {
    const existing = this.#listeners.get(name) ?? [];
    existing.push(listener);
    this.#listeners.set(name, existing);
  }

  removeEventListener(name: string, listener: (event?: unknown) => void): void {
    const existing = this.#listeners.get(name);
    if (!existing) return;
    const index = existing.indexOf(listener);
    if (index >= 0) existing.splice(index, 1);
  }

  dispatch(name: string, event?: unknown): void {
    for (const listener of [...(this.#listeners.get(name) ?? [])]) {
      listener(event);
    }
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

function textOf(node: unknown): string {
  if (typeof node === "string") return node;
  if (!(node instanceof FakeElement)) return "";
  if (node.children.length === 0) return node.textContent;
  return node.children.map(textOf).filter(Boolean).join("");
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDiagnostics(snapshot: RendererConnectionSnapshot): {
  diagnostics: RendererConnectionDiagnostics;
  emit(next: RendererConnectionSnapshot): void;
} {
  let current = snapshot;
  const listeners = new Set<() => void>();
  return {
    diagnostics: {
      snapshot: () => current,
      refresh: async () => undefined,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    emit(next) {
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

function readyInspection(options: {
  models: Array<{
    id: string;
    label: string;
    fastModel?: HarnessModelRef;
    supportedThinking?: string[];
  }>;
  defaultModelId?: string;
  thinkingOptions?: Array<{ id: string; label: string }>;
  selectThinkingOption: boolean;
}): HarnessInspection {
  return {
    status: "ready",
    catalog: {
      models: options.models.map((m) => ({
        ref: { id: harnessModelRefIdSchema.parse(m.id) },
        label: m.label,
        ...(m.fastModel ? { fastModel: m.fastModel } : {}),
        ...(m.supportedThinking !== undefined
          ? {
              supportedThinkingOptionIds: m.supportedThinking.map((id) =>
                harnessThinkingOptionIdSchema.parse(id),
              ),
            }
          : {}),
      })),
      ...(options.defaultModelId
        ? { defaultModel: { id: harnessModelRefIdSchema.parse(options.defaultModelId) } }
        : {}),
      thinkingOptions: (options.thinkingOptions ?? []).map((opt) => ({
        id: harnessThinkingOptionIdSchema.parse(opt.id),
        label: opt.label,
      })),
    },
    capabilities: {
      configuration: {
        selectModel: true,
        selectThinkingOption: options.selectThinkingOption,
        selectPermissionMode: false,
        permissionModeScope: "live",
      },
      history: {
        fork: false,
        forkAcrossCwd: false,
        rollbackLastTurn: false,
      },
    },
  };
}

function preferenceSnapshot(
  byHarness: Record<string, HarnessDelegationDefault>,
  revision = 1,
): HarnessPreferenceSnapshot {
  return {
    scope: "external",
    revision,
    values: {
      favorites: {},
      ...(Object.keys(byHarness).length > 0 ? { delegation: { byHarness } } : {}),
    },
  };
}

function rowFor(content: FakeElement, harnessId: string): FakeElement {
  const row = descendants(content).find(
    (el) => el.classList.contains("settings-delegation__row") && el.dataset.harnessId === harnessId,
  );
  if (!row) throw new Error(`Missing row for ${harnessId}`);
  return row;
}

function selectIn(row: FakeElement, control: "model" | "thinking"): FakeElement {
  const select = descendants(row).find((el) => el.dataset.delegationControl === control);
  if (!select) throw new Error(`Missing ${control} select`);
  return select;
}

function activeListbox(doc: FakeDocument): FakeElement | undefined {
  return descendants(doc.body).find((el) => el.getAttribute("role") === "listbox");
}

function selectOptionLabels(select: FakeElement): string[] {
  const doc = select.ownerDocument;
  const wasOpen = select.getAttribute("aria-expanded") === "true";
  if (!wasOpen) select.dispatch("click", { stopPropagation() {} });
  const listbox = activeListbox(doc);
  const labels = listbox
    ? descendants(listbox)
        .filter((el) => el.getAttribute("role") === "option")
        .map((option) => textOf(option))
    : [];
  if (!wasOpen && select.getAttribute("aria-expanded") === "true") {
    select.dispatch("click", { stopPropagation() {} });
  }
  return labels;
}

function chooseSelectOption(select: FakeElement, value: string): void {
  const doc = select.ownerDocument;
  if (select.getAttribute("aria-expanded") !== "true") {
    select.dispatch("click", { stopPropagation() {} });
  }
  const listbox = activeListbox(doc);
  if (!listbox) throw new Error(`Expected open listbox for ${select.dataset.delegationControl}`);
  const option = descendants(listbox).find(
    (el) => el.getAttribute("role") === "option" && el.dataset.value === value,
  );
  if (!option) throw new Error(`Missing option value "${value}"`);
  option.dispatch("click", { stopPropagation() {} });
}

describe("Delegation settings page", () => {
  const baseSnapshot = (): RendererConnectionSnapshot => ({
    adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
    hosts: [
      {
        hostId: "local",
        active: true,
        agents: [
          {
            agent: "claude-code",
            plugin: pluginDescriptor("claude-code"),
            availability: "ready",
            error: null,
          },
          {
            agent: "grok",
            plugin: pluginDescriptor("grok"),
            availability: "ready",
            error: null,
          },
          {
            agent: "pi",
            plugin: pluginDescriptor("pi"),
            availability: "notInstalled",
            error: null,
          },
          {
            agent: "opencode",
            plugin: pluginDescriptor("opencode"),
            availability: "unavailable",
            error: null,
          },
        ],
      },
      {
        hostId: "ssh:remote",
        active: false,
        agents: [
          {
            agent: "antigravity",
            plugin: pluginDescriptor("antigravity"),
            availability: "ready",
            error: null,
          },
        ],
      },
    ],
  });

  it("renders only codex + local ready harnesses, preloads catalogs with bounded concurrency, and displays known vs black-box default labels", async () => {
    const snapshot: RendererConnectionSnapshot = {
      adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      hosts: [
        {
          hostId: "local",
          active: true,
          agents: [
            {
              agent: "claude-code",
              availability: "ready",
              error: null,
              plugin: pluginDescriptor("claude-code"),
            },
            {
              agent: "pi",
              availability: "ready",
              error: null,
              plugin: pluginDescriptor("pi"),
            },
            {
              agent: "antigravity",
              availability: "ready",
              error: null,
              plugin: pluginDescriptor("antigravity"),
            },
            {
              agent: "deepseek-harness",
              availability: "ready",
              error: null,
              plugin: pluginDescriptor("deepseek-harness"),
            },
            {
              agent: "opencode",
              availability: "notInstalled",
              error: { code: "notInstalled", message: "not installed", retryable: false },
              plugin: pluginDescriptor("opencode"),
            },
          ],
        },
      ],
    };
    const { diagnostics } = makeDiagnostics(snapshot);
    let inFlight = 0;
    let maxInFlight = 0;
    const inspectHarness = vi.fn(async ({ harnessId }: { harnessId: string }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      if (harnessId === "codex") {
        return readyInspection({
          models: [
            { id: "gpt-5.4", label: "GPT-5.4", supportedThinking: ["low", "high"] },
            { id: "gpt-5.4-mini", label: "GPT-5.4 Mini", supportedThinking: ["low"] },
          ],
          defaultModelId: "gpt-5.4",
          thinkingOptions: [
            { id: "low", label: "低" },
            { id: "high", label: "高" },
          ],
          selectThinkingOption: true,
        });
      }
      if (harnessId === "claude-code") {
        return readyInspection({
          models: [
            { id: "default", label: "Default (recommended)" },
            { id: "sonnet-4-6", label: "Sonnet 4.6" },
          ],
          defaultModelId: "default",
          selectThinkingOption: false,
        });
      }
      if (harnessId === "pi") {
        return readyInspection({
          models: [{ id: "cpa/gpt-5.4", label: "cpa / gpt-5.4" }],
          defaultModelId: "cpa/gpt-5.4",
          selectThinkingOption: false,
        });
      }
      if (harnessId === "antigravity") {
        return readyInspection({
          models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
          defaultModelId: "gemini-4-neon",
          selectThinkingOption: false,
        });
      }
      return readyInspection({
        models: [{ id: "deepseek-official/deepseek-v4-pro", label: "DeepSeek / DeepSeek-V4-Pro" }],
        defaultModelId: "deepseek-official/deepseek-v4-pro",
        selectThinkingOption: false,
      });
    });
    const getHarnessPreferences = vi.fn(async () => preferenceSnapshot({}));
    const client: RendererDelegationClient = {
      getHarnessPreferences,
      patchHarnessPreferences: vi.fn(async () => preferenceSnapshot({})),
      subscribeHarnessPreferences: vi.fn(() => () => {}),
      inspectHarness,
    };

    const doc = new FakeDocument();
    const content = doc.createElement("main");
    const scope = new RendererSettingsPageScope();
    const page = createDelegationSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => diagnostics,
      () => client,
      createAgentGroupPreferenceStore(null),
    );
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (op, handlers) => scope.runLatest(op, handlers),
    });

    await vi.waitFor(() => expect(inspectHarness).toHaveBeenCalledTimes(5));
    expect(maxInFlight).toBeLessThanOrEqual(2);

    const rows = descendants(content).filter((el) =>
      el.classList.contains("settings-delegation__row"),
    );
    expect(rows.map((row) => row.dataset.harnessId)).toEqual([
      "codex",
      "pi",
      "claude-code",
      "deepseek-harness",
      "antigravity",
    ]);

    // Known concrete defaults show "跟随 Agent 默认（模型名）" while keeping value "".
    const codexRow = rowFor(content, "codex");
    const codexSelect = selectIn(codexRow, "model");
    expect(codexSelect.value).toBe("");
    expect(codexSelect.disabled).toBe(false);
    expect(selectOptionLabels(codexSelect)).toEqual([
      "跟随 Agent 默认（GPT-5.4）",
      "GPT-5.4",
      "GPT-5.4 Mini",
    ]);
    expect(textOf(codexRow)).toContain("跟随 Agent 默认（GPT-5.4）");
    expect(codexRow.classList.contains("is-overridden")).toBe(false);

    const piSelect = selectIn(rowFor(content, "pi"), "model");
    expect(piSelect.value).toBe("");
    expect(selectOptionLabels(piSelect)).toEqual([
      "跟随 Agent 默认（cpa / gpt-5.4）",
      "cpa / gpt-5.4",
    ]);

    const dsSelect = selectIn(rowFor(content, "deepseek-harness"), "model");
    expect(dsSelect.value).toBe("");
    expect(selectOptionLabels(dsSelect)).toEqual([
      "跟随 Agent 默认（DeepSeek / DeepSeek-V4-Pro）",
      "DeepSeek / DeepSeek-V4-Pro",
    ]);

    // Placeholder "default" (Claude Code) and black-box (Antigravity) stay plain "跟随 Agent 默认".
    const claudeSelect = selectIn(rowFor(content, "claude-code"), "model");
    expect(selectOptionLabels(claudeSelect)).toEqual([
      "跟随 Agent 默认",
      "Default (recommended)",
      "Sonnet 4.6",
    ]);
    const agySelect = selectIn(rowFor(content, "antigravity"), "model");
    expect(selectOptionLabels(agySelect)).toEqual(["跟随 Agent 默认", "Gemini 4 Neon"]);

    cleanup?.();
    scope.dispose();
  });

  it("loads catalog cleanly, hides thinking when unsupported, clears incompatible thinking on switch, and never solidifies default on reset", async () => {
    const { diagnostics } = makeDiagnostics(baseSnapshot());
    const base = officialCodexModelRef("gpt-5.4");
    const fast = officialCodexModelRef("gpt-5.4", "priority");
    const mini = officialCodexModelRef("gpt-5.4-mini");
    const native = harnessModelRefSchema.parse({ id: "provider/模型@preview" });
    const savedState: Record<string, HarnessDelegationDefault> = {
      codex: { model: fast },
      grok: { model: native },
    };
    let revision = 1;

    const inspectHarness = vi.fn(async ({ harnessId }: { harnessId: string }) => {
      if (harnessId === "codex") {
        return readyInspection({
          models: [
            {
              id: base.id,
              label: "GPT-5.4",
              fastModel: fast,
              supportedThinking: ["low", "high"],
            },
            { id: mini.id, label: "GPT-5.4 Mini", supportedThinking: ["low"] },
          ],
          defaultModelId: base.id,
          thinkingOptions: [
            { id: "low", label: "低" },
            { id: "high", label: "高" },
          ],
          selectThinkingOption: true,
        });
      }
      if (harnessId === "claude-code") {
        return readyInspection({
          models: [{ id: "default", label: "Default" }],
          defaultModelId: "default",
          selectThinkingOption: false,
        });
      }
      return readyInspection({
        models: [
          { id: "grok-4", label: "Grok 4" },
          { id: native.id, label: "Grok Preview" },
        ],
        defaultModelId: "grok-4",
        selectThinkingOption: false,
      });
    });

    const patchHarnessPreferences = vi.fn(async (patch: HarnessPreferencePatch) => {
      for (const op of patch.operations) {
        if (op.kind === "delegation") {
          if (op.configuration) savedState[op.harnessId] = op.configuration;
          else Reflect.deleteProperty(savedState, op.harnessId);
        }
      }
      revision += 1;
      return preferenceSnapshot({ ...savedState }, revision);
    });

    const client: RendererDelegationClient = {
      getHarnessPreferences: vi.fn(async () => preferenceSnapshot({ ...savedState }, revision)),
      patchHarnessPreferences,
      subscribeHarnessPreferences: vi.fn(() => () => {}),
      inspectHarness,
    };

    const doc = new FakeDocument();
    const content = doc.createElement("main");
    const scope = new RendererSettingsPageScope();
    const page = createDelegationSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => diagnostics,
      () => client,
      createAgentGroupPreferenceStore(null),
    );
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (op, handlers) => scope.runLatest(op, handlers),
    });

    const codexRow = rowFor(content, "codex");
    const codexModel = selectIn(codexRow, "model");
    const codexThinking = selectIn(codexRow, "thinking");

    const codexLane = descendants(content).find(
      (el) =>
        el.classList.contains("settings-delegation__lane") && el.dataset.harnessId === "codex",
    );
    await vi.waitFor(() =>
      expect(selectOptionLabels(codexModel)).toEqual([
        "跟随 Agent 默认（GPT-5.4）",
        "GPT-5.4",
        "GPT-5.4 Mini",
        "GPT-5.4 · Fast",
      ]),
    );
    expect(codexModel.value).toBe(harnessModelRefKey(fast));
    expect(textOf(codexRow)).toContain("当前生效：GPT-5.4 · Fast");
    expect(textOf(codexLane)).toContain("GPT-5.4 · Fast");
    expect(inspectHarness).toHaveBeenCalledWith(
      {
        harnessId: harnessIdSchema.parse("codex"),
      },
      expect.objectContaining({ priority: "interactive" }),
    );
    expect(codexThinking.parent?.hidden).toBe(false);
    expect(selectOptionLabels(codexThinking)).toEqual(["默认强度", "低", "高"]);

    // Select model + thinking -> persists kind: "delegation" and updates hero diagram model label.
    chooseSelectOption(codexModel, base.id);
    await vi.waitFor(() => expect(patchHarnessPreferences).toHaveBeenCalledTimes(1));

    chooseSelectOption(codexThinking, "high");
    await vi.waitFor(() => expect(patchHarnessPreferences).toHaveBeenCalledTimes(2));
    expect(patchHarnessPreferences).toHaveBeenLastCalledWith({
      scope: "external",
      operations: [
        {
          kind: "delegation",
          harnessId: "codex",
          configuration: { model: base, thinkingOptionId: "high" },
        },
      ],
    });
    expect(textOf(codexRow)).toContain("GPT-5.4 · 高");
    expect(textOf(codexLane)).toContain("GPT-5.4 · 高");

    // Switching to gpt-5.4-mini (only supports "low") drops incompatible "high" thinking automatically.
    chooseSelectOption(codexModel, mini.id);
    await vi.waitFor(() => expect(patchHarnessPreferences).toHaveBeenCalledTimes(3));
    expect(patchHarnessPreferences).toHaveBeenLastCalledWith({
      scope: "external",
      operations: [
        {
          kind: "delegation",
          harnessId: "codex",
          configuration: { model: mini },
        },
      ],
    });
    expect(selectOptionLabels(codexThinking)).toEqual(["默认强度", "低"]);

    // Clicking Reset writes configuration: null (never solidifying defaultModel) and restores named default label.
    const resetButton = descendants(codexRow).find((el) => el.dataset.delegationAction === "reset");
    if (!resetButton) throw new Error("Expected reset button");
    resetButton.dispatch("click");
    await vi.waitFor(() => expect(patchHarnessPreferences).toHaveBeenCalledTimes(4));
    expect(patchHarnessPreferences).toHaveBeenLastCalledWith({
      scope: "external",
      operations: [{ kind: "delegation", harnessId: "codex", configuration: null }],
    });
    expect(codexModel.value).toBe("");
    expect(textOf(codexRow)).toContain("跟随 Agent 默认（GPT-5.4）");

    // Grok has selectThinkingOption: false -> hides thinking dropdown and displays known default model.
    const grokRow = rowFor(content, "grok");
    const grokModel = selectIn(grokRow, "model");
    const grokThinking = selectIn(grokRow, "thinking");
    await vi.waitFor(() =>
      expect(selectOptionLabels(grokModel)).toEqual([
        "跟随 Agent 默认（Grok 4）",
        "Grok 4",
        "Grok Preview",
      ]),
    );
    expect(grokModel.value).toBe(native.id);
    expect(textOf(grokRow)).toContain("当前生效：Grok Preview");
    expect(grokThinking.parent?.hidden).toBe(true);

    cleanup?.();
    scope.dispose();
  });

  it("never stays stuck loading on hung/timed-out or empty inspect, blocks frozen native popup while loading, and recovers cleanly on retry", async () => {
    const { diagnostics } = makeDiagnostics(baseSnapshot());
    const hungCodex = deferred<HarnessInspection>();
    const pendingClaude = deferred<HarnessInspection>();
    let codexCalls = 0;

    const inspectHarness = vi.fn(({ harnessId }: { harnessId: string }) => {
      if (harnessId === "codex") {
        codexCalls += 1;
        if (codexCalls === 1) return hungCodex.promise;
        return Promise.resolve(
          readyInspection({
            models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
            defaultModelId: "gpt-5.4",
            selectThinkingOption: false,
          }),
        );
      }
      if (harnessId === "claude-code") {
        return pendingClaude.promise;
      }
      return Promise.resolve(
        readyInspection({
          models: [],
          selectThinkingOption: false,
        }),
      );
    });

    const client: RendererDelegationClient = {
      getHarnessPreferences: vi.fn(async () => preferenceSnapshot({})),
      patchHarnessPreferences: vi.fn(async () => preferenceSnapshot({})),
      subscribeHarnessPreferences: vi.fn(() => () => {}),
      inspectHarness,
    };

    const doc = new FakeDocument();
    const content = doc.createElement("main");
    const scope = new RendererSettingsPageScope();
    const page = createDelegationSettingsPage(
      rendererSettingsMessages("en"),
      () => diagnostics,
      () => client,
      createAgentGroupPreferenceStore(null),
      { catalogLoadTimeoutMs: 40 },
    );
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (op, handlers) => scope.runLatest(op, handlers),
    });

    const codexRow = rowFor(content, "codex");
    const codexModel = selectIn(codexRow, "model");
    // While loading, select is disabled and mousedown prevents opening a frozen native menu.
    expect(codexModel.disabled).toBe(true);
    expect(codexModel.attributes.get("aria-busy")).toBe("true");
    const preventDefault = vi.fn();
    codexModel.dispatch("mousedown", { type: "mousedown", preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);

    // After timeout elapses, Codex exits loading into a clear retryable error state.
    await vi.waitFor(() => expect(textOf(codexRow)).toContain("Could not load models."));
    expect(codexModel.disabled).toBe(false);
    expect(codexModel.attributes.get("aria-busy")).toBe("false");
    expect(selectOptionLabels(codexModel)).toEqual(["Follow Agent default"]);

    // Empty-model catalog (grok) also exits loading cleanly with no infinite spinner.
    const grokRow = rowFor(content, "grok");
    await vi.waitFor(() => {
      const grokModel = selectIn(grokRow, "model");
      expect(grokModel.disabled).toBe(false);
      expect(selectOptionLabels(grokModel)).toEqual(["Follow Agent default"]);
    });

    // Clicking Retry recovers Codex and shows English named default "Follow Agent default (GPT-5.4)".
    const retryBtn = descendants(codexRow).find((el) =>
      el.classList.contains("settings-delegation__retry-link"),
    );
    if (!retryBtn) throw new Error("Expected retry button");
    retryBtn.dispatch("click");
    await vi.waitFor(() =>
      expect(selectOptionLabels(codexModel)).toEqual(["Follow Agent default (GPT-5.4)", "GPT-5.4"]),
    );
    expect(codexModel.disabled).toBe(false);

    // Late resolution of the timed-out first attempt must not overwrite the recovered catalog.
    hungCodex.resolve(
      readyInspection({
        models: [{ id: "stale-model", label: "Stale Model" }],
        defaultModelId: "stale-model",
        selectThinkingOption: false,
      }),
    );
    await Promise.resolve();
    expect(selectOptionLabels(codexModel)).toEqual(["Follow Agent default (GPT-5.4)", "GPT-5.4"]);

    cleanup?.();
    scope.dispose();
  });

  it("syncs external preference updates, retries failed catalog loads, and ignores stale responses after unmount", async () => {
    const { diagnostics } = makeDiagnostics(baseSnapshot());
    const subscription: { listener: (() => void) | null } = { listener: null };
    let remoteState: Record<string, HarnessDelegationDefault> = {};

    const pendingGrok = deferred<HarnessInspection>();
    let claudeCalls = 0;
    const inspectHarness = vi.fn(({ harnessId }: { harnessId: string }) => {
      if (harnessId === "codex") {
        return Promise.resolve(
          readyInspection({
            models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
            defaultModelId: "gpt-5.4",
            selectThinkingOption: false,
          }),
        );
      }
      if (harnessId === "claude-code") {
        claudeCalls += 1;
        if (claudeCalls === 1) return Promise.reject(new Error("temporary failure"));
        return Promise.resolve(
          readyInspection({
            models: [
              { id: "default", label: "Default" },
              { id: "sonnet-4-6", label: "Sonnet 4.6" },
            ],
            defaultModelId: "default",
            selectThinkingOption: false,
          }),
        );
      }
      return pendingGrok.promise;
    });

    const client: RendererDelegationClient = {
      getHarnessPreferences: vi.fn(async () => preferenceSnapshot(remoteState)),
      patchHarnessPreferences: vi.fn(async () => preferenceSnapshot(remoteState)),
      subscribeHarnessPreferences: vi.fn((cb) => {
        subscription.listener = cb;
        return () => {
          subscription.listener = null;
        };
      }),
      inspectHarness,
    };

    const doc = new FakeDocument();
    const content = doc.createElement("main");
    const scope = new RendererSettingsPageScope();
    const page = createDelegationSettingsPage(
      rendererSettingsMessages("en"),
      () => diagnostics,
      () => client,
      createAgentGroupPreferenceStore(null),
    );
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (op, handlers) => scope.runLatest(op, handlers),
    });

    // External update via subscription reflects immediately in the row.
    remoteState = {
      "claude-code": { model: { id: harnessModelRefIdSchema.parse("sonnet-4-6") } },
    };
    if (!subscription.listener) throw new Error("Expected a preference subscription");
    subscription.listener();
    const claudeRow = rowFor(content, "claude-code");
    await vi.waitFor(() => expect(textOf(claudeRow)).toContain("Could not load models."));
    expect(textOf(claudeRow)).toContain("sonnet-4-6");

    // Inline Retry button reloads and resolves model label.
    const retryBtn = descendants(claudeRow).find((el) =>
      el.classList.contains("settings-delegation__retry-link"),
    );
    if (!retryBtn) throw new Error("Expected retry button");
    retryBtn.dispatch("click");
    await vi.waitFor(() => expect(textOf(claudeRow)).toContain("Sonnet 4.6"));

    // Unmount while grok inspect is still pending -> late resolution is ignored cleanly.
    const grokRow = rowFor(content, "grok");
    const grokModel = selectIn(grokRow, "model");
    await vi.waitFor(() => {
      expect(grokModel.disabled).toBe(true);
      expect(grokModel.getAttribute("aria-busy")).toBe("true");
      expect(textOf(grokRow)).toContain("Loading models…");
    });
    cleanup?.();
    scope.dispose();
    expect(subscription.listener).toBeNull();

    pendingGrok.resolve(
      readyInspection({
        models: [{ id: "grok-4", label: "Grok 4" }],
        defaultModelId: "grok-4",
        selectThinkingOption: false,
      }),
    );
    await Promise.resolve();
    expect(grokModel.disabled).toBe(true);
    expect(textOf(grokRow)).not.toContain("Grok 4");
  });

  it("omits credentialAccess during background preload and grants it only on explicit user interaction or retry", async () => {
    const snapshot: RendererConnectionSnapshot = {
      adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      hosts: [
        {
          hostId: "local",
          active: true,
          agents: [
            {
              agent: "claude-code",
              availability: "ready",
              error: null,
              plugin: pluginDescriptor("claude-code"),
            },
            {
              agent: "zcode",
              availability: "unavailable",
              error: {
                code: "credentialAccessRequired",
                message: "Keychain authorization required",
                retryable: false,
              },
              plugin: pluginDescriptor("zcode"),
            },
            {
              agent: "grok",
              availability: "ready",
              error: null,
              plugin: pluginDescriptor("grok"),
            },
          ],
        },
      ],
    };
    const { diagnostics } = makeDiagnostics(snapshot);
    const pendingCodex = deferred<HarnessInspection>();
    const pendingClaude = deferred<HarnessInspection>();
    const inspectHarness = vi.fn(
      async ({
        harnessId,
        credentialAccess,
      }: {
        harnessId: string;
        credentialAccess?: "allow" | "retry";
      }): Promise<HarnessInspection> => {
        if (harnessId === "codex") return pendingCodex.promise;
        if (harnessId === "claude-code") return pendingClaude.promise;
        if (harnessId === "zcode") {
          if (credentialAccess === "retry") {
            return readyInspection({
              models: [{ id: "glm-5", label: "Z.AI / GLM-5" }],
              defaultModelId: "glm-5",
              selectThinkingOption: false,
            });
          }
          return {
            status: "unavailable",
            error: {
              code: "credentialAccessRequired",
              message: "Keychain authorization required",
              retryable: false,
            },
          };
        }
        return readyInspection({
          models: [{ id: "grok-4", label: "Grok 4" }],
          defaultModelId: "grok-4",
          selectThinkingOption: false,
        });
      },
    );

    const client: RendererDelegationClient = {
      getHarnessPreferences: vi.fn(async () => preferenceSnapshot({})),
      patchHarnessPreferences: vi.fn(async () => preferenceSnapshot({})),
      subscribeHarnessPreferences: vi.fn(() => () => {}),
      inspectHarness,
    };

    const doc = new FakeDocument();
    const content = doc.createElement("main");
    const scope = new RendererSettingsPageScope();
    const page = createDelegationSettingsPage(
      rendererSettingsMessages("en"),
      () => diagnostics,
      () => client,
      createAgentGroupPreferenceStore(null),
    );
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (op, handlers) => scope.runLatest(op, handlers),
    });

    // Concurrency=2 starts codex + claude-code in background preload; neither sends credentialAccess.
    await vi.waitFor(() => expect(inspectHarness).toHaveBeenCalledTimes(2));
    expect(inspectHarness).toHaveBeenCalledWith(
      { harnessId: harnessIdSchema.parse("codex") },
      expect.objectContaining({ priority: "interactive" }),
    );
    expect(inspectHarness).toHaveBeenCalledWith(
      { harnessId: harnessIdSchema.parse("claude-code") },
      expect.objectContaining({ priority: "interactive" }),
    );

    // Explicit focus on queued grok triggers immediate load with credentialAccess: "allow".
    const grokRow = rowFor(content, "grok");
    selectIn(grokRow, "model").dispatch("focus");
    await vi.waitFor(() =>
      expect(selectOptionLabels(selectIn(grokRow, "model"))).toEqual([
        "Follow Agent default (Grok 4)",
        "Grok 4",
      ]),
    );
    expect(inspectHarness).toHaveBeenCalledWith(
      {
        harnessId: harnessIdSchema.parse("grok"),
        credentialAccess: "allow",
      },
      expect.objectContaining({ priority: "interactive" }),
    );

    // Completing claude-code drains zcode in background preload without credentialAccess.
    pendingClaude.resolve(
      readyInspection({
        models: [{ id: "default", label: "Default" }],
        defaultModelId: "default",
        selectThinkingOption: false,
      }),
    );
    const zcodeRow = rowFor(content, "zcode");
    await vi.waitFor(() => expect(textOf(zcodeRow)).toContain("Could not load models."));
    expect(inspectHarness).toHaveBeenCalledWith(
      { harnessId: harnessIdSchema.parse("zcode") },
      expect.objectContaining({ priority: "interactive" }),
    );

    // Explicit Retry on zcode sends credentialAccess: "retry" and loads models.
    const retryBtn = descendants(zcodeRow).find((el) =>
      el.classList.contains("settings-delegation__retry-link"),
    );
    if (!retryBtn) throw new Error("Expected retry button");
    retryBtn.dispatch("click");
    await vi.waitFor(() =>
      expect(selectOptionLabels(selectIn(zcodeRow, "model"))).toEqual([
        "Follow Agent default (Z.AI / GLM-5)",
        "Z.AI / GLM-5",
      ]),
    );
    expect(inspectHarness).toHaveBeenCalledWith(
      {
        harnessId: harnessIdSchema.parse("zcode"),
        credentialAccess: "retry",
      },
      expect.objectContaining({ priority: "interactive" }),
    );

    pendingCodex.resolve(
      readyInspection({
        models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
        defaultModelId: "gpt-5.4",
        selectThinkingOption: false,
      }),
    );
    await vi.waitFor(() =>
      expect(selectOptionLabels(selectIn(rowFor(content, "codex"), "model"))).toEqual([
        "Follow Agent default (GPT-5.4)",
        "GPT-5.4",
      ]),
    );

    cleanup?.();
    scope.dispose();
  });

  it("renders custom floating listbox with keyboard navigation, Escape handling, and outside-click dismissal", async () => {
    const { diagnostics } = makeDiagnostics(baseSnapshot());
    const patchHarnessPreferences = vi.fn(async () => preferenceSnapshot({}));
    const client: RendererDelegationClient = {
      getHarnessPreferences: vi.fn(async () => preferenceSnapshot({})),
      patchHarnessPreferences,
      subscribeHarnessPreferences: vi.fn(() => () => {}),
      inspectHarness: vi.fn(async () =>
        readyInspection({
          models: [
            { id: "gpt-5.4", label: "GPT-5.4", supportedThinking: ["low", "high"] },
            { id: "gpt-5.4-mini", label: "GPT-5.4 Mini", supportedThinking: ["low"] },
          ],
          defaultModelId: "gpt-5.4",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
          selectThinkingOption: true,
        }),
      ),
    };

    const doc = new FakeDocument();
    const content = doc.createElement("main");
    const scope = new RendererSettingsPageScope();
    const page = createDelegationSettingsPage(
      rendererSettingsMessages("en"),
      () => diagnostics,
      () => client,
      createAgentGroupPreferenceStore(null),
    );
    const cleanup = page.mount({
      content: content as unknown as HTMLElement,
      signal: scope.signal,
      runLatest: (op, handlers) => scope.runLatest(op, handlers),
    });

    const codexRow = rowFor(content, "codex");
    const codexModel = selectIn(codexRow, "model");
    expect(codexModel.tagName).toBe("button");
    expect(descendants(content).filter((el) => el.tagName === "select")).toHaveLength(0);

    await vi.waitFor(() => expect(codexModel.disabled).toBe(false));

    // Clicking trigger opens a floating listbox marked with data-menu-popup.
    codexModel.dispatch("click", { stopPropagation() {} });
    expect(codexModel.getAttribute("role")).toBe("combobox");
    expect(codexModel.getAttribute("aria-expanded")).toBe("true");
    const listbox = activeListbox(doc);
    expect(listbox?.getAttribute("data-menu-popup")).toBe("");
    const activeId = codexModel.getAttribute("aria-activedescendant");
    expect(activeId).toBeTruthy();
    expect(listbox?.getAttribute("aria-activedescendant")).toBeNull();

    // Escape stops propagation so outer modal stays open while closing the listbox.
    const stopPropagation = vi.fn();
    codexModel.dispatch("keydown", {
      key: "Escape",
      preventDefault() {},
      stopPropagation,
    });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(codexModel.getAttribute("aria-expanded")).toBe("false");
    expect(codexModel.getAttribute("aria-activedescendant")).toBeNull();
    expect(activeListbox(doc)).toBeUndefined();

    // ArrowDown opens, ArrowDown moves highlight to "GPT-5.4", Enter commits.
    codexModel.dispatch("keydown", { key: "ArrowDown", preventDefault() {} });
    expect(codexModel.getAttribute("aria-expanded")).toBe("true");
    codexModel.dispatch("keydown", { key: "ArrowDown", preventDefault() {} });
    codexModel.dispatch("keydown", { key: "Enter", preventDefault() {} });
    expect(codexModel.getAttribute("aria-expanded")).toBe("false");
    await vi.waitFor(() => expect(patchHarnessPreferences).toHaveBeenCalledTimes(1));
    expect(codexModel.value).toBe("gpt-5.4");

    // Clicking outside closes an open listbox.
    codexModel.dispatch("click", { stopPropagation() {} });
    expect(codexModel.getAttribute("aria-expanded")).toBe("true");
    doc.dispatch("pointerdown", { target: content, composedPath: () => [content] });
    expect(codexModel.getAttribute("aria-expanded")).toBe("false");

    // ShadowRoot scroll capture listener repositions/closes when scrolled out of view and detaches on close.
    const shadowListeners = new Map<string, Array<(event?: unknown) => void>>();
    const fakeShadowRoot = {
      append: (...nodes: unknown[]) => doc.body.append(...nodes),
      addEventListener: vi.fn((name: string, listener: (event?: unknown) => void) => {
        const list = shadowListeners.get(name) ?? [];
        list.push(listener);
        shadowListeners.set(name, list);
      }),
      removeEventListener: vi.fn((name: string, listener: (event?: unknown) => void) => {
        const list = shadowListeners.get(name);
        if (!list) return;
        const idx = list.indexOf(listener);
        if (idx >= 0) list.splice(idx, 1);
      }),
    };
    let rectTop = 100;
    (codexModel as unknown as { getRootNode: () => unknown }).getRootNode = () => fakeShadowRoot;
    (codexModel as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect =
      () => ({ top: rectTop, bottom: rectTop + 32, left: 20, width: 160, height: 32 }) as DOMRect;

    codexModel.dispatch("click", { stopPropagation() {} });
    expect(codexModel.getAttribute("aria-expanded")).toBe("true");
    expect(fakeShadowRoot.addEventListener).toHaveBeenCalledWith(
      "scroll",
      expect.any(Function),
      true,
    );
    rectTop = -120;
    for (const listener of [...(shadowListeners.get("scroll") ?? [])]) {
      listener({ target: content, composedPath: () => [content] });
    }
    expect(codexModel.getAttribute("aria-expanded")).toBe("false");
    expect(codexModel.getAttribute("aria-activedescendant")).toBeNull();
    expect(fakeShadowRoot.removeEventListener).toHaveBeenCalledWith(
      "scroll",
      expect.any(Function),
      true,
    );

    cleanup?.();
    scope.dispose();
  });
});
