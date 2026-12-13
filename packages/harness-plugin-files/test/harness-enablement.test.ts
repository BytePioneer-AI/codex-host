import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, it } from "vitest";
import { HarnessEnablementStore } from "../src/index.js";

it("serializes single-file writes across store instances and preserves v1 fields", async () => {
  const data = await mkdtemp(path.join(tmpdir(), "harness-enablement-"));
  const file = path.join(data, "harness-enablement.json");
  const environment = { CODEXHOST_DATA_DIR: data };
  const store = new HarnessEnablementStore(environment);
  try {
    expect(await store.read()).toEqual({ version: 1, disabledIds: [] });
    await writeFile(file, JSON.stringify({ version: 1, disabledIds: [], future: ["kept"] }));
    await Promise.all([
      store.set("sample-agent", false),
      new HarnessEnablementStore(environment).set("other-agent", false),
    ]);
    expect((await store.read()).disabledIds).toEqual(["other-agent", "sample-agent"]);
    await store.set("sample-agent", true);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      version: 1,
      disabledIds: ["other-agent"],
      future: ["kept"],
    });
    const unsupported = '{"version":2,"disabledIds":[]}';
    await writeFile(file, unsupported);
    await expect(store.set("other-agent", true)).rejects.toThrow("unsupported version");
    expect(await readFile(file, "utf8")).toBe(unsupported);
    expect(await readdir(data)).toEqual(["harness-enablement.json"]);
  } finally {
    await unlink(file);
    await rmdir(data);
  }
});
