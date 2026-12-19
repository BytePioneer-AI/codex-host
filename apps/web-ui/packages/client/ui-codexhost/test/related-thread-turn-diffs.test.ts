import { afterEach, describe, expect, it, vi } from "vitest";
import type { RelatedThreadTarget, RelatedThreadTurn } from "@codexhost/shared-contracts";
import { loadRelatedTurnDiffs } from "../src/client/related-threads/RelatedThreadTranscriptBody.tsx";

const target: RelatedThreadTarget = {
  hostId: "local",
  parentId: "parent-1",
  childId: "child-1",
  kind: "sidechat",
};

const turns: RelatedThreadTurn[] = [
  { id: "turn-1", status: "completed", items: [] },
  { id: "turn-2", status: "completed", items: [] },
];

function stubRpc(result: unknown): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(
    async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ result }),
      }) as Response,
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("related thread turn diff loading", () => {
  it("maps a displayed turn number onto its source turn id and forwards the target and path", async () => {
    const diffs = [{ path: "src/a.ts", oldText: "old", newText: "new" }];
    const fetchMock = stubRpc({ ok: true, value: { diffs } });

    await expect(loadRelatedTurnDiffs(target, turns, 2, "src/a.ts")).resolves.toEqual(diffs);

    const call = fetchMock.mock.calls[0];
    expect(call?.[0]).toBe("api/codexhost/relatedThreads/turnDiffs");
    const body = JSON.parse(String((call?.[1] as RequestInit | undefined)?.body)) as {
      method: string;
      payload: { args: Record<string, unknown> };
    };
    expect(body.method).toBe("codexhost/relatedThreads/turnDiffs");
    expect(body.payload.args).toEqual({
      ...target,
      turnId: "turn-2",
      path: "src/a.ts",
    });
  });

  it.each([0, 3])("rejects a missing displayed turn %i without issuing a request", async (turn) => {
    const fetchMock = stubRpc({ ok: true, value: { diffs: [] } });
    await expect(loadRelatedTurnDiffs(target, turns, turn)).rejects.toThrow(
      "This Turn is not available in the related Thread viewer.",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces the server's read-only failure message for the diff card error state", async () => {
    const message =
      "This Side Chat's inherited history boundary is unknown, so its file diffs cannot be read safely.";
    stubRpc({
      ok: false,
      error: { code: "related-thread/body-unavailable", message },
    });
    await expect(loadRelatedTurnDiffs(target, turns, 1)).rejects.toMatchObject({
      name: "RelatedThreadsApiError",
      code: "related-thread/body-unavailable",
      message,
    });
  });
});
