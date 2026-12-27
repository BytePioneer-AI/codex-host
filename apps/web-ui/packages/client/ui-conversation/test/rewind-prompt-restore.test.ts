import { describe, expect, it } from "vitest";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { CancelledPromptRecovery } from "../src/client/input/cancelled-prompt-recovery.ts";

describe("CancelledPromptRecovery.takeRemembered", () => {
  it("consumes and returns a lossless submission snapshot once for rewound prompt refill", () => {
    const recovery = new CancelledPromptRecovery();
    const sessionId = "session-1" as SessionId;
    recovery.remember(sessionId, "rpc-rewind-1", {
      draft: "Fix bug in @app.ts",
      occurrences: [],
      responseAnnotations: [],
      localFiles: [],
    });

    const first = recovery.takeRemembered("rpc-rewind-1");
    expect(first?.draft).toBe("Fix bug in @app.ts");
    expect(recovery.takeRemembered("rpc-rewind-1")).toBeUndefined();
    expect(recovery.takeRemembered("missing-id")).toBeUndefined();
  });
});
