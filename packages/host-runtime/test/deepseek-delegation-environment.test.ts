import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";

import { describe, expect, it } from "vitest";

import { boundDelegationToken, verifyDelegationBearerToken } from "../src/bearer-token.js";
import { deepSeekDelegationEnvironment } from "../src/deepseek-delegation-environment.js";
import { runDelegationCli } from "../src/delegation-cli.js";

function overlay(endpoint: string): NodeJS.ProcessEnv {
  return {
    DSH_SHELL: "1",
    DSH_SESSION_ID: "native-session",
    CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:1",
    DSH_CODEXHOST_RUNTIME_ENDPOINT: endpoint,
    DSH_CODEXHOST_RUNTIME_TOKEN: boundDelegationToken("test-runtime", "parent-thread"),
    DSH_CODEXHOST_THREAD_ID: "parent-thread",
    DSH_CODEXHOST_CLI_PATH: "/host/cli",
  };
}

describe("DSH per-execution delegation environment", () => {
  it("authenticates the ordinary CLI as its bound Thread and infers the parent", async () => {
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
      const environment = overlay(endpoint);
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
  });

  it("preserves explicit Host credentials and ignores incomplete or non-DSH overlays", () => {
    const environment = overlay("http://127.0.0.1:2");
    const explicit = { ...environment, CODEXHOST_RUNTIME_TOKEN: "explicit" };
    expect(deepSeekDelegationEnvironment(explicit)).toBe(explicit);
    for (const key of ["DSH_SHELL", "DSH_SESSION_ID", "DSH_CODEXHOST_THREAD_ID"]) {
      const incomplete = { ...environment };
      delete incomplete[key];
      expect(deepSeekDelegationEnvironment(incomplete)).toBe(incomplete);
    }
  });
});
