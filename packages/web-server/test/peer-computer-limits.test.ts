import childProcess from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import fs, { mkdtemp, writeFile, readFile, rm, mkdir, symlink, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  commandOutput,
  runCommand,
  availableShells,
  createWindowsShellResolver,
} from "../src/peer-computer-shell.ts";
import { runFileAction } from "../src/peer-computer-files.ts";
import {
  PeerComputerDriver,
  driverInvocation,
  ensureMacosCuaDriver,
  PEER_COMPUTER_ALLOWED_TOOLS,
} from "../src/peer-computer-driver.ts";
import type { PeerComputerRequest, PeerComputerTool } from "@codexhost/shared-contracts";
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "computer 测试 "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const check = async () => {};
test("cancelled driver waiters immediately release capacity", { timeout: 3000 }, async (t) => {
  const dir = await fixture(t);
  const driver = new PeerComputerDriver({ stateDirectory: dir });
  const gate = Promise.withResolvers<void>();
  const stop = new AbortController();
  const blocked = driver.listTools(undefined, async () => {
    await gate.promise;
    throw new Error("done");
  });
  let started = 0;
  const enqueue = (signal?: AbortSignal) =>
    driver.listTools(
      undefined,
      async () => {
        started++;
        throw new Error("started");
      },
      signal,
    );
  const cancelled = enqueue(stop.signal);
  const rest = [enqueue(), enqueue()];
  try {
    await assert.rejects(enqueue(), { code: "busy" });
    stop.abort();
    rest.push(enqueue());
    await assert.rejects(cancelled, { code: "timeout" });
    await assert.rejects(enqueue(), { code: "busy" });
  } finally {
    gate.resolve();
    await Promise.allSettled([blocked, ...rest]);
    await driver.close();
  }
  assert.equal(started, 3);
});
test("native tools win and aliases follow the Win and Mac 0.89.0 input fields", () => {
  const native = new Map<string, PeerComputerTool>();
  for (const [name, properties] of Object.entries({
    click: { count: { type: "integer" }, button: { enum: ["left", "right", "middle"] } },
    hover: { delivery_mode: { enum: ["background", "foreground"] } },
    get_desktop_state: { metadata_only: { enum: ["pointer", "display"] } },
    press_key: { key: { type: "string" }, modifiers: { type: "array", items: { type: "string" } } },
  }))
    native.set(name, { name, inputSchema: { properties } });
  const invoke = (name: string, args: Record<string, unknown> = {}) =>
    driverInvocation(name, args, native);
  assert.equal(new Set(PEER_COMPUTER_ALLOWED_TOOLS).size, PEER_COMPUTER_ALLOWED_TOOLS.length);
  assert.deepEqual(invoke("double_click", { x: 1 }).args, { x: 1, count: 2 });
  assert.equal(invoke("right_click").args.button, "right");
  assert.equal(invoke("move_cursor").args.delivery_mode, "foreground");
  assert.equal(invoke("get_screen_size").args.metadata_only, "display");
  assert.equal(invoke("get_cursor_position").args.metadata_only, "pointer");
  const args = { key: "a", modifiers: ["ctrl"], pid: 2 };
  assert.deepEqual(invoke("hotkey", args), { name: "press_key", args });
  assert.throws(() => invoke("hotkey", { keys: ["ctrl", "a"] }));
  native.set("hotkey", { name: "hotkey", inputSchema: {} });
  assert.equal(invoke("hotkey").name, "hotkey");
  native.delete("click");
  assert.throws(() => invoke("double_click"));
});
test("cancelled macOS install cleans staging and never writes the app", async (t) => {
  const dir = await fixture(t);
  const control = new AbortController();
  await assert.rejects(
    ensureMacosCuaDriver(
      check,
      dir,
      async (_, init) => {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")), {
            once: true,
          });
          setTimeout(() => control.abort(), 15);
        });
      },
      control.signal,
      "arm64",
    ),
    /interrupted/,
  );
  await assert.rejects(ensureMacosCuaDriver(check, dir, fetch, undefined, "x64"), /Apple Silicon/);
  assert.deepEqual(await readdir(dir), []);
});
test(
  "driver version recovers after a failed probe and same-path replacement",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await fixture(t);
    const file = join(root, "fixture");
    const driver = new PeerComputerDriver({ stateDirectory: root });
    await writeFile(file, "#!/bin/sh\nexit 1", { mode: 0o700 });
    assert.equal(await driver.version(file), null);
    for (const version of ["0.89.0", "0.89.1"]) {
      await writeFile(file, "#!/bin/sh\necho " + version);
      assert.equal(await driver.version(file), version);
    }
  },
);
test(
  "Windows shells preserve quoted paths with spaces",
  { skip: process.platform !== "win32" },
  async (t) => {
    const dir = await fixture(t);
    await writeFile(join(dir, "quoted file.txt"), "found");
    for (const shell of ["cmd", "powershell"] as const) {
      const result = await runCommand(
        'type "quoted file.txt"',
        dir,
        shell,
        new AbortController().signal,
        Date.now() + 10000,
        check,
      );
      assert.equal(result.succeeded, true, String(result.stderr));
      assert.equal(String(result.stdout).trim(), "found");
    }
  },
);

