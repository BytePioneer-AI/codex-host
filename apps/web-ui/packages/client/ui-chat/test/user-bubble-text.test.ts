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
