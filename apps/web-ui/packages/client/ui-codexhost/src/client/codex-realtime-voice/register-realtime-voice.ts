import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  RealtimeVoiceButton,
  RealtimeVoiceEndAction,
  type RealtimeVoiceFace,
} from "./RealtimeVoiceButton.tsx";
import type { RealtimeVoice } from "./realtime-voice.ts";

export function registerRealtimeVoice(ctx: Context, realtimeVoice: RealtimeVoice): void {
  const canUseRealtimeVoice = (id: SessionId) => {
    const row = ctx.sessions.list.getSnapshot().byId[id];
    const projection = row?.projectionValues;
    const harness =
      (row?.blank ? projection?.modelSelection?.next?.provider : undefined) ??
      projection?.harnessIdentity?.id;
    return (
      navigator.mediaDevices?.getUserMedia !== undefined &&
      typeof RTCPeerConnection !== "undefined" &&
      harness === "codex" &&
      (projection?.threadReference?.hostId ?? "local") === "local" &&
      ctx.sessions.subagentAddress(id) === undefined
    );
  };
  const tVoice = ctx.locale.bind("codexhostImport");
  const input = (id: SessionId) => {
    const scope = ctx.sessions.scope(id);
    return scope?.get("conversation")?.input.for(scope);
  };
  const toggleRealtimeVoice = (id: SessionId) => {
    if (realtimeVoice.snapshot(id).phase === "idle" && !canUseRealtimeVoice(id)) return;
    realtimeVoice.toggle(id, (error) => {
      const text =
        error instanceof Error && error.name === "NotAllowedError"
          ? tVoice("realtimeVoice.permission")
          : tVoice("realtimeVoice.failed");
      input(id)?.notify("error", text);
      if (error) console.warn("[codexhost] Voice connection:", error);
    });
  };
  ctx.effect(() => {
    const list = ctx.sessions.list;
    let previous = list.getSnapshot().byId;
    const unsubscribe = list.subscribe(() => {
      const current = list.getSnapshot().byId;
      // The new main view can be retained before the previous view is released.
      const selected = Object.values(current).find(
        (row) => (row.retainedBy.mainView ?? 0) > 0 && !previous[row.id]?.retainedBy.mainView,
      );
      if (selected) realtimeVoice.selectSession(selected.id);
      else if (!Object.values(current).some((row) => row.retainedBy.mainView)) {
        const released = Object.values(previous).find((row) => row.retainedBy.mainView);
        // Binding may already have moved the call away from the released draft.
        if (released) realtimeVoice.stopSession(released.id);
      }
      previous = current;
    });
    window.addEventListener("pagehide", realtimeVoice.stop);
    return () => {
      unsubscribe();
      window.removeEventListener("pagehide", realtimeVoice.stop);
      realtimeVoice.stop();
    };
  }, "ui-codexhost: release realtime voice");

  ctx.slots.inject("conversation.input.right", () =>
    ctx.slots.register(
      {
        name: "conversation.input.right",
        id: "codexhost.realtime-voice",
        locale: "codexhostImport",
        inject: (): RealtimeVoiceFace => ({
          realtimeVoice,
          canUseRealtimeVoice,
          toggleRealtimeVoice,
        }),
      },
      RealtimeVoiceButton,
    ),
  );
  ctx.slots.inject("conversation.input.emptyAction", () =>
    ctx.slots.register(
      {
        name: "conversation.input.emptyAction",
        id: "codexhost.realtime-voice-end",
        locale: "codexhostImport",
        inject: () => ({ realtimeVoice }),
      },
      RealtimeVoiceEndAction,
    ),
  );
}
