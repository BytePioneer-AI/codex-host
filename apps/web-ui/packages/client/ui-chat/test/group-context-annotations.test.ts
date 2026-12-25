// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  composeAnnotatedMessage,
  type ResponseAnnotation,
} from "@codexhost/shared-contracts/annotations";
import { formatScheduleDeliveryMessage } from "@codexhost/shared-contracts/schedules";
import { THREAD_WATCH_NOTICE_HEADER } from "@codexhost/shared-contracts/constants";
import type { ChatNode } from "../src/client/contract/chat-nodes.ts";
import type { ChatNodeStore } from "../src/client/contract/snapshot.ts";
import type { ChatViewSlotProps } from "../src/client/contract/slots.ts";
import { PendingSteeringBubble, UserMessageNodeView } from "../src/client/chat/MessageItem.tsx";
import { useTurnAnnotations } from "../src/client/chat/turn-annotations.ts";
import { messageDefinition } from "../src/client/conversation-nodes/message.ts";
import en from "../src/client/locales/en.json";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = ((key: string, params?: Record<string, unknown>) => {
  const raw = (en as Record<string, string>)[key] ?? key;
  if (!params) return raw;
  return raw.replace(/\{(\w+)\}/gu, (_, name: string) => String(params[name] ?? ""));
}) as ChatViewSlotProps["t"];

function escapeGroupXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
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
        `<msg seq="${String(entry.seq)}" from="${escapeGroupXml(entry.from)}" sender_type="${entry.senderType}">${escapeGroupXml(entry.content)}</msg>`,
    )
    .join("\n");
  return `<codexhost_group room="${escapeGroupXml(roomTitle)}" you="${escapeGroupXml(you)}">\n<messages>\n${body}\n</messages>\n</codexhost_group>`;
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

function renderUserNode(node: ChatNode<"user" | "steering">) {
  return createElement(UserMessageNodeView, {
    node,
    renderMessageImages: () => null,
    useProjection: (() => undefined) as never,
    t,
  } as never);
}

