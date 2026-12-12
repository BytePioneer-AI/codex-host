import { describe, expect, it } from "vitest";

import type { JsonObject } from "@codexhost/protocol-core";

import {
  createFixture,
  requestId,
  startPiThread,
  startPiTurn,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

describe("AppServerHost external Thread occurrence search", () => {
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
});
