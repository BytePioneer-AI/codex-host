import { afterEach, describe, expect, it, vi } from "vitest";
import { RoleRequestError, setThreadRole } from "../src/client/roles.ts";

describe("setThreadRole", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts codexhost/roles/setThread and returns the confirmed roleSnapshot", async () => {
    const snapshot = {
      slug: "reviewer",
      name: "Reviewer",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
    };
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        method?: string;
        payload?: { args?: Record<string, unknown> };
      };
      expect(body.method).toBe("codexhost/roles/setThread");
      expect(body.payload?.args).toEqual({ sessionId: "thr-1", roleSlug: "reviewer" });
      return {
        ok: true,
        status: 200,
        json: async () => ({ result: { ok: true, value: { roleSnapshot: snapshot } } }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(setThreadRole("thr-1", "reviewer")).resolves.toEqual(snapshot);
    expect(fetchMock).toHaveBeenCalledWith(
      "api/codexhost/roles/setThread",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("supports clearing the role with null and preserves server RPC error codes", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ result: { ok: true, value: { roleSnapshot: null } } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          result: {
            ok: false,
            error: {
              code: "roles/unsupported",
              message: "The remote peer does not support switching Roles in place yet.",
            },
          },
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    await expect(setThreadRole("thr-1", null)).resolves.toBeNull();
    await expect(setThreadRole("web-remote:abc", "reviewer")).rejects.toMatchObject({
      name: "Error",
      code: "roles/unsupported",
      message: "The remote peer does not support switching Roles in place yet.",
    });
    expect(RoleRequestError).toBeTypeOf("function");
  });
});
