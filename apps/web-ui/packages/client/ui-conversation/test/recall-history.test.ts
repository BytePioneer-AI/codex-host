import type { Context } from "@deepseek-ai/cordis";
import type {
  SessionEventLikeEntry,
  SessionEventSource,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionSeq } from "@deepseek-ai/dsh-session/types";
import { UNDO_COMMAND } from "lexical";
import { describe, expect, it } from "vitest";
import { SessionInputShell } from "../src/client/input/facade.ts";

function userEvent(
  seq: number,
  text: string,
  kind: "user" | "system" = "user",
): SessionEventLikeEntry {
  return {
    type: "event",
    event: {
      seq: seq as SessionSeq,
      time: seq * 1000,
      type: "user/message",
      data: {
        source: kind === "user" ? { kind: "user" } : { kind: "system" },
        content: [{ type: "text", text }],
      },
    },
  } as unknown as SessionEventLikeEntry;
}

function createShell(entries: readonly SessionEventLikeEntry[]): SessionInputShell {
  const events: SessionEventSource = {
    getSnapshot: () => ({
      entries,
      hasMore: false,
      revision: 1,
      change: { kind: "replace", entries },
    }),
    subscribe: () => () => {},
  };
  return new SessionInputShell({
    actx: {} as Context,
    events,
    defaultSink: async () => ({ kind: "success" }),
    commandAttachments: {
      serialize: async () => [],
      release: () => {},
      unsupportedNotice: (token) => token,
    },
  });
}

describe("SessionInputShell.recallHistory", () => {
  it("steps through sent human prompts newest-first, folding consecutive repeats and skipping non-user/blank prompts", () => {
    const shell = createShell([
      userEvent(1, "first prompt"),
      userEvent(2, "   "),
      userEvent(3, "system note", "system"),
      userEvent(4, "second prompt"),
      userEvent(5, "second prompt"),
    ]);

    try {
      expect(shell.snapshot.draft).toBe("");
      expect(shell.recallHistory("newer")).toBe(false);

      expect(shell.recallHistory("older")).toBe(true);
      expect(shell.snapshot.draft).toBe("second prompt");

      // Consecutive duplicate "second prompt" was folded; next older goes straight to "first prompt".
      expect(shell.recallHistory("older")).toBe(true);
      expect(shell.snapshot.draft).toBe("first prompt");

      // At oldest prompt, older returns false.
      expect(shell.recallHistory("older")).toBe(false);
      expect(shell.snapshot.draft).toBe("first prompt");

      // Stepping newer walks back to "second prompt", then empty draft.
      expect(shell.recallHistory("newer")).toBe(true);
      expect(shell.snapshot.draft).toBe("second prompt");

      expect(shell.recallHistory("newer")).toBe(true);
      expect(shell.snapshot.draft).toBe("");

      expect(shell.recallHistory("newer")).toBe(false);
    } finally {
      shell.dispose();
    }
  });

  it("refuses recall over a non-empty user draft and stops recalling once a recalled draft is edited", () => {
    const shell = createShell([userEvent(1, "older prompt"), userEvent(2, "latest prompt")]);

    try {
      shell.setDraft("work in progress");
      expect(shell.recallHistory("older")).toBe(false);
      expect(shell.snapshot.draft).toBe("work in progress");

      shell.setDraft("");
      expect(shell.recallHistory("older")).toBe(true);
      expect(shell.snapshot.draft).toBe("latest prompt");

      // Editing the recalled draft breaks the recall cursor so ArrowUp won't clobber edits.
      shell.paste(" edited");
      expect(shell.snapshot.draft).toBe("latest prompt edited");
      expect(shell.recallHistory("older")).toBe(false);
      expect(shell.snapshot.draft).toBe("latest prompt edited");
    } finally {
      shell.dispose();
    }
  });

  it("records recalled prompts as undoable steps", async () => {
    const shell = createShell([userEvent(1, "prompt one"), userEvent(2, "prompt two")]);

    try {
      expect(shell.recallHistory("older")).toBe(true);
      expect(shell.snapshot.draft).toBe("prompt two");

      shell.editor.dispatchCommand(UNDO_COMMAND, undefined);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(shell.snapshot.draft).toBe("");
    } finally {
      shell.dispose();
    }
  });

  it("avoids scanning history when recall cannot apply and caches prompts per snapshot revision", () => {
    let entries = [userEvent(1, "alpha"), userEvent(2, "beta"), userEvent(3, "gamma")];
    let revision = 1;
    let snapshotReads = 0;
    let entriesReads = 0;
    let currentSnapshot = {
      get entries() {
        entriesReads += 1;
        return entries;
      },
      hasMore: false,
      revision,
      change: { kind: "replace" as const, entries },
    };
    const events: SessionEventSource = {
      getSnapshot: () => {
        snapshotReads += 1;
        return currentSnapshot;
      },
      subscribe: () => () => {},
    };
    const shell = new SessionInputShell({
      actx: {} as Context,
      events,
      defaultSink: async () => ({ kind: "success" }),
      commandAttachments: {
        serialize: async () => [],
        release: () => {},
        unsupportedNotice: (token) => token,
      },
    });

    try {
      // ArrowDown from empty draft and ArrowUp/ArrowDown on typed draft must not scan history.
      expect(shell.recallHistory("newer")).toBe(false);
      shell.setDraft("in progress");
      expect(shell.recallHistory("older")).toBe(false);
      expect(shell.recallHistory("newer")).toBe(false);
      expect(snapshotReads).toBe(0);
      expect(entriesReads).toBe(0);

      // Stepping across multiple prompts on the same snapshot scans entries only once.
      shell.setDraft("");
      expect(shell.recallHistory("older")).toBe(true);
      expect(shell.snapshot.draft).toBe("gamma");
      expect(shell.recallHistory("older")).toBe(true);
      expect(shell.snapshot.draft).toBe("beta");
      expect(shell.recallHistory("older")).toBe(true);
      expect(shell.snapshot.draft).toBe("alpha");
      expect(shell.recallHistory("newer")).toBe(true);
      expect(shell.snapshot.draft).toBe("beta");
      expect(entriesReads).toBe(1);

      // Publishing a new snapshot revision invalidates the cache.
      entries = [...entries, userEvent(4, "delta")];
      revision = 2;
      currentSnapshot = {
        get entries() {
          entriesReads += 1;
          return entries;
        },
        hasMore: false,
        revision,
        change: { kind: "replace" as const, entries },
      };
      shell.setDraft("");
      expect(shell.recallHistory("older")).toBe(true);
      expect(shell.snapshot.draft).toBe("delta");
      expect(entriesReads).toBe(2);
    } finally {
      shell.dispose();
    }
  });
});
