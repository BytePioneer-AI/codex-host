import { open, realpath } from "node:fs/promises";
import path from "node:path";

const MAX_METADATA_BYTES = 1024 * 1024;
const REFERENCE_READ_TIMEOUT_MS = 2_000;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function readReferenceResult(request: () => Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const response = await Promise.race([
    request(),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), REFERENCE_READ_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  return record(response) && !response.error && record(response.result) ? response.result : null;
}

/** Check the session's bounded metadata and its live Desktop MCP tools. */
export async function nativeThreadSupportsReferences(input: {
  codexHome: string;
  threadId: string;
  readThread(): Promise<unknown>;
  listDesktopMcpTools?(): Promise<unknown>;
}): Promise<boolean> {
  try {
    const result = await readReferenceResult(() => input.readThread());
    const thread = result && record(result.thread) ? result.thread : null;
    if (thread?.id !== input.threadId || typeof thread.path !== "string") return false;
    const rollout = await realpath(thread.path);
    let allowed = false;
    for (const directory of ["sessions", "archived_sessions"]) {
      const root = await realpath(path.join(input.codexHome, directory)).catch(() => null);
      if (root === null) continue;
      const relative = path.relative(root, rollout);
      if (
        relative &&
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
      ) {
        allowed = true;
        break;
      }
    }
    if (!allowed) return false;
    const file = await open(rollout, "r");
    try {
      if (!(await file.stat()).isFile()) return false;
      const bytes = Buffer.alloc(MAX_METADATA_BYTES);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      const newline = bytes.subarray(0, bytesRead).indexOf(0x0a);
      if (newline < 0) return false;
      const line: unknown = JSON.parse(bytes.subarray(0, newline).toString("utf8"));
      if (!record(line) || line.type !== "session_meta" || !record(line.payload)) return false;
      const metadata = line.payload;
      if (metadata.id !== input.threadId) return false;
      const dynamicTools = metadata.dynamic_tools;
      if (
        Array.isArray(dynamicTools) &&
        dynamicTools.some((tool: unknown) => {
          if (!record(tool)) return false;
          if (tool.type === "namespace") {
            return (
              tool.name === "codex_app" &&
              Array.isArray(tool.tools) &&
              tool.tools.some((item: unknown) => record(item) && item.name === "read_thread")
            );
          }
          return tool.name === "read_thread";
        })
      )
        return true;
    } finally {
      await file.close();
    }

    if (!input.listDesktopMcpTools) return false;
    const status = await readReferenceResult(input.listDesktopMcpTools);
    return (
      Array.isArray(status?.data) &&
      status.data.some(
        (server: unknown) =>
          record(server) &&
          server.name === "codex_app" &&
          server.toolsError == null &&
          (server.authStatus === "unsupported" ||
            server.authStatus === "bearerToken" ||
            server.authStatus === "oAuth") &&
          record(server.tools) &&
          Object.values(server.tools).some((tool) => record(tool) && tool.name === "read_thread"),
      )
    );
  } catch {
    // Restore the native capability only with affirmative evidence from the target Thread.
    return false;
  }
}
