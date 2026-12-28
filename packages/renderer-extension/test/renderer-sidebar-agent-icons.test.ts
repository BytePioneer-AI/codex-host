// @vitest-environment jsdom
import {
  harnessIdSchema,
  type HarnessPluginDescriptor,
  type HostThreadId,
  type ThreadOwnershipListParams,
  type ThreadOwnershipListResult,
} from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RendererAgent } from "../src/agent-selection-state.js";
import type { RendererModelClient } from "../src/renderer-model-client.js";
import { RendererMethodUnavailableError } from "../src/renderer-request-sender.js";
import {
  BrowserSidebarAgentIconDom,
  BrowserSidebarAgentIconRow,
  installRendererSidebarAgentIcons,
  SIDEBAR_AGENT_ICON_ATTRIBUTE,
  SIDEBAR_ROLE_BADGE_ATTRIBUTE,
  draftIdFromSidebarRowElement,
  rendererAgentForThreadOwnership,
  threadIdFromSidebarRowElement,
  type SidebarAgentIconDom,
  type SidebarAgentIconRow,
  type SidebarThreadRole,
} from "../src/renderer-sidebar-agent-icons.js";
import {
  ROLE_ACCENT_SWATCHES,
  SIDEBAR_ROLE_AVATAR_ATTRIBUTE,
} from "../src/renderer-sidebar-role-badge.js";

const PI_HARNESS_ID = harnessIdSchema.parse("pi");
const CLAUDE_CODE_HARNESS_ID = harnessIdSchema.parse("claude-code");
const OPENCODE_HARNESS_ID = harnessIdSchema.parse("opencode");
const ANTIGRAVITY_HARNESS_ID = harnessIdSchema.parse("antigravity");
const HERMES_HARNESS_ID = harnessIdSchema.parse("hermes");
const FUTURE_HARNESS_ID = harnessIdSchema.parse("future-agent");

class FakeRow implements SidebarAgentIconRow {
  connected = true;
  agent: RendererAgent | null = null;
  renders = 0;
  clears = 0;
  plugin: HarnessPluginDescriptor | undefined;

  constructor(
    public id: string | null,
    public draft: string | null = null,
    public host: string | null = "local",
  ) {}

  isConnected(): boolean {
    return this.connected;
  }

  hostId(): string | null {
    return this.host;
  }

  threadId(): string | null {
    return this.id;
  }

  path: string | null = null;

  placeholderPath(): string | null {
    return this.path;
  }

  draftId(): string | null {
    return this.draft;
  }

  render(agent: RendererAgent, plugin?: HarnessPluginDescriptor, role?: SidebarThreadRole): void {
    this.agent = agent;
    this.plugin = plugin;
    this.role = role;
    this.renders += 1;
  }

  role: SidebarThreadRole | undefined;

  clear(): void {
    this.agent = null;
    this.role = undefined;
    this.clears += 1;
  }
}

class FakeDom implements SidebarAgentIconDom {
  readonly listeners = new Set<(rows: readonly SidebarAgentIconRow[]) => void>();
  cleared = false;

  constructor(public mountedRows: FakeRow[]) {}

  rows(): readonly SidebarAgentIconRow[] {
    return this.mountedRows;
  }

  observe(onChange: (rows: readonly SidebarAgentIconRow[]) => void): () => void {
    this.listeners.add(onChange);
    return () => this.listeners.delete(onChange);
  }

  clear(): void {
    this.cleared = true;
    for (const row of this.mountedRows) row.clear();
  }

  change(rows: readonly SidebarAgentIconRow[] = this.mountedRows): void {
    for (const listener of this.listeners) listener(rows);
  }
}

