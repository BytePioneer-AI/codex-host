import { writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const [mode] = process.argv.slice(2);
const sessionId = "fixture-session";
const message = (data) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");

if (mode === "crash") {
  // Keep stdio untouched in the leader so Windows never binds the pipe FILE_OBJECT to this
  // process's IOCP, and detach on Windows so libuv's KILL_ON_JOB_CLOSE job object does not
  // terminate crash-worker the moment the leader exits.
  const worker = spawn(process.execPath, [import.meta.filename, "crash-worker"], {
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    detached: process.platform === "win32",
    windowsHide: true,
  });
  worker.once("message", () => process.exit(23));
  worker.once("exit", (code) => process.exit(code ?? 0));
} else if (mode === "stubborn-child") {
  if (process.platform !== "win32") process.on("SIGTERM", () => {});
  setInterval(() => {}, 10_000);
  process.send("ready");
  process.disconnect();
} else {
  const stubborn = mode === "stubborn" || mode === "leader-exits-stubborn";
  const descendant = stubborn
    ? spawn(process.execPath, [import.meta.filename, "stubborn-child"], {
        stdio: ["ignore", "inherit", "inherit", "ipc"],
        windowsHide: true,
      })
    : undefined;
  const ready = descendant
    ? new Promise((resolve) => descendant.once("message", resolve))
    : Promise.resolve();
  if (!stubborn) {
    process.stdout.write("fixture banner\r\n");
    process.stderr.write("Authorization: Bear");
    process.stderr.write("er fixture-secret\r\nfollow-up\n");
  }
  const lines = createInterface({ input: process.stdin });
  lines.on("line", async (line) => {
    const { method, id } = JSON.parse(line);
    if (method === "initialize") {
      await ready;
      message({
        id,
        result: { protocolVersion: 1, _meta: { pid: process.pid, descendant: descendant?.pid } },
      });
    } else if (method === "session/prompt" && mode === "crash-worker") {
      process.stdout.on("error", () => {});
      let scheduled = false;
      const sendLate = () => {
        message({
          method: "session/request_permission",
          id: "late",
          params: { sessionId, options: [], toolCall: { toolCallId: "late" } },
        });
        message({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "drained" },
            },
          },
        });
      };
      const safetyExit = setTimeout(() => process.exit(0), 5_000);
      process.once("disconnect", () => {
        if (scheduled) return;
        scheduled = true;
        clearTimeout(safetyExit);
        setTimeout(sendLate, 100);
      });
      lines.close();
      process.stdin.pause();
      process.send("exit-now");
    } else if (method === "session/prompt" && mode === "leader-exits-stubborn") {
      process.exit(0);
    }
  });
  if (stubborn) {
    // The leader exits on SIGTERM while the descendant still owns the pipes.
    setInterval(() => {}, 10_000);
  } else {
    lines.on("close", () => {
      if (process.env.ACP_EOF_ACK) writeFileSync(process.env.ACP_EOF_ACK, "stdin EOF");
    });
  }
}
