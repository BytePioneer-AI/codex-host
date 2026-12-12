import assert from "node:assert/strict";
import { it } from "node:test";
import type { IPty } from "node-pty";

import type { ProcessInspector } from "../src/process-inspector.ts";
import { LocalTerminalHandle } from "../src/terminal.ts";

for (const childExits of [true, false]) {
  it(`terminal teardown ${childExits ? "reaps a late child" : "reports a surviving child"} after stopping the shell`, async () => {
    let shellAlive = true;
    let exitListener: Parameters<IPty["onExit"]>[0] | undefined;
    const root = { pid: 5150, started: "shell" };
    const firstChild = { pid: 5158, started: "first child" };
    const lateChild = { pid: 5159, started: "late child" };
    const children = new Set([firstChild]);
    const pty: IPty = {
      pid: root.pid,
      cols: 80,
      rows: 24,
      process: "bash",
      handleFlowControl: false,
      onData: () => ({ dispose() {} }),
      onExit(listener) {
        exitListener = listener;
        return { dispose() {} };
      },
      resize() {},
      clear() {},
      write() {},
      pause() {},
      resume() {},
      kill() {
        shellAlive = false;
        exitListener?.({ exitCode: 0, signal: 15 });
      },
    };
    const inspector: ProcessInspector = {
      snapshot() {
        const members = [...children, ...(shellAlive ? [root] : [])];
        return {
          tree: () => (shellAlive ? members : []),
          session: () => (shellAlive ? members : []),
          alive: (member) => members.includes(member),
        };
      },
      isAlive: (member) => (member === root ? shellAlive : children.has(member)),
      signalProcess(member, signal) {
        if (signal !== "SIGKILL") return;
        if (member === firstChild && children.delete(member) && shellAlive) children.add(lateChild);
        if (member === lateChild && childExits) children.delete(member);
      },
      signalGroup() {},
      foregroundPgid: () => root.pid,
      isStdinWaiting: () => false,
    };
    const handle = new LocalTerminalHandle(pty, inspector, 20, "linux");
    if (childExits) await handle.terminate();
    else await assert.rejects(handle.terminate(), /terminal cleanup failed; surviving pids: 5159/u);
    assert.equal(shellAlive, false);
    assert.deepEqual([...children], childExits ? [] : [lateChild]);
  });
}
