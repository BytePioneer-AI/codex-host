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

describe("createConnectionRowView action button label", () => {
  it("uses View details for login/config states and View error for failures, updating cached button", () => {
    const messages = rendererSettingsMessages("zh-CN");
    const view = createConnectionRowView(document, messages, false);
    const select = () => undefined;

    view.update(makeItem("authenticationRequired", "Sign in required"), false, select, null);
    expect(view.element.querySelector(".settings-connection-view-error")?.textContent).toBe(
      messages.connectionViewDetails,
    );

    view.update(makeItem("configurationRequired", "Provider missing"), false, select, null);
    expect(view.element.querySelector(".settings-connection-view-error")?.textContent).toBe(
      messages.connectionViewDetails,
    );

    view.update(makeItem("processExited", "exited with code 1"), false, select, null);
    expect(view.element.querySelector(".settings-connection-view-error")?.textContent).toBe(
      messages.connectionViewError,
    );

    const enMessages = rendererSettingsMessages("en");
    const enView = createConnectionRowView(document, enMessages, false);
    enView.update(makeItem("authenticationRequired", "Sign in required"), false, select, null);
    expect(enView.element.querySelector(".settings-connection-view-error")?.textContent).toBe(
      "View details",
    );
  });
});
