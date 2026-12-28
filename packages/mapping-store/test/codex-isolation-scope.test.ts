import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  harnessIdSchema,
  hostThreadIdSchema,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";
import { MappingStore } from "../src/index.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const ISO_SCOPE = "0123456789abcdef0123456789abcdef";

it("isolates external thread projectId bindings per scopeKey losslessly across A -> B -> A -> B", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "mapping-codex-iso-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const threadId = hostThreadIdSchema.parse("external-scoped-thread");

  // Phase A (shared): create and commit an active external thread bound to a shared project.
  const sharedStore = new MappingStore({ directory });
  await sharedStore.initialize();
  await sharedStore.createProvisional({
    hostThreadId: threadId,
    createRequestId: "req-1",
    harnessId: harnessIdSchema.parse("pi"),
    cwd: path.join(directory, "repo"),
    projectId: "proj-shared",
    transportModelId: "codexhost/pi-native",
    ephemeral: false,
    historyMode: "paginated",
  });
  await sharedStore.commitReady({
    hostThreadId: threadId,
    nativeSessionRef: nativeSessionRefSchema.parse({
      formatVersion: 1,
      harnessId: "pi",
      nativeSessionId: "native-1",
    }),
  });
  expect((await sharedStore.getThread(threadId))?.projectId).toBe("proj-shared");
  await sharedStore.close();

  // Phase B (isolated): thread stays visible, shared projectId is NOT leaked, and isolated
  // projectId updates do not overwrite shared projectId.
  const isoStore = new MappingStore({ directory, projectScopeKey: ISO_SCOPE });
  await isoStore.initialize();
  const isoInitial = await isoStore.getThread(threadId);
  expect(isoInitial?.projectId).toBeUndefined();
  expect("scopedProjectIds" in (isoInitial ?? {})).toBe(false);
  expect(isoStore.getThreadSummary(threadId)?.projectId).toBeUndefined();

  await isoStore.updateMetadata(threadId, { projectId: "proj-isolated" });
  expect((await isoStore.getThread(threadId))?.projectId).toBe("proj-isolated");
  expect(isoStore.getThreadSummary(threadId)?.projectId).toBe("proj-isolated");

  // Conditional ifProjectId matches the scoped projectId, not the shared one.
  await isoStore.updateMetadata(
    threadId,
    { projectId: "proj-should-not-apply" },
    { ifProjectId: "proj-shared" },
  );
  expect((await isoStore.getThread(threadId))?.projectId).toBe("proj-isolated");

  await isoStore.updateMetadata(
    threadId,
    { projectId: "proj-isolated-2", preview: "Updated in isolated" },
    { ifProjectId: "proj-isolated" },
  );
  expect((await isoStore.getThread(threadId))?.projectId).toBe("proj-isolated-2");
  expect((await isoStore.getThread(threadId))?.preview).toBe("Updated in isolated");
  await isoStore.close();

  // Phase A again (shared): shared projectId is still intact and internal scopedProjectIds never leaks!
  const sharedReopened = new MappingStore({ directory });
  await sharedReopened.initialize();
  const sharedRecord = await sharedReopened.getThread(threadId);
  expect(sharedRecord?.projectId).toBe("proj-shared");
  expect(sharedRecord?.preview).toBe("Updated in isolated");
  expect(sharedRecord).not.toHaveProperty("scopedProjectIds");
  const sharedSummary = sharedReopened.getThreadSummary(threadId);
  const sharedReadonlySummary = sharedReopened.getThreadSummary(threadId, { readonly: true });
  expect(sharedSummary?.projectId).toBe("proj-shared");
  expect(sharedSummary).not.toHaveProperty("scopedProjectIds");
  expect(sharedReadonlySummary?.projectId).toBe("proj-shared");
  expect(sharedReadonlySummary).not.toHaveProperty("scopedProjectIds");
  const sharedSummaries = await sharedReopened.listThreadSummaries();
  const sharedReadonlySummaries = await sharedReopened.listThreadSummaries({ readonly: true });
  expect(sharedSummaries[0]?.projectId).toBe("proj-shared");
  expect(sharedSummaries[0]).not.toHaveProperty("scopedProjectIds");
  expect(sharedReadonlySummaries[0]?.projectId).toBe("proj-shared");
  expect(sharedReadonlySummaries[0]).not.toHaveProperty("scopedProjectIds");
  await sharedReopened.close();

  // Phase B again (isolated): isolated projectId is still intact, and clearing it preserves shared!
  const isoReopened = new MappingStore({ directory, projectScopeKey: ISO_SCOPE });
  await isoReopened.initialize();
  expect((await isoReopened.getThread(threadId))?.projectId).toBe("proj-isolated-2");
  await isoReopened.updateMetadata(threadId, { projectId: null });
  expect((await isoReopened.getThread(threadId))?.projectId).toBeUndefined();
  await isoReopened.close();

  const sharedFinal = new MappingStore({ directory });
  await sharedFinal.initialize();
  expect((await sharedFinal.getThread(threadId))?.projectId).toBe("proj-shared");
  await sharedFinal.close();
});
