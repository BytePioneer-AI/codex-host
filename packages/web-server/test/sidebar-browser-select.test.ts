import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Browser, Page } from "playwright-core";
import {
  parseSidebarBrowserClientMessage,
  parseSidebarBrowserSelectPopup,
  SIDEBAR_BROWSER_MAX_SELECT_OPTIONS,
  type SidebarBrowserSelectPopup,
} from "@codexhost/shared-contracts/sidebar-browser";
import { sidebarBrowserCandidates } from "../src/sidebar-browser-candidates.ts";
import {
  applySidebarBrowserInput,
  SidebarBrowserSelectPopupManager,
  type SidebarBrowserInputViewer,
} from "../src/sidebar-browser-select.ts";

function createViewer(): SidebarBrowserInputViewer {
  return { heldKeys: new Set(), heldButtons: new Set() };
}

async function launchBrowserOrSkip(): Promise<Browser | undefined> {
  const { chromium } = await import("playwright-core");
  for (const candidate of sidebarBrowserCandidates()) {
    try {
      return await chromium.launch({ ...candidate, headless: true });
    } catch {
      // Try next installed browser candidate.
    }
  }
  return undefined;
}

async function clickCenter(
  page: Page,
  viewer: SidebarBrowserInputViewer,
  manager: SidebarBrowserSelectPopupManager,
  box: { x: number; y: number; width: number; height: number },
): Promise<void> {
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await applySidebarBrowserInput(
    page,
    viewer,
    { type: "mouse", action: "down", x, y, button: "left", clickCount: 1 },
    manager,
  );
  await applySidebarBrowserInput(
    page,
    viewer,
    { type: "mouse", action: "up", x, y, button: "left", clickCount: 1 },
    manager,
  );
}

