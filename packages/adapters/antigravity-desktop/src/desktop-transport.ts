import type { Menu } from "./desktop-hub.js";
import { callAt, endpoint, failure, pipeBuild, pipeVersion } from "./pipe.js";

export type DesktopControl = (
  path: "/start" | "/cancel" | "/question" | "/answer",
  payload: object,
  signal: AbortSignal,
) => Promise<unknown>;

// A Sidecar restart rotates the endpoint. Pin each operation to the exact
// launch whose handshake succeeded. Only a caller may decide to retry.
export function desktopTransport(root: string, cwd?: string, importedId?: string) {
  let verified: string | undefined;
  async function verify(key: string, signal?: AbortSignal) {
    const ping = (await callAt(key, "/ping", { cwd, importedId }, signal)) as {
      version?: number;
      build?: string;
      menu?: Menu;
    };
    if (!Number.isSafeInteger(ping?.version)) throw failure("protocolError");
    if (ping.version !== pipeVersion || ping.build !== pipeBuild) {
      const build =
        typeof ping.build === "string" && /^\d+\.\d+\.\d+$/u.test(ping.build)
          ? ping.build
          : "unknown";
      throw Object.assign(
        new Error(
          `CodexHost Desktop Sidecar is running protocol v${ping.version}, build ${build}. ` +
            `The Host expects v${pipeVersion}, build ${pipeBuild}. ` +
            "Check the installed files. If the Host is current, restart CodexHost Desktop in Antigravity Desktop's Sidecars settings and retry without restarting CodexHost. If the Host is outdated, restart CodexHost after other threads finish.",
        ),
        { code: "configurationRequired" },
      );
    }
    if (!ping.menu?.rows?.length) throw failure("protocolError");
    verified = key;
    return ping.menu;
  }

  const control: DesktopControl = async (path, payload, signal) => {
    const key = await endpoint(root);
    if (key !== verified) await verify(key, signal);
    return callAt(key, path, payload, signal);
  };
  return {
    control,
    async ping(signal?: AbortSignal) {
      return verify(await endpoint(root), signal);
    },
  };
}
