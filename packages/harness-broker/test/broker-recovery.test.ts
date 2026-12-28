import { mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net, { type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  HarnessOutputChannel,
  type HarnessOutput,
  type HarnessSession,
} from "@codexhost/harness-adapter";
import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import {
  harnessIdSchema,
  hostTurnIdSchema,
  harnessPermissionModeIdSchema,
  harnessPermissionModeCatalogSchema,
} from "@codexhost/shared-contracts";
import { BrokeredHarnessAdapter, startHarnessBrokerServer } from "../src/index.js";
import { consumeBrokerFrames } from "../src/framing.js";
import { harnessBrokerServerFrameSchema } from "../src/protocol.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "cx-recover-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const endpoint = (name: string) =>
    process.platform === "win32"
      ? `\\\\.\\pipe\\cx-${randomUUID()}`
      : path.join(root, name + ".sock");
  return {
    root,
    endpoint,
    descriptorPath: path.join(root, "broker.json"),
    socketPath: endpoint("broker"),
  };
}
const id = harnessIdSchema.parse("codebuddy");
describe("broker recovery ownership", () => {
  it("preserves the ownership error when closing a foreign Session rejects", async () => {
    const f = await fixture();
    const native = new FakeHarnessAdapter(id);
    const foreign = new FakeHarnessSession(harnessIdSchema.parse("foreign"));
    const close = vi.spyOn(foreign, "close").mockRejectedValueOnce(new Error("cleanup failed"));
    cleanup.push(() => foreign.close());
    vi.spyOn(native, "open").mockResolvedValueOnce({ ok: true, value: foreign });
    const server = await startHarnessBrokerServer({ ...f, adapter: native });
    cleanup.push(() => server.close());
    const client = new BrokeredHarnessAdapter({ harnessId: id, descriptorPath: f.descriptorPath });
    cleanup.push(() => client.close());

    await expect(client.open({ kind: "create", cwd: f.root })).resolves.toMatchObject({
      ok: false,
      error: { code: "protocolError", message: "Adapter opened a Session for another Harness" },
    });
    expect(close).toHaveBeenCalledOnce();
    expect((await client.open({ kind: "create", cwd: f.root })).ok).toBe(true);
  });
  it("does not invent a replacement native Session when create had not confirmed identity", async () => {
    const f = await fixture();
    let native = new FakeHarnessAdapter(id);
    const open = native.open.bind(native);
    vi.spyOn(native, "open").mockImplementation(async (input) => {
      const result = await open(input);
      if (result.ok) Object.defineProperty(result.value, "initialState", { value: {} });
      return result;
    });
    let server = await startHarnessBrokerServer({ ...f, adapter: native });
    cleanup.push(() => server.close());
    const client = new BrokeredHarnessAdapter({ harnessId: id, descriptorPath: f.descriptorPath });
    cleanup.push(() => client.close());
    const created = await client.open({ kind: "create", cwd: f.root });
    if (!created.ok) throw Error(created.error.message);
    await server.close();
    native = new FakeHarnessAdapter(id);
    const replacement = vi.spyOn(native, "open");
    server = await startHarnessBrokerServer({ ...f, adapter: native });
    const result = await created.value.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("after-unconfirmed"),
      input: [{ type: "text", text: "hello" }],
    });
    expect(result).toMatchObject({ ok: false, error: { retryable: false } });
    expect(replacement).not.toHaveBeenCalled();
  });
  it("ends existing output streams when the adapter closes after losing its connection", async () => {
    const f = await fixture(),
      native = new FakeHarnessAdapter(id);
    const server = await startHarnessBrokerServer({ ...f, adapter: native });
    cleanup.push(() => server.close());
    const client = new BrokeredHarnessAdapter({ harnessId: id, descriptorPath: f.descriptorPath });
    cleanup.push(() => client.close());
    const opened = await client.open({ kind: "create", cwd: f.root });
    if (!opened.ok) throw Error(opened.error.message);
    let ended = false;
    const drained = (async () => {
      for await (const output of opened.value.outputs) void output;
      ended = true;
    })();
    await server.close();
    await client.close();
    await vi.waitFor(() => expect(ended).toBe(true));
    await drained;
  });
  it("resumes the same live wrapper after broker restart with its confirmed native state", async () => {
    const f = await fixture();
    const modes = harnessPermissionModeCatalogSchema.parse({
      defaultModeId: "ask",
      modes: [
        { id: "ask", label: "Ask" },
        { id: "plan", label: "Plan" },
      ],
    });
    let native = new FakeHarnessAdapter(id, undefined, true, true, null, modes);
    let server = await startHarnessBrokerServer({ ...f, adapter: native });
    cleanup.push(() => server.close());
    const client = new BrokeredHarnessAdapter({
      harnessId: id,
      descriptorPath: f.descriptorPath,
      forwardDelegationEnvironment: true,
    });
    cleanup.push(() => client.close());
    const created = await client.open({
      kind: "create",
      cwd: f.root,
      additionalDirectories: [path.join(f.root, "extra")],
      environment: { CODEXHOST_THREAD_ID: "parent" },
    });
    if (!created.ok) throw Error(created.error.message);
    const session = created.value,
      ref = session.initialState.nativeRef;
    if (!ref) throw Error("Missing fixture identity");
    const model = native.catalog.models.at(-1)?.ref;
    if (!model) throw Error("Missing model");
    expect((await session.execute({ type: "model.select", model })).ok).toBe(true);
    expect(
      (
        await session.execute({
          type: "permissionMode.select",
          permissionModeId: harnessPermissionModeIdSchema.parse("plan"),
        })
      ).ok,
    ).toBe(true);
    await server.close();
    native = new FakeHarnessAdapter(id, undefined, true, true, null, modes);
    const open = vi.spyOn(native, "open").mockImplementation(async (input) => {
      const session = new FakeHarnessSession(
        id,
        native.catalog,
        "model" in input ? input.model : undefined,
        ref,
        { turns: [] },
        true,
        f.root,
        true,
        "thinkingOptionId" in input ? input.thinkingOptionId : undefined,
        null,
        modes,
        "permissionModeId" in input ? input.permissionModeId : undefined,
      );
      native.sessions.push(session);
      return { ok: true, value: session };
    });
    server = await startHarnessBrokerServer({ ...f, adapter: native });
    const snapshot = await session.readSnapshot();
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) throw Error(snapshot.error.message);
    expect(snapshot.value.state).toMatchObject({
      effectiveModel: model,
      effectivePermissionModeId: "plan",
    });
    const accepted = await session.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("after-restart"),
      input: [{ type: "text", text: "hello" }],
    });
    expect(accepted.ok).toBe(true);
    // Selection is restored via post-open commands when restoreSelection is negotiated.
    expect(open.mock.calls[0]?.[0]).toMatchObject({
      kind: "resume",
      nativeRef: ref,
      cwd: f.root,
      additionalDirectories: [path.join(f.root, "extra")],
      environment: { CODEXHOST_THREAD_ID: "parent" },
    });
  });
  it.each([true, false])(
    "retains each Session's scoped environment on same-connection reopen (forward=%s)",
    async (forwardDelegationEnvironment) => {
      const f = await fixture(),
        native = new FakeHarnessAdapter(id);
      const originalOpen = native.open.bind(native);
      const open = vi.spyOn(native, "open").mockImplementation(async (input) => {
        if (input.kind !== "resume") return originalOpen(input);
        const session = new FakeHarnessSession(id, native.catalog, undefined, input.nativeRef);
        native.sessions.push(session);
        return { ok: true, value: session };
      });
      const server = await startHarnessBrokerServer({ ...f, adapter: native });
      cleanup.push(() => server.close());
      const client = new BrokeredHarnessAdapter({
        harnessId: id,
        descriptorPath: f.descriptorPath,
        forwardDelegationEnvironment,
      });
      cleanup.push(() => client.close());
      const sessions: HarnessSession[] = [];
      const environments = ["first-parent", "second-parent"].map((threadId) => ({
        CODEXHOST_THREAD_ID: threadId,
        CODEXHOST_CLI_PATH: path.join(f.root, "codexhost"),
        CODEXHOST_CLI_NODE_PATH: path.join(f.root, "node"),
        CODEXHOST_RUNTIME_ENDPOINT: "synthetic-runtime",
        CODEXHOST_RUNTIME_TOKEN: "synthetic-token",
      }));
      for (const environment of environments) {
        const created = await client.open({
          kind: "create",
          cwd: f.root,
          environment: { ...environment, HOME: "must-not-forward", PATH: "must-not-forward" },
        });
        if (!created.ok) throw Error(created.error.message);
        sessions.push(created.value);
      }
      const originals = [...native.sessions];
      for (const [index, session] of sessions.entries()) {
        const original = originals[index];
        if (!original) throw Error("Missing native Session");
        const iterator = session.outputs[Symbol.asyncIterator]();
        original.fault({ code: "processExited", message: "Synthetic CLI exit", retryable: false });
        expect(await iterator.next()).toMatchObject({
          value: { event: { type: "session.faulted" } },
        });
        expect(
          await session.execute({
            type: "turn.start",
            turnId: hostTurnIdSchema.parse(`after-fault-${index}`),
            input: [{ type: "text", text: "continue" }],
          }),
        ).toMatchObject({ ok: true });
        const resumedInput = open.mock.calls[index + sessions.length]?.[0];
        expect(resumedInput).toEqual({
          kind: "resume",
          cwd: f.root,
          nativeRef: session.initialState.nativeRef,
          ...(forwardDelegationEnvironment ? { environment: environments[index] } : {}),
        });
      }
    },
  );
  it("rejects a foreign Harness identity first supplied after create and releases its provisional writer", async () => {
    const f = await fixture(),
      native = new FakeHarnessAdapter(id),
      channel = new HarnessOutputChannel<HarnessOutput>();
    const closed = vi.fn(async () => channel.end());
    const normal = await native.open({ kind: "create", cwd: f.root });
    if (!normal.ok) throw Error(normal.error.message);
    const delayed: HarnessSession = {
      ...normal.value,
      harnessId: id,
      capabilities: normal.value.capabilities,
      initialState: {},
      initialUsage: null,
      outputs: channel.outputs,
      execute: normal.value.execute.bind(normal.value),
      readSnapshot: normal.value.readSnapshot.bind(normal.value),
      close: closed,
    };
    vi.spyOn(native, "open").mockResolvedValueOnce({ ok: true, value: delayed });
    const server = await startHarnessBrokerServer({ ...f, adapter: native });
    cleanup.push(() => server.close());
    const client = new BrokeredHarnessAdapter({ harnessId: id, descriptorPath: f.descriptorPath });
    cleanup.push(() => client.close());
    const opened = await client.open({ kind: "create", cwd: f.root });
    if (!opened.ok) throw Error(opened.error.message);
    const iterator = opened.value.outputs[Symbol.asyncIterator]();
    channel.emit({
      kind: "event",
      event: {
        type: "session.state.changed",
        state: {
          nativeRef: {
            harnessId: harnessIdSchema.parse("foreign"),
            nativeSessionId: "other",
            formatVersion: 1,
          },
        },
      },
    });
    expect(await iterator.next()).toMatchObject({
      value: { event: { type: "session.faulted", error: { code: "protocolError" } } },
    });
    await vi.waitFor(() => expect(closed).toHaveBeenCalled());
    expect((await client.open({ kind: "create", cwd: f.root })).ok).toBe(true);
  });
  it.each(["after-open", "during-open"])(
    "destroys invalid response connections (%s) without transferring their Session metadata",
    async (scenario) => {
      const f = await fixture(),
        native = new FakeHarnessAdapter(id);
      const server = await startHarnessBrokerServer({ ...f, adapter: native });
      cleanup.push(() => server.close());
      let corrupt = scenario === "during-open",
        connections = 0;
      const sockets = new Set<Socket>();
      const proxy = net.createServer((down) => {
        connections++;
        sockets.add(down);
        const up = net.createConnection(f.socketPath);
        sockets.add(up);
        down.on("close", () => up.destroy());
        up.on("close", () => down.destroy());
        down.on("error", () => up.destroy());
        up.on("error", () => down.destroy());
        down.pipe(up);
        consumeBrokerFrames(
          up,
          (raw) => {
            const frame = harnessBrokerServerFrameSchema.parse(raw);
            const response = frame.kind === "response" && frame.sequence > 1;
            if (corrupt && response) {
              corrupt = false;
              down.write(
                JSON.stringify(frame) +
                  "\n" +
                  JSON.stringify({ ...frame, sequence: frame.sequence + 2 }) +
                  "\n",
              );
            } else down.write(JSON.stringify(frame) + "\n");
          },
          () => down.destroy(),
        );
      });
      const socketPath = f.endpoint("proxy");
      await new Promise<void>((resolve, reject) => {
        proxy.once("error", reject);
        proxy.listen(socketPath, resolve);
      });
      if (process.platform !== "win32") await chmod(socketPath, 0o600);
      cleanup.push(async () => {
        for (const s of sockets) s.destroy();
        await new Promise<void>((r) => proxy.close(() => r()));
      });
      const descriptorPath = path.join(f.root, "proxy.json");
      await writeFile(descriptorPath, JSON.stringify({ ...server.descriptor, socketPath }), {
        mode: 0o600,
      });
      const client = new BrokeredHarnessAdapter({ harnessId: id, descriptorPath });
      cleanup.push(() => client.close());
      const opened = await client.open({ kind: "create", cwd: f.root });
      if (scenario === "during-open") {
        expect(opened.ok).toBe(false);
        expect(connections).toBe(1);
      } else {
        if (!opened.ok) throw Error(opened.error.message);
        const first = native.sessions[0];
        if (!first) throw Error("Missing native Session");
        const closed = vi.spyOn(first, "close");
        corrupt = true;
        await client.inspect();
        await vi.waitFor(() => expect(closed).toHaveBeenCalled(), { timeout: 1500 });
      }
    },
  );

  it.each([false, true])(
    "negotiates restoreSelection on reconnect via hello capability (supportsRestoreSelection=%s)",
    async (supportsRestoreSelection) => {
      const f = await fixture();
      let native = new FakeHarnessAdapter(id);
      let server = await startHarnessBrokerServer({ ...f, adapter: native });
      cleanup.push(() => server.close());

      const proxySocketPath = f.endpoint("negotiate-proxy");
      const proxyDescriptorPath = path.join(f.root, "negotiate-proxy.json");
      const observedResumeParams: Array<Record<string, unknown>> = [];
      let activeUpSocket: Socket | undefined;
      const sockets = new Set<Socket>();
      const proxy = net.createServer((down) => {
        const up = net.createConnection(server.descriptor.socketPath);
        activeUpSocket = up;
        sockets.add(down);
        sockets.add(up);
        down.on("close", () => up.destroy());
        up.on("close", () => down.destroy());
        down.on("error", () => up.destroy());
        up.on("error", () => down.destroy());
        consumeBrokerFrames(
          down,
          (raw) => {
            const frame = raw as {
              method?: string;
              id?: string;
              generation?: string;
              sequence?: number;
              params?: Record<string, unknown>;
            };
            if (frame.method === "adapter.open" && frame.params?.kind === "resume") {
              observedResumeParams.push(frame.params);
              if (!supportsRestoreSelection && "restoreSelection" in frame.params) {
                down.write(
                  `${JSON.stringify({
                    version: 1,
                    generation: frame.generation,
                    sequence: frame.sequence,
                    kind: "response",
                    id: frame.id,
                    ok: false,
                    error: {
                      code: "protocolError",
                      message: "Unrecognized key(s) in object: 'restoreSelection'",
                      retryable: false,
                    },
                  })}\n`,
                );
                return;
              }
            }
            up.write(`${JSON.stringify(raw)}\n`);
          },
          () => down.destroy(),
        );
        consumeBrokerFrames(
          up,
          (raw) => {
            const frame = harnessBrokerServerFrameSchema.parse(raw);
            if (
              !supportsRestoreSelection &&
              frame.kind === "response" &&
              frame.sequence === 1 &&
              frame.ok
            ) {
              down.write(`${JSON.stringify({ ...frame, value: { ready: true } })}\n`);
              return;
            }
            down.write(`${JSON.stringify(frame)}\n`);
          },
          () => down.destroy(),
        );
      });
      await new Promise<void>((resolve, reject) => {
        proxy.once("error", reject);
        proxy.listen(proxySocketPath, resolve);
      });
      if (process.platform !== "win32") await chmod(proxySocketPath, 0o600);
      cleanup.push(async () => {
        for (const s of sockets) s.destroy();
        await new Promise<void>((r) => proxy.close(() => r()));
      });
      const writeProxyDescriptor = () =>
        writeFile(
          proxyDescriptorPath,
          JSON.stringify({ ...server.descriptor, socketPath: proxySocketPath }),
          { mode: 0o600 },
        );
      await writeProxyDescriptor();

      const client = new BrokeredHarnessAdapter({
        harnessId: id,
        descriptorPath: proxyDescriptorPath,
      });
      cleanup.push(() => client.close());
      const created = await client.open({ kind: "create", cwd: f.root });
      if (!created.ok) throw Error(created.error.message);
      const ref = created.value.initialState.nativeRef;
      if (!ref) throw Error("Missing nativeRef");

      // Simulate broker restart behind the proxy.
      activeUpSocket?.destroy();
      await server.close();
      native = new FakeHarnessAdapter(id);
      vi.spyOn(native, "open").mockImplementation(async (input) => {
        const session = new FakeHarnessSession(
          id,
          native.catalog,
          "model" in input ? input.model : undefined,
          ref,
        );
        native.sessions.push(session);
        return { ok: true, value: session };
      });
      server = await startHarnessBrokerServer({ ...f, adapter: native });
      await writeProxyDescriptor();

      expect((await created.value.readSnapshot()).ok).toBe(true);
      expect(observedResumeParams).toHaveLength(1);
      if (supportsRestoreSelection) {
        expect(observedResumeParams[0]).toMatchObject({ kind: "resume", restoreSelection: true });
      } else {
        expect(observedResumeParams[0]).toMatchObject({ kind: "resume" });
        expect("restoreSelection" in observedResumeParams[0]!).toBe(false);
      }
    },
  );

  it.each([false, true])(
    "negotiates create prewarm via hello capability (supportsCreatePrewarm=%s)",
    async (supportsCreatePrewarm) => {
      const f = await fixture();
      const native = new FakeHarnessAdapter(id);
      const open = vi.spyOn(native, "open");
      const server = await startHarnessBrokerServer({ ...f, adapter: native });
      cleanup.push(() => server.close());

      const proxySocketPath = f.endpoint("prewarm-proxy");
      const proxyDescriptorPath = path.join(f.root, "prewarm-proxy.json");
      const observedCreateParams: Array<Record<string, unknown>> = [];
      const sockets = new Set<Socket>();
      const proxy = net.createServer((down) => {
        const up = net.createConnection(server.descriptor.socketPath);
        sockets.add(down);
        sockets.add(up);
        down.on("close", () => up.destroy());
        up.on("close", () => down.destroy());
        down.on("error", () => up.destroy());
        up.on("error", () => down.destroy());
        consumeBrokerFrames(
          down,
          (raw) => {
            const frame = raw as {
              method?: string;
              id?: string;
              generation?: string;
              sequence?: number;
              params?: Record<string, unknown>;
            };
            if (frame.method === "adapter.open" && frame.params?.kind === "create") {
              observedCreateParams.push(frame.params);
              if (!supportsCreatePrewarm && "prewarm" in frame.params) {
                down.write(
                  `${JSON.stringify({
                    version: 1,
                    generation: frame.generation,
                    sequence: frame.sequence,
                    kind: "response",
                    id: frame.id,
                    ok: false,
                    error: {
                      code: "protocolError",
                      message: "Unrecognized key(s) in object: 'prewarm'",
                      retryable: false,
                    },
                  })}\n`,
                );
                return;
              }
            }
            up.write(`${JSON.stringify(raw)}\n`);
          },
          () => down.destroy(),
        );
        consumeBrokerFrames(
          up,
          (raw) => {
            const frame = harnessBrokerServerFrameSchema.parse(raw);
            if (
              !supportsCreatePrewarm &&
              frame.kind === "response" &&
              frame.sequence === 1 &&
              frame.ok
            ) {
              down.write(
                `${JSON.stringify({
                  ...frame,
                  value: { ready: true, supportsRestoreSelection: true },
                })}\n`,
              );
              return;
            }
            down.write(`${JSON.stringify(frame)}\n`);
          },
          () => down.destroy(),
        );
      });
      await new Promise<void>((resolve, reject) => {
        proxy.once("error", reject);
        proxy.listen(proxySocketPath, resolve);
      });
      if (process.platform !== "win32") await chmod(proxySocketPath, 0o600);
      cleanup.push(async () => {
        for (const s of sockets) s.destroy();
        await new Promise<void>((r) => proxy.close(() => r()));
      });
      await writeFile(
        proxyDescriptorPath,
        JSON.stringify({ ...server.descriptor, socketPath: proxySocketPath }),
        { mode: 0o600 },
      );

      const client = new BrokeredHarnessAdapter({
        harnessId: id,
        descriptorPath: proxyDescriptorPath,
      });
      cleanup.push(() => client.close());
      const opened = await client.open({ kind: "create", cwd: f.root, prewarm: true });
      expect(opened.ok).toBe(true);
      expect(observedCreateParams).toHaveLength(1);
      if (supportsCreatePrewarm) {
        expect(observedCreateParams[0]).toMatchObject({ kind: "create", prewarm: true });
        expect(open).toHaveBeenCalledWith(
          expect.objectContaining({ kind: "create", prewarm: true }),
        );
      } else {
        expect(observedCreateParams[0]).toMatchObject({ kind: "create" });
        expect("prewarm" in observedCreateParams[0]!).toBe(false);
      }
    },
  );

  it("preserves sibling active Sessions when broker rejects an invalid adapter.open RPC", async () => {
    const f = await fixture();
    const native = new FakeHarnessAdapter(id);
    const server = await startHarnessBrokerServer({ ...f, adapter: native });
    cleanup.push(() => server.close());
    const client = new BrokeredHarnessAdapter({ harnessId: id, descriptorPath: f.descriptorPath });
    cleanup.push(() => client.close());

    const active = await client.open({ kind: "create", cwd: f.root });
    if (!active.ok) throw Error(active.error.message);
    const nativeActive = native.sessions[0];
    if (!nativeActive) throw Error("Missing native active Session");
    const nativeClose = vi.spyOn(nativeActive, "close");

    // Simulate a schema-rejected adapter.open request on the same shared connection.
    const rejected = await client.open({
      kind: "create",
      cwd: f.root,
      unexpectedField: true,
    } as Parameters<BrokeredHarnessAdapter["open"]>[0]);
    expect(rejected).toMatchObject({
      ok: false,
      error: { code: "protocolError", retryable: false },
    });
    expect(nativeClose).not.toHaveBeenCalled();

    // The sibling active Session must remain healthy on the same broker connection.
    await expect(
      active.value.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("sibling-after-rejected-open"),
        input: [{ type: "text", text: "still alive" }],
      }),
    ).resolves.toMatchObject({ ok: true });
    nativeActive.succeedTurn();
  });
  it.each([false, true])(
    "negotiates additionalDirectories via hello capability on open and reconnect (supportsAdditionalDirectories=%s)",
    async (supportsAdditionalDirectories) => {
      const f = await fixture();
      let native = new FakeHarnessAdapter(id);
      let server = await startHarnessBrokerServer({ ...f, adapter: native });
      cleanup.push(() => server.close());

      const proxySocketPath = f.endpoint("negotiate-dirs-proxy");
      const proxyDescriptorPath = path.join(f.root, "negotiate-dirs-proxy.json");
      const observedOpenParams: Array<Record<string, unknown>> = [];
      let activeUpSocket: Socket | undefined;
      const sockets = new Set<Socket>();
      const proxy = net.createServer((down) => {
        const up = net.createConnection(server.descriptor.socketPath);
        activeUpSocket = up;
        sockets.add(down);
        sockets.add(up);
        down.on("close", () => up.destroy());
        up.on("close", () => down.destroy());
        down.on("error", () => up.destroy());
        up.on("error", () => down.destroy());
        consumeBrokerFrames(
          down,
          (raw) => {
            const frame = raw as {
              method?: string;
              id?: string;
              generation?: string;
              sequence?: number;
              params?: Record<string, unknown>;
            };
            if (frame.method === "adapter.open" && frame.params) {
              observedOpenParams.push(frame.params);
              if (!supportsAdditionalDirectories && "additionalDirectories" in frame.params) {
                down.write(
                  `${JSON.stringify({
                    version: 1,
                    generation: frame.generation,
                    sequence: frame.sequence,
                    kind: "response",
                    id: frame.id,
                    ok: false,
                    error: {
                      code: "protocolError",
                      message: "Unrecognized key(s) in object: 'additionalDirectories'",
                      retryable: false,
                    },
                  })}\n`,
                );
                return;
              }
            }
            up.write(`${JSON.stringify(raw)}\n`);
          },
          () => down.destroy(),
        );
        consumeBrokerFrames(
          up,
          (raw) => {
            const frame = harnessBrokerServerFrameSchema.parse(raw);
            if (
              !supportsAdditionalDirectories &&
              frame.kind === "response" &&
              frame.sequence === 1 &&
              frame.ok
            ) {
              down.write(
                `${JSON.stringify({ ...frame, value: { ready: true, supportsRestoreSelection: true } })}\n`,
              );
              return;
            }
            down.write(`${JSON.stringify(frame)}\n`);
          },
          () => down.destroy(),
        );
      });
      await new Promise<void>((resolve, reject) => {
        proxy.once("error", reject);
        proxy.listen(proxySocketPath, resolve);
      });
      if (process.platform !== "win32") await chmod(proxySocketPath, 0o600);
      cleanup.push(async () => {
        for (const s of sockets) s.destroy();
        await new Promise<void>((r) => proxy.close(() => r()));
      });
      const writeProxyDescriptor = () =>
        writeFile(
          proxyDescriptorPath,
          JSON.stringify({ ...server.descriptor, socketPath: proxySocketPath }),
          { mode: 0o600 },
        );
      await writeProxyDescriptor();

      const client = new BrokeredHarnessAdapter({
        harnessId: id,
        descriptorPath: proxyDescriptorPath,
        supportsAdditionalDirectories: true,
      });
      cleanup.push(() => client.close());
      const extraDir = path.join(f.root, "extra");
      const created = await client.open({
        kind: "create",
        cwd: f.root,
        additionalDirectories: [extraDir],
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const ref = created.value.initialState.nativeRef;
      if (!ref) throw Error("Missing nativeRef");

      activeUpSocket?.destroy();
      await server.close();
      native = new FakeHarnessAdapter(id);
      vi.spyOn(native, "open").mockImplementation(async (input) => {
        const session = new FakeHarnessSession(
          id,
          native.catalog,
          "model" in input ? input.model : undefined,
          ref,
        );
        native.sessions.push(session);
        return { ok: true, value: session };
      });
      server = await startHarnessBrokerServer({ ...f, adapter: native });
      await writeProxyDescriptor();

      expect((await created.value.readSnapshot()).ok).toBe(true);
      expect(observedOpenParams).toHaveLength(2);
      for (const params of observedOpenParams) {
        if (supportsAdditionalDirectories) {
          expect(params.additionalDirectories).toEqual([extraDir]);
        } else {
          expect("additionalDirectories" in params).toBe(false);
        }
      }
    },
  );
});
