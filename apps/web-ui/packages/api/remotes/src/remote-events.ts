/**
 * The one home of this application's forwarded-Host-event allowlist. Both
 * compiler faces list this file, so the Host forwarding loop and the consumer
 * `ctx.remote.$on` key face read one declaration instead of two copies that
 * could drift; `./types.ts` derives the type projection from it and stays
 * type-only.
 */

import type {} from "@deepseek-ai/dsh-api-session-controller/remote-events";
import type {} from "@deepseek-ai/dsh-deepseek-account/types";
import type {} from "@deepseek-ai/dsh-permission-presets/types";
import type {} from "@deepseek-ai/dsh-plugin-manager/types";
import type {} from "@deepseek-ai/dsh-schedule/client";
import type { TypertForwardableEventEntry } from "@deepseek-ai/dsh-typert-protocol";

/**
 * Host events this application forwards without renaming. The explicit mode is
 * both the Host dispatch strategy and the legal key set of `ctx.remote.$on`.
 */
declare module "@deepseek-ai/cordis" {
  interface Events {
    /** Replace a browser-only draft with the canonical Thread returned by the existing CH Host. */
    "codexhost/session-bound"(draftId: string, threadId: string): void;
    "codexhost/preferences-changed"(): void;
    "codexhost/skills/changed"(cwd?: string): void;
    /** A Role was saved or deleted on the local Host or a paired remote Peer. */
    "codexhost/roles/changed"(payload?: { hostId?: string }): void;
    /** A Group Chat room, roster, or timeline changed on the shared Host. */
    "codexhost/groups/changed"(payload?: string | { roomId?: string }): void;
    /** Interactive SSH authentication prompt emitted while connecting/installing an SSH peer. */
    "codexhost/remote-peers/ssh/authPrompt"(payload: {
      promptId: string;
      sessionId?: string;
      peerId?: string;
      host: string;
      kind: "host-key" | "password" | "passphrase" | "otp" | "generic";
      prompt: string;
      echo: boolean;
    }): void;
    "codexhost/display-settings-changed"(): void;
    "codexhost/harness-inspection-changed"(): void;
    /** A Harness Account snapshot was refreshed on the Host; re-read it without forcing a probe. */
    "codexhost/harness/accounts/changed"(payload?: { harnessId?: string }): void;
    "codexhost/preferences-error"(message: string): void;
    "codexhost/notification"(message: {
      kind: "turn" | "approval" | "question" | "error" | "test";
      title: string;
      body: string;
      tag?: string;
      sessionId?: string;
      roomId?: string;
      url?: string;
    }): void;
  }
}

export const API_REMOTE_FORWARDED_EVENTS = [
  { event: "codexhost/session-bound", mode: "emit" },
  { event: "codexhost/preferences-changed", mode: "emit" },
  { event: "codexhost/skills/changed", mode: "emit" },
  { event: "codexhost/roles/changed", mode: "emit" },
  { event: "codexhost/groups/changed", mode: "emit" },
  { event: "codexhost/remote-peers/ssh/authPrompt", mode: "emit" },
  { event: "codexhost/display-settings-changed", mode: "emit" },
  { event: "codexhost/harness-inspection-changed", mode: "emit" },
  { event: "codexhost/harness/accounts/changed", mode: "emit" },
  { event: "codexhost/preferences-error", mode: "emit" },
  { event: "codexhost/notification", mode: "emit" },
  { event: "agent-preset/selected", mode: "emit" },
  { event: "approval/request", mode: "waterfall" },
  { event: "api-session/activity", mode: "emit" },
  { event: "api-session/added", mode: "emit" },
  { event: "api-session/error", mode: "emit" },
  { event: "api-session/removed", mode: "emit" },
  { event: "api-session/status", mode: "emit" },
  { event: "commands/change", mode: "emit" },
  { event: "deepseek-account/session-expired", mode: "emit" },
  { event: "deepseek-account/model-sign-in-required", mode: "emit" },
  { event: "credentials/record-updated", mode: "emit" },
  { event: "credentials/reference-updated", mode: "emit" },
  { event: "goal/activation-changed", mode: "emit" },
  { event: "cordis/request-run", mode: "emit" },
  { event: "cordis/request-run-resolved", mode: "emit" },
  { event: "cordis/dynamic-package", mode: "emit" },
  { event: "cordis/dynamic-retract", mode: "emit" },
  { event: "cordis/inspect-query", mode: "emit" },
  { event: "cordis/inspect-query-resolved", mode: "emit" },
  { event: "llm/adapters-updated", mode: "emit" },
  { event: "permission-presets/catalog-changed", mode: "emit" },
  { event: "plugin-manager/changed", mode: "emit" },
  { event: "plugin-manager/install-log", mode: "emit" },
  { event: "plugin-manager/install-state", mode: "emit" },
  { event: "settings/document-updated", mode: "emit" },
  { event: "schedule/changed", mode: "emit" },
  { event: "user-questions/request", mode: "waterfall" },
] as const satisfies readonly TypertForwardableEventEntry[];
