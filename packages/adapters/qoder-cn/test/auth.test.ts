import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { QODER_CN_PAT_METHOD_ID } from "@codexhost/adapter-qoder";

import { createHarnessAdapter } from "../src/plugin.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("qoder-cn plugin authSlotsDir passthrough", () => {
  it("forwards context.authSlotsDir and isolates qoder-cn slots under qoder-cn", async () => {
    const root = await makeTempDir("cx-qoder-cn-plugin-");
    const slotsDir = path.join(root, "auth-slots");

    const adapter = createHarnessAdapter({
      environment: {},
      platform: process.platform,
      managedRemoteHost: false,
      authSlotsDir: slotsDir,
    });

    expect(adapter.harnessId).toBe("qoder-cn");
    const status = await adapter.auth.handle({
      harnessId: adapter.harnessId,
      action: "loginStart",
      methodId: QODER_CN_PAT_METHOD_ID,
      options: { label: "CN Work" },
      secrets: { token: "qodercn-secret-token" },
    });
    expect(status.authenticated).toBe(true);
    expect(status.harnessId).toBe("qoder-cn");
    expect(status.accounts[0]?.label).toBe("CN Work");

    const indexPath = path.join(slotsDir, "qoder-cn", "index.json");
    const indexRaw = await readFile(indexPath, "utf8");
    expect(indexRaw).toContain("CN Work");
    expect(indexRaw).not.toContain("qodercn-secret-token");

    const loggedOut = await adapter.auth.handle({
      harnessId: adapter.harnessId,
      action: "logout",
    });
    expect(loggedOut.authenticated).toBe(false);
    await adapter.close();
  });
});
