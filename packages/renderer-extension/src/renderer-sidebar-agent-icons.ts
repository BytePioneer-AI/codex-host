import {
  NATIVE_SCHEDULE_SIDEBAR_ROW_SELECTOR,
  readNativeScheduleSidebarThread,
} from "@codexhost/desktop-control/renderer-bindings";
import {
  THREAD_OWNERSHIP_LIST_MAX_LENGTH,
  hostThreadIdSchema,
  type ThreadOwnership,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";

import type { RendererAgent } from "./agent-selection-state.js";
import type { HarnessPluginDescriptor } from "@codexhost/shared-contracts";
import { createRendererAgentIcon, rendererAgentLabel } from "./renderer-agent-icon.js";
import type { RendererModelClient } from "./renderer-model-client.js";
import { RendererMethodUnavailableError } from "./renderer-request-sender.js";
import {
  SIDEBAR_ROLE_BADGE_ATTRIBUTE,
  createRoleAvatarElement,
  createSidebarRoleBadgeElement,
  restoreSidebarRoleTitleStyle,
  sidebarRoleTooltip,
  syncSidebarRoleBadgeOverlay,
  type SidebarThreadRole,
} from "./renderer-sidebar-role-badge.js";

export { SIDEBAR_ROLE_BADGE_ATTRIBUTE, type SidebarThreadRole };

export const SIDEBAR_THREAD_ROW_ATTRIBUTE = "data-app-action-sidebar-thread-row";
export const SIDEBAR_THREAD_ROW_SELECTOR = `[${SIDEBAR_THREAD_ROW_ATTRIBUTE}]`;
export const SIDEBAR_THREAD_ID_ATTRIBUTE = "data-app-action-sidebar-thread-id";
export const SIDEBAR_THREAD_HOST_ID_ATTRIBUTE = "data-app-action-sidebar-thread-host-id";
export const SIDEBAR_AGENT_ICON_ATTRIBUTE = "data-codexhost-sidebar-agent-icon";
export const SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE = "data-codexhost-sidebar-question-indicator";
export const SIDEBAR_AGENT_ICON_ROW_SELECTOR = `${SIDEBAR_THREAD_ROW_SELECTOR}, ${NATIVE_SCHEDULE_SIDEBAR_ROW_SELECTOR}`;

export interface RendererSidebarContractInspection {
  rowCount: number;
  titleOwnerCount: number;
  resolvedThreadCount: number;
  ambiguousThreadCount: number;
}

const OWNERSHIP_RETRY_DELAYS_MS = [100, 300, 800, 1_500, 3_000] as const;
const SIDEBAR_ROW_FIBER_WALK_DEPTH = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sidebarThreadAttributes(element: HTMLElement): {
  taskKey: string;
  hostId: string;
  rowMarker: string;
} | null {
  const taskKey = element.getAttribute(SIDEBAR_THREAD_ID_ATTRIBUTE);
  const hostId = element.getAttribute(SIDEBAR_THREAD_HOST_ID_ATTRIBUTE);
  const rowMarker = element.getAttribute(SIDEBAR_THREAD_ROW_ATTRIBUTE);
  if (taskKey === null || hostId === null || rowMarker === null) return null;
  return { taskKey, hostId, rowMarker };
}

export function draftIdFromSidebarRowElement(element: HTMLElement): string | null {
  const attributes = sidebarThreadAttributes(element);
  if (!attributes) return null;
  const hostPrefix = `${attributes.hostId}:`;
  const taskKey = attributes.taskKey.startsWith(hostPrefix)
    ? attributes.taskKey.slice(hostPrefix.length)
    : attributes.taskKey;
  return taskKey.startsWith("client-new-thread:") ? taskKey : null;
}

export function threadIdFromSidebarRowElement(element: HTMLElement): string | null {
  const attributes = sidebarThreadAttributes(element);
  if (!attributes) return null;
  const { taskKey, hostId, rowMarker } = attributes;

  const fiberNames = Object.getOwnPropertyNames(element).filter((name) =>
    name.startsWith("__reactFiber$"),
  );
  const fiberName = fiberNames[0];
  if (fiberNames.length !== 1 || !fiberName) return null;
  const firstFiber = Object.getOwnPropertyDescriptor(element, fiberName)?.value;
  if (!isRecord(firstFiber)) return null;

  const candidates = new Set<string>();
  let fiber: Record<string, unknown> | null = firstFiber;
  for (let depth = 0; fiber && depth < SIDEBAR_ROW_FIBER_WALK_DEPTH; depth += 1) {
    const props = fiber.memoizedProps;
    if (isRecord(props) && isRecord(props.dataAttributes)) {
      const dataAttributes = props.dataAttributes;
      const threadId = hostThreadIdSchema.safeParse(props.conversationId);
      if (
        threadId.success &&
        dataAttributes[SIDEBAR_THREAD_ROW_ATTRIBUTE] === rowMarker &&
        dataAttributes[SIDEBAR_THREAD_ID_ATTRIBUTE] === taskKey &&
        dataAttributes[SIDEBAR_THREAD_HOST_ID_ATTRIBUTE] === hostId
      ) {
        candidates.add(threadId.data);
      }
    }
    fiber = isRecord(fiber.return) ? fiber.return : null;
  }
  return candidates.size === 1 ? (candidates.values().next().value ?? null) : null;
}

export function inspectRendererSidebarContract(
  root: ParentNode = document,
): RendererSidebarContractInspection {
  const rows = [...root.querySelectorAll<HTMLElement>(SIDEBAR_THREAD_ROW_SELECTOR)];
  let titleOwnerCount = 0;
  let resolvedThreadCount = 0;
  let ambiguousThreadCount = 0;
  for (const row of rows) {
    const titleTrigger = row.querySelector<HTMLElement>("[data-thread-title-trigger]");
    const title = titleTrigger?.querySelector<HTMLElement>("[data-thread-title]");
    if (titleTrigger && title) titleOwnerCount += 1;
    const attributes = sidebarThreadAttributes(row);
    if (!attributes || attributes.taskKey.startsWith("client-new-thread:")) continue;
    if (threadIdFromSidebarRowElement(row) === null) ambiguousThreadCount += 1;
    else resolvedThreadCount += 1;
  }
  return {
    rowCount: rows.length,
    titleOwnerCount,
    resolvedThreadCount,
    ambiguousThreadCount,
  };
}

export interface SidebarAgentIconRow {
  isConnected(): boolean;
  hostId(): string | null;
  threadId(): string | null;
  draftId(): string | null;
  placeholderPath?(): string | null;
  /** Resolve placement without mutating DOM; returns a commit callback if a write is needed. */
  prepareRender?(
    agent: RendererAgent,
    plugin?: HarnessPluginDescriptor,
    role?: SidebarThreadRole,
  ): (() => void) | null;
  render(agent: RendererAgent, plugin?: HarnessPluginDescriptor, role?: SidebarThreadRole): void;
  clear(): void;
}

export interface SidebarAgentIconDom {
  rows(): readonly SidebarAgentIconRow[];
  /** Report stable row handles for changed subtrees/identities, including removals. */
  observe(onChange: (rows: readonly SidebarAgentIconRow[]) => void): () => void;
  clear(): void;
}

export interface RendererSidebarAgentIcons {
  refresh(): void;
  refreshRoles(): void;
  remoteThreadClosed(hostId: string, threadId: string): void;
  dispose(): void;
}

export function rendererAgentForThreadOwnership(ownership: ThreadOwnership): RendererAgent {
  if (ownership.owner === "codex") return "codex";
  return ownership.harnessId;
}

function sidebarAgentIconAnchor(titleTrigger: HTMLElement, title: HTMLElement): HTMLElement {
  const view = title.ownerDocument.defaultView;
  if (
    titleTrigger.hasAttribute("data-thread-title-trigger") &&
    titleTrigger.parentElement &&
    titleTrigger.contains(
      title.closest("button[data-interactive-row-button], a[data-interactive-row-link]"),
    )
  ) {
    // The button/link has no gap. Use the native leading position in the content row instead.
    const style = view?.getComputedStyle(titleTrigger.parentElement);
    if (style?.display.includes("flex") && !style.flexDirection.startsWith("column")) {
      return titleTrigger;
    }
  }

  // Older and scheduled rows can wrap the title; keep the icon on the title line.
  let anchor = title;
  while (anchor.parentElement && anchor.parentElement !== titleTrigger) {
    const style = view?.getComputedStyle(anchor.parentElement);
    if (style?.display.includes("flex") && !style.flexDirection.startsWith("column")) break;
    anchor = anchor.parentElement;
  }
  return anchor;
}

const selfRemovedSidebarIcons = new WeakSet<Node>();

export class BrowserSidebarAgentIconRow implements SidebarAgentIconRow {
  #scheduledThread: string | null | undefined;
  #paddedTitle: HTMLElement | null = null;
  #badgeResizeObserver: ResizeObserver | null = null;
  #cachedAnchor: {
    titleTrigger: HTMLElement;
    title: HTMLElement;
    titleTriggerParent: HTMLElement | null;
    titleTriggerParentClass: string | undefined;
    titleParent: HTMLElement | null;
    anchor: HTMLElement;
    anchorParent: HTMLElement | null;
  } | null = null;

  constructor(readonly element: HTMLElement) {}

  isConnected(): boolean {
    return this.element.isConnected;
  }

  hostId(): string | null {
    const attributes = sidebarThreadAttributes(this.element);
    this.#scheduledThread = attributes ? undefined : readNativeScheduleSidebarThread(this.element);
    return attributes?.hostId ?? (this.#scheduledThread ? "local" : null);
  }

  threadId(): string | null {
    const threadId = sidebarThreadAttributes(this.element)
      ? threadIdFromSidebarRowElement(this.element)
      : this.#scheduledThread !== undefined
        ? this.#scheduledThread
        : readNativeScheduleSidebarThread(this.element);
    this.#scheduledThread = undefined;
    return threadId;
  }

  placeholderPath(): string | null {
    const title = this.element.getAttribute("data-app-action-sidebar-thread-title");
    return title?.startsWith("/") ? title : null;
  }

  draftId(): string | null {
    return draftIdFromSidebarRowElement(this.element);
  }

  #findTitleParts(): { titleTrigger: HTMLElement; title: HTMLElement } | null {
    const scheduled =
      !this.element.hasAttribute(SIDEBAR_THREAD_ROW_ATTRIBUTE) &&
      this.element.matches(NATIVE_SCHEDULE_SIDEBAR_ROW_SELECTOR);
    const titleTrigger = scheduled
      ? this.element
      : this.element.querySelector<HTMLElement>("[data-thread-title-trigger]");
    const title = scheduled
      ? [...this.element.querySelectorAll<HTMLElement>("[data-thread-title][id]")].find(
          (node) => node.id === this.element.getAttribute("aria-labelledby"),
        )
      : titleTrigger?.querySelector<HTMLElement>("[data-thread-title]");
    return titleTrigger && title ? { titleTrigger, title } : null;
  }

  #commitIcon(
    anchor: HTMLElement,
    titleTrigger: HTMLElement,
    title: HTMLElement,
    agent: RendererAgent,
    presentation: string,
    plugin?: HarnessPluginDescriptor,
    role?: SidebarThreadRole,
  ): void {
    this.clear();

    const ownerDocument = this.element.ownerDocument;
    const leadingSlot = anchor === titleTrigger;
    const slotSize = leadingSlot ? "var(--icon-leading-size, 16px)" : "14px";
    const marker = ownerDocument.createElement("span");
    marker.setAttribute(SIDEBAR_AGENT_ICON_ATTRIBUTE, agent);
    marker.dataset.presentation = presentation;
    marker.setAttribute("role", "img");
    marker.style.display = "inline-flex";
    marker.style.alignItems = "center";
    marker.style.justifyContent = "center";
    marker.style.width = slotSize;
    marker.style.height = slotSize;
    marker.style.flex = "none";
    marker.style.pointerEvents = "none";

    if (role) {
      const label = sidebarRoleTooltip(role, agent, plugin);
      const avatarSize = leadingSlot ? 20 : 18;
      marker.setAttribute("aria-label", label);
      marker.title = label;
      // Keep the icon slot's own box identical to plain rows so sidebar tree metrics
      // and hover chevrons align without shifting `iconLeft`.
      marker.style.overflow = "visible";
      marker.append(
        createRoleAvatarElement({
          role,
          agent,
          size: avatarSize,
          ownerDocument,
          plugin,
          fallbackIconSize: 13,
        }),
      );
      const badge = createSidebarRoleBadgeElement(ownerDocument, role);
      if (badge) {
        anchor.before(marker, badge);
        this.#paddedTitle = title;
        syncSidebarRoleBadgeOverlay(this.element, titleTrigger, title, badge);
        const ResizeObserverCtor =
          ownerDocument.defaultView?.ResizeObserver ?? globalThis.ResizeObserver;
        if (ResizeObserverCtor) {
          const observer = new ResizeObserverCtor(() => {
            if (
              !badge.isConnected ||
              !title.isConnected ||
              !titleTrigger.isConnected ||
              !this.element.isConnected
            ) {
              return;
            }
            syncSidebarRoleBadgeOverlay(this.element, titleTrigger, title, badge);
          });
          observer.observe(this.element);
          observer.observe(titleTrigger);
          observer.observe(title);
          observer.observe(badge);
          this.#badgeResizeObserver = observer;
        }
      } else {
        anchor.before(marker);
      }
      return;
    }

    const label = `${rendererAgentLabel(agent, plugin)} Agent`;
    marker.setAttribute("aria-label", label);
    marker.title = label;
    marker.append(createRendererAgentIcon(agent, 14, ownerDocument, plugin));
    anchor.before(marker);
  }

  prepareRender(
    agent: RendererAgent,
    plugin?: HarnessPluginDescriptor,
    role?: SidebarThreadRole,
  ): (() => void) | null {
    const roleLabel = role?.name.trim() ?? "";
    const expectBadge = role !== undefined && roleLabel.length > 0;
    const presentation = JSON.stringify([
      agent,
      plugin?.name,
      plugin?.icon,
      plugin?.iconStyle,
      role?.slug,
      roleLabel,
      role?.avatar,
      role?.accentColor,
      role?.avatarUrl,
    ]);
    const parts = this.#findTitleParts();
    if (!parts) {
      this.#cachedAnchor = null;
      const hasDecorations =
        this.#paddedTitle !== null ||
        this.element.querySelector(
          `[${SIDEBAR_AGENT_ICON_ATTRIBUTE}], [${SIDEBAR_ROLE_BADGE_ATTRIBUTE}]`,
        ) !== null;
      return hasDecorations ? () => this.clear() : null;
    }
    const { titleTrigger, title } = parts;
    const icons = this.element.querySelectorAll<HTMLElement>(`[${SIDEBAR_AGENT_ICON_ATTRIBUTE}]`);
    const badges = this.element.querySelectorAll<HTMLElement>(`[${SIDEBAR_ROLE_BADGE_ATTRIBUTE}]`);
    const matchesDecorationAt = (anchor: HTMLElement): boolean => {
      if (icons.length !== 1) return false;
      const icon = icons[0];
      if (
        !icon ||
        icon.getAttribute(SIDEBAR_AGENT_ICON_ATTRIBUTE) !== agent ||
        icon.dataset.presentation !== presentation
      ) {
        return false;
      }
      if (expectBadge) {
        return (
          this.#paddedTitle === title &&
          badges.length === 1 &&
          icon.nextElementSibling === badges[0] &&
          badges[0]?.nextElementSibling === anchor
        );
      }
      return (
        this.#paddedTitle === null && badges.length === 0 && icon.nextElementSibling === anchor
      );
    };
    const cached = this.#cachedAnchor;
    if (
      cached !== null &&
      cached.titleTrigger === titleTrigger &&
      cached.title === title &&
      cached.titleTriggerParent === titleTrigger.parentElement &&
      cached.titleTriggerParentClass === titleTrigger.parentElement?.className &&
      cached.titleParent === title.parentElement &&
      cached.anchorParent === cached.anchor.parentElement &&
      cached.anchor.isConnected &&
      this.element.contains(cached.anchor) &&
      matchesDecorationAt(cached.anchor)
    ) {
      return null;
    }
    const anchor = sidebarAgentIconAnchor(titleTrigger, title);
    this.#cachedAnchor = {
      titleTrigger,
      title,
      titleTriggerParent: titleTrigger.parentElement,
      titleTriggerParentClass: titleTrigger.parentElement?.className,
      titleParent: title.parentElement,
      anchor,
      anchorParent: anchor.parentElement,
    };
    if (matchesDecorationAt(anchor)) {
      return null;
    }
    return () => this.#commitIcon(anchor, titleTrigger, title, agent, presentation, plugin, role);
  }

  render(agent: RendererAgent, plugin?: HarnessPluginDescriptor, role?: SidebarThreadRole): void {
    this.prepareRender(agent, plugin, role)?.();
  }

  clear(): void {
    this.#badgeResizeObserver?.disconnect();
    this.#badgeResizeObserver = null;
    restoreSidebarRoleTitleStyle(this.#paddedTitle);
    this.#paddedTitle = null;
    for (const node of this.element.querySelectorAll(
      `[${SIDEBAR_AGENT_ICON_ATTRIBUTE}], [${SIDEBAR_ROLE_BADGE_ATTRIBUTE}]`,
    )) {
      selfRemovedSidebarIcons.add(node);
      node.remove();
    }
  }
}

