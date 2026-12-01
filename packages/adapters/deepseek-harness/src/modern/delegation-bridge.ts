import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export const DELEGATION_ENDPOINT = "codexhost/delegation";
export const DELEGATION_BRIDGE_TOKEN = "CODEXHOST_DSH_BRIDGE_TOKEN";

const ENVIRONMENT_KEYS = [
  "CODEXHOST_RUNTIME_ENDPOINT",
  "CODEXHOST_RUNTIME_TOKEN",
  "CODEXHOST_THREAD_ID",
  "CODEXHOST_CLI_PATH",
] as const;

/** Only the current Thread's complete delegation environment may enter a shell call. */
export function delegationEnvironment(
  environment: NodeJS.ProcessEnv | undefined,
): Record<string, string> | undefined {
  if (!environment || ENVIRONMENT_KEYS.some((key) => !environment[key])) {
    return undefined;
  }
  return Object.fromEntries(ENVIRONMENT_KEYS.map((key) => [key, environment[key] as string]));
}

// Loaded through DSH's supported --patch mechanism. No credentials enter these files.
// shellEnv owns the DSH_* namespace and restores it after subprocess credential scrubbing.
export const DELEGATION_PLUGIN_SOURCE = String.raw`
export const name = "codexhost-delegation";
export const inject = ["webServer", "shellEnv"];

export async function apply(ctx) {
  const { timingSafeEqual } = await import("node:crypto");
  const secret = process.env.CODEXHOST_DSH_BRIDGE_TOKEN;
  if (!secret) {
    throw new Error("CodexHost delegation bridge credential is missing");
  }
  const expected = Buffer.from("Bearer " + secret);
  const keys = [
    "CODEXHOST_RUNTIME_ENDPOINT",
    "CODEXHOST_RUNTIME_TOKEN",
    "CODEXHOST_THREAD_ID",
    "CODEXHOST_CLI_PATH",
  ];
  const sessions = new Map();
  const variables = Object.fromEntries(keys.map((key) => [
    "DSH_" + key,
    { description: "CodexHost delegation identity for the current Session" },
  ]));
  ctx.shellEnv.register({
    name,
    variables,
    resolve(execution) {
      const sessionId = execution.agent?.session.header.id;
      const environment = sessions.get(sessionId);
      if (!environment) {
        return {};
      }
      return Object.fromEntries(keys.map((key) => ["DSH_" + key, environment[key]]));
    },
  });
  ctx.effect(() => {
    const unregisterRoute = ctx.webServer.register({
      kind: "exact",
      path: "/api/codexhost/delegation",
      async handler(req, res) {
        const actual = Buffer.from(req.headers.authorization || "");
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
          res.writeHead(403).end();
          return;
        }
        if (req.method !== "POST") {
          res.writeHead(405).end();
          return;
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 65536) {
            res.writeHead(413).end();
            return;
          }
          chunks.push(Buffer.from(chunk));
        }
        let request;
        try {
          request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          res.writeHead(400).end();
          return;
        }
        const args = request?.payload?.args;
        const environment = args?.environment;
        const valid = request?.type === "client-request"
          && typeof request.rpcId === "string"
          && request.method === "codexhost/delegation"
          && typeof args?.sessionId === "string"
          && args.sessionId.length > 0
          && (environment === null || (
            environment && typeof environment === "object" && !Array.isArray(environment)
            && Object.keys(environment).length === keys.length
            && keys.every((key) => typeof environment[key] === "string"
              && environment[key].length > 0 && environment[key].length < 16384)
            && environment.CODEXHOST_RUNTIME_TOKEN.startsWith("cht_")
          ));
        if (!valid) {
          res.writeHead(400).end();
          return;
        }
        if (environment === null) {
          sessions.delete(args.sessionId);
        } else {
          sessions.set(args.sessionId, Object.freeze({ ...environment }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          type: "server-response",
          rpcId: request.rpcId,
          result: { ok: true },
        }));
      },
    });
    return () => {
      unregisterRoute();
      sessions.clear();
    };
  });
}
`;

export interface DelegationBridge {
  readonly patchPath: string;
  readonly token: string;
  dispose(): Promise<void>;
}

/** Materialize only executable code and a profile overlay; secrets stay in process memory. */
export async function createDelegationBridge(): Promise<DelegationBridge> {
  const directory = await mkdtemp(path.join(tmpdir(), "codexhost-dsh-"));
  const patchPath = path.join(directory, "delegation.patch.yml");
  try {
    const pluginPath = path.join(directory, "delegation.mjs");
    await writeFile(pluginPath, DELEGATION_PLUGIN_SOURCE, { mode: 0o600 });
    await writeFile(
      patchPath,
      JSON.stringify([{ insert: [{ id: "codexhost-delegation", name: pluginPath }] }]),
      { mode: 0o600 },
    );
    return {
      patchPath,
      token: randomBytes(32).toString("base64url"),
      dispose: () => rm(directory, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
