// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import {
  installRendererSidebarProjectPagination,
  readRememberProjectSidebarPages,
  setRememberProjectSidebarPages,
} from "../src/renderer-sidebar-project-pagination.js";
import { createAppearanceSettingsPage } from "../src/settings/appearance-page.js";
import { rendererSettingsMessages } from "../src/settings/localization.js";

it("restores a project's full list after reopening and respects a later choice to show fewer", async () => {
  const sidebar = document.createElement("div");
  sidebar.setAttribute("data-app-action-sidebar-scroll", "");
  document.body.replaceChildren(sidebar);
  const header = document.createElement("div");
  header.setAttribute("role", "button");
  header.setAttribute("data-app-action-sidebar-project-id", "project");
  sidebar.append(header);
  let host = "remote";
  let count = 1;
  let showFewer = false;
  let pageReadyAt = 0;
  let pageClicks = 0;
  function render(folded: boolean, all = false, rows = 1) {
    count = rows;
    header.setAttribute("data-app-action-sidebar-project-collapsed", String(folded));
    sidebar.querySelector("section")?.remove();
    if (folded) return;
    const list = document.createElement("section");
    list.setAttribute("data-app-action-sidebar-project-list-id", "project");
    list.setAttribute("data-app-action-sidebar-project-show-all", String(all));
    for (let i = 0; i < rows; i++) {
      const row = document.createElement("div");
      row.setAttribute("data-app-action-sidebar-thread-row", "");
      row.setAttribute("data-app-action-sidebar-thread-host-id", host);
      list.append(row);
    }
    const button = document.createElement("button");
    button.textContent = "展开显示";
    button.onclick = () => {
      pageClicks++;
      if (performance.now() < pageReadyAt && !showFewer) return;
      pageReadyAt = performance.now() + 300;
      if (showFewer) render(false);
      else render(false, true, rows + 1);
    };
    list.append(button);
    sidebar.append(list);
  }
  const isAll = () =>
    sidebar.querySelector("section")?.getAttribute("data-app-action-sidebar-project-show-all");
  const toggle = () =>
    render(header.getAttribute("data-app-action-sidebar-project-collapsed") === "false");
  header.onclick = toggle;
  header.onkeydown = toggle;
  render(false, true, 3);
  const stop = installRendererSidebarProjectPagination();
  let unmountSettings: (() => void) | undefined;
  try {
    pageReadyAt = performance.now() + 300;
    header.click();
    header.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await Promise.resolve();
    expect(count).toBe(1);
    header.click();
    header.click();
    await vi.waitFor(
      () => {
        expect(isAll()).toBe("true");
        expect(count).toBe(3);
      },
      { timeout: 2_000 },
    );

    header.click();
    host = "another-host";
    header.click();
    await Promise.resolve();
    expect(isAll()).toBe("false");
    header.click();
    host = "remote";
    header.click();
    await Promise.resolve();
    expect(isAll()).toBe("false");

    sidebar.querySelector("button")!.click();
    showFewer = true;
    sidebar.querySelector("button")!.click();
    header.click();
    header.click();
    await Promise.resolve();
    expect(isAll()).toBe("false");

    vi.useFakeTimers();
    showFewer = false;
    pageClicks = 0;
    pageReadyAt = performance.now() + 5_000;
    render(false, true, 3);
    header.click();
    header.click();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pageClicks).toBe(2);
    expect(count).toBe(1);

    const settings = document.createElement("div");
    document.body.append(settings);
    unmountSettings = createAppearanceSettingsPage(rendererSettingsMessages("zh-CN")).mount({
      content: settings,
      signal: new AbortController().signal,
      runLatest: async () => {},
    });
    const remember = settings.querySelector<HTMLInputElement>(
      'input[id^="codexhost-remember-project-sidebar-pages-"]',
    )!;
    expect(remember.checked).toBe(true);
    render(false, true, 3);
    header.click();
    header.click();
    await Promise.resolve();
    expect(count).toBe(1);
    const clicksBeforeDisable = pageClicks;
    remember.click();
    expect(readRememberProjectSidebarPages(window)).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pageClicks).toBe(clicksBeforeDisable);

    pageReadyAt = 0;
    sidebar.querySelector("button")!.click();
    expect(count).toBe(2);
    header.click();
    header.click();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(count).toBe(1);

    remember.click();
    expect(readRememberProjectSidebarPages(window)).toBe(true);
    render(false, true, 2);
    pageReadyAt = 0;
    header.click();
    header.click();
    await vi.advanceTimersByTimeAsync(350);
    expect(count).toBe(2);
  } finally {
    unmountSettings?.();
    stop();
    setRememberProjectSidebarPages(window, true);
    vi.useRealTimers();
  }
});
