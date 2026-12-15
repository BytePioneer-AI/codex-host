import type { DesktopProjectChange, DesktopProjectReceipt } from "@codexhost/shared-contracts";
import { loadCodexNativeServices } from "./codex-native-services.js";
import type { RendererModelClient } from "./renderer-model-client.js";

interface LocalProject {
  id: string;
  name: string;
  rootPaths: string[];
  chatGptBacking?: unknown;
  chatGptBackingCreation?: unknown;
  retiredChatGptBacking?: unknown;
}
export interface ProjectServices {
  executionPaths: { readCodexHome(host: string): Promise<string> };
  applicationState: {
    read(key: string): Promise<{ value: unknown }>;
    updatePersistedAtom(key: string, value: string[]): Promise<void>;
  };
  projectCatalog: { readLocalProjects(): Promise<Record<string, LocalProject> | undefined> };
  projects: {
    upsertLocal(
      input: { projectId: string; name: string; sources: string[] },
      reason: "sync",
    ): Promise<boolean>;
    renameLocal(input: { projectId: string; name: string }): Promise<void>;
    removeLocal(id: string): Promise<unknown>;
    setProjectOrder(ids: string[]): Promise<void>;
  };
  projectPresentation: {
    readOrder(): Promise<string[] | undefined>;
    readPinnedProjects(): Promise<string[] | undefined>;
    setPinnedProjects(ids: string[]): Promise<void>;
  };
}
function isRegistry(value: unknown): value is ProjectServices {
  if (
    !value ||
    typeof value !== "object" ||
    ![
      "executionPaths",
      "applicationState",
      "projectCatalog",
      "projects",
      "projectPresentation",
    ].every((key) => Object.hasOwn(value, key))
  )
    return false;
  const api = value as ProjectServices;
  return [
    api.executionPaths?.readCodexHome,
    api.applicationState?.read,
    api.applicationState?.updatePersistedAtom,
    api.projectCatalog?.readLocalProjects,
    api.projects?.upsertLocal,
    api.projects?.renameLocal,
    api.projects?.removeLocal,
    api.projects?.setProjectOrder,
    api.projectPresentation?.readOrder,
    api.projectPresentation?.readPinnedProjects,
    api.projectPresentation?.setPinnedProjects,
  ].every((fn) => typeof fn === "function");
}
function field(value: unknown, key: string) {
  return value && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}
function strings(value: unknown): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string"))
    throw new Error("Unsupported Desktop project order");
  return value;
}
const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((item, i) => item === b[i]);
function place(list: string[], id: string, before: string | null) {
  const rest = list.filter((v) => v !== id);
  const index = before === null ? -1 : rest.indexOf(before);
  rest.splice(index < 0 ? rest.length : index, 0, id);
  return rest;
}
const orderKey = "unified-sidebar-project-order-v1";
const pinsKey = "unified-sidebar-pinned-order-v1";
const prefix = "codex:project:";

