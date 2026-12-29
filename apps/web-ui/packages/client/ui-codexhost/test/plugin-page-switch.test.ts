import { describe, expect, it } from "vitest";
import type { HostExtensionInstallation } from "@codexhost/shared-contracts";
import { shouldHoldView } from "../src/client/use-plugin-page-switch.ts";

const page = (id: string, activationId = "first") =>
  ({ id, activationId, digest: `${id}-${activationId}` }) as HostExtensionInstallation;

describe("shouldHoldView", () => {
  const notes = page("notes");
  const relay = page("relay");

  it.each([
    ["the plugin center while a page mounts", null, notes, [notes]],
    ["a page while another one mounts", relay, notes, [relay, notes]],
    ["a page the Host has listed again", relay, notes, [{ ...relay }, notes]],
  ])("keeps %s", (_name, shown, selected, pages) => {
    expect(shouldHoldView(shown, selected, pages)).toBe(true);
  });

  it.each([
    ["going back to the plugin center", relay, null, [relay]],
    ["a page gets a new activation", relay, page("relay", "second"), [page("relay", "second")]],
    ["the shown page was disabled", relay, notes, [notes]],
    ["the shown page was updated", relay, notes, [page("relay", "second"), notes]],
  ])("switches at once when %s", (_name, shown, selected, pages) => {
    expect(shouldHoldView(shown, selected, pages)).toBe(false);
  });
});
