import { expect, it } from "vitest";
import type { DesktopProjectChange } from "@codexhost/shared-contracts";
import { applyDesktopProjectChange, type ProjectServices } from "../src/desktop-project-sync.js";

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
      async updatePersistedAtom(key, value) {
        atoms[key] = value;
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
      async setPinnedProjects(ids) {
        layout.pins = ids;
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
      async setProjectOrder(ids) {
        layout.order = ids;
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
it("registers once via Desktop confirmation and preserves unrelated sidebar entries on edits", async () => {
  const { api, projects, layout, orderKey, pinsKey, atoms } = fixture();
  expect(await applyDesktopProjectChange(api, task)).toBe("applied");
  expect(await applyDesktopProjectChange(api, task)).toBe("applied");
  expect(layout).toEqual({ order: ["remote", "web", "other"], pins: ["web", "other"] });
  expect(atoms[pinsKey]).toEqual([
    "codex:project:web",
    "codex:thread:local:t",
    "codex:project:other",
  ]);
  expect(atoms[orderKey]).toEqual([
    "chatgpt:project:x",
    "codex:project:web",
    "codex:project:other",
  ]);
  const existing = {
    ...task,
    register: undefined,
    previousName: "Studio",
    name: "New",
    before: null,
    pinned: false,
  };
  expect(await applyDesktopProjectChange(api, existing)).toBe("applied");
  expect(layout).toEqual({ order: ["remote", "other", "web"], pins: ["other"] });
  expect(projects.web?.name).toBe("New");
  expect(await applyDesktopProjectChange(api, { ...existing, remove: true })).toBe("applied");
  expect(projects.web).toBeUndefined();
  expect(atoms[orderKey]).toEqual(["chatgpt:project:x", "codex:project:other"]);
  expect(atoms[pinsKey]).toEqual(["codex:thread:local:t", "codex:project:other"]);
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
