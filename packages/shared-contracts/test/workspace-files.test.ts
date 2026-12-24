import { describe, expect, it } from "vitest";
import {
  WORKSPACE_FILES_CONTRACT_VERSION,
  WORKSPACE_FILES_LIST_METHOD,
  WORKSPACE_FILES_MAX_DIRECTORY_ENTRIES,
  WORKSPACE_FILES_MAX_IMAGE_BYTES,
  WORKSPACE_FILES_MAX_IMAGE_PIXELS,
  WORKSPACE_FILES_MAX_PATH_LENGTH,
  WORKSPACE_FILES_MAX_TEXT_BYTES,
  WORKSPACE_FILES_MAX_TEXT_LINES,
  WORKSPACE_FILES_READ_METHOD,
  WORKSPACE_FILES_RPC_METHODS,
  WORKSPACE_FILES_STAT_METHOD,
  isUnsupportedWorkspaceFilesRpcError,
  isWorkspaceFilesRpcMethod,
  workspaceFileScopeSchema,
  workspaceFilesErrorReasonOf,
  workspaceFilesListParamsSchema,
  workspaceFilesListResultSchema,
  workspaceFilesReadParamsSchema,
  workspaceFilesReadResultSchema,
  workspaceFilesStatParamsSchema,
  workspaceFilesStatResultSchema,
} from "@codexhost/shared-contracts";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_ID = "22222222-2222-4222-8222-222222222222";

