import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { AcpTransport } from "../src/acp-transport.js";
import { MiniMaxError } from "../src/native.js";

const handler = {
  sessionUpdate: () => {},
  requestPermission: () => ({ outcome: { outcome: "cancelled" as const } }),
};

function launch(code: string) {
  return new AcpTransport(
    { executable: process.execPath, args: ["-e", code] },
    process.cwd(),
    process.env,
    handler,
    () => {},
  );
}

test.each([{ result: {} }, { error: { code: -32603, message: "broken" } }])(
  "rejects a response without an ID",
  async (response) => {
    const frame = JSON.stringify({ jsonrpc: "2.0", ...response });
    const transport = launch(
      `process.stdin.once("data", () => console.log(${JSON.stringify(frame)})); process.stdin.resume();`,
    );
    try {
      await expect(transport.initialize("0.7.10")).rejects.toMatchObject({ code: "protocolError" });
    } finally {
      await transport.close();
    }
  },
);

test("closes promptly when the process cannot spawn", async () => {
  const transport = new AcpTransport(
    { executable: process.execPath, args: [] },
    join(tmpdir(), "codexhost-no-workspace-" + crypto.randomUUID()),
    process.env,
    handler,
    () => {},
  );
  await expect(transport.initialize("0.7.10")).rejects.toMatchObject({ code: "unavailable" });
  const started = performance.now();
  await transport.close();
  expect(performance.now() - started).toBeLessThan(650);
});

test("rejects an unanswered request after its RPC timeout", async () => {
  const transport = launch(`setInterval(() => {}, 1000)`);
  try {
    await expect(transport.rpc(new Promise(() => {}), 50)).rejects.toMatchObject({
      code: "unavailable",
      message: "MiniMax Code ACP request timed out",
    });
  } finally {
    await transport.close();
  }
});

test("keeps a sanitized stderr tail and attaches it to faults", async () => {
  const faults: MiniMaxError[] = [];
  const transport = new AcpTransport(
    {
      executable: process.execPath,
      args: [
        "-e",
        `process.stderr.write("diagnostic canary\\n"); process.stderr.write("api_key=secret-value\\n"); setInterval(() => {}, 1000);`,
      ],
    },
    process.cwd(),
    process.env,
    handler,
    (error) => faults.push(error),
  );
  try {
    await vi.waitFor(() => expect(transport.stderrTail).toContain("api_key=[redacted]"));
    expect(transport.stderrTail).not.toContain("secret-value");
    transport.fault(new MiniMaxError("processExited", "boom"));
    expect(faults[0]?.stderrTail).toBe(transport.stderrTail);
  } finally {
    await transport.close();
  }
});

test("keeps a multi-byte stderr character split across chunks", async () => {
  const bytes = Buffer.from("诊断中\n", "utf8");
  const split = bytes.indexOf(Buffer.from("中", "utf8")) + 1;
  const transport = new AcpTransport(
    {
      executable: process.execPath,
      args: [
        "-e",
        `const b = Buffer.from("${bytes.toString("base64")}", "base64");
         process.stderr.write(b.subarray(0, ${split}));
         setTimeout(() => process.stderr.write(b.subarray(${split})), 50);
         setInterval(() => {}, 1000);`,
      ],
    },
    process.cwd(),
    process.env,
    handler,
    () => {},
  );
  try {
    await vi.waitFor(() => expect(transport.stderrTail).toContain("诊断中"));
  } finally {
    await transport.close();
  }
});

test("redacts a credential split across stderr chunks", async () => {
  const transport = new AcpTransport(
    {
      executable: process.execPath,
      args: [
        "-e",
        `process.stderr.write("Bearer abc");
         setTimeout(() => process.stderr.write("def\\n"), 50);
         setTimeout(() => process.stderr.write("END\\n"), 150);
         setInterval(() => {}, 1000);`,
      ],
    },
    process.cwd(),
    process.env,
    handler,
    () => {},
  );
  try {
    await vi.waitFor(() => expect(transport.stderrTail).toContain("END"));
    expect(transport.stderrTail).toBe("Bearer [redacted]\nEND\n");
  } finally {
    await transport.close();
  }
});

test("does not cut a credential key away from its value when the stderr window trims", async () => {
  const transport = new AcpTransport(
    {
      executable: process.execPath,
      args: [
        "-e",
        `process.stderr.write("api_key=secret-value\\n");
         const line = "access_token=" + "x".repeat(100) + "\\n";
         for (let i = 0; i < 280; i += 1) process.stderr.write(line);
         process.stderr.write("z".repeat(832) + "\\nEND-WINDOW\\n");
         setInterval(() => {}, 1000);`,
      ],
    },
    process.cwd(),
    process.env,
    handler,
    () => {},
  );
  try {
    await vi.waitFor(() => expect(transport.stderrTail).toContain("END-WINDOW"));
    expect(transport.stderrTail).not.toContain("secret-value");
  } finally {
    await transport.close();
  }
});

test("closes the ACP launcher and its running descendant", async () => {
  const transport = launch(`
    const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    process.on("SIGTERM", () => child.once("exit", () => process.exit(0)));
    const readline = require("node:readline");
    readline.createInterface({ input: process.stdin }).on("line", (line) => {
      const { id } = JSON.parse(line);
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {
        protocolVersion: 1, agentInfo: { name: "minimax-code", version: "0.7.10" },
        _meta: { child: child.pid, launcher: process.pid },
      } }));
    });
  `);
  let descendant: number | undefined;
  try {
    const response = await transport.initialize("0.7.10");
    const { child, launcher } = response._meta as { child: number; launcher: number };
    descendant = child;
    expect(() => process.kill(child, 0)).not.toThrow();
    await transport.close();
    await vi.waitFor(() => {
      expect(() => process.kill(launcher, 0)).toThrow();
      expect(() => process.kill(child, 0)).toThrow();
    });
    descendant = undefined;
  } finally {
    await transport.close();
    if (descendant !== undefined) {
      try {
        process.kill(descendant);
      } catch {
        /* The descendant already exited. */
      }
    }
  }
});
