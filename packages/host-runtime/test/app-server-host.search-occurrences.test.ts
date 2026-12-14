import { describe, expect, it, vi } from "vitest";
import { FakeHarnessSession } from "@codexhost/harness-adapter/testing";

import type { JsonObject } from "@codexhost/protocol-core";

import {
  createFixture,
  completePiTurn,
  requestId,
  startPiThread,
  startPiTurn,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

describe("AppServerHost external Thread occurrence search", () => {
  it("does not report complete results while resumed running history is unavailable", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      await completePiTurn(fixture, threadId, 2);
      const source = fixture.adapter.sessions[0];
      if (!source) throw new Error("Missing source Session");
      const snapshot = await source.readSnapshot();
      if (!snapshot.ok) throw new Error(snapshot.error.message);
      const open = fixture.adapter.open.bind(fixture.adapter);
      vi.spyOn(fixture.adapter, "open").mockImplementation(async (input) => {
        if (input.kind !== "resume") return open(input);
        return {
          ok: true,
          value: new FakeHarnessSession(
            fixture.adapter.harnessId,
            fixture.adapter.catalog,
            undefined,
            input.nativeRef,
            snapshot.value,
          ),
        };
      });
      const pending =
        Promise.withResolvers<
          Awaited<ReturnType<NonNullable<typeof fixture.adapter.readSnapshot>>>
        >();
      fixture.adapter.readSnapshot = vi.fn(() => pending.promise);
      writeRequest(fixture.desktopInput, {
        id: 900,
        method: "codexhost/settings/idle-release/set",
        params: { enabled: true, timeoutMinutes: 10 },
      });
      await fixture.collector.waitFor((message) => requestId(message, 900));
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      const turnId = await startPiTurn(fixture, threadId, 901);
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      writeRequest(fixture.desktopInput, {
        id: 902,
        method: "thread/searchOccurrences",
        params: { threadId, searchTerm: "answer" },
      });
      expect(await fixture.collector.waitFor((message) => requestId(message, 902))).toMatchObject({
        error: { code: -32076 },
      });
      pending.resolve(snapshot);
    } finally {
      await stopFixture(fixture);
      vi.useRealTimers();
    }
  });
  it("returns exact visible matches and a Turn cursor usable by native history", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) {
        throw new Error("Fake Pi Session was not opened");
      }
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      writeRequest(fixture.desktopInput, {
        id: 5,
        method: "thread/searchOccurrences",
        params: { threadId, searchTerm: "synthetic" },
      });
      const runningSearch = await fixture.collector.waitFor((message) => requestId(message, 5));
      expect(runningSearch).toMatchObject({
        result: { data: [{ snippet: "synthetic", turnId }], nextCursor: null },
      });
      session.appendText("needle needle");
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "thread/searchOccurrences",
        params: { threadId, searchTerm: "needle" },
      });
      const response = await fixture.collector.waitFor((message) => requestId(message, 3));
      expect(response).toMatchObject({
        result: {
          data: [
            { itemId: expect.any(String), snippet: "needle needle", turnId },
            { itemId: expect.any(String), snippet: "needle needle", turnId },
          ],
          nextCursor: null,
        },
      });

      const data = (response.result as JsonObject).data as JsonObject[];
      const turnCursor = data[0]?.turnCursor;
      if (typeof turnCursor !== "string") {
        throw new Error("Search result omitted its Turn cursor");
      }
      writeRequest(fixture.desktopInput, {
        id: 4,
        method: "thread/turns/list",
        params: { threadId, cursor: turnCursor, limit: 1, itemsView: "full" },
      });
      const history = await fixture.collector.waitFor((message) => requestId(message, 4));
      expect(history).toMatchObject({ result: { data: [{ id: turnId }] } });
      expect(fixture.official.stdin.read()?.toString() ?? "").not.toContain(
        "thread/searchOccurrences",
      );
    } finally {
      await stopFixture(fixture);
    }
  });

  it("reads idle-released threads cold without waking the adapter and rejects invalid params with -32602", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      await completePiTurn(fixture, threadId, 2);
      const source = fixture.adapter.sessions[0];
      if (!source) throw new Error("Missing source Session");
      const snapshot = await source.readSnapshot();
      if (!snapshot.ok) throw new Error(snapshot.error.message);
      const readSnapshotSpy = vi.fn(async () => snapshot);
      fixture.adapter.readSnapshot = readSnapshotSpy;
      const openSpy = vi.spyOn(fixture.adapter, "open");

      writeRequest(fixture.desktopInput, {
        id: 910,
        method: "codexhost/settings/idle-release/set",
        params: { enabled: true, timeoutMinutes: 10 },
      });
      await fixture.collector.waitFor((message) => requestId(message, 910));
      await vi.advanceTimersByTimeAsync(11 * 60_000);

      openSpy.mockClear();
      readSnapshotSpy.mockClear();
      writeRequest(fixture.desktopInput, {
        id: 911,
        method: "thread/searchOccurrences",
        params: { threadId, searchTerm: "synthetic" },
      });
      expect(await fixture.collector.waitFor((message) => requestId(message, 911))).toMatchObject({
        result: {
          data: [{ snippet: "synthetic" }],
          nextCursor: null,
        },
      });
      expect(readSnapshotSpy).toHaveBeenCalledTimes(1);
      expect(openSpy).not.toHaveBeenCalled();

      writeRequest(fixture.desktopInput, {
        id: 912,
        method: "thread/searchOccurrences",
        params: { threadId, searchTerm: 123 },
      });
      expect(await fixture.collector.waitFor((message) => requestId(message, 912))).toMatchObject({
        error: { code: -32602 },
      });

      writeRequest(fixture.desktopInput, {
        id: 913,
        method: "thread/searchOccurrences",
        params: { threadId, searchTerm: "synthetic", cursor: "not-a-valid-cursor" },
      });
      expect(await fixture.collector.waitFor((message) => requestId(message, 913))).toMatchObject({
        error: { code: -32602 },
      });
    } finally {
      await stopFixture(fixture);
      vi.useRealTimers();
    }
  });
});