test("shell failure recovers and UTF-8 output is decoded separately per stream", async () => {
  let ready = false;
  const select = createWindowsShellResolver(async () => ready);
  await assert.rejects(select("pwsh"));
  ready = true;
  assert.equal((await select("pwsh")).name, "pwsh");
  const stream = commandOutput(6);
  const bytes = Buffer.from("中文");
  stream.collect("stdout")(bytes.subarray(0, 2));
  stream.collect("stderr")(Buffer.from("a"));
  stream.collect("stdout")(bytes.subarray(2));
  assert.deepEqual(stream.finish(), { stdout: "中", stderr: "a", truncated: true });
  const invalid = commandOutput(1);
  invalid.collect("stderr")(Buffer.from([255]));
  assert.deepEqual(invalid.finish(), { stdout: "", stderr: "�", truncated: false });
});
test(
  "noninteractive command receives EOF, preserves quoted UTF-8, reports nonzero exit",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await fixture(t);
    assert((await availableShells()).some((x) => x.name === "sh"));
    const reply = await runCommand(
      "cat; printf '中文 \"ok\"'; exit 7",
      root,
      "sh",
      AbortSignal.timeout(3000),
      Date.now() + 2000,
      check,
    );
    assert.equal(reply.stdout, '中文 "ok"');
    assert.equal(reply.exitCode, 7);
    assert.equal(reply.succeeded, false);
    assert.equal(reply.timedOut, false);
  },
);
test(
  "a held pipe cannot keep a timed out command pending",
  { skip: process.platform === "win32", timeout: 6000 },
  async (t) => {
    const root = await fixture(t);
    const script = join(root, "pipe.cjs");
    await writeFile(
      script,
      "const child=require('node:child_process').spawn('sleep',['8'],{detached:true,stdio:['ignore',1,2]});require('node:fs').writeFileSync('pid',String(child.pid));child.unref()",
    );
    try {
      const result = await runCommand(
        '"' + process.execPath + '" pipe.cjs',
        root,
        "sh",
        new AbortController().signal,
        Date.now() + 700,
        check,
      );
      assert.equal(result.timedOut, true);
      assert.equal(result.succeeded, false);
      assert.equal(result.exitCode, null);
    } finally {
      const pid = Number(await readFile(join(root, "pid"), "utf8"));
      if (pid > 1) process.kill(pid, "SIGKILL");
    }
  },
);
test("a broad file grant protects Web data, aliases and ancestors", async (t) => {
  const root = await fixture(t);
  const parent = join(root, "private");
  const data = join(parent, "web");
  const settings = join(data, "settings");
  const sibling = join(root, "public");
  await mkdir(data, { recursive: true });
  await writeFile(settings, "private");
  await writeFile(sibling, "public");
  const denied = (
    fileAction: PeerComputerRequest["fileAction"],
    path: string,
    args: Partial<PeerComputerRequest> = {},
  ) =>
    assert.rejects(
      runFileAction(
        { operation: "files", hopCount: 1, fileAction, path, ...args },
        [root],
        check,
        undefined,
        undefined,
        data,
      ),
      { code: "policyDenied" },
    );
  await denied("list", data);
  await denied("read", settings);
  await denied("write", join(data, "new"), { text: "new" });
  await denied("mkdir", join(data, "sub", "dir"));
  await denied("move", sibling, { destination: join(data, "other") });
  await denied("move", settings, { destination: join(root, "copy") });
  await denied("move", parent, { destination: join(root, "moved") });
  await denied("delete", parent, { recursive: true });
  await symlink(data, join(root, "alias"), "junction");
  await denied("read", join(root, "alias", "settings"));
  await fs.link(settings, join(root, "linked"));
  await denied("read", join(root, "linked"));
  assert.equal(await readFile(settings, "utf8"), "private");
  assert.equal(await readFile(sibling, "utf8"), "public");
});

