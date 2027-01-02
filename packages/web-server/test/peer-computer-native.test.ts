import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
  computerFiles,
  RecoveryRequired,
  replaceWindowsFile,
} from "../src/peer-computer-native.ts";
import { computerIdentity, signComputer } from "../src/peer-computer-identity.ts";
import { PeerComputerService } from "../src/peer-computer-http.ts";
import { runFileAction } from "../src/peer-computer-files.ts";
import type { PeerComputerRequest, PeerComputerSettings } from "@codexhost/shared-contracts";
import { randomUUID } from "node:crypto";

const unix = { skip: process.platform === "win32", timeout: 10000 };
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "computer-测试 "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const launcher = join(dir, "helper");
  const target = join(dir, "original");
  const temp = join(dir, "stage");
  const script = async (code: string) =>
    writeFile(
      launcher,
      "#!" +
        process.execPath +
        "\nconst fs=require('node:fs');const [op,a,b,backup]=process.argv.slice(4);\n" +
        code,
      { mode: 0o700 },
    );
  return { dir, launcher, target, temp, script };
}
test(
  "replacement distinguishes intact failures from unknown commits and never retries",
  unix,
  async (t) => {
    const { dir, launcher, target, temp, script } = await fixture(t);
    await writeFile(target, "before");
    await writeFile(temp, "after");
    for (const code of [1175, 1176, 1177, 32]) {
      await script("console.error('computer-files:intact:" + code + "');process.exit(1)");
      await assert.rejects(
        replaceWindowsFile(launcher, target, temp),
        new RegExp(code + ".*Original retained"),
      );
      assert.equal(await readFile(target, "utf8"), "before");
    }
    await script(
      "fs.appendFileSync(b+'.calls','1');fs.renameSync(a,backup);fs.writeFileSync(a,'other');setTimeout(()=>{},5000)",
    );
    await assert.rejects(
      replaceWindowsFile(launcher, target, temp, 800),
      (error) =>
        error instanceof RecoveryRequired &&
        error.message.includes("interrupted") &&
        error.message.includes(".bak (file)"),
    );
    const backup = (await readdir(dir)).find((name) => name.endsWith(".bak"));
    assert(backup);
    assert.equal(await readFile(join(dir, backup), "utf8"), "before");
    assert.equal(await readFile(target, "utf8"), "other");
    assert.equal(await readFile(temp, "utf8"), "after");
    assert.equal(await readFile(temp + ".calls", "utf8"), "1");
  },
);

test(
  "exclusive file creation and movement avoid hard links and stop on collision or cross-volume errors",
  unix,
  async (t) => {
    const { dir, launcher, target, temp, script } = await fixture(t);
    const check = async () => {};
    const request = { operation: "files", sourceId: "one", hopCount: 1, path: target } as const;
    const move = () =>
      runFileAction({ ...request, fileAction: "move", destination: temp }, [dir], check, launcher);
    const write = () =>
      runFileAction({ ...request, fileAction: "write", text: "content" }, [dir], check, launcher);
    await script(
      "if(op!=='move-exclusive')process.exit(1);fs.writeFileSync(b,fs.readFileSync(a),{flag:'wx'});fs.unlinkSync(a);fs.appendFileSync(__filename+'.ops','1')",
    );
    await write();
    await move();
    assert.equal(await readFile(launcher + ".ops", "utf8"), "11");
    assert.equal(await readFile(temp, "utf8"), "content");
    await rm(temp);
    await script(
      "fs.writeFileSync(b,'concurrent',{flag:'wx'});console.error('computer-files:exists:183');process.exit(1)",
    );
    await assert.rejects(write(), /already exists/);
    assert.equal(await readFile(target, "utf8"), "concurrent");
    assert(!(await readdir(dir)).some((name) => name.endsWith(".tmp")));
    await script("console.error('computer-files:crossDevice:17');process.exit(1)");
    await assert.rejects(move(), /Cross-volume/);
    assert.equal(await readFile(target, "utf8"), "concurrent");
    await script("console.error('computer-files:unsupported:50');process.exit(1)");
    await move();
    assert.equal(await readFile(temp, "utf8"), "concurrent");
  },
);

test(
  "a slow native commit leaves status, heartbeat and other peer revocation responsive",
  unix,
  async (t) => {
    const { dir, launcher, target, temp, script } = await fixture(t);
    await script(
      "fs.writeFileSync(__filename+'.started','');setTimeout(()=>fs.renameSync(a,b),1200)",
    );
    await writeFile(target, "data");
    const service = new PeerComputerService(
      dir,
      undefined,
      () => "target",
      () => undefined,
      launcher,
    );
    t.after(() => service.close());
    const settings: PeerComputerSettings = { version: 2, peers: {} };
    const devices = new Map<string, Awaited<ReturnType<typeof computerIdentity>>>();
    for (const id of ["one", "two"]) {
      const folder = join(dir, id);
      await mkdir(folder);
      const [identity, concurrent] = await Promise.all([
        computerIdentity(folder),
        computerIdentity(folder),
      ]);
      assert.equal(identity.publicKey, concurrent.publicKey);
      devices.set(id, identity);
      settings.peers[id] = {
        nodeId: id,
        label: id,
        grantId: randomUUID(),
        manual: true,
        publicKey: identity.publicKey,
        updatedAt: 1,
        allowedRoots: [dir],
        capabilities: { files: true, terminal: true, gui: false, clipboard: false },
      };
    }
    service.settings = async () => structuredClone(settings);
    const invoke = (body: PeerComputerRequest) => {
      const raw = JSON.stringify(body);
      return service.handle(
        body,
        raw,
        signComputer(devices.get(body.sourceId)!.key, "target", raw),
        new AbortController().signal,
      );
    };
    let finished = false;
    const moving = invoke({
      operation: "files",
      sourceId: "one",
      hopCount: 1,
      path: target,
      fileAction: "move",
      destination: temp,
    }).finally(() => {
      finished = true;
    });
    const other = invoke({
      operation: "exec",
      sourceId: "two",
      hopCount: 1,
      shell: "sh",
      command: "sleep 4",
    });
    for (let i = 0; i < 100 && !(await readdir(dir)).includes("helper.started"); i++)
      await delay(10);
    assert((await readdir(dir)).includes("helper.started"));
    assert.equal(finished, false);
    delete settings.peers.two;
    service.refresh();
    const status = await invoke({
      operation: "status",
      discovery: true,
      sourceId: "one",
      hopCount: 1,
    });
    assert.equal(status.ok, true);
    const revoked = await other;
    assert.equal(!revoked.ok && revoked.error.code, "disabled");
    assert.equal(finished, false);
    assert.equal((await moving).ok, true);
    assert.equal(await readFile(temp, "utf8"), "data");
    const abort = new AbortController();
    const pending = computerFiles(launcher, "private-file", [target], abort.signal);
    abort.abort();
    await assert.rejects(pending);
  },
);
