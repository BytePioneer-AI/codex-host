import { writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const [mode] = process.argv.slice(2);
const sessionId = "fixture-session";
const message = (data) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");

if (mode === "drain-child") {
  process.stdout.on("error", () => {});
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
  let scheduled = false;
  const scheduleLate = () => {
    if (scheduled) return;
    scheduled = true;
    clearTimeout(safetyExit);
    setTimeout(sendLate, 100);
  };
  const safetyExit = setTimeout(() => process.exit(0), 5_000);
  safetyExit.unref();
  process.once("disconnect", scheduleLate);
  process.send("ready");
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
    } else if (method === "session/prompt" && mode === "crash") {
      const child = spawn(process.execPath, [import.meta.filename, "drain-child"], {
        stdio: ["ignore", "inherit", "inherit", "ipc"],
        windowsHide: true,
      });
      child.once("message", () => process.exit(23));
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
