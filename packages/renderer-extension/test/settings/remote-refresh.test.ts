import { afterEach, expect, it, vi } from "vitest";
import type { RemoteSshSetupParams, RuntimeStatus } from "@codexhost/shared-contracts";
import type { RemoteConnectionsControl } from "../../src/remote-connections-control.js";
import type { CodexSshConnection } from "../../src/codex-ssh-adapter.js";
import type {
  RemoteCardAction,
  RemoteConnectionRow,
} from "../../src/settings/remote-connections-card.js";
import { createRemoteConnectionsPage } from "../../src/settings/remote-connections-page.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";

const ui = vi.hoisted(() => ({
  actions: new Map<string, (action: RemoteCardAction) => void>(),
  rows: new Map<string, RemoteConnectionRow>(),
  confirmRestart: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("../../src/settings/icons.js", () => ({ createRendererSettingsIcon: () => "icon" }));
vi.mock("../../src/settings/remote-connections-card.js", async (original) => ({
  ...(await original<object>()),
  renderRemoteCard(
    document: Document,
    row: RemoteConnectionRow,
    _local: unknown,
    _text: unknown,
    action: (action: RemoteCardAction) => void,
  ) {
    ui.rows.set(row.connection.hostId, row);
    ui.actions.set(row.connection.hostId, action);
    return document.createElement("article");
  },
}));
vi.mock("../../src/settings/remote-connections-dialogs.js", async (original) => ({
  ...(await original<object>()),
  openRemoteServiceRestart(options: { restart(): Promise<void> }) {
    ui.confirmRestart = options.restart;
  },
}));

class Element extends EventTarget {
  children: unknown[] = [];
  className = "";
  title = "";
  textContent = "";
  hidden = false;
  parent: Element | undefined;
  attributes = new Map<string, string>();
  constructor(readonly ownerDocument: DocumentFixture) {
    super();
  }
  append(...values: unknown[]) {
    for (const value of values) if (value instanceof Element) value.parent = this;
    this.children.push(...values);
  }
  replaceChildren(...values: unknown[]) {
    this.children = [];
    this.append(...values);
  }
  insertBefore(value: Element, before?: unknown) {
    value.remove();
    const index = this.children.indexOf(before);
    this.children.splice(index < 0 ? this.children.length : index, 0, value);
    value.parent = this;
  }
  replaceWith(value: Element) {
    const parent = this.parent;
    if (parent) {
      parent.insertBefore(value, this);
      this.remove();
    }
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((value) => value !== this);
    this.parent = undefined;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  getRootNode() {
    return this.ownerDocument;
  }
  querySelector() {
    return null;
  }
  contains() {
    return false;
  }
}
class DocumentFixture extends EventTarget {
  visibilityState = "visible";
  activeElement = null;
  createElement() {
    return new Element(this);
  }
}
const status = (): RuntimeStatus => ({
  runningVersion: "0.13.2",
  installedVersion: "0.13.2",
  remote: true,
  restartRequired: false,
  updateSupported: true,
  update: { phase: "idle", targetVersion: null, error: null },
});
const connection = (hostId: string, autoConnect = true): CodexSshConnection => ({
  hostId,
  displayName: hostId,
  source: "codex-managed",
  sshHost: hostId,
  sshAlias: null,
  sshPort: 22,
  identity: null,
  autoConnect,
});
const settle = () => vi.advanceTimersByTimeAsync(0);
function setup() {
  vi.useFakeTimers();
  vi.stubGlobal("HTMLElement", Element);
  ui.actions.clear();
  ui.rows.clear();
  ui.confirmRestart = undefined;
  const document = new DocumentFixture();
  const content = document.createElement();
  const controller = new AbortController();
  const calls: string[] = [];
  const connectSignals: (AbortSignal | undefined)[] = [];
  const control: RemoteConnectionsControl = {
    ssh: {
      list: vi.fn(async () => [connection("host")]),
      state: vi.fn<(host: string) => Promise<{ state: string; error: string | null }>>(
        async () => ({ state: "connected", error: null }),
      ),
      connect: vi.fn(async (_hostId, enabled, signal) => {
        calls.push(`connect:${enabled}`);
        connectSignals.push(signal);
      }),
      save: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    },
    runtime: vi.fn(async (_hostId: string) => status()),
    setup: vi.fn(
      async (_connection: CodexSshConnection, action: RemoteSshSetupParams["action"]) => {
        calls.push(`setup:${action}`);
        return { state: "installed" as const };
      },
    ),
    update: vi.fn(async () => status()),
  };
  const mount = () =>
    createRemoteConnectionsPage(rendererSettingsMessages("zh-CN"), () => control).mount({
      content: content as unknown as HTMLElement,
      signal: controller.signal,
      runLatest: vi.fn(),
    });
  const visible = (shown: boolean) => {
    document.visibilityState = shown ? "visible" : "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const refresh = () => {
    const walk = (element: Element): Element[] => [
      element,
      ...element.children.flatMap((child) => (child instanceof Element ? walk(child) : [])),
    ];
    walk(content)
      .find((element) => element.title === "刷新")
      ?.dispatchEvent(new Event("click"));
  };
  return { control, calls, connectSignals, document, controller, content, mount, visible, refresh };
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("pauses hidden remote queries, refreshes on visibility recovery and cleans up on leave", async () => {
  const b = setup();
  const dispose = b.mount();
  await settle();
  await vi.advanceTimersByTimeAsync(29_999);
  expect(b.control.ssh.list).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(b.control.ssh.list).toHaveBeenCalledTimes(2);
  b.visible(false);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(b.control.ssh.list).toHaveBeenCalledTimes(2);
  b.visible(true);
  b.visible(true);
  await settle();
  expect(b.control.ssh.list).toHaveBeenCalledTimes(3);
  b.refresh();
  await settle();
  expect(b.control.ssh.list).toHaveBeenCalledTimes(4);
  dispose?.();
  b.visible(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(b.control.ssh.list).toHaveBeenCalledTimes(4);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps fast checks during remote updates and failures, then returns to the stable interval", async () => {
  const b = setup();
  b.control.runtime.mockImplementation(async (host) =>
    host === "local"
      ? status()
      : {
          ...status(),
          update: { phase: "installing", targetVersion: "0.13.3", error: null },
        },
  );
  const dispose = b.mount();
  await settle();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(b.control.ssh.list).toHaveBeenCalledTimes(2);
  b.control.runtime.mockResolvedValue(status());
  await vi.advanceTimersByTimeAsync(5_000);
  expect(b.control.ssh.list).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(b.control.ssh.list).toHaveBeenCalledTimes(3);
  b.control.ssh.list.mockRejectedValueOnce(new Error("list unavailable"));
  await vi.advanceTimersByTimeAsync(1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(b.control.ssh.list).toHaveBeenCalledTimes(5);
  dispose?.();
});

it("merges visibility queries, keeps actions responsive with one slow Host and ignores late results after abort", async () => {
  const b = setup();
  b.control.ssh.list.mockResolvedValue([connection("host"), connection("slow")]);
  const releases: Array<(value: RuntimeStatus) => void> = [];
  b.control.runtime.mockImplementation(async (host) =>
    host === "slow"
      ? new Promise<RuntimeStatus>((done) => {
          releases.push(done);
        })
      : status(),
  );
  b.mount();
  await settle();
  expect(ui.rows.get("host")?.remote?.runningVersion).toBe("0.13.2");
  b.visible(false);
  b.visible(true);
  await settle();
  expect(b.control.ssh.list).toHaveBeenCalledOnce();
  ui.actions.get("host")?.("toggle");
  await settle();
  expect(b.control.ssh.connect).toHaveBeenCalledOnce();
  expect(ui.rows.get("host")?.pending).toBeNull();
  const content = JSON.stringify(b.content.children, (key, value) =>
    key === "parent" || key === "ownerDocument" ? undefined : value,
  );
  b.controller.abort();
  for (const release of releases) release(status());
  await settle();
  expect(
    JSON.stringify(b.content.children, (key, value) =>
      key === "parent" || key === "ownerDocument" ? undefined : value,
    ),
  ).toBe(content);
  b.visible(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(b.control.ssh.list).toHaveBeenCalledTimes(2);
});

it("polls other hosts during an operation and confirms the acted host immediately afterwards", async () => {
  const b = setup();
  const dispose = b.mount();
  await settle();
  let release = () => {};
  b.control.setup.mockImplementationOnce(async () => {
    await new Promise<void>((done) => {
      release = done;
    });
    return { state: "installed" };
  });
  ui.actions.get("host")?.("repair");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(b.control.ssh.list).toHaveBeenCalledTimes(2);
  expect(b.control.ssh.state).toHaveBeenCalledTimes(1);
  release();
  await settle();
  expect(b.control.ssh.state).toHaveBeenCalledTimes(2);
  expect(ui.rows.get("host")?.pending).toBeNull();
  expect(b.control.setup).toHaveBeenCalledOnce();
  dispose?.();
});

it.each([true, false])(
  "restarts through SSH and restores the desired connection state (%s)",
  async (autoConnect) => {
    const b = setup();
    b.control.ssh.list.mockResolvedValue([connection("host", autoConnect)]);
    const dispose = b.mount();
    await settle();
    b.calls.length = 0;
    b.control.ssh.connect.mockClear();
    b.control.setup.mockClear();

    ui.actions.get("host")?.("restart");
    const confirm = ui.confirmRestart;
    if (!confirm) throw new Error("Restart confirmation was not shown");
    await confirm();

    expect(b.calls).toEqual(["connect:false", "setup:restart", `connect:${autoConnect}`]);
    expect(b.connectSignals).toEqual([b.controller.signal, undefined]);
    expect(b.control.setup).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: "host" }),
      "restart",
    );
    expect(b.control.update).not.toHaveBeenCalled();
    dispose?.();
  },
);

it("restores the connection preference from the latest row when confirmation is submitted", async () => {
  const b = setup();
  const dispose = b.mount();
  await settle();
  b.calls.length = 0;
  b.connectSignals.length = 0;
  b.control.ssh.connect.mockClear();
  b.control.setup.mockClear();

  ui.actions.get("host")?.("restart");
  const confirm = ui.confirmRestart;
  if (!confirm) throw new Error("Restart confirmation was not shown");

  b.control.ssh.list.mockResolvedValue([connection("host", false)]);
  b.refresh();
  await settle();
  expect(ui.rows.get("host")?.connection.autoConnect).toBe(false);

  await confirm();

  expect(b.calls).toEqual(["connect:false", "setup:restart", "connect:false"]);
  expect(b.control.setup).toHaveBeenCalledWith(
    expect.objectContaining({ hostId: "host", autoConnect: true }),
    "restart",
  );
  dispose?.();
});

it("rejects a stale restart confirmation after the SSH target changes", async () => {
  const b = setup();
  const dispose = b.mount();
  await settle();
  b.calls.length = 0;
  b.control.ssh.connect.mockClear();
  b.control.setup.mockClear();

  ui.actions.get("host")?.("restart");
  const confirm = ui.confirmRestart;
  if (!confirm) throw new Error("Restart confirmation was not shown");

  b.control.ssh.list.mockResolvedValue([
    { ...connection("host", false), sshHost: "user@replacement.example" },
  ]);
  b.refresh();
  await settle();
  expect(ui.rows.get("host")?.connection.sshHost).toBe("user@replacement.example");

  await expect(confirm()).rejects.toThrow("SSH 连接已更改");
  expect(b.calls).toEqual([]);
  expect(b.control.setup).not.toHaveBeenCalled();
  dispose?.();
});

it("waits for the auto-connect disable acknowledgement before restarting", async () => {
  const b = setup();
  const dispose = b.mount();
  await settle();
  b.calls.length = 0;
  b.connectSignals.length = 0;
  b.control.ssh.connect.mockClear();
  b.control.setup.mockClear();
  let acknowledgeDisable = () => {};
  b.control.ssh.connect.mockImplementationOnce(async (_hostId, enabled, signal) => {
    b.calls.push(`connect:${enabled}`);
    b.connectSignals.push(signal);
    await new Promise<void>((resolve) => {
      acknowledgeDisable = resolve;
    });
  });

  ui.actions.get("host")?.("restart");
  const confirm = ui.confirmRestart;
  if (!confirm) throw new Error("Restart confirmation was not shown");
  const restart = confirm();
  await settle();
  expect(b.calls).toEqual(["connect:false"]);
  expect(b.control.setup).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3_001);
  expect(b.control.setup).not.toHaveBeenCalled();

  acknowledgeDisable();
  await restart;
  expect(b.calls).toEqual(["connect:false", "setup:restart", "connect:true"]);
  expect(b.connectSignals).toEqual([b.controller.signal, undefined]);
  dispose?.();
});

it("restores the connection state and reports an SSH restart failure", async () => {
  const b = setup();
  const dispose = b.mount();
  await settle();
  b.calls.length = 0;
  b.control.ssh.connect.mockClear();
  b.control.setup.mockClear();
  b.control.runtime.mockImplementation(async (hostId: string) => {
    if (hostId === "local") return status();
    throw new Error("Remote runtime unavailable");
  });
  b.control.setup.mockImplementationOnce(async (_connection, action) => {
    b.calls.push(`setup:${action}`);
    throw new Error("SSH restart failed");
  });

  ui.actions.get("host")?.("restart");
  const confirm = ui.confirmRestart;
  if (!confirm) throw new Error("Restart confirmation was not shown");
  await expect(confirm()).rejects.toThrow("SSH restart failed");
  await settle();

  expect(b.calls.slice(0, 3)).toEqual(["connect:false", "setup:restart", "connect:true"]);
  expect(ui.rows.get("host")?.remote).toBeNull();
  expect(ui.rows.get("host")?.pending).toBeNull();
  ui.confirmRestart = undefined;
  ui.actions.get("host")?.("restart");
  expect(ui.confirmRestart).toBeDefined();
  dispose?.();
});

it("restores auto-connect without the page signal after the page is aborted", async () => {
  const b = setup();
  const dispose = b.mount();
  await settle();
  b.calls.length = 0;
  b.connectSignals.length = 0;
  b.control.ssh.connect.mockClear();
  b.control.setup.mockClear();
  let finishRestart = () => {};
  b.control.setup.mockImplementationOnce(async (_connection, action) => {
    b.calls.push(`setup:${action}`);
    await new Promise<void>((resolve) => {
      finishRestart = resolve;
    });
    return { state: "installed" };
  });

  ui.actions.get("host")?.("restart");
  const confirm = ui.confirmRestart;
  if (!confirm) throw new Error("Restart confirmation was not shown");
  const restart = confirm();
  await settle();
  expect(b.calls).toEqual(["connect:false", "setup:restart"]);

  b.controller.abort();
  finishRestart();
  await restart;

  expect(b.calls).toEqual(["connect:false", "setup:restart", "connect:true"]);
  expect(b.connectSignals).toEqual([b.controller.signal, undefined]);
  dispose?.();
});

it("performs a fresh manual inspection after an in-flight check finishes", async () => {
  const b = setup();
  b.control.runtime.mockImplementation(async (host) => {
    if (host !== "local") throw new Error("runtime unavailable");
    return status();
  });
  let release = () => {};
  b.control.setup.mockImplementationOnce(async () => {
    await new Promise<void>((done) => {
      release = done;
    });
    return { state: "installed" };
  });
  const dispose = b.mount();
  await settle();
  expect(b.control.setup).toHaveBeenCalledOnce();
  b.refresh();
  await settle();
  expect(b.control.ssh.list).toHaveBeenCalledOnce();
  release();
  await settle();
  expect(b.control.ssh.list).toHaveBeenCalledTimes(2);
  expect(b.control.setup).toHaveBeenCalledTimes(2);
  dispose?.();
});
