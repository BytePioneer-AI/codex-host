import { describe, expect, it, vi } from "vitest";
import { stopDevelopment } from "./stop.mjs";
import {
  identifyStopTarget,
  listUserProcesses,
  stopProcess,
  waitForExit,
} from "./stop-processes.mjs";

const candidate = (pid, command, parentPid = 1) => ({ pid, parentPid, created: "start", command });
const supervisor = candidate(
  100,
  "/release/bin/codexhost web-service serve --node /node --web-runtime /release/app/web-server.mjs --data /data --ready-file /data/ready",
);
const web = candidate(
  101,
  "/node --disable-warning=UNDICI-EHPA /release/app/web-server.mjs --background --ready-file /data/web-service-node-ready.json --ch-data /data",
  100,
);
const json = async (file) =>
  file.endsWith("/app/codexhost-distribution.json")
    ? { schemaVersion: 1, distribution: "installer" }
    : null;
const identify = (process) => identifyStopTarget(process, { json });

describe("development stop", () => {
  it("recognizes background Web entrypoints and the exact native supervisor command", async () => {
    expect(await identify(supervisor)).toMatchObject({ kind: "web-supervisor" });
    expect(await identify(web)).toMatchObject({
      kind: "web",
      entry: "/release/app/web-server.mjs",
    });
    for (const distribution of ["installer", "npm"]) {
      expect(
        await identifyStopTarget(
          candidate(
            102,
            '"C:\\Program Files\\nodejs\\node.exe" "C:\\release\\app\\web-server.mjs" --background',
          ),
          {
            json: async (file) =>
              file.endsWith("codexhost-distribution.json")
                ? { schemaVersion: 1, distribution }
                : null,
          },
        ),
      ).toMatchObject({ kind: "web" });
    }
    expect(
      await identify(
        candidate(100, '"C:\\release\\bin\\codexhost.exe" web-service serve --data "C:\\data"'),
      ),
    ).toMatchObject({ kind: "web-supervisor" });
    expect(await identifyStopTarget(web, { json: async () => null })).toBeNull();
    for (const command of [
      "/release/bin/codexhost web-service stop --data /data",
      "/release/bin/codexhost web-service ensure --data /data",
      "/release/bin/codexhost web --background",
      "/release/bin/codexhost host serve --data /data",
      "/node other.js --entry /release/app/web-server.mjs",
      "/node /release/app/web-server.mjs.bak --background",
      "/python /release/bin/codexhost web-service serve --data /data",
      "/node /release/bin/codexhost web-service serve --data /data",
    ])
      expect(await identify(candidate(200, command))).toBeNull();
  });

  it("recognizes managed Electron and packaged desktop shell executables without matching Codex Desktop or unrelated Electron apps", async () => {
    for (const command of [
      "/repo/apps/desktop-shell/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron /repo/apps/desktop-shell --onboarding",
      '"C:\\repo\\apps\\desktop-shell\\node_modules\\electron\\dist\\electron.exe" "C:\\repo\\apps\\desktop-shell" --onboarding',
      "/repo/libexec/codexhost-shell/codexhost-shell --onboarding",
      '"C:\\Users\\dev\\AppData\\Local\\Programs\\codexhost\\libexec\\codexhost-shell\\codexhost-shell.exe" --onboarding',
      "/Applications/codexhost.app/Contents/Helpers/CodexHost.app/Contents/MacOS/CodexHost --onboarding",
      '"/Users/dev/Library/Application Support/CodexHost.app/Contents/MacOS/CodexHost"',
      "/Users/dev/.codexhost/runtime/electron-45.8.2-1-darwin-arm64/CodexHost.app/Contents/MacOS/CodexHost --tray",
    ]) {
      expect(await identify(candidate(90, command)), command).toMatchObject({ kind: "shell" });
    }
    for (const command of [
      "/Applications/Codex.app/Contents/MacOS/Codex",
      "/Applications/Codex.app/Contents/Frameworks/Codex Helper (Renderer).app/Contents/MacOS/Codex Helper (Renderer) --type=renderer",
      '"C:\\Users\\dev\\AppData\\Local\\Programs\\Codex\\Codex.exe"',
      "/Applications/Visual Studio Code.app/Contents/MacOS/Electron",
      "/other/project/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron /other/project",
      '"C:\\other\\project\\node_modules\\electron\\dist\\electron.exe" "C:\\other\\project"',
      "/repo/apps/desktop-shell/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron --type=gpu-process",
      "/Applications/codexhost.app/Contents/Helpers/CodexHost.app/Contents/MacOS/CodexHost --type=renderer",
      "/usr/bin/node script.js --shell /repo/codexhost-shell",
      "/usr/bin/open /Applications/CodexHost.app/Contents/MacOS/CodexHost",
    ]) {
      expect(await identify(candidate(91, command)), command).toBeNull();
    }
  });

  it("stops the desktop shell, Web supervisor and child before Host and waits for native Host cleanup", async () => {
    const shell = candidate(
      90,
      "/repo/apps/desktop-shell/src-tauri/target/debug/codexhost-shell --onboarding",
    );
    const hostSupervisor = candidate(200, "/release/bin/codexhost host serve --data /data");
    const host = candidate(201, "/node /release/app/host-runtime.mjs --codexhost-shared-host", 200);
    const console = candidate(300, "/node /release/app/console-server.mjs serve");
    let processes = [console, host, web, hostSupervisor, supervisor, shell];
    const calls = [];
    const list = async () => processes;
    await stopDevelopment({
      arguments_: [],
      list,
      identify,
      log: () => {},
      stop: async (target) => {
        calls.push(target.kind);
        await stopProcess(target, {
          list,
          platform: "darwin",
          signal: (pid) => {
            processes = processes.filter((process) => process.pid !== pid);
          },
        });
      },
      wait: async (target) => {
        expect(target).toBe(hostSupervisor);
        calls.push("wait-host-supervisor");
        processes = processes.filter((process) => process.pid !== target.pid);
        await waitForExit(target, { list });
      },
    });
    expect(calls).toEqual([
      "shell",
      "web-supervisor",
      "web",
      "shared-host",
      "wait-host-supervisor",
      "console",
    ]);
    expect(processes).toEqual([]);
  });

  it("stops a supervisor during backoff even when no Web child is present", async () => {
    let processes = [supervisor];
    const stop = vi.fn(async () => {
      processes = [];
    });
    await stopDevelopment({
      arguments_: [],
      list: async () => processes,
      identify,
      stop,
      log: () => {},
    });
    expect(stop).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: "web-supervisor" }),
      expect.anything(),
    );
  });

  it("rejects an unverified Host supervisor before stopping any target", async () => {
    const stop = vi.fn();
    await expect(
      stopDevelopment({
        arguments_: [],
        list: async () => [
          supervisor,
          web,
          candidate(201, "/node /release/app/host-runtime.mjs --codexhost-shared-host", 999),
        ],
        identify,
        stop,
        log: () => {},
      }),
    ).rejects.toThrow("Cannot verify the supervisor");
    expect(stop).not.toHaveBeenCalled();
  });

  it("rechecks background process identity before signalling and waits for exit", async () => {
    for (const replacement of [
      { ...supervisor, created: "new" },
      { ...web, command: "/node other.js" },
    ]) {
      const signal = vi.fn();
      await stopProcess(replacement.pid === supervisor.pid ? supervisor : web, {
        list: async () => [replacement],
        platform: "darwin",
        signal,
      });
      expect(signal).not.toHaveBeenCalled();
    }
    const signal = vi.fn();
    await expect(
      stopProcess(supervisor, {
        list: async () => [supervisor],
        platform: "darwin",
        signal,
        timeoutMs: 0,
      }),
    ).rejects.toThrow("did not exit");
    expect(signal).toHaveBeenCalledExactlyOnceWith(supervisor.pid);
  });

  it("uses the verified Windows process tree and tolerates its child already exiting", async () => {
    let processes = [supervisor, web];
    const run = vi.fn(async () => {
      processes = [];
    });
    const list = async () => processes;
    await stopProcess(supervisor, { list, platform: "win32", run });
    await stopProcess(web, { list, platform: "win32", run });
    expect(run).toHaveBeenCalledExactlyOnceWith("taskkill.exe", ["/PID", "100", "/T", "/F"]);
    const enumerate = vi.fn(async () => ({ stdout: JSON.stringify([supervisor, web]) }));
    expect(await listUserProcesses({ platform: "win32", run: enumerate })).toEqual([
      supervisor,
      web,
    ]);
    expect(enumerate.mock.calls[0][1].at(-1)).toContain("GetOwnerSid");
    expect(enumerate.mock.calls[0][1].at(-1)).toContain("Name = 'codexhost.exe'");
    expect(enumerate.mock.calls[0][1].at(-1)).toContain("Name = 'codexhost-shell.exe'");
    expect(enumerate.mock.calls[0][1].at(-1)).toContain("Name = 'electron.exe'");
  });

  it("reports services that remain rather than claiming completion", async () => {
    await expect(
      stopDevelopment({
        arguments_: [],
        list: async () => [supervisor],
        identify,
        stop: async () => {},
        log: () => {},
      }),
    ).rejects.toThrow("Managed services are still running");
  });

  it("keeps stopping later services when one does not exit, then reports it", async () => {
    const console = candidate(300, "/node /release/app/console-server.mjs serve");
    let processes = [supervisor, web, console];
    const stopped = [];
    await expect(
      stopDevelopment({
        arguments_: [],
        list: async () => processes,
        identify,
        log: () => {},
        stop: async (target) => {
          if (target.kind === "web") throw new Error(`PID ${target.pid} did not exit`);
          stopped.push(target.kind);
          processes = processes.filter((process) => process.pid !== target.pid);
        },
      }),
    ).rejects.toThrow("Some services were not stopped: web PID 101");
    expect(stopped).toEqual(["web-supervisor", "console"]);
  });

  it("names a connected SSH listener that restarts the shared Host", async () => {
    const listener = candidate(400, "codexhost remote app-server listener      ");
    const log = vi.fn();
    await expect(
      stopDevelopment({
        arguments_: [],
        list: async () => [listener, supervisor],
        identify,
        stop: async () => {},
        log,
      }),
    ).rejects.toThrow("disconnect the SSH client");
    expect(log.mock.calls.flat().join("\n")).toContain("remote listener PID 400");
  });

  it("shows help without enumerating or stopping services", async () => {
    const list = vi.fn();
    const log = vi.fn();
    await stopDevelopment({ arguments_: ["--help"], list, log });
    expect(list).not.toHaveBeenCalled();
    expect(log.mock.calls[0][0]).toContain("background Web");
  });
});
