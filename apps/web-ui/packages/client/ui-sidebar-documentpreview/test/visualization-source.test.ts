import { expect, it } from "vitest";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { readVisualization } from "../src/client/html/visualization-source.ts";

const session = "chart" as SessionId;
const path = "plot.html";
const stat = { absolutePath: "/work/plot.html", version: "one", bytes: 300_000 };

it("reads the complete visualization or discards it if the file changes between pages", async () => {
  const data = new Uint8Array(stat.bytes);
  data.set([9, 8, 7], data.length - 3);
  let change = false;
  let current = stat;
  let replaceOnLastPage = false;
  const files: Parameters<typeof readVisualization>[0] = {
    stat: async () => ({ ok: true, value: current }),
    readBytes: async (id, file, { range }) => {
      expect([id, file]).toEqual([session, path]);
      const offset = range?.offset ?? 0;
      const bytes = data.slice(offset, offset + (range?.length ?? data.length));
      if (replaceOnLastPage && offset > 0) current = { ...stat, version: "two" };
      return {
        ok: true,
        value: {
          ...stat,
          version: change && offset > 0 ? "two" : stat.version,
          offset,
          data: bytes,
          eof: offset + bytes.length === data.length,
        },
      };
    },
  };
  const signal = new AbortController().signal;
  const result = await readVisualization(files, session, path, signal);
  expect(result).toHaveLength(data.length);
  expect(result.slice(-3)).toEqual(new Uint8Array([9, 8, 7]));
  change = true;
  expect(await readVisualization(files, session, path, signal)).toBe("changed");
  // The file can change after the last page captured its metadata but before reading the bytes.
  change = false;
  replaceOnLastPage = true;
  expect(await readVisualization(files, session, path, signal)).toBe("changed");
});

it("rejects oversize and cancelled reads before requesting file bytes", async () => {
  const files: Parameters<typeof readVisualization>[0] = {
    stat: async () => ({ ok: true, value: { ...stat, bytes: 1_000_001 } }),
    readBytes: async () => {
      throw new Error("unexpected read");
    },
  };
  const controller = new AbortController();
  expect(await readVisualization(files, session, path, controller.signal)).toBe("tooLarge");
  controller.abort();
  await expect(readVisualization(files, session, path, controller.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
});
