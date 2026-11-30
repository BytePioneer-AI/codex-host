import { spawn } from "node:child_process";
import { OfficialProcessLifecycle } from "./official-process-lifecycle.js";

/** Keeps the tool's peer, parent and grandparent on genuine signed Desktop runtimes. */
export async function runDesktopMcpServer(arguments_: string[]): Promise<number> {
  const [command, ...args] = arguments_;
  if (!command) throw new Error("Desktop MCP executable is unavailable");
  const child = spawn(command, args, { stdio: "pipe", windowsHide: true });
  const lifecycle = new OfficialProcessLifecycle(child, {
    // Finish cleanup inside the MCP SDK's tool-host shutdown grace period.
    timeoutMs: 500,
    endInput: () => child.stdin.end(),
  });
  const done = Promise.withResolvers<number>();
  void lifecycle.closed.then(({ code }) => done.resolve(code ?? 1));
  const stop = () => {
    void lifecycle.stop().catch(done.reject);
  };
  const interrupt = () => {
    child.kill("SIGINT");
    stop();
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", stop);
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  child.stderr.on("error", stop);
  process.stdin.on("error", stop);
  process.stdout.on("error", stop);
  process.stderr.on("error", stop);
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout, { end: false });
  child.stderr.pipe(process.stderr, { end: false });
  if (process.stdin.readableEnded || process.stdin.destroyed) stop();
  try {
    return await done.promise;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", stop);
    process.stdin.off("end", stop);
    process.stdin.off("close", stop);
    process.stdin.off("error", stop);
    process.stdout.off("error", stop);
    process.stderr.off("error", stop);
    process.stdin.unpipe(child.stdin);
    process.stdin.pause();
    child.stdin.destroy();
    // The output pipes drain buffered responses before the tool host exits.
  }
}
