import { expect, it } from "vitest";
import { canUseSuggestion, type Ready } from "../src/client/composer-suggestions.ts";

it("accepts the visible text after cache expiry, but only for the same active account and turn", () => {
  const source = { scope: "account", sourceTurnId: "completed" };
  const visible: Ready = {
    ...source,
    status: "ready",
    text: "Can you show an example?",
    revision: 1,
  };
  expect(canUseSuggestion(visible, { ...source, status: "idle" })).toBe(true);
  expect(canUseSuggestion(visible, { ...visible, text: "Another option", revision: 2 })).toBe(true);
  expect(canUseSuggestion(visible, { ...visible, scope: "another" })).toBe(false);
  expect(canUseSuggestion(visible, { ...visible, sourceTurnId: "new" })).toBe(false);
  expect(canUseSuggestion(visible, { status: "busy" })).toBe(false);
  expect(canUseSuggestion(visible, { ...source, status: "pending", revision: 2 })).toBe(false);
});
