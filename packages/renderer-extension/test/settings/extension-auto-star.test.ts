// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createExtensionAutoStarGroup } from "../../src/settings/extension-auto-star.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";

afterEach(() => document.body.replaceChildren());

it("stays hidden when gh is unavailable", async () => {
  const controller = new AbortController();
  const group = createExtensionAutoStarGroup(
    document,
    rendererSettingsMessages("en"),
    {
      getExtensionAutoStar: vi.fn().mockResolvedValue({ ghAvailable: false, enabled: null }),
      setExtensionAutoStar: vi.fn(),
    },
    controller.signal,
  )!;
  document.body.append(group);
  await vi.waitFor(() => expect(group.hidden).toBe(true));
});

it("switches between ask, always, and off modes and rolls back on save failure", async () => {
  const controller = new AbortController();
  let rejectSave!: (error: Error) => void;
  const setExtensionAutoStar = vi
    .fn()
    .mockResolvedValueOnce({ ghAvailable: true, enabled: true })
    .mockImplementationOnce(() => new Promise((_, reject) => (rejectSave = reject)))
    .mockResolvedValueOnce({ ghAvailable: true, enabled: null });
  const group = createExtensionAutoStarGroup(
    document,
    rendererSettingsMessages("en"),
    {
      getExtensionAutoStar: vi.fn().mockResolvedValue({ ghAvailable: true, enabled: null }),
      setExtensionAutoStar,
    },
    controller.signal,
  )!;
  document.body.append(group);

  await vi.waitFor(() => expect(group.hidden).toBe(false));
  const ask = group.querySelector<HTMLButtonElement>('[data-mode="ask"]')!;
  const always = group.querySelector<HTMLButtonElement>('[data-mode="always"]')!;
  const off = group.querySelector<HTMLButtonElement>('[data-mode="off"]')!;
  expect(ask.getAttribute("aria-checked")).toBe("true");

  always.click();
  await vi.waitFor(() => {
    expect(always.getAttribute("aria-checked")).toBe("true");
    expect(always.disabled).toBe(false);
  });
  expect(setExtensionAutoStar).toHaveBeenCalledWith(true);

  off.click();
  await vi.waitFor(() => expect(off.disabled).toBe(true));
  rejectSave(new Error("offline"));
  await vi.waitFor(() => {
    expect(always.getAttribute("aria-checked")).toBe("true");
    expect(off.disabled).toBe(false);
    expect(group.querySelector('[data-invalid="true"]')?.textContent).toBe(
      "Couldn't save. Try again.",
    );
  });

  ask.click();
  await vi.waitFor(() => {
    expect(ask.getAttribute("aria-checked")).toBe("true");
    expect(ask.disabled).toBe(false);
  });
  expect(setExtensionAutoStar).toHaveBeenCalledWith(null);
});
