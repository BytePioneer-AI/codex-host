import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { JsonObject } from "@codexhost/protocol-core";
import type { StoredDelegationRecordV1 } from "@codexhost/mapping-store";
import {
  THREAD_CATALOG_READ_METHOD,
  harnessIdSchema,
  hostThreadIdSchema,
  threadCatalogReadResultSchema,
} from "@codexhost/shared-contracts";
import { OfficialRuntimeClient } from "../src/codex-runtime/official-runtime-scope.js";
import type { DelegationControlApi } from "../src/delegation-types.js";
import { createFixture, startPiThread, stopFixture, turnEvent } from "./app-server-host-fixture.js";

type Fixture = ReturnType<typeof createFixture>;

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  let firstError: unknown;
  for (const close of cleanup.splice(0).reverse()) {
    try {
      await close();
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError) throw firstError;
});

// The catalog merges local external threads with official Desktop rows; these tests
// only exercise the external Delegation projection, so the official list stays empty.
function stubEmptyOfficialList(): void {
  vi.spyOn(OfficialRuntimeClient.prototype, "request").mockResolvedValue({
    result: { data: [], nextCursor: null },
  });
}

async function catalogThreads(fixture: Fixture): Promise<JsonObject[]> {
  const reply = await fixture.host.handleClientRequest(THREAD_CATALOG_READ_METHOD, {});
  if (!("result" in reply)) throw new Error("Expected catalog result");
  return threadCatalogReadResultSchema.parse(reply.result).threads;
}

async function catalogThread(fixture: Fixture, threadId: string): Promise<JsonObject> {
  const thread = (await catalogThreads(fixture)).find(
    (entry) => (entry as JsonObject).id === threadId,
  );
  if (!thread) throw new Error(`Catalog thread ${threadId} was not listed`);
  return thread;
}

it("projects a running Delegation as active, then stops projecting active once it settles, through the real Host catalog entry", async () => {
  stubEmptyOfficialList();
  const registration = Promise.withResolvers<DelegationControlApi>();
  const fixture = createFixture({
    onDelegationApi: (value) => {
      registration.resolve(value);
      return undefined;
    },
  });
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;

  const api = await registration.promise;
  const parentThreadId = await startPiThread(fixture);
  const started = await api.start({
    harnessId: "pi",
    task: "do the delegated work",
    cwd: "/synthetic",
    parentThreadId,
    requestId: "req-residual-live",
  });
  const childSession = fixture.adapter.sessions[1];
  if (!childSession) throw new Error("Missing child Pi Session");

  // The live Delegation is backed by a registered runtime, so the catalog reports active/running.
  await expect(catalogThread(fixture, started.threadId)).resolves.toMatchObject({
    status: { type: "active" },
  });
  const delegation = await fixture.mappingStore.getDelegationByChild(
    hostThreadIdSchema.parse(started.threadId),
  );
  expect(delegation).toMatchObject({ status: "running" });

  // Once the child Turn settles, the catalog stops projecting running and the record is terminal.
  childSession.appendText("done");
  childSession.succeedTurn();
  await fixture.collector.waitFor((message) =>
    turnEvent(message, "turn/completed", started.turnId),
  );
  await vi.waitFor(async () => {
    await expect(catalogThread(fixture, started.threadId)).resolves.toMatchObject({
      status: { type: "idle" },
    });
  });
  const settled = await fixture.mappingStore.getDelegationByChild(
    hostThreadIdSchema.parse(started.threadId),
  );
  expect(settled).toMatchObject({ status: "completed" });

  // A ready child can be listed before this Host registers its runtime. The busy Delegation
  // fallback must still project it as running, and drop that once the record is terminal.
  const unregisteredChildId = hostThreadIdSchema.parse("delegation-unregistered-child");
  const unregisteredDelegationId = hostThreadIdSchema.parse("delegation-unregistered");
  const piHarnessId = harnessIdSchema.parse("pi");
  await fixture.mappingStore.createProvisional({
    hostThreadId: unregisteredChildId,
    createRequestId: "unregistered-delegation-child",
    harnessId: piHarnessId,
    cwd: "/synthetic",
    transportModelId: "codexhost/pi-native",
    ephemeral: false,
    historyMode: "legacy",
  });
  await fixture.mappingStore.commitReady({
    hostThreadId: unregisteredChildId,
    nativeSessionRef: {
      harnessId: piHarnessId,
      nativeSessionId: "unregistered-native-session",
      locator: { sessionFile: "/synthetic/unregistered.jsonl" },
      formatVersion: 1,
    },
  });
  await fixture.mappingStore.createDelegation({
    delegationId: unregisteredDelegationId,
    parentHostThreadId: hostThreadIdSchema.parse(parentThreadId),
    childHostThreadId: unregisteredChildId,
    sourceHarnessId: piHarnessId,
    targetHarnessId: piHarnessId,
    taskDigest: "b".repeat(64),
    status: "running",
  });
  await expect(catalogThread(fixture, unregisteredChildId)).resolves.toMatchObject({
    status: { type: "active" },
  });

  await fixture.mappingStore.setDelegationStatus(unregisteredDelegationId, "completed");
  // Without a runtime the list row stays notLoaded (its Turns were never loaded), but the busy
  // fallback must not leave it stuck on active after the Delegation record is terminal.
  await expect(catalogThread(fixture, unregisteredChildId)).resolves.toMatchObject({
    status: { type: "notLoaded" },
  });
});

