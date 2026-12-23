import { describe, expect, it } from "vitest";

import {
  decodeThreadForkRequest,
  decodeThreadRevertRequest,
  decodeThreadRollbackRequest,
  mapExternalThreadHarnessError,
  threadForkResult,
  threadRevertResult,
  threadRollbackResult,
} from "../src/index.js";

describe("Codex thread/fork protocol boundary", () => {
  it("decodes current inclusive, exclusive, and tail request fields", () => {
    expect(
      decodeThreadForkRequest({
        id: 1,
        method: "thread/fork",
        params: {
          threadId: "thread-1",
          lastTurnId: "turn-1",
          path: "",
          model: "pi-native",
          modelProvider: "codexhost",
          cwd: "/workspace",
          excludeTurns: true,
          runtimeWorkspaceRoots: ["/workspace"],
          approvalPolicy: "never",
          sandbox: "workspace-write",
        },
      }),
    ).toEqual({
      threadId: "thread-1",
      lastTurnId: "turn-1",
      model: "pi-native",
      modelProvider: "codexhost",
      cwd: "/workspace",
      excludeTurns: true,
      runtimeWorkspaceRoots: ["/workspace"],
      approvalPolicy: "never",
      sandbox: "workspace-write",
    });
    expect(
      decodeThreadForkRequest({
        id: 2,
        method: "thread/fork",
        params: { threadId: "thread-1", beforeTurnId: "turn-2" },
      }),
    ).toMatchObject({ beforeTurnId: "turn-2", excludeTurns: false });
    expect(
      decodeThreadForkRequest({
        id: 4,
        method: "thread/fork",
        params: { threadId: "thread-1", attachToSource: true, excludeTurns: true },
      }),
    ).toMatchObject({ attachToSource: true, excludeTurns: true });
    expect(decodeThreadForkRequest({ id: 3, method: "thread/read", params: {} })).toBeNull();
  });

  it("rejects conflicting or malformed external Fork boundaries", () => {
    expect(() =>
      decodeThreadForkRequest({
        id: 1,
        method: "thread/fork",
        params: { threadId: "thread-1", lastTurnId: "one", beforeTurnId: "two" },
      }),
    ).toThrow("cannot combine");
    expect(() =>
      decodeThreadForkRequest({
        id: 2,
        method: "thread/fork",
        params: { threadId: "thread-1", excludeTurns: "yes" },
      }),
    ).toThrow("excludeTurns must be boolean");
    expect(() =>
      decodeThreadForkRequest({
        id: 3,
        method: "thread/fork",
        params: { threadId: "thread-1", attachToSource: true, ephemeral: true },
      }),
    ).toThrow("cannot combine attachToSource with ephemeral");
  });

  it("decodes the current paginated thread/revert boundary", () => {
    expect(
      decodeThreadRevertRequest({
        id: 4,
        method: "thread/revert",
        params: { threadId: "thread-1", beforeTurnId: "turn-2" },
      }),
    ).toEqual({ threadId: "thread-1", beforeTurnId: "turn-2" });
    expect(decodeThreadRevertRequest({ id: 5, method: "thread/read", params: {} })).toBeNull();
    for (const params of [
      { threadId: "", beforeTurnId: "turn-2" },
      { threadId: "thread-1", beforeTurnId: "" },
      { threadId: "thread-1", beforeTurnId: 2 },
    ]) {
      expect(() => decodeThreadRevertRequest({ id: 6, method: "thread/revert", params })).toThrow();
    }
  });

  it("decodes the current bounded thread/rollback request", () => {
    expect(
      decodeThreadRollbackRequest({
        id: 4,
        method: "thread/rollback",
        params: { threadId: "derived-thread", numTurns: 2 },
      }),
    ).toEqual({ threadId: "derived-thread", numTurns: 2 });
    expect(decodeThreadRollbackRequest({ id: 5, method: "thread/read", params: {} })).toBeNull();
    for (const numTurns of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "2"]) {
      expect(() =>
        decodeThreadRollbackRequest({
          id: 6,
          method: "thread/rollback",
          params: { threadId: "derived-thread", numTurns },
        }),
      ).toThrow("positive safe integer");
    }
  });

  it("maps Harness failures to bounded external errors", () => {
    expect(
      mapExternalThreadHarnessError(
        {
          code: "sessionNotFound",
          message: "D:/private/session.jsonl is missing",
          retryable: false,
        },
        "resume",
      ),
    ).toEqual({ code: -32079, message: "External Native Session is unavailable" });
    expect(
      mapExternalThreadHarnessError(
        { code: "checkpointNotFound", message: "native entry secret", retryable: false },
        "fork",
      ),
    ).toEqual({ code: -32080, message: "External Fork Checkpoint is unavailable" });
  });

  it("retains sanitized, bounded resume failure diagnostics without leaking secrets or home paths", () => {
    const bearerToken = "fake-bearer-token-1";
    const mapped = mapExternalThreadHarnessError(
      {
        code: "nativeFailure",
        message: "session/load failed: api_key=fixture-value-123",
        retryable: true,
        stderrTail: `Authorization: Bearer ${bearerToken} path=/Users/alice/.doubao/session.log`,
      },
      "resume",
    );
    expect(mapped).toMatchObject({
      code: -32076,
      message: "External Thread resume failed",
    });
    expect(mapped.diagnostic).toContain("message: session/load failed: api_key=[redacted]");
    expect(mapped.diagnostic).toContain("stderr: Authorization: [redacted]");
    expect(mapped.diagnostic).toContain("[home]/.doubao/session.log");
    expect(mapped.diagnostic).not.toContain("fixture-value-123");
    expect(mapped.diagnostic).not.toContain(bearerToken);
    expect(mapped.diagnostic).not.toContain("/Users/alice");

    const long = mapExternalThreadHarnessError(
      {
        code: "processExited",
        message: `prefix-${"m".repeat(600)}`,
        retryable: false,
        stderrTail: `${"s".repeat(600)}-stderr-tail`,
      },
      "resume",
    );
    const diagnostic = long.diagnostic ?? "";
    expect(diagnostic).toContain("message: prefix-");
    expect(diagnostic).not.toContain("m".repeat(400));
    expect(diagnostic).toContain("… | stderr:");
    expect(diagnostic.endsWith("-stderr-tail")).toBe(true);
    expect(diagnostic.length).toBeLessThanOrEqual(800);
  });

  it.each([
    [
      "quoted JSON credential",
      JSON.stringify({ access_token: `synthetic-access-${"X".repeat(450)}` }),
      /synthetic-access|X{8,}/u,
    ],
    [
      "URL parameter",
      `redirect to https://example.invalid/session?state=${"Q".repeat(450)}`,
      /Q{8,}/u,
    ],
  ] as const)(
    "redacts a long %s in stderr before taking its tail",
    (_label, stderrTail, secret) => {
      const mapped = mapExternalThreadHarnessError(
        { code: "nativeFailure", message: "session/load failed", retryable: true, stderrTail },
        "resume",
      );
      expect(mapped.diagnostic).not.toMatch(secret);
      expect(mapped.diagnostic).toContain("[redacted]");
    },
  );

  it.each([
    [
      "quoted Windows path",
      '"C:\\Users\\Synthetic Person\\.doubao\\session.log"',
      "[home]\\.doubao\\session.log",
    ],
    [
      "quoted macOS path",
      '"/Users/Synthetic Person/.doubao/session.log"',
      "[home]/.doubao/session.log",
    ],
    [
      "JSON-escaped Windows path",
      JSON.stringify({ path: "C:\\Users\\Synthetic Person\\.doubao\\session.log" }),
      '{"path":"[home]\\\\.doubao\\\\session.log"}',
    ],
    [
      "tail of a long stderr",
      `${"x".repeat(600)} "C:\\Users\\Synthetic Person\\.doubao\\session.log"`,
      "[home]\\.doubao\\session.log",
    ],
    [
      "double-quoted Windows path with an apostrophe",
      `"C:\\Users\\Synthetic O'Connor\\.doubao\\session.log"`,
      `"[home]\\.doubao\\session.log"`,
    ],
    [
      "JSON-escaped Windows path with an apostrophe",
      JSON.stringify({ path: "C:\\Users\\Synthetic O'Connor\\.doubao\\session.log" }),
      `{"path":"[home]\\\\.doubao\\\\session.log"}`,
    ],
    [
      "double-quoted Windows path with consecutive spaces",
      '"C:\\Users\\Synthetic  Person\\.doubao\\session.log"',
      '"[home]\\.doubao\\session.log"',
    ],
    [
      "unquoted Windows path with an apostrophe",
      "C:\\Users\\Synthetic O'Connor\\.doubao\\session.log",
      "[home]\\.doubao\\session.log",
    ],
    [
      "unquoted macOS path with consecutive spaces",
      "/Users/Synthetic  Person/.doubao/session.log",
      "[home]/.doubao/session.log",
    ],
  ] as const)("redacts a spaced home directory (%s)", (_label, stderrTail, expected) => {
    const mapped = mapExternalThreadHarnessError(
      { code: "nativeFailure", message: "session/load failed", retryable: true, stderrTail },
      "resume",
    );
    expect(mapped.diagnostic).toContain(expected);
    expect(mapped.diagnostic).not.toContain("Synthetic");
    expect(mapped.diagnostic).not.toContain("O'Connor");
    expect(mapped.diagnostic).not.toContain("Connor");
    expect(mapped.diagnostic).not.toContain("Person");
  });

  it("distinguishes Harness setup failures without exposing native diagnostics", () => {
    for (const [code, message] of [
      ["notInstalled", "External Harness CLI is not installed. Install it and retry."],
      [
        "authenticationRequired",
        "External Harness requires authentication. Sign in to its CLI and retry.",
      ],
      [
        "configurationRequired",
        "External Harness requires configuration. Check its CLI settings and retry.",
      ],
    ] as const) {
      expect(
        mapExternalThreadHarnessError(
          { code, message: "private credentials and native configuration", retryable: false },
          "create",
        ),
      ).toEqual({ code: -32077, message });
    }
    expect(
      mapExternalThreadHarnessError(
        { code: "rateLimited", message: "private rate-limit detail", retryable: true },
        "turn",
      ),
    ).toEqual({ code: -32077, message: "External Harness rate limit reached" });
    expect(
      mapExternalThreadHarnessError(
        { code: "quotaExhausted", message: "private quota detail", retryable: true },
        "turn",
      ),
    ).toEqual({ code: -32077, message: "External Harness quota exhausted" });
  });

  it("explains a busy native resume without exposing diagnostics or changing active-Turn errors", () => {
    const error = {
      code: "sessionBusy" as const,
      message: "private native Session path and diagnostics",
      retryable: true,
    };
    expect(mapExternalThreadHarnessError(error, "resume")).toEqual({
      code: -32072,
      message:
        "External Native Session is busy. Close it in the other client or wait for its active operation to finish, then retry.",
    });
    expect(mapExternalThreadHarnessError(error, "turn")).toEqual({
      code: -32072,
      message: "External Thread has an active operation",
    });
  });

  it("builds the paginated ThreadRevertResponse without embedding history", () => {
    expect(threadRevertResult({ id: "thread-1", turns: [{ id: "turn-1" }] })).toEqual({
      thread: { id: "thread-1", turns: [] },
    });
  });

  it("builds the current ThreadRollbackResponse envelope", () => {
    expect(threadRollbackResult({ id: "derived", turns: [{}] })).toEqual({
      thread: { id: "derived", turns: [{}] },
    });
  });

  it("builds the current ThreadForkResponse envelope", () => {
    expect(
      threadForkResult(
        { id: "derived", turns: [] },
        {
          model: "pi-native",
          cwd: "/workspace",
          runtimeWorkspaceRoots: ["/workspace"],
          approvalPolicy: "never",
          sandbox: { type: "workspaceWrite" },
        },
      ),
    ).toMatchObject({
      thread: { id: "derived", turns: [] },
      model: "pi-native",
      modelProvider: "codexhost",
      cwd: "/workspace",
      runtimeWorkspaceRoots: ["/workspace"],
      instructionSources: [],
      approvalsReviewer: "user",
      multiAgentMode: "explicitRequestOnly",
    });
  });
});
