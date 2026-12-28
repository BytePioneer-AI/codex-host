/**
 * Durable command event vocabulary and the registry's Cordis event
 * declaration, shared with type-only consumers. Client-safe: nothing here
 * reaches a Host-only symbol, so a Client compilation face reads the same
 * `commands/change` signature the Host emits.
 *
 * @module @deepseek-ai/dsh-commands/types
 */

import type { SessionId, SessionSeq } from "@deepseek-ai/dsh-session/types";
import type { CommandDefinitionId, CommandId } from "./brand.ts";
import type { EncodedImageAttachment } from "@deepseek-ai/dsh-attachment/types";

/** One browser-submitted command attachment: encoded image input or a staged file receipt. */
export type CommandSubmitAttachment =
  | ({ readonly type: "image" } & EncodedImageAttachment)
  | { readonly type: "file"; readonly receiptId: string };

/** Immutable metadata for a command's optional unstructured input. */
export interface CommandInputDescriptor {
  /** Placeholder shown before the user supplies free-form input. */
  readonly hint: string;
  /**
   * Whether composer attachments may accompany an invocation. Absent or
   * false = the executor rejects an invocation carrying attachments and capable
   * composers refuse the submission before dispatch. A declaring command's
   * handler receives the admitted durable blocks and owns every further
   * grammar decision, including rejecting sub-commands that cannot use them.
   */
  readonly attachments?: boolean;
}

/** Expected command outcome rendered directly by the dispatching UI. */
export type CommandResult =
  | {
      readonly kind: "success";
      readonly text?: string;
      /** Earlier authoritative domain event that owns a richer presentation. */
      readonly sourceEventSeq?: SessionSeq;
    }
  | { readonly kind: "error"; readonly text: string };

/**
 * One settled command execution: the handler's normalized result plus the
 * lifecycle pairing id minted for its `command/run`/`command/done` records,
 * so a dispatching surface can correlate the Remote acknowledgment with the
 * flow node those events produce.
 */
export interface CommandExecution {
  /** Pairing id carried by this execution's lifecycle events. */
  readonly commandId: CommandId;
  /** The handler's normalized outcome. */
  readonly result: CommandResult;
}

/** Handler-free immutable command view returned to UI adapters. */
export interface CommandDescriptor {
  /** Stable plugin-owned identity; absent for definitions without identity-based client behavior. */
  readonly definitionId?: CommandDefinitionId;
  /** Lowercase command name without the leading slash. */
  readonly name: string;
  /** Human-readable summary used in discovery UI. */
  readonly description: string;
  /** Optional free-form input hint advertised to capable clients. */
  readonly input?: CommandInputDescriptor;
}

/**
 * Producer record for one command invocation (the `command/run` event's
 * source slot). Merge-extensible sum type mirroring `MessageSourceMap`'s
 * shape; minimal because every executor caller is a human-facing UI
 * surface dispatching a human-typed line, so the sole variant is `user`.
 */
export interface CommandSourceMap {
  user: { kind: "user"; rpcId?: string };
}

/** The union over {@link CommandSourceMap} — who issued a command line. */
export type CommandSource = CommandSourceMap[keyof CommandSourceMap];

declare module "@deepseek-ai/cordis" {
  interface Events {
    /**
     * Command availability changed. With a session ID, replace that session's
     * catalog before resolving input. Registry changes without an ID affect all views.
     * Observer failures are contained and cannot veto the registry mutation.
     * @mode emit
     */
    "commands/change"(sessionId?: SessionId): void;
  }
}

/** Explicit compaction result; command success alone does not imply a history write. */
export type CommandCompactionResult = "committed" | "noop" | "failed" | "unconfirmed";

declare module "@deepseek-ai/dsh-session/types" {
  interface SessionEventMap {
    /**
     * A resolved slash command entered its handler. Log-only (never model
     * surface); paired with `command/done` by `commandId`, mirroring the
     * `tool/call`↔`tool/result` pairing. The payload is structured — `name`
     * and `args` are `parseCommand`'s own split (name and verbatim rawInput,
     * separator whitespace included), so a consumer (a projection unit
     * folding its own command records, a rich command card) never re-parses
     * a line. `args` is absent when the definition sets `recordInput: false`
     * because an authoritative domain event owns the input payload.
     */
    "command/run": { commandId: CommandId; name: string; args?: string; source: CommandSource };
    /**
     * The paired command settled. `kind`/`text` carry the handler's verbatim
     * outcome (a thrown/aborted handler settles as `kind: 'error'` with the
     * rendered failure). A successful command may identify the earlier
     * authoritative domain event for a richer client-computed presentation.
     */
    "command/done": {
      commandId: CommandId;
      kind: "success" | "error";
      text?: string;
      compactionResult?: CommandCompactionResult;
      sourceEventSeq?: import("@deepseek-ai/dsh-session/types").SessionSeq;
    };
  }
}
