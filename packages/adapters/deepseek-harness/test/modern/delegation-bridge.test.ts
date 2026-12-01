import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  createDelegationBridge,
  delegationEnvironment,
} from "../../src/modern/delegation-bridge.js";
import { supportsDeepSeekDelegationBridge } from "../../src/profiles/profile.js";

type Contributor = {
  resolve(execution: { agent?: { session: { header: { id: string } } } }): Record<string, string>;
};

function environment(thread: string) {
  return {
    CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:1234",
    CODEXHOST_RUNTIME_TOKEN: `opaque-${thread}-credential`,
    CODEXHOST_THREAD_ID: thread,
    CODEXHOST_CLI_PATH: "/host/cli",
  };
}

describe("DSH delegation bridge", () => {
  it("isolates opaque per-Session credentials, authenticates updates and clears closed bindings", async () => {
    const bridge = await createDelegationBridge();
    const tokenKey = "CODEXHOST_DSH_BRIDGE_TOKEN";
    const previous = process.env[tokenKey];
    process.env[tokenKey] = bridge.token;
    let contributor: Contributor | undefined;
    type Route = {
      path: string;
      handler(req: IncomingMessage, res: ServerResponse): Promise<void>;
    };
    const routes = new Map<string, Route>();
    let dispose: (() => void) | undefined;
    const server = createServer((req, res) => {
      void routes.get("/api/codexhost/delegation")?.handler(req, res);
    });
    try {
      const modulePath = path.join(path.dirname(bridge.patchPath), "delegation.mjs");
      const plugin = await import(pathToFileURL(modulePath).href);
      const apply = async () => {
        await plugin.apply({
          shellEnv: {
            register(value: Contributor) {
              contributor = value;
            },
          },
          webServer: {
            register(route: Route) {
              if (routes.has(route.path)) {
                throw new Error(`Duplicate route: ${route.path}`);
              }
              routes.set(route.path, route);
              return () => {
                if (routes.get(route.path) === route) {
                  routes.delete(route.path);
                }
              };
            },
          },
          effect(callback: () => () => void) {
            dispose = callback();
          },
        });
      };
      await apply();
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const update = async (
        sessionId: string,
        value: Record<string, string> | null,
        token = bridge.token,
      ) =>
        fetch(endpoint, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({
            type: "client-request",
            rpcId: "request",
            method: "codexhost/delegation",
            payload: { args: { sessionId, environment: value } },
          }),
        });
      const resolve = (id: string) =>
        contributor?.resolve({ agent: { session: { header: { id } } } });
      expect((await update("first", environment("first"), "wrong")).status).toBe(403);
      expect(resolve("first")).toEqual({});
      expect((await update("first", environment("first"))).status).toBe(200);
      expect((await update("second", environment("second"))).status).toBe(200);
      expect(resolve("first")).toEqual(
        Object.fromEntries(
          Object.entries(environment("first")).map(([key, value]) => [`DSH_${key}`, value]),
        ),
      );
      expect(resolve("second")?.DSH_CODEXHOST_THREAD_ID).toBe("second");
      expect(resolve("unknown")).toEqual({});
      expect(contributor?.resolve({})).toEqual({});
      expect(
        (await update("first", { ...environment("first"), OTHER_SECRET: "unrelated" })).status,
      ).toBe(400);
      expect((await update("first", null)).status).toBe(200);
      expect(resolve("first")).toEqual({});
      expect(resolve("second")?.DSH_CODEXHOST_RUNTIME_TOKEN).toBe("opaque-second-credential");
      dispose?.();
      expect(routes.size).toBe(0);
      expect(resolve("second")).toEqual({});
      await apply();
      expect(routes.size).toBe(1);
      expect(resolve("second")).toEqual({});
      const reloaded = environment("reloaded");
      expect((await update("second", reloaded)).status).toBe(200);
      expect(resolve("second")?.DSH_CODEXHOST_THREAD_ID).toBe("reloaded");
      dispose?.();
      expect(routes.size).toBe(0);
      expect(resolve("second")).toEqual({});
      for (const file of [bridge.patchPath, modulePath]) {
        expect(await readFile(file, "utf8")).not.toContain(bridge.token);
        if (process.platform !== "win32") {
          expect((await stat(file)).mode & 0o777).toBe(0o600);
        }
      }
    } finally {
      dispose?.();
      if (previous === undefined) {
        delete process.env[tokenKey];
      } else {
        process.env[tokenKey] = previous;
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await bridge.dispose();
    }
    await expect(stat(bridge.patchPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("passes only complete Thread environments and leaves older DSH versions unchanged", () => {
    expect(delegationEnvironment({ ...environment("first"), OTHER_SECRET: "unrelated" })).toEqual(
      environment("first"),
    );
    expect(delegationEnvironment({ CODEXHOST_RUNTIME_TOKEN: "incomplete" })).toBeUndefined();
    expect(supportsDeepSeekDelegationBridge("0.2.2-rc.4")).toBe(false);
    expect(supportsDeepSeekDelegationBridge("0.2.2-rc.5")).toBe(true);
    expect(supportsDeepSeekDelegationBridge("0.2.3-alpha.3")).toBe(true);
    expect(supportsDeepSeekDelegationBridge("unknown")).toBe(false);
  });
});