describe("SidebarBrowserSelectPopupManager (real Chromium)", () => {
  let browser: Browser | undefined;

  before(async () => {
    browser = await launchBrowserOrSkip();
  });

  after(async () => {
    await browser?.close().catch(() => undefined);
  });

  it("opens a popup on click, preserves optgroups/disabled/hidden options, and dispatches input+change", async (t) => {
    if (!browser) {
      t.skip("No local Chromium/Chrome/Edge executable available");
      return;
    }
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    t.after(() => page.close());

    await page.setContent(`
      <style>
        body { margin: 24px; font-family: sans-serif; }
        select { width: 220px; height: 34px; }
      </style>
      <select id="lang">
        <option value="" hidden>Placeholder</option>
        <option value="en" selected>English</option>
        <optgroup label="East Asia">
          <option value="zh">中文</option>
          <option value="ja" disabled>日本語 (Disabled)</option>
        </optgroup>
        <optgroup label="Archived" disabled>
          <option value="old">Legacy</option>
        </optgroup>
      </select>
      <script>
        window.log = [];
        const sel = document.getElementById("lang");
        sel.addEventListener("input", (e) => window.log.push("input:" + sel.value + ":" + e.bubbles + ":" + e.composed));
        sel.addEventListener("change", (e) => window.log.push("change:" + sel.value + ":" + e.bubbles));
      </script>
    `);

    const broadcasts: Array<SidebarBrowserSelectPopup | null> = [];
    const manager = new SidebarBrowserSelectPopupManager((popup) => broadcasts.push(popup));
    const viewer = createViewer();
    const box = await page.locator("#lang").boundingBox();
    assert.ok(box);

    await clickCenter(page, viewer, manager, box);
    const opened = broadcasts.at(-1);
    assert.ok(opened !== null && opened !== undefined);
    assert.equal(opened.selectedIndex, 1);
    assert.ok(Math.abs(opened.rect.x - box.x) < 1);
    assert.ok(Math.abs(opened.rect.y - box.y) < 1);
    assert.deepEqual(opened.options, [
      { index: 1, label: "English", disabled: false },
      { index: 2, label: "中文", disabled: false, group: "East Asia" },
      { index: 3, label: "日本語 (Disabled)", disabled: true, group: "East Asia" },
      { index: 4, label: "Legacy", disabled: true, group: "Archived" },
    ]);

    // Selecting a disabled option is ignored and clears the popup without changing value.
    await applySidebarBrowserInput(
      page,
      viewer,
      { type: "select-option", id: opened.id, index: 3 },
      manager,
    );
    assert.equal(broadcasts.at(-1), null);
    assert.equal(await page.locator("#lang").inputValue(), "en");
    assert.deepEqual(await page.evaluate(() => (window as unknown as { log: string[] }).log), []);

    // Reopen and pick an enabled option inside an optgroup.
    await clickCenter(page, viewer, manager, box);
    const second = broadcasts.at(-1);
    assert.ok(second !== null && second !== undefined);
    await applySidebarBrowserInput(
      page,
      viewer,
      { type: "select-option", id: second.id, index: 2 },
      manager,
    );
    assert.equal(broadcasts.at(-1), null);
    assert.equal(await page.locator("#lang").inputValue(), "zh");
    assert.deepEqual(await page.evaluate(() => (window as unknown as { log: string[] }).log), [
      "input:zh:true:true",
      "change:zh:true",
    ]);

    // Reopen and pick the already-selected option -> does not fire duplicate input/change.
    await clickCenter(page, viewer, manager, box);
    const third = broadcasts.at(-1);
    assert.ok(third !== null && third !== undefined);
    assert.equal(third.selectedIndex, 2);
    await applySidebarBrowserInput(
      page,
      viewer,
      { type: "select-option", id: third.id, index: 2 },
      manager,
    );
    assert.deepEqual(await page.evaluate(() => (window as unknown as { log: string[] }).log), [
      "input:zh:true:true",
      "change:zh:true",
    ]);
  });

  it("ignores disabled, fieldset-disabled, multiple, size>1 selects and drag-onto-select releases", async (t) => {
    if (!browser) {
      t.skip("No local Chromium/Chrome/Edge executable available");
      return;
    }
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    t.after(() => page.close());

    await page.setContent(`
      <select id="dis" disabled><option>A</option></select>
      <fieldset disabled><select id="fs-dis"><option>B</option></select></fieldset>
      <select id="multi" multiple><option>C</option><option>D</option></select>
      <select id="sized" size="3"><option>E</option><option>F</option></select>
      <select id="normal"><option>G</option><option>H</option></select>
    `);

    const broadcasts: Array<SidebarBrowserSelectPopup | null> = [];
    const manager = new SidebarBrowserSelectPopupManager((popup) => broadcasts.push(popup));
    const viewer = createViewer();

    for (const id of ["#dis", "#fs-dis", "#multi", "#sized"]) {
      const box = await page.locator(id).boundingBox();
      assert.ok(box);
      await clickCenter(page, viewer, manager, box);
    }
    assert.equal(broadcasts.length, 0);

    // Dragging from (2, 2) and releasing over #normal should not open a popup.
    const normalBox = await page.locator("#normal").boundingBox();
    assert.ok(normalBox);
    await applySidebarBrowserInput(
      page,
      viewer,
      { type: "mouse", action: "down", x: 2, y: 2, button: "left", clickCount: 1 },
      manager,
    );
    await applySidebarBrowserInput(
      page,
      viewer,
      {
        type: "mouse",
        action: "up",
        x: normalBox.x + 10,
        y: normalBox.y + 10,
        button: "left",
        clickCount: 1,
      },
      manager,
    );
    assert.equal(broadcasts.length, 0);
  });

  it("supports native <select> inside open Shadow DOM, same-origin iframe, and scrolled viewports", async (t) => {
    if (!browser) {
      t.skip("No local Chromium/Chrome/Edge executable available");
      return;
    }
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    t.after(() => page.close());

    await page.setContent(`
      <style>
        body { margin: 0; padding: 20px; }
        iframe {
          display: block;
          margin-top: 20px;
          width: 320px;
          height: 140px;
          border: 6px solid #ccc;
        }
        .spacer { height: 700px; }
      </style>
      <div id="shadow-host"></div>
      <iframe id="child" srcdoc='
        <body style="margin: 16px;">
          <select id="iframe-sel" style="width: 180px; height: 32px;">
            <option value="alpha">Alpha</option>
            <option value="beta">Beta</option>
          </select>
          <script>
            window.iframeChanged = 0;
            document.getElementById("iframe-sel").addEventListener("change", () => {
              window.iframeChanged += 1;
            });
          </script>
        </body>
      '></iframe>
      <div class="spacer"></div>
      <select id="bottom-sel" style="width: 180px; height: 32px;">
        <option value="top">Top</option>
        <option value="bottom">Bottom</option>
      </select>
      <script>
        const host = document.getElementById("shadow-host");
        const shadow = host.attachShadow({ mode: "open" });
        shadow.innerHTML = '<select id="shadow-sel" style="width: 180px; height: 32px;"><option value="s1">Shadow 1</option><option value="s2">Shadow 2</option></select>';
        window.shadowChanged = 0;
        shadow.getElementById("shadow-sel").addEventListener("change", () => {
          window.shadowChanged += 1;
        });
      </script>
    `);

    const broadcasts: Array<SidebarBrowserSelectPopup | null> = [];
    const manager = new SidebarBrowserSelectPopupManager((popup) => broadcasts.push(popup));
    const viewer = createViewer();

    // 1. Open Shadow DOM select
    const shadowBox = await page.locator("#shadow-sel").boundingBox();
    assert.ok(shadowBox);
    await clickCenter(page, viewer, manager, shadowBox);
    const shadowPopup = broadcasts.at(-1);
    assert.ok(shadowPopup !== null && shadowPopup !== undefined);
    assert.deepEqual(
      shadowPopup.options.map((o) => o.label),
      ["Shadow 1", "Shadow 2"],
    );
    await applySidebarBrowserInput(
      page,
      viewer,
      { type: "select-option", id: shadowPopup.id, index: 1 },
      manager,
    );
    assert.equal(await page.locator("#shadow-sel").inputValue(), "s2");
    assert.equal(
      await page.evaluate(() => (window as unknown as { shadowChanged: number }).shadowChanged),
      1,
    );

    // 2. Same-origin iframe select
    const iframeSelectBox = await page.frameLocator("#child").locator("#iframe-sel").boundingBox();
    assert.ok(iframeSelectBox);
    await clickCenter(page, viewer, manager, iframeSelectBox);
    const iframePopup = broadcasts.at(-1);
    assert.ok(iframePopup !== null && iframePopup !== undefined);
    assert.ok(Math.abs(iframePopup.rect.x - iframeSelectBox.x) < 2);
    assert.ok(Math.abs(iframePopup.rect.y - iframeSelectBox.y) < 2);
    await applySidebarBrowserInput(
      page,
      viewer,
      { type: "select-option", id: iframePopup.id, index: 1 },
      manager,
    );
    assert.equal(await page.frameLocator("#child").locator("#iframe-sel").inputValue(), "beta");
    const childFrame = page.frames().find((frame) => frame !== page.mainFrame());
    assert.ok(childFrame);
    assert.equal(
      await childFrame.evaluate(
        () => (window as unknown as { iframeChanged: number }).iframeChanged,
      ),
      1,
    );

    // 3. Scrolled viewport select + wheel/dismiss cleanup
    await page.locator("#bottom-sel").scrollIntoViewIfNeeded();
    const bottomBox = await page.locator("#bottom-sel").boundingBox();
    assert.ok(bottomBox);
    await clickCenter(page, viewer, manager, bottomBox);
    const scrolledPopup = broadcasts.at(-1);
    assert.ok(scrolledPopup !== null && scrolledPopup !== undefined);
    assert.ok(Math.abs(scrolledPopup.rect.y - bottomBox.y) < 2);

    // Wheel clears active popup.
    await applySidebarBrowserInput(
      page,
      viewer,
      { type: "wheel", x: 100, y: 100, deltaX: 0, deltaY: -40 },
      manager,
    );
    assert.equal(broadcasts.at(-1), null);
    assert.equal(manager.current, undefined);
  });

  it("allows native indices above visible option cap when hidden options precede visible options", async (t) => {
    if (!browser) {
      t.skip("No local Chromium/Chrome/Edge executable available");
      return;
    }
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    t.after(() => page.close());

    await page.setContent(`
      <select id="large" style="width: 220px; height: 34px;"></select>
      <script>
        const sel = document.getElementById("large");
        const frag = document.createDocumentFragment();
        for (let i = 0; i < 50; i += 1) {
          const opt = document.createElement("option");
          opt.hidden = true;
          opt.value = "h-" + i;
          opt.textContent = "Hidden " + i;
          frag.appendChild(opt);
        }
        for (let i = 0; i < ${String(SIDEBAR_BROWSER_MAX_SELECT_OPTIONS)}; i += 1) {
          const opt = document.createElement("option");
          opt.value = "v-" + i;
          opt.textContent = "Visible " + i;
          if (i === ${String(SIDEBAR_BROWSER_MAX_SELECT_OPTIONS - 1)}) opt.selected = true;
          frag.appendChild(opt);
        }
        sel.appendChild(frag);
      </script>
    `);

    const broadcasts: Array<SidebarBrowserSelectPopup | null> = [];
    const manager = new SidebarBrowserSelectPopupManager((popup) => broadcasts.push(popup));
    const viewer = createViewer();
    const box = await page.locator("#large").boundingBox();
    assert.ok(box);

    await clickCenter(page, viewer, manager, box);
    const opened = broadcasts.at(-1);
    assert.ok(opened !== null && opened !== undefined);
    assert.equal(opened.options.length, SIDEBAR_BROWSER_MAX_SELECT_OPTIONS);
    const lastIndex = 50 + SIDEBAR_BROWSER_MAX_SELECT_OPTIONS - 1;
    assert.equal(opened.selectedIndex, lastIndex);
    assert.equal(opened.options.at(-1)?.index, lastIndex);
    assert.ok(parseSidebarBrowserSelectPopup({ type: "select-popup", popup: opened }));
    assert.ok(
      parseSidebarBrowserClientMessage({
        type: "select-option",
        id: opened.id,
        index: lastIndex,
      }),
    );

    const committed = await manager.selectOption(page, opened.id, 50);
    assert.equal(committed, true);
    assert.equal(await page.locator("#large").inputValue(), "v-0");
  });

  it("drops pending mouse down state on clear so queued mouse up cannot reopen popup", async (t) => {
    if (!browser) {
      t.skip("No local Chromium/Chrome/Edge executable available");
      return;
    }
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    t.after(() => page.close());

    await page.setContent(`
      <select id="race" style="width: 180px; height: 32px;">
        <option value="a">Alpha</option>
        <option value="b">Beta</option>
      </select>
    `);

    const broadcasts: Array<SidebarBrowserSelectPopup | null> = [];
    const manager = new SidebarBrowserSelectPopupManager((popup) => broadcasts.push(popup));
    const viewer = createViewer();
    const box = await page.locator("#race").boundingBox();
    assert.ok(box);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;

    manager.recordMouseDown(viewer, x, y, "left");
    // Simulate beginAgentRun clearing popup state before queued mouse up runs.
    manager.clear();
    const reopened = await manager.inspectAfterMouseUp(viewer, page, x, y, "left");
    assert.equal(reopened, undefined);
    assert.equal(manager.current, undefined);
    assert.equal(broadcasts.length, 0);
  });

  it("rejects stale option index without firing events when DOM options shift before commit", async (t) => {
    if (!browser) {
      t.skip("No local Chromium/Chrome/Edge executable available");
      return;
    }
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    t.after(() => page.close());

    await page.setContent(`
      <select id="dynamic" style="width: 180px; height: 32px;">
        <option value="a">Alpha</option>
        <option value="b">Beta</option>
      </select>
      <script>
        window.events = [];
        const sel = document.getElementById("dynamic");
        sel.addEventListener("input", () => window.events.push("input:" + sel.value));
        sel.addEventListener("change", () => window.events.push("change:" + sel.value));
      </script>
    `);

    const broadcasts: Array<SidebarBrowserSelectPopup | null> = [];
    const manager = new SidebarBrowserSelectPopupManager((popup) => broadcasts.push(popup));
    const viewer = createViewer();
    const box = await page.locator("#dynamic").boundingBox();
    assert.ok(box);

    // 1. Prepending a new option shifts index 1 from Beta -> Alpha.
    await clickCenter(page, viewer, manager, box);
    const first = broadcasts.at(-1);
    assert.ok(first !== null && first !== undefined);
    await page.evaluate(() => {
      const sel = document.getElementById("dynamic") as HTMLSelectElement;
      const inserted = document.createElement("option");
      inserted.value = "new";
      inserted.textContent = "New";
      sel.insertBefore(inserted, sel.firstChild);
      sel.selectedIndex = 0;
    });
    assert.equal(await manager.selectOption(page, first.id, 1), false);
    assert.equal(broadcasts.at(-1), null);
    assert.equal(await page.locator("#dynamic").inputValue(), "new");
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as { events: string[] }).events),
      [],
    );

    // 2. Replacing value while keeping the same label at index 1 also fails identity check.
    await clickCenter(page, viewer, manager, box);
    const second = broadcasts.at(-1);
    assert.ok(second !== null && second !== undefined);
    await page.evaluate(() => {
      const sel = document.getElementById("dynamic") as HTMLSelectElement;
      sel.options[1]!.value = "tampered";
    });
    assert.equal(await manager.selectOption(page, second.id, 1), false);
    assert.equal(broadcasts.at(-1), null);
    assert.equal(await page.locator("#dynamic").inputValue(), "new");
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as { events: string[] }).events),
      [],
    );

    // 3. Replacing label while keeping the same value at index 1 also fails identity check.
    await clickCenter(page, viewer, manager, box);
    const third = broadcasts.at(-1);
    assert.ok(third !== null && third !== undefined);
    await page.evaluate(() => {
      const sel = document.getElementById("dynamic") as HTMLSelectElement;
      sel.options[1]!.textContent = "Renamed";
    });
    assert.equal(await manager.selectOption(page, third.id, 1), false);
    assert.equal(broadcasts.at(-1), null);
    assert.equal(await page.locator("#dynamic").inputValue(), "new");
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as { events: string[] }).events),
      [],
    );
  });
});
