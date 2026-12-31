import { statSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";

const creationKey = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const record = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const text = (x) => typeof x === "string" && x.trim().length > 0;
const strings = (x) => Array.isArray(x) && x.every(text);
function pathKey(path) {
  if (process.platform !== "win32") return normalize(path).replace(/\/+$/u, "") || "/";
  return normalize(path)
    .replace(/^\\\\\?\\UNC\\/iu, "\\\\")
    .replace(/^\\\\\?\\(?=[a-z]:\\)/iu, "")
    .replace(/\\+$/u, "")
    .toLowerCase();
}

function localFolder(path) {
  if (!isAbsolute(path) || path !== path.trim()) return false;
  if (process.platform === "win32" && !/^[a-z]:\\/u.test(pathKey(path))) return false;
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

export function requireState(ok) {
  if (!ok) throw new Error("Unsupported or ambiguous Desktop state. No changes applied.");
}

export function planSync(home, state, catalog) {
  const { projects, order, sidebar, mappings, assignments, projectless, hosts, migration } = state;
  const scope = "local:" + home;
  const aliases = mappings?.[scope];
  const progress = migration?.[scope];
  requireState(
    record(projects) &&
      strings(order) &&
      strings(sidebar) &&
      record(aliases) &&
      record(assignments) &&
      strings(projectless) &&
      record(hosts) &&
      progress?.version === 1 &&
      progress.projectsMigrated === true &&
      strings(progress.pendingThreadAssignmentIds ?? []),
  );
  const skip = new Set([...projectless, ...(progress.pendingThreadAssignmentIds ?? [])]);
  const localRoots = new Set();
  const reserved = new Set([...order, ...Object.keys(aliases)]);
  for (const [key, row] of Object.entries(projects)) {
    requireState(row?.id === key && strings(row.rootPaths));
    for (const path of row.rootPaths) localRoots.add(pathKey(path));
    reserved.add(key);
  }
  for (const row of Object.values(assignments)) {
    requireState(text(row?.projectId));
    reserved.add(row.projectId);
  }
  for (const item of sidebar) {
    if (item.startsWith("codex:project:")) reserved.add(item.slice("codex:project:".length));
  }

  // 先统计所有目录和别名，包括不参与修复的项目，避免抢占有歧义的根目录。
  const roots = new Map();
  const ids = new Set();
  const byNative = new Map();
  for (const [key, id] of Object.entries(aliases)) {
    requireState(text(id));
    byNative.set(id, byNative.has(id) ? null : key);
  }
  for (const row of catalog) {
    requireState(text(row.id) && !ids.has(row.id) && strings(row.roots) && strings(row.keys));
    ids.add(row.id);
    for (const path of row.roots) {
      const key = pathKey(path);
      roots.set(key, (roots.get(key) ?? 0) + 1);
    }
  }

  const changes = [];
  let skippedThreads = 0;
  let skippedProjects = 0;
  for (const row of catalog) {
    const { id, name, metadata, createdAt, updatedAt } = row;
    const [path] = row.roots;
    const [key] = row.keys;
    const known = byNative.get(id);
    const local = known && Object.hasOwn(projects, known) ? projects[known] : undefined;
    if (
      !text(name) ||
      !record(metadata) ||
      Object.keys(metadata).length ||
      row.roots.length !== 1 ||
      roots.get(pathKey(path)) !== 1 ||
      row.keys.length !== 1 ||
      !Number.isSafeInteger(createdAt) ||
      !Number.isSafeInteger(updatedAt) ||
      createdAt <= 0 ||
      updatedAt < createdAt ||
      (known !== undefined
        ? !local ||
          known !== key ||
          local.chatGptBacking ||
          local.chatGptBackingCreation ||
          local.retiredChatGptBacking ||
          local.rootPaths.length !== 1 ||
          pathKey(local.rootPaths[0]) !== pathKey(path)
        : !creationKey.test(key) ||
          reserved.has(key) ||
          reserved.has(id) ||
          localRoots.has(pathKey(path)) ||
          ids.has(key)) ||
      !localFolder(path)
    ) {
      skippedProjects++;
      continue;
    }
    if (!local) {
      projects[key] = { id: key, name, rootPaths: [path], createdAt, updatedAt };
      aliases[key] = id;
      order.push(key);
      sidebar.push("codex:project:" + key);
      reserved.add(key);
    }
    let count = 0;
    for (const thread of row.threads) {
      requireState(text(thread) && !Object.hasOwn(Object.prototype, thread));
      const prior = assignments[thread];
      if (prior?.projectKind === "local" && prior.projectId === key) continue;
      if (
        skip.has(thread) ||
        Object.hasOwn(assignments, thread) ||
        (Object.hasOwn(hosts, thread) && hosts[thread] !== "local")
      ) {
        skippedThreads++;
        continue;
      }
      assignments[thread] = { projectKind: "local", projectId: key };
      count++;
    }
    if (!local || count) changes.push({ name, register: !local, threads: count });
  }
  return { changes, skippedProjects, skippedThreads };
}
