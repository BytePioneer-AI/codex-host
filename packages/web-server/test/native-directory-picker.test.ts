import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { registerMisc } from "../src/misc.ts";
import {
  NativeDirectoryPicker,
  type NativePickerCommandResult,
} from "../src/native-directory-picker.ts";
import { EventHub, RpcRegistry } from "../src/transport.ts";

it("NativeDirectoryPicker returns selected folder, maps cancel to null, and falls back across Linux tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ch-native-picker-"));
  try {
    const winPicker = new NativeDirectoryPicker({
      platform: "win32",
      run: async (cmd, args): Promise<NativePickerCommandResult> => {
        assert.equal(cmd, "powershell.exe");
        assert.ok(args.includes("-STA"));
        assert.ok(args.includes("-EncodedCommand"));
        return { code: 0, stdout: `${dir}\r\n`, stderr: "" };
      },
    });
    assert.equal(await winPicker.pick(), dir);

    const winCancel = new NativeDirectoryPicker({
      platform: "win32",
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    assert.equal(await winCancel.pick(), null);

    const macPicker = new NativeDirectoryPicker({
      platform: "darwin",
      run: async () => ({ code: 0, stdout: "/Users/dev/project/\n", stderr: "" }),
    });
    assert.equal(await macPicker.pick(), "/Users/dev/project");

    const macCancel = new NativeDirectoryPicker({
      platform: "darwin",
      run: async () => ({ code: 1, stdout: "", stderr: "execution error: User canceled. (-128)" }),
    });
    assert.equal(await macCancel.pick(), null);

    const linuxFallback = new NativeDirectoryPicker({
      platform: "linux",
      env: { DISPLAY: ":0" },
      run: async (cmd) =>
        cmd === "zenity"
          ? { code: null, stdout: "", stderr: "", spawnErrorCode: "ENOENT" }
          : { code: 0, stdout: "/home/dev/workspace\n", stderr: "" },
    });
    assert.equal(await linuxFallback.pick(), "/home/dev/workspace");

    const headlessLinux = new NativeDirectoryPicker({
      platform: "linux",
      env: {},
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    await assert.rejects(() => headlessLinux.pick(), /No graphical display/);

    // EACCES or signal termination on Linux must surface as a failure, never silent user cancel.
    const linuxEacces = new NativeDirectoryPicker({
      platform: "linux",
      env: { DISPLAY: ":0" },
      run: async () => ({
        code: null,
        stdout: "",
        stderr: "",
        spawnErrorCode: "EACCES",
        errorMessage: "spawn EACCES",
      }),
    });
    await assert.rejects(() => linuxEacces.pick(), /EACCES/);

    const linuxKilled = new NativeDirectoryPicker({
      platform: "linux",
      env: { DISPLAY: ":0" },
      run: async () => ({
        code: null,
        stdout: "",
        stderr: "",
        signal: "SIGTERM",
        errorMessage: "Command terminated by SIGTERM",
      }),
    });
    await assert.rejects(() => linuxKilled.pick(), /SIGTERM/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("NativeDirectoryPicker rejects concurrent pick calls while a dialog is already open", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const picker = new NativeDirectoryPicker({
    platform: "win32",
    run: async () => {
      await gate;
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const first = picker.pick();
  await assert.rejects(() => picker.pick(), /already open/);
  release();
  assert.equal(await first, null);
});

it("directoryPicker/pick allows local loopback callers and fails closed for remote/relayed callers", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-misc-picker-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rpc = new RpcRegistry();
  const picker = new NativeDirectoryPicker({
    platform: "win32",
    run: async () => ({ code: 0, stdout: root, stderr: "" }),
  });
  registerMisc(rpc, { events: new EventHub(root), nativePicker: picker });

  const localRes = await rpc.dispatch(
    "directoryPicker/pick",
    { args: {} },
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    true,
  );
  assert.deepEqual(localRes, { ok: true, value: root });

  const remoteRes = await rpc.dispatch(
    "directoryPicker/pick",
    { args: {} },
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    false,
  );
  assert.equal(remoteRes.ok, false);
  if (!remoteRes.ok) assert.equal(remoteRes.error.code, "directory-picker/unavailable");

  const relayRes = await rpc.dispatch(
    "directoryPicker/pick",
    { args: {} },
    undefined,
    undefined,
    true,
    undefined,
    undefined,
    true,
  );
  assert.equal(relayRes.ok, false);
  if (!relayRes.ok) assert.equal(relayRes.error.code, "directory-picker/unavailable");
});