test("bounded reads, list limit, nested mkdir, expired roots, directory deletion and missing paths", async (t) => {
  const base = await fixture(t),
    root = join(base, "active");
  await mkdir(root);
  const action = (
    fileAction: PeerComputerRequest["fileAction"],
    path: string,
    args: Partial<PeerComputerRequest> = {},
  ) =>
    runFileAction(
      { operation: "files", hopCount: 1, fileAction, path, ...args },
      [join(base, "expired"), root],
      check,
    );
  await action("mkdir", join(root, "..cache"));
  await action("delete", join(root, "..cache"));
  const recreated = join(root, "removed", "child");
  await runFileAction(
    { operation: "files", hopCount: 1, fileAction: "mkdir", path: recreated },
    [root, join(root, "removed")],
    check,
  );
  assert((await fs.stat(recreated)).isDirectory());
  const nested = join(root, "a", "b", "c");
  await action("mkdir", nested);
  const file = join(nested, "text");
  await writeFile(file, "中文\r\n" + "a".repeat(200000));
  assert.deepEqual(await action("read", file, { encoding: "utf8", maxBytes: 4 }), {
    path: file,
    encoding: "utf8",
    text: "中",
    bytes: 3,
    truncated: true,
  });
  const binary = (await action("read", file)) as { bytes: number; truncated: boolean };
  assert.equal(binary.bytes, 131072);
  assert.equal(binary.truncated, true);
  await assert.rejects(action("delete", nested), { code: "policyDenied" });
  await action("delete", file);
  await action("delete", nested);
  await assert.rejects(action("delete", file), { code: "fileNotFound" });
  const outside = join(base, "outside");
  await mkdir(outside);
  await symlink(outside, join(root, "alias"), "junction");
  await assert.rejects(action("mkdir", join(root, "alias", "child")), { code: "policyDenied" });
  assert.deepEqual(await readdir(outside), []);
  for (let i = 0; i < 257; i++) await writeFile(join(root, String(i)), "");
  const listed = (await action("list", root)) as { entries: unknown[]; truncated: boolean };
  assert.equal(listed.entries.length, 256);
  assert(listed.truncated);
  await action("delete", join(root, "a"), { recursive: true });
  assert.equal(await readFile(join(root, "1"), "utf8"), "");
});

