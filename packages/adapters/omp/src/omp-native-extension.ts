import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export const hookKeyEnv = "CODEXHOST_OMP_RPC_KEY";
export const hookStatus = "codexhost.rpc.v1";

export function proof(key: string, ...parts: readonly unknown[]): string {
  return createHmac("sha256", key).update(JSON.stringify(parts)).digest("base64url");
}

type Model = Record<string, unknown>;
const record = (value: unknown): value is Model =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Native account selection is not exposed to the payload hook. Never override an account veto. */
export function eligibleWireRoute(model: Model): boolean {
  if (model.providerType != null && model.providerType !== "openai-codex") return false;
  if (model.transport != null) return false;
  if (
    model.requestModelId != null &&
    (typeof model.requestModelId !== "string" || !/^gpt(?:[-.]|$)/iu.test(model.requestModelId))
  )
    return false;
  if (model.accountAccess == null) return true;
  return (
    record(model.accountAccess) &&
    Object.values(model.accountAccess).every((access) => {
      if (!record(access)) return false;
      const tiers = access.serviceTiers;
      return (
        tiers == null ||
        (Array.isArray(tiers) && (tiers.length === 0 || tiers.includes("priority")))
      );
    })
  );
}

const routeFields = [
  "provider",
  "api",
  "id",
  "requestModelId",
  "baseUrl",
  "providerType",
  "transport",
  "headers",
  "serviceTiers",
  "accountAccess",
];

export function requestScope(
  key: string,
  session: string,
  file: string | null,
  model: Model,
): string {
  return proof(key, "request", session, file, ...routeFields.map((field) => model[field] ?? null));
}

// Shipped inside the single-file Host plugin. OMP receives an explicit extension,
// not a global installation. Rebound subagent factories never act for the main agent.
export const ompHookSource = `import { createHmac } from "node:crypto";
const key = process.env.${hookKeyEnv};
delete process.env.${hookKeyEnv};
const sign = (...parts) => createHmac("sha256", key).update(JSON.stringify(parts)).digest("base64url");
const fields = ${JSON.stringify(routeFields)};
const main = ctx => ctx.mode === "rpc" && ctx.agent?.kind === "main";
export default function(pi) {
  if (!key) return;
  let durableSession;
  pi.on("before_agent_start", async (event, ctx) => {
    if (event.reason !== "prompt" || !main(ctx)) return;
    const manager = ctx.sessionManager;
    const file = manager.getSessionFile();
    const id = manager.getSessionId();
    if (!file || durableSession === id || !manager.ensureOnDisk) return;
    await manager.ensureOnDisk();
    ctx.ui.setStatus("${hookStatus}", sign("durable", id, file));
    durableSession = id;
  });
  const version = /^(\\d+)\\.(\\d+)\\.(\\d+)(?:\\+[^-]+)?$/.exec(pi.pi?.VERSION);
  if (!version) return;
  const [major, minor, patch] = version.slice(1).map(Number);
  if (major < 19 || (major === 19 && (minor < 4 || (minor === 4 && patch < 1)))) return;
  const status = state => (_event, ctx) => { if (main(ctx)) ctx.ui.setStatus("${hookStatus}", sign(state)); };
  pi.on("session_start", status("ready"));
  pi.on("session_switch", status("ready"));
  pi.on("session_shutdown", status("shutdown"));
  const title = sign("select");
  pi.on("before_provider_request", async ({payload}, ctx) => {
    const m = ctx.model;
    if (!main(ctx) || m?.provider !== "openai-codex" || m.api !== "openai-codex-responses" ||
        !/^gpt(?:[-.]|$)/i.test(m.id) || payload?.model !== (m.requestModelId ?? m.id)) return;
    const scope = sign("request", ctx.sessionManager.getSessionId(), ctx.sessionManager.getSessionFile() ?? null,
      ...fields.map(field => m[field] ?? null));
    const missed = () => ctx.ui.setStatus("${hookStatus}", sign("missed", scope));
    let lane;
    try {
      lane = await ctx.ui.input(title, scope, { timeout: 2000, onTimeout: missed });
    } catch {
      missed();
    }
    if (lane === "priority") return { ...payload, service_tier: "priority" };
  });
}
`;
const digest = createHash("sha256").update(ompHookSource).digest("hex");

export async function ensureOmpHook(environment: NodeJS.ProcessEnv): Promise<string> {
  const data =
    environment.CODEXHOST_DATA_DIR ??
    path.join(environment.HOME ?? environment.USERPROFILE ?? homedir(), ".codexhost");
  const directory = path.resolve(data, "extensions", "omp-rpc");
  const file = path.join(directory, `${digest}.js`);
  const matches = async () =>
    (await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    })) === ompHookSource;
  if (await matches()) return file;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, ompHookSource, { flag: "wx", mode: 0o600 });
    try {
      await rename(temporary, file);
    } catch (error) {
      if (!(await matches())) throw error;
    }
  } finally {
    await rm(temporary, { force: true });
  }
  return file;
}
