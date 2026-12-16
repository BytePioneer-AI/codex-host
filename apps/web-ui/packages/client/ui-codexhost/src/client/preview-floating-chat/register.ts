/** Registration of the fullscreen Preview Floating Chat overlay in `shell.overlay`. */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import {
  en as previewFloatingChatEn,
  PREVIEW_FLOATING_CHAT_LOCALE_NS,
  zh as previewFloatingChatZh,
} from "./locales.ts";
import { PreviewFloatingChat, type PreviewFloatingChatInjected } from "./PreviewFloatingChat.tsx";

export function registerPreviewFloatingChat(ctx: ClientContext): void {
  ctx.effect(
    () =>
      ctx.locale.register(PREVIEW_FLOATING_CHAT_LOCALE_NS, {
        zh: previewFloatingChatZh,
        en: previewFloatingChatEn,
      }),
    "ui-codexhost: preview-floating-chat dictionaries",
  );

  ctx.inject(["sidebarRight", "uiSession"], (scope) => {
    const t = ctx.locale.bind(PREVIEW_FLOATING_CHAT_LOCALE_NS);

    const sendMessage = async (sessionId: SessionId, text: string): Promise<void> => {
      const binding = scope.sessions.binding(sessionId);
      if (binding === undefined) {
        throw new Error(t("composer.sessionUnavailable"));
      }
      const submission = binding.session.beginSubmission({
        mode: "queue",
        text,
        attachments: [],
      });
      try {
        const result = await binding.session.prompt(
          [{ type: "text", text }],
          "queue",
          undefined,
          submission.requestId,
        );
        if (!result.ok) {
          submission.abandon();
          throw new Error(result.error.message || result.error.code);
        }
      } catch (error) {
        submission.abandon();
        throw error;
      }
    };

    const stopSession = async (sessionId: SessionId): Promise<void> => {
      const binding = scope.sessions.binding(sessionId);
      if (binding === undefined) {
        throw new Error(t("composer.sessionUnavailable"));
      }
      const result = await binding.session.cancel();
      if (!result.ok) {
        throw new Error(result.error.message || result.error.code);
      }
    };

    scope.slots.inject("shell.overlay", () =>
      scope.slots.register(
        {
          name: "shell.overlay",
          id: "codexhost.preview-floating-chat",
          order: 540,
          locale: PREVIEW_FLOATING_CHAT_LOCALE_NS,
          inject: (): PreviewFloatingChatInjected => ({
            rightbarExpanded: scope.sidebarRight.expanded,
            rightbarMountedSession: scope.sidebarRight.mounted,
            getSessionBinding: (sessionId) => scope.sessions.binding(sessionId),
            sendMessage,
            stopSession,
            markSessionRead: (sessionId) => {
              scope.uiSession.markCompletionsRead([sessionId]);
            },
          }),
        },
        PreviewFloatingChat,
      ),
    );
  });
}
