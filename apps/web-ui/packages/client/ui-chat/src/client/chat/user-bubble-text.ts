interface QuestionReply {
  question: string;
  answer: string;
}

/** Recognize only a complete native async reply. Never hide part of a pasted example. */
export function userBubbleText(text: string): { copyText: string; replies?: QuestionReply[] } {
  const plain = { copyText: text };
  const body =
    /^\s*<send_user_message_question_reply>([\s\S]*)<\/send_user_message_question_reply>\s*$/u.exec(
      text,
    )?.[1];
  if (!body) return plain;
  try {
    const entries: unknown = JSON.parse(body);
    if (!Array.isArray(entries) || !entries.length) return plain;
    const replies: QuestionReply[] = [];
    for (const entry of entries) {
      if (
        typeof entry?.questionItemId !== "string" ||
        typeof entry.question !== "string" ||
        !entry.question.trim() ||
        typeof entry.answer !== "string" ||
        !entry.answer.trim()
      )
        return plain;
      const id: unknown = JSON.parse(entry.questionItemId);
      if (
        !Array.isArray(id) ||
        id.length !== 3 ||
        id[0] !== "request_user_input_async" ||
        typeof id[1] !== "string" ||
        !id[1] ||
        !Number.isSafeInteger(id[2]) ||
        id[2] < 0
      )
        return plain;
      replies.push({ question: entry.question, answer: entry.answer });
    }
    return {
      replies,
      copyText: replies.map(({ question, answer }) => `${question}\n${answer}`).join("\n\n"),
    };
  } catch {
    return plain;
  }
}
