import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { harnessPluginIdSchema } from "@codexhost/shared-contracts";
import lockfile from "proper-lockfile";
import { z } from "zod";

import { renameWithWindowsRetry } from "./rename-with-windows-retry.js";

const schema = z.looseObject({
  version: z.literal(1),
  disabledIds: z.array(harnessPluginIdSchema),
});

export class HarnessEnablementStore {
  readonly #file: string;
  readonly environment: Readonly<Record<string, string | undefined>>;

  constructor(environment: NodeJS.ProcessEnv = process.env) {
    this.environment = { ...environment };
    this.#file = path.join(
      environment.CODEXHOST_DATA_DIR
        ? path.resolve(environment.CODEXHOST_DATA_DIR)
        : path.join(os.homedir(), ".codexhost"),
      "harness-enablement.json",
    );
  }

  async read(): Promise<z.infer<typeof schema>> {
    let text: string;
    try {
      text = await readFile(this.#file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { version: 1, disabledIds: [] };
      throw new Error("Could not read Harness enablement settings.", { cause: error });
    }
    try {
      return schema.parse(JSON.parse(text));
    } catch (error) {
      throw new Error(
        "Harness enablement settings have an invalid format or unsupported version.",
        {
          cause: error,
        },
      );
    }
  }

  async set(id: string, enabled: boolean): Promise<void> {
    const pluginId = harnessPluginIdSchema.parse(id);
    await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const release = await lockfile.lock(this.#file, {
      realpath: false,
      retries: { retries: 12, minTimeout: 25, maxTimeout: 250 },
    });
    try {
      const previous = await this.read();
      const disabledIds = new Set(previous.disabledIds);
      if (enabled ? !disabledIds.delete(pluginId) : disabledIds.has(pluginId)) return;
      if (!enabled) disabledIds.add(pluginId);
      const temporary = `${this.#file}.${randomUUID()}.tmp`;
      try {
        const value = { ...previous, disabledIds: [...disabledIds].sort() };
        await writeFile(temporary, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
        await renameWithWindowsRetry(temporary, this.#file);
      } finally {
        await rm(temporary, { force: true });
      }
    } finally {
      await release();
    }
  }
}
