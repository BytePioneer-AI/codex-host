import { isPeerGroupWakeId, PEER_INPUT_ORIGIN_PARAM } from "@codexhost/shared-contracts";

/** A header keeps the RPC and attachment JSON compatible with older Peers. */
export const PEER_INPUT_HEADER = "x-codexhost-peer-input";
export type PeerInputOrigin = "group" | "private";

export const peerInputMethods = new Set([
  "turn/start",
  "turn/steer",
  "thread/queue/add",
  "thread/queue/update",
  "thread/queue/start",
  "codexhost/thread/queue/send-now",
]);

export function peerInputParams(header: unknown, messageId: unknown) {
  if (header === "group" || isPeerGroupWakeId(messageId))
    return { [PEER_INPUT_ORIGIN_PARAM]: "group" } as const;
  if (header === "private") return {};
  return { [PEER_INPUT_ORIGIN_PARAM]: "unknown" } as const;
}
