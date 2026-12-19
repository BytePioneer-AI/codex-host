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
  };
  projectCatalog: { readLocalProjects(): Promise<Record<string, LocalProject> | undefined> };
  projects: {
    upsertLocal(
      input: { projectId: string; name: string; sources: string[] },
      reason: "sync",
    ): Promise<boolean>;
    renameLocal(input: { projectId: string; name: string }): Promise<void>;
    removeLocal(id: string): Promise<unknown>;
  };
  projectPresentation: {
    readOrder(): Promise<string[] | undefined>;
    readPinnedProjects(): Promise<string[] | undefined>;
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
    api.projectCatalog?.readLocalProjects,
    api.projects?.upsertLocal,
    api.projects?.renameLocal,
    api.projects?.removeLocal,
    api.projectPresentation?.readOrder,
    api.projectPresentation?.readPinnedProjects,
  ].every((fn) => typeof fn === "function");
}
function field(value: unknown, key: string) {
  return value && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}
function strings(value: unknown): string[] {
  if (value == null) throw new Error("Desktop presentation unavailable");
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string"))
    throw new Error("Unsupported Desktop project order");
  return value;
}
const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((item, i) => item === b[i]);
/** Only touch the target item. Unified lists can also contain Threads and ChatGPT projects. */
export async function applyDesktopProjectChange(
  api: ProjectServices,
  change: DesktopProjectChange,
  isCurrent: () => Promise<boolean>,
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
  if (!remove && !(await isCurrent())) return "stale";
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
  if (row && !valid(row)) return "stale";
  if (row && (mapped ?? id) !== nativeId)
    return mapped === undefined && register ? "deferred" : "stale";
  if (remove) {
    if (row) await projects.removeLocal(id);
    if ((await catalog.readLocalProjects())?.[id]) throw new Error("Desktop removal not confirmed");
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
    // Folder confirmation can outlive a Web deletion or a shared Host restart.
    if (!(await isCurrent())) {
      await checkOwner();
      if (row && valid(row)) {
        await projects.removeLocal(id);
        if ((await catalog.readLocalProjects())?.[id])
          throw new Error("Cancelled registration cleanup not confirmed");
      }
      return "stale";
    }
    if (!row || !valid(row) || (await mapping()) !== nativeId)
      throw new Error("Desktop registration not confirmed");
  }
  if (name && row.name !== name) {
    // A conflicting Desktop name must not discard an independently deliverable layout intent.
    if (row.name !== change.previousName) return "deferred";
    if (!(await isCurrent())) return "stale";
    await projects.renameLocal({ projectId: id, name });
    if ((await catalog.readLocalProjects())?.[id]?.name !== name)
      throw new Error("Desktop rename not confirmed");
  }
  // These Desktop APIs accept full replacement arrays, without a revision or a per-item
  // operation. A read/modify/write would erase concurrent Desktop edits. Keep the intent
  // queued until the existing layout already agrees; never synthesize [] for unknown data.
  if (before !== undefined) {
    const order = strings(await presentation.readOrder());
    const index = order.indexOf(id);
    if (index < 0 || (before === null ? index !== order.length - 1 : order[index + 1] !== before))
      return "deferred";
  }
  if (
    pinned !== undefined &&
    strings(await presentation.readPinnedProjects()).includes(id) !== pinned
  )
    return "deferred";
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
      if (!client?.syncDesktopProject || !client.validateDesktopProject) return;
      const task = await client.syncDesktopProject(receipt);
      if (current !== generation) return;
      receipt = undefined;
      if (!task) return;
      receipt = { token: task.token, outcome: "deferred" };
      services ??= await loadCodexNativeServices(window, isRegistry);
      if (!services || current !== generation) return;
      const outcome = await applyDesktopProjectChange(services, task, () =>
        client.validateDesktopProject!(task.token),
      );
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
