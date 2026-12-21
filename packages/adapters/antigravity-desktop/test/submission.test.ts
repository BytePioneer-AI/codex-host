import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { dataRoot, transcriptPath } from "../src/paths.js";
import { discardAbandonedPreparations, submission } from "../src/submission.js";

// Pause the failed writer at the filesystem boundary while another process recovers.
const pause = vi.hoisted(() => ({ beforeWrite: undefined as (() => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async writeFile(...args: Parameters<typeof fs.writeFile>) {
      const resume = pause.beforeWrite;
      pause.beforeWrite = undefined;
      await resume?.();
      return fs.writeFile(...args);
    },
  };
});

it.each(["before", "after"])(
  "preserves acceptance %s the Sidecar records a transport failure",
  async (when) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "agd-recovery-")));
    try {
      const starts = join(dataRoot(home), "starts");
      await mkdir(starts, { recursive: true });
      const requestId = randomUUID();
      const conversationId = randomUUID();
      const entry = submission(home, { cwd: home, conversationId, text: "again" }, randomUUID());
      const writer = await entry.reserve(requestId, randomUUID(), 1, 1);
      await writer.dispatch();
      const transcript = transcriptPath(home, conversationId);
      await mkdir(dirname(transcript), { recursive: true });
      const input = {
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "again\n\n[codexhost:" + requestId + "]",
      };
      const recover = () => entry.recover(AbortSignal.timeout(2000));
      const accept = async () => {
        await writeFile(transcript, "{}\n" + JSON.stringify(input));
        expect(await recover()).toEqual({ requestId, conversationId });
        // A later read must succeed without the original input evidence.
        await rm(transcript);
      };
      const journal = join(starts, entry.key + ".json");
      const intent = await readFile(journal);
      if (when === "before") pause.beforeWrite = accept;
      await writer.unconfirmed();
      if (when === "after") {
        expect(await readFile(journal)).toEqual(intent);
        expect(await discardAbandonedPreparations(dataRoot(home))).toEqual([]);
        await expect(recover()).rejects.toThrow(/unconfirmed/iu);
        await accept();
      }
      expect(await recover()).toEqual({ requestId, conversationId });
      expect(await readdir(starts)).toEqual([entry.key + ".json"]);
    } finally {
      pause.beforeWrite = undefined;
      await rm(home, { recursive: true, force: true });
    }
  },
);
