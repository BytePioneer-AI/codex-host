import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  HarnessAdapter,
  HarnessResult,
  HarnessSession,
  OpenSessionInput,
} from "@codexhost/harness-adapter";
import { MappingStore, type StoredThreadRecordV1 } from "@codexhost/mapping-store";
import { encodeExternalTransportSelection } from "@codexhost/protocol-core";
import {
  harnessIdSchema,
  hostThreadIdSchema,
  type HostThreadId,
} from "@codexhost/shared-contracts";
import { ExternalThreadRepository } from "../src/external-thread-repository.js";
import { ExternalThreadRuntime } from "../src/external-thread-runtime.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function createSession(nativeSessionId: string): HarnessSession {
  const nativeRef = {
    harnessId: harnessIdSchema.parse("claude-code"),
    nativeSessionId,
    formatVersion: 1 as const,
  };
  return {
    harnessId: nativeRef.harnessId,
    capabilities: {
      configuration: {
        selectModel: false,
        selectThinkingOption: false,
        selectPermissionMode: false,
        permissionModeScope: "live",
      },
      history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
      subagents: { observe: false, readTranscript: false },
    },
    initialState: { nativeRef },
    initialUsage: null,
    outputs: {
      async *[Symbol.asyncIterator]() {
        // idle test session
      },
    },
    async readSnapshot() {
      return { ok: true, value: { turns: [] } };
    },
    async execute() {
      return { ok: true, value: undefined };
    },
    async close() {
      return undefined;
    },
  };
}

async function setupFixture(options: {
  initialCwd: string;
  projectId?: string;
  resolveProjectRoots?: (projectId: string) => Promise<readonly string[]>;
  failWhenDirExists?: boolean;
  lazyOpen?: boolean;
  rejectReplacementCwd?: boolean;
  failCloseAttempts?: number;
  onBeforeOpen?: (input: OpenSessionInput, repository: ExternalThreadRepository) => Promise<void>;
}) {
  const storeDir = await makeTempDir("codexhost-ext-cwd-store-");
  const store = new MappingStore({ directory: storeDir });
  const repository = new ExternalThreadRepository(store);
  await repository.initialize();

  const hostThreadId: HostThreadId = hostThreadIdSchema.parse(
    "582edee1-b728-4ebe-9d55-f4f5d888a852",
  );
  const harnessId = harnessIdSchema.parse("claude-code");
  const transportModelId = encodeExternalTransportSelection("claude-code", {
    model: { id: "default" },
  });
  await repository.createProvisional({
    hostThreadId,
    createRequestId: "create-req-1",
    harnessId,
    cwd: options.initialCwd,
    title: "Renamed project thread",
    transportModelId,
    ephemeral: false,
    historyMode: "paginated",
    ...(options.projectId ? { projectId: options.projectId } : {}),
  });
  await repository.commitNative(hostThreadId, {
    harnessId,
    nativeSessionId: "native-session-1",
    formatVersion: 1,
  });

  const openedCwds: string[] = [];
  const closedSessions: string[] = [];
  let remainingCloseFailures = options.failCloseAttempts ?? 0;
  const adapter = {
    harnessId,
    async inspect() {
      return { status: "ready" as const };
    },
    async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
      openedCwds.push(input.cwd);
      await options.onBeforeOpen?.(input, repository);
      if (options.rejectReplacementCwd && input.cwd !== options.initialCwd) {
        return {
          ok: false,
          error: {
            code: "sessionNotFound",
            message: "Pending session cwd does not match",
            retryable: false,
          },
        };
      }
      const makeTrackedSession = () => {
        const session = createSession("native-session-1");
        const originalClose = session.close.bind(session);
        session.close = async () => {
          closedSessions.push(input.cwd);
          if (remainingCloseFailures > 0) {
            remainingCloseFailures -= 1;
            throw new Error("synthetic close failure");
          }
          await originalClose();
        };
        return session;
      };
      if (options.lazyOpen) {
        return { ok: true, value: makeTrackedSession() };
      }
      const exists = await stat(input.cwd)
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (!exists) {
        return {
          ok: false,
          error: { code: "invalidRequest", message: "cwd is unavailable", retryable: false },
        };
      }
      if (options.failWhenDirExists) {
        return {
          ok: false,
          error: { code: "invalidRequest", message: "Unknown Permission Mode", retryable: false },
        };
      }
      return { ok: true, value: makeTrackedSession() };
    },
  } as unknown as HarnessAdapter;

  const runtime = new ExternalThreadRuntime({
    adapters: new Map([[harnessId, adapter]]),
    repository,
    consumeOutputs: async () => undefined,
    diagnose: vi.fn(),
    ...(options.resolveProjectRoots ? { resolveProjectRoots: options.resolveProjectRoots } : {}),
  });

  const cleanup = async () => {
    await runtime.close();
    await repository.close();
  };

  return { hostThreadId, repository, runtime, openedCwds, closedSessions, cleanup };
}

