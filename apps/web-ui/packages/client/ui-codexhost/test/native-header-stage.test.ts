// @vitest-environment jsdom
import { publishPhoneStageMotion } from "@deepseek-ai/dsh-client-ui-primitives";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  startNativeHeaderChromeBridge,
  type NativeHeaderChromeActionId,
  type NativeHeaderChromeState,
} from "../src/client/native-header-chrome.ts";
import type { NativeHeaderStageMotion } from "../src/client/native-header-stage.ts";

let frames: FrameRequestCallback[] = [];
const settle = async () => {
  await Promise.resolve();
  for (const run of frames.splice(0)) run(performance.now());
  await new Promise((resolve) => setTimeout(resolve, 0));
};

function place(el: Element, x: number, y: number, width: number, height: number): void {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    ...{ x, y, left: x, top: y, right: x + width, bottom: y + height, width, height },
    toJSON: () => ({}),
  });
}

function mount() {
  document.body.innerHTML = `
    <div data-phone data-sidebar-collapsed>
      <div data-phone-drawer style="visibility: hidden"><div role="listbox"></div></div>
      <div data-phone-stage>
        <div data-shell-leading><button type="button" aria-label="Open sidebar"></button></div>
        <div data-conversation-header><div data-conversation-header-corner>
          <button type="button" data-phone-new-session aria-label="New session"></button>
          <button type="button" data-sidebar-right-expand aria-label="Open panel"></button>
        </div></div>
      </div>
      <div data-sidebar-right-panel style="visibility: hidden"></div>
    </div>`;
  const find = (selector: string) => document.querySelector<HTMLElement>(selector)!;
  const parts = {
    phone: find("[data-phone]"),
    drawer: find("[data-phone-drawer]"),
    stage: find("[data-phone-stage]"),
    panel: find("[data-sidebar-right-panel]"),
    leading: find("[data-shell-leading] button"),
    corner: find("[data-conversation-header-corner]"),
    expand: find("[data-sidebar-right-expand]") as HTMLButtonElement,
  };
  place(parts.phone, 0, 0, 400, 800);
  place(parts.stage, 0, 0, 400, 800);
  Object.defineProperty(parts.stage, "offsetWidth", { value: 400 });
  place(parts.leading, 16, 60, 36, 36);
  place(parts.corner, 312, 60, 72, 36);
  for (const button of parts.corner.children) place(button, 312, 60, 34, 34);
  place(find('[role="listbox"]'), 0, 100, 300, 600);
  return parts;
}

function connect() {
  const states: NativeHeaderChromeState[] = [];
  const moves: NativeHeaderStageMotion[] = [];
  let act: (action: { readonly id: NativeHeaderChromeActionId }) => void = () => {};
  const dispose = startNativeHeaderChromeBridge({
    panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} },
    targetWindow: window,
    bridge: {
      version: 1,
      platform: "ios",
      hideSafe: true,
      update: (state) => states.push(state),
      moveStage: (motion) => moves.push(motion),
      onAction: (listener) => {
        act = listener;
        return () => {};
      },
    },
  });
  return { states, moves, dispose, act: (id: NativeHeaderChromeActionId) => act({ id }) };
}

beforeEach(() => {
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((run) => frames.push(run));
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frames[id - 1] = () => {};
  });
});

afterEach(() => {
  publishPhoneStageMotion({ frames: [{ x: 0, scale: 1, coveredFrom: null }], duration: 0 });
  document.body.innerHTML = "";
  frames = [];
  vi.restoreAllMocks();
});

it("keeps the native buttons on the card while the drawer moves it", async () => {
  const { phone, drawer, stage, leading } = mount();
  const { states, moves, dispose, act } = connect();
  await settle();
  expect(states).toHaveLength(1);
  expect(states[0]).toMatchObject({ visible: true, interactive: true, animated: true });
  moves.length = 0;
  vi.mocked(leading.getBoundingClientRect).mockClear();

  // Opening: the end position is painted first, then the slide starts.
  drawer.style.visibility = "visible";
  phone.removeAttribute("data-sidebar-collapsed");
  stage.setAttribute("data-phone-stage-active", "left");
  publishPhoneStageMotion({ frames: [{ x: 300, scale: 0.955, coveredFrom: null }], duration: 0 });
  publishPhoneStageMotion({
    frames: [
      { x: 0, scale: 1, coveredFrom: null },
      { x: 300, scale: 0.955, coveredFrom: null },
    ],
    duration: 400,
  });
  await settle();

  expect(moves).toEqual([
    {
      frames: [
        [0, 1, null],
        [300, 0.955, null],
      ],
      duration: 400,
      startedAt: expect.any(Number),
      originY: 400,
    },
  ]);
  expect(states.at(-1)).toMatchObject({
    visible: true,
    interactive: false,
    leading: { rect: { x: 16, y: 60 } },
  });
  expect(leading.getBoundingClientRect).not.toHaveBeenCalled();

  const clicked = vi.fn();
  leading.addEventListener("click", clicked);
  act("toggleLeftSidebar");
  expect(clicked).not.toHaveBeenCalled();

  // A menu over the open drawer hides them; the card position is sent again before they return.
  const menu = document.createElement("div");
  menu.setAttribute("role", "menu");
  place(menu, 20, 300, 200, 200);
  document.body.append(menu);
  await settle();
  expect(states.at(-1)).toMatchObject({ visible: false, animated: true });
  moves.length = 0;
  menu.remove();
  await settle();
  expect(moves).toHaveLength(1);
  expect(states.at(-1)).toMatchObject({ visible: true, interactive: false });

  // Sliding back: a tap may already open the drawer again.
  phone.setAttribute("data-sidebar-collapsed", "");
  await settle();
  act("toggleLeftSidebar");
  expect(clicked).toHaveBeenCalledOnce();
  dispose();
});

it("measures a header that changes behind the right panel as if the card were at rest", async () => {
  const { panel, stage, leading, corner, expand } = mount();
  const { states, dispose } = connect();
  await settle();

  panel.style.visibility = "visible";
  panel.setAttribute("data-sidebar-right-open", "");
  stage.setAttribute("data-phone-stage-active", "right");
  place(stage, -96, 0, 400, 800);
  place(leading, -80, 60, 36, 36);
  place(corner, 216, 60, 72, 36);
  expand.style.visibility = "hidden";
  expand.disabled = true;
  await settle();

  expect(states.at(-1)).toMatchObject({
    visible: true,
    interactive: false,
    leading: { rect: { x: 16 } },
    trailing: { rect: { x: 312 }, buttons: [{ id: "newSession" }, { id: "rightSidebar" }] },
  });
  dispose();
});
