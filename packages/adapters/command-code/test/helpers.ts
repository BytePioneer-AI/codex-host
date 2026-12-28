import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HarnessOutput, HarnessSession } from "@codexhost/harness-adapter";

const fixture = fileURLToPath(new URL("./fixtures/command-code-cli.mjs", import.meta.url));

export interface FixtureCli {
  root: string;
  home: string;
  project: string;
  command: string;
  environment(scenario?: string): NodeJS.ProcessEnv;
  invocations(): Promise<
    Array<{
      argv: string[];
      pid: number;
      cwd: string;
      hasApiKey: boolean;
      apiKeyHash: string | null;
      delegation: string | null;
    }>
  >;
  writeAuthFile(userName?: string): Promise<void>;
  remove(): Promise<void>;
}

export async function fixtureCli(): Promise<FixtureCli> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-command-code-"));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  await Promise.all([mkdir(home), mkdir(project)]);
  const command =
    process.platform === "win32"
      ? path.join(root, "command-code.cmd")
      : path.join(root, "command-code");
  await writeFile(
    command,
    process.platform === "win32"
      ? `@"${process.execPath}" "${fixture}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
  );
  await chmod(command, 0o755);
  const log = path.join(root, "invocations.jsonl");
  const authFile = path.join(home, ".commandcode", "auth.json");
  return {
    root,
    home,
    project,
    command,
    environment(scenario = "ready"): NodeJS.ProcessEnv {
      return {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CODEXHOST_COMMAND_CODE_COMMAND: command,
        COMMAND_CODE_FIXTURE_SCENARIO: scenario,
        COMMAND_CODE_FIXTURE_LOG: log,
        COMMAND_CODE_API_KEY: "",
      };
    },
    invocations: async () =>
      (await readFile(log, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              argv: string[];
              pid: number;
              cwd: string;
              hasApiKey: boolean;
              apiKeyHash: string | null;
              delegation: string | null;
            },
        ),
    writeAuthFile: async (userName = "Fixture User") => {
      await mkdir(path.dirname(authFile), { recursive: true });
      await writeFile(
        authFile,
        JSON.stringify({
          apiKey: "fixture-auth-key",
          userId: "fixture-user-id",
          userName,
          authenticatedAt: "2026-01-01T00:00:00.000Z",
        }),
      );
    },
    remove: () => rm(root, { recursive: true, force: true }),
  };
}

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
  const interactions = () =>
    outputs.flatMap((output) => (output.kind === "interaction" ? [output.interaction] : []));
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
    interactions,
    done,
    until,
    completed: (turnId: string) =>
      until(() =>
        events().find(
          (event): event is Extract<typeof event, { type: "turn.completed" }> =>
            event.type === "turn.completed" && event.turnId === turnId,
        ),
      ),
    interaction: (index = 0) => until(() => interactions()[index]),
  };
}
