/** Validated current-layout snapshots; undo history belongs to the live window. */
import { scopeRelayV2StorageKey } from "@deepseek-ai/dsh-client-store";
import {
  clampFloatRect,
  EMPTY_HISTORY,
  type LayoutState,
} from "@deepseek-ai/dsh-client-ui-dockkit";
import type { SurfaceState } from "./stores.ts";

/** Persistence namespace shared by scoped stores and startup discovery. */
export const sidebarPersistence = "dsh.sidebar-right.v1";

/** Return the active persistence prefix, scoped by Relay v2 `hostId` when connected via Relay v2. */
export function sidebarPersistencePrefix(): string {
  return scopeRelayV2StorageKey(sidebarPersistence);
}

const PANE_ID = /^(?:pane|float)[1-9][0-9]*$/u;
const SPLIT_ID = /^split[1-9][0-9]*$/u;
const TAB_ID = /^tab[1-9][0-9]*$/u;

interface ParsedRectangle {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

type ParsedNode =
  | {
      readonly kind: "pane";
      readonly id: string;
      readonly host: "dock" | "float";
      readonly tabs: string[];
      readonly activeTabId?: string;
      readonly rect?: ParsedRectangle;
    }
  | {
      readonly kind: "split";
      readonly id: string;
      readonly axis: "row" | "column";
      readonly children: string[];
      readonly sizes: number[];
    };

interface ParsedTab {
  readonly id: string;
  readonly kind: string;
  readonly contentId: string;
  readonly title: string;
}

interface ParsedLayout {
  readonly nodes: Record<string, ParsedNode>;
  readonly tabs: Record<string, ParsedTab>;
  readonly rootId: string;
  readonly floats: string[];
  readonly activePaneId: string;
  readonly expanded: boolean;
  readonly mode: "push" | "fullscreen";
}

interface ParsedSurface {
  readonly layout: ParsedLayout;
  readonly minted: number;
}

function rejectLayout(message = "Invalid saved sidebar layout"): never {
  throw new Error(message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPaneId(value: unknown): value is string {
  return typeof value === "string" && PANE_ID.test(value);
}

function isSplitId(value: unknown): value is string {
  return typeof value === "string" && SPLIT_ID.test(value);
}

function isTabId(value: unknown): value is string {
  return typeof value === "string" && TAB_ID.test(value);
}

function isNodeId(value: unknown): value is string {
  return isPaneId(value) || isSplitId(value);
}

function parseRectangle(value: unknown): ParsedRectangle {
  if (!isPlainObject(value)) rejectLayout();
  const { x, y, width, height } = value;
  if (
    !isFiniteNumber(x) ||
    !isFiniteNumber(y) ||
    !isPositiveNumber(width) ||
    !isPositiveNumber(height)
  ) {
    rejectLayout();
  }
  return { x, y, width, height };
}

function parseNode(value: unknown): ParsedNode {
  if (!isPlainObject(value)) rejectLayout();
  if (value.kind === "pane") {
    const { id, host, tabs, activeTabId, rect } = value;
    if (
      !isPaneId(id) ||
      (host !== "dock" && host !== "float") ||
      !Array.isArray(tabs) ||
      !tabs.every(isTabId) ||
      (activeTabId !== undefined && !isTabId(activeTabId))
    ) {
      rejectLayout();
    }
    const parsedRect = rect === undefined ? undefined : parseRectangle(rect);
    return {
      kind: "pane",
      id,
      host,
      tabs: [...tabs],
      ...(activeTabId === undefined ? {} : { activeTabId }),
      ...(parsedRect === undefined ? {} : { rect: parsedRect }),
    };
  }
  if (value.kind === "split") {
    const { id, axis, children, sizes } = value;
    if (
      !isSplitId(id) ||
      (axis !== "row" && axis !== "column") ||
      !Array.isArray(children) ||
      children.length < 2 ||
      !children.every(isNodeId) ||
      !Array.isArray(sizes) ||
      sizes.length < 2 ||
      !sizes.every(isPositiveNumber)
    ) {
      rejectLayout();
    }
    return {
      kind: "split",
      id,
      axis,
      children: [...children],
      sizes: [...sizes],
    };
  }
  rejectLayout();
}

function parseTab(value: unknown): ParsedTab {
  if (!isPlainObject(value)) rejectLayout();
  const { id, kind, contentId, title } = value;
  if (
    !isTabId(id) ||
    typeof kind !== "string" ||
    kind.length < 1 ||
    typeof contentId !== "string" ||
    contentId.length < 1 ||
    typeof title !== "string"
  ) {
    rejectLayout();
  }
  return { id, kind, contentId, title };
}

function parseLayout(value: unknown): ParsedLayout {
  if (!isPlainObject(value)) rejectLayout();
  const { nodes: rawNodes, tabs: rawTabs, rootId, floats, activePaneId, expanded, mode } = value;
  if (
    !isPlainObject(rawNodes) ||
    !isPlainObject(rawTabs) ||
    !isNodeId(rootId) ||
    !Array.isArray(floats) ||
    !floats.every(isPaneId) ||
    !isPaneId(activePaneId) ||
    typeof expanded !== "boolean" ||
    (mode !== "push" && mode !== "fullscreen")
  ) {
    rejectLayout();
  }

  const nodes: Record<string, ParsedNode> = {};
  for (const [key, entry] of Object.entries(rawNodes)) {
    if (!isNodeId(key)) rejectLayout();
    nodes[key] = parseNode(entry);
  }

  const tabs: Record<string, ParsedTab> = {};
  for (const [key, entry] of Object.entries(rawTabs)) {
    if (!isTabId(key)) rejectLayout();
    tabs[key] = parseTab(entry);
  }

  return {
    nodes,
    tabs,
    rootId,
    floats: [...floats],
    activePaneId,
    expanded,
    mode,
  };
}

function parseSurface(value: unknown): ParsedSurface {
  if (!isPlainObject(value)) rejectLayout();
  if (!isNonNegativeInt(value.minted)) rejectLayout();
  return {
    layout: parseLayout(value.layout),
    minted: value.minted,
  };
}

function parseEnvelope(value: unknown): { readonly bySession: Record<string, unknown> } {
  if (!isPlainObject(value) || !isPlainObject(value.bySession)) rejectLayout();
  return { bySession: value.bySession };
}

function validateReferences(value: ParsedSurface): void {
  const { layout, minted } = value;
  const reject: () => never = () => {
    throw new Error("Invalid saved sidebar layout references");
  };
  const visited = new Set<string>();
  const usedTabs = new Set<string>();
  const pending = [
    { id: layout.rootId, host: "dock" },
    ...layout.floats.map((id) => ({ id, host: "float" })),
  ];
  for (const [id, entry] of [...Object.entries(layout.nodes), ...Object.entries(layout.tabs)]) {
    if (entry.id !== id || Number(id.replace(/^[a-z]+/u, "")) > minted) reject();
  }
  for (const { id, host } of pending) {
    const entry = layout.nodes[id];
    if (visited.has(id) || entry === undefined) reject();
    visited.add(id);
    if (entry.kind === "split") {
      if (
        host !== "dock" ||
        id !== layout.rootId ||
        entry.axis !== "row" ||
        entry.children.length !== 2 ||
        entry.children.length !== entry.sizes.length ||
        Math.abs(entry.sizes.reduce((sum, size) => sum + size, 0) - 1) > 1e-9
      )
        reject();
      pending.push(...entry.children.map((id) => ({ id, host })));
    } else {
      if (
        entry.host !== host ||
        (host === "float"
          ? entry.rect === undefined || entry.tabs.length !== 1
          : entry.rect !== undefined)
      )
        reject();
      if (
        entry.tabs.length === 0
          ? entry.activeTabId !== undefined
          : !entry.tabs.includes(entry.activeTabId ?? "")
      )
        reject();
      for (const tab of entry.tabs) {
        if (usedTabs.has(tab) || layout.tabs[tab] === undefined) reject();
        usedTabs.add(tab);
      }
    }
  }
  if (
    visited.size !== Object.keys(layout.nodes).length ||
    usedTabs.size !== Object.keys(layout.tabs).length ||
    layout.nodes[layout.activePaneId]?.kind !== "pane"
  )
    reject();
}

function clampSavedFloats(layout: LayoutState): LayoutState {
  if (layout.floats.length === 0 || typeof window === "undefined") return layout;
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  if (!(viewport.width > 0) || !(viewport.height > 0)) return layout;
  let changed = false;
  const nodes = { ...layout.nodes };
  for (const paneId of layout.floats) {
    const node = nodes[paneId];
    if (node?.kind !== "pane" || node.host !== "float" || node.rect === undefined) continue;
    const clamped = clampFloatRect(node.rect, viewport);
    if (clamped !== node.rect) {
      nodes[paneId] = { ...node, rect: clamped };
      changed = true;
    }
  }
  return changed ? { ...layout, nodes } : layout;
}

/**
 * Restore one validated Session layout with a fresh in-window undo history.
 * @param sessionId - storage scope.
 * @returns the saved surface, or undefined when absent, inaccessible or invalid.
 */
export function readSidebarLayout(sessionId: string): SurfaceState | undefined {
  if (typeof localStorage === "undefined") return undefined;
  let raw: string | null;
  try {
    raw = localStorage.getItem(`${sidebarPersistencePrefix()}.${sessionId}`);
  } catch (_storageUnavailable) {
    return undefined;
  }
  if (raw === null) return undefined;
  try {
    const { bySession } = parseEnvelope(JSON.parse(raw));
    const saved = Object.hasOwn(bySession, sessionId) ? bySession[sessionId] : undefined;
    if (saved === undefined) return undefined;
    const parsed = parseSurface(saved);
    validateReferences(parsed);
    return {
      layout: clampSavedFloats(parsed.layout as unknown as LayoutState),
      minted: parsed.minted,
      history: EMPTY_HISTORY,
    };
  } catch (_invalidLayout) {
    clearSidebarLayout(sessionId);
    return undefined;
  }
}

/**
 * Persist current layout and identity allocation without retaining undo entries.
 * @param sessionId - storage scope.
 * @param surface - current in-memory surface.
 */
export function writeSidebarLayout(sessionId: string, surface: SurfaceState): void {
  if (typeof localStorage === "undefined") return;
  const saved = { bySession: { [sessionId]: { layout: surface.layout, minted: surface.minted } } };
  try {
    localStorage.setItem(`${sidebarPersistencePrefix()}.${sessionId}`, JSON.stringify(saved));
  } catch (error) {
    console.error("Sidebar layout persistence failed:", error);
  }
}

/**
 * Remove only one Session's persisted layout.
 * @param sessionId - storage scope to discard.
 */
export function clearSidebarLayout(sessionId: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(`${sidebarPersistencePrefix()}.${sessionId}`);
  } catch (_storageUnavailable) {
    /* The invalid layout is still excluded from this window. */
  }
}