it("converges a previous-process busy Delegation to interrupted instead of projecting running after restart", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "codexhost-residual-delegation-"));
  let first: Fixture | undefined;
  try {
    let api: DelegationControlApi | undefined;
    first = createFixture({
      mappingStoreDirectory: directory,
      onDelegationApi: (value) => {
        api = value;
        return undefined;
      },
    });
    await first.ready;
    if (!api) throw new Error("Missing Delegation API");
    const parentThreadId = await startPiThread(first);
    const started = await api.start({
      harnessId: "pi",
      task: "residual work",
      cwd: "/synthetic",
      parentThreadId,
      requestId: "req-residual-restart",
    });

    // Locate the persisted Delegation record before the first process exits.
    const delegationDir = path.join(directory, "delegations");
    const delegationFile = readdirSync(delegationDir).find((name) => name.endsWith(".json"));
    if (!delegationFile) throw new Error("Missing persisted Delegation record");
    const delegationPath = path.join(delegationDir, delegationFile);

    // Clean shutdown settles the in-flight child; an abrupt crash leaves the busy
    // record behind. Restore that on-disk busy state to model the restart residue.
    first.desktopInput.end();
    await first.running;
    first = undefined;

    const persisted = JSON.parse(readFileSync(delegationPath, "utf8")) as StoredDelegationRecordV1;
    const residue: StoredDelegationRecordV1 = {
      ...persisted,
      status: "running",
      revision: persisted.revision + 1,
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(delegationPath, `${JSON.stringify(residue)}\n`);

    // A second Host restarts over the same on-disk store; the residual busy record is converged.
    stubEmptyOfficialList();
    const second = createFixture({ mappingStoreDirectory: directory });
    try {
      await second.ready;

      // The stale child must not be projected as running through the real catalog entry:
      // with the residual record converged to a terminal state the busy fallback does not fire.
      const restoredRow = await catalogThread(second, started.threadId);
      expect((restoredRow as JsonObject).status).toMatchObject({
        type: expect.not.stringMatching(/active/),
      });
      const after = await second.mappingStore.getDelegationByChild(
        hostThreadIdSchema.parse(started.threadId),
      );
      expect(after).toMatchObject({ status: "interrupted" });
    } finally {
      await stopFixture(second);
    }
  } finally {
    if (first) {
      first.desktopInput.end();
      await first.running.catch(() => undefined);
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

it("does not converge the owner's running Delegation from a Viewer attached to the shared store", async () => {
  const ownerRegistration = Promise.withResolvers<DelegationControlApi>();
  const owner = createFixture({
    onDelegationApi: (value) => {
      ownerRegistration.resolve(value);
      return undefined;
    },
  });
  cleanup.push(() => stopFixture(owner));
  await owner.ready;
  const ownerApi = await ownerRegistration.promise;
  const parentThreadId = await startPiThread(owner);
  const started = await ownerApi.start({
    harnessId: "pi",
    task: "owner delegation still running",
    cwd: "/synthetic",
    parentThreadId,
    requestId: "req-residual-viewer",
  });
  if (!owner.adapter.sessions[1]) throw new Error("Missing owner child Pi Session");

  // The Viewer shares the owner's Mapping Store; it must not run the startup
  // convergence, because it has no runtime of its own and would interrupt the
  // Delegations the owner is still running. It does not pass a store-owner
  // adapter: convergence ownership is decided by the shared store instance.
  const viewer = createFixture({
    mappingStore: owner.mappingStore,
    closeMappingStoreOnExit: false,
  });
  cleanup.push(() => stopFixture(viewer));
  await viewer.ready;

  // The owner's still-running Delegation survives the Viewer startup untouched.
  const delegation = await owner.mappingStore.getDelegationByChild(
    hostThreadIdSchema.parse(started.threadId),
  );
  expect(delegation).toMatchObject({ status: "running" });
});
