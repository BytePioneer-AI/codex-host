import { describe, expect, it } from "vitest";
import type { ToolResultNode } from "@deepseek-ai/dsh-client-ui-chat/client";
import {
  isSettledPersistentShellCall,
  isSpilledShellCall,
  terminalCardModel,
  terminalFailed,
} from "../src/client/tool/models/terminal-card-model.ts";

function makeSettledBashBlock(
  args: Record<string, unknown>,
  text: string,
  options: { meta?: unknown; isError?: boolean; name?: "bash" | "pwsh" } = {},
): ToolResultNode {
  const name = options.name ?? "bash";
  return {
    kind: "tool-result",
    seq: 2,
    callSeq: 1,
    step: 1,
    callId: "call-1",
    call: {
      phase: "dispatched",
      callId: "call-1",
      name,
      argsRaw: JSON.stringify(args),
    },
    content: [{ type: "text", text }],
    isError: options.isError ?? false,
    ...(options.meta === undefined ? {} : { meta: options.meta }),
  } as unknown as ToolResultNode;
}

describe("terminalCardModel for description-less one-shot commandExecution calls (#2685)", () => {
  it("renders settled description-less bash commands with absolute meta.cwd as terminal cards", () => {
    const multiline = "Write-Output 'Line 1'\nWrite-Output 'Line 2'";
    const block = makeSettledBashBlock({ command: multiline }, "Line 1\nLine 2\n[exit code: 2]", {
      meta: { cwd: "C:\\workspace\\demo" },
    });

    expect(isSettledPersistentShellCall(block)).toBe(false);
    const model = terminalCardModel(block, "C:\\workspace\\other");
    expect(model).not.toBeNull();
    expect(model?.copy).toEqual({
      kind: "shell",
      command: multiline,
      description: undefined,
    });
    expect(model?.card).toEqual({
      cwd: "C:\\workspace\\demo",
      output: "Line 1\nLine 2",
      exitCode: 2,
      signal: undefined,
      running: false,
    });
    expect(terminalFailed(model!)).toBe(true);
  });

  it("normalizes POSIX meta.cwd segments and waits for valid codexhostOutput previews to resolve", () => {
    const validPreview = {
      reference: {
        sessionId: "sess-1",
        epoch: "epoch-1",
        turn: 1,
        seq: 2,
        callId: "call-1",
        part: 0,
        version: "v1",
      },
      length: 40_000,
      bytes: 40_000,
    };
    const previewBlock = makeSettledBashBlock({ command: "echo ok" }, "ok", {
      meta: { cwd: "/srv/app/sub/..", codexhostOutput: [validPreview] },
    });

    expect(isSettledPersistentShellCall(previewBlock)).toBe(false);
    expect(isSpilledShellCall(previewBlock)).toBe(true);
    expect(terminalCardModel(previewBlock)).toBeNull();

    // Once LazyToolOutput resolves the full text and strips codexhostOutput,
    // the preserved meta.cwd normalizes and renders as a terminal card.
    const resolvedBlock = makeSettledBashBlock({ command: "echo ok" }, "ok", {
      meta: { cwd: "/srv/app/sub/.." },
    });
    const model = terminalCardModel(resolvedBlock);
    expect(model?.card).toEqual({
      cwd: "/srv/app",
      output: "ok",
      exitCode: 0,
      signal: undefined,
      running: false,
    });
    expect(terminalFailed(model!)).toBe(false);
  });

  it("keeps persistent shell calls without an absolute meta.cwd on the generic path", () => {
    const noMeta = makeSettledBashBlock({ command: "pwd" }, "/tmp");
    expect(isSettledPersistentShellCall(noMeta)).toBe(true);
    expect(terminalCardModel(noMeta, "/tmp")).toBeNull();

    const relativeMeta = makeSettledBashBlock({ command: "pwd" }, "/tmp", {
      meta: { cwd: "relative/dir" },
    });
    expect(isSettledPersistentShellCall(relativeMeta)).toBe(true);
    expect(terminalCardModel(relativeMeta, "/tmp")).toBeNull();
  });

  it("still returns null for error results even when meta.cwd is absolute", () => {
    const errored = makeSettledBashBlock({ command: "bad-cmd" }, "command not found", {
      meta: { cwd: "/workspace" },
      isError: true,
    });
    expect(terminalCardModel(errored)).toBeNull();
  });

  it("parses signed negative exit codes such as -1 as failed terminal runs", () => {
    const block = makeSettledBashBlock({ command: "acp-exec" }, "failed\n[exit code: -1]", {
      meta: { cwd: "/workspace" },
    });
    const model = terminalCardModel(block);
    expect(model?.card).toEqual({
      cwd: "/workspace",
      output: "failed",
      exitCode: -1,
      signal: undefined,
      running: false,
    });
    expect(terminalFailed(model!)).toBe(true);
  });

  it("keeps clipped lazy output previews on the expandable generic path instead of inferring exitCode 0", () => {
    const clipped = makeSettledBashBlock({ command: "npm test" }, "truncated preview output...", {
      meta: {
        cwd: "/workspace",
        codexhostOutput: [
          {
            reference: {
              sessionId: "sess-1",
              epoch: "epoch-1",
              turn: 1,
              seq: 2,
              callId: "call-1",
              part: 0,
              version: "v1",
            },
            length: 40_000,
            bytes: 40_000,
          },
        ],
      },
    });
    expect(isSpilledShellCall(clipped)).toBe(true);
    expect(terminalCardModel(clipped)).toBeNull();
  });
});
