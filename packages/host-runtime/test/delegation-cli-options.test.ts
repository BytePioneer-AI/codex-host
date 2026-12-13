import path from "node:path";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { runDelegationCli } from "../src/delegation-cli.js";
import {
  DELEGATION_RUNTIME_ENDPOINT_ENV,
  DELEGATION_RUNTIME_TOKEN_ENV,
} from "../src/delegation-types.js";

const environment = {
  [DELEGATION_RUNTIME_ENDPOINT_ENV]: "http://127.0.0.1:4321",
  [DELEGATION_RUNTIME_TOKEN_ENV]: "token",
};

function outputText(stream: PassThrough): string {
  return stream.read()?.toString() ?? "";
}

/** A minimal ready inspection, so Harness commands can complete their own output formatting. */
const ready = { harnessId: "pi", inspection: { status: "ready", catalog: { models: [] } } };

async function sentBody(
  arguments_: string[],
  response: unknown = {},
): Promise<Record<string, unknown>> {
  const fetchImpl = vi.fn<typeof fetch>(
    async () => new Response(JSON.stringify(response), { status: 200 }),
  );
  const diagnosticOutput = new PassThrough();
  const exitCode = await runDelegationCli({
    arguments: arguments_,
    environment,
    output: new PassThrough(),
    diagnosticOutput,
    fetchImpl,
  });
  if (exitCode !== 0) throw new Error(outputText(diagnosticOutput));
  return JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
}

async function rejection(arguments_: string[]): Promise<{ code: string; message: string }> {
  const fetchImpl = vi.fn() as unknown as typeof fetch;
  const diagnosticOutput = new PassThrough();
  await expect(
    runDelegationCli({ arguments: arguments_, environment, diagnosticOutput, fetchImpl }),
  ).resolves.toBe(1);
  expect(fetchImpl).not.toHaveBeenCalled();
  return (JSON.parse(outputText(diagnosticOutput)) as { error: { code: string; message: string } })
    .error;
}

