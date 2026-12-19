import { expect, it, vi } from "vitest";
import {
  canUseSuggestion,
  setSuggestionsEnabled,
  suggestionRequest,
  suggestionsEnabled,
  type Ready,
} from "../src/client/composer-suggestions.ts";

it("keeps automatic sampling opt-in across upgrades and setting changes", () => {
  let saved: string | null = null;
  vi.stubGlobal("localStorage", {
    getItem: () => saved,
    setItem: (_key: string, value: string) => {
      saved = value;
    },
  });
  try {
    for (const value of [null, "off", "manual", "unknown"]) {
      saved = value;
      expect(suggestionsEnabled()).toBe(false);
    }
    saved = "auto";
    expect(suggestionsEnabled()).toBe(true);
    setSuggestionsEnabled(false);
    expect(suggestionsEnabled()).toBe(false);
    setSuggestionsEnabled(true);
    expect(suggestionsEnabled()).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("only retries an empty or failed prediction on an explicit menu pick", () => {
  const source = { scope: "account", sourceTurnId: "completed" };
  const idle = { ...source, status: "idle" } as const;
  for (const manual of [false, true]) {
    expect(suggestionRequest("thread", idle, manual)).toEqual({
      threadId: "thread",
      action: "generate",
      ...source,
    });
    for (const status of ["failed", "skipped"] as const) {
      const previous = { ...source, status, revision: 7 };
      expect(suggestionRequest("thread", previous, manual)).toEqual(
        manual ? { threadId: "thread", action: "retry", ...source, revision: 7 } : undefined,
      );
    }
    expect(
      suggestionRequest(
        "thread",
        { ...source, status: "ready", text: "Draft", revision: 2 },
        manual,
      ),
    ).toBeUndefined();
    expect(
      suggestionRequest("thread", { ...source, status: "pending", revision: 2 }, manual),
    ).toBeUndefined();
    expect(suggestionRequest("thread", { status: "stale" }, manual)).toBeUndefined();
  }
});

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