export class BrowserSidebarAgentIconDom implements SidebarAgentIconDom {
  readonly #rowsByElement = new WeakMap<HTMLElement, BrowserSidebarAgentIconRow>();
  readonly #trackedRows = new Set<BrowserSidebarAgentIconRow>();

  constructor(private readonly root: ParentNode & Node) {}

  #row(element: HTMLElement): BrowserSidebarAgentIconRow {
    let row = this.#rowsByElement.get(element);
    if (!row) {
      row = new BrowserSidebarAgentIconRow(element);
      this.#rowsByElement.set(element, row);
    }
    if (element.isConnected && element.matches(SIDEBAR_AGENT_ICON_ROW_SELECTOR))
      this.#trackedRows.add(row);
    else this.#trackedRows.delete(row);
    return row;
  }

  rows(): readonly BrowserSidebarAgentIconRow[] {
    for (const row of this.#trackedRows) {
      if (!row.isConnected()) this.#trackedRows.delete(row);
    }
    return [...this.root.querySelectorAll<HTMLElement>(SIDEBAR_AGENT_ICON_ROW_SELECTOR)].map(
      (element) => this.#row(element),
    );
  }

  observe(onChange: (rows: readonly SidebarAgentIconRow[]) => void): () => void {
    const isIconMarker = (node: Node): boolean =>
      node instanceof Element &&
      (node.hasAttribute(SIDEBAR_AGENT_ICON_ATTRIBUTE) ||
        node.hasAttribute(SIDEBAR_ROLE_BADGE_ATTRIBUTE) ||
        node.hasAttribute(SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE));
    const isSelfRemovedOrIndicator = (node: Node): boolean =>
      selfRemovedSidebarIcons.has(node) ||
      (node instanceof Element && node.hasAttribute(SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE));
    const observer = new MutationObserver((mutations) => {
      const changed = new Set<SidebarAgentIconRow>();
      const collect = (node: Node): void => {
        if (!(node instanceof Element)) return;
        if (node.matches(SIDEBAR_AGENT_ICON_ROW_SELECTOR))
          changed.add(this.#row(node as HTMLElement));
        for (const element of node.querySelectorAll<HTMLElement>(SIDEBAR_AGENT_ICON_ROW_SELECTOR))
          changed.add(this.#row(element));
      };
      for (const mutation of mutations) {
        if (
          mutation.type === "childList" &&
          (mutation.addedNodes.length > 0 || mutation.removedNodes.length > 0) &&
          [...mutation.addedNodes].every(isIconMarker) &&
          [...mutation.removedNodes].every(isSelfRemovedOrIndicator)
        ) {
          continue;
        }
        const target =
          mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
        if (
          target?.closest(
            `[${SIDEBAR_AGENT_ICON_ATTRIBUTE}], [${SIDEBAR_ROLE_BADGE_ATTRIBUTE}], [${SIDEBAR_QUESTION_INDICATOR_ATTRIBUTE}]`,
          )
        ) {
          continue;
        }
        const row = target?.closest<HTMLElement>(SIDEBAR_AGENT_ICON_ROW_SELECTOR);
        if (row) changed.add(this.#row(row));
        // Removing the row marker must also clear its old decoration and identity.
        else if (target && this.#rowsByElement.has(target as HTMLElement))
          changed.add(this.#row(target as HTMLElement));
        for (const node of mutation.addedNodes) collect(node);
        for (const node of mutation.removedNodes) collect(node);
      }
      if (changed.size) onChange([...changed]);
    });
    observer.observe(this.root, {
      attributes: true,
      attributeFilter: [
        SIDEBAR_THREAD_ROW_ATTRIBUTE,
        SIDEBAR_THREAD_ID_ATTRIBUTE,
        SIDEBAR_THREAD_HOST_ID_ATTRIBUTE,
        "data-app-action-sidebar-thread-title",
        "data-sidebar-cycle-item",
        "aria-labelledby",
        "role",
      ],
      childList: true,
      subtree: true,
    });
    return () => observer.disconnect();
  }

  clear(): void {
    for (const row of this.#trackedRows) row.clear();
    this.#trackedRows.clear();
  }
}

export function installRendererSidebarAgentIcons(options: {
  getClient(hostId: string): RendererModelClient | null;
  checkRemotePlaceholder?(hostId: string, threadId: string, cwd: string): void | Promise<void>;
  getPlugins?(hostId: string): readonly HarnessPluginDescriptor[] | undefined;
  getLocalAgent?(input: {
    hostId: string;
    threadId: string | null;
    draftId: string | null;
  }): RendererAgent | null;
  getLocalRole?(input: {
    hostId: string;
    threadId: string | null;
    draftId: string | null;
  }): ThreadRoleSnapshot | null | undefined;
  resolveRole?(
    hostId: string,
    roleSnapshot: ThreadRoleSnapshot | undefined,
  ): SidebarThreadRole | undefined;
  dom?: SidebarAgentIconDom;
}): RendererSidebarAgentIcons {
  const dom = options.dom ?? new BrowserSidebarAgentIconDom(document);
  const ownershipByThread = new Map<
    string,
    {
      agent: RendererAgent;
      stale: boolean;
      client?: RendererModelClient;
      roleSnapshot?: ThreadRoleSnapshot;
    }
  >();
  const pending = new Set<string>();
  const failed = new Set<string>();
  const provisionalCodex = new Set<string>();
  const ownershipRetryAttempts = new Map<string, number>();
  const ownershipRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const dirtyRows = new Set<SidebarAgentIconRow>();
  const checked = new WeakMap<
    SidebarAgentIconRow,
    { key: string; client: RendererModelClient; cwd: string; retry: boolean; waiting: boolean }
  >();
  const placeholderRetryTimers = new Set<ReturnType<typeof setTimeout>>();
  // Index mounted row identities so replies/retries update only the affected
  // Thread, including duplicate rows, without retaining stale recycled identities.
  const rowsByThread = new Map<string, Set<SidebarAgentIconRow>>();
  const threadByRow = new WeakMap<SidebarAgentIconRow, string>();
  let disposed = false;
  let scanScheduled = false;

  const ownershipKey = (hostId: string, threadId: string): string =>
    JSON.stringify([hostId, threadId]);

  const scheduleScan = (rows: Iterable<SidebarAgentIconRow>): void => {
    if (disposed) return;
    for (const row of rows) dirtyRows.add(row);
    if (scanScheduled || dirtyRows.size === 0) return;
    scanScheduled = true;
    requestAnimationFrame(scan);
  };

  const trackRowThread = (row: SidebarAgentIconRow, key?: string): void => {
    const previous = threadByRow.get(row);
    if (previous === key) return;
    if (previous !== undefined) {
      const rows = rowsByThread.get(previous);
      rows?.delete(row);
      if (rows?.size === 0) rowsByThread.delete(previous);
      threadByRow.delete(row);
    }
    if (key !== undefined) {
      let rows = rowsByThread.get(key);
      if (!rows) rowsByThread.set(key, (rows = new Set()));
      rows.add(row);
      threadByRow.set(row, key);
    }
  };

  const clearOwnershipRetry = (key: string): void => {
    const timer = ownershipRetryTimers.get(key);
    if (timer !== undefined) clearTimeout(timer);
    ownershipRetryTimers.delete(key);
    ownershipRetryAttempts.delete(key);
    failed.delete(key);
    provisionalCodex.delete(key);
  };

  const scheduleOwnershipRetry = (hostId: string, threadId: string): void => {
    const key = ownershipKey(hostId, threadId);
    if (
      disposed ||
      (!failed.has(key) && !provisionalCodex.has(key)) ||
      pending.has(key) ||
      ownershipRetryTimers.has(key)
    ) {
      return;
    }
    const attempt = ownershipRetryAttempts.get(key) ?? 0;
    const delay = OWNERSHIP_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) return;
    ownershipRetryAttempts.set(key, attempt + 1);
    const timer = setTimeout(() => {
      ownershipRetryTimers.delete(key);
      if (disposed) return;
      failed.delete(key);
      const cached = ownershipByThread.get(key);
      if (cached) cached.stale = true;
      scheduleScan(rowsByThread.get(key) ?? []);
    }, delay);
    ownershipRetryTimers.set(key, timer);
  };

  const requestOwnership = (
    hostId: string,
    threadIds: ReturnType<typeof hostThreadIdSchema.parse>[],
    client: RendererModelClient,
  ): void => {
    for (const threadId of threadIds) pending.add(ownershipKey(hostId, threadId));
    let succeeded = false;
    let retryable = true;
    void Promise.resolve()
      .then(() => client.listThreadOwnership({ threadIds, includeRoleSnapshots: true }))
      .then(({ threads }) => {
        if (disposed) return;
        for (const ownership of threads) {
          const key = ownershipKey(hostId, ownership.threadId);
          ownershipByThread.set(key, {
            client,
            agent: rendererAgentForThreadOwnership(ownership),
            stale: false,
            ...(ownership.roleSnapshot ? { roleSnapshot: ownership.roleSnapshot } : {}),
          });
          failed.delete(key);
          if (ownership.owner === "codex") {
            provisionalCodex.add(key);
            scheduleOwnershipRetry(hostId, ownership.threadId);
          } else {
            clearOwnershipRetry(key);
          }
        }
        succeeded = true;
      })
      .catch((error) => {
        if (disposed) return;
        retryable = !(error instanceof RendererMethodUnavailableError);
        for (const threadId of threadIds) failed.add(ownershipKey(hostId, threadId));
      })
      .finally(() => {
        for (const threadId of threadIds) pending.delete(ownershipKey(hostId, threadId));
        if (retryable) {
          for (const threadId of threadIds) scheduleOwnershipRetry(hostId, threadId);
        }
        if (succeeded) {
          for (const threadId of threadIds)
            scheduleScan(rowsByThread.get(ownershipKey(hostId, threadId)) ?? []);
        }
      });
  };

  function checkPlaceholder(
    row: SidebarAgentIconRow,
    hostId: string,
    threadId: string,
    client: RendererModelClient,
  ) {
    const check = options.checkRemotePlaceholder;
    if (!check || !hostId.startsWith("remote-ssh")) return;
    const cwd = row.placeholderPath?.();
    if (!cwd) {
      checked.delete(row);
      return;
    }
    const key = ownershipKey(hostId, threadId);
    let state = checked.get(row);
    if (!state || state.key !== key || state.cwd !== cwd || state.client !== client) {
      state = { key, cwd, client, retry: false, waiting: false };
      checked.set(row, state);
    }
    if (state.waiting) return;
    const attempt = state;
    attempt.waiting = true;
    void Promise.resolve()
      .then(() => {
        if (
          !disposed &&
          checked.get(row) === attempt &&
          row.isConnected() &&
          row.hostId() === hostId &&
          row.threadId() === threadId &&
          row.placeholderPath?.() === cwd &&
          options.getClient(hostId) === client
        )
          return check(hostId, threadId, cwd);
        if (checked.get(row) === attempt) checked.delete(row);
      })
      .catch(() => {
        if (disposed || checked.get(row) !== attempt) return;
        const automaticRetry = !attempt.retry;
        attempt.retry = true;
        const timer = setTimeout(() => {
          placeholderRetryTimers.delete(timer);
          if (checked.get(row) !== attempt) return;
          attempt.waiting = false;
          if (automaticRetry) scheduleScan([row]);
        }, 300);
        placeholderRetryTimers.add(timer);
      });
  }

  const scan = (): void => {
    scanScheduled = false;
    if (disposed) return;
    const rows = [...dirtyRows];
    dirtyRows.clear();
    const unresolvedByHost = new Map<string, Set<ReturnType<typeof hostThreadIdSchema.parse>>>();
    // Host discovery walks the native React tree. Read artwork once per Host in
    // this synchronous scan, never retain it across frames or connection changes.
    const pluginsByHost = new Map<string, readonly HarnessPluginDescriptor[] | undefined>();
    const getPlugin = (hostId: string, agent: string): HarnessPluginDescriptor | undefined => {
      if (agent === "codex") return undefined;
      if (!pluginsByHost.has(hostId)) pluginsByHost.set(hostId, options.getPlugins?.(hostId));
      return pluginsByHost.get(hostId)?.find(({ id }) => id === agent);
    };
    // Batch DOM style reads across all dirty rows before applying DOM writes so
    // layout/style recalculation runs at most once per frame instead of once per row.
    const pendingWrites: Array<() => void> = [];
    const queueRender = (
      row: SidebarAgentIconRow,
      agent: RendererAgent,
      plugin?: HarnessPluginDescriptor,
      role?: SidebarThreadRole,
    ): void => {
      if (row.prepareRender) {
        const commit = row.prepareRender(agent, plugin, role);
        if (commit) pendingWrites.push(commit);
      } else {
        pendingWrites.push(() => row.render(agent, plugin, role));
      }
    };
    const queueClear = (row: SidebarAgentIconRow): void => {
      pendingWrites.push(() => row.clear());
    };
    for (const row of rows) {
      if (!row.isConnected()) {
        trackRowThread(row);
        queueClear(row);
        continue;
      }
      const hostId = row.hostId();
      if (!hostId) {
        trackRowThread(row);
        queueClear(row);
        continue;
      }
      const threadId = hostThreadIdSchema.safeParse(row.threadId());
      const key = threadId.success ? ownershipKey(hostId, threadId.data) : undefined;
      trackRowThread(row, key);
      const rowIdentity = {
        hostId,
        threadId: threadId.success ? threadId.data : null,
        draftId: row.draftId(),
      };
      const localAgent = options.getLocalAgent?.(rowIdentity);
      const cached = key ? ownershipByThread.get(key) : undefined;
      if (localAgent !== null && localAgent !== undefined) {
        // A duplicate Composer row shares the same ownership entry as the path row.
        const verifyPlaceholder =
          key &&
          (cached?.stale || cached?.client) &&
          hostId.startsWith("remote-ssh") &&
          [...(rowsByThread.get(key) ?? [])].some((candidate) => candidate.placeholderPath?.());
        if (!verifyPlaceholder) {
          const localRole = options.getLocalRole?.(rowIdentity);
          const roleSnapshot =
            localRole === undefined ? cached?.roleSnapshot : (localRole ?? undefined);
          if (key) {
            ownershipByThread.set(key, {
              agent: localAgent,
              stale: false,
              ...(roleSnapshot ? { roleSnapshot } : {}),
            });
            clearOwnershipRetry(key);
          }
          queueRender(
            row,
            localAgent,
            getPlugin(hostId, localAgent),
            options.resolveRole?.(hostId, roleSnapshot),
          );
          continue;
        }
      }
      if (!threadId.success || !key) {
        queueClear(row);
        continue;
      }
      if (cached) {
        // Revalidation must not remove a known icon while its reply is pending.
        queueRender(
          row,
          cached.agent,
          getPlugin(hostId, cached.agent),
          options.resolveRole?.(hostId, cached.roleSnapshot),
        );
        if (!cached.stale) {
          if (cached.agent === "codex" && cached.client)
            checkPlaceholder(row, hostId, threadId.data, cached.client);
          continue;
        }
      } else queueClear(row);
      if (!pending.has(key) && !failed.has(key)) {
        let unresolved = unresolvedByHost.get(hostId);
        if (!unresolved) {
          unresolved = new Set();
          unresolvedByHost.set(hostId, unresolved);
        }
        unresolved.add(threadId.data);
      }
    }
    for (const write of pendingWrites) write();
    for (const [hostId, unresolved] of unresolvedByHost) {
      const client = options.getClient(hostId);
      if (!client) {
        for (const threadId of unresolved) {
          const key = ownershipKey(hostId, threadId);
          failed.add(key);
          scheduleOwnershipRetry(hostId, threadId);
        }
        continue;
      }
      const threadIds = [...unresolved];
      for (let index = 0; index < threadIds.length; index += THREAD_OWNERSHIP_LIST_MAX_LENGTH) {
        requestOwnership(
          hostId,
          threadIds.slice(index, index + THREAD_OWNERSHIP_LIST_MAX_LENGTH),
          client,
        );
      }
    }
  };

  const stopObserving = dom.observe(scheduleScan);
  for (const row of dom.rows()) dirtyRows.add(row);
  scan();

  return {
    remoteThreadClosed(hostId, threadId) {
      const key = ownershipKey(hostId, threadId);
      const rows = rowsByThread.get(key);
      if (!rows || ![...rows].some((row) => row.placeholderPath?.())) return;
      for (const row of rows) checked.delete(row);
      const cached = ownershipByThread.get(key);
      if (cached) cached.stale = true;
      failed.delete(key);
      scheduleScan(rows);
    },
    refreshRoles() {
      if (disposed) return;
      scheduleScan(dom.rows());
    },
    refresh() {
      if (disposed) return;
      failed.clear();
      for (const timer of ownershipRetryTimers.values()) clearTimeout(timer);
      ownershipRetryTimers.clear();
      ownershipRetryAttempts.clear();
      for (const key of provisionalCodex) {
        const cached = ownershipByThread.get(key);
        if (cached) cached.stale = true;
      }
      provisionalCodex.clear();
      scheduleScan(dom.rows());
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopObserving();
      for (const timer of placeholderRetryTimers) clearTimeout(timer);
      placeholderRetryTimers.clear();
      for (const row of dirtyRows) row.clear();
      dirtyRows.clear();
      rowsByThread.clear();
      dom.clear();
      ownershipByThread.clear();
      pending.clear();
      failed.clear();
      provisionalCodex.clear();
      for (const timer of ownershipRetryTimers.values()) clearTimeout(timer);
      ownershipRetryTimers.clear();
      ownershipRetryAttempts.clear();
    },
  };
}
