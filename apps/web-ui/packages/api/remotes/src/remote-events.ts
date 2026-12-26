/**
 * The one home of this application's forwarded-Host-event allowlist. Both
 * compiler faces list this file, so the Host forwarding loop and the consumer
 * `ctx.remote.$on` key face read one declaration instead of two copies that
 * could drift; `./types.ts` derives the type projection from it and stays
 * type-only.
 */

import type {} from "@deepseek-ai/dsh-api-session-controller/remote-events";
import type {} from "@deepseek-ai/dsh-permission-presets/types";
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
    /** An ephemeral next-message suggestion for one official Codex Thread Turn. */
    "codexhost/composer-suggestion"(payload: {
      threadId: string;
      sourceTurnId: string;
      text: string;
    }): void;
    "codexhost/skills/changed"(cwd?: string): void;
    /** A Role was saved or deleted on the local Host or a paired remote Peer. */
    "codexhost/roles/changed"(payload?: { hostId?: string }): void;
    /** A Group Chat room, roster, or timeline changed on the shared Host. */
    "codexhost/groups/changed"(payload?: string | { roomId?: string }): void;
    /** A scheduled task or its run history changed on the Host. */
    "codexhost/schedules/changed"(payload?: {
      scheduleId?: string;
      reason?: string;
      runId?: string;
    }): void;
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
      eventId?: string;
      tag?: string;
      sessionId?: string;
      roomId?: string;
      url?: string;
    }): void;
    /** Active Agent-collaborative sidebar browser tab summaries changed on the Host. */
    "codexhost/sidebar-browser/collab-changed"(payload: {
      tabs: readonly {
        readonly tabKey: string;
        readonly pageInstanceId: string;
        readonly collabTab: boolean;
        readonly createdByAgent: boolean;
        readonly boundThreadId?: string;
        readonly boundAgentLabel?: string;
        readonly controlMode: "idle" | "agent_driving" | "user_control";
        readonly actionText?: string;
        readonly displayUrl?: string;
        readonly title: string;
        readonly updatedAt: number;
      }[];
    }): void;
  }
}

export const API_REMOTE_FORWARDED_EVENTS = [
  { event: "codexhost/session-bound", mode: "emit" },
  { event: "codexhost/preferences-changed", mode: "emit" },
  { event: "codexhost/composer-suggestion", mode: "emit" },
  { event: "codexhost/skills/changed", mode: "emit" },
  { event: "codexhost/roles/changed", mode: "emit" },
  { event: "codexhost/groups/changed", mode: "emit" },
  { event: "codexhost/schedules/changed", mode: "emit" },
  { event: "codexhost/remote-peers/ssh/authPrompt", mode: "emit" },
  { event: "codexhost/display-settings-changed", mode: "emit" },
  { event: "codexhost/harness-inspection-changed", mode: "emit" },
  { event: "codexhost/harness/accounts/changed", mode: "emit" },
  { event: "codexhost/preferences-error", mode: "emit" },
  { event: "codexhost/notification", mode: "emit" },
  { event: "codexhost/sidebar-browser/collab-changed", mode: "emit" },
  { event: "agent-preset/selected", mode: "emit" },
  { event: "approval/request", mode: "waterfall" },
  { event: "api-session/activity", mode: "emit" },
  { event: "api-session/added", mode: "emit" },
  { event: "api-session/error", mode: "emit" },
  { event: "api-session/removed", mode: "emit" },
  { event: "api-session/status", mode: "emit" },
  { event: "commands/change", mode: "emit" },
  { event: "credentials/record-updated", mode: "emit" },
  { event: "credentials/reference-updated", mode: "emit" },
  { event: "llm/adapters-updated", mode: "emit" },
  { event: "permission-presets/catalog-changed", mode: "emit" },
  { event: "settings/document-updated", mode: "emit" },
  { event: "user-questions/request", mode: "waterfall" },
] as const satisfies readonly TypertForwardableEventEntry[];
