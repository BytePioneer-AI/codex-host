import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createChHostClient, type ChHostClient } from "../src/ch-host-client.ts";
import { serveVoiceTranscription, registerVoiceStatus } from "../src/voice-http.ts";
import { RpcError, RpcRegistry } from "../src/transport.ts";
import {
  VOICE_CONFIG_GET_METHOD,
  VOICE_CONFIG_SET_METHOD,
  voiceFailure,
} from "@codexhost/shared-contracts";
import { startServer } from "./support/server.ts";

async function waitFor(check: () => Promise<boolean>) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail("condition did not become true");
}

const spooled = (root: string) => readdir(join(root, "voice")).catch(() => []);

it("voice upload bounds bytes and deletes temp audio on success, Host failure and disconnect", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "web-voice-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  let mode = "success";
  let entered = false;
  let disconnect = Promise.withResolvers<undefined>();
  const host = {
    request: async (method: string, params: Record<string, unknown>) => {
      calls++;
      assert.equal(method, "codexhost/voice/transcribe");
      assert.deepEqual(Object.keys(params).sort(), ["mimeType", "path"]);
      assert.equal(await readFile(String(params.path), "utf8"), "audio");
      if (mode === "failure") throw new Error("must not leak raw host errors");
      if (mode === "disconnect") {
        entered = true;
        await disconnect.promise;
      }
      return { ok: true, text: "你好" };
    },
  } as unknown as ChHostClient;
  const server = createServer((req, res) => {
    void serveVoiceTranscription(host, root, req, res);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(
    () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  );
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/voice/transcribe`;
  const send = (body: BodyInit, headers = { "content-type": "audio/webm;codecs=opus" }) =>
    fetch(url, { method: "POST", body, headers });
  assert.deepEqual(await (await send("audio")).json(), { ok: true, text: "你好" });
  await waitFor(async () => (await spooled(root)).length === 0);
  mode = "failure";
  assert.deepEqual(await (await send("audio")).json(), voiceFailure("network"));
  await waitFor(async () => (await spooled(root)).length === 0);
  assert.equal((await send(Buffer.alloc(10 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await send("")).status, 400);
  assert.equal((await send("audio", { "content-type": "text/plain" })).status, 415);
  assert.equal(calls, 2);

  // Chunked over-limit requests cannot bypass Content-Length validation.
  await new Promise<void>((done, reject) => {
    const req = httpRequest(
      url,
      { method: "POST", headers: { "content-type": "audio/webm" } },
      (res) => {
        assert.equal(res.statusCode, 413);
        res.resume();
        res.once("end", done);
      },
    );
    req.once("error", reject);
    req.write(Buffer.alloc(10 * 1024 * 1024));
    req.end(Buffer.alloc(1));
  });
  await waitFor(async () => (await spooled(root)).length === 0);
  assert.equal(calls, 2);

  mode = "disconnect";
  entered = false;
  disconnect = Promise.withResolvers<undefined>();
  const abort = new AbortController();
  const pending = fetch(url, {
    method: "POST",
    body: "audio",
    headers: { "content-type": "audio/webm" },
    signal: abort.signal,
  }).catch(() => undefined);
  await waitFor(async () => entered);
  abort.abort();
  await pending;
  // The Host call cannot be cancelled: its audio stays readable until it returns.
  assert.equal((await spooled(root)).length, 1);
  disconnect.resolve(undefined);
  await waitFor(async () => (await spooled(root)).length === 0);

  // An interrupted upload is cleaned even before any Host request.
  const upload = httpRequest(url, { method: "POST", headers: { "content-type": "audio/webm" } });
  upload.on("error", () => {});
  upload.write("partial");
  await waitFor(async () => (await spooled(root)).length > 0);
  upload.destroy();
  await waitFor(async () => (await spooled(root)).length === 0);
  assert.equal(calls, 3);
});

it("distinguishes Host connection failures, RPC errors and incompatible results without leaking raw errors", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "web-voice-errors-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let outcome: { error: unknown } | { result: unknown } = { result: undefined };
  let calls = 0;
  const host = {
    request: async () => {
      calls++;
      if ("error" in outcome) throw outcome.error;
      return outcome.result;
    },
  } as unknown as ChHostClient;
  const server = createServer((req, res) => {
    void serveVoiceTranscription(host, root, req, res);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(
    () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  );
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/voice/transcribe`;
  const cases = [
    { error: new RpcError("host/offline", "private"), code: "network" },
    { error: new RpcError("host/disconnected", "private"), code: "network" },
    { error: new RpcError("host/unavailable", "private"), code: "network" },
    { error: new RpcError("host/rejected", "private", { hostCode: -32093 }), code: "network" },
    { error: new RpcError("host/rejected", "private", { hostCode: -32094 }), code: "network" },
    {
      error: new RpcError(
        "host/rejected",
        "CH is disconnected; reconnect before submitting an operation",
      ),
      code: "network",
    },
    {
      error: new RpcError(
        "host/rejected",
        "CH is disconnected; reconnect before submitting an operation",
        { hostCode: -32601 },
      ),
      code: "host-incompatible",
    },
    { error: new RpcError("host/method-unavailable", "private"), code: "host-incompatible" },
    {
      error: new RpcError("host/rejected", "private", { hostCode: -32601 }),
      code: "host-incompatible",
    },
    {
      error: new RpcError("host/rejected", "private", { hostCode: -32602 }),
      code: "host-incompatible",
    },
    {
      error: new RpcError("host/rejected", "private", { hostCode: -32603 }),
      code: "network",
    },
    { error: new Error("private"), code: "network" },
  ] as const;
  const send = () =>
    fetch(url, { method: "POST", body: "audio", headers: { "content-type": "audio/webm" } });
  for (const entry of cases) {
    outcome = { error: entry.error };
    assert.deepEqual(await (await send()).json(), voiceFailure(entry.code));
    await waitFor(async () => (await spooled(root)).length === 0);
  }
  const invalid: unknown[] = [
    null,
    {},
    { ok: true, text: 42 },
    { ok: false, error: { code: "unknown" } },
    { ok: false, error: { code: "network", message: "private" } },
  ];
  const valid = [
    voiceFailure("login-expired"),
    voiceFailure("rate-limited"),
    { ok: true, text: "你好" },
  ];
  for (const result of [...invalid, ...valid]) {
    outcome = { result };
    assert.deepEqual(
      await (await send()).json(),
      invalid.includes(result) ? voiceFailure("host-incompatible") : result,
    );
    await waitFor(async () => (await spooled(root)).length === 0);
  }
  assert.equal(calls, cases.length + invalid.length + valid.length, "no automatic retry");
});

it("status hides wav-only modes from legacy callers and exposes audioFormat only when opted in", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const rpc = new RpcRegistry();
  registerVoiceStatus(rpc, {
    request: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      return { available: true, audioFormat: "wav" };
    },
  } as unknown as ChHostClient);
  // Default call (v0.34.0 client shape) omits audioFormat and reports unavailable for wav-only modes.
  assert.deepEqual(await rpc.dispatch("codexhost/voice/status", {}), {
    ok: true,
    value: { available: false },
  });
  assert.deepEqual(calls.at(-1), { method: "codexhost/voice/status", params: {} });

  // Opt-in call forwards includeAudioFormat and returns audioFormat.
  assert.deepEqual(
    await rpc.dispatch("codexhost/voice/status", { args: { includeAudioFormat: true } }),
    {
      ok: true,
      value: { available: true, audioFormat: "wav" },
    },
  );
  assert.deepEqual(calls.at(-1), {
    method: "codexhost/voice/status",
    params: { includeAudioFormat: true },
  });

  // Native mode stays available for legacy callers without leaking audioFormat.
  registerVoiceStatus(rpc, {
    request: async () => ({ available: true, audioFormat: "native" }),
  } as unknown as ChHostClient);
  assert.deepEqual(await rpc.dispatch("codexhost/voice/status", {}), {
    ok: true,
    value: { available: true },
  });

  registerVoiceStatus(rpc, {
    request: async () => ({ available: true }),
  } as unknown as ChHostClient);
  assert.deepEqual(
    await rpc.dispatch("codexhost/voice/status", { args: { includeAudioFormat: true } }),
    {
      ok: true,
      value: { available: true },
    },
  );
  for (const error of [
    new Error("private"),
    new RpcError("host/disconnected", "private-disconnect", { requestNotSent: true }),
    new RpcError("host/rejected", "private-lost", { hostCode: -32093 }),
    new RpcError("host/resync", "private-resync", { hostCode: -32094 }),
    new RpcError("host/rejected", "private", { hostCode: -32601 }),
  ]) {
    registerVoiceStatus(rpc, {
      request: async () => {
        throw error;
      },
    });
    // Legacy callers (omitting includeAudioFormat) keep receiving `{ available: false }`.
    assert.deepEqual(await rpc.dispatch("codexhost/voice/status", {}), {
      ok: true,
      value: { available: false },
    });
  }

  // Current callers (includeAudioFormat: true) distinguish incompatible Hosts from transient errors.
  for (const error of [
    new RpcError("host/method-unavailable", "private-unsupported"),
    new RpcError("host/rejected", "private-method", { hostCode: -32601 }),
    new RpcError("host/rejected", "private-params", { hostCode: -32602 }),
  ]) {
    registerVoiceStatus(rpc, {
      request: async () => {
        throw error;
      },
    });
    assert.deepEqual(
      await rpc.dispatch("codexhost/voice/status", { args: { includeAudioFormat: true } }),
      {
        ok: true,
        value: { available: false },
      },
    );
  }

  for (const error of [
    new Error("private-secret-error"),
    new RpcError("host/disconnected", "private-disconnect", { requestNotSent: true }),
    new RpcError("host/rejected", "private-lost", { hostCode: -32093 }),
    new RpcError("host/resync", "private-resync", { hostCode: -32094 }),
  ]) {
    registerVoiceStatus(rpc, {
      request: async () => {
        throw error;
      },
    });
    const reply = await rpc.dispatch("codexhost/voice/status", {
      args: { includeAudioFormat: true },
    });
    assert.equal(reply.ok, false);
    if (!reply.ok) {
      assert.equal(reply.error.code, "voice/unavailable");
      assert.ok(!reply.error.message.includes("private"));
    }
  }
});

