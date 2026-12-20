// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { installRendererSidebarProjectPagination } from "../src/renderer-sidebar-project-pagination.js";

const COLLAPSED = "data-app-action-sidebar-project-collapsed";
const SHOW_ALL = "data-app-action-sidebar-project-show-all";

function project(sidebar: HTMLElement, id: string, extraRows = 10, pinned = false) {
  const header = document.createElement("div");
  header.setAttribute("role", "button");
  header.setAttribute("data-app-action-sidebar-project-id", id);
  header.setAttribute(COLLAPSED, "false");
  const list = document.createElement("div");
  list.setAttribute("data-app-action-sidebar-project-list-id", id);
  sidebar.append(header, list);
  const listKey = `codex:${pinned ? "pinned" : "unified-project"}:${id}`;
  const props = {
    navigationListId: listKey,
    archiveListId: listKey,
    expanded: extraRows > 0,
    maxItems: 5,
    showLessButton: true,
    revealedPage: { extraRows },
    onExpandedChange: vi.fn((expanded: boolean) => {
      props.expanded = expanded;
      props.revealedPage = { extraRows: expanded ? 10 : 0 };
    }),
  };
  let fiber: { memoizedProps: unknown; return?: unknown } = { memoizedProps: props };
  function render() {
    const count = props.maxItems + (props.expanded ? props.revealedPage.extraRows : 0);
    list.setAttribute(SHOW_ALL, String(props.expanded));
    list.replaceChildren(
      ...Array.from({ length: count }, () => {
        const row = document.createElement("div");
        row.setAttribute("data-app-action-sidebar-thread-row", "");
        Object.defineProperty(row, "__reactFiber$fixture", { value: { return: fiber } });
        return row;
      }),
    );
  }
  render();
  return {
    header,
    list,
    props,
    fold() {
      header.setAttribute(COLLAPSED, "true");
      list.hidden = true;
    },
    reopen() {
      header.setAttribute(COLLAPSED, "false");
      list.hidden = false;
      render();
    },
    showMore() {
      props.onExpandedChange(true);
      render();
    },
    replaceOwner(value: unknown) {
      fiber = { memoizedProps: value };
      render();
    },
    ambiguousOwner() {
      fiber = {
        memoizedProps: props,
        return: { memoizedProps: { ...props, onExpandedChange: vi.fn() } },
      };
      render();
    },
  };
}

function sidebar() {
  const element = document.createElement("aside");
  element.setAttribute("data-app-action-sidebar-scroll", "");
  document.body.append(element);
  return element;
}

const settle = () => new Promise<void>((resolve) => queueMicrotask(resolve));
let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
  document.body.replaceChildren();
});

describe("native project pagination reset", () => {
  it.each([false, true])("reopens at the short list after folding (pinned=%s)", async (pinned) => {
    const side = sidebar();
    const target = project(side, "target", 0, pinned);
    const other = project(side, "other");
    const clicks = vi.fn();
    side.addEventListener("click", clicks);
    stop = installRendererSidebarProjectPagination();

    for (let iteration = 0; iteration < 2; iteration++) {
      expect(target.list.children).toHaveLength(5);
      target.showMore();
      expect(target.list.children).toHaveLength(15);
      target.fold();
      await settle();
      target.reopen();
      expect(target.list.children).toHaveLength(5);
    }
    expect(other.list.children).toHaveLength(15);
    expect(clicks).not.toHaveBeenCalled();
  });

  it("leaves already compact lists and unrelated or ambiguous native owners alone", async () => {
    const side = sidebar();
    const compact = project(side, "compact", 0);
    const incompatible = project(side, "incompatible");
    incompatible.replaceOwner({ ...incompatible.props, archiveListId: "other-project" });
    const ambiguous = project(side, "ambiguous");
    ambiguous.ambiguousOwner();
    stop = installRendererSidebarProjectPagination();

    for (const item of [compact, incompatible, ambiguous]) item.fold();
    await settle();
    for (const item of [compact, incompatible, ambiguous]) {
      expect(item.props.onExpandedChange).not.toHaveBeenCalled();
    }
  });

  it("uses the current committed collapse, ignores unmounted lists, and disconnects on disposal", async () => {
    const side = sidebar();
    const quick = project(side, "quick");
    const unmounted = project(side, "unmounted");
    stop = installRendererSidebarProjectPagination();
    quick.fold();
    quick.reopen();
    unmounted.fold();
    unmounted.list.remove();
    await settle();
    expect(quick.props.onExpandedChange).not.toHaveBeenCalled();
    expect(unmounted.props.onExpandedChange).not.toHaveBeenCalled();

    stop();
    quick.fold();
    await settle();
    expect(quick.props.onExpandedChange).not.toHaveBeenCalled();
  });
});
