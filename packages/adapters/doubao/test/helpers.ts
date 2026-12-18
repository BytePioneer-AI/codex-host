import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HarnessOutput, HarnessSession } from "@codexhost/harness-adapter";

/** Collects a Session's outputs and waits for matching ones. */
export function record(session: HarnessSession) {
  const outputs: HarnessOutput[] = [];
  const waiters = new Set<() => void>();
  const done = (async () => {
    for await (const output of session.outputs) {
      outputs.push(output);
      for (const wake of waiters) wake();
    }
    for (const wake of waiters) wake();
  })();
  const events = () => outputs.flatMap((output) => (output.kind === "event" ? [output.event] : []));
  async function until<T>(find: () => T | undefined, timeoutMs = 10_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = find();
      if (found !== undefined) return found;
      if (Date.now() > deadline) throw new Error("Timed out waiting for Session output");
      await new Promise<void>((resolve) => {
        const wake = () => {
          waiters.delete(wake);
          resolve();
        };
        waiters.add(wake);
        setTimeout(wake, 50);
      });
    }
  }
  return {
    outputs,
    events,
    done,
    until,
    completed: (turnId: string) =>
      until(() =>
        events().find(
          (event): event is Extract<typeof event, { type: "turn.completed" }> =>
            event.type === "turn.completed" && event.turnId === turnId,
        ),
      ),
    interaction: () =>
      until(() =>
        outputs
          .flatMap((output) => (output.kind === "interaction" ? [output.interaction] : []))
          .at(-1),
      ),
  };
}

const fixture = fileURLToPath(new URL("./fixtures/doubao-cli.mjs", import.meta.url));

/** A `doubao` launcher in a temporary directory that runs the synthetic CLI. */
export async function fixtureCli() {
  const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-doubao-"));
  const command =
    process.platform === "win32" ? path.join(root, "doubao.cmd") : path.join(root, "doubao");
  await writeFile(
    command,
    process.platform === "win32"
      ? `@"${process.execPath}" "${fixture}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
  );
  await chmod(command, 0o755);
  const log = path.join(root, "invocations.jsonl");
  return {
    root,
    command,
    environment: (scenario = "ready"): NodeJS.ProcessEnv => ({
      ...process.env,
      CODEXHOST_DOUBAO_COMMAND: command,
      DOUBAO_FIXTURE_HOME: root,
      DOUBAO_FIXTURE_LOG: log,
      DOUBAO_FIXTURE_SCENARIO: scenario,
    }),
    invocations: async (): Promise<
      Array<{
        argv: string[];
        pid: number;
        delegation: string | null;
        runtimeToken: string | null;
        runtimeEndpoint: string | null;
        cliPath: string | null;
      }>
    > =>
      (await readFile(log, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              argv: string[];
              pid: number;
              delegation: string | null;
              runtimeToken: string | null;
              runtimeEndpoint: string | null;
              cliPath: string | null;
            },
        ),
    remove: () => rm(root, { recursive: true, force: true }),
  };
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
