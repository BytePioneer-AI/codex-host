import { expect, it } from "vitest";
import {
  formatThreadWatchAllNotice,
  parseThreadWatchAllNotice,
  formatThreadWatchNotice,
  parseThreadWatchNotice,
  type ThreadWatchAllNotice,
} from "../src/index.js";
it("round trips member observations and rejects other or inconsistent notices", () => {
  const notice: ThreadWatchAllNotice = {
    watchSetId: "set-3",
    reason: "memberNeedsInput",
    completedCount: 1,
    members: [
      {
        label: "Local",
        threadId: "a",
        state: "completed",
        lastObservedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        label: "Peer",
        hostId: "remote-peer:lab",
        threadId: "a",
        turnId: "t",
        interactionId: "q",
        state: "needsInput",
        note: "answer\nneeded\u2028here\u2029now",
        lastObservedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };
  const text = formatThreadWatchAllNotice(notice);
  expect(parseThreadWatchAllNotice(text)).toEqual(notice);
  expect(parseThreadWatchNotice(text)).toBeUndefined();
  for (const invalid of [
    text.replace("1/2", "2/2"),
    text.replace("memberNeedsInput", "memberFailed"),
    text.replace('"interactionId":"q"', '"interactionId":null'),
    text.replace("remote-peer%3Alab", "%XX"),
    text + "\nextra",
    text + "\n",
    text.replace("Local", "Loc\ral"),
    text.replace("answer", "ans\nwer"),
    formatThreadWatchNotice([{ label: "A", threadId: "a", outcome: "completed" }]),
  ])
    expect(parseThreadWatchAllNotice(invalid)).toBeUndefined();
});
