import type * as ChildProcess from "node:child_process";
import {
  execFile as rawExecFile,
  spawn as rawSpawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { TransformStream } from "node:stream/web";
import { setTimeout as delay } from "node:timers/promises";

import { ClientSideConnection } from "@agentclientprotocol/sdk";
import type { HostEvent } from "@codexhost/harness-adapter";
import { hostTurnIdSchema } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntigravityAcpTransport } from "../src/acp-transport.js";
import { AntigravityAdapter } from "../src/antigravity-adapter.js";
import { resolveAntigravityExecutable } from "../src/command.js";
import type { AntigravityAcpEvent, AntigravityActivePromptHandler } from "../src/acp-types.js";
import {
  answerStep,
  createNativeHistoryDatabase,
  runField,
  systemStep,
  textField,
  userStep,
} from "../../../../tests/fixtures/antigravity/native-history-fixture.js";
import { bytes } from "../../../../tests/fixtures/antigravity/native-timing-fixture.js";

const fixture = vi.hoisted(() => ({
  children: [] as ChildProcessWithoutNullStreams[],
  script: `
const readline = require('node:readline');
const scenario = process.env.AGY_TEST_SCENARIO;
const send = (value, written) => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...value})+'\\n', written);
const result = (id, value) => send({id, result:value});
const update = (update, sessionId='native', written) => send({method:'session/update',params:{sessionId,update}}, written);
let promptId;
const parkedPromptIds = [];
let orphanPid;
const replies={};
if (scenario === 'wait-term' || scenario === 'orphan-hang') setInterval(() => {}, 1000);
if (scenario === 'orphan-eof') {
  process.stdin.on('end', () => process.exit(0));
}
readline.createInterface({input:process.stdin}).on('line', (line) => {
  const req=JSON.parse(line);
  if (!req.method) { replies[req.id] = req.result; return; }
  if (req.method === 'initialize') {
    if (scenario === 'stall-init') return;
    if (scenario === 'auth-code') return send({id:req.id,error:{code:-32000,message:'Credentials needed'}});
    if (scenario === 'auth-text') return send({id:req.id,error:{code:-32603,message:'Please sign in using agy login'}});
    if (scenario === 'exit') {
      process.stderr.write('Authorization: Bearer ');
      setTimeout(() => process.stderr.write('super-secret-token\\n'), 10);
      return setTimeout(() => process.exit(9), 30);
    }
    if (scenario === 'orphan-hang' || scenario === 'orphan-eof' || scenario === 'orphan-crash') {
      const sub = require('node:child_process').spawn(
        process.execPath,
        ['-e', 'setInterval(() => {}, 1000)'],
        { stdio: 'ignore' },
      );
      orphanPid = sub.pid;
      if (scenario === 'orphan-crash') {
        setTimeout(() => process.exit(1), 25);
      }
    }
    return result(req.id,{protocolVersion:1,agentCapabilities:{loadSession:true},_meta:{params:req.params,args:process.argv.slice(1),pid:process.pid,orphanPid}});
  }
  if (req.method === 'session/new') {
    if (scenario === 'session-auth') return send({id:req.id,error:{code:-32000,message:'Credentials needed'}});
    if (scenario === 'initial-usage') update({sessionUpdate:'usage_update',used:40,size:1000});
    update({sessionUpdate:'available_commands_update',availableCommands:[{name:'quota',description:'Quota'}]});
    return result(req.id,{sessionId:'native',models:{currentModelId:'gemini-4-carbon',availableModels:[{modelId:'gemini-4-carbon',name:JSON.stringify(req.params)}]},modes:{currentModeId:'default',availableModes:[]},configOptions:[],_meta:{antigravity:{tier:{id:'pro',name:'Pro',upgradeUri:'https://example.com'}}}});
  }
  if (req.method === 'session/resume') {
    if (scenario === 'slow-resume') {
      return setTimeout(() => result(req.id,{configOptions:[],modes:{currentModeId:'plan',availableModes:[]}}), 180);
    }
    if (scenario === 'initial-usage') update({sessionUpdate:'usage_update',used:40,size:1000},req.params.sessionId);
    return result(req.id,{models:{currentModelId:'gemini-4-carbon',availableModels:[{modelId:'gemini-4-carbon',name:JSON.stringify(req.params)}]},configOptions:[],modes:{currentModeId:'plan',availableModes:[]}});
  }
  if (req.method === 'session/set_mode') return result(req.id,{});
  if (req.method === 'session/set_config_option') {
    if (req.params.value === 'stall') return;
    return result(req.id,{configOptions:[{id:'replies',name:'Replies',currentValue:JSON.stringify(replies),options:[]}]});
  }
  if (req.method === 'session/prompt') {
    const previousPromptId = promptId;
    promptId=req.id;
    if (scenario === 'steer') {
      if (previousPromptId === undefined) {
        update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'first'}});
        return;
      }
      result(previousPromptId,{stopReason:'end_turn',usage:{inputTokens:10,outputTokens:5,cachedReadTokens:0,cachedWriteTokens:0,thoughtTokens:0,totalTokens:15}});
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'second'}});
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'timer-done'}});
      result(req.id,{stopReason:'end_turn',usage:{inputTokens:20,outputTokens:8,cachedReadTokens:0,cachedWriteTokens:0,thoughtTokens:0,totalTokens:28}});
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'after-all'}});
      return;
    }
    if (scenario === 'steer-chain') {
      const text = req.params.prompt[0]?.text ?? '';
      if (previousPromptId !== undefined) {
        result(previousPromptId,{stopReason:'end_turn',usage:{inputTokens:5,outputTokens:2,totalTokens:7}});
      }
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
      if (text === 'C') {
        send({id:'permission',method:'session/request_permission',params:{sessionId:'native',toolCall:{toolCallId:'shell',name:'run_command',kind:'execute',args:{command:'pwd'}},options:[{optionId:'allow',name:'Allow',kind:'allow_once'}]}});
        setTimeout(() => result(req.id,{stopReason:'end_turn',usage:{inputTokens:6,outputTokens:3,totalTokens:9}}), 40);
      }
      return;
    }
    if (scenario === 'park-prompt') {
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'before-park'}});
      return;
    }
    if (scenario === 'park-replace') {
      const text = req.params.prompt[0]?.text ?? '';
      if (previousPromptId !== undefined) {
        result(previousPromptId,{stopReason:'end_turn',usage:{inputTokens:10,outputTokens:5,totalTokens:15}});
      }
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:req.id + ':' + text}});
      if (text === 'finish') {
        setTimeout(() => result(req.id,{stopReason:'end_turn',usage:{inputTokens:20,outputTokens:8,totalTokens:28}}), 20);
      }
      return;
    }
    if (scenario === 'park-multi') {
      const text = req.params.prompt[0]?.text ?? '';
      parkedPromptIds.push(req.id);
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:req.id + ':' + text}});
      if (text === 'finish') {
        for (const id of parkedPromptIds.splice(0, parkedPromptIds.length - 1)) {
          result(id,{stopReason:'end_turn'});
        }
        setTimeout(() => result(req.id,{stopReason:'end_turn',usage:{totalTokens:30}}), 20);
      }
      return;
    }
    if (scenario === 'exit-prompt') return setTimeout(() => process.exit(8), 10);
    if (scenario === 'stall-prompt' || scenario === 'close-stalled') return;
    if (scenario === 'same-write-permission') {
      return process.stdout.write([
        {id:req.id,result:{stopReason:'end_turn'}},
        {id:'late',method:'session/request_permission',params:{sessionId:'native',toolCall:{toolCallId:'late',name:'run_command'},options:[{optionId:'deny',name:'Deny',kind:'reject_once'}]}},
      ].map(value => JSON.stringify({jsonrpc:'2.0',...value})+'\\n').join(''));
    }
    if (scenario === 'same-write-tail') {
      const chunk = (sessionUpdate, text) => ({method:'session/update',params:{sessionId:'native',update:{sessionUpdate,content:{type:'text',text}}}});
      return process.stdout.write([
        chunk('agent_message_chunk','answer'),
        {id:req.id,result:{stopReason:'end_turn'}},
        chunk('agent_thought_chunk','T1'),
        chunk('agent_message_chunk','A1'),
      ].map(value => JSON.stringify({jsonrpc:'2.0',...value})+'\\n').join(''));
    }
    if (scenario === 'drained-prompt') {
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'A'.repeat(512 * 1024)}},'native',() => process.stderr.write('prompt-flushed\\n'));
      return result(req.id,{stopReason:'end_turn'});
    }
    if (scenario === 'post-prompt-callback') {
      result(req.id,{stopReason:'end_turn'});
      return setTimeout(() => send({id:'permission-after-prompt',method:'session/request_permission',params:{sessionId:'native',toolCall:{toolCallId:'after-prompt',name:'run_command'},options:[{optionId:'allow',name:'Allow',kind:'allow_once'}]}}),10);
    }
    if (scenario === 'callbacks' || scenario === 'prompt-ends' || scenario === 'answer-callbacks') {
      send({id:'permission',method:'session/request_permission',params:{sessionId:'native',toolCall:{toolCallId:'shell',name:'run_command',kind:'execute',args:{command:'pwd'}},options:[{optionId:'session',name:'Session',kind:'allow_session'},{optionId:'deny',name:'Deny',kind:'reject_once'}]}});
      send({id:'question',method:'elicitation/create',params:{sessionId:'native',toolCallId:'ask',mode:'form',message:'The agent has a question.',requestedSchema:{type:'object',properties:{q1:{type:'array',title:'Colors',items:{type:'string',oneOf:[{const:'1',title:'Red'}]}},q1_other:{type:'string',title:'Other'}}}}});
      if (scenario !== 'prompt-ends') return;
    }
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'wrong'}},'other-session');
    update({sessionUpdate:'tool_call',toolCallId:'ask',name:'ask_question',args:{questions:[{question:'Colors?'}]},status:'in_progress'});
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(req.params.prompt)}});
    return result(req.id,{stopReason:'end_turn',usage:{inputTokens:20,outputTokens:10,cachedReadTokens:3,cachedWriteTokens:2,thoughtTokens:4,totalTokens:39}});
  }
  if (req.method === 'session/cancel') {
    result(promptId,{stopReason:'cancelled'});
    if (scenario === 'callbacks') setTimeout(() => send({id:'late',method:'session/request_permission',params:{sessionId:'native',toolCall:{toolCallId:'late',name:'run_command'},options:[{optionId:'deny',name:'Deny',kind:'reject_once'}]}}),10);
    return;
  }
  if (req.method === 'session/close') {
    process.stderr.write('session-close-sent\\n');
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'late-close-notification'}});
    if (scenario === 'close-stalled') return;
    return result(req.id,{});
  }
  if (req.method === 'antigravity/idle-notify' && !req.id) {
    return update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'background note'}});
  }
  if (req.method === 'antigravity/finish-prompt' && !req.id) {
    return result(promptId,{stopReason:'end_turn'});
  }
  if (req.method === 'antigravity/wake-interactions' && !req.id) {
    send({id:'wake-permission',method:'session/request_permission',params:{sessionId:'native',toolCall:{toolCallId:'wake-cmd',name:'run_command',kind:'execute',args:{command:'echo wake'}},options:[{optionId:'allow',name:'Allow',kind:'allow_once'}]}});
    send({id:'wake-question',method:'elicitation/create',params:{sessionId:'native',toolCallId:'wake-ask',mode:'form',message:'Continue wake?',requestedSchema:{type:'object',properties:{confirm:{type:'string',title:'Confirm'}}}}});
    return;
  }
  if (req.method === 'antigravity/crash' && !req.id) {
    return process.exit(7);
  }
});
`,
}));