describe("external thread missing cwd recovery and diagnostics", () => {
  it("reports a clear missing working directory error instead of generic invalid request", async () => {
    const missingCwd = path.join(await makeTempDir("codexhost-missing-"), "deleted-folder");
    const fixture = await setupFixture({ initialCwd: missingCwd });
    try {
      const resolution = await fixture.runtime.resolve(fixture.hostThreadId);
      expect(resolution).toEqual({
        kind: "error",
        error: {
          code: -32602,
          message: `External Thread working directory is unavailable: ${missingCwd}`,
        },
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it("migrates and persists cwd when thread/resume supplies an existing replacement directory", async () => {
    const base = await makeTempDir("codexhost-rename-req-");
    const oldCwd = path.join(base, "zabx");
    const newCwd = path.join(base, "pulsehub");
    await mkdir(newCwd, { recursive: true });

    const fixture = await setupFixture({ initialCwd: oldCwd });
    try {
      const resolution = await fixture.runtime.resolve(fixture.hostThreadId, { cwd: newCwd });
      expect(resolution.kind).toBe("external");
      if (resolution.kind === "external") {
        expect(resolution.thread.cwd).toBe(newCwd);
        expect(resolution.thread.record.cwd).toBe(newCwd);
      }
      expect(fixture.openedCwds).toEqual([newCwd]);
      const stored = (await fixture.repository.find(fixture.hostThreadId)) as StoredThreadRecordV1;
      expect(stored.cwd).toBe(newCwd);
    } finally {
      await fixture.cleanup();
    }
  });

  it("migrates missing cwd before open for lazy-transport adapters such as Claude Code", async () => {
    const base = await makeTempDir("codexhost-rename-lazy-");
    const oldCwd = path.join(base, "zabx");
    const newCwd = path.join(base, "pulsehub");
    await mkdir(newCwd, { recursive: true });

    const fixture = await setupFixture({ initialCwd: oldCwd, lazyOpen: true });
    try {
      const resolution = await fixture.runtime.resolve(fixture.hostThreadId, { cwd: newCwd });
      expect(resolution.kind).toBe("external");
      if (resolution.kind === "external") {
        expect(resolution.thread.cwd).toBe(newCwd);
        expect(resolution.thread.record.cwd).toBe(newCwd);
      }
      expect(fixture.openedCwds).toEqual([newCwd]);
      const stored = (await fixture.repository.find(fixture.hostThreadId)) as StoredThreadRecordV1;
      expect(stored.cwd).toBe(newCwd);
    } finally {
      await fixture.cleanup();
    }
  });

  it("falls back to the assigned project's current root path when old cwd no longer exists", async () => {
    const base = await makeTempDir("codexhost-rename-proj-");
    const oldCwd = path.join(base, "zabx");
    const newCwd = path.join(base, "pulsehub");
    await mkdir(newCwd, { recursive: true });

    const fixture = await setupFixture({
      initialCwd: oldCwd,
      projectId: "project-pulsehub",
      resolveProjectRoots: async (projectId) => (projectId === "project-pulsehub" ? [newCwd] : []),
    });
    try {
      const resolution = await fixture.runtime.resolve(fixture.hostThreadId);
      expect(resolution.kind).toBe("external");
      if (resolution.kind === "external") {
        expect(resolution.thread.cwd).toBe(newCwd);
      }
      expect(fixture.openedCwds).toEqual([newCwd]);
      const stored = (await fixture.repository.find(fixture.hostThreadId)) as StoredThreadRecordV1;
      expect(stored.cwd).toBe(newCwd);
    } finally {
      await fixture.cleanup();
    }
  });

  it("preserves original invalidRequest mapping when cwd still exists on disk", async () => {
    const existingCwd = await makeTempDir("codexhost-existing-");
    const fixture = await setupFixture({
      initialCwd: existingCwd,
      failWhenDirExists: true,
    });
    try {
      const resolution = await fixture.runtime.resolve(fixture.hostThreadId);
      expect(resolution).toEqual({
        kind: "error",
        error: {
          code: -32602,
          message: "External Thread resume request is invalid",
        },
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps the original stored cwd untouched when the adapter rejects opening the replacement cwd", async () => {
    const base = await makeTempDir("codexhost-reject-replacement-");
    const oldCwd = path.join(base, "zabx");
    const newCwd = path.join(base, "pulsehub");
    await mkdir(newCwd, { recursive: true });

    const fixture = await setupFixture({
      initialCwd: oldCwd,
      rejectReplacementCwd: true,
    });
    try {
      const resolution = await fixture.runtime.resolve(fixture.hostThreadId, { cwd: newCwd });
      expect(resolution).toEqual({
        kind: "error",
        error: {
          code: -32079,
          message: "External Native Session is unavailable",
        },
      });
      const stored = (await fixture.repository.find(fixture.hostThreadId)) as StoredThreadRecordV1;
      expect(stored.cwd).toBe(oldCwd);
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects persisting a project root when projectId was concurrently cleared before commit", async () => {
    const base = await makeTempDir("codexhost-stale-project-");
    const oldCwd = path.join(base, "zabx");
    const newCwd = path.join(base, "pulsehub");
    await mkdir(newCwd, { recursive: true });

    const fixture = await setupFixture({
      initialCwd: oldCwd,
      projectId: "project-pulsehub",
      resolveProjectRoots: async () => [newCwd],
      onBeforeOpen: async (_input, repo) => {
        await repo.updateMetadata(
          hostThreadIdSchema.parse("582edee1-b728-4ebe-9d55-f4f5d888a852"),
          { projectId: null },
          { ifProjectId: "project-pulsehub" },
        );
      },
    });
    try {
      const resolution = await fixture.runtime.resolve(fixture.hostThreadId);
      expect(resolution).toEqual({
        kind: "error",
        error: {
          code: -32076,
          message: "External Thread recovery failed; retry the request",
        },
      });
      expect(fixture.closedSessions).toEqual([newCwd]);
      const stored = (await fixture.repository.find(fixture.hostThreadId)) as StoredThreadRecordV1;
      expect(stored.cwd).toBe(oldCwd);
      expect(stored.projectId).toBeUndefined();
    } finally {
      await fixture.cleanup();
    }
  });

  it("retains the lifecycle release blocker when closing an unpersisted replacement session fails", async () => {
    const base = await makeTempDir("codexhost-release-blocker-");
    const oldCwd = path.join(base, "zabx");
    const newCwd = path.join(base, "pulsehub");
    await mkdir(newCwd, { recursive: true });

    let clearedProject = false;
    const fixture = await setupFixture({
      initialCwd: oldCwd,
      projectId: "project-pulsehub",
      resolveProjectRoots: async () => [newCwd],
      failCloseAttempts: 1,
      onBeforeOpen: async (_input, repo) => {
        if (clearedProject) return;
        clearedProject = true;
        await repo.updateMetadata(
          hostThreadIdSchema.parse("582edee1-b728-4ebe-9d55-f4f5d888a852"),
          { projectId: null },
          { ifProjectId: "project-pulsehub" },
        );
      },
    });
    try {
      const first = await fixture.runtime.resolve(fixture.hostThreadId);
      expect(first.kind).toBe("error");
      if (first.kind === "error") {
        expect(first.error.code).toBe(-32075);
      }
      expect(fixture.closedSessions).toEqual([newCwd]);

      const second = await fixture.runtime.resolve(fixture.hostThreadId, { cwd: newCwd });
      expect(second.kind).toBe("external");
      // The second request retried closing the failed session before opening the new one.
      expect(fixture.closedSessions).toEqual([newCwd, newCwd]);
      expect(fixture.openedCwds).toEqual([newCwd, newCwd]);
      const stored = (await fixture.repository.find(fixture.hostThreadId)) as StoredThreadRecordV1;
      expect(stored.cwd).toBe(newCwd);
    } finally {
      await fixture.cleanup();
    }
  });
});
