import { expect, test } from "vitest";
import { MAX_PAST_NOTIFICATIONS, rememberPastNotification } from "../src/session.js";

test("keeps the remembered notification ID set within its cap", () => {
  const remembered = new Set<string>();
  for (let i = 0; i < MAX_PAST_NOTIFICATIONS + 5; i++)
    rememberPastNotification(remembered, `key-${i}`);
  expect(remembered.size).toBe(MAX_PAST_NOTIFICATIONS);
  // Oldest entries are evicted first.
  expect(remembered.has("key-0")).toBe(false);
  expect(remembered.has("key-1")).toBe(false);
  expect(remembered.has(`key-${MAX_PAST_NOTIFICATIONS + 4}`)).toBe(true);
});

test("still deduplicates repeated notification IDs", () => {
  const remembered = new Set<string>();
  rememberPastNotification(remembered, "message:one");
  rememberPastNotification(remembered, "tool:one");
  rememberPastNotification(remembered, "message:one");
  rememberPastNotification(remembered, "tool:one");
  expect([...remembered].sort()).toEqual(["message:one", "tool:one"]);
});
