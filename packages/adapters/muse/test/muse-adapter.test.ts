import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  harnessInspectionSchema,
  harnessPluginManifestSchema,
  hostTurnIdSchema,
} from "@codexhost/shared-contracts";
import { compareMuseVersions, parseMuseVersion, MuseAdapter } from "../src/index.js";
import { createHarnessAdapter } from "../src/plugin.js";

const MUSE_TEST_CANDIDATES = [
  "D:\\Programs\\muse\\muse.cmd",
  "D:\\Programs\\muse\\muse-bin-1.5.1-R11278.1.exe",
];
const REAL_MUSE_PATH = MUSE_TEST_CANDIDATES.find((candidate) => fs.existsSync(candidate));

describe("muse installation version helpers", () => {
  it("parses Meta R-build versions and compares them accurately", () => {
    expect(parseMuseVersion("Muse Code 1.5.1 (1.5.1-R11278.1)")).toBe("1.5.1-R11278.1");
    expect(compareMuseVersions("1.5.1-R11278.1", "1.5.1-R11278.1")).toBe(0);
    expect(compareMuseVersions("1.5.1-R11278.1", "1.5.1-R11279.0")).toBe(-1);
    expect(compareMuseVersions("1.5.2-R100.0", "1.5.1-R99999.9")).toBe(1);
  });
});

describe("muse plugin manifest and factory", () => {
  it("validates manifest.json against shared schema and creates adapter via factory", () => {
    const manifestPath = path.resolve(import.meta.dirname, "../manifest.json");
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
    const manifest = harnessPluginManifestSchema.parse(raw);
    expect(manifest.id).toBe("muse");
    expect(manifest.adapterApiVersion).toBe(1);

    const adapter = createHarnessAdapter({
      environment: {},
      platform: process.platform,
      managedRemoteHost: false,
    });
    expect(adapter.harnessId).toBe("muse");
  });

  it("reports notInstalled when muse executable is missing", async () => {
    const adapter = new MuseAdapter({
      command: path.resolve(import.meta.dirname, "definitely-missing-muse-binary"),
      provider: "echo",
    });
    const inspection = await adapter.inspect({ purpose: "availability" });
    expect(inspection.status).toBe("notInstalled");
    await adapter.close();
  });

  it("rejects conflicting unattended-full-access and explicit permissionModeId before spawning", async () => {
    const adapter = new MuseAdapter({
      command: path.resolve(import.meta.dirname, "definitely-missing-muse-binary"),
      provider: "echo",
    });
    const result = await adapter.open({
      kind: "create",
      cwd: process.cwd(),
      executionPolicy: "unattended-full-access",
      permissionModeId: "denyUnmatched" as never,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("invalidRequest");
    }
    await adapter.close();
  });
});

describe.skipIf(!REAL_MUSE_PATH)("muse live echo integration", () => {
  it("runs inspect, create, multi-turn echo streaming, snapshot, and close against real muse serve", async () => {
    const adapter = new MuseAdapter({
      command: REAL_MUSE_PATH!,
      provider: "echo",
      disableSessionLog: true,
    });
    let session: Awaited<ReturnType<MuseAdapter["open"]>> extends infer R
      ? R extends { ok: true; value: infer S }
        ? S | undefined
        : undefined
      : undefined;

    try {
      const availability = await adapter.inspect({ purpose: "availability" });
      expect(availability.status).toBe("ready");
      harnessInspectionSchema.parse(availability);

      const fullInspection = await adapter.inspect({ cwd: process.cwd() });
      expect(fullInspection.status).toBe("ready");
      harnessInspectionSchema.parse(fullInspection);

      const openResult = await adapter.open({
        kind: "create",
        cwd: process.cwd(),
        executionPolicy: "unattended-full-access",
      });
      expect(openResult.ok, openResult.ok ? "" : JSON.stringify(openResult.error)).toBe(true);
      if (!openResult.ok) return;

      session = openResult.value;
      expect(session.initialState.nativeRef).toBeTruthy();
      expect(session.initialState.effectivePermissionModeId).toBe("allowAll");

      const forkRes = await adapter.open({
        kind: "fork",
        sourceRef: session.initialState.nativeRef!,
        checkpoint: "cp-1" as never,
        cwd: process.cwd(),
      });
      expect(forkRes.ok).toBe(false);
      if (!forkRes.ok) expect(forkRes.error.code).toBe("unsupported");

      const rollbackRes = await adapter.open({
        kind: "rollbackLastTurn",
        sourceRef: session.initialState.nativeRef!,
        cwd: process.cwd(),
      });
      expect(rollbackRes.ok).toBe(false);
      if (!rollbackRes.ok) expect(rollbackRes.error.code).toBe("unsupported");

      const events: Array<{ type: string; text?: string }> = [];
      const iterator = session.outputs[Symbol.asyncIterator]();
      const runTurn = async (turnIdStr: string, text: string) => {
        const turnId = hostTurnIdSchema.parse(turnIdStr);
        const start = await session!.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text }],
        });
        expect(start.ok).toBe(true);
        let collected = "";
        while (true) {
          const next = await iterator.next();
          if (next.done) break;
          const output = next.value;
          if (output.kind !== "event") continue;
          const ev = output.event;
          events.push({ type: ev.type });
          if (ev.type === "item.updated" && ev.update.type === "text.append") {
            collected += ev.update.text;
          }
          if (ev.type === "turn.completed" && ev.turnId === turnId) {
            expect(ev.outcome.status).toBe("succeeded");
            break;
          }
        }
        return collected;
      };

      const reply1 = await runTurn("turn-echo-1", "ping from codexhost");
      expect(reply1).toContain("echo: ping from codexhost");

      const reply2 = await runTurn("turn-echo-2", "second turn works");
      expect(reply2).toContain("echo: second turn works");

      const snapshot = await session.readSnapshot();
      expect(snapshot.ok).toBe(true);
      if (snapshot.ok) {
        expect(snapshot.value.turns.length).toBe(2);
      }

      await session.close();
      await session.close(); // idempotent
    } finally {
      await session?.close();
      await adapter.close();
    }
  }, 30_000);
});
