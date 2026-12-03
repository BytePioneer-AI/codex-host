import { describe, expect, it } from "vitest";

import {
  PEER_WATCH_NUDGE_METHOD,
  THREAD_WATCH_NOTICE_HEADER,
  formatThreadWatchNotice,
  parseThreadWatchNotice,
  peerWatchNudgeParamsSchema,
  type ThreadWatchNoticeEntry,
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
        threadId: "t-remote-1",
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
        "- [构建检查](thread://t-remote-1?hostId=remote-peer%3Agpu-box_1): completed",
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
