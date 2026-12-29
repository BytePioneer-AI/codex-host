import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import type { ExternalHarnessId } from "@codexhost/protocol-core";
import { harnessIdSchema } from "@codexhost/shared-contracts";
import { expect, it, vi } from "vitest";

import { HarnessAvailabilityCache } from "../src/availability-cache.js";
import { createFixture, requestId, stopFixture, writeRequest } from "./app-server-host-fixture.js";

const INSPECT = "codexhost/harness/inspect";
const adapterModule = pathToFileURL(path.resolve("packages/harness-adapter/dist/testing.js")).href;

async function writePlugin(root: string, id: string): Promise<void> {
  const location = path.join(root, id);
  await mkdir(location);
  await writeFile(
    path.join(location, "manifest.json"),
    JSON.stringify({
      manifestVersion: 1,
      id,
      name: id,
      version: "1.0.0",
      adapterApiVersion: 1,
      entry: "index.mjs",
    }),
  );
  await writeFile(
    path.join(location, "index.mjs"),
    `
      import { FakeHarnessAdapter } from ${JSON.stringify(adapterModule)};
      export async function createHarnessAdapter() {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return new FakeHarnessAdapter(${JSON.stringify(id)});
      }
    `,
  );
}

function request(
  fixture: ReturnType<typeof createFixture>,
  params: Record<string, unknown>,
  id: number,
): Promise<Record<string, unknown>> {
  writeRequest(fixture.desktopInput, { id, method: INSPECT, params });
  return fixture.collector.waitFor((message) => requestId(message, id));
}

it("keeps a connection-local loadTimeout placeholder out of the shared availability cache", async () => {
  const dataA = await mkdtemp(path.join(tmpdir(), "codexhost-load-timeout-a-"));
  const dataB = await mkdtemp(path.join(tmpdir(), "codexhost-load-timeout-b-"));
  const root = path.join(dataA, "plugins");
  await mkdir(root);
  await writeFile(
    path.join(root, "enabled.json"),
    JSON.stringify({ version: 1, enabled: ["slow-agent"] }),
  );
  await writePlugin(root, "slow-agent");
  const cache = new HarnessAvailabilityCache(path.join(dataA, "availability.json"));
  const inspectSpy = vi.spyOn(cache, "inspect");
  const slowId = harnessIdSchema.parse("slow-agent");
  const fixtureA = createFixture({
    mappingStoreDirectory: dataA,
    pluginDirectory: root,
    pluginLoadTimeoutMs: 50,
    availabilityCache: cache,
    externalOnly: true,
  });
  const fixtureB = createFixture({
    mappingStoreDirectory: dataB,
    externalAdapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([
      [slowId as ExternalHarnessId, new FakeHarnessAdapter(slowId)],
    ]),
    availabilityCache: cache,
    externalOnly: true,
  });
  try {
    const placeholder = await request(
      fixtureA,
      { harnessId: "slow-agent", purpose: "availability" },
      1,
    );
    expect(placeholder.result).toMatchObject({
      status: "unavailable",
      error: { retryable: true },
    });
    expect(inspectSpy).not.toHaveBeenCalled();

    const healthy = await request(
      fixtureB,
      { harnessId: "slow-agent", purpose: "availability" },
      1,
    );
    expect(healthy.result).toMatchObject({ status: "ready" });
    expect(inspectSpy).toHaveBeenCalledTimes(1);

    const stillPlaceholder = await request(
      fixtureA,
      { harnessId: "slow-agent", purpose: "availability" },
      2,
    );
    expect(stillPlaceholder.result).toMatchObject({
      status: "unavailable",
      error: { retryable: true },
    });
    expect(inspectSpy).toHaveBeenCalledTimes(1);

    const stillHealthy = await request(
      fixtureB,
      { harnessId: "slow-agent", purpose: "availability" },
      2,
    );
    expect(stillHealthy.result).toMatchObject({ status: "ready" });
  } finally {
    await stopFixture(fixtureA);
    await stopFixture(fixtureB);
    await rm(dataA, { recursive: true, force: true });
    await rm(dataB, { recursive: true, force: true });
  }
});
