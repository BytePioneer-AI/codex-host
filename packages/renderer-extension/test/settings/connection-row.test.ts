// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import {
  createConnectionRowView,
  type ConnectionListItem,
} from "../../src/settings/connection-row.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";

function makeItem(code: string, message: string): ConnectionListItem {
  return {
    key: "agent:kimi-code",
    name: "Kimi Code",
    availability: "unavailable",
    error: { code, message, retryable: false },
  };
}

describe("createConnectionRowView compact status expression", () => {
  it("lets keyboard users open an unselected error row until the error clears", () => {
    const view = createConnectionRowView(document, rendererSettingsMessages("en"), false);
    const ready: ConnectionListItem = {
      key: "agent:kimi-code",
      name: "Kimi Code",
      availability: "ready",
      error: null,
    };
    let selections = 0;
    const select = () => {
      selections += 1;
    };
    view.update(ready, false, select, null);
    expect(view.element.tabIndex).toBe(-1);
    view.update(makeItem("authenticationRequired", "Sign in required"), false, select, null);
    expect(view.element.tabIndex).toBe(0);
    for (const key of ["Enter", " "]) {
      view.element.dispatchEvent(new KeyboardEvent("keydown", { key }));
    }
    expect(selections).toBe(2);
    view.update(ready, false, select, null);
    expect(view.element.tabIndex).toBe(-1);
  });

  it("shows compact status dot for ready rows and short readable text for login/config/failure states without redundant view-error buttons", () => {
    const messages = rendererSettingsMessages("zh-CN");
    const view = createConnectionRowView(document, messages, false);
    const select = () => undefined;

    view.update(
      { key: "agent:kimi-code", name: "Kimi Code", availability: "ready", error: null },
      false,
      select,
      null,
    );
    const readyStatus = view.element.querySelector<HTMLElement>(".settings-connection-row__status");
    expect(readyStatus?.dataset.connectionStatusCompact).toBe("true");
    expect(readyStatus?.getAttribute("aria-label")).toBe(messages.connectionStatusReady);
    expect(view.element.querySelector(".settings-connection-view-error")).toBeNull();

    view.update(makeItem("authenticationRequired", "Sign in required"), false, select, null);
    const loginStatus = view.element.querySelector<HTMLElement>(".settings-connection-row__status");
    expect(loginStatus?.dataset.connectionStatusCompact).toBe("false");
    expect(loginStatus?.textContent).toBe(messages.connectionLoginRequired);
    expect(view.element.querySelector(".settings-connection-view-error")).toBeNull();

    view.update(makeItem("configurationRequired", "Provider missing"), false, select, null);
    expect(loginStatus?.dataset.connectionStatusCompact).toBe("false");
    expect(loginStatus?.textContent).toBe(messages.connectionConfigurationRequired);

    view.update(makeItem("processExited", "exited with code 1"), false, select, null);
    expect(loginStatus?.dataset.connectionStatusCompact).toBe("false");
    expect(loginStatus?.textContent).toBe(messages.connectionStatusError);

    const enMessages = rendererSettingsMessages("en");
    const enView = createConnectionRowView(document, enMessages, false);
    enView.update(makeItem("authenticationRequired", "Sign in required"), false, select, null);
    const enStatus = enView.element.querySelector<HTMLElement>(".settings-connection-row__status");
    expect(enStatus?.dataset.connectionStatusCompact).toBe("false");
    expect(enStatus?.textContent).toBe(enMessages.connectionLoginRequired);
    expect(enView.element.querySelector(".settings-connection-view-error")).toBeNull();
  });
});