vi.mock("../src/command.js", () => ({
  resolveAntigravityExecutable: vi.fn(() => process.execPath),
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    execFile: vi.fn(actual.execFile),
    spawn: vi.fn((command: string, args: string[], options: Parameters<typeof actual.spawn>[2]) => {
      const child = actual.spawn(
        command,
        ["-e", fixture.script, "--", ...args],
        options,
      ) as ChildProcessWithoutNullStreams;
      fixture.children.push(child);
      return child;
    }),
  };
});

const transports: AntigravityAcpTransport[] = [];
function transport(
  scenario = "normal",
  extra: Partial<ConstructorParameters<typeof AntigravityAcpTransport>[0]> = {},
) {
  const value = new AntigravityAcpTransport({
    cwd: process.cwd(),
    initializeTimeoutMs: 5000,
    commandTimeoutMs: 1500,
    closeTimeoutMs: 100,
    environment: { AGY_TEST_SCENARIO: scenario },
    ...extra,
  });
  transports.push(value);
  return value;
}
function handler(events: AntigravityAcpEvent[] = []): AntigravityActivePromptHandler {
  return {
    onEvent: (event) => events.push(event),
    onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
    onElicitation: async () => ({ action: "cancel" }),
  };
}
async function open(value: AntigravityAcpTransport) {
  return value.openSession({ kind: "create", cwd: process.cwd() });
}
async function replies(value: AntigravityAcpTransport): Promise<Record<string, unknown>> {
  const options = await value.setConfigOption("inspect", "replies");
  return JSON.parse(options[0]?.currentValue ?? "");
}
afterEach(async () => {
  await Promise.all(transports.splice(0).map((value) => value.close()));
  for (const child of fixture.children.splice(0)) {
    expect(child.exitCode !== null || child.signalCode !== null || child.pid === undefined).toBe(
      true,
    );
  }
});

