import { expect, it } from "vitest";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { headerIndicator } from "../src/client/header-indicator.ts";

it("shows unread rooms on the collapsed sidebar without masking pending sessions", () => {
  const id = SessionId("task");
  const sessions = [{ id, blank: false, retainedBy: {} }];
  const unread = [{ hasUnreadMessages: true }];
  const statuses = new Map([
    [id, { completionUnread: true, pendingInteraction: { kind: "approval" } }],
  ]);
  expect(
    headerIndicator(sessions, new Map(), [], [{}, { hasUnreadMessages: false }]),
  ).toBeUndefined();
  expect(headerIndicator(sessions, new Map(), [], unread)).toBe("done");
  expect(headerIndicator(sessions, statuses, [], unread)).toBe("warning");
  expect(headerIndicator(sessions, statuses, [id], unread)).toBe("done");
  expect(
    headerIndicator([{ ...sessions[0]!, retainedBy: { mainView: 1 } }], statuses, [], []),
  ).toBeUndefined();
  expect(headerIndicator(sessions, new Map([[id, { completionUnread: true }]]), [], [])).toBe(
    "done",
  );
});
