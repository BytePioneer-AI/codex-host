import { expect, it } from "vitest";
import { composeAnnotatedMessage } from "@codexhost/shared-contracts/annotations";
import {
  formatBrowserAnnotationsPrompt,
  type BrowserElementAnnotation,
} from "@codexhost/shared-contracts/browser-annotation";
import { resolveUserBubbleEnvelope, userBubbleText } from "../src/client/chat/user-bubble-text.ts";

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

it("resolves bare and mailbox-wrapped UI card receipts while preserving mixed mailbox messages", () => {
  const receiptA = [
    "[codexhost ui-card receipt]",
    "cardId: card-a",
    "title: Header layout",
    "status: submitted",
    "selectedOptionId: opt-a",
    "selectedLabel: Option A",
    "summaryLine: Option A",
  ].join("\n");
  const receiptB = [
    "[codexhost ui-card receipt]",
    "cardId: card-b",
    "title: Spacing polish",
    "status: submitted",
    "summaryLine: Compact",
  ].join("\n");

  const bare = resolveUserBubbleEnvelope([receiptA]);
  expect(bare.uiCardReceipt).toEqual({
    cardId: "card-a",
    title: "Header layout",
    status: "submitted",
    summary: "Option A",
  });
  expect(bare.uiCardReceipts).toHaveLength(1);

  const singleMailbox = resolveUserBubbleEnvelope([
    [
      "[codexhost mailbox] Messages sent to you while you were busy, oldest first:",
      "",
      "--- From an unidentified sender, sent 2 min ago ---",
      receiptA,
    ].join("\n"),
  ]);
  expect(singleMailbox.uiCardReceipts).toEqual(bare.uiCardReceipts);

  const multiMailbox = resolveUserBubbleEnvelope([
    [
      "[codexhost mailbox] Messages sent to you while you were busy, oldest first:",
      "",
      "--- From an unidentified sender, sent 2 min ago ---",
      receiptA,
      "",
      "--- From an unidentified sender, sent 10 s ago ---",
      receiptB,
    ].join("\n"),
  ]);
  expect(multiMailbox.uiCardReceipts?.map((r) => r.cardId)).toEqual(["card-a", "card-b"]);

  const mixedMailbox = resolveUserBubbleEnvelope([
    [
      "[codexhost mailbox] Messages sent to you while you were busy, oldest first:",
      "",
      "--- From an unidentified sender, sent 2 min ago ---",
      receiptA,
      "",
      "--- From [Helper](thread://thread-2), sent 5 s ago ---",
      "Normal follow-up message",
    ].join("\n"),
  ]);
  expect(mixedMailbox.uiCardReceipt).toBeNull();
  expect(mixedMailbox.uiCardReceipts).toBeNull();
});

it("resolves browser handback wake-up envelopes with and without reason while keeping quoted prose plain", () => {
  const withReason = [
    "[codexhost browser handback] User handed back tab collab:1 (https://github.com/login). Run 'codexhost browser snapshot' to inspect the latest page state and continue without repeating completed steps.",
    "Reason: Complete 2FA sign-in",
  ].join("\n");
  expect(resolveUserBubbleEnvelope([withReason]).browserHandback).toEqual({
    tabKey: "collab:1",
    url: "https://github.com/login",
    reason: "Complete 2FA sign-in",
  });

  const withoutReason =
    "[codexhost browser handback] User handed back tab collab:2 (http://localhost:3000/app). Run 'codexhost browser snapshot' to inspect the latest page state and continue without repeating completed steps.";
  expect(resolveUserBubbleEnvelope([withoutReason]).browserHandback).toEqual({
    tabKey: "collab:2",
    url: "http://localhost:3000/app",
  });

  expect(resolveUserBubbleEnvelope([`Note: ${withoutReason}`]).browserHandback).toBeUndefined();
});

it("strips trailing browser element blocks alongside response annotations without leaking protocol text", () => {
  const element: BrowserElementAnnotation = {
    id: "el-1",
    url: "https://example.com/settings",
    pageTitle: "Settings",
    selector: "#save-btn",
    tag: "button",
    domId: "save-btn",
    role: "button",
    accessibleName: "Save",
    text: "Save",
    attributes: { type: "submit" },
    rect: { x: 12, y: 24, width: 96, height: 32 },
    viewport: { width: 1440, height: 900 },
    note: "Increase contrast",
  };

  const combined = formatBrowserAnnotationsPrompt(
    composeAnnotatedMessage(
      [{ text: "Quote text", annotation: "Check layout" }],
      "Polish this CTA",
    ),
    [element],
  );
  const resolved = resolveUserBubbleEnvelope([combined]);
  expect(resolved.text).toBe("Polish this CTA");
  expect(resolved.browserAnnotations).toHaveLength(1);
  expect(resolved.browserAnnotations[0]).toMatchObject({
    url: element.url,
    selector: element.selector,
    note: element.note,
  });
  expect(userBubbleText(resolved.text)).toEqual({ copyText: "Polish this CTA" });

  const elementOnly = formatBrowserAnnotationsPrompt("", [element]);
  const resolvedOnly = resolveUserBubbleEnvelope([elementOnly]);
  expect(resolvedOnly.text).toBe("");
  expect(resolvedOnly.browserAnnotations).toHaveLength(1);
  expect(resolveUserBubbleEnvelope([combined.slice(0, -8), combined.slice(-8)])).toEqual(resolved);
  const quoted = resolveUserBubbleEnvelope([elementOnly, "more text"]);
  expect(quoted.browserAnnotations).toEqual([]);
  expect(quoted.text).toBe(elementOnly + "more text");
});
