import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { boundDelegationToken, verifyDelegationBearerToken } from "../src/bearer-token.js";
import { runDelegationCli } from "../src/delegation-cli.js";

function overlay(endpoint: string, prefix = "DSH"): NodeJS.ProcessEnv {
  return {
    CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:1",
    [`${prefix}_CODEXHOST_RUNTIME_ENDPOINT`]: endpoint,
    [`${prefix}_CODEXHOST_RUNTIME_TOKEN`]: boundDelegationToken("test-runtime", "parent-thread"),
    [`${prefix}_CODEXHOST_THREAD_ID`]: "parent-thread",
    [`${prefix}_CODEXHOST_CLI_PATH`]: "/host/cli",
    OTHER_CODEXHOST_RUNTIME_TOKEN: "incomplete-source",
  };
}

describe("prefixed CLI delegation environment", () => {
  it.each(["DSH", "OTHER_AGENT"])(
    "authenticates the CLI using the unique complete %s prefix and infers the parent",
    async (prefix) => {
      const requests: { identity: unknown; body: Record<string, unknown> }[] = [];
      const server = createServer(async (req, res) => {
        const identity = verifyDelegationBearerToken(req.headers.authorization, "test-runtime");
        if (identity?.kind !== "thread") {
          res.writeHead(401).end();
          return;
        }
        let text = "";
        for await (const chunk of req) {
          text += chunk.toString();
        }
        const body = JSON.parse(text) as Record<string, unknown>;
        requests.push({ identity, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ threadId: "child", parentThreadId: body.parentThreadId }));
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const environment = overlay(endpoint, prefix);
        const output = new PassThrough();
        const diagnosticOutput = new PassThrough();
        const code = await runDelegationCli({
          arguments: ["delegate", "start", "--harness", "pi", "--task", "test"],
          environment,
          output,
          diagnosticOutput,
        });
        expect(diagnosticOutput.read()?.toString() ?? "").toBe("");
        expect(code).toBe(0);
        expect(requests).toEqual([
          {
            identity: { kind: "thread", threadId: "parent-thread" },
            body: expect.objectContaining({ parentThreadId: "parent-thread" }),
          },
        ]);
        expect(environment.CODEXHOST_RUNTIME_TOKEN).toBeUndefined();
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) {
              reject(error);
            } else {
              resolve();
            }
          });
          server.closeAllConnections();
        });
      }
    },
  );

  it("preserves explicit Host credentials ahead of a complete prefixed environment", async () => {
    const environment = {
      ...overlay("http://127.0.0.1:2"),
      CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:3",
      CODEXHOST_RUNTIME_TOKEN: "explicit-token",
      CODEXHOST_THREAD_ID: "explicit-parent",
    };
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toContain("http://127.0.0.1:3/");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer explicit-token");
      expect(JSON.parse(String(init?.body))).toMatchObject({ parentThreadId: "explicit-parent" });
      return new Response(JSON.stringify({ threadId: "child" }), {
        headers: { "content-type": "application/json" },
      });
    });
    await expect(
      runDelegationCli({
        arguments: ["delegate", "start", "--harness", "pi", "--task", "test"],
        environment,
        output: new PassThrough(),
        diagnosticOutput: new PassThrough(),
        fetchImpl,
      }),
    ).resolves.toBe(0);
    expect(fetchImpl).toHaveBeenCalled();
  });

  it.each([
    ["missing endpoint", { DSH_CODEXHOST_RUNTIME_ENDPOINT: undefined }],
    ["split prefixes without a complete source", { DSH_CODEXHOST_RUNTIME_TOKEN: undefined }],
    ["missing Thread ID", { DSH_CODEXHOST_THREAD_ID: undefined }],
    ["empty CLI path", { DSH_CODEXHOST_CLI_PATH: "" }],
    ["multiple complete prefixes", overlay("http://127.0.0.1:4", "SECOND")],
    [
      "empty prefix",
      { ...overlay("http://127.0.0.1:4", ""), DSH_CODEXHOST_RUNTIME_TOKEN: undefined },
    ],
  ])(
    "ignores %s without partially restoring or modifying the environment",
    async (_name, overrides) => {
      const environment = { ...overlay("http://127.0.0.1:2"), ...overrides };
      const original = { ...environment };
      const fetchImpl = vi.fn<typeof fetch>();
      const diagnosticOutput = new PassThrough();
      await expect(
        runDelegationCli({
          arguments: ["thread", "read", "target"],
          environment,
          output: new PassThrough(),
          diagnosticOutput,
          fetchImpl,
        }),
      ).resolves.toBe(1);
      expect(diagnosticOutput.read()?.toString()).toContain("CODEXHOST_RUNTIME_TOKEN");
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(environment).toEqual(original);
    },
  );
});
