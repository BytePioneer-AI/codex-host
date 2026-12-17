import { expect, it } from "vitest";
import type { DesktopProjectChange } from "@codexhost/shared-contracts";
import {
  applyDesktopProjectChange as apply,
  type ProjectServices,
} from "../src/desktop-project-sync.js";

const applyDesktopProjectChange = (api: ProjectServices, change: DesktopProjectChange) =>
  apply(api, change, async () => true);

const task: DesktopProjectChange = {
  token: "00000000-0000-4000-8000-000000000001",
  home: "/demo",
  owner: "current",
  nativeId: "native",
  localId: "web",
  roots: ["/demo/studio"],
  register: true,
  name: "Studio",
  before: "other",
  pinned: true,
};
function fixture(accept = true) {
  const projects: Record<string, { id: string; name: string; rootPaths: string[] }> = {
    other: { id: "other", name: "Atlas", rootPaths: ["/atlas"] },
  };
  const mapping: Record<string, string> = {};
  const orderKey = "unified-sidebar-project-order-v1";
  const pinsKey = "unified-sidebar-pinned-order-v1";
  const atoms: Record<string, string[]> = {
    [orderKey]: ["chatgpt:project:x", "codex:project:other"],
    [pinsKey]: ["codex:thread:local:t", "codex:project:other"],
  };
  const state: Record<string, unknown> = {
    "electron-renderer-content-owner": "current",
    "app-server-project-id-by-legacy-project-id-by-host": { "local:/demo": mapping },
    "electron-persisted-atom-state": atoms,
  };
  const layout = { order: ["remote", "other"], pins: ["other"] };
  const api: ProjectServices = {
    executionPaths: {
      async readCodexHome() {
        return "/demo";
      },
    },
    applicationState: {
      async read(key) {
        return { value: state[key] };
      },
    },
    projectCatalog: {
      async readLocalProjects() {
        return structuredClone(projects);
      },
    },
    projectPresentation: {
      async readOrder() {
        return layout.order;
      },
      async readPinnedProjects() {
        return layout.pins;
      },
    },
    projects: {
      async upsertLocal({ projectId: id, name, sources }, reason) {
        expect(reason).toBe("sync");
        if (!accept) return false;
        if (projects[id]) throw new Error("duplicate registration");
        mapping[id] = "native";
        projects[id] = { id, name, rootPaths: sources };
        return true;
      },
      async renameLocal({ projectId, name }) {
        projects[projectId]!.name = name;
      },
      async removeLocal(id) {
        delete projects[id];
        layout.order = layout.order.filter((x) => x !== id);
        layout.pins = layout.pins.filter((x) => x !== id);
      },
    },
  };
  return { api, projects, layout, orderKey, pinsKey, atoms, state };
}
it("registers and renames a project while retaining unrelated layout entries", async () => {
  const { api, projects, layout, atoms } = fixture();
  const before = structuredClone({ layout, atoms });
  const { before: _before, pinned: _pinned, ...registration } = task;
  expect(await applyDesktopProjectChange(api, registration)).toBe("applied");
  expect(await applyDesktopProjectChange(api, registration)).toBe("applied");
  expect(projects.web?.name).toBe("Studio");
  const existing = { ...registration, previousName: "Studio", name: "New" };
  expect(await applyDesktopProjectChange(api, existing)).toBe("applied");
  expect(projects.web?.name).toBe("New");
  expect({ layout, atoms }).toEqual(before);
  expect(await applyDesktopProjectChange(api, { ...existing, remove: true })).toBe("applied");
  expect(projects.web).toBeUndefined();
  expect({ layout, atoms }).toEqual(before);
});
it("leaves the Desktop alone on permission refusal, conflicting identity or an owner switch", async () => {
  const { api, projects, layout, state } = fixture(false);
  expect(await applyDesktopProjectChange(api, task)).toBe("declined");
  expect(projects.web).toBeUndefined();
  expect(await applyDesktopProjectChange(api, { ...task, localId: "other", remove: true })).toBe(
    "stale",
  );
  state["electron-renderer-content-owner"] = "another";
  await expect(applyDesktopProjectChange(api, task)).rejects.toThrow(/owner/);
  expect(layout).toEqual({ order: ["remote", "other"], pins: ["other"] });
});

it("defers list writes when Desktop only exposes replacement setters", async () => {
  const { api, layout, atoms } = fixture();
  const before = structuredClone({ layout, atoms });
  expect(await applyDesktopProjectChange(api, task)).toBe("deferred");
  expect({ layout, atoms }).toEqual(before);
});

it("defers an unknown presentation snapshot without replacing it by a singleton", async () => {
  const { api, layout, atoms } = fixture();
  const before = structuredClone({ layout, atoms });
  api.projectPresentation.readPinnedProjects = async () => undefined;
  api.projectPresentation.readOrder = async () => undefined;
  await expect(applyDesktopProjectChange(api, task)).rejects.toThrow(/unavailable/);
  expect({ layout, atoms }).toEqual(before);
});

it("cleans up a registration cancelled while the folder confirmation was open", async () => {
  const { api, projects, layout, atoms } = fixture();
  const before = structuredClone({ layout, atoms });
  let current = true;
  const upsert = api.projects.upsertLocal;
  api.projects.upsertLocal = async (...args) => {
    const result = await upsert(...args);
    current = false;
    return result;
  };
  expect(await apply(api, task, async () => current)).toBe("stale");
  expect(projects.web).toBeUndefined();
  expect({ layout, atoms }).toEqual(before);
});

it("waits for the registration mapping without repeating a confirmed upsert", async () => {
  const { api, projects, state } = fixture();
  const upsert = api.projects.upsertLocal;
  api.projects.upsertLocal = async (...args) => {
    const result = await upsert(...args);
    state["app-server-project-id-by-legacy-project-id-by-host"] = {};
    return result;
  };
  await expect(applyDesktopProjectChange(api, task)).rejects.toThrow(/registration/);
  expect(projects.web?.name).toBe("Studio");
  expect(await applyDesktopProjectChange(api, task)).toBe("deferred");
});
