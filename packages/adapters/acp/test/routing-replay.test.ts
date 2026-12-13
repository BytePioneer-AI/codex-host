import type { SessionNotification } from "@agentclientprotocol/sdk";
import { AcpSessionRouter, groupReplayTurns } from "@codexhost/adapter-acp";
import { expect, test } from "vitest";

const chunk = (
  sessionUpdate: "user_message_chunk" | "agent_message_chunk",
  text: string,
  sessionId = "session",
): SessionNotification => ({
  sessionId,
  update: { sessionUpdate, content: { type: "text", text } },
});
const idle: SessionNotification = {
  sessionId: "session",
  update: { sessionUpdate: "available_commands_update", availableCommands: [] },
};

test("routes matching notifications by mode and signals bounded replay overflow", () => {
  const idleUpdates: SessionNotification[] = [];
  const activeUpdates: SessionNotification[] = [];
  const router = new AcpSessionRouter({
    sessionId: "session",
    maxReplayNotifications: 1,
    onIdleUpdate: (note) => {
      idleUpdates.push(note);
    },
  });
  const first = chunk("user_message_chunk", "Input");
  const reply = chunk("agent_message_chunk", "Reply");
  const other = chunk("agent_message_chunk", "foreign", "other");
  router.startReplay();
  router.update(other);
  router.update(first);
  expect(router.replayOverflow).toBe(false);
  router.update(reply);
  expect(router.replay).toEqual([first]);
  expect(router.replayOverflow).toBe(true);
  expect(router.takeReplay()).toEqual([first]);
  expect(router.replay).toEqual([]);
  expect(router.replayOverflow).toBe(false);
  router.startTurn((note) => {
    activeUpdates.push(note);
  });
  router.update(other);
  router.update(reply);
  router.update(idle);
  expect(activeUpdates).toEqual([reply, idle]);
  router.setIdle();
  router.update(other);
  router.update(idle);
  expect(idleUpdates).toEqual([idle]);
  router.startReplay();
  expect(router.replay).toEqual([]);
  expect(router.replayOverflow).toBe(false);
});

test("groups native user chunks, retains metadata, and accepts native turn boundaries", () => {
  const first = { ...chunk("user_message_chunk", "first"), _meta: { nativeId: "original" } };
  const rest = chunk("user_message_chunk", " piece");
  const reply = chunk("agent_message_chunk", "reply");
  const next = chunk("user_message_chunk", "next");
  const transcript = [idle, first, rest, reply, next];
  expect(groupReplayTurns(transcript)).toEqual([
    { userChunks: [first, rest], updates: [reply] },
    { userChunks: [next], updates: [] },
  ]);
  expect(groupReplayTurns(transcript, () => true)).toEqual([
    { userChunks: [first], updates: [] },
    { userChunks: [rest], updates: [reply] },
    { userChunks: [next], updates: [] },
  ]);
});