/** Only touch the target item. Unified lists can also contain Threads and ChatGPT projects. */
export async function applyDesktopProjectChange(
  api: ProjectServices,
  change: DesktopProjectChange,
): Promise<DesktopProjectReceipt["outcome"]> {
  const {
    home,
    owner,
    localId: id,
    nativeId,
    roots,
    register,
    remove,
    name,
    pinned,
    before,
  } = change;
  const {
    projects,
    projectCatalog: catalog,
    projectPresentation: presentation,
    applicationState: state,
  } = api;
  const scope = `local:${home}`;
  const read = async (key: string) => (await state.read(key)).value;
  const scoped = async (key: string) => field(await read(key), scope);
  const checkOwner = async () => {
    if (
      (await read("electron-renderer-content-owner")) !== owner ||
      (await api.executionPaths.readCodexHome("local")) !== home
    )
      throw new Error("Desktop project owner changed");
  };
  await checkOwner();
  const mapping = async () =>
    field(await scoped("app-server-project-id-by-legacy-project-id-by-host"), id);
  const mapped = await mapping();
  if ((mapped ?? id) !== nativeId && (!register || mapped !== undefined)) return "stale";
  if (field(await scoped("app-server-pending-project-deletions-by-host"), id)) return "stale";
  const local = await catalog.readLocalProjects();
  if (!local) throw new Error("Desktop catalog unavailable");
  let row = local[id];
  const valid = (project: LocalProject) =>
    project.id === id &&
    !project.chatGptBacking &&
    !project.chatGptBackingCreation &&
    !project.retiredChatGptBacking &&
    same(project.rootPaths, roots);
  if (row && (!valid(row) || (mapped ?? id) !== nativeId)) return "stale";
  const item = prefix + id;
  const sidebar = async (
    key: typeof orderKey | typeof pinsKey,
    edit: (ids: string[]) => string[],
  ) => {
    await checkOwner();
    const value = field(await read("electron-persisted-atom-state"), key);
    if (value === undefined) return;
    const ids = strings(value);
    const next = edit(ids);
    if (!same(next, ids)) {
      await state.updatePersistedAtom(key, next);
      if (!same(strings(field(await read("electron-persisted-atom-state"), key)), next))
        throw new Error("Desktop sidebar write not confirmed");
    }
  };
  if (remove) {
    if (row) await projects.removeLocal(id);
    if ((await catalog.readLocalProjects())?.[id]) throw new Error("Desktop removal not confirmed");
    await sidebar(orderKey, (ids) => ids.filter((x) => x !== item));
    await sidebar(pinsKey, (ids) => ids.filter((x) => x !== item));
    return "applied";
  }
  if (!row) {
    if (
      !register ||
      !name ||
      roots.length !== 1 ||
      mapped !== undefined ||
      Object.values(local).some((p) => p.rootPaths.includes(roots[0]!))
    )
      return "stale";
    // Desktop asks for folder permission. Its local ID doubles as project/create's idempotency key.
    if (!(await projects.upsertLocal({ projectId: id, name, sources: roots }, "sync")))
      return "declined";
    await checkOwner();
    row = (await catalog.readLocalProjects())?.[id];
    if (!row || !valid(row) || (await mapping()) !== nativeId)
      throw new Error("Desktop registration not confirmed");
  }
  if (name && row.name !== name) {
    if (row.name !== change.previousName) return "stale";
    await projects.renameLocal({ projectId: id, name });
    if ((await catalog.readLocalProjects())?.[id]?.name !== name)
      throw new Error("Desktop rename not confirmed");
  }
  if (before !== undefined) {
    const order = strings(await presentation.readOrder());
    const next = place(order, id, before);
    if (!same(order, next)) {
      await projects.setProjectOrder(next);
      if (!same(strings(await presentation.readOrder()), next))
        throw new Error("Desktop order not confirmed");
    }
    await sidebar(orderKey, (ids) => place(ids, item, before === null ? null : prefix + before));
  }
  if (pinned !== undefined) {
    const pins = strings(await presentation.readPinnedProjects());
    const next = pinned ? (pins.includes(id) ? pins : [id, ...pins]) : pins.filter((x) => x !== id);
    if (!same(pins, next)) await presentation.setPinnedProjects(next);
    await sidebar(pinsKey, (ids) =>
      pinned ? (ids.includes(item) ? ids : [item, ...ids]) : ids.filter((x) => x !== item),
    );
    if (strings(await presentation.readPinnedProjects()).includes(id) !== pinned)
      throw new Error("Desktop pin not confirmed");
  }
  return "applied";
}

/** Only the local Desktop adapter can claim work. Discovery is lazy and follows reconnects. */
export function desktopProjectRelay(getClient: () => RendererModelClient | null) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let receipt: DesktopProjectReceipt | undefined;
  let services: ProjectServices | null = null;
  async function poll(current: number) {
    let delay = 5000;
    try {
      const client = getClient();
      if (!client?.syncDesktopProject) return;
      const task = await client.syncDesktopProject(receipt);
      if (current !== generation) return;
      receipt = undefined;
      if (!task) return;
      receipt = { token: task.token, outcome: "deferred" };
      services ??= await loadCodexNativeServices(window, isRegistry);
      if (!services || current !== generation) return;
      const outcome = await applyDesktopProjectChange(services, task);
      receipt = { token: task.token, outcome };
      delay = 0;
    } catch {
      services = null;
      delay = 30_000;
    } finally {
      if (current === generation) timer = setTimeout(() => void poll(current), delay);
    }
  }
  const dispose = () => {
    generation++;
    clearTimeout(timer);
    services = null;
  };
  return {
    dispose,
    reconnect() {
      dispose();
      const current = generation;
      timer = setTimeout(() => void poll(current), 1000);
    },
  };
}
