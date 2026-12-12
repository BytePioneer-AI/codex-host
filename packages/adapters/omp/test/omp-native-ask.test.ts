import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { hostTurnIdSchema } from "@codexhost/shared-contracts";
import { OmpAdapter } from "../src/omp-adapter.js";
import { encodeOmpModelRef } from "../src/omp-model-catalog.js";

const native = process.env.CODEXHOST_OMP_NATIVE_TEST_COMMAND;
type Request = {
  tools?: { function: { name: string; parameters?: { properties?: Record<string, unknown> } } }[];
  messages?: { role: string; content?: unknown }[];
};

// Real OMP, native ask, and the public Adapter; only the model server is synthetic.
describe.skipIf(!native)("OMP native ask", () => {
  it("advertises ask to the model and returns a Host answer to the native tool", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "omp-native-ask-"));
    const requests: Request[] = [];
    let usesForm = false;
    const server = createServer((request, response) => {
      if (request.method !== "POST") {
        response.end('{"data":[]}');
        return;
      }
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        const input: Request = JSON.parse(body);
        requests.push(input);
        const ask = input.tools?.find((tool) => tool.function.name === "ask");
        const answered = input.messages?.some((message) => message.role === "tool");
        const invoke = ask && !answered;
        if (invoke) usesForm = Boolean(ask.function.parameters?.properties?.html);
        const delta = invoke
          ? {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "native-ask-call",
                  type: "function",
                  function: {
                    name: "ask",
                    arguments: JSON.stringify(
                      usesForm
                        ? {
                            html: `<form><fieldset><legend>Choose a language</legend>
                        <label><input type="radio" name="lang" value="py" checked>Python</label>
                        <label><input type="radio" name="lang" value="ts">TypeScript</label>
                        </fieldset></form>`,
                          }
                        : {
                            questions: [
                              {
                                id: "language",
                                question: "Choose a language",
                                options: [
                                  { label: "TypeScript", description: "Typed JavaScript" },
                                  { label: "Python", description: "Python scripts" },
                                ],
                              },
                            ],
                          },
                    ),
                  },
                },
              ],
            }
          : { role: "assistant", content: answered ? "ASK_ANSWERED" : "ASK_MISSING" };
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const [chunk, reason] of [
          [delta, null],
          [{}, invoke ? "tool_calls" : "stop"],
        ]) {
          response.write(
            `data: ${JSON.stringify({ id: "chatcmpl-ask", object: "chat.completion.chunk", created: 1, model: "test", choices: [{ index: 0, delta: chunk, finish_reason: reason }] })}\n\n`,
          );
        }
        response.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing local model port");
    const agentDirectory = path.join(directory, "agent");
    await mkdir(agentDirectory);
    const provider = {
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: "local-test",
      api: "openai-completions",
      models: [
        {
          id: "test",
          name: "Test",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 4096,
        },
      ],
    };
    await writeFile(
      path.join(agentDirectory, "models.yml"),
      JSON.stringify({ providers: { "codexhost-ask-test": provider } }),
      "utf8",
    );
    const adapter = new OmpAdapter({
      ...(native ? { command: native } : {}),
      environment: {
        ...process.env,
        CODEXHOST_DATA_DIR: directory,
        PI_CODING_AGENT_DIR: agentDirectory,
        PI_CODING_AGENT_SESSION_DIR: path.join(directory, "sessions"),
        OMP_TELEMETRY: "0",
        OMP_SKIP_VERSION_CHECK: "1",
      },
    });
    try {
      const opened = await adapter.open({
        kind: "create",
        cwd: directory,
        model: encodeOmpModelRef({ provider: "codexhost-ask-test", id: "test" }),
      });
      if (!opened.ok) throw new Error(opened.error.message);
      const session = opened.value;
      let questions = 0;
      const completed = (async () => {
        for await (const output of session.outputs) {
          if (output.kind === "interaction" && output.interaction.type === "question") {
            questions++;
            const question = output.interaction.questions[0];
            if (!question || question.type !== "choice") throw new Error("Missing choice question");
            const selected = question.options.find((option) => option.label.includes("TypeScript"));
            if (!selected) throw new Error("Missing native option");
            if (usesForm) {
              expect(selected.value).toBe("ts");
            } else {
              expect(selected.description).toBe("Typed JavaScript");
            }
            const result = await session.execute({
              type: "interaction.respond",
              interactionId: output.interaction.interactionId,
              response: { type: "question", answers: { [question.id]: [selected.value] } },
            });
            expect(result.ok).toBe(true);
          }
          if (output.kind === "event" && output.event.type === "turn.completed")
            return output.event;
        }
        throw new Error("OMP closed before completion");
      })();
      expect(
        (
          await session.execute({
            type: "turn.start",
            turnId: hostTurnIdSchema.parse("native-ask-turn"),
            input: [{ type: "text", text: "Ask me to choose a language using ask." }],
          })
        ).ok,
      ).toBe(true);
      expect(await completed).toMatchObject({ outcome: { status: "succeeded" } });
      expect(requests[0]?.tools?.some((tool) => tool.function.name === "ask")).toBe(true);
      expect(questions).toBe(1);
      const replies = requests.flatMap(
        (request) => request.messages?.filter((message) => message.role === "tool") ?? [],
      );
      const result = replies
        .map((reply) =>
          typeof reply.content === "string" ? reply.content : JSON.stringify(reply.content),
        )
        .join("");
      if (usesForm) expect(result).toMatch(/"lang":\s*"ts"/u);
      else expect(result).toContain("TypeScript");
    } finally {
      await adapter.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
