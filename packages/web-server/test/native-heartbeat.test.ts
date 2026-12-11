import assert from "node:assert/strict";
import { it } from "node:test";
import { ChThreadView, type ChThread } from "../src/ch-thread-view.ts";

const receipt = (decision = "NOTIFY", message = "Please check the board.") =>
  `<heartbeat>\n<automation_id>example</automation_id>\n<decision>${decision}</decision>\n<message>${message}</message>\n</heartbeat>`;

function thread(text: string, status = "completed", phase = "final_answer"): ChThread {
  return {
    id: "heartbeat-demo",
    cwd: "/demo",
    modelProvider: "openai",
    createdAt: 1,
    updatedAt: 2,
    status: { type: "idle" },
    turns: [{ id: "turn", status, items: [{ id: "answer", type: "agentMessage", text, phase }] }],
  };
}

function view(row: ChThread, harness = "codex") {
  const result = new ChThreadView(structuredClone(row), harness, () => {});
  result.update(structuredClone(row));
  return result;
}

function answers(result: ChThreadView): string[] {
  return result.log.events
    .filter((event) => event.type === "assistant/message")
    .map((event) => {
      const data = event.data as { message: { content: Array<{ type: string; text?: string }> } };
      return data.message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
    });
}

it("projects native heartbeat text without changing the original record", () => {
  const row = thread(receipt());
  const result = view(row);
  assert.deepEqual(answers(result), ["Please check the board."]);
  assert.equal(result.thread.turns[0]?.items[0]?.text, receipt());
});

it("preserves the visible explanation, and reads CDATA message text", () => {
  assert.deepEqual(answers(view(thread(`A useful update.\n\n${receipt()}`))), ["A useful update."]);
  assert.deepEqual(answers(view(thread(`${receipt()}\n\nAdditional explanation.`))), [
    "Additional explanation.",
  ]);
  assert.deepEqual(
    answers(view(thread(`A useful update.\n\n${receipt()}\n\nAdditional explanation.`))),
    ["A useful update.\n\nAdditional explanation."],
  );
  assert.deepEqual(answers(view(thread(receipt("NOTIFY", "<![CDATA[Read **this**.]]>")))), [
    "Read **this**.",
  ]);
  assert.deepEqual(answers(view(thread(receipt("DONT_NOTIFY", "No change today.")))), [
    "No change today.",
  ]);
});

it("does not mistake similarly named tags for another heartbeat receipt", () => {
  for (const tag of [
    "heartbeat-status",
    "heartbeat_status",
    "heartbeat:status",
    "heartbeatStatus",
  ]) {
    const suffix = `参考 \`<${tag}>\` 字段。`;
    assert.deepEqual(answers(view(thread(`${receipt()}\n\n${suffix}`))), [suffix]);
  }
});

it("preserves Markdown indentation after the receipt", () => {
  for (const separator of ["\n\n", "\r\n\r\n", "\n  \n"]) {
    const suffix = "    const value = 1;\n    use(value);";
    assert.deepEqual(answers(view(thread(receipt() + separator + suffix))), [suffix]);
  }
});

it("keeps user examples, other Harnesses, commentary and malformed replies literal", () => {
  for (const text of [
    `\`\`\`xml\n${receipt()}\n\`\`\``,
    `~~~xml\n${receipt()}\n~~~`,
    receipt()
      .split("\n")
      .map((line) => `    ${line}`)
      .join("\n"),
    receipt("UNKNOWN"),
    `${receipt()}\n\n${receipt()}`,
    ...["<", "<h", "<heartbeat", "</heartbeat", "<heartbeat broken"].map(
      (suffix) => `${receipt()}\n\n${suffix}`,
    ),
    receipt().replace("</heartbeat>", ""),
    receipt().replace("<automation_id>example</automation_id>", ""),
  ])
    assert.deepEqual(answers(view(thread(text))), [text]);
  assert.deepEqual(answers(view(thread(receipt()), "claude-code")), [receipt()]);
  assert.deepEqual(answers(view(thread(receipt(), "completed", "commentary"))), [receipt()]);
  const row = thread(receipt());
  row.turns[0]!.items.unshift({
    id: "question",
    type: "userMessage",
    content: [{ type: "text", text: receipt() }],
  });
  const result = view(row);
  assert.ok(
    result.log.events.some(
      (event) =>
        event.type === "user/message" && JSON.stringify(event.data).includes("<heartbeat>"),
    ),
  );
});

for (const [prefix, suffix] of [
  ["", ""],
  ["A useful update.\n\n", ""],
  ["", "\n\nAdditional explanation."],
  ["A useful update.\n\n", "\n\nAdditional explanation."],
])
  it(`buffers a streamed receipt with ${prefix ? "a prefix" : "no prefix"} and ${suffix ? "a suffix" : "no suffix"} and matches history`, () => {
    const row = thread("", "inProgress");
    const result = view(row);
    const text = prefix + receipt() + suffix;
    for (let i = 1; i <= text.length; i++) {
      row.turns[0]!.items[0]!.text = text.slice(0, i);
      result.update(structuredClone(row));
      const visible =
        result.log.activeAttempt?.stream
          .flatMap(({ chunk }) => {
            const delta = chunk as { type: string; text?: string };
            return delta.type === "text-delta" ? [delta.text ?? ""] : [];
          })
          .join("") ?? "";
      assert.ok(
        !visible.includes("<"),
        "protocol fragments must never reach the presentation stream",
      );
    }
    assert.ok(!JSON.stringify(result.log.events).includes("<heartbeat>"));
    row.turns[0]!.status = "completed";
    result.update(structuredClone(row));
    assert.deepEqual(answers(result), [
      [prefix.trim(), suffix.trim()].filter(Boolean).join("\n\n") || "Please check the board.",
    ]);
    assert.deepEqual(answers(view(row)), answers(result));
  });