describe("delegation CLI option values", () => {
  it("takes free-text values verbatim even when they start with --", async () => {
    await expect(
      sentBody([
        "delegate",
        "start",
        "--harness",
        "pi",
        "--task",
        "--- front matter",
        "--task-name",
        "--help",
      ]),
    ).resolves.toMatchObject({ task: "--- front matter", taskName: "--help" });
    await expect(sentBody(["thread", "send", "abc", "--message", "--help me"])).resolves.toEqual({
      threadId: "abc",
      message: "--help me",
    });
  });

  it("forwards an empty --task-name for Runtime validation", async () => {
    await expect(
      sentBody(["delegate", "start", "--harness", "pi", "--task", "work", "--task-name", ""]),
    ).resolves.toMatchObject({ task: "work", taskName: "" });
  });

  it("accepts the --name=value form for every option", async () => {
    await expect(
      sentBody([
        "delegate",
        "start",
        "--harness=pi",
        "--task=--flag=x",
        "--task-name=",
        "--cwd=/synthetic",
        "--watch=true",
        "--watch-timeout-ms=5",
      ]),
    ).resolves.toMatchObject({
      harnessId: "pi",
      task: "--flag=x",
      taskName: "",
      cwd: path.resolve("/synthetic"),
      watchTimeoutMs: 5,
    });
    await expect(
      sentBody(["thread", "read", "abc", "--view=messages", "--from=3", "--to=5", "--format=json"]),
    ).resolves.toMatchObject({ threadId: "abc", view: "messages", from: 3, to: 5 });
  });

  it.each([
    [
      ["harness", "account", "list", "--refresh", "antigravity"],
      { harnessId: "antigravity", refresh: true },
    ],
    [
      ["harness", "account", "list", "--refresh", "false", "antigravity"],
      { harnessId: "antigravity", refresh: false },
    ],
    [["harness", "account", "list", "--refresh=true", "pi"], { harnessId: "pi", refresh: true }],
    [["harness", "account", "list", "pi"], { harnessId: "pi" }],
    [["harness", "recycle", "--refresh-account", "pi"], { harnessId: "pi", refreshAccount: true }],
    [["harness", "recycle", "--refresh-account=false"], { refreshAccount: false }],
    [["harness", "recycle"], {}],
  ])("sends %j as the Runtime body %j", async (arguments_, expected) => {
    await expect(sentBody(arguments_)).resolves.toEqual(expected);
  });

  it.each([
    [["host", "info", "--refresh", "true"], { refresh: true }, {}],
    [["project", "list", "--refresh", "false", "--limit", "5"], { refresh: false, limit: 5 }, {}],
    [
      ["harness", "inspect", "pi", "--refresh", "false"],
      { harnessId: "pi", refresh: false },
      ready,
    ],
    // A bare --refresh is a switch, so the Harness identifier that follows it stays positional.
    [["harness", "inspect", "--refresh", "pi"], { harnessId: "pi", refresh: true }, ready],
  ])("keeps --refresh values working for %j", async (arguments_, expected, response) => {
    await expect(sentBody(arguments_, response)).resolves.toMatchObject(expected);
  });

  it.each([
    [["delegate", "start", "--harness", "pi", "--task"], "--task requires a value"],
    [["thread", "send", "abc", "--message"], "--message requires a value"],
    [["delegate", "start", "--harness", "--task", "work"], "--harness requires a value"],
    [["harness", "inspect", "pi", "--cwd", ""], "--cwd requires a value"],
    [["harness", "inspect", "pi", "--cwd="], "--cwd requires a value"],
    [
      ["thread", "send", "abc", "--message=a", "--message", "b"],
      "--message may only be provided once",
    ],
  ])("rejects %j", async (arguments_, message) => {
    await expect(rejection(arguments_)).resolves.toEqual({ code: "INVALID_ARGUMENT", message });
  });

  it.each([
    [["harness", "account", "list", "--refresh=maybe", "pi"], "--refresh must be true or false"],
    [["harness", "recycle", "--refresh-account=maybe"], "--refresh-account must be true or false"],
    [
      ["harness", "account", "list", "pi", "extra"],
      "harness account list accepts at most one Harness identifier",
    ],
    [
      ["harness", "recycle", "pi", "extra"],
      "harness recycle accepts at most one Harness identifier",
    ],
    // An empty target comes from an unset shell variable: it is rejected, never read as "every
    // Harness" the way a missing target is.
    [["harness", "recycle", ""], "harness recycle requires a non-empty Harness identifier"],
    [
      ["harness", "account", "list", ""],
      "harness account list requires a non-empty Harness identifier",
    ],
    [
      ["harness", "account", "inspect", "pi"],
      "Unknown harness account command; use harness account list",
    ],
    [["harness", "recycle", "--refresh", "pi"], "Unknown option '--refresh'"],
  ])("rejects the invalid maintenance request %j", async (arguments_, message) => {
    await expect(rejection(arguments_)).resolves.toEqual({ code: "INVALID_ARGUMENT", message });
  });

  it("still shows help after an inline option value", async () => {
    const output = new PassThrough();
    await expect(
      runDelegationCli({ arguments: ["thread", "send", "abc", "--message=x", "--help"], output }),
    ).resolves.toBe(0);
    expect(outputText(output)).toContain("codexhost thread send");
  });

  it("resolves a relative --cwd against the caller process cwd", async () => {
    await expect(
      sentBody(["delegate", "start", "--harness", "pi", "--task", "work", "--cwd", "./sub"]),
    ).resolves.toMatchObject({ cwd: path.resolve(process.cwd(), "sub") });
    await expect(sentBody(["thread", "list", "--cwd", "../other"])).resolves.toMatchObject({
      cwd: path.resolve(process.cwd(), "../other"),
    });
  });

  it("rejects a malformed host ID encoding in a Thread reference", async () => {
    await expect(rejection(["thread", "read", "thread://abc?hostId=%E0%A4"])).resolves.toEqual({
      code: "INVALID_ARGUMENT",
      message: "Thread reference is invalid",
    });
  });

  it.each(["1e2", "0x10", " 7", "7 ", "+7", "7.0", "-1", "0"])(
    "rejects non-decimal Turn number %j",
    async (from) => {
      await expect(
        rejection(["thread", "read", "abc", "--view", "messages", "--from", from]),
      ).resolves.toEqual({
        code: "INVALID_ARGUMENT",
        message: "--from must be a positive integer",
      });
    },
  );

  it.each(["read", "wait"])(
    "forwards %s Turn ranges and rejects reversed ranges and removed options",
    async (command) => {
      await expect(
        sentBody(["thread", command, "abc", "--view", "messages", "--from", "2", "--to", "4"]),
      ).resolves.toMatchObject({ from: 2, to: 4 });
      for (const args of [
        ["--from", "4", "--to", "2"],
        ["--cursor", "old"],
        ["--limit", "3"],
      ]) {
        await expect(
          rejection(["thread", command, "abc", "--view", "messages", ...args]),
        ).resolves.toMatchObject({ code: "INVALID_ARGUMENT" });
      }
    },
  );

  it("rejects non-decimal timeouts", async () => {
    await expect(rejection(["thread", "wait", "abc", "--timeout-ms", "1e3"])).resolves.toEqual({
      code: "INVALID_ARGUMENT",
      message: "--timeout-ms must be a positive integer",
    });
  });
});
