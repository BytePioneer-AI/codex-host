import { hostThreadIdSchema } from "@codexhost/shared-contracts";
import type { ChHostClient } from "../ch-host-client.ts";
import { requestOf } from "../store.ts";
import { RpcError, type RpcRegistry } from "../transport.ts";

export function registerRealtimeVoice<
  Draft extends { canonicalId?: string | undefined; selection: { provider: string } },
>(
  rpc: RpcRegistry,
  host: ChHostClient,
  drafts: ReadonlyMap<string, Draft>,
  commit: (draft: Draft) => Promise<string>,
): void {
  for (const action of ["start", "stop"] as const) {
    rpc.register(`codexhost/realtimeVoice/${action}`, async (args, context) => {
      const request = requestOf<{ sessionId?: unknown; voiceSessionId?: unknown; sdp?: unknown }>(
        args,
      );
      const session = hostThreadIdSchema.safeParse(request?.sessionId);
      const { voiceSessionId, sdp } = request ?? {};
      if (
        !session.success ||
        typeof voiceSessionId !== "string" ||
        !/^[\da-f-]{36}$/iu.test(voiceSessionId) ||
        (action === "start" && (typeof sdp !== "string" || !sdp || sdp.length > 64 * 1024))
      )
        throw new RpcError("voice/invalid", "Invalid voice session request.");
      if (!host.realtime)
        throw new RpcError("voice/unavailable", "Voice requires a local Codex Host connection.");
      const draft = drafts.get(session.data);
      let threadId: string = draft?.canonicalId ?? session.data;
      if (draft && !draft.canonicalId) {
        if (action === "stop") return {};
        if (draft.selection.provider !== "codex")
          throw new RpcError("voice/unavailable", "Voice requires a Codex conversation.");
        threadId = await commit(draft);
      }
      const params = { threadId, voiceSessionId };
      if (action === "stop") return host.request("thread/realtime/stop", params);
      if (context.signal?.aborted) return {};
      try {
        return await host.request("thread/realtime/start", { ...params, sdp }, 45_000);
      } finally {
        if (context.signal?.aborted)
          await host.request("thread/realtime/stop", params).catch(() => undefined);
      }
    });
  }
}
