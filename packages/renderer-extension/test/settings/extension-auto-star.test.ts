// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { openExtensionAutoStarPrompt } from "../../src/settings/extension-auto-star.js";

afterEach(() => document.body.replaceChildren());

it("keeps the prompt open on save failure and closes after retry", async () => {
  let rejectSave!: (error: Error) => void;
  const onAnswer = vi
    .fn()
    .mockImplementationOnce(() => new Promise((_, reject) => (rejectSave = reject)))
    .mockResolvedValueOnce(undefined);
  const handle = openExtensionAutoStarPrompt({
    state: { ghAvailable: true, enabled: null, repositories: 1 },
    locale: "en",
    onAnswer,
  })!;
  const buttons = handle.root.shadowRoot!.querySelectorAll("button");
  buttons[1]!.click();
  expect([...buttons].every((button) => button.disabled)).toBe(true);
  rejectSave(new Error("offline"));
  await vi.waitFor(() =>
    expect(handle.root.shadowRoot!.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn't save. Try again.",
    ),
  );
  expect(handle.root.isConnected).toBe(true);
  expect([...buttons].every((button) => !button.disabled)).toBe(true);
  buttons[1]!.click();
  await vi.waitFor(() => expect(handle.root.isConnected).toBe(false));
});
