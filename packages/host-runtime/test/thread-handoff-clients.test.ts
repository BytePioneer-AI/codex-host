import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { threadHandoffReturnResultSchema } from "@codexhost/shared-contracts";
import { runDelegationCli } from "../src/delegation-cli.js";
import {
  handoffRoutes,
  routeHandoff,
  type DelegationHandoffApi,
} from "../src/delegation-handoff.js";
import {
  DELEGATION_RUNTIME_ENDPOINT_ENV,
  DELEGATION_RUNTIME_TOKEN_ENV,
} from "../src/delegation-types.js";

const watchOutcome = {
  reboundWatches: [
    {
      id: "set",
      provider: "thread-watch",
      kind: "watchSet",
      memberCount: 2,
      previousState: "watching",
      status: "rebound",
    },
  ],
  inFlightWatches: [
    {
      id: "sent",
      provider: "thread-watch",
      kind: "watch",
      threadId: "child",
      reason: "Send started",
    },
  ],
  watchRebindFailures: [{ message: "Watch store unavailable" }],
};

function handoffs(): DelegationHandoffApi {
  return {
    handback: async (params) =>
      threadHandoffReturnResultSchema.parse({
        threadId: params.targetThreadId,
        handoffReturn: {
          sourceThreadId: params.sourceThreadId,
          sourceHarnessId: "pi",
          targetHarnessId: "codex",
          includedTurns: 1,
          omittedTurns: 0,
          preview: "Progress",
          createdAtMs: 1,
        },
        ...(params.rebindWatches ? watchOutcome : {}),
      }),
    link: vi.fn(),
    unlink: vi.fn(),
    chain: vi.fn(),
  };
}

it("accepts opt-in watch transfer at the public handback boundary", async () => {
  await expect(
    routeHandoff(handoffs(), handoffRoutes.handback, {
      sourceThreadId: "source",
      targetThreadId: "target",
      rebindWatches: true,
    }),
  ).resolves.toMatchObject(watchOutcome);
});

it.each([
  ["enabled", ["--rebind-watches"], true],
  ["disabled", ["--rebind-watches", "false"], false],
  ["omitted", [], false],
] as const)(
  "reports the CLI handback watch outcome when the option is %s",
  async (_case, flag, enabled) => {
    const output = new PassThrough();
    const code = await runDelegationCli({
      arguments: ["thread", "handback", "source", "--to", "target", ...flag, "--format", "compact"],
      environment: {
        [DELEGATION_RUNTIME_ENDPOINT_ENV]: "http://127.0.0.1",
        [DELEGATION_RUNTIME_TOKEN_ENV]: "example",
      },
      output,
      diagnosticOutput: new PassThrough(),
      fetchImpl: async (url, init) => {
        expect(new URL(String(url)).pathname).toBe(handoffRoutes.handback);
        const body = JSON.parse(String(init?.body));
        return Response.json(await routeHandoff(handoffs(), handoffRoutes.handback, body));
      },
    });
    expect(code).toBe(0);
    const result = JSON.parse(output.read().toString());
    if (enabled) expect(result).toMatchObject(watchOutcome);
    else expect(result).not.toHaveProperty("reboundWatches");
  },
);
