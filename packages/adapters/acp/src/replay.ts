import type { SessionNotification } from "@agentclientprotocol/sdk";

export type AcpReplayUserChunk = SessionNotification & {
  update: Extract<SessionNotification["update"], { sessionUpdate: "user_message_chunk" }>;
};

export interface AcpReplayTurn {
  userChunks: AcpReplayUserChunk[];
  updates: SessionNotification[];
}

/** Consecutive user chunks form one turn by default. Supply a boundary predicate when native history exposes turn boundaries. */
export function groupReplayTurns(
  notifications: readonly SessionNotification[],
  startsTurn: (chunk: AcpReplayUserChunk, previous: Readonly<AcpReplayTurn>) => boolean = (
    _chunk,
    previous,
  ) => previous.updates.length > 0,
): AcpReplayTurn[] {
  const groups: AcpReplayTurn[] = [];
  let current: AcpReplayTurn | undefined;
  for (const notification of notifications) {
    if (notification.update.sessionUpdate === "user_message_chunk") {
      const chunk = { ...notification, update: notification.update };
      if (!current || startsTurn(chunk, current)) {
        current = { userChunks: [], updates: [] };
        groups.push(current);
      }
      current.userChunks.push(chunk);
    } else {
      current?.updates.push(notification);
    }
  }
  return groups;
}