it("real voice routes retain Web authentication and same-origin gates", async (t) => {
  const base = new URL(
    await startServer(
      t,
      resolve(import.meta.dirname, ".."),
      ["--import", "tsx", "src/main.ts"],
      ["--adapters", "test/fake-harness"],
      { authenticated: true },
    ),
  );
  for (const path of [
    "/api/voice/transcribe",
    "/api/codexhost/voice/status",
    `/api/${VOICE_CONFIG_GET_METHOD}`,
    `/api/${VOICE_CONFIG_SET_METHOD}`,
  ]) {
    const url = new URL(path, base);
    assert.equal((await fetch(url, { method: "POST", body: "audio" })).status, 401);
    assert.equal(
      (
        await fetch(url, {
          method: "POST",
          body: "audio",
          headers: {
            authorization: `Bearer ${base.searchParams.get("token")}`,
            origin: "http://untrusted.invalid",
          },
        })
      ).status,
      403,
    );
  }
});

it("forwards voice config get/set RPCs, validates input, and hides raw Host errors", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let response: unknown = {
    mode: "codex",
    baseUrl: "",
    model: "",
    hasApiKey: false,
    codexAvailable: true,
    available: true,
  };
  let nextError: unknown;
  const rpc = new RpcRegistry();
  registerVoiceStatus(rpc, {
    request: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (nextError !== undefined) throw nextError;
      return response;
    },
  });

  assert.deepEqual(await rpc.dispatch(VOICE_CONFIG_GET_METHOD, {}), {
    ok: true,
    value: response,
  });
  assert.deepEqual(calls.at(-1), { method: VOICE_CONFIG_GET_METHOD, params: {} });

  // Invalid base URLs (ftp, non-loopback http, embedded credentials, credential query params) and missing model are rejected before calling the Host.
  for (const badUrl of [
    "ftp://invalid.example",
    "http://remote.example.com/v1",
    "https://user:pass@api.example.com/v1",
    "https://api.example.com/v1?api_key=sk-123",
    "https://api.example.com/v1?x-api-key=sk-123",
    "https://api.example.com/v1?client_secret=sec-1",
  ]) {
    const invalidReply = await rpc.dispatch(VOICE_CONFIG_SET_METHOD, {
      args: { mode: "openai-compatible", baseUrl: badUrl },
    });
    assert.equal(invalidReply.ok, false);
    if (!invalidReply.ok) assert.equal(invalidReply.error.code, "voice/invalid-config");
  }
  const missingModelReply = await rpc.dispatch(VOICE_CONFIG_SET_METHOD, {
    args: { mode: "openai-chat-audio", baseUrl: "https://ark.cn-beijing.volces.com/api/v3" },
  });
  assert.equal(missingModelReply.ok, false);
  if (!missingModelReply.ok) assert.equal(missingModelReply.error.code, "voice/invalid-config");
  assert.equal(calls.length, 1);

  // Semantic Host validation failure (-32062, e.g. DeepSeek ASR missing API key) maps to voice/invalid-config.
  nextError = new RpcError("host/rejected", "DeepSeek ASR requires an API key", {
    hostCode: -32062,
  });
  const missingKeyReply = await rpc.dispatch(VOICE_CONFIG_SET_METHOD, {
    args: { mode: "deepseek-asr" },
  });
  assert.equal(missingKeyReply.ok, false);
  if (!missingKeyReply.ok) assert.equal(missingKeyReply.error.code, "voice/invalid-config");
  nextError = undefined;

  response = {
    mode: "openai-compatible",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "FunAudioLLM/SenseVoiceSmall",
    hasApiKey: true,
    apiKeyHint: "sk-...1234",
    codexAvailable: false,
    available: true,
  };
  const savedReply = await rpc.dispatch(VOICE_CONFIG_SET_METHOD, {
    args: {
      mode: "openai-compatible",
      baseUrl: "https://api.siliconflow.cn/v1",
      model: "FunAudioLLM/SenseVoiceSmall",
      apiKey: "sk-secret-1234",
    },
  });
  assert.deepEqual(savedReply, { ok: true, value: response });
  assert.deepEqual(calls.at(-1), {
    method: VOICE_CONFIG_SET_METHOD,
    params: {
      mode: "openai-compatible",
      baseUrl: "https://api.siliconflow.cn/v1",
      model: "FunAudioLLM/SenseVoiceSmall",
      apiKey: "sk-secret-1234",
    },
  });

  // Schema strips unknown future fields (forward-compatible) while rejecting plaintext apiKey.
  response = { ...(response as Record<string, unknown>), futureField: "ok" };
  const forwardReply = await rpc.dispatch(VOICE_CONFIG_GET_METHOD, {});
  assert.equal(forwardReply.ok, true);

  response = { ...(response as Record<string, unknown>), apiKey: "sk-leak" };
  const leakedReply = await rpc.dispatch(VOICE_CONFIG_GET_METHOD, {});
  assert.equal(leakedReply.ok, false);
  if (!leakedReply.ok) assert.equal(leakedReply.error.code, "voice/unavailable");

  // Incompatible older Host returns voice/host-incompatible without leaking raw details.
  nextError = new RpcError("host/rejected", "private-host-detail", { hostCode: -32601 });
  const incompatibleReply = await rpc.dispatch(VOICE_CONFIG_GET_METHOD, {});
  assert.equal(incompatibleReply.ok, false);
  if (!incompatibleReply.ok) {
    assert.equal(incompatibleReply.error.code, "voice/host-incompatible");
    assert.ok(!incompatibleReply.error.message.includes("private-host-detail"));
  }
});

it("legacy --ch-cdp Desktop client rejects voice config RPCs before forwarding API keys to Desktop RPC", async () => {
  const cdpHost = await createChHostClient({ cdp: "http://127.0.0.1:1" });
  const rpc = new RpcRegistry();
  registerVoiceStatus(rpc, cdpHost);

  const getReply = await rpc.dispatch(VOICE_CONFIG_GET_METHOD, {});
  assert.equal(getReply.ok, false);
  if (!getReply.ok) assert.equal(getReply.error.code, "voice/host-incompatible");

  const setReply = await rpc.dispatch(VOICE_CONFIG_SET_METHOD, {
    args: {
      mode: "openai-compatible",
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-never-forward-to-codex",
    },
  });
  assert.equal(setReply.ok, false);
  if (!setReply.ok) assert.equal(setReply.error.code, "voice/host-incompatible");
  cdpHost.close();
});