function clientWith(
  listThreadOwnership: (input: ThreadOwnershipListParams) => Promise<ThreadOwnershipListResult>,
): RendererModelClient {
  return {
    forkThread: vi.fn(),
    handoffThread: vi.fn(),
    inspectHarness: vi.fn(),
    inspectThread: vi.fn(),
    inspectHarnessCommands: vi.fn(),
    inspectThreadCommands: vi.fn(),
    executeThreadCommand: vi.fn(),
    inspectThreadUsage: vi.fn(),
    listThreadOwnership: vi.fn(listThreadOwnership),
    selectThreadModel: vi.fn(),
    selectThreadThinking: vi.fn(),
    selectThreadPermissionMode: vi.fn(),
    checkUpdate: vi.fn(),
    startUpdate: vi.fn(),
    readUpdateStatus: vi.fn(),
    listCodexAccounts: vi.fn(),
    refreshCodexAccounts: vi.fn(),
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

function fiberRow(
  conversationIds: string[],
  options: {
    matchingAttributes?: boolean;
    fiberCount?: number;
    wrapperDepth?: number;
    hostId?: string;
  } = {},
): HTMLElement {
  const attributes = {
    "data-app-action-sidebar-thread-row": "",
    "data-app-action-sidebar-thread-id": "opaque-task-key",
    "data-app-action-sidebar-thread-host-id": options.hostId ?? "local",
  };
  const element = document.createElement("div");
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  let fiber: Record<string, unknown> | null = null;
  for (const conversationId of conversationIds.toReversed()) {
    fiber = {
      memoizedProps: {
        conversationId,
        dataAttributes:
          options.matchingAttributes === false
            ? { ...attributes, "data-app-action-sidebar-thread-id": "other-key" }
            : attributes,
      },
      return: fiber,
    };
  }
  for (let index = 0; index < (options.wrapperDepth ?? 0); index += 1) {
    const memoizedProps =
      index % 3 === 0
        ? { dataAttributes: attributes }
        : index % 3 === 1
          ? { conversationId: "unrelated-wrapper" }
          : { role: "presentation" };
    fiber = { memoizedProps, return: fiber };
  }
  for (let index = 0; index < (options.fiberCount ?? 1); index += 1) {
    Object.defineProperty(element, `__reactFiber$test${index}`, { value: fiber });
  }
  return element;
}

describe("Renderer sidebar Agent ownership", () => {
  beforeEach(() => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 0),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("checks SSH path rows only after native ownership and rechecks them on closure", async () => {
    const host = "remote-ssh-discovered:test";
    const agents = ["codex", "claude-code", "deepseek-harness"] as const;
    const rows = agents.map(() => new FakeRow(crypto.randomUUID(), null, host));
    for (const row of rows) row.path = "/workspace";
    const dom = new FakeDom(rows);
    const client = clientWith(async ({ threadIds }) => ({
      threads: threadIds.map((threadId) => {
        const agent = agents[rows.findIndex((row) => row.id === threadId)];
        return !agent || agent === "codex"
          ? { threadId, owner: "codex" as const }
          : { threadId, owner: "external" as const, harnessId: harnessIdSchema.parse(agent) };
      }),
    }));
    const checkRemotePlaceholder = vi.fn();
    const icons = installRendererSidebarAgentIcons({
      dom,
      getClient: () => client,
      checkRemotePlaceholder,
    });
    try {
      await vi.waitFor(() => expect(checkRemotePlaceholder).toHaveBeenCalledTimes(1));
      const native = rows[0];
      if (!native?.id) throw new Error("Missing test thread");
      expect(checkRemotePlaceholder).toHaveBeenCalledWith(host, native.id, "/workspace");
      icons.remoteThreadClosed(host, native.id);
      await vi.waitFor(() => expect(checkRemotePlaceholder).toHaveBeenCalledTimes(2));
      expect(rows.map((row) => row.agent)).toEqual(agents);
    } finally {
      icons.dispose();
    }
  });

  it("rechecks a closed SSH path row even while the Composer still knows its Agent", async () => {
    const host = "remote-ssh-discovered:test";
    const id = crypto.randomUUID();
    const row = new FakeRow(id, null, host);
    const duplicate = new FakeRow(id, null, host);
    row.path = "/workspace";
    let external = true;
    const client = clientWith(async ({ threadIds }) => ({
      threads: threadIds.map((threadId) =>
        external
          ? { threadId, owner: "external", harnessId: harnessIdSchema.parse("claude-code") }
          : { threadId, owner: "codex" },
      ),
    }));
    const checkRemotePlaceholder = vi.fn();
    const icons = installRendererSidebarAgentIcons({
      dom: new FakeDom([duplicate, row]),
      getLocalAgent: () => "claude-code",
      getClient: () => client,
      checkRemotePlaceholder,
    });
    try {
      expect(row.agent).toBe("claude-code");
      await settle();
      expect(checkRemotePlaceholder).not.toHaveBeenCalled();
      external = false;
      icons.remoteThreadClosed(host, id);
      expect(row.agent).toBe("claude-code");
      await vi.waitFor(() =>
        expect(checkRemotePlaceholder).toHaveBeenCalledWith(host, id, "/workspace"),
      );
    } finally {
      icons.dispose();
    }
  });

  it("checks a late path on settled ownership and bounds retries after a failed check", async () => {
    vi.useFakeTimers();
    const host = "remote-ssh-discovered:test";
    const row = new FakeRow(crypto.randomUUID(), null, host);
    const dom = new FakeDom([row]);
    const client = clientWith(async ({ threadIds }) => ({
      threads: threadIds.map((threadId) => ({ threadId, owner: "codex" })),
    }));
    const checkRemotePlaceholder = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);
    const icons = installRendererSidebarAgentIcons({
      dom,
      getClient: () => client,
      checkRemotePlaceholder,
    });
    try {
      await vi.runAllTimersAsync();
      const ownershipRequests = vi.mocked(client.listThreadOwnership).mock.calls.length;
      row.path = "/workspace";
      dom.change();
      await vi.runAllTimersAsync();
      expect(checkRemotePlaceholder).toHaveBeenCalledTimes(2);
      dom.change();
      await vi.runAllTimersAsync();
      expect(checkRemotePlaceholder).toHaveBeenCalledTimes(2);
      checkRemotePlaceholder.mockRejectedValue(new Error("still offline"));
      row.path = "/another";
      dom.change();
      await vi.runAllTimersAsync();
      expect(checkRemotePlaceholder).toHaveBeenCalledTimes(4);
      checkRemotePlaceholder.mockResolvedValue(undefined);
      dom.change();
      await vi.runAllTimersAsync();
      expect(checkRemotePlaceholder).toHaveBeenCalledTimes(5);
      dom.change();
      await vi.runAllTimersAsync();
      expect(checkRemotePlaceholder).toHaveBeenCalledTimes(5);
      expect(client.listThreadOwnership).toHaveBeenCalledTimes(ownershipRequests);
    } finally {
      icons.dispose();
      vi.useRealTimers();
    }
  });
  it.each([
    ["button", "data-interactive-row-button"],
    ["a", "data-interactive-row-link"],
  ])(
    "puts the icon in the native leading position for a title %s",
    async (tag, interactiveAttribute) => {
      const row = document.createElement("div");
      row.setAttribute("data-app-action-sidebar-thread-row", "");
      row.setAttribute("data-app-action-sidebar-thread-id", "local:client-new-thread:fixture");
      row.setAttribute("data-app-action-sidebar-thread-host-id", "local");
      row.innerHTML = `
      <div style="display: flex">
        <div style="display: flex; align-items: center; gap: 0.5rem">
          <div data-thread-title-trigger style="display: flex; gap: 0.5rem">
            <${tag} ${interactiveAttribute} style="display: flex">
              <span data-thread-title>Long thread title</span>
            </${tag}>
          </div>
        </div>
        <span role="status"></span>
      </div>`;
      document.body.append(row);
      const titleTrigger = row.querySelector("[data-thread-title-trigger]");
      const action = row.querySelector(`[${interactiveAttribute}]`);
      const status = row.querySelector('[role="status"]');
      const control = installRendererSidebarAgentIcons({
        getClient: () => null,
        getLocalAgent: () => "codex",
      });
      try {
        await settle();

        const icon = row.querySelector(`[${SIDEBAR_AGENT_ICON_ATTRIBUTE}]`);
        expect(icon).not.toBeNull();
        expect(icon?.nextElementSibling).toBe(titleTrigger);
        expect(action?.firstElementChild?.matches("[data-thread-title]")).toBe(true);
        expect(titleTrigger?.parentElement?.nextElementSibling).toBe(status);
      } finally {
        control.dispose();
        row.remove();
      }
      expect(row.querySelector(`[${SIDEBAR_AGENT_ICON_ATTRIBUTE}]`)).toBeNull();
    },
  );

  it("resolves the draft key separately from the Fiber conversation identity", () => {
    const attributes = {
      "data-app-action-sidebar-thread-row": "",
      "data-app-action-sidebar-thread-id": "local:client-new-thread:opaque",
      "data-app-action-sidebar-thread-host-id": "local",
    };
    const row = {
      getAttribute(attribute: string) {
        return attributes[attribute as keyof typeof attributes] ?? null;
      },
    } as HTMLElement;
    expect(draftIdFromSidebarRowElement(row)).toBe("client-new-thread:opaque");
    expect(threadIdFromSidebarRowElement(fiberRow(["thread-1", "thread-1"]))).toBe("thread-1");
    expect(
      threadIdFromSidebarRowElement(fiberRow(["thread-1"], { matchingAttributes: false })),
    ).toBeNull();
    expect(threadIdFromSidebarRowElement(fiberRow(["thread-1", "thread-2"]))).toBeNull();
    expect(threadIdFromSidebarRowElement(fiberRow(["thread-1"], { fiberCount: 2 }))).toBeNull();
  });

  it("resolves sidebar thread identity across deeply nested popover wrapper fibers and stays fail-closed on conflicts", () => {
    expect(
      threadIdFromSidebarRowElement(
        fiberRow(["thread-deep", "thread-deep"], { wrapperDepth: 128 }),
      ),
    ).toBe("thread-deep");
    expect(
      threadIdFromSidebarRowElement(
        fiberRow(["thread-deep-a", "thread-deep-b"], { wrapperDepth: 63 }),
      ),
    ).toBeNull();
    expect(
      threadIdFromSidebarRowElement(
        fiberRow(["thread-deep"], { wrapperDepth: 128, matchingAttributes: false }),
      ),
    ).toBeNull();
  });

  it("uses the committed thread identity when a recycled sidebar row points at the alternate Fiber", () => {
    const row = fiberRow(["old-thread"]);
    const oldFiber = Object.getOwnPropertyDescriptor(row, "__reactFiber$test0")?.value;
    const state: { current?: object } = {};
    const oldRoot = { stateNode: state, child: oldFiber };
    const currentFiber = {
      memoizedProps: { ...oldFiber.memoizedProps, conversationId: "current-thread" },
    };
    const currentRoot = { stateNode: state, child: currentFiber };
    oldFiber.return = oldRoot;
    oldFiber.alternate = currentFiber;
    state.current = currentRoot;

    expect(threadIdFromSidebarRowElement(row)).toBe("current-thread");
    state.current = { child: {} };
    expect(threadIdFromSidebarRowElement(row)).toBeNull();
  });

  it("restores deep sidebar row IDs and renders the correct Agent icons for local and SSH hosts", async () => {
    const remoteHost = "remote-ssh-discovered:test";
    const localRow = fiberRow(["shared-thread"], { wrapperDepth: 128 });
    const remoteRow = fiberRow(["shared-thread"], { wrapperDepth: 128, hostId: remoteHost });
    const root = document.createElement("aside");
    for (const row of [localRow, remoteRow]) {
      row.innerHTML = "<div data-thread-title-trigger><span data-thread-title>Thread</span></div>";
      root.append(row);
    }
    document.body.append(root);
    const dom = new BrowserSidebarAgentIconDom(root);
    const localClient = clientWith(async ({ threadIds }) => ({
      threads: threadIds.map((threadId) => ({
        threadId,
        owner: "external",
        harnessId: PI_HARNESS_ID,
      })),
    }));
    const remoteClient = clientWith(async ({ threadIds }) => ({
      threads: threadIds.map((threadId) => ({
        threadId,
        owner: "external",
        harnessId: CLAUDE_CODE_HARNESS_ID,
      })),
    }));
    const control = installRendererSidebarAgentIcons({
      getClient: (hostId) => (hostId === remoteHost ? remoteClient : localClient),
      dom,
    });
    try {
      expect(dom.rows().map((row) => [row.hostId(), row.threadId()])).toEqual([
        ["local", "shared-thread"],
        [remoteHost, "shared-thread"],
      ]);
      await vi.waitFor(() => {
        expect(
          localRow
            .querySelector(`[${SIDEBAR_AGENT_ICON_ATTRIBUTE}]`)
            ?.getAttribute(SIDEBAR_AGENT_ICON_ATTRIBUTE),
        ).toBe("pi");
        expect(
          remoteRow
            .querySelector(`[${SIDEBAR_AGENT_ICON_ATTRIBUTE}]`)
            ?.getAttribute(SIDEBAR_AGENT_ICON_ATTRIBUTE),
        ).toBe("claude-code");
      });
    } finally {
      control.dispose();
      root.remove();
    }
  });

  it("uses a mounted draft Agent before querying ownership", async () => {
    const row = new FakeRow(null, "client-new-thread:opaque");
    const dom = new FakeDom([row]);
    const client = clientWith(async () => ({ threads: [] }));
    const control = installRendererSidebarAgentIcons({
      getClient: () => client,
      getLocalAgent: ({ draftId }) => (draftId === "client-new-thread:opaque" ? "pi" : null),
      dom,
    });

    await settle();

    expect(row.agent).toBe("pi");
    expect(client.listThreadOwnership).not.toHaveBeenCalled();
    control.dispose();
  });

  it("retains local ownership after the draft Composer is no longer matched", async () => {
    const row = new FakeRow("draft-thread", "client-new-thread:opaque");
    const dom = new FakeDom([row]);
    let localAgent: RendererAgent | null = "pi";
    const client = clientWith(async () => ({ threads: [] }));
    const control = installRendererSidebarAgentIcons({
      getClient: () => client,
      getLocalAgent: () => localAgent,
      dom,
    });

    await settle();
    localAgent = null;
    dom.change();
    await settle();

    expect(row.agent).toBe("pi");
    expect(client.listThreadOwnership).not.toHaveBeenCalled();
    control.dispose();
  });

  it("rechecks provisional Codex ownership until an external mapping appears", async () => {
    vi.useFakeTimers();
    try {
      const row = new FakeRow("new-thread");
      const dom = new FakeDom([row]);
      const listThreadOwnership = vi
        .fn<(input: ThreadOwnershipListParams) => Promise<ThreadOwnershipListResult>>()
        .mockResolvedValueOnce({
          threads: [{ threadId: "new-thread" as HostThreadId, owner: "codex" }],
        })
        .mockResolvedValueOnce({
          threads: [
            {
              threadId: "new-thread" as HostThreadId,
              owner: "external",
              harnessId: PI_HARNESS_ID,
            },
          ],
        });
      const client = clientWith(listThreadOwnership);
      const control = installRendererSidebarAgentIcons({ getClient: () => client, dom });

      await vi.runAllTimersAsync();

      expect(listThreadOwnership).toHaveBeenCalledTimes(2);
      expect(row.agent).toBe("pi");
      control.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("batches mounted rows and decorates arbitrary external plugin identities", async () => {
    const rows = [
      new FakeRow("codex-thread"),
      new FakeRow("pi-thread"),
      new FakeRow("claude-thread"),
      new FakeRow("unknown-thread"),
    ];
    const dom = new FakeDom(rows);
    const client = clientWith(async ({ threadIds }) => ({
      threads: threadIds.map((threadId) => {
        if (threadId === "pi-thread") {
          return { threadId, owner: "external" as const, harnessId: PI_HARNESS_ID };
        }
        if (threadId === "claude-thread") {
          return {
            threadId,
            owner: "external" as const,
            harnessId: CLAUDE_CODE_HARNESS_ID,
          };
        }
        if (threadId === "unknown-thread") {
          return { threadId, owner: "external" as const, harnessId: FUTURE_HARNESS_ID };
        }
        return { threadId, owner: "codex" as const };
      }),
    }));

    const control = installRendererSidebarAgentIcons({ getClient: () => client, dom });
    await settle();

    expect(client.listThreadOwnership).toHaveBeenCalledTimes(1);
    expect(client.listThreadOwnership).toHaveBeenCalledWith({
      threadIds: ["codex-thread", "pi-thread", "claude-thread", "unknown-thread"],
      includeRoleSnapshots: true,
    });
    expect(rows.map((row) => row.agent)).toEqual(["codex", "pi", "claude-code", "future-agent"]);
    control.dispose();
  });

  it("reads each Host's artwork once per scan, including cached ownership, without retaining it across scans", async () => {
    const rows = Array.from(
      { length: 80 },
      (_, index) => new FakeRow(`thread-${index}`, null, index % 2 ? "remote" : "local"),
    );
    const dom = new FakeDom(rows);
    const client = clientWith(async ({ threadIds }) => ({
      threads: threadIds.map((threadId, index) => ({
        threadId,
        owner: "external" as const,
        harnessId: index % 2 ? PI_HARNESS_ID : CLAUDE_CODE_HARNESS_ID,
      })),
    }));
    const plugins = (host: string, version: string): HarnessPluginDescriptor[] =>
      [PI_HARNESS_ID, CLAUDE_CODE_HARNESS_ID].map((id) => ({
        id,
        name: `${host}-${id}`,
        version,
      }));
    let remotePlugins: readonly HarnessPluginDescriptor[] | undefined = plugins("remote", "1");
    const getPlugins = vi.fn((host: string) =>
      host === "local" ? plugins("local", "1") : remotePlugins,
    );
    const control = installRendererSidebarAgentIcons({ getClient: () => client, getPlugins, dom });
    try {
      await settle();
      expect(getPlugins).toHaveBeenCalledTimes(2);
      expect(getPlugins).toHaveBeenCalledWith("local");
      expect(getPlugins).toHaveBeenCalledWith("remote");
      expect(client.listThreadOwnership).toHaveBeenCalledTimes(2);
      for (const row of rows) expect(row.plugin?.name).toBe(`${row.host}-${row.agent}`);

      // Cached ownership still needs fresh artwork on the next scan: a disconnected
      // or replaced Host must not retain the previous connection's presentation.
      for (const next of [undefined, plugins("remote", "2")]) {
        remotePlugins = next;
        getPlugins.mockClear();
        dom.change();
        dom.change();
        await settle();
        expect(getPlugins).toHaveBeenCalledTimes(2);
        expect(client.listThreadOwnership).toHaveBeenCalledTimes(2);
        for (const row of rows) {
          expect(row.plugin?.version).toBe(row.host === "local" ? "1" : next?.[0]?.version);
        }
      }
    } finally {
      control.dispose();
    }
  });

  it("shares a Host artwork read between a local draft and cached sidebar ownership", async () => {
    const draft = new FakeRow(null, "client-new-thread:draft");
    const thread = new FakeRow("thread");
    const dom = new FakeDom([draft, thread]);
    const client = clientWith(async ({ threadIds }) => ({
      threads: threadIds.map((threadId) => ({
        threadId,
        owner: "external" as const,
        harnessId: PI_HARNESS_ID,
      })),
    }));
    const plugin = { id: PI_HARNESS_ID, name: "Pi", version: "1" };
    const getPlugins = vi.fn(() => [plugin]);
    const control = installRendererSidebarAgentIcons({
      getClient: () => client,
      getLocalAgent: ({ draftId }) => (draftId ? "pi" : null),
      getPlugins,
      dom,
    });
    try {
      await settle();
      getPlugins.mockClear();
      dom.change();
      await settle();
      expect(getPlugins).toHaveBeenCalledOnce();
      expect(draft.plugin).toEqual(plugin);
      expect(thread.plugin).toEqual(plugin);
    } finally {
      control.dispose();
    }
  });

  it("only processes appended or changed rows in a long list, including their ownership replies", async () => {
    const rows = Array.from({ length: 1000 }, (_, index) => new FakeRow(`thread-${index}`));
    const dom = new FakeDom(rows);
    const client = clientWith(async ({ threadIds }) => ({
      threads: threadIds.map((threadId) => ({
        threadId,
        owner: "external" as const,
        harnessId: PI_HARNESS_ID,
      })),
    }));
    const readRows = vi.spyOn(dom, "rows");
    const getLocalAgent = vi.fn(() => null);
    const control = installRendererSidebarAgentIcons({
      getClient: () => client,
      getLocalAgent,
      dom,
    });
    try {
      await settle();
      const renders = rows.map((row) => row.renders);
      readRows.mockClear();
      getLocalAgent.mockClear();
      vi.mocked(client.listThreadOwnership).mockClear();
      const added = new FakeRow("new-thread");
      rows.push(added);
      dom.change([added]);
      dom.change([added]);
      await settle();
      await settle();
      expect(added.agent).toBe("pi");
      expect(client.listThreadOwnership).toHaveBeenCalledExactlyOnceWith({
        threadIds: ["new-thread"],
        includeRoleSnapshots: true,
      });
      expect(rows.slice(0, 1000).map((row) => row.renders)).toEqual(renders);
      expect(getLocalAgent).toHaveBeenCalledTimes(2); // discovery and its asynchronous reply
      expect(readRows).not.toHaveBeenCalled();

      // A title replacement repairs just that row using cached ownership.
      getLocalAgent.mockClear();
      const first = rows[0];
      if (!first) throw new Error("Missing existing row");
      first.agent = null;
      dom.change([first]);
      await settle();
      expect(first.agent).toBe("pi");
      expect(getLocalAgent).toHaveBeenCalledOnce();
      expect(readRows).not.toHaveBeenCalled();

      // Explicit Host/plugin invalidation still refreshes the entire mounted list.
      getLocalAgent.mockClear();
      control.refresh();
      await settle();
      expect(readRows).toHaveBeenCalledOnce();
      expect(getLocalAgent).toHaveBeenCalledTimes(1001);
    } finally {
      control.dispose();
    }
  });

  it("updates every mounted copy of a Thread, but not recycled or removed rows, on a late ownership reply", async () => {
    const first = new FakeRow("old");
    const duplicate = new FakeRow("old");
    const removed = new FakeRow("old");
    const dom = new FakeDom([first, removed]);
    const pending = Promise.withResolvers<ThreadOwnershipListResult>();
    const client = clientWith(async ({ threadIds }) =>
      threadIds.some((id) => id === "old")
        ? pending.promise
        : {
            threads: threadIds.map((threadId) => ({
              threadId,
              owner: "external" as const,
              harnessId: CLAUDE_CODE_HARNESS_ID,
            })),
          },
    );
    const control = installRendererSidebarAgentIcons({ getClient: () => client, dom });
    try {
      await settle();
      first.id = "replacement";
      removed.connected = false;
      dom.mountedRows = [first, duplicate];
      dom.change([first, removed, duplicate]);
      await settle();
      await settle();
      expect(first.agent).toBe("claude-code");
      const firstRenders = first.renders;
      pending.resolve({
        threads: [{ threadId: "old" as HostThreadId, owner: "external", harnessId: PI_HARNESS_ID }],
      });
      await settle();
      expect(duplicate.agent).toBe("pi");
      expect(removed.agent).toBeNull();
      expect(first.agent).toBe("claude-code");
      expect(first.renders).toBe(firstRenders);
    } finally {
      control.dispose();
    }
  });

  it("queries local and remote sidebar rows independently", async () => {
    const threadId = "shared-thread";
    const localRow = new FakeRow(threadId);
    const remoteRow = new FakeRow(threadId, null, "remote-ssh:company");
    const dom = new FakeDom([localRow, remoteRow]);
    let resolveRemote: ((result: ThreadOwnershipListResult) => void) | undefined;
    const remoteResult = new Promise<ThreadOwnershipListResult>((resolve) => {
      resolveRemote = resolve;
    });
    const localClient = clientWith(async ({ threadIds }) => ({
      threads: threadIds.map((id) => ({
        threadId: id,
        owner: "external" as const,
        harnessId: PI_HARNESS_ID,
      })),
    }));
    const remoteClient = clientWith(async () => remoteResult);
    const control = installRendererSidebarAgentIcons({
      getClient: (hostId) => (hostId === "local" ? localClient : remoteClient),
      dom,
    });

    await settle();
    expect(localRow.agent).toBe("pi");
    expect(remoteRow.agent).toBeNull();
    expect(localClient.listThreadOwnership).toHaveBeenCalledWith({
      threadIds: [threadId],
      includeRoleSnapshots: true,
    });
    expect(remoteClient.listThreadOwnership).toHaveBeenCalledWith({
      threadIds: [threadId],
      includeRoleSnapshots: true,
    });

    resolveRemote?.({
      threads: [
        {
          threadId: threadId as HostThreadId,
          owner: "external",
          harnessId: CLAUDE_CODE_HARNESS_ID,
        },
      ],
    });
    await settle();

    expect(localRow.agent).toBe("pi");
    expect(remoteRow.agent).toBe("claude-code");
    control.dispose();
  });

  it("does not apply a late result to a recycled row", async () => {
    const row = new FakeRow("old-thread");
    const dom = new FakeDom([row]);
    let resolveOld: ((result: ThreadOwnershipListResult) => void) | undefined;
    const oldResult = new Promise<ThreadOwnershipListResult>((resolve) => {
      resolveOld = resolve;
    });
    const client = clientWith(async ({ threadIds }) => {
      if (threadIds[0] === "old-thread") return oldResult;
      return {
        threads: [
          {
            threadId: threadIds[0] as HostThreadId,
            owner: "external",
            harnessId: PI_HARNESS_ID,
          },
        ],
      };
    });

    const control = installRendererSidebarAgentIcons({ getClient: () => client, dom });
    row.id = "new-thread";
    dom.change();
    await settle();
    expect(row.agent).toBe("pi");

    resolveOld?.({
      threads: [
        {
          threadId: "old-thread" as HostThreadId,
          owner: "external",
          harnessId: CLAUDE_CODE_HARNESS_ID,
        },
      ],
    });
    await settle();
    expect(row.agent).toBe("pi");
    control.dispose();
  });

  it("restores cached decoration after title replacement without another request", async () => {
    const row = new FakeRow("pi-thread");
    const dom = new FakeDom([row]);
    const client = clientWith(async ({ threadIds }) => ({
      threads: [
        {
          threadId: threadIds[0] as HostThreadId,
          owner: "external",
          harnessId: PI_HARNESS_ID,
        },
      ],
    }));
    const control = installRendererSidebarAgentIcons({ getClient: () => client, dom });
    await settle();
    const renders = row.renders;

    row.agent = null;
    dom.change();
    await settle();

    expect(row.agent).toBe("pi");
    expect(row.renders).toBeGreaterThan(renders);
    expect(client.listThreadOwnership).toHaveBeenCalledTimes(1);
    control.dispose();
  });

  it("does not schedule retries for an unsupported ownership API and can recover after connection refresh", async () => {
    vi.useFakeTimers();
    try {
      const row = new FakeRow("pi-thread");
      const dom = new FakeDom([row]);
      let client = clientWith(
        vi
          .fn()
          .mockRejectedValue(
            new RendererMethodUnavailableError("codexhost/thread/ownership/list", { code: -32601 }),
          ),
      );
      const control = installRendererSidebarAgentIcons({ getClient: () => client, dom });
      await vi.runAllTimersAsync();
      expect(client.listThreadOwnership).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      client = clientWith(async ({ threadIds }) => ({
        threads: threadIds.map((threadId) => ({
          threadId,
          owner: "external",
          harnessId: PI_HARNESS_ID,
        })),
      }));
      control.refresh();
      await vi.runAllTimersAsync();
      expect(row.agent).toBe("pi");
      control.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries provisional ownership without rescanning unrelated rows", async () => {
    vi.useFakeTimers();
    const stable = Array.from({ length: 1000 }, (_, index) => new FakeRow(`stable-${index}`));
    const provisional = new FakeRow("provisional");
    const dom = new FakeDom([...stable, provisional]);
    let ready = false;
    const client = clientWith(async ({ threadIds }) => ({
      threads: threadIds.map((threadId) =>
        threadId === "provisional" && !ready
          ? { threadId, owner: "codex" as const }
          : { threadId, owner: "external" as const, harnessId: PI_HARNESS_ID },
      ),
    }));
    const getLocalAgent = vi.fn(() => null);
    const control = installRendererSidebarAgentIcons({
      getClient: () => client,
      getLocalAgent,
      dom,
    });
    try {
      await vi.advanceTimersByTimeAsync(32);
      expect(provisional.agent).toBe("codex");
      expect(stable.every((row) => row.agent === "pi")).toBe(true);
      const renders = stable.map((row) => row.renders);
      getLocalAgent.mockClear();
      ready = true;
      await vi.advanceTimersByTimeAsync(120);
      expect(provisional.agent).toBe("pi");
      expect(getLocalAgent).toHaveBeenCalledTimes(2);
      expect(stable.map((row) => row.renders)).toEqual(renders);
    } finally {
      control.dispose();
      vi.useRealTimers();
    }
  });

  it("retries failed ownership requests without requiring an explicit refresh", async () => {
    vi.useFakeTimers();
    try {
      const row = new FakeRow("pi-thread");
      const dom = new FakeDom([row]);
      const listThreadOwnership = vi
        .fn<(input: ThreadOwnershipListParams) => Promise<ThreadOwnershipListResult>>()
        .mockRejectedValueOnce(new Error("unavailable"))
        .mockResolvedValue({
          threads: [
            {
              threadId: "pi-thread" as HostThreadId,
              owner: "external",
              harnessId: PI_HARNESS_ID,
            },
          ],
        });
      const client = clientWith(listThreadOwnership);
      const control = installRendererSidebarAgentIcons({ getClient: () => client, dom });

      await vi.runAllTimersAsync();

      expect(listThreadOwnership).toHaveBeenCalledTimes(2);
      expect(row.agent).toBe("pi");
      control.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("contains a synchronous early-client failure and retries automatically", async () => {
    vi.useFakeTimers();
    try {
      const row = new FakeRow("pi-thread");
      const dom = new FakeDom([row]);
      const listThreadOwnership = vi
        .fn<(input: ThreadOwnershipListParams) => Promise<ThreadOwnershipListResult>>()
        .mockImplementationOnce(() => {
          throw new Error("request manager unavailable");
        })
        .mockResolvedValue({
          threads: [
            {
              threadId: "pi-thread" as HostThreadId,
              owner: "external",
              harnessId: PI_HARNESS_ID,
            },
          ],
        });
      const client = clientWith(listThreadOwnership);
      const control = installRendererSidebarAgentIcons({ getClient: () => client, dom });

      await vi.runAllTimersAsync();

      expect(listThreadOwnership).toHaveBeenCalledTimes(2);
      expect(row.agent).toBe("pi");
      control.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries when the ownership client is unavailable during the first scan", async () => {
    vi.useFakeTimers();
    try {
      const row = new FakeRow("pi-thread");
      const dom = new FakeDom([row]);
      const client = clientWith(async () => ({
        threads: [
          {
            threadId: "pi-thread" as HostThreadId,
            owner: "external",
            harnessId: PI_HARNESS_ID,
          },
        ],
      }));
      const getClient = vi.fn<() => RendererModelClient | null>().mockReturnValueOnce(null);
      getClient.mockReturnValue(client);
      const control = installRendererSidebarAgentIcons({ getClient, dom });

      await vi.runAllTimersAsync();

      expect(getClient).toHaveBeenCalledTimes(2);
      expect(client.listThreadOwnership).toHaveBeenCalledTimes(1);
      expect(row.agent).toBe("pi");
      control.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps failed ownership retries bounded while the service stays unavailable", async () => {
    vi.useFakeTimers();
    try {
      const row = new FakeRow("pi-thread");
      const dom = new FakeDom([row]);
      const client = clientWith(vi.fn().mockRejectedValue(new Error("unavailable")));
      const control = installRendererSidebarAgentIcons({ getClient: () => client, dom });

      await vi.runAllTimersAsync();

      expect(client.listThreadOwnership).toHaveBeenCalledTimes(6);
      expect(vi.getTimerCount()).toBe(0);
      expect(row.agent).toBeNull();
      control.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["refresh", "retry"])(
    "keeps Codex decoration while %s revalidates ownership",
    async (cause) => {
      vi.useFakeTimers();
      const row = new FakeRow("codex-thread");
      const reply = Promise.withResolvers<ThreadOwnershipListResult>();
      const lookup = vi
        .fn<(input: ThreadOwnershipListParams) => Promise<ThreadOwnershipListResult>>()
        .mockResolvedValueOnce({
          threads: [{ threadId: "codex-thread" as HostThreadId, owner: "codex" }],
        })
        .mockReturnValueOnce(reply.promise);
      const control = installRendererSidebarAgentIcons({
        getClient: () => clientWith(lookup),
        dom: new FakeDom([row]),
      });
      try {
        await vi.advanceTimersByTimeAsync(32);
        expect(row.agent).toBe("codex");
        const clears = row.clears;
        if (cause === "refresh") control.refresh();
        await vi.advanceTimersByTimeAsync(cause === "refresh" ? 32 : 120);
        expect(lookup).toHaveBeenCalledTimes(2);
        expect(row.agent).toBe("codex");
        expect(row.clears).toBe(clears);
        reply.resolve({
          threads: [
            {
              threadId: "codex-thread" as HostThreadId,
              owner: "external",
              harnessId: PI_HARNESS_ID,
            },
          ],
        });
        await vi.advanceTimersByTimeAsync(32);
        expect(row.agent).toBe("pi");
        expect(row.clears).toBe(clears);
      } finally {
        control.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("renders confirmed Codex ownership without requesting plugin artwork", async () => {
    const row = new FakeRow("codex-thread");
    const client = clientWith(async ({ threadIds }) => ({
      threads: threadIds.map((threadId) => ({ threadId, owner: "codex" as const })),
    }));
    const getPlugins = vi.fn();
    const control = installRendererSidebarAgentIcons({
      getClient: () => client,
      getPlugins,
      dom: new FakeDom([row]),
    });
    await settle();
    expect(row.agent).toBe("codex");
    expect(getPlugins).not.toHaveBeenCalled();
    control.dispose();
  });

  it("maps external Harness ownership without a static identity list", () => {
    expect(
      rendererAgentForThreadOwnership({
        threadId: "kiro-thread" as HostThreadId,
        owner: "external",
        harnessId: harnessIdSchema.parse("kiro-cli"),
      }),
    ).toBe("kiro-cli");
    expect(
      rendererAgentForThreadOwnership({
        threadId: "pi-thread" as HostThreadId,
        owner: "external",
        harnessId: PI_HARNESS_ID,
      }),
    ).toBe("pi");
    expect(
      rendererAgentForThreadOwnership({
        threadId: "opencode-thread" as HostThreadId,
        owner: "external",
        harnessId: OPENCODE_HARNESS_ID,
      }),
    ).toBe("opencode");
    expect(
      rendererAgentForThreadOwnership({
        threadId: "antigravity-thread" as HostThreadId,
        owner: "external",
        harnessId: ANTIGRAVITY_HARNESS_ID,
      }),
    ).toBe("antigravity");
    expect(
      rendererAgentForThreadOwnership({
        threadId: "hermes-thread" as HostThreadId,
        owner: "external",
        harnessId: HERMES_HARNESS_ID,
      }),
    ).toBe("hermes");
    expect(
      rendererAgentForThreadOwnership({
        threadId: "qoder-thread" as HostThreadId,
        owner: "external",
        harnessId: harnessIdSchema.parse("qoder"),
      }),
    ).toBe("qoder");
    expect(
      rendererAgentForThreadOwnership({
        threadId: "future-thread" as HostThreadId,
        owner: "external",
        harnessId: FUTURE_HARNESS_ID,
      }),
    ).toBe("future-agent");
  });

  it("skips getComputedStyle on unchanged rows, batches reads before writes, and ignores own icon mutations", async () => {
    const buildRow = (id: string) => {
      const rowEl = document.createElement("div");
      rowEl.setAttribute("data-app-action-sidebar-thread-row", "");
      rowEl.setAttribute("data-app-action-sidebar-thread-id", `local:${id}`);
      rowEl.setAttribute("data-app-action-sidebar-thread-host-id", "local");
      const content = document.createElement("div");
      content.style.display = "flex";
      const trigger = document.createElement("div");
      trigger.setAttribute("data-thread-title-trigger", "");
      const button = document.createElement("button");
      button.setAttribute("data-interactive-row-button", "");
      const title = document.createElement("span");
      title.setAttribute("data-thread-title", "");
      title.textContent = id;
      button.append(title);
      trigger.append(button);
      content.append(trigger);
      rowEl.append(content);
      document.body.append(rowEl);
      return { rowEl, trigger };
    };

    const rowA = buildRow("client-new-thread:a");
    const rowB = buildRow("client-new-thread:b");
    const events: string[] = [];
    const origGetComputedStyle = window.getComputedStyle.bind(window);
    const computedSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      events.push("read");
      return origGetComputedStyle(el, pseudo);
    });
    const origBefore = Element.prototype.before;
    const beforeSpy = vi.spyOn(Element.prototype, "before").mockImplementation(function (
      this: Element,
      ...nodes: (Node | string)[]
    ) {
      events.push("write");
      return origBefore.apply(this, nodes);
    });

    const dom = new BrowserSidebarAgentIconDom(document.body);
    const observedChanges = vi.fn();
    const stopObserve = dom.observe(observedChanges);
    const control = installRendererSidebarAgentIcons({
      getClient: () => null,
      getLocalAgent: () => "codex",
      dom,
    });
    try {
      const firstWrite = events.indexOf("write");
      const lastRead = events.lastIndexOf("read");
      expect(firstWrite).toBeGreaterThan(0);
      expect(lastRead).toBeLessThan(firstWrite);

      // Re-rendering unchanged rows hits the fast-path with zero getComputedStyle calls.
      const callsBeforeRescan = computedSpy.mock.calls.length;
      const browserRowA = new BrowserSidebarAgentIconRow(rowA.rowEl);
      browserRowA.render("codex");
      const callsAfterWarm = computedSpy.mock.calls.length;
      expect(callsAfterWarm).toBeGreaterThan(callsBeforeRescan);
      browserRowA.render("codex");
      expect(computedSpy.mock.calls.length).toBe(callsAfterWarm);

      // Own icon insertions/removals must not re-trigger the sidebar observer.
      await settle();
      expect(observedChanges).not.toHaveBeenCalled();

      // External removal of the icon (e.g. by React re-render) must still trigger self-healing.
      rowA.rowEl.querySelector(`[${SIDEBAR_AGENT_ICON_ATTRIBUTE}]`)?.remove();
      await settle();
      expect(observedChanges).toHaveBeenCalled();
      expect(rowA.rowEl.querySelector(`[${SIDEBAR_AGENT_ICON_ATTRIBUTE}]`)).not.toBeNull();
    } finally {
      stopObserve();
      control.dispose();
      computedSpy.mockRestore();
      beforeSpy.mockRestore();
      rowA.rowEl.remove();
      rowB.rowEl.remove();
    }
  });

  it("renders circular Role avatar and capsule badge, falls back on broken/missing portrait, and avoids duplicate DOM nodes", async () => {
    const buildRow = (id: string) => {
      const rowEl = document.createElement("div");
      rowEl.setAttribute("data-app-action-sidebar-thread-row", "");
      rowEl.setAttribute("data-app-action-sidebar-thread-id", `local:${id}`);
      rowEl.setAttribute("data-app-action-sidebar-thread-host-id", "local");
      rowEl.innerHTML = `
      <div style="display: flex">
        <div style="display: flex; align-items: center; gap: 0.5rem">
          <div data-thread-title-trigger style="display: flex; gap: 0.5rem">
            <button data-interactive-row-button style="display: flex">
              <span data-thread-title>Codexhost 委派任务管理</span>
            </button>
          </div>
        </div>
        <span role="status"></span>
      </div>`;
      document.body.append(rowEl);
      return rowEl;
    };

    const rowEl = buildRow("client-new-thread:role-demo");
    const titleTrigger = rowEl.querySelector<HTMLElement>("[data-thread-title-trigger]");
    const titleEl = rowEl.querySelector<HTMLElement>("[data-thread-title]");
    if (!titleEl) throw new Error("Missing title element");
    titleEl.style.paddingInlineStart = "2px";
    const browserRow = new BrowserSidebarAgentIconRow(rowEl);
    const plugin: HarnessPluginDescriptor = {
      id: ANTIGRAVITY_HARNESS_ID,
      name: "Antigravity",
      version: "1.0.0",
      icon: "data:image/png;base64,iVBORw0KGgo=",
    };
    const roleWithPortrait: SidebarThreadRole = {
      slug: "chief-engineer",
      name: "总控工程师超长名称测试",
      avatar: "builtin:architect-otter",
      accentColor: "mist",
      avatarUrl: "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
    };

    try {
      // 1) Role with portrait + long name capsule.
      browserRow.render("antigravity", plugin, roleWithPortrait);
      const icons = rowEl.querySelectorAll<HTMLElement>(`[${SIDEBAR_AGENT_ICON_ATTRIBUTE}]`);
      const badges = rowEl.querySelectorAll<HTMLElement>(`[${SIDEBAR_ROLE_BADGE_ATTRIBUTE}]`);
      expect(icons).toHaveLength(1);
      expect(badges).toHaveLength(1);
      expect(icons[0]?.nextElementSibling).toBe(badges[0]);
      expect(badges[0]?.nextElementSibling).toBe(titleTrigger);
      // Icon slot preserves standard 16px box with zero negative marginInline so sidebar tree iconLeft never shifts.
      expect(icons[0]?.style.width).toBe("var(--icon-leading-size, 16px)");
      expect(icons[0]?.style.height).toBe("var(--icon-leading-size, 16px)");
      expect(icons[0]?.style.marginInline).toBe("");
      expect(icons[0]?.style.overflow).toBe("visible");
      // React-owned [data-thread-title] gets no child elements; space is reserved via paddingInlineStart.
      expect(titleEl.childElementCount).toBe(0);
      expect(titleEl.textContent).toBe("Codexhost 委派任务管理");
      expect(Number.parseFloat(titleEl.style.paddingInlineStart)).toBeGreaterThan(20);
      expect(icons[0]?.title).toBe("总控工程师超长名称测试 · Antigravity");
      expect(badges[0]?.textContent).toBe("总控工程师超长名称测试");
      expect(badges[0]?.title).toBe("总控工程师超长名称测试");
      expect(badges[0]?.style.getPropertyValue("--codexhost-role-accent")).toBe(
        ROLE_ACCENT_SWATCHES.mist,
      );
      const avatar = icons[0]?.querySelector<HTMLElement>(`[${SIDEBAR_ROLE_AVATAR_ATTRIBUTE}]`);
      const portraitImg = avatar?.querySelector("img");
      expect(portraitImg?.src).toBe(roleWithPortrait.avatarUrl);
      const styleText = document.getElementById("codexhost-sidebar-role-styles")?.textContent ?? "";
      expect(styleText).toContain("text-overflow: ellipsis");
      expect(styleText).toContain("position: absolute");

      // Image error falls back to Harness icon while keeping the capsule badge intact.
      portraitImg?.dispatchEvent(new Event("error"));
      expect(avatar?.querySelector("img")?.src).toBe(plugin.icon);
      expect(rowEl.querySelectorAll(`[${SIDEBAR_ROLE_BADGE_ATTRIBUTE}]`)).toHaveLength(1);

      // Re-rendering with unchanged role does not duplicate nodes.
      browserRow.render("antigravity", plugin, roleWithPortrait);
      expect(rowEl.querySelectorAll(`[${SIDEBAR_AGENT_ICON_ATTRIBUTE}]`)).toHaveLength(1);
      expect(rowEl.querySelectorAll(`[${SIDEBAR_ROLE_BADGE_ATTRIBUTE}]`)).toHaveLength(1);

      // 2) Role with name only (no resolved portrait URL) falls back to Harness icon + keeps capsule.
      const roleNoPortrait: SidebarThreadRole = {
        slug: "loop",
        name: "Loop",
        avatar: "custom:missing.png",
        accentColor: "stone",
      };
      browserRow.render("antigravity", plugin, roleNoPortrait);
      expect(rowEl.querySelectorAll(`[${SIDEBAR_AGENT_ICON_ATTRIBUTE}]`)).toHaveLength(1);
      expect(rowEl.querySelectorAll(`[${SIDEBAR_ROLE_BADGE_ATTRIBUTE}]`)).toHaveLength(1);
      expect(
        rowEl.querySelector(`[${SIDEBAR_ROLE_AVATAR_ATTRIBUTE}] img`)?.getAttribute("src"),
      ).toBe(plugin.icon);
      expect(rowEl.querySelector(`[${SIDEBAR_ROLE_BADGE_ATTRIBUTE}]`)?.textContent).toBe("Loop");
      expect(titleEl.childElementCount).toBe(0);

      // 3) Transition to non-role thread removes the capsule cleanly and restores original title style.
      browserRow.render("antigravity", plugin);
      expect(rowEl.querySelectorAll(`[${SIDEBAR_AGENT_ICON_ATTRIBUTE}]`)).toHaveLength(1);
      expect(rowEl.querySelectorAll(`[${SIDEBAR_ROLE_BADGE_ATTRIBUTE}]`)).toHaveLength(0);
      expect(rowEl.querySelector(`[${SIDEBAR_AGENT_ICON_ATTRIBUTE}]`)?.nextElementSibling).toBe(
        titleTrigger,
      );
      expect(rowEl.querySelector(`[${SIDEBAR_ROLE_AVATAR_ATTRIBUTE}]`)).toBeNull();
      expect(titleEl.style.paddingInlineStart).toBe("2px");
    } finally {
      browserRow.clear();
      rowEl.remove();
    }
  });

  it("propagates ownership roleSnapshots, preserves them for mounted threads, and updates live role edits via refreshRoles", async () => {
    const roleRow = new FakeRow("role-thread");
    const plainRow = new FakeRow("plain-thread");
    const dom = new FakeDom([roleRow, plainRow]);
    const snapshot = {
      slug: "loop",
      name: "Loop",
      avatar: "builtin:ops-otter" as const,
      accentColor: "stone" as const,
    };
    const client = clientWith(async ({ threadIds, includeRoleSnapshots }) => {
      expect(includeRoleSnapshots).toBe(true);
      return {
        threads: threadIds.map((threadId) =>
          threadId === "role-thread"
            ? {
                threadId,
                owner: "external" as const,
                harnessId: ANTIGRAVITY_HARNESS_ID,
                roleSnapshot: snapshot,
              }
            : { threadId, owner: "codex" as const },
        ),
      };
    });
    let liveRoleName = "Loop";
    let localAgent: RendererAgent | null = null;
    const control = installRendererSidebarAgentIcons({
      dom,
      getClient: () => client,
      getLocalAgent: ({ threadId }) => (threadId === "role-thread" ? localAgent : null),
      resolveRole: (_hostId, roleSnapshot) =>
        roleSnapshot
          ? {
              ...roleSnapshot,
              name: liveRoleName,
              avatarUrl: "data:image/webp;base64,AAAA",
            }
          : undefined,
    });
    try {
      await settle();
      expect(roleRow.agent).toBe("antigravity");
      expect(roleRow.role).toMatchObject({ slug: "loop", name: "Loop" });
      expect(plainRow.agent).toBe("codex");
      expect(plainRow.role).toBeUndefined();

      // Opening the thread in the Composer (localAgent ready) must not erase the cached roleSnapshot.
      localAgent = "antigravity";
      dom.change([roleRow]);
      await settle();
      expect(roleRow.role).toMatchObject({ slug: "loop", name: "Loop" });

      // Live Role edits update via refreshRoles() without re-querying ownership/list.
      const ownershipCalls = vi.mocked(client.listThreadOwnership).mock.calls.length;
      liveRoleName = "Loop v2";
      control.refreshRoles();
      await settle();
      expect(roleRow.role).toMatchObject({ slug: "loop", name: "Loop v2" });
      expect(client.listThreadOwnership).toHaveBeenCalledTimes(ownershipCalls);
    } finally {
      control.dispose();
    }
  });
});
