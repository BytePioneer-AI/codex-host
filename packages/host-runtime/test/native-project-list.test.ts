import { describe, expect, it } from "vitest";
import { ClientChannelRequestError } from "../src/client-channel-error.js";
import { listNativeProjects } from "../src/native-project-list.js";

describe("listNativeProjects", () => {
  it.each([
    { name: "-32601 method not found", code: -32601, message: "Method not found" },
    { name: "-32090 native unavailable", code: -32090, message: "Native channel unavailable" },
    {
      name: "-32600 unknown variant project/list",
      code: -32600,
      message:
        "Invalid request: unknown variant `project/list`, expected one of `initialize`, `thread/start`",
    },
    {
      name: "-32602 unknown variant project/list",
      code: -32602,
      message: "Invalid request: unknown variant `project/list`, expected one of `initialize`",
    },
    {
      name: "-32600 experimentalApi required",
      code: -32600,
      message: "project/list requires experimentalApi capability",
    },
    {
      name: "-32602 experimentalApi required",
      code: -32602,
      message: "project/list requires experimentalApi capability",
    },
  ])("returns undefined on first-page unsupported error ($name)", async ({ code, message }) => {
    await expect(
      listNativeProjects({
        request: async () => ({ error: { code, message } }),
      }),
    ).resolves.toBeUndefined();
  });

  it.each([
    { name: "unrelated -32600 error", code: -32600, message: "Invalid request: malformed params" },
    {
      name: "-32600 unknown variant for another method",
      code: -32600,
      message: "Invalid request: unknown variant `other/method`, expected one of `initialize`",
    },
    { name: "unrelated -32602 error", code: -32602, message: "Invalid params" },
    { name: "internal error", code: -32000, message: "Database error" },
  ])("throws ClientChannelRequestError on $name", async ({ code, message }) => {
    const error = await listNativeProjects({
      request: async () => ({ error: { code, message } }),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ClientChannelRequestError);
    expect(error).toMatchObject({ code, message });
  });

  it.each([
    {
      name: "-32600 unknown variant on subsequent page",
      code: -32600,
      message: "Invalid request: unknown variant `project/list`, expected one of `initialize`",
    },
    { name: "-32601 on subsequent page", code: -32601, message: "Method not found" },
  ])("throws ClientChannelRequestError for $name", async ({ code, message }) => {
    const error = await listNativeProjects({
      request: async (_method, params) =>
        params.cursor === null
          ? {
              result: {
                data: [{ id: "proj-1", name: "One", roots: [{ path: "/one" }] }],
                nextCursor: "page-2",
              },
            }
          : { error: { code, message } },
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ClientChannelRequestError);
    expect(error).toMatchObject({ code, message });
  });
});