describe("native ACP stdio transport", () => {
  it("reports missing executables without starting a process", async () => {
    vi.mocked(resolveAntigravityExecutable).mockReturnValueOnce(undefined);
    const value = transport();
    await expect(value.initialize()).rejects.toMatchObject({ kind: "notInstalled" });
  });
  it("cleans up a failed spawn", async () => {
    vi.mocked(resolveAntigravityExecutable).mockReturnValueOnce("/missing-antigravity-cli/agy");
    const value = transport();
    await expect(value.initialize()).rejects.toMatchObject({ kind: "notInstalled" });
    expect(value.isClosed).toBe(true);
  });
  it("normalizes authentication errors from session/new", async () => {
    const value = transport("session-auth");
    await expect(open(value)).rejects.toMatchObject({ kind: "authenticationRequired" });
    expect(value.sessionId).toBeNull();
  });
  it("interrupts an in-flight prompt on unexpected process exit", async () => {
    const onFault = vi.fn();
    const value = transport("exit-prompt", { onFault });
    await open(value);
    await expect(value.prompt([], handler())).rejects.toMatchObject({ kind: "processExited" });
    await value.close();
    expect(onFault).toHaveBeenCalledOnce();
  });
  it("uses SIGTERM when closing stdin does not stop the child", async () => {
    const value = transport("wait-term");
    await open(value);
    const child = fixture.children.at(-1);
    await value.close();
    expect(child?.signalCode).toBe("SIGTERM");
  });
  it.skipIf(process.platform === "win32")(
    "spawns in an isolated POSIX process group and reaps orphan grandchildren on both hang and stdin EOF",
    async () => {
      for (const scenario of ["orphan-hang", "orphan-eof"] as const) {
        const value = transport(scenario);
        const initialized = await value.initialize();
        expect(vi.mocked(rawSpawn).mock.calls.at(-1)?.[2]).toMatchObject({ detached: true });
        const orphanPid = Number((initialized._meta as { orphanPid?: unknown })?.orphanPid);
        expect(Number.isInteger(orphanPid) && orphanPid > 0).toBe(true);
        expect(() => process.kill(orphanPid, 0)).not.toThrow();

        await value.close();
        expect(() => process.kill(orphanPid, 0)).toThrow(
          expect.objectContaining({ code: "ESRCH" }),
        );
      }
    },
  );
  it.skipIf(process.platform === "win32")(
    "reaps orphan grandchildren when the child crashes before close() is called",
    async () => {
      const onFault = vi.fn();
      const value = transport("orphan-crash", { onFault });
      const initialized = await value.initialize();
      const child = fixture.children.at(-1);
      const orphanPid = Number((initialized._meta as { orphanPid?: unknown })?.orphanPid);
      expect(Number.isInteger(orphanPid) && orphanPid > 0).toBe(true);
      expect(() => process.kill(orphanPid, 0)).not.toThrow();

      await vi.waitFor(() => expect(child?.exitCode).toBe(1));
      await vi.waitFor(() => expect(onFault).toHaveBeenCalledOnce());
      await value.close();
      expect(() => process.kill(orphanPid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    },
  );
  it("uses non-detached spawn and Windows taskkill /T /F tree cleanup without negative-PID signals", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const killSpy = vi.spyOn(process, "kill");
    const taskkillCalls: Array<{ command: string; args: string[] }> = [];
    const execFileMock = vi.mocked(rawExecFile);
    const originalImpl = execFileMock.getMockImplementation();
    try {
      const value = transport("wait-term");
      await open(value);
      expect(vi.mocked(rawSpawn).mock.calls.at(-1)?.[2]).toMatchObject({ detached: false });
      const child = fixture.children.at(-1)!;
      execFileMock.mockImplementation(((
        command: string,
        args: string[],
        options: { windowsHide?: boolean },
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        expect(options.windowsHide).toBe(true);
        taskkillCalls.push({ command, args });
        child.kill("SIGKILL");
        callback(null, "", "");
      }) as typeof rawExecFile);
      await value.close();
      expect(taskkillCalls).toEqual([
        {
          command: expect.stringMatching(/taskkill\.exe$/iu),
          args: ["/PID", String(child.pid), "/T", "/F"],
        },
      ]);
      expect(killSpy.mock.calls.some(([pid]) => typeof pid === "number" && pid < 0)).toBe(false);
    } finally {
      if (originalImpl) execFileMock.mockImplementation(originalImpl);
      else execFileMock.mockReset();
      killSpy.mockRestore();
      platformSpy.mockRestore();
    }
  });
  it("initializes once with elicitation only and launches the correct flags", async () => {
    const value = transport("normal", { skipPermissions: true });
    const [first, second] = await Promise.all([value.initialize(), value.initialize()]);
    expect(second).toBe(first);
    expect(first._meta).toMatchObject({
      params: { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } },
      args: ["acp", "--dangerously-skip-permissions"],
    });
    expect((first._meta?.params as Record<string, unknown>).clientCapabilities).toEqual({
      elicitation: { form: {} },
    });
    expect(value.skipPermissions).toBe(true);
  });
  it("passes --app-data-dir antigravity only for Desktop sessions and rejects invalid values", async () => {
    const cli = new AntigravityAcpTransport({
      cwd: process.cwd(),
      command: process.execPath,
      environment: process.env,
      appDataDir: "antigravity-cli",
    });
    const cliInit = await cli.initialize();
    expect(cliInit._meta?.args).toEqual(["acp"]);
    await cli.close();

    const desktop = new AntigravityAcpTransport({
      cwd: process.cwd(),
      command: process.execPath,
      environment: process.env,
      appDataDir: "antigravity",
    });
    const desktopInit = await desktop.initialize();
    expect(desktopInit._meta?.args).toEqual(["acp", "--app-data-dir", "antigravity"]);
    await desktop.close();

    const spawnsBefore = fixture.children.length;
    const invalid = new AntigravityAcpTransport({
      cwd: process.cwd(),
      command: process.execPath,
      environment: process.env,
      appDataDir: "../evil" as "antigravity",
    });
    await expect(invalid.initialize()).rejects.toThrow("Invalid Antigravity appDataDir");
    expect(fixture.children.length).toBe(spawnsBefore);

    const seenAppDataDirs: Array<string | undefined> = [];
    const home = await mkdtemp(path.join(tmpdir(), "agy-acp-app-data-"));
    const adapter = new AntigravityAdapter({
      command: process.execPath,
      environment: { ...process.env, HOME: home, USERPROFILE: home },
      authSlotsDir: path.join(home, "auth-slots"),
      authDependencies: {
        storage: { platform: "linux", homeDirectory: home, isWsl: async () => true },
      },
      createTransport: (options) => {
        seenAppDataDirs.push(options.appDataDir);
        return new AntigravityAcpTransport(options);
      },
    });
    try {
      const badOpen = await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: {
          harnessId: "antigravity",
          nativeSessionId: "00000000-0000-4000-8000-000000000001",
          formatVersion: 1,
          locator: { appDataDir: "../evil" },
        },
      });
      expect(badOpen).toMatchObject({ ok: false, error: { code: "invalidRequest" } });

      const desktopOpen = await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: {
          harnessId: "antigravity",
          nativeSessionId: "00000000-0000-4000-8000-000000000002",
          formatVersion: 1,
          locator: { appDataDir: "antigravity" },
        },
      });
      expect(desktopOpen.ok).toBe(true);
      if (!desktopOpen.ok) throw new Error("Expected open ok");
      await desktopOpen.value.readSnapshot();
      // Open lazily spawns transport on first initialize/turn.
      await (desktopOpen.value as { initialize(): Promise<void> }).initialize();
      expect(seenAppDataDirs).toEqual(["antigravity"]);
    } finally {
      await adapter.close();
      await rm(home, { recursive: true, force: true });
    }
  });
  it("creates sessions with roots, tier and queued commands without custom agent systemPrompt metadata", async () => {
    const value = transport();
    const { opened } = await value.openSession({
      kind: "create",
      cwd: "/repo",
      additionalDirectories: ["/extra"],
    });
    expect(value.sessionId).toBe("native");
    expect(opened.tier).toEqual({ id: "pro", name: "Pro", upgradeUri: "https://example.com" });
    expect(opened.models?.availableModels.map(({ name }) => JSON.parse(name))).toEqual([
      {
        cwd: "/repo",
        mcpServers: [],
        additionalDirectories: ["/extra"],
      },
    ]);
    const sessionEvents: AntigravityAcpEvent[] = [];
    value.setSessionEventHandler((event) => sessionEvents.push(event));
    expect(sessionEvents).toEqual([
      { type: "commands.update", commands: [{ name: "quota", description: "Quota" }] },
    ]);
    await value.setMode("plan");
  });
  it("spawns agy from a local directory on Windows while keeping WSL UNC cwd for ACP create and resume", async () => {
    const localHome = process.cwd();
    const wslWorkspace = "\\\\wsl.localhost\\Ubuntu\\home\\user\\project";
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const createdTransport = transport("normal", {
        cwd: wslWorkspace,
        environment: { AGY_TEST_SCENARIO: "normal", USERPROFILE: localHome },
      });
      const { opened: created } = await createdTransport.openSession({
        kind: "create",
        cwd: wslWorkspace,
      });
      expect(vi.mocked(rawSpawn).mock.calls.at(-1)?.[2]).toMatchObject({ cwd: localHome });
      expect(created.models?.availableModels.map(({ name }) => JSON.parse(name))).toEqual([
        {
          cwd: wslWorkspace,
          mcpServers: [],
        },
      ]);
      await createdTransport.close();

      const resumedTransport = transport("normal", {
        cwd: wslWorkspace,
        environment: { AGY_TEST_SCENARIO: "normal", USERPROFILE: localHome },
      });
      const { opened: resumed } = await resumedTransport.openSession({
        kind: "resume",
        sessionId: "saved",
        cwd: wslWorkspace,
      });
      expect(vi.mocked(rawSpawn).mock.calls.at(-1)?.[2]).toMatchObject({ cwd: localHome });
      expect(resumed.models?.availableModels.map(({ name }) => JSON.parse(name))).toEqual([
        {
          sessionId: "saved",
          cwd: wslWorkspace,
          mcpServers: [],
        },
      ]);
      await resumedTransport.close();
    } finally {
      platformSpy.mockRestore();
    }
  });
  it("omits empty optional session parameters", async () => {
    const value = transport();
    const { opened } = await value.openSession({
      kind: "create",
      cwd: "/repo",
      additionalDirectories: [],
    });
    expect(opened.models?.availableModels.map(({ name }) => JSON.parse(name))).toEqual([
      {
        cwd: "/repo",
        mcpServers: [],
      },
    ]);
  });
  it("drains the child stdout while the ACP consumer is paused", async () => {
    const gate = Promise.withResolvers<undefined>();
    const toWeb = Readable.toWeb;
    let pause = false;
    const slowConsumer = vi.spyOn(Readable, "toWeb").mockImplementation((source, options) =>
      toWeb(source, options).pipeThrough(
        new TransformStream({
          async transform(chunk, controller) {
            if (pause) await gate.promise;
            controller.enqueue(chunk);
          },
        }),
      ),
    );
    const value = transport("drained-prompt");
    try {
      await open(value);
      let stderr = "";
      fixture.children.at(-1)?.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      const events: AntigravityAcpEvent[] = [];
      pause = true;
      const prompting = value.prompt([], handler(events));
      try {
        await vi.waitFor(() => expect(stderr).toContain("prompt-flushed"));
      } finally {
        gate.resolve(undefined);
        await prompting;
      }
      expect(events).toEqual([{ type: "agent.text", text: "A".repeat(512 * 1024) }]);
    } finally {
      slowConsumer.mockRestore();
    }
  });
  it("round-trips multipart prompts and full native usage, rejecting foreign notifications", async () => {
    const value = transport();
    await open(value);
    const events: AntigravityAcpEvent[] = [];
    const parts = [
      { type: "text" as const, text: "Hello" },
      { type: "image" as const, mimeType: "image/png", data: "aGVsbG8=" },
    ];
    const result = await value.prompt(parts, handler(events));
    expect(result).toEqual({
      stopReason: "end_turn",
      usage: {
        inputTokens: 20,
        outputTokens: 10,
        cachedReadTokens: 3,
        cachedWriteTokens: 2,
        thoughtTokens: 4,
        totalTokens: 39,
      },
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: "tool.call",
        args: { questions: [{ question: "Colors?" }] },
      }),
      { type: "agent.text", text: JSON.stringify(parts) },
    ]);
  });
  it("projects chunks following a prompt response in the same write after Turn completion", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "agy-acp-tail-"));
    const adapter = new AntigravityAdapter({
      environment: { HOME: home, USERPROFILE: home, AGY_TEST_SCENARIO: "same-write-tail" },
      authSlotsDir: path.join(home, "auth-slots"),
      authDependencies: {
        storage: { platform: "linux", homeDirectory: home, isWsl: async () => true },
      },
    });
    try {
      const db = await createNativeHistoryDatabase(home, "native");
      try {
        userStep(db, 0, "hello", "user");
        answerStep(db, 1, "answer", "user");
        systemStep(db, 2, "wake");
        db.prepare("INSERT INTO steps VALUES (3, 15, 3, ?)").run(
          Buffer.concat([
            runField("wake"),
            bytes(20, Buffer.concat([textField(3, "T1"), textField(1, "A1")])),
          ]),
        );
      } finally {
        db.close();
      }
      const opened = await adapter.open({ kind: "create", cwd: home });
      if (!opened.ok) throw new Error(opened.error.message);
      const events: HostEvent[] = [];
      void (async () => {
        for await (const output of opened.value.outputs)
          if (output.kind === "event") events.push(output.event);
      })();
      const turnId = hostTurnIdSchema.parse("same-write-tail");
      expect(
        await opened.value.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "hello" }],
        }),
      ).toMatchObject({ ok: true });
      await vi.waitFor(() =>
        expect(events.filter((event) => event.type === "turn.autonomous.completed")).toHaveLength(
          1,
        ),
      );
      const completedIndex = events.findIndex((event) => event.type === "turn.completed");
      expect(completedIndex).toBeGreaterThanOrEqual(0);
      expect(events.filter((event) => event.type === "item.updated")).toMatchObject([
        { update: { text: "answer" } },
      ]);
      expect(events.slice(completedIndex + 1)).toContainEqual(
        expect.objectContaining({
          type: "turn.autonomous.completed",
          snapshot: expect.objectContaining({
            input: [],
            items: [
              expect.objectContaining({
                item: expect.objectContaining({ type: "reasoning", text: "T1" }),
              }),
              expect.objectContaining({
                item: expect.objectContaining({ type: "agentMessage", text: "A1" }),
              }),
            ],
          }),
        }),
      );
    } finally {
      await adapter.close();
      await rm(home, { recursive: true, force: true });
    }
  });
  it.each(["auth-code", "auth-text"])("normalizes %s authentication failures", async (scenario) => {
    const value = transport(scenario);
    await expect(value.initialize()).rejects.toMatchObject({ kind: "authenticationRequired" });
    expect(value.isClosed).toBe(true);
  });
  it("reports unexpected process exit once with sanitized diagnostics", async () => {
    const onFault = vi.fn();
    const value = transport("exit", { onFault });
    await expect(value.initialize()).rejects.toMatchObject({ kind: "processExited" });
    await value.close();
    expect(onFault).toHaveBeenCalledTimes(1);
    expect(onFault.mock.calls[0]?.[0].diagnostic).toContain("[redacted]");
    expect(onFault.mock.calls[0]?.[0].diagnostic).not.toContain("super-secret-token");
  });
  it("times out initialization and retires the process", async () => {
    const value = transport("stall-init", { initializeTimeoutMs: 200, commandTimeoutMs: 200 });
    await expect(value.initialize()).rejects.toThrow("timed out");
    expect(value.isClosed).toBe(true);
    const child = fixture.children.at(-1);
    expect(child).toBeDefined();
    await vi.waitFor(() =>
      expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true),
    );
  });
  it("does not apply the command timeout while waiting for a user answer", async () => {
    const value = transport("callbacks", { commandTimeoutMs: 300 });
    await open(value);
    const onElicitation = vi.fn(() => new Promise<never>(() => {}));
    let settled = false;
    const pending = value.prompt([], { ...handler(), onElicitation });
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.waitFor(() => expect(onElicitation).toHaveBeenCalledOnce());
    await delay(450);
    expect(settled).toBe(false);
    expect(value.isClosed).toBe(false);
    await value.cancel();
    expect((await pending).stopReason).toBe("cancelled");
  });
  it.each(["create", "resume"] as const)(
    "preserves context sent before %s returns",
    async (kind) => {
      const value = transport("initial-usage");
      await value.openSession({
        kind,
        cwd: process.cwd(),
        ...(kind === "resume" ? { sessionId: "saved" } : {}),
      });
      const events: AntigravityAcpEvent[] = [];
      value.setSessionEventHandler((event) => events.push(event));
      expect(events).toContainEqual({ type: "usage.context", used: 40, size: 1000 });
    },
  );
  it("retire-on-timeout applies to config requests too", async () => {
    const value = transport("normal", { commandTimeoutMs: 200 });
    await open(value);
    const child = fixture.children.at(-1);
    expect(child).toBeDefined();
    await expect(value.setConfigOption("model", "stall")).rejects.toThrow(
      "session/set_config_option timed out after 200ms",
    );
    expect(value.isClosed).toBe(true);
    await vi.waitFor(() =>
      expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true),
    );
    await expect(value.setConfigOption("model", "normal")).rejects.toMatchObject({
      kind: "unavailable",
    });
  });
  it("gives openSession its own timeout budget independent of commandTimeoutMs", async () => {
    const allowed = transport("slow-resume", { commandTimeoutMs: 80, openSessionTimeoutMs: 600 });
    await expect(
      allowed.openSession({ kind: "resume", sessionId: "saved", cwd: process.cwd() }),
    ).resolves.toMatchObject({ opened: { sessionId: "saved" } });
    await allowed.close();

    const timedOut = transport("slow-resume", { commandTimeoutMs: 600, openSessionTimeoutMs: 60 });
    await expect(
      timedOut.openSession({ kind: "resume", sessionId: "saved", cwd: process.cwd() }),
    ).rejects.toThrow("session/resume timed out after 60ms");
    expect(timedOut.isClosed).toBe(true);
  });
  it("passes raw native permission and array-oneOf elicitation fields to callbacks", async () => {
    const value = transport("answer-callbacks");
    await open(value);
    const permission = vi.fn<AntigravityActivePromptHandler["onPermission"]>(async () => ({
      outcome: { outcome: "selected" as const, optionId: "session" },
    }));
    const elicitation = vi.fn<AntigravityActivePromptHandler["onElicitation"]>(async () => ({
      action: "accept" as const,
      content: { q1: ["1"], q1_other: "" },
    }));
    const pending = value.prompt([], {
      ...handler(),
      onPermission: permission,
      onElicitation: elicitation,
    });
    await vi.waitFor(() => expect(elicitation).toHaveBeenCalledOnce());
    expect(permission.mock.calls[0]).toBeDefined();
    expect(permission.mock.calls[0]?.[0]).toMatchObject({
      toolCall: { args: { command: "pwd" } },
      options: [{ kind: "allow_session" }, { kind: "reject_once" }],
    });
    expect(elicitation.mock.calls[0]?.[0]).toMatchObject({
      requestedSchema: { properties: { q1: { items: { oneOf: [{ const: "1", title: "Red" }] } } } },
    });
    await vi.waitFor(async () =>
      expect(await replies(value)).toMatchObject({
        permission: { outcome: { outcome: "selected", optionId: "session" } },
        question: { action: "accept", content: { q1: ["1"], q1_other: "" } },
      }),
    );
    await value.cancel();
    expect((await pending).stopReason).toBe("cancelled");
  });
  it("cancels a permission request sent in the same write after the prompt response", async () => {
    const value = transport("same-write-permission");
    await open(value);
    const onPermission = vi.fn(handler().onPermission);
    const prompt = ClientSideConnection.prototype.prompt;
    // Keep the real SDK dispatching wire messages, but hold its prompt result
    // until the callback reply so prompt()'s cleanup cannot mask the race.
    const { promise, resolve } = Promise.withResolvers<undefined>();
    using sdkPrompt = vi.spyOn(ClientSideConnection.prototype, "prompt");
    sdkPrompt.mockImplementation(async function (this: ClientSideConnection, params) {
      const response = await prompt.call(this, params);
      await promise;
      return response;
    });
    const pending = value.prompt([], { ...handler(), onPermission });
    try {
      await vi.waitFor(async () =>
        expect((await replies(value)).late).toEqual({ outcome: { outcome: "cancelled" } }),
      );
      expect(onPermission).not.toHaveBeenCalled();
    } finally {
      resolve(undefined);
      await pending;
    }
    expect((await pending).stopReason).toBe("end_turn");
  });
  it("routes a permission that arrives after prompt returns to the session handler", async () => {
    const value = transport("post-prompt-callback");
    await open(value);
    const permission = vi.fn<AntigravityActivePromptHandler["onPermission"]>(async () => ({
      outcome: { outcome: "cancelled" },
    }));
    const sessionPermission = vi.fn<AntigravityActivePromptHandler["onPermission"]>(async () => ({
      outcome: { outcome: "selected", optionId: "allow" },
    }));
    value.setSessionInteractionHandler({
      onPermission: sessionPermission,
      onElicitation: handler().onElicitation,
    });
    await expect(
      value.prompt([], { ...handler(), onPermission: permission }),
    ).resolves.toMatchObject({
      stopReason: "end_turn",
    });
    await vi.waitFor(() => expect(sessionPermission).toHaveBeenCalledOnce());
    expect(permission).not.toHaveBeenCalled();
    expect(sessionPermission.mock.calls[0]?.[0]).toMatchObject({
      sessionId: "native",
      toolCall: { toolCallId: "after-prompt" },
    });
    await vi.waitFor(async () =>
      expect(await replies(value)).toMatchObject({
        "permission-after-prompt": { outcome: { outcome: "selected", optionId: "allow" } },
      }),
    );
  });
  it.each(["cancel", "prompt-end", "close"])(
    "cleans pending callbacks on %s even when Host handlers never resolve",
    async (ending) => {
      const value = transport(ending === "prompt-end" ? "prompt-ends" : "callbacks");
      await open(value);
      const onPermission = vi.fn(() => new Promise<never>(() => {}));
      const onElicitation = vi.fn(() => new Promise<never>(() => {}));
      const pending = value.prompt([], { ...handler(), onPermission, onElicitation });
      const settled = pending.then(
        (result) => result.stopReason,
        (error: Error) => error.message,
      );
      await vi.waitFor(() => expect(onElicitation).toHaveBeenCalledOnce());
      if (ending === "cancel") await value.cancel();
      if (ending === "close") await value.closeSession();
      await settled;
      if (ending !== "close") {
        await vi.waitFor(async () =>
          expect(await replies(value)).toMatchObject({
            permission: { outcome: { outcome: "cancelled" } },
            question: { action: "cancel" },
          }),
        );
        if (ending === "cancel") {
          await vi.waitFor(async () =>
            expect((await replies(value)).late).toEqual({ outcome: { outcome: "cancelled" } }),
          );
          expect(onPermission).toHaveBeenCalledOnce();
        }
      }
    },
  );
  it("isolates late requests and Host answers from a closed native session", async () => {
    const value = transport("callbacks");
    await open(value);
    let answerOld = () => {};
    const oldPermission = vi.fn<AntigravityActivePromptHandler["onPermission"]>(
      () =>
        new Promise((resolve) => {
          answerOld = () => resolve({ outcome: { outcome: "selected", optionId: "session" } });
        }),
    );
    const first = value.prompt([], { ...handler(), onPermission: oldPermission });
    await vi.waitFor(() => expect(oldPermission).toHaveBeenCalledOnce());
    await value.cancel();
    await first;
    await value.closeSession();
    await value.openSession({ kind: "resume", sessionId: "saved", cwd: "/repo" });
    const newPermission = vi.fn<AntigravityActivePromptHandler["onPermission"]>(
      handler().onPermission,
    );
    const next = value.prompt([], { ...handler(), onPermission: newPermission });
    await vi.waitFor(async () =>
      expect(await replies(value)).toMatchObject({
        permission: { outcome: { outcome: "cancelled" } },
      }),
    );
    answerOld();
    await delay(30);
    expect(newPermission).not.toHaveBeenCalled();
    expect((await replies(value)).permission).toEqual({ outcome: { outcome: "cancelled" } });
    await value.cancel();
    await next;
  });
  it("closing an unresponsive prompt and session/close cannot leave a process", async () => {
    const value = transport("close-stalled");
    await open(value);
    const pending = value.prompt([], handler()).catch((error: Error) => error.message);
    await delay(10);
    await value.close();
    expect(await pending).toContain("closed");
  });
  it("closes via stdin EOF without sending session/close", async () => {
    const stderr: string[] = [];
    const value = transport("ok");
    await open(value);
    const child = fixture.children.at(-1);
    expect(child).toBeDefined();
    child?.stderr.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
    await value.close();
    expect(stderr.join("")).not.toContain("session-close-sent");
  });
  it("requires a session ID for resume and prohibits overlapping sessions/prompts", async () => {
    const value = transport("stall-prompt");
    await expect(value.openSession({ kind: "resume", cwd: "/repo" })).rejects.toThrow(
      "Session ID required",
    );
    await open(value);
    await expect(open(value)).rejects.toThrow("Close the current");
    const pending = value.prompt([], handler()).catch(() => undefined);
    await expect(value.prompt([], handler())).rejects.toThrow("already active");
    await value.close();
    await pending;
  });
  it("routes idle agent output without an active prompt to the session handler", async () => {
    const value = transport();
    await open(value);
    const events: AntigravityAcpEvent[] = [];
    value.setSessionEventHandler((event) => events.push(event));
    const child = fixture.children.at(-1);
    child?.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "antigravity/idle-notify",
        params: {},
      }) + "\n",
    );
    await vi.waitFor(() =>
      expect(events).toContainEqual({ type: "agent.text", text: "background note" }),
    );
  });
  it("keeps prompt-time output on the active handler", async () => {
    const value = transport();
    await open(value);
    const sessionEvents: AntigravityAcpEvent[] = [];
    const promptEvents: AntigravityAcpEvent[] = [];
    value.setSessionEventHandler((event) => sessionEvents.push(event));
    await value.prompt([], handler(promptEvents));
    expect(promptEvents).toContainEqual({ type: "agent.text", text: expect.any(String) });
    expect(sessionEvents).not.toContainEqual(expect.objectContaining({ type: "agent.text" }));
  });
  it("keeps the active prompt handler open across a steered concurrent session/prompt", async () => {
    const value = transport("steer");
    await open(value);
    const sessionEvents: AntigravityAcpEvent[] = [];
    const promptEvents: AntigravityAcpEvent[] = [];
    const onResponse = vi.fn();
    value.setSessionEventHandler((event) => sessionEvents.push(event));
    const first = value.prompt([{ type: "text", text: "A" }], {
      ...handler(promptEvents),
      onResponse,
    });
    await vi.waitFor(() =>
      expect(promptEvents).toContainEqual({ type: "agent.text", text: "first" }),
    );
    const second = value.steer([{ type: "text", text: "B" }]);
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toMatchObject({ stopReason: "end_turn", usage: { totalTokens: 15 } });
    expect(secondResult).toMatchObject({ stopReason: "end_turn", usage: { totalTokens: 28 } });
    expect(onResponse).toHaveBeenCalledTimes(1);
    expect(promptEvents.filter((event) => event.type === "agent.text")).toEqual([
      { type: "agent.text", text: "first" },
      { type: "agent.text", text: "second" },
      { type: "agent.text", text: "timer-done" },
    ]);
    await vi.waitFor(() =>
      expect(sessionEvents).toContainEqual({ type: "agent.text", text: "after-all" }),
    );
    expect(() => value.steer([{ type: "text", text: "after-response" }])).toThrow(
      "No steerable ACP prompt is active",
    );
  });
  it("handles consecutive steers, callbacks on later prompts, and rejects steer after cancel", async () => {
    const value = transport("steer-chain");
    await open(value);
    const promptEvents: AntigravityAcpEvent[] = [];
    const onResponse = vi.fn();
    const onPermission = vi.fn<AntigravityActivePromptHandler["onPermission"]>(async () => ({
      outcome: { outcome: "selected" as const, optionId: "allow" },
    }));
    const first = value.prompt([{ type: "text", text: "A" }], {
      ...handler(promptEvents),
      onResponse,
      onPermission,
    });
    await vi.waitFor(() => expect(promptEvents).toContainEqual({ type: "agent.text", text: "A" }));
    const second = value.steer([{ type: "text", text: "B" }]);
    await first;
    await vi.waitFor(() => expect(promptEvents).toContainEqual({ type: "agent.text", text: "B" }));
    const third = value.steer([{ type: "text", text: "C" }]);
    await second;
    await vi.waitFor(() => expect(onPermission).toHaveBeenCalledOnce());
    expect((await third).stopReason).toBe("end_turn");
    expect(onResponse).toHaveBeenCalledTimes(1);
    expect(promptEvents.filter((event) => event.type === "agent.text")).toEqual([
      { type: "agent.text", text: "A" },
      { type: "agent.text", text: "B" },
      { type: "agent.text", text: "C" },
    ]);

    const stalled = transport("stall-prompt");
    await open(stalled);
    const pending = stalled
      .prompt([{ type: "text", text: "wait" }], handler())
      .catch(() => undefined);
    await delay(10);
    await stalled.cancel();
    expect(() => stalled.steer([{ type: "text", text: "after-cancel" }])).toThrow(
      "No steerable ACP prompt is active",
    );
    await stalled.close();
    await pending;
  });
  it("routes updates to the session handler after parkActivePrompt() without triggering the parked handler", async () => {
    const value = transport("park-prompt");
    await open(value);
    expect(value.parkActivePrompt()).toBe(false);
    expect(value.hasParkedPrompt()).toBe(false);

    const promptEvents: AntigravityAcpEvent[] = [];
    const sessionEvents: AntigravityAcpEvent[] = [];
    const onResponse = vi.fn();
    value.setSessionEventHandler((event) => sessionEvents.push(event));

    const pending = value.prompt([{ type: "text", text: "wait" }], {
      ...handler(promptEvents),
      onResponse,
    });
    await vi.waitFor(() =>
      expect(promptEvents).toContainEqual({ type: "agent.text", text: "before-park" }),
    );

    expect(value.parkActivePrompt()).toBe(true);
    expect(value.hasParkedPrompt()).toBe(true);
    expect(value.parkActivePrompt()).toBe(false);

    const child = fixture.children.at(-1);
    child?.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "antigravity/idle-notify", params: {} }) + "\n",
    );
    await vi.waitFor(() =>
      expect(sessionEvents).toContainEqual({ type: "agent.text", text: "background note" }),
    );
    expect(promptEvents).toEqual([{ type: "agent.text", text: "before-park" }]);
    expect(onResponse).not.toHaveBeenCalled();

    await value.close();
    await expect(pending).rejects.toMatchObject({ kind: "unavailable" });
    expect(value.hasParkedPrompt()).toBe(false);
    expect(value.parkActivePrompt()).toBe(false);
  });
  it("allows a concurrent prompt to supersede a parked prompt without cross-turn leakage", async () => {
    const value = transport("park-replace");
    await open(value);

    const turn1Events: AntigravityAcpEvent[] = [];
    const turn2Events: AntigravityAcpEvent[] = [];
    const onResponse1 = vi.fn();
    const onResponse2 = vi.fn();

    const first = value.prompt([{ type: "text", text: "turn-1" }], {
      ...handler(turn1Events),
      onResponse: onResponse1,
    });
    await vi.waitFor(() => expect(turn1Events).toHaveLength(1));
    const firstChunk = turn1Events[0];
    expect(firstChunk).toEqual({
      type: "agent.text",
      text: expect.stringMatching(/^\d+:turn-1$/),
    });
    const firstWireId = (
      firstChunk as Extract<AntigravityAcpEvent, { type: "agent.text" }>
    ).text.split(":")[0];

    expect(value.parkActivePrompt()).toBe(true);
    expect(value.hasParkedPrompt()).toBe(true);

    const second = value.prompt([{ type: "text", text: "finish" }], {
      ...handler(turn2Events),
      onResponse: onResponse2,
    });
    const firstResult = await first;
    expect(firstResult).toMatchObject({ stopReason: "end_turn", usage: { totalTokens: 15 } });
    await vi.waitFor(() => expect(value.hasParkedPrompt()).toBe(false));
    expect(onResponse1).not.toHaveBeenCalled();

    const secondResult = await second;
    expect(secondResult).toMatchObject({ stopReason: "end_turn", usage: { totalTokens: 28 } });
    expect(onResponse2).toHaveBeenCalledTimes(1);
    expect(turn2Events).toHaveLength(1);
    const secondChunk = turn2Events[0] as Extract<AntigravityAcpEvent, { type: "agent.text" }>;
    expect(secondChunk.text).toMatch(/^\d+:finish$/);
    expect(secondChunk.text.split(":")[0]).not.toBe(firstWireId);
    expect(turn1Events).toEqual([firstChunk]);
  });
  it("tracks multiple consecutive parked prompts and clears hasParkedPrompt() once all settle", async () => {
    const value = transport("park-multi");
    await open(value);

    const turn1Events: AntigravityAcpEvent[] = [];
    const turn2Events: AntigravityAcpEvent[] = [];
    const turn3Events: AntigravityAcpEvent[] = [];
    const onResponse1 = vi.fn();
    const onResponse2 = vi.fn();
    const onResponse3 = vi.fn();

    const first = value.prompt([{ type: "text", text: "turn-1" }], {
      ...handler(turn1Events),
      onResponse: onResponse1,
    });
    await vi.waitFor(() => expect(turn1Events).toHaveLength(1));
    expect(value.parkActivePrompt()).toBe(true);
    expect(value.hasParkedPrompt()).toBe(true);

    const second = value.prompt([{ type: "text", text: "turn-2" }], {
      ...handler(turn2Events),
      onResponse: onResponse2,
    });
    await vi.waitFor(() => expect(turn2Events).toHaveLength(1));
    expect(value.parkActivePrompt()).toBe(true);
    expect(value.hasParkedPrompt()).toBe(true);

    const third = value.prompt([{ type: "text", text: "finish" }], {
      ...handler(turn3Events),
      onResponse: onResponse3,
    });
    const [r1, r2, r3] = await Promise.all([first, second, third]);
    expect(r1.stopReason).toBe("end_turn");
    expect(r2.stopReason).toBe("end_turn");
    expect(r3).toMatchObject({ stopReason: "end_turn", usage: { totalTokens: 30 } });
    expect(value.hasParkedPrompt()).toBe(false);
    expect(onResponse1).not.toHaveBeenCalled();
    expect(onResponse2).not.toHaveBeenCalled();
    expect(onResponse3).toHaveBeenCalledTimes(1);
    expect(turn3Events).toEqual([
      { type: "agent.text", text: expect.stringMatching(/^\d+:finish$/) },
    ]);
  });
  it("silently clears a parked prompt when it completes naturally without invoking onResponse", async () => {
    const onParkedPromptSettled = vi.fn();
    const value = transport("park-prompt", { onParkedPromptSettled });
    await open(value);

    const promptEvents: AntigravityAcpEvent[] = [];
    const onResponse = vi.fn();
    const pending = value.prompt([{ type: "text", text: "timer" }], {
      ...handler(promptEvents),
      onResponse,
    });
    await vi.waitFor(() =>
      expect(promptEvents).toContainEqual({ type: "agent.text", text: "before-park" }),
    );
    expect(value.parkActivePrompt()).toBe(true);
    expect(value.hasParkedPrompt()).toBe(true);

    const child = fixture.children.at(-1);
    child?.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "antigravity/finish-prompt", params: {} }) + "\n",
    );

    await expect(pending).resolves.toEqual({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(value.hasParkedPrompt()).toBe(false));
    expect(onResponse).not.toHaveBeenCalled();
    expect(onParkedPromptSettled).toHaveBeenCalledTimes(1);
  });
  it("routes post-park wake permission and elicitation callbacks to the session handler", async () => {
    const value = transport("park-prompt");
    await open(value);

    const promptEvents: AntigravityAcpEvent[] = [];
    const promptPermission = vi.fn<AntigravityActivePromptHandler["onPermission"]>(async () => ({
      outcome: { outcome: "cancelled" as const },
    }));
    const promptElicitation = vi.fn<AntigravityActivePromptHandler["onElicitation"]>(async () => ({
      action: "cancel" as const,
    }));
    const sessionPermission = vi.fn<AntigravityActivePromptHandler["onPermission"]>(async () => ({
      outcome: { outcome: "selected" as const, optionId: "allow" },
    }));
    const sessionElicitation = vi.fn<AntigravityActivePromptHandler["onElicitation"]>(async () => ({
      action: "accept" as const,
      content: { confirm: "yes" },
    }));
    value.setSessionInteractionHandler({
      onPermission: sessionPermission,
      onElicitation: sessionElicitation,
    });

    const pending = value.prompt([{ type: "text", text: "timer" }], {
      ...handler(promptEvents),
      onPermission: promptPermission,
      onElicitation: promptElicitation,
    });
    await vi.waitFor(() =>
      expect(promptEvents).toContainEqual({ type: "agent.text", text: "before-park" }),
    );
    expect(value.parkActivePrompt()).toBe(true);

    const child = fixture.children.at(-1);
    child?.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "antigravity/wake-interactions", params: {} }) +
        "\n",
    );

    await vi.waitFor(() => {
      expect(sessionPermission).toHaveBeenCalledOnce();
      expect(sessionElicitation).toHaveBeenCalledOnce();
    });
    expect(promptPermission).not.toHaveBeenCalled();
    expect(promptElicitation).not.toHaveBeenCalled();
    await vi.waitFor(async () =>
      expect(await replies(value)).toMatchObject({
        "wake-permission": { outcome: { outcome: "selected", optionId: "allow" } },
        "wake-question": { action: "accept", content: { confirm: "yes" } },
      }),
    );

    await value.close();
    await expect(pending).rejects.toMatchObject({ kind: "unavailable" });
  });
  it.each(["close", "closeSession", "fault"] as const)(
    "cleans parked prompts on %s without unhandled promise rejections or idle settle notification",
    async (ending) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        const onFault = vi.fn();
        const onParkedPromptSettled = vi.fn();
        const value = transport("park-prompt", { onFault, onParkedPromptSettled });
        await open(value);

        const promptEvents: AntigravityAcpEvent[] = [];
        const onResponse = vi.fn();
        // Deliberately leave the parked prompt promise without a caller-side .catch().
        void value.prompt([{ type: "text", text: "wait" }], {
          ...handler(promptEvents),
          onResponse,
        });
        await vi.waitFor(() =>
          expect(promptEvents).toContainEqual({ type: "agent.text", text: "before-park" }),
        );
        expect(value.parkActivePrompt()).toBe(true);
        expect(value.hasParkedPrompt()).toBe(true);

        if (ending === "close") {
          await value.close();
        } else if (ending === "closeSession") {
          await value.closeSession();
        } else {
          const child = fixture.children.at(-1);
          child?.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", method: "antigravity/crash", params: {} }) + "\n",
          );
          await vi.waitFor(() => expect(onFault).toHaveBeenCalledOnce());
        }

        expect(value.hasParkedPrompt()).toBe(false);
        expect(onResponse).not.toHaveBeenCalled();
        expect(onParkedPromptSettled).not.toHaveBeenCalled();
        await delay(30);
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    },
  );
  it("does not invoke onParkedPromptSettled when park-replace resolves the older prompt under an active prompt", async () => {
    const onParkedPromptSettled = vi.fn();
    const value = transport("park-replace", { onParkedPromptSettled });
    await open(value);

    const turn1Events: AntigravityAcpEvent[] = [];
    const turn2Events: AntigravityAcpEvent[] = [];
    const first = value.prompt([{ type: "text", text: "turn-1" }], handler(turn1Events));
    await vi.waitFor(() => expect(turn1Events).toHaveLength(1));
    expect(value.parkActivePrompt()).toBe(true);

    const second = value.prompt([{ type: "text", text: "finish" }], handler(turn2Events));
    await Promise.all([first, second]);
    expect(value.hasParkedPrompt()).toBe(false);
    expect(onParkedPromptSettled).not.toHaveBeenCalled();
  });
  it("binds wire IDs to their originating chain when parked synchronously before write flush", async () => {
    const value = transport("park-replace");
    await open(value);

    const turn1Events: AntigravityAcpEvent[] = [];
    const turn2Events: AntigravityAcpEvent[] = [];
    const onResponse1 = vi.fn();
    const onResponse2 = vi.fn();

    const first = value.prompt([{ type: "text", text: "turn-1" }], {
      ...handler(turn1Events),
      onResponse: onResponse1,
    });
    expect(value.parkActivePrompt()).toBe(true);
    const second = value.prompt([{ type: "text", text: "finish" }], {
      ...handler(turn2Events),
      onResponse: onResponse2,
    });

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toMatchObject({ stopReason: "end_turn", usage: { totalTokens: 15 } });
    expect(secondResult).toMatchObject({ stopReason: "end_turn", usage: { totalTokens: 28 } });
    expect(value.hasParkedPrompt()).toBe(false);
    expect(onResponse1).not.toHaveBeenCalled();
    expect(onResponse2).toHaveBeenCalledTimes(1);
    expect(turn1Events).toEqual([]);
    expect(turn2Events).toContainEqual({
      type: "agent.text",
      text: expect.stringMatching(/^\d+:finish$/),
    });
  });
});