describe("group annotated messages in 1-on-1 thread views", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders GroupContextMessage with all annotation chips instead of truncating the envelope", async () => {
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
    const annotated = composeAnnotatedMessage(
      annotations,
      "[@Neon2](group-member://532025a4-4098-4c19-a834-270c084100db) Please review and coordinate with neon.",
    );
    const envelope = packGroupEnvelope("Research Sync", "Neon2", [
      { seq: 490, from: "user", senderType: "user", content: annotated },
    ]);
    const node = buildUserChatNode(envelope);

    await act(async () => {
      root.render(renderUserNode(node));
    });

    const card = host.querySelector("[data-group-context-message]");
    expect(card).not.toBeNull();
    // Annotations render inside GroupContextMessage, never duplicated above it.
    expect(host.querySelector("[data-message-annotations]")).toBeNull();
    const chips = host.querySelectorAll(
      "[data-group-context-annotations] [data-response-annotation]",
    );
    expect(chips).toHaveLength(3);
    expect(chips[0]?.textContent).toContain("Neon2 · #489");
    expect(chips[0]?.textContent).toContain("15-suite memory benchmark summary");
    expect(
      host.querySelector("[data-group-mention='532025a4-4098-4c19-a834-270c084100db']")
        ?.textContent,
    ).toBe("@Neon2");
    expect(card?.textContent).toContain("Please review and coordinate with neon.");
    expect(host.textContent).not.toContain("</msg>");
    expect(host.textContent).not.toContain("</messages>");
    expect(host.textContent).not.toContain("</codexhost_group>");
    expect(host.textContent).not.toContain("group-member://");
  });

  it("preserves earlier annotated entries, annotation-only bodies, and pending steering group envelopes", async () => {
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
    const node = buildUserChatNode(envelope, { kind: "steering" });

    await act(async () => {
      root.render(renderUserNode(node));
    });

    expect(host.querySelector("[data-group-context-message]")).not.toBeNull();
    expect(
      host.querySelectorAll("[data-group-context-annotations] [data-response-annotation]"),
    ).toHaveLength(1);

    const toggle = host.querySelector("button[aria-expanded='false']") as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle!.click();
    });
    expect(
      host.querySelectorAll("[data-group-context-annotations] [data-response-annotation]"),
    ).toHaveLength(2);
    expect(host.textContent).toContain("Earlier quoted claim");

    // Pending steering bubble must also parse the group envelope cleanly without duplicate chips.
    await act(async () => {
      root.render(
        createElement(PendingSteeringBubble, {
          content: [{ type: "text", text: envelope }],
          renderMessageImages: () => null,
          t,
        }),
      );
    });
    expect(host.querySelector("[data-group-context-message]")).not.toBeNull();
    expect(host.querySelector("[data-message-annotations]")).toBeNull();
    expect(host.textContent).not.toContain("</codexhost_group>");
  });

  it("does not truncate ScheduledRunNotice or ThreadWatchNotice envelopes containing `## My request:`", async () => {
    const scheduled = formatScheduleDeliveryMessage({
      id: "sched-1",
      runNumber: 4,
      name: "Daily Digest",
      prompt: "Section 1\n## My request:\nSummarize yesterday's changes.",
    });
    await act(async () => {
      root.render(renderUserNode(buildUserChatNode(scheduled)));
    });
    expect(host.querySelector("[data-scheduled-run-notice]")).not.toBeNull();
    expect(host.textContent).toContain("Daily Digest");

    const watchNotice = [
      THREAD_WATCH_NOTICE_HEADER,
      "- [Child Task](thread://child-1): completed. Summary included ## My request: follow-up",
    ].join("\n");
    await act(async () => {
      root.render(renderUserNode(buildUserChatNode(watchNotice)));
    });
    expect(host.querySelector("[data-thread-watch-notice]")).not.toBeNull();
  });

  it("keeps ordinary 1-on-1 annotated messages and Desktop request headers unchanged", async () => {
    const annotations: readonly ResponseAnnotation[] = [
      { text: "keep the drain loop", annotation: "Why?" },
    ];
    const withBody = buildUserChatNode(composeAnnotatedMessage(annotations, "Explain this."));
    await act(async () => {
      root.render(renderUserNode(withBody));
    });
    expect(host.querySelector("[data-group-context-message]")).toBeNull();
    expect(
      host.querySelectorAll("[data-message-annotations] [data-response-annotation]"),
    ).toHaveLength(1);
    expect(host.querySelector("[data-user-bubble]")?.textContent).toBe("Explain this.");

    const withoutBody = buildUserChatNode(composeAnnotatedMessage(annotations, ""));
    await act(async () => {
      root.render(renderUserNode(withoutBody));
    });
    expect(
      host.querySelectorAll("[data-message-annotations] [data-response-annotation]"),
    ).toHaveLength(1);
    expect(host.querySelector("[data-user-bubble]")).toBeNull();

    const desktopHeader = buildUserChatNode("Context preamble\n## My request for Codex:\nShip it.");
    await act(async () => {
      root.render(renderUserNode(desktopHeader));
    });
    expect(host.querySelector("[data-user-bubble]")?.textContent).toBe("Ship it.");
  });

  it("exposes group wake user annotations to useTurnAnnotations without setting responseAnnotations", async () => {
    const firstAnnotations: readonly ResponseAnnotation[] = [
      { text: "Earlier user quote", from: "Neon2", seq: 40 },
    ];
    const latestAnnotations: readonly ResponseAnnotation[] = [
      { text: "Latest user quote", annotation: "Address first", from: "Neon2", seq: 41 },
      { text: "Second quote", from: "Astra", seq: 42 },
    ];
    const agentQuotedBlock = composeAnnotatedMessage(
      [{ text: "Agent quoted example" }],
      "This should not override user annotations",
    );
    const envelope = packGroupEnvelope("Team Room", "Neon2", [
      {
        seq: 43,
        from: "user",
        senderType: "user",
        content: composeAnnotatedMessage(firstAnnotations, "First ask"),
      },
      {
        seq: 44,
        from: "user",
        senderType: "user",
        content: composeAnnotatedMessage(latestAnnotations, "Second ask"),
      },
      {
        seq: 45,
        from: "Astra",
        senderType: "agent",
        content: agentQuotedBlock,
      },
    ]);

    const node = buildUserChatNode(envelope);
    expect(node.data.responseAnnotations).toBeUndefined();
    expect(node.data.groupResponseAnnotations).toEqual(latestAnnotations);

    const store = {
      turnDataSource: () => ({
        getSnapshot: () => [node.data],
        subscribe: () => () => {},
      }),
    } as unknown as ChatNodeStore;

    let resolved: readonly ResponseAnnotation[] = [];
    function Probe() {
      resolved = useTurnAnnotations(store, 1);
      return null;
    }

    await act(async () => {
      root.render(createElement(Probe));
    });
    expect(resolved).toEqual(latestAnnotations);
  });
});
