import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { RealtimeVoiceButton, type RealtimeVoiceFace } from "./RealtimeVoiceButton.tsx";
import { RealtimeVoice } from "./realtime-voice.ts";

export function registerRealtimeVoice(ctx: Context): void {
  const realtimeVoice = new RealtimeVoice();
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
    if (realtimeVoice.snapshot() === "idle" && !canUseRealtimeVoice(id)) return;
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
    window.addEventListener("pagehide", realtimeVoice.stop);
    return () => {
      window.removeEventListener("pagehide", realtimeVoice.stop);
      realtimeVoice.stop();
    };
  }, "ui-codexhost: release realtime voice");

  ctx.inject(["conversation"], (scope) => {
    scope.effect(
      () =>
        scope.inputTriggers.registerSource({
          trigger: "/",
          submitAliases: ["\\"],
          name: "codexhost-realtime-voice",
          launcher: "command",
          showGroupTitle: false,
          candidates: async ({ sessionId }, { query }) => {
            if (!canUseRealtimeVoice(sessionId) || !"voice".startsWith(query.toLowerCase()))
              return [];
            return [{ name: "voice", label: tVoice("realtimeVoice.start"), showAlias: true }];
          },
          onPick: ({ session }) => {
            toggleRealtimeVoice(session.sessionId);
            return { text: "" };
          },
          matchEnter: async ({ sessionId }, line, _signal, envelope) => {
            if (line !== "/voice" || !canUseRealtimeVoice(sessionId)) return undefined;
            if (envelope.attachments) throw new Error(tVoice("realtimeVoice.attachments"));
            input(sessionId)?.setDraft("");
            toggleRealtimeVoice(sessionId);
            return "handled";
          },
        }),
      "ui-codexhost: realtime voice command",
    );
    scope.slots.inject("conversation.input.right", () =>
      scope.slots.register(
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
  });
}
