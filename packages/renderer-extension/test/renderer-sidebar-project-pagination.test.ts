// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { installRendererSidebarProjectPagination } from "../src/renderer-sidebar-project-pagination.js";

it("restores a project's full list after reopening and respects a later choice to show fewer", async () => {
  document.body.innerHTML = "<div data-app-action-sidebar-scroll></div>";
  const sidebar = document.body.firstElementChild!;
  const header = document.createElement("div");
  header.setAttribute("role", "button");
  header.setAttribute("data-app-action-sidebar-project-id", "project");
  sidebar.append(header);
  let host = "remote";
  let count = 1;
  let showFewer = false;
  let pageReadyAt = 0;
  function render(folded: boolean, all = false, rows = 1) {
    count = rows;
    header.setAttribute("data-app-action-sidebar-project-collapsed", String(folded));
    sidebar.querySelector("section")?.remove();
    if (folded) return;
    const list = document.createElement("section");
    list.setAttribute("data-app-action-sidebar-project-list-id", "project");
    list.setAttribute("data-app-action-sidebar-project-show-all", String(all));
    list.innerHTML =
      `<div data-app-action-sidebar-thread-row data-app-action-sidebar-thread-host-id="${host}"></div>`.repeat(
        rows,
      ) + "<button>展开显示</button>";
    list.querySelector("button")!.onclick = () => {
      if (performance.now() < pageReadyAt && !showFewer) return;
      pageReadyAt = performance.now() + 300;
      if (showFewer) render(false);
      else render(false, true, rows + 1);
    };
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
  try {
    header.click();
    header.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => {
      expect(isAll()).toBe("true");
      expect(count).toBe(3);
    });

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
  } finally {
    stop();
  }
});
