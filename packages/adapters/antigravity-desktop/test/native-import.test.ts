import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { connect } from "../src/bridge.js";
import { visibleHistory } from "../src/native-import.js";
import { dataRoot, transcriptPath } from "../src/paths.js";

it("keeps the latest terminal usage and projects each streamed tool call once", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agd-import-")));
  try {
    const id = randomUUID();
    const file = transcriptPath(home, id);
    await mkdir(dirname(file), { recursive: true });
    const input = { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "ask" };
    const planner = {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "RUNNING",
      input_tokens: 8,
      output_tokens: 1,
      tool_calls: [{ name: "search", id: "one" }, { name: "read" }],
    };
    const rows = [input, planner];
    await writeFile(file, rows.map((s) => JSON.stringify(s)).join("\n"));
    const [pending] = await visibleHistory(home, id);
    expect.soft(pending?.requests).toBeUndefined();
    expect.soft(pending?.incompleteUsage).toBe(true);
    const done = {
      ...planner,
      status: "DONE",
      output_tokens: 6,
      tool_calls: [...planner.tool_calls, { name: "read" }],
    };
    await writeFile(
      file,
      [
        ...rows,
        done,
        { ...done, output_tokens: 7, tool_calls: [{ name: "search", id: "two" }] },
        { ...done, step_index: 2, tool_calls: [{ name: "read" }] },
      ]
        .map((s) => JSON.stringify(s))
        .join("\n"),
    );
    const [final] = await visibleHistory(home, id);
    expect.soft(final?.requests).toEqual([
      { requestId: "step-0/0", inputTokens: 8, outputTokens: 7 },
      { requestId: "step-0/1", inputTokens: 8, outputTokens: 6 },
    ]);
    expect(final?.incompleteUsage).toBeUndefined();
    expect(final?.tools).toEqual(["search", "read", "read", "search", "read"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("restores wrapped system prompts only with a matching Stop receipt", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agd-import-")));
  try {
    const id = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    const foreign = randomUUID();
    const file = transcriptPath(home, id);
    const completed = join(dataRoot(home), "completed");
    await mkdir(dirname(file), { recursive: true });
    await mkdir(completed, { recursive: true });
    for (const requestId of [first, second, foreign]) {
      await writeFile(
        join(completed, requestId + ".json"),
        JSON.stringify({
          requestId,
          conversationId: requestId === foreign ? randomUUID() : id,
          status: "succeeded",
          reply: "final",
        }),
      );
    }
    const system = { type: "SYSTEM_MESSAGE", source: "SYSTEM" };
    const response = { type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE" };
    const rows = [
      { type: "USER_INPUT", source: "USER_EXPLICIT", content: "before" },
      { ...response, content: "original" },
      { ...system, content: `<SYSTEM_MESSAGE>\n[codexhost:${foreign}]\n</SYSTEM_MESSAGE>` },
      { ...response, content: "unrelated", tool_calls: [{ name: "private" }] },
      { ...system, content: `<SYSTEM_MESSAGE>\n[codexhost:${first}]\n</SYSTEM_MESSAGE>` },
      { ...response, content: "progress", tool_calls: [{ name: "search" }] },
      {
        ...system,
        content: `<SYSTEM_MESSAGE>\r\nask\r\n\r\n[codexhost:${second}]\r\n</SYSTEM_MESSAGE>\r\n<ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>`,
      },
      { ...response, content: "progress", input_tokens: 8, output_tokens: 3 },
    ];
    await writeFile(
      file,
      rows.map((s, step_index) => JSON.stringify({ ...s, step_index })).join("\n"),
    );
    const imported = await connect(home, home, id);
    expect(await imported.history(id, home)).toEqual([
      { requestId: "step-0", text: "before", reply: "original", status: "succeeded" },
      {
        requestId: first,
        text: "[Empty message]",
        reply: "final",
        status: "succeeded",
        tools: ["search"],
      },
      {
        requestId: second,
        text: "ask",
        reply: "final",
        status: "succeeded",
        requests: [{ requestId: second + "/0", inputTokens: 8, outputTokens: 3 }],
      },
    ]);
    const sessions = join(dataRoot(home), "sessions");
    await mkdir(sessions, { recursive: true });
    await writeFile(
      join(sessions, id + ".json"),
      JSON.stringify({
        cwd: home,
        turns: [
          { requestId: foreign, text: "unrelated" },
          { requestId: first, text: "original prompt" },
        ],
      }),
    );
    expect((await imported.history(id, home)).map((turn) => turn.text)).toEqual([
      "before",
      "original prompt",
      "ask",
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("restores visible messages and preserves the live turn key on a fresh read", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agd-import-")));
  try {
    const id = randomUUID(),
      key = randomUUID();
    const file = transcriptPath(home, id),
      completed = join(dataRoot(home), "completed");
    await mkdir(dirname(file), { recursive: true });
    await mkdir(completed, { recursive: true });
    await writeFile(
      join(completed, key + ".json"),
      JSON.stringify({ requestId: key, conversationId: id, status: "succeeded", reply: "answer" }),
    );
    const content =
      "<USER_REQUEST>\nhello\n\n[codexhost:" +
      key +
      "]\n</USER_REQUEST>\n<ADDITIONAL_METADATA>native metadata</ADDITIONAL_METADATA>";
    const rows = [
      { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "progress",
        tool_calls: [{ name: "search" }],
      },
      { step_index: 2, type: "TOOL_RESULT", content: "private" },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "RUNNING",
        content: "answer in progress",
        input_tokens: 9,
        output_tokens: 1,
      },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "answer",
        thinking: "private",
        model: "native-model",
        input_tokens: 10,
        cache_read_tokens: 7,
        output_tokens: 5,
      },
      {
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content:
          "<USER_REQUEST>\nfollow-up\n</USER_REQUEST>\n<ADDITIONAL_METADATA>metadata</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>settings</USER_SETTINGS_CHANGE>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "checking",
        tool_calls: [{ name: "read" }],
      },
      { step_index: 2, type: "TOOL_RESULT", content: "private" },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "second",
      },
      {
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content:
          "App preamble\n<USER_REQUEST>\nthird\n</USER_REQUEST>\n<ADDITIONAL_METADATA>metadata</ADDITIONAL_METADATA>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "third answer",
      },
    ];
    await writeFile(file, rows.map((s) => JSON.stringify(s)).join("\n"));
    const imported = await connect(home, home, id);
    expect(await imported.history(id, home)).toEqual([
      {
        requestId: key,
        text: "hello",
        reply: "answer",
        status: "succeeded",
        tools: ["search"],
        incompleteUsage: true,
        requests: [
          {
            requestId: key + "/1",
            model: "native-model",
            inputTokens: 17,
            cachedInputTokens: 7,
            outputTokens: 5,
          },
        ],
      },
      {
        requestId: "step-0",
        text: "follow-up",
        tools: ["read"],
        reply: "second",
        status: "succeeded",
      },
      { requestId: "step-0-2", text: "third", reply: "third answer", status: "succeeded" },
    ]);
    Object.assign(rows[1]!, { input_tokens: 3, output_tokens: 1 });
    await writeFile(file, rows.map((s) => JSON.stringify(s)).join("\n"));
    const [refreshed] = await imported.history(id, home);
    expect(refreshed?.incompleteUsage).toBeFalsy();
    expect(refreshed?.requests).toMatchObject([
      { requestId: key + "/0", inputTokens: 3, outputTokens: 1 },
      { requestId: key + "/1", inputTokens: 17, outputTokens: 5 },
    ]);
    await writeFile(
      join(completed, key + ".json"),
      JSON.stringify({ requestId: key, conversationId: id, status: "cancelled", reply: "" }),
    );
    expect((await visibleHistory(home, id))[0]).toMatchObject({
      requestId: key,
      status: "cancelled",
      reply: "",
      tools: ["search"],
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
