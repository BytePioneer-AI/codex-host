import { expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { THREAD_REFERENCE_CONTEXT_CAPABILITY_METHOD } from "@codexhost/shared-contracts";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import { runDelegationCli } from "../src/delegation-cli.js";
import { boundDelegationToken } from "../src/bearer-token.js";
import type { JsonObject } from "@codexhost/protocol-core";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { encodeHarnessPluginRoute, harnessIdSchema } from "@codexhost/shared-contracts";
import {
  createFixture,
  JsonLineCollector,
  messageParams,
  requestId,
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
