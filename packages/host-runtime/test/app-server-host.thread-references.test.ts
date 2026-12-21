import { describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { THREAD_REFERENCE_CONTEXT_CAPABILITY_METHOD } from "@codexhost/shared-contracts";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { DELEGATION_SKILL_NAME, installDelegationSkills } from "../src/delegation-skill.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import { runDelegationCli } from "../src/delegation-cli.js";
import { boundDelegationToken } from "../src/bearer-token.js";
import { SharedThreadBridge } from "../src/shared-thread-bridge.js";
import type { SharedThreadPeer } from "../src/shared-thread-peer.js";
import type { JsonObject } from "@codexhost/protocol-core";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { encodeHarnessPluginRoute, harnessIdSchema } from "@codexhost/shared-contracts";
import {
  closeFixture,
  createFixture,
  JsonLineCollector,
  messageParams,
  readJsonLine,
  requestId,
  requiredMessageId,
  startPiThread,
  startExternalThread,
  startPiTurn,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

it.each([
  ["turn/start", "desktop"],
  ["turn/steer", "desktop"],
  ["turn/start", "client"],
  ["turn/steer", "client"],
] as const)(
  "uses original Host-qualified references through the CLI after %s from %s",
  async (method, origin) => {
    const remoteRead = vi.fn(async () => {
      throw new Error("Desktop forwarding unavailable");
    });
    const registry = new DelegationControlRegistry({ remoteRead });
    const pi = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const claude = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const f = createFixture({
      onDelegationApi: (api) => registry.register(api),
      externalAdapters: new Map([
        ["pi", pi],
        ["claude-code", claude],
      ]),
    });
    const server = await startDelegationControlServer({ token: "synthetic", api: registry });
    try {
      const targetThreadId = await startPiThread(f);
      const threadId = await startExternalThread(
        f,
        encodeHarnessPluginRoute({ harnessId: harnessIdSchema.parse("claude-code") }),
        10,
      );
      const session = claude.sessions[0];
      if (!session) throw new Error("Session missing");
      const expectedTurnId = method === "turn/steer" ? await startPiTurn(f, threadId) : undefined;
      const execute = vi.spyOn(session, "execute");
      const reference = `thread://${targetThreadId}?hostId=remote-ssh-discovered%3Amac`;
      const params = {
        threadId,
        ...(expectedTurnId ? { expectedTurnId } : {}),
        clientUserMessageId: "reference-message",
        codexhostSourceHostId: "remote-ssh-discovered:mac",
        input: [{ type: "text", text: reference }],
      };
      const clientReply = origin === "client" ? f.host.handleClientRequest(method, params) : null;
      if (!clientReply) writeRequest(f.desktopInput, { id: 100, method, params });
      if (expectedTurnId) {
        await vi.waitFor(() =>
          expect(execute).toHaveBeenCalledWith({ type: "turn.cancel", turnId: expectedTurnId }),
        );
        session.completeCancellation();
      }
      const response = (await (clientReply ??
        f.collector.waitFor((message) => requestId(message, 100)))) as JsonObject;
      expect(response).not.toHaveProperty("error");
      if (origin === "client") {
        const started = await f.collector.waitFor(
          (message) =>
            message.method === "turn/started" &&
            JSON.stringify(message).includes("reference-message"),
        );
        expect(started).toMatchObject({
          params: {
            turn: {
              items: [
                {
                  type: "userMessage",
                  clientId: "reference-message",
                  content: [{ text: reference }],
                },
              ],
            },
          },
        });
      }
      expect(execute).toHaveBeenCalledWith(
        expect.objectContaining({ type: "turn.start", input: [{ type: "text", text: reference }] }),
      );
      const run = async (args: string[], authenticatedThreadId = threadId) => {
        const output = new PassThrough();
        const diagnosticOutput = new PassThrough();
        const code = await runDelegationCli({
          arguments: ["thread", ...args, "--format", "compact"],
          environment: {
            CODEXHOST_RUNTIME_ENDPOINT: server.endpoint,
            CODEXHOST_RUNTIME_TOKEN: boundDelegationToken("synthetic", authenticatedThreadId),
            CODEXHOST_THREAD_ID: threadId,
          },
          output,
          diagnosticOutput,
        });
        return {
          code,
          result: JSON.parse(String((code === 0 ? output : diagnosticOutput).read())),
        };
      };
      const read = (ref: string) => run(["read", ref]);
      expect(await read(reference)).toMatchObject({
        code: 0,
        result: {
          harnessId: "pi",
          thread: reference,
        },
      });
      expect(remoteRead).not.toHaveBeenCalled();
      expect((await read(`thread://${targetThreadId}?hostId=other-host`)).code).toBe(1);
      expect(remoteRead).toHaveBeenCalledOnce();

      const send = (ref: string, authenticatedThreadId?: string) =>
        run(["send", ref, "--message", "from SSH caller"], authenticatedThreadId);
      const rejected = { code: 1, result: { error: { code: "INVALID_ARGUMENT" } } };
      expect(await send(reference.replace("%3Amac", "%3Aother"))).toMatchObject(rejected);
      expect(await send(reference, targetThreadId)).toMatchObject(rejected);
      expect(await send(reference)).toMatchObject({ code: 0, result: { harnessId: "pi" } });
      const delivered = await f.collector.waitFor(
        (message) =>
          message.method === "turn/started" && messageParams(message).threadId === targetThreadId,
      );
      expect(delivered).toMatchObject({
        params: {
          turn: { items: [{ type: "userMessage", content: [{ text: "from SSH caller" }] }] },
        },
      });

      // A rejected concurrent submission cannot replace the active Turn's context.
      writeRequest(f.desktopInput, {
        id: 101,
        method: "turn/start",
        params: {
          threadId,
          codexhostSourceHostId: "other-host",
          input: [{ type: "text", text: "rejected" }],
        },
      });
      expect(await f.collector.waitFor((message) => requestId(message, 101))).toHaveProperty(
        "error",
      );
      expect((await read(reference)).code).toBe(0);

      const result = response.result as JsonObject;
      const turnId = method === "turn/steer" ? result.turnId : (result.turn as JsonObject).id;
      session.succeedTurn();
      await f.collector.waitFor((message) => turnEvent(message, "turn/completed", String(turnId)));
      // A later context-free submission clears the previous Desktop's alias.
      await startPiTurn(f, threadId, 102);
      expect((await read(reference)).code).toBe(1);
      expect(await send(reference)).toMatchObject(rejected);
    } finally {
      await server.close();
      registry.close();
      await stopFixture(f);
    }
  },
);

it.each([
  ["external", "external"],
  ["external", "codex"],
  ["codex", "external"],
  ["codex", "codex"],
] as const)(
  "reads and sends with the original SSH reference from %s to %s",
  async (source, target) => {
    const registry = new DelegationControlRegistry();
    const f = createFixture({ onDelegationApi: (api) => registry.register(api) });
    f.adapter.supportsSteer = false;
    const server = await startDelegationControlServer({ token: "synthetic", api: registry });
    const incoming = new JsonLineCollector(f.official.stdin);
    const nativeStarts: JsonObject[] = [];
    const nativeTurns = new Map<string, string>();
    f.official.stdin.on("data", () => {
      for (const request of incoming.messages.splice(0)) {
        if (request.id === undefined) continue;
        const params = messageParams(request);
        let result: JsonObject = {};
        if (request.method === "thread/start") {
          result = { thread: { id: "native-child", cwd: params.cwd } };
        } else if (request.method === "thread/read" || request.method === "thread/resume") {
          const turnId = nativeTurns.get(String(params.threadId));
          result = {
            thread: {
              id: params.threadId,
              status: { type: turnId ? "active" : "idle" },
              turns: turnId ? [{ id: turnId, status: "inProgress", items: [] }] : [],
              cwd: f.mappingStoreDirectory,
            },
          };
        } else if (request.method === "turn/start") {
          nativeStarts.push(params);
          const turnId = `turn-${params.threadId}`;
          nativeTurns.set(String(params.threadId), turnId);
          result = { turn: { id: turnId, status: "inProgress" } };
        } else if (request.method === "turn/steer") {
          result = { turnId: params.expectedTurnId };
        }
        f.official.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
      }
    });

    try {
      const caller = source === "codex" ? "native-source" : await startPiThread(f);
      const receiver =
        target === "codex"
          ? "native-target"
          : await startExternalThread(f, "codexhost/pi-native", 2);
      const hostId = "remote-ssh-discovered:WSL-NL2SQL";
      const reference = `thread://${receiver}?hostId=${encodeURIComponent(hostId)}`;
      if (source === "codex") {
        writeRequest(f.desktopInput, {
          id: 99,
          method: THREAD_REFERENCE_CONTEXT_CAPABILITY_METHOD,
          params: {},
        });
        expect(await f.collector.waitFor((message) => requestId(message, 99))).toMatchObject({
          result: { threadReferenceContext: true },
        });
      }
      writeRequest(f.desktopInput, {
        id: 100,
        method: "turn/start",
        params: {
          threadId: caller,
          input: [{ type: "text", text: reference }],
          additionalContext: {
            codexhostSourceHostId: { kind: "application", value: hostId },
            existing: { kind: "application", value: "preserved" },
          },
        },
      });
      expect(await f.collector.waitFor((message) => requestId(message, 100))).not.toHaveProperty(
        "error",
      );
      if (source === "codex") {
        expect(nativeStarts[0]).toMatchObject({
          additionalContext: { existing: { value: "preserved" } },
        });
        expect(nativeStarts[0]?.additionalContext).not.toHaveProperty("codexhostSourceHostId");
      }
      async function cli(args: string[], from = caller, fromHarness = source) {
        const output = new PassThrough();
        const diagnosticOutput = new PassThrough();
        const exit = await runDelegationCli({
          arguments: [...args, "--format", "compact"],
          environment: {
            CODEXHOST_RUNTIME_ENDPOINT: server.endpoint,
            ...(fromHarness === "codex"
              ? { CODEXHOST_RUNTIME_TOKEN: "synthetic", CODEX_THREAD_ID: from }
              : {
                  CODEXHOST_RUNTIME_TOKEN: boundDelegationToken("synthetic", from),
                  CODEXHOST_THREAD_ID: from,
                }),
          },
          output,
          diagnosticOutput,
        });
        return { exit, body: JSON.parse(String((exit ? diagnosticOutput : output).read())) };
      }
      const harnessId = target === "codex" ? "codex" : "pi";
      expect(await cli(["thread", "read", reference])).toMatchObject({
        exit: 0,
        body: { harnessId, thread: reference },
      });
      if (source === "codex" && target === "codex") {
        expect(
          await cli(["thread", "send", caller, "--message", "local steer", "--steer", "true"]),
        ).toMatchObject({
          exit: 0,
          body: { harnessId: "codex" },
        });
      }
      expect(
        await cli(["thread", "send", reference, "--message", "same-Host message"]),
      ).toMatchObject({
        exit: 0,
        body: { harnessId },
      });
      if (target === "codex") {
        expect(nativeStarts.at(-1)).toMatchObject({
          threadId: receiver,
          input: [{ type: "text", text: "same-Host message" }],
        });
        expect(nativeStarts.at(-1)).not.toHaveProperty("codexhostSourceHostId");
        if (source === "codex") {
          const reply = `thread://${caller}?hostId=${encodeURIComponent(hostId)}`;
          expect(
            await cli(
              ["thread", "send", reply, "--message", "native reply", "--steer", "true"],
              receiver,
            ),
          ).toMatchObject({ exit: 0, body: { harnessId: "codex" } });
          expect(
            await cli(["delegate", "start", "--harness", "codex", "--task", "native child"]),
          ).toMatchObject({
            exit: 0,
            body: { thread: "codex://threads/native-child", harnessId: "codex" },
          });
          expect(nativeStarts.at(-1)).not.toHaveProperty("codexhostSourceHostId");
          expect(
            await cli(
              ["thread", "send", reply, "--message", "native child reply", "--steer", "true"],
              "native-child",
            ),
          ).toMatchObject({ exit: 0, body: { harnessId: "codex" } });
        }
      } else {
        const started = await f.collector.waitFor(
          (message) =>
            message.method === "turn/started" && messageParams(message).threadId === receiver,
        );
        expect(started).toMatchObject({
          params: { turn: { items: [{ content: [{ text: "same-Host message" }] }] } },
        });
        f.adapter.sessions.at(-1)?.completeCancellationOnRequest();
        expect(
          await cli(["thread", "send", reference, "--message", "replace Turn", "--steer", "true"]),
        ).toMatchObject({ exit: 0, body: { harnessId: "pi" } });
        const child = await cli([
          "delegate",
          "start",
          "--harness",
          "pi",
          "--task",
          "reply with a reference",
        ]);
        expect(child).toMatchObject({
          exit: 0,
          body: { harnessId: "pi", thread: expect.any(String) },
        });
        const childId = child.body.thread.replace("codex://threads/", "");
        const replyTarget = await startExternalThread(f, "codexhost/pi-native", 3);
        const reply = `thread://${replyTarget}?hostId=${encodeURIComponent(hostId)}`;
        expect(
          await cli(["thread", "send", reply, "--message", "delegated reply"], childId, "external"),
        ).toMatchObject({
          exit: 0,
          body: { harnessId: "pi" },
        });
        expect(await cli(["thread", "read", reply], receiver, "external")).toMatchObject({
          exit: 0,
          body: { harnessId: "pi", thread: reply },
        });
        if (source === "external") {
          const unverified = await registry.start({
            harnessId: "pi",
            task: "supplied source Host",
            parentThreadId: caller,
            sourceHostId: hostId,
          });
          expect(
            await cli(
              ["thread", "send", reply, "--message", "unverified reply"],
              unverified.threadId,
              "external",
            ),
          ).toMatchObject({
            exit: 1,
            body: { error: { code: "INVALID_ARGUMENT" } },
          });
        }
      }
      if (source === "codex") {
        nativeTurns.delete(caller);
        f.official.stdout.write(
          `${JSON.stringify({
            method: "turn/completed",
            params: { threadId: caller, turn: { id: `turn-${caller}`, status: "completed" } },
          })}\n`,
        );
        await f.collector.waitFor((message) =>
          turnEvent(message, "turn/completed", `turn-${caller}`),
        );
        expect(
          await cli(["thread", "send", reference, "--message", "expired caller"]),
        ).toMatchObject({
          exit: 1,
          body: { error: { code: "INVALID_ARGUMENT" } },
        });
      }
    } finally {
      await server.close();
      registry.close();
      await stopFixture(f);
    }
  },
);

describe("official Codex external thread reference skill attachment", () => {
  async function sendOfficialTurn(
    f: ReturnType<typeof createFixture>,
    id: number,
    method: "turn/start" | "turn/steer",
    params: JsonObject,
  ): Promise<JsonObject> {
    writeRequest(f.desktopInput, { id, method, params });
    const forwarded = await readJsonLine(f.official.stdin);
    writeRequest(f.official.stdout, {
      id: requiredMessageId(forwarded),
      result:
        method === "turn/steer"
          ? { turnId: params.expectedTurnId }
          : { turn: { id: `turn-${id}`, status: "inProgress" } },
    });
    expect(await f.collector.waitFor((message) => requestId(message, id))).not.toHaveProperty(
      "error",
    );
    return forwarded;
  }

  function expectedSkillItem(homeDirectory: string): JsonObject {
    return {
      type: "skill",
      name: DELEGATION_SKILL_NAME,
      path: path.join(homeDirectory, ".agents", "skills", DELEGATION_SKILL_NAME, "SKILL.md"),
    };
  }

  it.each(["turn/start", "turn/steer"] as const)(
    "attaches the delegation Skill without altering user text or mention items for local external thread:// refs on %s",
    async (method) => {
      const f = createFixture();
      try {
        await installDelegationSkills({ homeDirectory: f.mappingStoreDirectory });
        const externalThreadId = await startPiThread(f);
        const textItem: JsonObject = {
          type: "text",
          text: `Read [@Analysis](thread://${externalThreadId}) and summarize it.`,
        };
        const mentionItem: JsonObject = {
          type: "mention",
          name: "Analysis",
          path: `thread://${externalThreadId}`,
        };
        const forwarded = await sendOfficialTurn(f, 200, method, {
          threadId: "native-codex-thread",
          ...(method === "turn/steer" ? { expectedTurnId: "native-turn-1" } : {}),
          input: [textItem, mentionItem],
        });
        expect(messageParams(forwarded).input).toEqual([
          textItem,
          mentionItem,
          expectedSkillItem(f.mappingStoreDirectory),
        ]);
      } finally {
        await stopFixture(f);
      }
    },
  );

  it("attaches the delegation Skill for host-qualified SSH external thread:// refs and preserves original input", async () => {
    const f = createFixture();
    try {
      await installDelegationSkills({ homeDirectory: f.mappingStoreDirectory });
      const externalThreadId = await startPiThread(f);
      const sshHostId = "remote-ssh-discovered:ubuntu";
      const reference = `thread://${externalThreadId}?hostId=${encodeURIComponent(sshHostId)}`;
      const expectedSkill = expectedSkillItem(f.mappingStoreDirectory);

      // Matching codexhostSourceHostId on turn/start.
      const withContextText: JsonObject = {
        type: "text",
        text: `Inspect [@Remote External](${reference})`,
      };
      const withContext = await sendOfficialTurn(f, 210, "turn/start", {
        threadId: "native-ssh-thread",
        input: [withContextText],
        additionalContext: {
          codexhostSourceHostId: { kind: "application", value: sshHostId },
        },
      });
      expect(messageParams(withContext).input).toEqual([withContextText, expectedSkill]);

      // Mention item carrying SSH ?hostId on turn/steer inherits the active Turn's verified SSH host.
      const mentionItem: JsonObject = {
        type: "mention",
        name: "Remote External",
        path: reference,
      };
      const steerInheritedHost = await sendOfficialTurn(f, 211, "turn/steer", {
        threadId: "native-ssh-thread",
        expectedTurnId: "turn-210",
        input: [mentionItem],
      });
      expect(messageParams(steerInheritedHost).input).toEqual([mentionItem, expectedSkill]);

      // Context-free turn/start (no codexhostSourceHostId): unconfirmed remote SSH hostId must
      // never be matched against the local Mapping Store.
      const unconfirmedInput: JsonObject[] = [{ type: "text", text: reference }];
      const unconfirmed = await sendOfficialTurn(f, 212, "turn/start", {
        threadId: "native-other-thread",
        input: unconfirmedInput,
      });
      expect(messageParams(unconfirmed).input).toEqual(unconfirmedInput);

      // Mismatched codexhostSourceHostId: link points to a different host, so do not match local ID.
      const mismatchedInput: JsonObject[] = [{ type: "text", text: reference }];
      const mismatched = await sendOfficialTurn(f, 213, "turn/start", {
        threadId: "native-ssh-thread",
        input: mismatchedInput,
        additionalContext: {
          codexhostSourceHostId: { kind: "application", value: "remote-ssh-discovered:other" },
        },
      });
      expect(messageParams(mismatched).input).toEqual(mismatchedInput);

      // Host-qualified reference to a native Codex thread on the same SSH host: no Skill attached.
      const nativeSshInput: JsonObject[] = [
        {
          type: "text",
          text: `Read thread://native-remote-codex?hostId=${encodeURIComponent(sshHostId)}`,
        },
      ];
      const nativeSsh = await sendOfficialTurn(f, 214, "turn/start", {
        threadId: "native-ssh-thread",
        input: nativeSshInput,
        additionalContext: {
          codexhostSourceHostId: { kind: "application", value: sshHostId },
        },
      });
      expect(messageParams(nativeSsh).input).toEqual(nativeSshInput);
    } finally {
      await stopFixture(f);
    }
  });

  it.each(["turn/start", "turn/steer"] as const)(
    "does not attach the delegation Skill for pure native Codex thread:// refs on %s",
    async (method) => {
      const f = createFixture();
      try {
        await installDelegationSkills({ homeDirectory: f.mappingStoreDirectory });
        await startPiThread(f);
        const input: JsonObject[] = [
          {
            type: "text",
            text: "Compare thread://native-thread-1 and [@Local](thread://native-thread-2?hostId=local)",
          },
          {
            type: "mention",
            name: "Native",
            path: "thread://native-thread-1",
          },
        ];
        const forwarded = await sendOfficialTurn(f, 220, method, {
          threadId: "native-codex-thread",
          ...(method === "turn/steer" ? { expectedTurnId: "native-turn-1" } : {}),
          input,
        });
        expect(messageParams(forwarded).input).toEqual(input);
      } finally {
        await stopFixture(f);
      }
    },
  );

  it.each(["turn/start", "turn/steer"] as const)(
    "attaches the delegation Skill only for active local delegated Codex descendants of the calling thread on %s",
    async (method) => {
      const f = createFixture();
      try {
        await f.ready;
        await installDelegationSkills({ homeDirectory: f.mappingStoreDirectory });
        const delegatedCodexChildId = "delegated-codex-child-1";
        const delegatedCodexGrandChildId = "delegated-codex-grandchild-1";
        await f.mappingStore.createDelegation({
          delegationId: "del-codex-child-1",
          parentHostThreadId: "native-codex-thread",
          childHostThreadId: delegatedCodexChildId,
          sourceHarnessId: "codex",
          targetHarnessId: "codex",
          status: "running",
          taskDigest: "a".repeat(64),
        });
        await f.mappingStore.createDelegation({
          delegationId: "del-codex-grandchild-1",
          parentHostThreadId: delegatedCodexChildId,
          childHostThreadId: delegatedCodexGrandChildId,
          sourceHarnessId: "codex",
          targetHarnessId: "codex",
          status: "running",
          taskDigest: "b".repeat(64),
        });
        const childTextItem: JsonObject = {
          type: "text",
          text: `Follow up with [@Review Child](thread://${delegatedCodexChildId}?hostId=local).`,
        };
        const forwarded = await sendOfficialTurn(f, 225, method, {
          threadId: "native-codex-thread",
          ...(method === "turn/steer" ? { expectedTurnId: "native-turn-1" } : {}),
          input: [childTextItem],
        });
        expect(messageParams(forwarded).input).toEqual([
          childTextItem,
          expectedSkillItem(f.mappingStoreDirectory),
        ]);

        // Grandchild in the same parent's delegation subtree also attaches the Skill.
        const grandChildTextItem: JsonObject = {
          type: "text",
          text: `Check [@Grand Child](thread://${delegatedCodexGrandChildId}?hostId=local).`,
        };
        const forwardedGrand = await sendOfficialTurn(f, 226, method, {
          threadId: "native-codex-thread",
          ...(method === "turn/steer" ? { expectedTurnId: "native-turn-1" } : {}),
          input: [grandChildTextItem],
        });
        expect(messageParams(forwardedGrand).input).toEqual([
          grandChildTextItem,
          expectedSkillItem(f.mappingStoreDirectory),
        ]);

        // An unrelated native Codex thread referencing another thread's delegated child must NOT attach the Skill.
        const unrelatedForwarded = await sendOfficialTurn(f, 227, method, {
          threadId: "unrelated-codex-thread",
          ...(method === "turn/steer" ? { expectedTurnId: "native-turn-2" } : {}),
          input: [childTextItem],
        });
        expect(messageParams(unrelatedForwarded).input).toEqual([childTextItem]);

        // An SSH-qualified reference matching a local delegated ID must NOT consult local delegation records.
        const sshHostId = "remote-ssh-discovered:ubuntu";
        const sshTextItem: JsonObject = {
          type: "text",
          text: `Inspect thread://${delegatedCodexChildId}?hostId=${encodeURIComponent(sshHostId)}`,
        };
        const sshForwarded = await sendOfficialTurn(f, 228, method, {
          threadId: "native-codex-thread",
          ...(method === "turn/steer" ? { expectedTurnId: "native-turn-1" } : {}),
          input: [sshTextItem],
          additionalContext: {
            codexhostSourceHostId: { kind: "application", value: sshHostId },
          },
        });
        expect(messageParams(sshForwarded).input).toEqual([sshTextItem]);

        // Once detached to top level, the pure native Codex thread no longer auto-attaches the Skill.
        await f.mappingStore.detachDelegation("del-codex-child-1");
        const afterDetach = await sendOfficialTurn(f, 229, method, {
          threadId: "native-codex-thread",
          ...(method === "turn/steer" ? { expectedTurnId: "native-turn-1" } : {}),
          input: [childTextItem],
        });
        expect(messageParams(afterDetach).input).toEqual([childTextItem]);
      } finally {
        await stopFixture(f);
      }
    },
  );

  it("does not duplicate the delegation Skill when @agent mention or Skill item is already present", async () => {
    const f = createFixture();
    try {
      await installDelegationSkills({ homeDirectory: f.mappingStoreDirectory });
      const externalThreadId = await startPiThread(f);
      const expectedSkill = expectedSkillItem(f.mappingStoreDirectory);

      // Combined with @agent delegation mention chip: @agent rewrites as usual while preserving
      // the thread:// URL verbatim and attaching codexhost-delegation exactly once.
      const withAgent = await sendOfficialTurn(f, 230, "turn/start", {
        threadId: "native-codex-thread",
        input: [
          {
            type: "text",
            text: `[@Pi](subagent://codexhost.pi) review thread://${externalThreadId}`,
          },
        ],
      });
      const agentInput = messageParams(withAgent).input as JsonObject[];
      expect((agentInput[0] as { text?: string }).text).toContain(`thread://${externalThreadId}`);
      expect(
        agentInput.filter((item) => item.type === "skill" && item.name === DELEGATION_SKILL_NAME),
      ).toEqual([expectedSkill]);

      // Already carries the codexhost-delegation Skill input item.
      const existingSkill: JsonObject = {
        type: "skill",
        name: DELEGATION_SKILL_NAME,
        path: "/custom/skills/codexhost-delegation/SKILL.md",
      };
      const preAttachedInput: JsonObject[] = [
        { type: "text", text: `Read thread://${externalThreadId}` },
        existingSkill,
      ];
      const withExistingSkill = await sendOfficialTurn(f, 231, "turn/start", {
        threadId: "native-codex-thread",
        input: preAttachedInput,
      });
      expect(messageParams(withExistingSkill).input).toEqual(preAttachedInput);
    } finally {
      await stopFixture(f);
    }
  });

  it("attaches the delegation Skill for a cold external Thread persisted only in MappingStore", async () => {
    const first = createFixture();
    const storeDirectory = first.mappingStoreDirectory;
    let externalThreadId: string;
    try {
      await installDelegationSkills({ homeDirectory: storeDirectory });
      externalThreadId = await startPiThread(first);
    } finally {
      await closeFixture(first);
    }

    const restarted = createFixture({ mappingStoreDirectory: storeDirectory });
    try {
      await restarted.ready;
      const textItem: JsonObject = {
        type: "text",
        text: `Summarize thread://${externalThreadId}!`,
      };
      const forwarded = await sendOfficialTurn(restarted, 240, "turn/start", {
        threadId: "native-codex-thread",
        input: [textItem],
      });
      expect(messageParams(forwarded).input).toEqual([textItem, expectedSkillItem(storeDirectory)]);
    } finally {
      await closeFixture(restarted);
      rmSync(storeDirectory, { recursive: true, force: true });
    }
  });

  it("forwards official Turns unchanged when MappingStore ownership reads fail for a referenced Thread", async () => {
    const f = createFixture();
    try {
      await f.ready;
      await installDelegationSkills({ homeDirectory: f.mappingStoreDirectory });
      const originalGetThread = f.mappingStore.getThread.bind(f.mappingStore);
      const getThreadSpy = vi
        .spyOn(f.mappingStore, "getThread")
        .mockImplementation(async (threadId) => {
          if (threadId === "failing-ref-thread") {
            throw new Error("Synthetic referenced ownership read failure");
          }
          return originalGetThread(threadId);
        });
      const input: JsonObject[] = [{ type: "text", text: "Check thread://failing-ref-thread" }];
      const forwarded = await sendOfficialTurn(f, 250, "turn/start", {
        threadId: "native-codex-thread",
        input,
      });
      expect(getThreadSpy).toHaveBeenCalledWith("failing-ref-thread");
      expect(messageParams(forwarded).input).toEqual(input);
    } finally {
      await stopFixture(f);
    }
  });

  it("bounds optional shared ownership lookups so a hung shared peer never blocks official Turns", async () => {
    const closed = Promise.withResolvers<void>();
    let hungLookupCalled = false;
    const hungPeer: SharedThreadPeer = {
      request: (method, params) => {
        if (method === "codexhost/thread/ownership/list") {
          const threadIds = Array.isArray(params.threadIds) ? (params.threadIds as string[]) : [];
          if (threadIds.includes("native-thread-hung")) {
            hungLookupCalled = true;
            return new Promise<JsonObject>(() => undefined);
          }
          return Promise.resolve({
            result: {
              threads: threadIds.map((threadId) => ({ threadId, owner: "codex" })),
            },
          });
        }
        return Promise.resolve({ result: {} });
      },
      respond: async () => undefined,
      subscribe: () => () => undefined,
      closed: closed.promise,
      close: () => closed.resolve(),
    };
    const sharedThreads = new SharedThreadBridge({
      connect: async () => hungPeer,
      delegateCreates: false,
      diagnose: () => undefined,
    });
    const f = createFixture({ sharedThreads });
    try {
      await f.ready;
      await installDelegationSkills({ homeDirectory: f.mappingStoreDirectory });
      const input: JsonObject[] = [{ type: "text", text: "Check thread://native-thread-hung" }];
      const startedAt = Date.now();
      const forwarded = await sendOfficialTurn(f, 260, "turn/start", {
        threadId: "native-codex-thread",
        input,
      });
      expect(hungLookupCalled).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(1_500);
      expect(messageParams(forwarded).input).toEqual(input);
    } finally {
      await stopFixture(f);
    }
  });
});
