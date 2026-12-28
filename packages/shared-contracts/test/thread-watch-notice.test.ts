import { describe, expect, it } from "vitest";

import {
  PEER_WATCH_NUDGE_METHOD,
  THREAD_WATCH_NOTICE_HEADER,
  THREAD_WATCH_SET_MEMBER_OUTCOMES,
  THREAD_WATCH_SET_REASONS,
  formatThreadWatchNotice,
  parseThreadWatchNotice,
  parseThreadWatchNoticeSections,
  peerWatchNudgeParamsSchema,
  type ThreadWatchNoticeEntry,
  type ThreadWatchSetReason,
} from "../src/index.js";

const entries: ThreadWatchNoticeEntry[] = [
  { threadId: "t-1", label: "审查最近PR · 委派", outcome: "completed" },
  {
    threadId: "t-2",
    label: "t-2",
    outcome: "timedOut",
    note: "Run 'codexhost thread watch' again to keep waiting.",
  },
];

describe("thread watch notice", () => {
  it("formats Markdown thread links under a fixed header", () => {
    expect(formatThreadWatchNotice(entries)).toBe(
      [
        THREAD_WATCH_NOTICE_HEADER,
        "",
        "- [审查最近PR · 委派](thread://t-1): completed",
        "- [t-2](thread://t-2): timedOut. Run 'codexhost thread watch' again to keep waiting.",
      ].join("\n"),
    );
  });

  it("round-trips formatted entries", () => {
    expect(parseThreadWatchNotice(formatThreadWatchNotice(entries))).toEqual(entries);
  });

  it("keeps labels and notes on one parseable line", () => {
    const text = formatThreadWatchNotice([
      {
        threadId: "t-3",
        label: "a [b]\nc",
        outcome: "interrupted",
        note: "first\nsecond",
      },
    ]);
    expect(parseThreadWatchNotice(text)).toEqual([
      {
        threadId: "t-3",
        label: "a b c",
        outcome: "interrupted",
        note: "first second",
      },
    ]);
  });

  it("rejects other text", () => {
    expect(parseThreadWatchNotice("hello")).toBeUndefined();
    expect(parseThreadWatchNotice(THREAD_WATCH_NOTICE_HEADER)).toBeUndefined();
    expect(
      parseThreadWatchNotice(`${THREAD_WATCH_NOTICE_HEADER}\n\n- [a](thread://t): done`),
    ).toBeUndefined();
    expect(
      parseThreadWatchNotice(
        `${THREAD_WATCH_NOTICE_HEADER}\n\n- [a](thread://t): completed\nextra text`,
      ),
    ).toBeUndefined();
  });

  it("formats and round-trips cross-host watch notices with encoded hostId", () => {
    const remoteEntries: ThreadWatchNoticeEntry[] = [
      {
        hostId: "remote-peer:gpu-box_1",
        threadId: "t-remote-1）(%!.",
        label: "构建检查",
        outcome: "completed",
      },
      {
        hostId: "remote-peer:node-b",
        threadId: "t-remote-2",
        label: "t-remote-2",
        outcome: "needsInput",
        note: "Waiting for an answer.",
      },
    ];
    const formatted = formatThreadWatchNotice(remoteEntries);
    expect(formatted).toBe(
      [
        THREAD_WATCH_NOTICE_HEADER,
        "",
        "- [构建检查](thread://t-remote-1%EF%BC%89%28%25%21%2E?hostId=remote-peer%3Agpu-box_1): completed",
        "- [t-remote-2](thread://t-remote-2?hostId=remote-peer%3Anode-b): needsInput. Waiting for an answer.",
      ].join("\n"),
    );
    expect(parseThreadWatchNotice(formatted)).toEqual(remoteEntries);
  });

  it("rejects malformed or extraneous query parameters in thread watch notices", () => {
    for (const bad of [
      `${THREAD_WATCH_NOTICE_HEADER}\n\n- [a](thread://t?foo=bar): completed`,
      `${THREAD_WATCH_NOTICE_HEADER}\n\n- [a](thread://t?hostId=remote-peer%3Ab&extra=1): completed`,
      `${THREAD_WATCH_NOTICE_HEADER}\n\n- [a](thread://t?hostId=): completed`,
      `${THREAD_WATCH_NOTICE_HEADER}\n\n- [a](thread://t?hostId=%E0%A4%A): completed`,
      `${THREAD_WATCH_NOTICE_HEADER}\n\n- [a](thread://t?hostId=%20): completed`,
    ]) {
      expect(parseThreadWatchNotice(bad)).toBeUndefined();
      expect(parseThreadWatchNoticeSections(bad)).toBeUndefined();
    }
  });

  it("parses watch-set notices with and without blank lines around the summary", () => {
    const compact = [
      THREAD_WATCH_NOTICE_HEADER,
      "Watch set 604cbbaa-c047-4134-a1f9-d2b1f09bd28a: allCompleted (2/2 completed).",
      "- [analyze-hermes-markdown-platform](thread://7d4f2eb5-c621-453b-a718-630eeabb559e): completed",
      "- [review-pr-2139](thread://11f3ead7-0069-43fe-b1ea-2eed9afa55f0): completed",
    ].join("\n");
    const spaced = [
      THREAD_WATCH_NOTICE_HEADER,
      "",
      "Watch set 604cbbaa-c047-4134-a1f9-d2b1f09bd28a: allCompleted (2/2 completed).",
      "",
      "- [analyze-hermes-markdown-platform](thread://7d4f2eb5-c621-453b-a718-630eeabb559e): completed",
      "- [review-pr-2139](thread://11f3ead7-0069-43fe-b1ea-2eed9afa55f0): completed",
    ].join("\n");
    const expected = [
      {
        kind: "watchSet",
        watchSet: {
          watchSetId: "604cbbaa-c047-4134-a1f9-d2b1f09bd28a",
          reason: "allCompleted",
          completedCount: 2,
          totalCount: 2,
        },
        entries: [
          {
            threadId: "7d4f2eb5-c621-453b-a718-630eeabb559e",
            label: "analyze-hermes-markdown-platform",
            outcome: "completed",
          },
          {
            threadId: "11f3ead7-0069-43fe-b1ea-2eed9afa55f0",
            label: "review-pr-2139",
            outcome: "completed",
          },
        ],
      },
    ];
    expect(parseThreadWatchNoticeSections(compact)).toEqual(expected);
    expect(parseThreadWatchNoticeSections(spaced)).toEqual(expected);
    expect(parseThreadWatchNotice(compact)).toBeUndefined();
  });

  it.each(THREAD_WATCH_SET_REASONS)(
    "parses watch-set settlement reason %s",
    (reason: ThreadWatchSetReason) => {
      const completed = reason === "allCompleted" ? 1 : 0;
      const outcome = reason === "allCompleted" ? "completed" : "running";
      const text = formatThreadWatchNotice(
        [{ threadId: "t-1", label: "worker-1", outcome }],
        `Watch set ws-1: ${reason} (${completed}/1 completed).`,
      );
      expect(parseThreadWatchNoticeSections(text)).toEqual([
        {
          kind: "watchSet",
          watchSet: {
            watchSetId: "ws-1",
            reason,
            completedCount: completed,
            totalCount: 1,
          },
          entries: [{ threadId: "t-1", label: "worker-1", outcome }],
        },
      ]);
    },
  );

  it("parses all watch-set member outcomes, notes, and cross-host links", () => {
    const memberEntries = THREAD_WATCH_SET_MEMBER_OUTCOMES.map((outcome, index) => ({
      threadId: `t-${index + 1}`,
      label: `worker-${index + 1}`,
      outcome,
      ...(index === 1 ? { hostId: "remote-peer:gpu-box_1" } : {}),
      ...(outcome === "needsInput"
        ? {
            note: "Read the question with `codexhost thread read t-4 --host remote-peer:gpu-box_1` and answer with `codexhost thread answer t-4 --interaction q-1 --answers-file <file>`.",
          }
        : {}),
    }));
    const text = formatThreadWatchNotice(
      memberEntries,
      `Watch set ws-all-states: memberNeedsInput (1/${memberEntries.length} completed).`,
    );
    expect(parseThreadWatchNoticeSections(text)).toEqual([
      {
        kind: "watchSet",
        watchSet: {
          watchSetId: "ws-all-states",
          reason: "memberNeedsInput",
          completedCount: 1,
          totalCount: memberEntries.length,
        },
        entries: memberEntries,
      },
    ]);
  });

  it("parses combined single-watch and watch-set deliveries in one message", () => {
    const combined = [
      formatThreadWatchNotice([
        { threadId: "t-single", label: "review-pr-2138", outcome: "completed" },
      ]),
      formatThreadWatchNotice(
        [
          { threadId: "t-a", label: "analyze", outcome: "completed" },
          {
            threadId: "t-b",
            hostId: "remote-peer:node-b",
            label: "build",
            outcome: "failed",
          },
        ],
        "Watch set ws-combo: memberFailed (1/2 completed).",
      ),
    ].join("\n\n");
    expect(parseThreadWatchNoticeSections(combined)).toEqual([
      {
        kind: "watches",
        entries: [{ threadId: "t-single", label: "review-pr-2138", outcome: "completed" }],
      },
      {
        kind: "watchSet",
        watchSet: {
          watchSetId: "ws-combo",
          reason: "memberFailed",
          completedCount: 1,
          totalCount: 2,
        },
        entries: [
          { threadId: "t-a", label: "analyze", outcome: "completed" },
          {
            threadId: "t-b",
            hostId: "remote-peer:node-b",
            label: "build",
            outcome: "failed",
          },
        ],
      },
    ]);
    expect(parseThreadWatchNotice(combined)).toBeUndefined();
  });

  it("rejects malformed watch-set notices and mailbox-prefixed turns", () => {
    for (const bad of [
      `${THREAD_WATCH_NOTICE_HEADER}\nWatch set ws-1: unknownReason (1/1 completed).\n- [a](thread://t): completed`,
      `${THREAD_WATCH_NOTICE_HEADER}\nWatch set ws-1: allCompleted (2/1 completed).\n- [a](thread://t): completed`,
      `${THREAD_WATCH_NOTICE_HEADER}\nWatch set ws-1: allCompleted (1/2 completed).\n- [a](thread://t): completed`,
      `${THREAD_WATCH_NOTICE_HEADER}\nWatch set ws-1: allCompleted (0/0 completed).`,
      `${THREAD_WATCH_NOTICE_HEADER}\n- [a](thread://t): completed\nWatch set ws-1: allCompleted (1/1 completed).`,
      `${THREAD_WATCH_NOTICE_HEADER}\nWatch set ws-1: allCompleted (1/1 completed).\nWatch set ws-2: allCompleted (1/1 completed).\n- [a](thread://t): completed`,
      `${THREAD_WATCH_NOTICE_HEADER}\n\n- [a](thread://t): running`,
      `${THREAD_WATCH_NOTICE_HEADER}\n\n- [a](thread://t): pending`,
      `${THREAD_WATCH_NOTICE_HEADER}\n\n- [a](thread://t): cancelled`,
      `${THREAD_WATCH_NOTICE_HEADER}\n\n- [a](thread://t): completed\n\n${THREAD_WATCH_NOTICE_HEADER}`,
      `[codexhost mailbox] Messages sent to you while you were busy, oldest first:\n\n--- From [a](thread://a), sent 1 s ago ---\nhi\n\n${THREAD_WATCH_NOTICE_HEADER}\nWatch set ws-1: allCompleted (1/1 completed).\n- [a](thread://t): completed`,
    ]) {
      expect(parseThreadWatchNoticeSections(bad)).toBeUndefined();
    }
  });
});

describe("peer watch nudge contract", () => {
  it("validates remote-peer hostId and optional threadId strictly", () => {
    expect(PEER_WATCH_NUDGE_METHOD).toBe("codexhost/peer/watch-nudge");
    expect(peerWatchNudgeParamsSchema.parse({ hostId: "remote-peer:peer-b" })).toEqual({
      hostId: "remote-peer:peer-b",
    });
    expect(
      peerWatchNudgeParamsSchema.parse({ hostId: "remote-peer:peer-b", threadId: "t-1" }),
    ).toEqual({
      hostId: "remote-peer:peer-b",
      threadId: "t-1",
    });
    expect(peerWatchNudgeParamsSchema.safeParse({ hostId: "local" }).success).toBe(false);
    expect(peerWatchNudgeParamsSchema.safeParse({ hostId: "remote-ssh:box" }).success).toBe(false);
    expect(
      peerWatchNudgeParamsSchema.safeParse({ hostId: "remote-peer:peer-b", threadId: "" }).success,
    ).toBe(false);
    expect(
      peerWatchNudgeParamsSchema.safeParse({ hostId: "remote-peer:peer-b", extra: true }).success,
    ).toBe(false);
  });
});