test(
  "switching controllers requires fresh observation and idle cleanup waits for active work",
  { skip: process.platform === "win32" },
  async (t) => {
    const stateDirectory = await fixture(t);
    const executable = join(stateDirectory, "driver.cjs");
    const script = [
      "#!" + process.execPath,
      "if(process.argv.includes('--help')){console.log('--legacy-mcp'); process.exit(0)}",
      "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
      "const {method,id,params}=JSON.parse(line);if(id===undefined)return;",
      'const reply=result=>console.log(JSON.stringify({id,result,jsonrpc:"2.0"}));',
      'if(method==="initialize")reply({protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}});',
      'if(method==="tools/list")reply({tools:["click","list_windows"].map(name=>({name,inputSchema:{type:"object"}}))});',
      'if(method==="tools/call")setTimeout(()=>reply({content:[{type:"text",text:process.env.CUA_DRIVER_RS_HOME}]}),100);',
      "});",
    ].join("\n");
    await writeFile(executable, script, { mode: 0o700 });
    const driver = new PeerComputerDriver({ stateDirectory, idleMs: 50 });
    t.after(() => driver.close());
    const call = (owner: string, name: string) =>
      driver.callTool(executable, name, {}, check, undefined, owner);
    const first = await call("A", "list_windows");
    await call("A", "click");
    await assert.rejects(call("B", "click"), { code: "observationRequired" });
    const second = await call("B", "list_windows");
    assert.notDeepEqual(first.content, second.content);
    await call("B", "click");
    await assert.rejects(call("A", "click"), { code: "observationRequired" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(driver.active, false);
  },
);

test("CP936 streams decode independently and never flush a clipped character", async () => {
  const output = commandOutput(7, "cp936");
  const chinese = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
  output.collect("stdout")(chinese.subarray(0, 1));
  output.collect("stderr")(chinese.subarray(0, 3));
  output.collect("stdout")(chinese.subarray(1));
  output.collect("stderr")(chinese.subarray(3));
  assert.deepEqual(output.finish(), { stdout: "中文", stderr: "中", truncated: true });
  const shell = await createWindowsShellResolver(async () => true)("powershell");
  assert.match(shell.prefix!, /\$OutputEncoding = \[Console\]::OutputEncoding/);
});

test("write commits atomically, preserves permissions and cleans up after failures", async (t) => {
  const root = await fixture(t);
  const path = join(root, "original");
  await writeFile(path, "before", { mode: 0o640 });
  const mode = (await fs.stat(path)).mode;
  const launcher = process.platform === "win32" ? process.execPath : undefined;
  if (launcher) {
    const original = childProcess.execFile;
    t.after(() => {
      childProcess.execFile = original;
    });
    const storage = async (file: string, args: string[]) => {
      assert.equal(file, launcher);
      const [, , operation, a, b] = args;
      if (operation === "replace") await fs.rename(b!, a!);
      else if (operation === "move-exclusive") {
        await fs.access(b!);
        throw Object.assign(new Error("exists"), { stderr: "computer-files:exists:183" });
      } else assert.equal(operation, "private-file");
      return { stdout: "", stderr: "" };
    };
    childProcess.execFile = Object.assign(
      () => {
        throw new Error("Expected async launcher");
      },
      { [promisify.custom]: storage },
    ) as unknown as typeof original;
  }
  const write = (guard = check, executable = launcher) =>
    runFileAction(
      { operation: "files", sourceId: "a", hopCount: 1, fileAction: "write", path, text: "after" },
      [root],
      guard,
      executable,
    );
  const unchanged = async (expected = "before") => {
    assert.equal(await readFile(path, "utf8"), expected);
    assert.equal((await fs.stat(path)).mode, mode);
    assert.deepEqual(await readdir(root), ["original"]);
  };
  if (launcher) {
    await assert.rejects(write(check, ""), { code: "accessDenied" });
    await unchanged();
  }
  let syncCalls = 0;
  const open = fs.open;
  const full = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    t.mock.method(handle, "sync", async () => {
      syncCalls++;
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    return handle;
  });
  await assert.rejects(write(), { code: "ENOSPC" });
  full.mock.restore();
  assert.equal(syncCalls, 1);
  await unchanged();
  if (process.platform !== "win32") {
    const busy = t.mock.method(fs, "rename", async () => {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    });
    await assert.rejects(write(), { code: "EBUSY" });
    busy.mock.restore();
    await unchanged();
  }
  await assert.rejects(
    write(async () => {
      if ((await readdir(root)).length > 1) throw new Error("cancel");
    }),
    /cancel/,
  );
  await unchanged();
  let changed = false;
  await assert.rejects(
    write(async () => {
      if (!changed && (await readdir(root)).length > 1) {
        changed = true;
        await writeFile(path, "concurrent");
      }
    }),
    /Destination changed/,
  );
  await unchanged("concurrent");
  const blocked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const first = write(async () => {
    if ((await readdir(root)).length > 1) {
      blocked.resolve();
      await resume.promise;
    }
  });
  await blocked.promise;
  try {
    await assert.rejects(write(), /Write already in progress/);
  } finally {
    resume.resolve();
  }
  await first;
  await unchanged("after");
  await write();
  await unchanged("after");
  await fs.unlink(path);
  await assert.rejects(
    write(async () => {
      if ((await readdir(root)).length === 1)
        await writeFile(path, "new owner", { flag: "wx", mode: 0o640 });
    }),
    { code: launcher ? "policyDenied" : "EEXIST" },
  );
  await unchanged("new owner");
});
