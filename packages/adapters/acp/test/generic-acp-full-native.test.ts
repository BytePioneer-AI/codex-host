import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GenericAcpAdapter, URL_ELICITATION_ACTIONS } from "@codexhost/adapter-acp";
import type { HarnessOutput, HarnessSession } from "@codexhost/harness-adapter";
import {
  hostTurnIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
  type HostTurnId,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, test, vi } from "vitest";

const FIXTURE_PATH = fileURLToPath(new URL("./fixtures/generic-acp-agent.mjs", import.meta.url));
const adapters: GenericAcpAdapter[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "generic-acp-full-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFullAdapter(options: {
  id: string;
  env?: Record<string, string>;
  logFile?: string;
  additionalDirectories?: readonly string[];
  enableClientFs?: boolean;
  enableClientTerminal?: boolean;
  liveOnly?: boolean;
  authMethodId?: string;
  openLocalUrl?: (url: string) => Promise<void>;
}): GenericAcpAdapter {
  const args = [FIXTURE_PATH, ...(options.logFile ? ["--log", options.logFile] : [])];
  const adapter = new GenericAcpAdapter({
    config: {
      id: options.id,
      name: `Full ${options.id}`,
      command: process.execPath,
      args,
      env: { AGENT_FULL_NATIVE: "1", ...(options.env ?? {}) },
      ...(options.authMethodId ? { authMethodId: options.authMethodId } : {}),
      ...(options.additionalDirectories !== undefined
        ? { additionalDirectories: options.additionalDirectories }
        : {}),
      ...(options.enableClientFs !== undefined ? { enableClientFs: options.enableClientFs } : {}),
      ...(options.enableClientTerminal !== undefined
        ? { enableClientTerminal: options.enableClientTerminal }
        : {}),
    },
    environment: process.env,
    ...(options.liveOnly !== undefined ? { liveOnly: options.liveOnly } : {}),
    ...(options.openLocalUrl ? { openLocalUrl: options.openLocalUrl } : {}),
  });
  adapters.push(adapter);
  return adapter;
}

