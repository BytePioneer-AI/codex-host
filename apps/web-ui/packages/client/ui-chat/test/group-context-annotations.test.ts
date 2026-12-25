import { describe, expect, it } from "vitest";
import {
  composeAnnotatedMessage,
  splitAnnotatedMessage,
  type ResponseAnnotation,
} from "@codexhost/shared-contracts/annotations";
import { THREAD_WATCH_NOTICE_HEADER } from "@codexhost/shared-contracts/constants";
import { formatScheduleDeliveryMessage } from "@codexhost/shared-contracts/schedules";
import type { ChatNode } from "../src/client/contract/chat-nodes.ts";
import { turnAnnotationsSource } from "../src/client/chat/turn-annotations.ts";
import { resolveUserBubbleEnvelope } from "../src/client/chat/user-bubble-text.ts";
import { messageDefinition } from "../src/client/conversation-nodes/message.ts";

const XML_ENTITY_MAP: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};

function serializeXmlText(text: string): string {
  return text.replace(/[&<>"]/gu, (ch) => XML_ENTITY_MAP[ch] ?? ch);
}

function packGroupEnvelope(
  roomTitle: string,
  you: string,
  entries: readonly {
    readonly seq: number;
    readonly from: string;
    readonly senderType: "user" | "agent";
    readonly content: string;
  }[],
): string {
  const body = entries
    .map(
      (entry) =>
        `<msg seq="${String(entry.seq)}" from="${serializeXmlText(entry.from)}" sender_type="${entry.senderType}">${serializeXmlText(entry.content)}</msg>`,
    )
    .join("\n");
  return `<codexhost_group room="${serializeXmlText(roomTitle)}" you="${serializeXmlText(you)}">\n<messages>\n${body}\n</messages>\n</codexhost_group>`;
}

function buildUserChatNode(
  text: string,
  options: { readonly kind?: "user" | "steering"; readonly seq?: number } = {},
): ChatNode<"user" | "steering"> {
  const kind = options.kind ?? "user";
  const seq = options.seq ?? 10;
  const baseState =
    kind === "steering"
      ? {
          kind: "steering" as const,
          messageId: `msg-${String(seq)}`,
          seq,
          time: 1_700_000_000_000,
          content: [{ type: "text" as const, text }],
          source: { kind: "user" as const },
        }
      : {
          kind: "user" as const,
          seq,
          time: 1_700_000_000_000,
          content: [{ type: "text" as const, text }],
          source: { kind: "user" as const },
        };
  const location = {
    kind: "turn" as const,
    turn: { turn: 1, status: "closed", data: undefined as never },
  };
  const viewNode = messageDefinition.buildViewNode({
    key: `${kind}:${String(seq)}`,
    id: `msg-${String(seq)}`,
    kind: "input-message",
    target: "chat",
    anchorSeq: seq,
    start: { event: { type: "user/message", seq }, location },
    matches: [],
    state: baseState,
  } as never);
  return viewNode as unknown as ChatNode<"user" | "steering">;
}

describe("resolveUserBubbleEnvelope", () => {
  it("preserves raw <codexhost_group> envelopes whose inner messages carry response annotations", () => {
    const annotations: readonly ResponseAnnotation[] = [
      {
        text: "15-suite memory benchmark summary",
        annotation: "Check regression",
        from: "Neon2",
        seq: 489,
      },
      { text: "Trajectory attribution breakdown", from: "Neon2", seq: 489 },
      { text: "Remaining 5 online RSI runs", from: "Neon2", seq: 489 },
    ];
    const body =
      "[@Neon2](group-member://532025a4-4098-4c19-a834-270c084100db) Please review and coordinate with neon.";
    const envelope = packGroupEnvelope("Research Sync", "Neon2", [
      {
        seq: 490,
        from: "user",
        senderType: "user",
        content: composeAnnotatedMessage(annotations, body),
      },
    ]);

    const resolved = resolveUserBubbleEnvelope([envelope]);
    expect(resolved.notice).toBeUndefined();
    expect(resolved.scheduleDelivery).toBeNull();
    expect(resolved.groupContext).not.toBeNull();
    expect(resolved.groupContext?.roomTitle).toBe("Research Sync");
    expect(resolved.groupContext?.messages).toHaveLength(1);
    expect(splitAnnotatedMessage(resolved.groupContext!.messages[0]!.content)).toEqual({
      annotations,
      body,
    });
  });

  it("preserves earlier annotated entries and annotation-only bodies inside group envelopes", () => {
    const earlierAnnotations: readonly ResponseAnnotation[] = [
      { text: "Earlier quoted claim", annotation: "Verify", from: "Astra", seq: 10 },
    ];
    const triggerAnnotations: readonly ResponseAnnotation[] = [
      { text: "Trigger quoted line", from: "Neon2", seq: 11 },
    ];
    const envelope = packGroupEnvelope("Dev Room", "Neon2", [
      {
        seq: 12,
        from: "user",
        senderType: "user",
        content: composeAnnotatedMessage(earlierAnnotations, "Check this earlier note."),
      },
      {
        seq: 13,
        from: "user",
        senderType: "user",
        content: composeAnnotatedMessage(triggerAnnotations, ""),
      },
    ]);

    const resolved = resolveUserBubbleEnvelope([envelope]);
    expect(resolved.groupContext?.messages).toHaveLength(2);
    expect(splitAnnotatedMessage(resolved.groupContext!.messages[0]!.content)).toEqual({
      annotations: earlierAnnotations,
      body: "Check this earlier note.",
    });
    expect(splitAnnotatedMessage(resolved.groupContext!.messages[1]!.content)).toEqual({
      annotations: triggerAnnotations,
      body: "",
    });
  });

  it("does not truncate ScheduledRunNotice or ThreadWatchNotice envelopes containing `## My request:`", () => {
    const scheduled = formatScheduleDeliveryMessage({
      id: "sched-1",
      runNumber: 4,
      name: "Daily Digest",
      prompt: "Section 1\n## My request:\nSummarize yesterday's changes.",
    });
    const resolvedSchedule = resolveUserBubbleEnvelope([scheduled]);
    expect(resolvedSchedule.scheduleDelivery).toEqual({
      id: "sched-1",
      runNumber: 4,
      name: "Daily Digest",
      prompt: "Section 1\n## My request:\nSummarize yesterday's changes.",
    });
    expect(resolvedSchedule.groupContext).toBeNull();

    const watchNotice = [
      THREAD_WATCH_NOTICE_HEADER,
      "- [Child Task](thread://child-1): completed. Summary included ## My request: follow-up",
    ].join("\n");
    const resolvedWatch = resolveUserBubbleEnvelope([watchNotice]);
    expect(resolvedWatch.notice).toHaveLength(1);
    expect(resolvedWatch.groupContext).toBeNull();
  });

  it("re-parses structured envelopes after stripping an outer annotation or Desktop request prefix", () => {
    const innerGroup = packGroupEnvelope("Dev Room", "Bot", [
      { seq: 5, from: "user", senderType: "user", content: "Check build status" },
    ]);
    const wrappedWithAnnotation = composeAnnotatedMessage(
      [{ text: "Outer quote", annotation: "Context" }],
      innerGroup,
    );
    const resolvedAnnotated = resolveUserBubbleEnvelope([wrappedWithAnnotation]);
    expect(resolvedAnnotated.groupContext?.roomTitle).toBe("Dev Room");
    expect(resolvedAnnotated.groupContext?.messages[0]?.content).toBe("Check build status");

    const wrappedWithDesktopHeader = `Context preamble\n## My request for Codex:\n${innerGroup}`;
    const resolvedDesktop = resolveUserBubbleEnvelope([wrappedWithDesktopHeader]);
    expect(resolvedDesktop.groupContext?.roomTitle).toBe("Dev Room");

    const scheduled = formatScheduleDeliveryMessage({
      id: "sched-2",
      runNumber: 2,
      name: "Nightly",
      prompt: "Run checks",
    });
    const resolvedPrefixedSchedule = resolveUserBubbleEnvelope([
      `Preamble\n## My request:\n${scheduled}`,
    ]);
    expect(resolvedPrefixedSchedule.scheduleDelivery?.name).toBe("Nightly");
  });

  it("keeps ordinary 1-on-1 annotated messages and Desktop request headers unchanged", () => {
    const annotations: readonly ResponseAnnotation[] = [
      { text: "keep the drain loop", annotation: "Why?" },
    ];
    const withBody = resolveUserBubbleEnvelope([
      composeAnnotatedMessage(annotations, "Explain this."),
    ]);
    expect(withBody.groupContext).toBeNull();
    expect(withBody.notice).toBeUndefined();
    expect(withBody.scheduleDelivery).toBeNull();
    expect(withBody.text).toBe("Explain this.");

    const withoutBody = resolveUserBubbleEnvelope([composeAnnotatedMessage(annotations, "")]);
    expect(withoutBody.text).toBe("");

    const desktopHeader = resolveUserBubbleEnvelope([
      "Context preamble\n## My request for Codex:\nShip it.",
    ]);
    expect(desktopHeader.text).toBe("Ship it.");
  });
});

describe("group wake turn annotation attribution", () => {
  it("resolves groupResponseAnnotations when exactly one user entry in the wake carries annotations", () => {
    const annotations: readonly ResponseAnnotation[] = [
      { text: "Latest user quote", annotation: "Address first", from: "Neon2", seq: 41 },
      { text: "Second quote", from: "Astra", seq: 42 },
    ];
    const agentQuotedBlock = composeAnnotatedMessage(
      [{ text: "Agent quoted example" }],
      "This should not override user annotations",
    );
    const envelope = packGroupEnvelope("Team Room", "Neon2", [
      { seq: 43, from: "user", senderType: "user", content: "Plain earlier context" },
      {
        seq: 44,
        from: "user",
        senderType: "user",
        content: composeAnnotatedMessage(annotations, "Please review"),
      },
      { seq: 45, from: "Astra", senderType: "agent", content: agentQuotedBlock },
    ]);

    const node = buildUserChatNode(envelope);
    expect(node.data.responseAnnotations).toBeUndefined();
    expect(node.data.groupResponseAnnotations).toEqual(annotations);

    const source = turnAnnotationsSource({
      getSnapshot: () => [node.data],
      subscribe: () => () => {},
    });
    expect(source.getSnapshot()).toEqual(annotations);
  });

  it("fails closed when multiple user entries in one group wake carry annotations", () => {
    const triggerAnnotations: readonly ResponseAnnotation[] = [
      { text: "Triggering message quote", from: "Neon2", seq: 40 },
    ];
    const laterUnrelatedAnnotations: readonly ResponseAnnotation[] = [
      { text: "Later message quote for another member", from: "Astra", seq: 41 },
    ];
    const envelope = packGroupEnvelope("Team Room", "Neon2", [
      {
        seq: 43,
        from: "user",
        senderType: "user",
        content: composeAnnotatedMessage(triggerAnnotations, "@Neon2 check item 1"),
      },
      {
        seq: 44,
        from: "user",
        senderType: "user",
        content: composeAnnotatedMessage(laterUnrelatedAnnotations, "@Astra check item 2"),
      },
    ]);

    const node = buildUserChatNode(envelope);
    expect(node.data.responseAnnotations).toBeUndefined();
    expect(node.data.groupResponseAnnotations).toBeUndefined();

    const source = turnAnnotationsSource({
      getSnapshot: () => [node.data],
      subscribe: () => () => {},
    });
    expect(source.getSnapshot()).toEqual([]);
  });

  it("preserves direct responseAnnotations for ordinary 1-on-1 messages", () => {
    const annotations: readonly ResponseAnnotation[] = [
      { text: "Direct quote", annotation: "Tighten" },
    ];
    const node = buildUserChatNode(composeAnnotatedMessage(annotations, "Update this"));
    expect(node.data.responseAnnotations).toEqual(annotations);
    expect(node.data.groupResponseAnnotations).toBeUndefined();

    const source = turnAnnotationsSource({
      getSnapshot: () => [node.data],
      subscribe: () => () => {},
    });
    expect(source.getSnapshot()).toEqual(annotations);
  });
});
