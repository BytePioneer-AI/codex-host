import { expect, it } from "vitest";
import { userBubbleText } from "../src/client/chat/user-bubble-text.ts";

const reply = {
  questionItemId: JSON.stringify(["request_user_input_async", "call-demo", 0]),
  question: "Export format?",
  answer: "Markdown\nKeep links.",
};
const wrap = (body: string) =>
  `<send_user_message_question_reply>\n${body}\n</send_user_message_question_reply>\n`;

it("presents native replies in order and copies the questions and answers without protocol IDs", () => {
  const second = {
    questionItemId: JSON.stringify(["request_user_input_async", "call-demo", 1]),
    question: "Include tables?",
    answer: "Yes",
  };
  expect(userBubbleText(wrap(JSON.stringify([reply, second])))).toEqual({
    replies: [
      { question: reply.question, answer: reply.answer },
      { question: second.question, answer: second.answer },
    ],
    copyText: "Export format?\nMarkdown\nKeep links.\n\nInclude tables?\nYes",
  });
});

it("keeps quoted examples and malformed or partially valid messages intact", () => {
  for (const text of [
    "Explain this: " + wrap(JSON.stringify([reply])),
    wrap("not JSON"),
    wrap("[]"),
    wrap(JSON.stringify([{ ...reply, questionItemId: "unrelated" }])),
    wrap(JSON.stringify([reply, { ...reply, answer: null }])),
  ]) {
    expect(userBubbleText(text)).toEqual({ copyText: text });
  }
});

it("strips Host delegation footers from copied text and restores carriers for editing", () => {
  const footer =
    "[codexhost delegation] The user mentioned @Codex (Harness `codex`). Use the codexhost-delegation skill to delegate this request to that Harness with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.";
  expect(userBubbleText(`你叫@Codex 审查一下\n\n${footer}`)).toEqual({
    copyText: "你叫@Codex 审查一下",
    editText: "你叫[@Codex](subagent://codexhost.codex) 审查一下",
  });
  const quoted = `说明如下：\n\n${footer}\n以上是示例`;
  expect(userBubbleText(quoted)).toEqual({ copyText: quoted });
});
