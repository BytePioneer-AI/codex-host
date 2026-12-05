import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createHarnessAdapter } from "../src/plugin.js";

const command = process.env.CODEXHOST_DOUBAO_REAL_COMMAND;

// 0-token check against an installed, signed-out Doubao CLI: no login, no prompt.
it.runIf(Boolean(command))(
  "reports a signed-out real Doubao CLI and refuses its ACP Session without leaving processes",
  async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "codexhost-doubao-real-"));
    const adapter = createHarnessAdapter({
      environment: { ...process.env, CODEXHOST_DOUBAO_COMMAND: command },
      platform: process.platform,
      managedRemoteHost: false,
    });
    try {
      const inspection = await adapter.inspect({ cwd });
      const availability = await adapter.inspect({ cwd, purpose: "availability" });
      const opened = await adapter.open({ kind: "create", cwd });
      const installation = await adapter.installation?.("check");
      console.info(JSON.stringify({ inspection, availability, opened, installation }, null, 2));
      for (const result of [inspection, availability])
        expect(result).toMatchObject({
          status: "unavailable",
          error: {
            code: "authenticationRequired",
            message: expect.stringMatching(/\d+\.\d+\.\d+/u),
          },
        });
      expect(opened).toMatchObject({ ok: false, error: { code: "authenticationRequired" } });
      expect(installation?.currentVersion).toMatch(/^\d+\.\d+\.\d+/u);
    } finally {
      await adapter.close();
      await rm(cwd, { recursive: true, force: true });
    }
  },
  60_000,
);
