import type { LoadedSession } from "@codexhost/shared-contracts";
import { RendererMethodUnavailableError } from "../renderer-request-sender.js";
import type { RendererSettingsPageMountContext } from "./core.js";
import type { RendererSettingsMessages } from "./localization.js";

export interface LoadedSessionsClient {
  listLoadedSessions?(): Promise<LoadedSession[]>;
}

export function mountLoadedSessionsTable(
  context: RendererSettingsPageMountContext,
  messages: RendererSettingsMessages,
  getClient: () => LoadedSessionsClient | null,
): () => void {
  const document = context.content.ownerDocument;
  const owner = document.defaultView;
  if (!owner) return () => undefined;
  const text = messages.loadedSessions;
  const container = document.createElement("div");
  container.className =
    "rounded-b-[12px] border-t border-settings-divider bg-settings-subpanel-fill";
  const header = document.createElement("div");
  header.className = "px-4 pt-3.5";
  const title = document.createElement("p");
  title.className = "m-0 text-[13px] leading-5 font-medium text-settings-text";
  title.textContent = text.title;
  const status = document.createElement("p");
  status.className = "m-0 px-4 pt-1.5 pb-3.5 text-xs leading-[18px] text-settings-subtle";
  status.setAttribute("role", "status");
  status.textContent = text.loading;
  const skeleton = document.createElement("div");
  skeleton.className = "settings-loaded-sessions__skeleton";
  skeleton.setAttribute("aria-hidden", "true");
  for (const width of ["72%", "56%", "64%"]) {
    const bar = document.createElement("span");
    bar.className = "settings-skeleton settings-loaded-sessions__skeleton-bar";
    bar.style.width = width;
    skeleton.append(bar);
  }
  const scroll = document.createElement("div");
  scroll.className = "overflow-x-auto";
  const table = document.createElement("table");
  table.className = "settings-loaded-sessions__table w-full text-left text-[13px] leading-5";
  table.setAttribute("aria-label", text.title);
  const head = table.createTHead().insertRow();
  for (const label of text.columns) {
    const cell = document.createElement("th");
    cell.scope = "col";
    cell.className = "px-4 py-2.5 text-xs font-medium text-settings-subtle";
    cell.textContent = label;
    head.append(cell);
  }
  const body = table.createTBody();
  scroll.append(table);
  scroll.hidden = true;
  header.append(title);
  container.append(header, status, skeleton, scroll);
  context.content.append(container);
  let disposed = false;
  let timer: number | undefined;
  let requestTimer: number | undefined;
  let hasLoadedOnce = false;
  const rowCache = new Map<string, HTMLTableRowElement>();
  const refresh = async (): Promise<void> => {
    try {
      const client = getClient();
      if (!client?.listLoadedSessions) {
        skeleton.hidden = true;
        status.textContent = text.unavailable;
        status.hidden = false;
        scroll.hidden = true;
        return;
      }
      if (!hasLoadedOnce) {
        skeleton.hidden = false;
        status.className = "settings-visually-hidden";
      }
      const rows = await Promise.race([
        client.listLoadedSessions(),
        new Promise<never>((_, reject) => {
          requestTimer = owner.setTimeout(
            () => reject(new Error("Session status timed out")),
            10_000,
          );
        }),
      ]);
      if (disposed || context.signal.aborted) return;
      hasLoadedOnce = true;
      skeleton.hidden = true;
      status.className = "m-0 px-4 pt-1.5 pb-3.5 text-xs leading-[18px] text-settings-subtle";
      const sorted = rows.toSorted(
        (a, b) =>
          b.inactiveMs - a.inactiveMs ||
          a.harnessId.localeCompare(b.harnessId) ||
          a.threadId.localeCompare(b.threadId),
      );
      const nextKeys = new Set<string>();
      const nextRows: HTMLTableRowElement[] = [];
      for (const row of sorted) {
        const key = `${row.harnessId}\0${row.threadId}`;
        nextKeys.add(key);
        let tr = rowCache.get(key);
        if (!tr) {
          tr = document.createElement("tr");
          tr.dataset.sessionKey = key;
          for (const colLabel of text.columns) {
            const cell = tr.insertCell();
            cell.className = "max-w-64 break-words px-4 py-3 align-top";
            cell.dataset.label = colLabel;
          }
          rowCache.set(key, tr);
        }
        const values = [
          row.title,
          row.harnessId,
          text.states[row.state],
          text.minutes.replace("{minutes}", String(Math.floor(row.inactiveMs / 60_000))),
          text.reasons[row.reason],
        ];
        for (let i = 0; i < values.length; i += 1) {
          const cell = tr.cells[i];
          const nextText = values[i] ?? "";
          if (cell && cell.textContent !== nextText) cell.textContent = nextText;
        }
        if (tr.title !== row.threadId) tr.title = row.threadId;
        nextRows.push(tr);
      }
      for (const [key, tr] of rowCache) {
        if (!nextKeys.has(key)) {
          tr.remove();
          rowCache.delete(key);
        }
      }
      for (let i = 0; i < nextRows.length; i += 1) {
        const tr = nextRows[i]!;
        if (body.children[i] !== tr) {
          body.insertBefore(tr, body.children[i] ?? null);
        }
      }
      status.textContent = rows.length ? "" : text.empty;
      status.hidden = rows.length > 0;
      scroll.hidden = rows.length === 0;
    } catch (error) {
      if (disposed || context.signal.aborted) return;
      skeleton.hidden = true;
      status.className = "m-0 px-4 pt-1.5 pb-3.5 text-xs leading-[18px] text-settings-subtle";
      status.textContent =
        error instanceof RendererMethodUnavailableError ? text.unavailable : text.failed;
      status.hidden = false;
      scroll.hidden = true;
    } finally {
      owner.clearTimeout(requestTimer);
      if (!disposed && !context.signal.aborted)
        timer = owner.setTimeout(() => void refresh(), 10_000);
    }
  };
  void refresh();
  return () => {
    disposed = true;
    owner.clearTimeout(timer);
    owner.clearTimeout(requestTimer);
  };
}