function collectOutputs(session: HarnessSession) {
  const items: HarnessOutput[] = [];
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const wake of waiters.splice(0)) wake();
  };
  const done = (async () => {
    for await (const output of session.outputs) {
      items.push(output);
      notify();
    }
    notify();
  })();
  const waitFor = async <T>(
    predicate: (outputs: readonly HarnessOutput[]) => T | undefined,
    timeoutMs = 10_000,
  ): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const match = predicate(items);
      if (match !== undefined) return match;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for output; received ${items.length} outputs`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 100));
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
  return { items, done, waitFor };
}

async function runTurn(
  session: HarnessSession,
  out: ReturnType<typeof collectOutputs>,
  turnKey: string,
  input: Array<{ type: "text"; text: string }>,
): Promise<HostTurnId> {
  const turnId = hostTurnIdSchema.parse(turnKey);
  const res = await session.execute({ type: "turn.start", turnId, input });
  expect(res.ok).toBe(true);
  await out.waitFor((list) =>
    list.find(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId,
    ),
  );
  return turnId;
}

function agentMessageText(outputs: readonly HarnessOutput[], turnId: HostTurnId): string {
  return outputs
    .filter(
      (o): o is Extract<HarnessOutput, { kind: "event" }> =>
        o.kind === "event" &&
        o.event.type === "item.completed" &&
        o.event.turnId === turnId &&
        o.event.snapshot.item.type === "agentMessage",
    )
    .map((o) =>
      o.event.type === "item.completed" && o.event.snapshot.item.type === "agentMessage"
        ? o.event.snapshot.item.text
        : "",
    )
    .join("");
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  await Promise.allSettled(adapters.splice(0).map((adapter) => adapter.close()));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Generic ACP full native capabilities end-to-end", () => {
  test("advertises honest clientCapabilities, runs workspace-jailed client FS + additionalDirectories, and rejects escapes or disabled FS", async () => {
    const parent = makeTempDir();
    const workspace = path.join(parent, "workspace");
    const extraDir = path.join(parent, "extra");
    const outsideFile = path.join(parent, "outside.txt");
    mkdirSync(workspace);
    mkdirSync(extraDir);
    writeFileSync(outsideFile, "top-secret", "utf8");

    const adapter = createFullAdapter({
      id: "acp.client-fs",
      additionalDirectories: [extraDir],
    });
    const opened = await adapter.open({ kind: "create", cwd: workspace });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);

    // 1. Verify initialize clientCapabilities and additionalDirectories forwarding on session/new.
    const capTurn = await runTurn(session, out, "cap-1", [
      { type: "text", text: "inspect-capabilities" },
    ]);
    const capInfo = JSON.parse(agentMessageText(out.items, capTurn)) as {
      clientCapabilities: {
        fs?: { readTextFile?: boolean; writeTextFile?: boolean };
        terminal?: boolean;
        plan?: Record<string, unknown>;
        elicitation?: { form?: Record<string, unknown>; url?: Record<string, unknown> };
      };
      additionalDirectories: string[];
    };
    expect(capInfo.clientCapabilities).toMatchObject({
      fs: { readTextFile: true, writeTextFile: true },
      terminal: true,
      plan: {},
      elicitation: { form: {}, url: {} },
    });
    expect(capInfo.additionalDirectories).toEqual([path.resolve(extraDir)]);

    // 2. Agent writes & reads inside workspace (with line slicing) and gets rejected on outside file.
    const insideFile = path.join(workspace, "sub", "hello.txt");
    const fsTurn1 = await runTurn(session, out, "fs-1", [
      { type: "text", text: `client-fs-test:${insideFile}|${outsideFile}` },
    ]);
    const fsRes1 = JSON.parse(agentMessageText(out.items, fsTurn1)) as {
      readContent: string;
      escapeError: { code: number | null; message: string } | null;
    };
    expect(fsRes1.readContent).toBe("line-two");
    expect(readFileSync(insideFile, "utf8")).toBe("line-one\nline-two\nline-three\n");
    expect(fsRes1.escapeError).not.toBeNull();
    expect(fsRes1.escapeError?.code).toBe(-32602);

    // 3. Agent can also write & read inside authorized additionalDirectory.
    const extraFile = path.join(extraDir, "allowed.txt");
    const fsTurn2 = await runTurn(session, out, "fs-2", [
      { type: "text", text: `client-fs-test:${extraFile}|${outsideFile}` },
    ]);
    const fsRes2 = JSON.parse(agentMessageText(out.items, fsTurn2)) as {
      readContent: string;
      escapeError: { code: number | null; message: string } | null;
    };
    expect(fsRes2.readContent).toBe("line-two");
    expect(readFileSync(extraFile, "utf8")).toBe("line-one\nline-two\nline-three\n");
    expect(fsRes2.escapeError?.code).toBe(-32602);

    await session.close();
    await out.done;

    // 4. When enableClientFs is false, capability is false and fs/read_text_file returns -32601.
    const disabledAdapter = createFullAdapter({
      id: "acp.client-fs-off",
      enableClientFs: false,
      enableClientTerminal: false,
    });
    const disabledOpened = await disabledAdapter.open({ kind: "create", cwd: workspace });
    expect(disabledOpened.ok).toBe(true);
    if (!disabledOpened.ok) return;
    const disabledSession = disabledOpened.value;
    const disabledOut = collectOutputs(disabledSession);

    const disabledCapTurn = await runTurn(disabledSession, disabledOut, "cap-off", [
      { type: "text", text: "inspect-capabilities" },
    ]);
    const disabledCap = JSON.parse(agentMessageText(disabledOut.items, disabledCapTurn)) as {
      clientCapabilities: {
        fs?: { readTextFile?: boolean; writeTextFile?: boolean };
        terminal?: boolean;
      };
    };
    expect(disabledCap.clientCapabilities.fs).toEqual({
      readTextFile: false,
      writeTextFile: false,
    });
    expect(disabledCap.clientCapabilities.terminal).toBe(false);

    const disabledFsTurn = await runTurn(disabledSession, disabledOut, "fs-off", [
      { type: "text", text: `client-fs-disabled:${insideFile}` },
    ]);
    const disabledFsRes = JSON.parse(agentMessageText(disabledOut.items, disabledFsTurn)) as {
      err: { code: number | null; message: string } | null;
    };
    expect(disabledFsRes.err?.code).toBe(-32601);

    await disabledSession.close();
    await disabledOut.done;
  });

  test("runs client terminal create -> wait_for_exit -> output -> release and cleans up unreleased terminals on session.close()", async () => {
    const workspace = makeTempDir();
    const adapter = createFullAdapter({ id: "acp.client-term" });
    const opened = await adapter.open({ kind: "create", cwd: workspace });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);

    // 1. Standard terminal lifecycle.
    const termTurn = await runTurn(session, out, "term-1", [
      { type: "text", text: "client-terminal-test" },
    ]);
    const termRes = JSON.parse(agentMessageText(out.items, termTurn)) as {
      terminalId: string;
      exit: { exitCode: number | null; signal: string | null };
      output: { output: string; truncated: boolean; exitStatus?: { exitCode: number | null } };
      afterReleaseError: { code: number | null; message: string } | null;
    };
    expect(termRes.terminalId.length).toBeGreaterThan(0);
    expect(termRes.exit).toEqual({ exitCode: 7, signal: null });
    expect(termRes.output.output).toBe("term-hello-42");
    expect(termRes.output.truncated).toBe(false);
    expect(termRes.output.exitStatus?.exitCode).toBe(7);
    expect(termRes.afterReleaseError?.code).toBe(-32602);

    // 2. Spawn an unreleased long-running terminal and verify session.close() terminates it.
    const pidFile = path.join(workspace, "leaked-terminal.pid");
    const leakTurn = await runTurn(session, out, "term-leak", [
      { type: "text", text: `client-terminal-leak-test:${pidFile}` },
    ]);
    const leakRes = JSON.parse(agentMessageText(out.items, leakTurn)) as {
      terminalId: string;
      pidReady: boolean;
    };
    expect(leakRes.pidReady).toBe(true);
    const leakedPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
    expect(Number.isInteger(leakedPid) && leakedPid > 0).toBe(true);
    expect(isPidAlive(leakedPid)).toBe(true);

    await session.close();
    await out.done;

    // Wait briefly for OS process table cleanup after SIGTERM/SIGKILL.
    await vi.waitFor(
      () => {
        expect(isPidAlive(leakedPid)).toBe(false);
      },
      { timeout: 5_000 },
    );
  });

  test("handles URL elicitation accept (openLocalUrl), completeElicitation auto-completion, and rejects unsafe URLs", async () => {
    const workspace = makeTempDir();
    const openedUrls: string[] = [];
    const adapter = createFullAdapter({
      id: "acp.url-elic",
      openLocalUrl: async (url) => {
        openedUrls.push(url);
      },
    });
    const opened = await adapter.open({ kind: "create", cwd: workspace });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);

    // 1. User accepts URL elicitation -> openLocalUrl fires and agent receives { action: "accept" }.
    const acceptTurn = hostTurnIdSchema.parse("url-accept-1");
    expect(
      (
        await session.execute({
          type: "turn.start",
          turnId: acceptTurn,
          input: [{ type: "text", text: "url-elicitation-accept" }],
        })
      ).ok,
    ).toBe(true);
    const approval = await out.waitFor((list) =>
      list.find(
        (o): o is Extract<HarnessOutput, { kind: "interaction" }> =>
          o.kind === "interaction" &&
          o.interaction.type === "approval" &&
          o.interaction.turnId === acceptTurn,
      ),
    );
    expect(approval.interaction.title).toContain("auth.example.com");
    expect(
      (
        await session.execute({
          type: "interaction.respond",
          interactionId: approval.interaction.interactionId,
          response: { type: "approval", actionId: URL_ELICITATION_ACTIONS.accept },
        })
      ).ok,
    ).toBe(true);
    await out.waitFor((list) =>
      list.find(
        (o) =>
          o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === acceptTurn,
      ),
    );
    expect(openedUrls).toEqual(["https://auth.example.com/oauth/authorize?state=ok"]);
    expect(agentMessageText(out.items, acceptTurn)).toContain('"action":"accept"');

    // 2. Agent sends elicitation/complete notification -> card closes automatically and turn completes.
    const autoTurn = hostTurnIdSchema.parse("url-auto-1");
    expect(
      (
        await session.execute({
          type: "turn.start",
          turnId: autoTurn,
          input: [{ type: "text", text: "url-elicitation-auto-complete" }],
        })
      ).ok,
    ).toBe(true);
    const autoInteraction = await out.waitFor((list) =>
      list.find(
        (o): o is Extract<HarnessOutput, { kind: "interaction" }> =>
          o.kind === "interaction" &&
          o.interaction.type === "approval" &&
          o.interaction.turnId === autoTurn,
      ),
    );
    await out.waitFor((list) =>
      list.find(
        (o) =>
          o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === autoTurn,
      ),
    );
    expect(
      out.items.some(
        (o) =>
          o.kind === "event" &&
          o.event.type === "interaction.closed" &&
          o.event.interactionId === autoInteraction.interaction.interactionId,
      ),
    ).toBe(true);
    expect(agentMessageText(out.items, autoTurn)).toContain('"action":"accept"');

    // 3. Malicious javascript: URL is rejected at the client boundary with -32602 without calling openLocalUrl.
    const badTurn = await runTurn(session, out, "url-bad-1", [
      { type: "text", text: "url-elicitation-bad" },
    ]);
    expect(agentMessageText(out.items, badTurn)).toBe("url-bad:-32602");
    expect(openedUrls).toHaveLength(1);

    await session.close();
    await out.done;
  });

  test("supports audio and image multimodal blocks with strict promptCapabilities gating", async () => {
    const workspace = makeTempDir();
    const wavDataUri = "data:audio/wav;base64,UklGRg==";
    const pngDataUri = "data:image/png;base64,iVBORw0KGgo=";

    // 1. Agent without audio support rejects audio input cleanly.
    const noAudioAdapter = new GenericAcpAdapter({
      config: {
        id: "acp.no-audio",
        command: process.execPath,
        args: [FIXTURE_PATH],
        env: { AGENT_SUPPORTS_IMAGE: "1" },
      },
      environment: process.env,
    });
    adapters.push(noAudioAdapter);
    const noAudioOpened = await noAudioAdapter.open({ kind: "create", cwd: workspace });
    expect(noAudioOpened.ok).toBe(true);
    if (!noAudioOpened.ok) return;
    expect(
      await noAudioOpened.value.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("audio-rejected"),
        input: [{ type: "text", text: wavDataUri }],
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "unsupported" },
    });
    await noAudioOpened.value.close();

    // 2. Full native agent receives both image and audio blocks in order.
    const fullAdapter = createFullAdapter({ id: "acp.multimodal" });
    const fullOpened = await fullAdapter.open({ kind: "create", cwd: workspace });
    expect(fullOpened.ok).toBe(true);
    if (!fullOpened.ok) return;
    const session = fullOpened.value;
    const out = collectOutputs(session);

    const turnId = await runTurn(session, out, "mm-1", [
      { type: "text", text: "Listen and look" },
      { type: "text", text: pngDataUri },
      { type: "text", text: wavDataUri },
    ]);
    const echoed = JSON.parse(agentMessageText(out.items, turnId)) as {
      blocks: Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
    };
    expect(echoed.blocks).toEqual([
      { type: "text", text: "Listen and look" },
      { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
      { type: "audio", mimeType: "audio/wav", data: "UklGRg==" },
    ]);

    await session.close();
    await out.done;
  });

  test("integrates sessionImport, readSnapshot, auth status/logout, deleteNativeSession, and providers CRUD", async () => {
    const workspace = makeTempDir();
    const stateFile = path.join(workspace, "agent-state.json");
    const logFile = path.join(workspace, "agent.jsonl");
    writeFileSync(
      stateFile,
      JSON.stringify({
        loggedOut: false,
        sessions: [
          {
            sessionId: "sess-1",
            cwd: workspace,
            title: "First Native Thread",
            updatedAt: "2026-01-01T00:00:00.000Z",
            replayUpdates: [
              {
                sessionUpdate: "user_message_chunk",
                messageId: "u-1",
                content: { type: "text", text: "Hello history" },
              },
              {
                sessionUpdate: "agent_message_chunk",
                messageId: "a-1",
                content: { type: "text", text: "Hello back from replay" },
              },
            ],
          },
          {
            sessionId: "sess-2",
            cwd: workspace,
            title: "Second Thread",
            updatedAt: "2026-01-02T00:00:00.000Z",
            replayUpdates: [],
          },
          {
            sessionId: "sess-3",
            cwd: workspace,
            title: "Third Thread (page 2)",
            updatedAt: "2026-01-03T00:00:00.000Z",
            replayUpdates: [],
          },
        ],
        providers: [
          {
            providerId: "openai",
            supported: ["openai"],
            required: false,
            current: {
              apiType: "openai",
              baseUrl: "https://api.openai.com/v1",
            },
          },
        ],
      }),
      "utf8",
    );

    const liveOnlyDefault = createFullAdapter({
      id: "acp.native-liveonly",
      env: { AGENT_STATE_FILE: stateFile },
      logFile,
      authMethodId: "token-auth",
    });
    expect(liveOnlyDefault.sessionImport).toBeUndefined();

    const adapter = createFullAdapter({
      id: "acp.native-ops",
      env: { AGENT_STATE_FILE: stateFile },
      logFile,
      authMethodId: "token-auth",
      liveOnly: false,
    });

    // 1. sessionImport: paginated listCandidates + resolveCandidate.
    expect(adapter.sessionImport).toBeDefined();
    const listed = await adapter.sessionImport!.listCandidates();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value.map((c) => c.nativeSessionId)).toEqual(["sess-1", "sess-2", "sess-3"]);
    expect(listed.value[0]?.title).toBe("First Native Thread");

    const resolved = await adapter.sessionImport!.resolveCandidate!("sess-1");
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.value.nativeRef).toMatchObject({
        harnessId: "acp.native-ops",
        nativeSessionId: "sess-1",
      });
    }

    // 2. readSnapshot replays history via temporary loadSession connection.
    const snapshot = await adapter.readSnapshot({
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: "acp.native-ops",
        nativeSessionId: "sess-1",
        formatVersion: 1,
      }),
      cwd: workspace,
    });
    expect(snapshot.ok).toBe(true);
    if (snapshot.ok) {
      expect(snapshot.value.turns).toHaveLength(1);
      expect(snapshot.value.turns[0]?.input).toEqual([{ type: "text", text: "Hello history" }]);
      expect(snapshot.value.turns[0]?.items[0]?.item).toMatchObject({
        type: "agentMessage",
        text: "Hello back from replay",
      });
    }

    // Agent without loadSession returns unsupported for readSnapshot.
    const noLoadAdapter = new GenericAcpAdapter({
      config: {
        id: "acp.no-load",
        command: process.execPath,
        args: [FIXTURE_PATH, "--mode", "minimal"],
      },
      environment: process.env,
    });
    adapters.push(noLoadAdapter);
    expect(
      await noLoadAdapter.readSnapshot({
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "acp.no-load",
          nativeSessionId: "sess-1",
          formatVersion: 1,
        }),
        cwd: workspace,
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });

    // 3. auth: status (starts unauthenticated until authenticated), login, logout, and availability cache invalidation.
    const avail1 = await adapter.inspect({ cwd: workspace, purpose: "availability" });
    expect(avail1.status).toBe("ready");
    const initCountBeforeLogout = readFileSync(logFile, "utf8")
      .split("\n")
      .filter((line) => line.includes('"initialize"')).length;

    const preAuthStatus = await liveOnlyDefault.auth.handle({ action: "status" });
    expect(preAuthStatus.authenticated).toBe(false);

    // adapter already authenticated during readSnapshot, so status reflects authenticated=true.
    const syncedStatus = await adapter.auth.handle({ action: "status" });
    expect(syncedStatus.authenticated).toBe(true);
    expect(syncedStatus.accounts[0]?.removable).toBe(true);

    const afterLogout = await adapter.auth.handle({ action: "logout" });
    expect(afterLogout.authenticated).toBe(false);
    expect(JSON.parse(readFileSync(stateFile, "utf8")).loggedOut).toBe(true);

    // Availability cache was invalidated by onAuthChanged -> next inspect spawns a fresh probe.
    await adapter.inspect({ cwd: workspace, purpose: "availability" });
    const initCountAfterLogout = readFileSync(logFile, "utf8")
      .split("\n")
      .filter((line) => line.includes('"initialize"')).length;
    expect(initCountAfterLogout).toBeGreaterThan(initCountBeforeLogout + 2);

    // 4. deleteNativeSession deletes sess-3 and subsequent listCandidates reflects it.
    const deleted = await adapter.deleteNativeSession("sess-3", workspace);
    expect(deleted.ok).toBe(true);
    const listedAfterDelete = await adapter.sessionImport!.listCandidates();
    expect(listedAfterDelete.ok).toBe(true);
    if (listedAfterDelete.ok) {
      expect(listedAfterDelete.value.map((c) => c.nativeSessionId)).toEqual(["sess-1", "sess-2"]);
    }

    // 5. providers: list -> set -> list -> disable -> list (SDK ProviderInfo shape).
    const p1 = await adapter.listProviders(workspace);
    expect(p1.ok).toBe(true);
    if (p1.ok) {
      expect(p1.value.providers.map((p) => p.providerId)).toEqual(["openai"]);
    }

    const setRes = await adapter.setProvider(
      {
        providerId: "anthropic",
        apiType: "anthropic",
        baseUrl: "https://api.anthropic.com",
      },
      workspace,
    );
    expect(setRes.ok).toBe(true);

    const p2 = await adapter.listProviders(workspace);
    expect(p2.ok).toBe(true);
    if (p2.ok) {
      expect(p2.value.providers.map((p) => p.providerId)).toEqual(["openai", "anthropic"]);
    }

    const disableRes = await adapter.disableProvider({ providerId: "anthropic" }, workspace);
    expect(disableRes.ok).toBe(true);

    // 6. Configured or stale authMethodId no longer advertised by the agent is NOT sent to authenticate().
    const vanishedAuthLog = path.join(workspace, "vanished-auth.jsonl");
    const vanishedAuthAdapter = new GenericAcpAdapter({
      config: {
        id: "acp.vanished-auth",
        command: process.execPath,
        args: [FIXTURE_PATH, "--mode", "minimal", "--log", vanishedAuthLog],
        authMethodId: "removed-terminal-method",
      },
      environment: process.env,
    });
    adapters.push(vanishedAuthAdapter);
    const openedVanished = await vanishedAuthAdapter.open({ kind: "create", cwd: workspace });
    expect(openedVanished.ok).toBe(true);
    if (openedVanished.ok) {
      await openedVanished.value.close();
    }
    const vanishedLogContent = readFileSync(vanishedAuthLog, "utf8");
    expect(vanishedLogContent).toContain('"session/new"');
    expect(vanishedLogContent).not.toContain('"authenticate"');
    const p3 = await adapter.listProviders(workspace);
    expect(p3.ok).toBe(true);
    if (p3.ok) {
      expect(p3.value.providers.find((p) => p.providerId === "anthropic")).toMatchObject({
        current: null,
      });
    }
  });

  test("gates resume and fork behind liveOnly: false and stable Turn IDs while rejecting unsafe liveOnly: true or unstable replays", async () => {
    const workspace = makeTempDir();
    const stateFile = path.join(workspace, "resume-fork-state.json");
    writeFileSync(
      stateFile,
      JSON.stringify({
        sessions: [
          {
            sessionId: "stable-sess",
            cwd: workspace,
            title: "Stable Session",
            updatedAt: "2026-01-01T00:00:00.000Z",
            replayUpdates: [
              {
                sessionUpdate: "user_message_chunk",
                messageId: "u-stable-1",
                content: { type: "text", text: "Remember 42" },
              },
              {
                sessionUpdate: "agent_message_chunk",
                messageId: "a-stable-1",
                content: { type: "text", text: "Noted 42" },
              },
            ],
          },
          {
            sessionId: "unstable-sess",
            cwd: workspace,
            title: "Unstable Session",
            updatedAt: "2026-01-01T00:00:00.000Z",
            replayUpdates: [
              {
                sessionUpdate: "user_message_chunk",
                content: { type: "text", text: "No ID user message" },
              },
              {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "No ID assistant message" },
              },
            ],
          },
        ],
        providers: [],
      }),
      "utf8",
    );

    const stableRef = nativeSessionRefSchema.parse({
      harnessId: "acp.resume-test",
      nativeSessionId: "stable-sess",
      formatVersion: 1,
    });
    const unstableRef = nativeSessionRefSchema.parse({
      harnessId: "acp.resume-test",
      nativeSessionId: "unstable-sess",
      formatVersion: 1,
    });
    const checkpoint = nativeCheckpointRefSchema.parse({
      harnessId: "acp.resume-test",
      nativeSessionId: "stable-sess",
      checkpointId: "cp-1",
      formatVersion: 1,
    });

    // 1. Default liveOnly: true still safely rejects both resume and fork even when agent advertises them.
    const liveOnlyAdapter = createFullAdapter({
      id: "acp.resume-test",
      env: { AGENT_STATE_FILE: stateFile },
    });
    expect(
      await liveOnlyAdapter.open({ kind: "resume", cwd: workspace, nativeRef: stableRef }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(
      await liveOnlyAdapter.open({
        kind: "fork",
        cwd: workspace,
        sourceRef: stableRef,
        checkpoint,
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });

    // 2. Explicit liveOnly: false allows loadSession resume when replay has stable Turn IDs.
    const persistentAdapter = createFullAdapter({
      id: "acp.resume-test",
      env: { AGENT_STATE_FILE: stateFile },
      liveOnly: false,
    });

    // Unstable replay (missing native Turn IDs) is still rejected safely.
    expect(
      await persistentAdapter.open({ kind: "resume", cwd: workspace, nativeRef: unstableRef }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });

    // Stable replay opens and preserves historical turns in session.readSnapshot().
    const resumed = await persistentAdapter.open({
      kind: "resume",
      cwd: workspace,
      nativeRef: stableRef,
    });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    const resumedSession = resumed.value;
    const resumedOut = collectOutputs(resumedSession);
    const beforeTurnSnap = await resumedSession.readSnapshot();
    expect(beforeTurnSnap.ok).toBe(true);
    if (beforeTurnSnap.ok) {
      expect(beforeTurnSnap.value.turns).toHaveLength(1);
      expect(beforeTurnSnap.value.turns[0]?.nativeTurnRef.nativeTurnKey).toBe("m:a-stable-1");
    }
    const followUp = await runTurn(resumedSession, resumedOut, "resumed-turn-2", [
      { type: "text", text: "continuing" },
    ]);
    expect(agentMessageText(resumedOut.items, followUp)).toContain("echo[1]:continuing");
    const afterTurnSnap = await resumedSession.readSnapshot();
    expect(afterTurnSnap.ok && afterTurnSnap.value.turns).toHaveLength(2);
    await resumedSession.close();
    await resumedOut.done;

    // 3. Explicit liveOnly: false supports session/resume fallback when loadSession is false.
    const resumeOnlyAdapter = createFullAdapter({
      id: "acp.resume-test",
      env: { AGENT_STATE_FILE: stateFile, AGENT_RESUME_ONLY: "1" },
      liveOnly: false,
    });
    const resumedNoLoad = await resumeOnlyAdapter.open({
      kind: "resume",
      cwd: workspace,
      nativeRef: stableRef,
    });
    expect(resumedNoLoad.ok).toBe(true);
    if (resumedNoLoad.ok) {
      expect(resumedNoLoad.value.initialState.nativeRef?.nativeSessionId).toBe("stable-sess");
      await resumedNoLoad.value.close();
    }

    // 4. Explicit liveOnly: false supports fork and returns a distinct forked nativeSessionId.
    const forked = await persistentAdapter.open({
      kind: "fork",
      cwd: workspace,
      sourceRef: stableRef,
      checkpoint,
    });
    expect(forked.ok).toBe(true);
    if (!forked.ok) return;
    const forkedSession = forked.value;
    expect(forkedSession.initialState.nativeRef?.nativeSessionId).toMatch(/^stable-sess-fork-/u);
    expect(forkedSession.initialState.nativeRef?.nativeSessionId).not.toBe("stable-sess");
    const forkedOut = collectOutputs(forkedSession);
    const forkTurn = await runTurn(forkedSession, forkedOut, "fork-turn-1", [
      { type: "text", text: "hello fork" },
    ]);
    expect(agentMessageText(forkedOut.items, forkTurn)).toContain("echo[1]:hello fork");
    await forkedSession.close();
    await forkedOut.done;
  });
});
