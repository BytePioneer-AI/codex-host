import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { json } from "node:stream/consumers";
import { hostTurnIdSchema } from "@codexhost/shared-contracts";
import { expect, it } from "vitest";

import { OmpAdapter } from "../src/omp-adapter.js";
import { encodeOmpModelRef } from "../src/omp-model-catalog.js";

const native = process.env.CODEXHOST_OMP_NATIVE_TEST_COMMAND;
const modelId = "gpt-fast-test";

function reply(): string {
  const id = `resp_${randomUUID()}`;
  const item = {
    type: "message",
    id: `msg_${id}`,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "OK", annotations: [] }],
  };
  const response = {
    id,
    object: "response",
    model: modelId,
    status: "completed",
    output: [item],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
  return [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress", content: [] },
    },
    {
      type: "response.content_part.added",
      output_index: 0,
      item_id: item.id,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    {
      type: "response.output_text.delta",
      output_index: 0,
      item_id: item.id,
      content_index: 0,
      delta: "OK",
    },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
}

it.skipIf(!native)(
  "confines CH priority to the ChatGPT route across a native /switch to the same GPT ID",
  async ({ onTestFinished }) => {
    const directory = await mkdtemp(path.join(tmpdir(), "ch-omp-native-fast-"));
    const requests: Array<{ path: string | undefined; tier: string | undefined; input: string }> =
      [];
    const server = createServer(async (request, response) => {
      if (request.method !== "POST") {
        response.end('{"data":[]}');
        return;
      }
      let body: { service_tier?: string; input?: Array<{ role?: string; content?: unknown }> };
      try {
        body = (await json(request)) as typeof body;
      } catch (error) {
        onTestFinished(() => {
          throw error;
        });
        if (!response.destroyed) response.writeHead(400).end();
        return;
      }
      const input = Array.isArray(body?.input)
        ? body.input.findLast((msg) => msg.role === "user")
        : undefined;
      if (input)
        requests.push({
          path: request.url,
          tier: body.service_tier,
          input: JSON.stringify(input.content),
        });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(reply());
    });
    const agentDirectory = path.join(directory, "agent");
    const adapter = new OmpAdapter({
      ...(native ? { command: native } : {}),
      environment: {
        ...process.env,
        CODEXHOST_DATA_DIR: directory,
        PI_CODING_AGENT_DIR: agentDirectory,
        PI_CODING_AGENT_SESSION_DIR: path.join(directory, "sessions"),
        PI_CODEX_WEBSOCKET: "0",
        OMP_TELEMETRY: "0",
        OMP_SKIP_VERSION_CHECK: "1",
      },
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No local model endpoint");
      const baseUrl = `http://127.0.0.1:${address.port}/v1`;
      const model = {
        id: modelId,
        name: modelId,
        reasoning: false,
        input: ["text"],
        contextWindow: 128000,
        maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      const claims = {
        "https://api.openai.com/auth": { chatgpt_account_id: "local-test" },
        exp: 4102444800,
      };
      const token = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.test`;
      const config = {
        providers: {
          "openai-codex": {
            api: "openai-codex-responses",
            apiKey: token,
            auth: "apiKey",
            baseUrl,
            models: [model],
          },
          openai: {
            api: "openai-responses",
            apiKey: "local-test",
            auth: "apiKey",
            baseUrl,
            models: [model],
          },
        },
      };
      await mkdir(agentDirectory);
      await writeFile(path.join(agentDirectory, "models.yml"), JSON.stringify(config), "utf8");
      await writeFile(
        path.join(agentDirectory, "config.yml"),
        `modelRoles:\n  default: openai-codex/${modelId}\nenabledModels:\n  - openai-codex/${modelId}\n  - openai/${modelId}\n`,
        "utf8",
      );
      const opened = await adapter.open({
        kind: "create",
        cwd: directory,
        model: encodeOmpModelRef({
          id: modelId,
          provider: "openai-codex",
          serviceTier: "priority",
        }),
      });
      if (!opened.ok) throw new Error(opened.error.message);
      const session = opened.value;
      const events = session.outputs[Symbol.asyncIterator]();
      async function turn(text: string) {
        const turnId = hostTurnIdSchema.parse(randomUUID());
        const result = await session.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text }],
        });
        if (!result.ok) throw new Error(result.error.message);
        for (;;) {
          const output = await events.next();
          if (output.done) throw new Error("OMP stopped before turn completion");
          if (output.value.kind !== "event") continue;
          const event = output.value.event;
          if (event.type === "turn.completed" && event.turnId === turnId) {
            expect(event.outcome).toMatchObject({ status: "succeeded" });
            return;
          }
        }
      }
      const codex = `codex-${randomUUID()}`;
      const api = `api-${randomUUID()}`;
      await turn(codex);
      await turn(`/switch openai/${modelId}`);
      await turn(api);
      for (const [marker, route, tier] of [
        [codex, "/v1/codex/responses", "priority"],
        [api, "/v1/responses", undefined],
      ] as const) {
        const matching = requests.filter((request) => request.input.includes(marker));
        expect(matching.length).toBeGreaterThan(0);
        for (const request of matching) expect([request.path, request.tier]).toEqual([route, tier]);
      }
    } finally {
      await adapter.close();
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  30000,
);
