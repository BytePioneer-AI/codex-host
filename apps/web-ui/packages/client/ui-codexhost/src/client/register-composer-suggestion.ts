import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-api-remotes/client";
import type {} from "@deepseek-ai/dsh-api-session-controller/client";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type {} from "@deepseek-ai/dsh-client-ui-slots";
import {
  COMPOSER_SUGGESTION_EVENT,
  HARNESS_ACCOUNTS_CHANGED_METHOD,
} from "@codexhost/shared-contracts/constants";
import { ComposerSuggestion, ComposerSuggestionSetting } from "./ComposerSuggestion.tsx";
import {
  clearAllComposerSuggestions,
  composerSuggestionsEnabled,
  reportComposerSuggestionSwitch,
  setComposerSuggestion,
} from "./composer-suggestions.ts";

/** Wires the inline next-step suggestion event stream, slot, and Settings row. */
export function registerComposerSuggestion(ctx: ClientContext, namespace: "codexhostImport"): void {
  ctx.effect(
    () =>
      ctx.remote.$on(COMPOSER_SUGGESTION_EVENT, (payload) => {
        if (composerSuggestionsEnabled()) setComposerSuggestion(payload);
      }),
    "ui-codexhost: composer suggestion event",
  );
  ctx.effect(
    () => reportComposerSuggestionSwitch(),
    "ui-codexhost: report the composer suggestion switch",
  );
  ctx.effect(
    () =>
      ctx.on("connection/reset", () => {
        clearAllComposerSuggestions();
      }),
    "ui-codexhost: clear composer suggestions on reconnect",
  );
  ctx.effect(
    () =>
      ctx.remote.$on(HARNESS_ACCOUNTS_CHANGED_METHOD, (payload?: { harnessId?: string }) => {
        if (payload?.harnessId === undefined || payload.harnessId === "codex") {
          clearAllComposerSuggestions();
        }
      }),
    "ui-codexhost: clear composer suggestions on account change",
  );
  ctx.slots.inject("conversation.input.suggestion", () =>
    ctx.slots.register(
      {
        name: "conversation.input.suggestion",
        locale: namespace,
      },
      ComposerSuggestion,
    ),
  );
  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "codexhost.composer-suggestions",
        order: 22,
        locale: namespace,
      },
      ComposerSuggestionSetting,
    ),
  );
}
