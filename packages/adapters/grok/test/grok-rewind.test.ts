import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { harnessIdSchema } from "@codexhost/shared-contracts";
import { describe, expect, it } from "vitest";

import { readGrokNativeHistory } from "../src/acp-transport.js";
import { mapGrokReplay } from "../src/grok-history.js";
import {
  GROK_REWIND_EXECUTE_METHOD,
  GROK_REWIND_POINTS_METHOD,
  buildGrokRewindParams,
  parseGrokRewindResponse,
} from "../src/grok-rewind.js";
import { writeUnifiedGrokSession } from "./unified-storage-fixture.js";

describe("Grok Rewind ACP envelope", () => {
  it("uses the underscore-prefixed wire method and conversation-only force params", () => {
    expect(GROK_REWIND_EXECUTE_METHOD).toBe("_x.ai/rewind/execute");
    expect(GROK_REWIND_POINTS_METHOD).toBe("_x.ai/rewind/points");
    expect(
      buildGrokRewindParams({
        sessionId: "session",
        targetPromptIndex: 0,
      }),
    ).toEqual({
      sessionId: "session",
      targetPromptIndex: 0,
      force: true,
      mode: "conversation_only",
    });
  });

  it("parses a successful top-level response and a result-wrapped response", () => {
    expect(
      parseGrokRewindResponse({
        success: true,
        target_prompt_index: 1,
        mode: "conversation_only",
        prompt_text: "previous",
      }),
    ).toEqual({
      success: true,
      targetPromptIndex: 1,
      mode: "conversation_only",
      promptText: "previous",
    });
    expect(parseGrokRewindResponse({ result: { success: true, targetPromptIndex: 0 } })).toEqual({
      success: true,
      targetPromptIndex: 0,
    });
  });

  it("parses an unsuccessful Rewind without treating it as a missing payload", () => {
    expect(
      parseGrokRewindResponse({
        success: false,
        target_prompt_index: 1,
        mode: "all",
        error: null,
      }),
    ).toEqual({
      success: false,
      targetPromptIndex: 1,
      mode: "all",
      error: null,
    });
  });

  it("rejects a missing success flag or Prompt Index", () => {
    expect(parseGrokRewindResponse({})).toBeNull();
    expect(parseGrokRewindResponse({ result: {} })).toBeNull();
    expect(parseGrokRewindResponse({ success: true })).toBeNull();
    expect(parseGrokRewindResponse({ success: true, targetPromptIndex: -1 })).toBeNull();
  });

  it("applies pending_rewind.json when reading Grok 2.0.x unified history", async () => {
    const grokHome = await mkdtemp(path.join(os.tmpdir(), "codexhost-grok-rewind-unified-"));
    try {
      const cwd = "/workspace/rewind";
      const sessionId = "01a0rewind-2000-7000-8000-000000000001";
      await writeUnifiedGrokSession(grokHome, {
        cwd,
        sessionId,
        turns: [
          { promptId: "turn-0", userText: "First", assistantText: "Reply 1" },
          { promptId: "turn-1", userText: "Second", assistantText: "Reply 2" },
        ],
        pendingRewind: { prompts_before: 1 },
      });
      const events = await readGrokNativeHistory(
        { cwd, environment: { GROK_HOME: grokHome } },
        sessionId,
      );
      const snapshot = mapGrokReplay(events, harnessIdSchema.parse("grok"), sessionId, cwd);
      expect(snapshot.turns).toHaveLength(1);
      expect(snapshot.turns[0]?.nativeTurnRef.nativeTurnKey).toBe("turn-0");
      expect(snapshot.turns[0]?.input).toEqual([{ type: "text", text: "First" }]);
    } finally {
      await rm(grokHome, { recursive: true, force: true });
    }
  });
});
