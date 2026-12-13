import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AcpProcess, type AcpProcessOptions, type AcpStderrPolicy } from "@codexhost/adapter-acp";
import { expect, test, vi } from "vitest";

const fixture = fileURLToPath(new URL("./fixture-agent.mjs", import.meta.url));
function spawnFixture(mode: string, options: Partial<AcpProcessOptions> = {}) {
  return AcpProcess.spawn({
    invocation: {
      command: process.execPath,
      arguments: [fixture, mode],
      windowsVerbatimArguments: false,
    },
    stdoutFilter: { onLine: (line) => line.startsWith("{") },
    environment: { ...process.env, NODE_NO_WARNINGS: "1" },
    ...options,
  });
}

test.each(["discard", "tail", "lines"] as const)(
  "spawn and graceful stdin EOF with stderr %s",
  async (mode) => {
    const lines: string[] = [];
    const stdout: string[] = [];
    const stderr: AcpStderrPolicy =
      mode === "discard"
        ? mode
        : mode === "tail"
          ? { mode, maxBytes: 120 }
          : {
              mode,
              keepTail: true,
              onLine: (line) => {
                lines.push(line);
              },
            };
    const directory = mkdtempSync(join(tmpdir(), "acp-eof-"));
    const acknowledgement = join(directory, "ack");
    const acp = spawnFixture("graceful", {
      environment: { ...process.env, NODE_NO_WARNINGS: "1", ACP_EOF_ACK: acknowledgement },
      stderr,
      stdoutFilter: {
        onLine: (line) => {
          stdout.push(line);
          return line.startsWith("{");
        },
      },
    });
    try {
      const response = await acp.bounded(acp.connection.initialize({ protocolVersion: 1 }));
      expect(stdout).toContain("fixture banner");
      expect(response.protocolVersion).toBe(1);
      if (mode !== "discard") {
        await vi.waitFor(() => expect(acp.stderrTail).toContain("follow-up"));
        expect(acp.stderrTail).not.toContain("fixture-secret");
      } else expect(acp.stderrTail).toBe("");
      if (mode === "lines")
        await vi.waitFor(() =>
          expect(lines).toEqual(["Authorization: Bearer fixture-secret", "follow-up"]),
        );
    } finally {
      try {
        await acp.close();
        expect(readFileSync(acknowledgement, "utf8")).toBe("stdin EOF");
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
    const pid = JSON.parse(stdout.find((line) => line.startsWith("{")) ?? "{}").result._meta
      .pid as number;
    expect(isRunning(pid)).toBe(false);
  },
);

test.each([0, 800])(
  "drains existing stdout for %ims after exit while retiring business RPC handlers",
  async (exitDrainMs) => {
    const updates: string[] = [];
    const permissions: string[] = [];
    const acp = spawnFixture("crash", {
      exitDrainMs,
      onSessionUpdate: ({ update }) => {
        updates.push(update.sessionUpdate);
      },
      clientHandlers: {
        requestPermission: async ({ toolCall }) => {
          permissions.push(toolCall.toolCallId);
          return { outcome: { outcome: "cancelled" } };
        },
      },
    });
    try {
      await acp.bounded(acp.connection.initialize({ protocolVersion: 1 }));
      await expect(
        acp.bounded(acp.connection.prompt({ sessionId: "fixture-session", prompt: [] }), null),
      ).rejects.toMatchObject({ code: "processExited" });
      expect(updates).toEqual(exitDrainMs > 0 ? ["agent_message_chunk"] : []);
      expect(permissions).toEqual([]);
      expect(acp.isClosedOrFaulted).toBe(true);
    } finally {
      await acp.close();
    }
  },
);

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
  if (process.platform === "win32") return true;
  // Container PID 1 may delay reaping an orphaned, already dead process.
  try {
    return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
      .trim()
      .startsWith("Z");
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

test("forced close terminates the process and its stubborn descendant", async () => {
  const acp = spawnFixture("stubborn");
  const response = await acp.bounded(acp.connection.initialize({ protocolVersion: 1 }));
  const { pid, descendant } = response._meta as { pid: number; descendant: number };
  try {
    expect(isRunning(pid)).toBe(true);
    expect(isRunning(descendant)).toBe(true);
    await acp.close(20);
    await vi.waitFor(() => {
      expect(isRunning(pid)).toBe(false);
      expect(isRunning(descendant)).toBe(false);
    });
  } finally {
    if (isRunning(descendant)) process.kill(descendant, "SIGKILL");
    await acp.close();
  }
});

test.skipIf(process.platform === "win32")(
  "terminates stubborn POSIX process-group descendants after the leader already exited",
  async () => {
    const acp = spawnFixture("leader-exits-stubborn");
    const response = await acp.bounded(acp.connection.initialize({ protocolVersion: 1 }));
    const { pid, descendant } = response._meta as { pid: number; descendant: number };
    try {
      expect(isRunning(pid)).toBe(true);
      expect(isRunning(descendant)).toBe(true);
      await expect(
        acp.bounded(acp.connection.prompt({ sessionId: "fixture-session", prompt: [] }), null),
      ).rejects.toMatchObject({ code: "processExited" });
      await acp.close(20);
      await vi.waitFor(() => {
        expect(isRunning(pid)).toBe(false);
        expect(isRunning(descendant)).toBe(false);
      });
    } finally {
      if (isRunning(descendant)) process.kill(descendant, "SIGKILL");
      await acp.close();
    }
  },
);

test("spawn failure retires the connection and rejects unfinished work", async () => {
  const acp = AcpProcess.spawn({
    invocation: { command: fixture + ".missing", arguments: [], windowsVerbatimArguments: false },
  });
  try {
    await expect(acp.bounded(new Promise(() => {}))).rejects.toMatchObject({
      code: "processExited",
      message: "ACP process could not start",
    });
  } finally {
    await acp.close();
  }
});

test("a byte cap does not expose the suffix of a clipped secret line", async () => {
  const acp = spawnFixture("graceful", { stderr: { mode: "tail", maxBytes: 16 } });
  try {
    await acp.bounded(acp.connection.initialize({ protocolVersion: 1 }));
    await vi.waitFor(() => expect(acp.stderrTail).toBe("follow-up\n"));
  } finally {
    await acp.close();
  }
});
