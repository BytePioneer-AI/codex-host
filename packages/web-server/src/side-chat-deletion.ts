import { EXTERNAL_SIDE_CHAT_DELETE_METHOD } from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { RpcError } from "./transport.ts";

interface Target {
  parentId: string;
  childId: string;
  external: boolean;
  archived: boolean;
}

/** Older Hosts accept thread/delete even when an external Side Chat just became busy.
 * Keep the guard inseparable from the write, including after a reconnect. */
export async function deleteSideChat(
  host: ChHostClient,
  { parentId, childId, external, archived }: Target,
  mode: "check" | "delete",
): Promise<void> {
  if (!external) {
    if (mode === "delete") await host.request("thread/delete", { threadId: childId });
    return;
  }
  const unavailable = () =>
    new RpcError(
      "side-chat/guard-unavailable",
      "Update the Host before deleting external Side Chats.",
    );
  try {
    const result = await host.request<{ ready?: boolean; deleted?: boolean }>(
      EXTERNAL_SIDE_CHAT_DELETE_METHOD,
      { threadId: childId, parentId, archived, mode },
    );
    if (mode === "check" && result?.ready !== true) throw unavailable();
    if (mode === "delete" && result?.deleted !== true)
      throw new RpcError("side-chat/unconfirmed", "Side Chat deletion was not confirmed.");
  } catch (error) {
    if (error instanceof RpcError && "hostCode" in error.details) {
      if (error.details.hostCode === -32601) throw unavailable();
      if (error.details.hostCode === -32072)
        throw new RpcError(
          "side-chat/busy",
          "Stop the Side Chat and resolve queued messages first.",
        );
    }
    throw error;
  }
}
