import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isId } from "./paths.js";
import { submissionTimeout } from "./submission.js";

export const pipeVersion = 8;

export function failure(code: string) {
  return Object.assign(new Error("Antigravity Desktop: " + code), { code });
}

export function pipeName(key: string) {
  if (!isId(key)) throw failure("unavailable");
  const name = createHash("sha256").update(key).digest("hex").slice(0, 32);
  return process.platform === "win32"
    ? "\\\\.\\pipe\\codexhost-desktop-" + name
    : join(tmpdir(), "ch-ag-" + name + ".sock");
}

// Only control requests cross the pipe. Replies are durable even after the
// native process exits, and reading a snapshot never sends a prompt to the App.
export async function call(
  root: string,
  path: string,
  payload: object,
  signal?: AbortSignal,
): Promise<unknown> {
  // The App can restart its Sidecar between turns. Resolve the pipe once per request,
  // without replaying a submission whose delivery is uncertain.
  const key = await readFile(join(root, "endpoint"), "utf8").catch(() => {
    throw failure("unavailable");
  });
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: pipeName(key),
        method: "POST",
        path,
        agent: false,
        signal,
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
          if (body.length > (path === "/ping" || path === "/question" ? 128 * 1024 : 2048))
            res.destroy(new Error("Oversized reply"));
        });
        res.on("error", () => reject(failure("unavailable")));
        res.on("end", () => {
          try {
            const response = JSON.parse(body);
            if (res.statusCode === 200) resolve(response);
            else reject(failure(response.code || "nativeFailure"));
          } catch {
            reject(failure("protocolError"));
          }
        });
      },
    );
    const timeout =
      path === "/start"
        ? submissionTimeout
        : path === "/answer"
          ? 20000
          : path === "/cancel"
            ? 8000
            : 3000;
    req.setTimeout(timeout, () => req.destroy(new Error("Sidecar timeout")));
    req.on("error", () => reject(failure("unavailable")));
    req.end(JSON.stringify(payload));
  });
}