describe("workspace-files shared contracts", () => {
  it("exports stable contract version, method constants, and limits", () => {
    expect(WORKSPACE_FILES_CONTRACT_VERSION).toBe(1);
    expect(WORKSPACE_FILES_RPC_METHODS).toEqual([
      WORKSPACE_FILES_LIST_METHOD,
      WORKSPACE_FILES_STAT_METHOD,
      WORKSPACE_FILES_READ_METHOD,
    ]);
    expect(new Set(WORKSPACE_FILES_RPC_METHODS).size).toBe(3);
    for (const method of WORKSPACE_FILES_RPC_METHODS) {
      expect(isWorkspaceFilesRpcMethod(method)).toBe(true);
    }
    expect(isWorkspaceFilesRpcMethod("codexhost/workspace/files/write")).toBe(false);
    expect(isWorkspaceFilesRpcMethod("codexhost/workspace/read")).toBe(false);
    expect(WORKSPACE_FILES_MAX_TEXT_BYTES).toBe(2 * 1024 * 1024);
    expect(WORKSPACE_FILES_MAX_IMAGE_BYTES).toBe(10 * 1024 * 1024);
    expect(WORKSPACE_FILES_MAX_IMAGE_PIXELS).toBe(64_000_000);
    expect(WORKSPACE_FILES_MAX_TEXT_LINES).toBe(5_000);
    expect(WORKSPACE_FILES_MAX_DIRECTORY_ENTRIES).toBe(2_000);
    expect(WORKSPACE_FILES_MAX_PATH_LENGTH).toBe(4_096);
  });

  it("validates strict request scopes and rejects arbitrary root/cwd injection", () => {
    expect(workspaceFileScopeSchema.parse({ kind: "groupRoom", roomId: ROOM_ID })).toEqual({
      kind: "groupRoom",
      roomId: ROOM_ID,
    });
    expect(
      workspaceFileScopeSchema.parse({
        kind: "groupRoom",
        roomId: ROOM_ID,
        memberId: MEMBER_ID,
      }),
    ).toEqual({
      kind: "groupRoom",
      roomId: ROOM_ID,
      memberId: MEMBER_ID,
    });
    expect(workspaceFileScopeSchema.parse({ kind: "thread", threadId: "thread-local-1" })).toEqual({
      kind: "thread",
      threadId: "thread-local-1",
    });

    // Reject unknown fields such as arbitrary cwd/workspaceRoot overrides
    expect(
      workspaceFileScopeSchema.safeParse({
        kind: "groupRoom",
        roomId: ROOM_ID,
        cwd: "/etc",
      }).success,
    ).toBe(false);
    expect(
      workspaceFilesListParamsSchema.safeParse({
        scope: { kind: "groupRoom", roomId: ROOM_ID },
        workspaceRoot: "/etc",
      }).success,
    ).toBe(false);
    expect(
      workspaceFilesListParamsSchema.safeParse({
        scope: { kind: "groupRoom", roomId: ROOM_ID },
        limit: WORKSPACE_FILES_MAX_DIRECTORY_ENTRIES + 1,
      }).success,
    ).toBe(false);
    expect(
      workspaceFilesReadParamsSchema.safeParse({
        scope: { kind: "thread", threadId: "thread-1" },
        path: "",
      }).success,
    ).toBe(false);
    expect(
      workspaceFilesReadParamsSchema.safeParse({
        scope: { kind: "thread", threadId: "thread-1" },
        path: "README.md",
        offset: 0,
      }).success,
    ).toBe(false);
    expect(
      workspaceFilesReadParamsSchema.safeParse({
        scope: { kind: "thread", threadId: "thread-1" },
        path: "README.md",
        limit: WORKSPACE_FILES_MAX_TEXT_LINES + 1,
      }).success,
    ).toBe(false);
    expect(
      workspaceFilesStatParamsSchema.safeParse({
        scope: { kind: "groupRoom", roomId: ROOM_ID },
        path: "src/index.ts",
      }).success,
    ).toBe(true);
  });

  it("parses forward-compatible list, stat, and all read result variants", () => {
    expect(
      workspaceFilesListResultSchema.parse({
        contractVersion: 1,
        path: "src",
        entries: [{ name: "index.ts", path: "src/index.ts", type: "file", size: 42 }],
        truncated: false,
        futureField: "ignored",
      }),
    ).toMatchObject({
      contractVersion: 1,
      path: "src",
      truncated: false,
    });

    expect(
      workspaceFilesStatResultSchema.parse({
        contractVersion: 1,
        path: "src/index.ts",
        name: "index.ts",
        type: "file",
        version: "1:2:42:1000:1000",
        size: 42,
        mtimeMs: 1_700_000_000_000,
      }),
    ).toMatchObject({ type: "file", size: 42 });

    const base = {
      contractVersion: 1 as const,
      path: "demo.txt",
      size: 12,
      version: "1:2:12:1000:1000",
      mtimeMs: 1_700_000_000_000,
    };
    expect(
      workspaceFilesReadResultSchema.parse({
        ...base,
        kind: "text",
        offset: 1,
        text: "hello",
        lines: 1,
        eof: true,
      }),
    ).toMatchObject({ kind: "text", lines: 1, eof: true });

    expect(
      workspaceFilesReadResultSchema.parse({
        ...base,
        kind: "image",
        mediaType: "image/png",
        dataBase64: "AAAA",
        width: 1,
        height: 1,
      }),
    ).toMatchObject({ kind: "image", mediaType: "image/png" });

    expect(
      workspaceFilesReadResultSchema.parse({
        ...base,
        kind: "binary",
        reason: "binary-content",
        fallbackAction: "open-external",
      }),
    ).toMatchObject({ kind: "binary", fallbackAction: "open-external" });

    expect(
      workspaceFilesReadResultSchema.parse({
        ...base,
        kind: "too-large",
        reason: "text-too-large",
        limitBytes: WORKSPACE_FILES_MAX_TEXT_BYTES,
        fallbackAction: "open-external",
      }),
    ).toMatchObject({ kind: "too-large", limitBytes: WORKSPACE_FILES_MAX_TEXT_BYTES });

    expect(
      workspaceFilesReadResultSchema.parse({
        ...base,
        kind: "unsupported",
        reason: "unsafe-inline-format",
        format: "svg",
        fallbackAction: "open-external",
      }),
    ).toMatchObject({ kind: "unsupported", format: "svg", fallbackAction: "open-external" });
  });

  it("extracts structured error reasons and detects unsupported legacy Host errors", () => {
    expect(
      workspaceFilesErrorReasonOf({
        error: { code: -32000, message: "outside", data: { reason: "OUTSIDE_WORKSPACE" } },
      }),
    ).toBe("OUTSIDE_WORKSPACE");
    expect(workspaceFilesErrorReasonOf({ data: { reason: "SCOPE_NOT_FOUND" } })).toBe(
      "SCOPE_NOT_FOUND",
    );
    expect(workspaceFilesErrorReasonOf({ data: { reason: "UNKNOWN" } })).toBeUndefined();

    expect(isUnsupportedWorkspaceFilesRpcError({ code: -32601, message: "Method not found" })).toBe(
      true,
    );
    expect(
      isUnsupportedWorkspaceFilesRpcError(
        Object.assign(new Error("Method not found"), { name: "RendererMethodUnavailableError" }),
      ),
    ).toBe(true);
    expect(
      isUnsupportedWorkspaceFilesRpcError(
        new Error("Unsupported Desktop surface method: codexhost/workspace/files/list"),
      ),
    ).toBe(true);
    expect(
      isUnsupportedWorkspaceFilesRpcError({
        error: { code: -32601, message: "Method is unavailable on the shared Thread service" },
      }),
    ).toBe(true);
    expect(
      isUnsupportedWorkspaceFilesRpcError({
        code: -32000,
        message: "Path resolves outside the authorized workspace root.",
        data: { reason: "OUTSIDE_WORKSPACE" },
      }),
    ).toBe(false);
    // Structured workspace errors or non--32601 RPC errors whose filenames mention -32601/unknown variant must not false-positive
    expect(
      isUnsupportedWorkspaceFilesRpcError({
        error: {
          code: -32602,
          message: 'No entry at "docs/issue-32601.md".',
          data: { reason: "NOT_FOUND", path: "docs/issue-32601.md" },
        },
      }),
    ).toBe(false);
    expect(
      isUnsupportedWorkspaceFilesRpcError({
        code: -32602,
        message: 'No entry at "notes/unknown variant.txt".',
      }),
    ).toBe(false);
    expect(isUnsupportedWorkspaceFilesRpcError(null)).toBe(false);
    expect(isUnsupportedWorkspaceFilesRpcError("random error")).toBe(false);
  });
});
