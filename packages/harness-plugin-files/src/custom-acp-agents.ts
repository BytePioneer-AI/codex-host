import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  customAcpAgentsFileSchema,
  type CustomAcpAgentsFile,
  type CustomAcpAgentsFileInput,
} from "@codexhost/shared-contracts";
import lockfile from "proper-lockfile";

import { renameWithWindowsRetry } from "./rename-with-windows-retry.js";

export class CustomAcpAgentsStore {
  readonly file: string;

  constructor(environment: NodeJS.ProcessEnv = process.env) {
    this.file = path.join(
      environment.CODEXHOST_DATA_DIR
        ? path.resolve(environment.CODEXHOST_DATA_DIR)
        : path.join(os.homedir(), ".codexhost"),
      "acp-agents.json",
    );
  }

  async read(): Promise<CustomAcpAgentsFile> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, agents: [] };
      }
      throw new Error("Could not read custom ACP agent configuration.", { cause: error });
    }
    try {
      return customAcpAgentsFileSchema.parse(JSON.parse(text));
    } catch (error) {
      throw new Error(
        "Custom ACP agent configuration has an invalid format or unsupported version.",
        { cause: error },
      );
    }
  }

  async write(config: CustomAcpAgentsFileInput): Promise<CustomAcpAgentsFile> {
    const validated = customAcpAgentsFileSchema.parse(config);
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const release = await lockfile.lock(this.file, {
      realpath: false,
      retries: { retries: 12, minTimeout: 25, maxTimeout: 250 },
    });
    try {
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
          flag: "wx",
          mode: 0o600,
        });
        await renameWithWindowsRetry(temporary, this.file);
      } finally {
        await rm(temporary, { force: true });
      }
      return validated;
    } finally {
      await release();
    }
  }
}
