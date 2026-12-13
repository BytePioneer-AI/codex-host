import { execFile, type ExecFileException } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GITHUB_STAR_ADD_METHOD,
  GITHUB_STAR_PROMPT_ACTION_METHOD,
  GITHUB_STAR_PROMPT_GET_METHOD,
  GITHUB_STAR_STATUS_METHOD,
} from "@codexhost/shared-contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GitHubStar } from "../src/github-star.js";
import { GitHubStarPromptStore } from "../src/github-star-prompt.js";
import { createFixture, stopFixture } from "./app-server-host-fixture.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(),
}));
const run = vi.mocked(execFile);
const endpoint = "user/starred/BytePioneer-AI/codex-host";
const starred = { ghAvailable: true, starred: true };
const unstarred = { ghAvailable: true, starred: false };
const unavailable = { ghAvailable: false, starred: false };

function respond(error: ExecFileException | null = null, stderr = "") {
  run.mockImplementationOnce((_file, _args, _options, callback) => {
    callback?.(error, "", stderr);
    return {} as ReturnType<typeof execFile>;
  });
}

beforeEach(() => run.mockReset());
afterEach(() => vi.useRealTimers());

it.each([
  [null, "", starred],
  [{ code: 1 }, "gh: Not Found (HTTP 404)", unstarred],
  [{ code: "ENOENT" }, "", unavailable],
  [{ code: 1 }, "gh: Requires authentication (HTTP 401)", unavailable],
  [{ code: 1 }, "gh: Resource not accessible (HTTP 403)", unavailable],
  [{ code: 1 }, "gh: Rate limit exceeded (HTTP 429)", unavailable],
  [{ killed: true, signal: "SIGTERM" }, "", unavailable],
])("classifies gh GET: %j %s", async (failure, stderr, expected) => {
  respond(failure && Object.assign(new Error(), failure), stderr);
  const service = new GitHubStar({ PATH: "/bin", GH_HOST: "enterprise.example" });
  expect(await service.status()).toEqual(expected);
  expect(run).toHaveBeenCalledWith(
    "gh",
    ["api", endpoint],
    expect.objectContaining({
      windowsHide: true,
      timeout: 10_000,
      env: expect.objectContaining({
        PATH: process.platform === "darwin" ? "/bin:/opt/homebrew/bin:/usr/local/bin" : "/bin",
        GH_HOST: "github.com",
        GH_PROMPT_DISABLED: "1",
        GH_NO_UPDATE_NOTIFIER: "1",
        LC_ALL: "C",
      }),
    }),
    expect.any(Function),
  );
});

it("coalesces concurrent checks and retries unavailable status after the TTL", async () => {
  vi.useFakeTimers();
  respond(Object.assign(new Error(), { code: "ENOENT" }));
  const service = new GitHubStar();
  expect(await Promise.all([service.status(), service.status()])).toEqual([
    unavailable,
    unavailable,
  ]);
  expect(await service.status()).toEqual(unavailable);
  vi.advanceTimersByTime(60_000);
  respond();
  expect(await service.status()).toEqual(starred);
  expect(await service.status()).toEqual(starred);
  expect(run).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(300_000);
  respond(Object.assign(new Error(), { code: 1 }), "gh: Not Found (HTTP 404)");
  expect(await service.status()).toEqual(unstarred);
  expect(run).toHaveBeenCalledTimes(3);
  respond();
  expect(await service.star()).toEqual(starred);
  expect(await service.status()).toEqual(starred);
  expect(run).toHaveBeenCalledTimes(4);
  vi.advanceTimersByTime(300_000);
  respond(Object.assign(new Error(), { code: 1 }), "gh: Not Found (HTTP 404)");
  expect(await service.status()).toEqual(unstarred);
  expect(run).toHaveBeenCalledTimes(5);
});

it.each([
  [null, "", starred],
  [{ code: 1 }, "gh: Not Found (HTTP 404)", unavailable],
])("caches the result of PUT over an in-flight GET: %j", async (failure, stderr, expected) => {
  const service = new GitHubStar();
  let finishGet: (() => void) | undefined;
  run.mockImplementationOnce((_file, _args, _options, callback) => {
    finishGet = () => callback?.(Object.assign(new Error(), { code: 1 }), "", "(HTTP 404)");
    return {} as ReturnType<typeof execFile>;
  });
  const pending = service.status();
  respond(failure && Object.assign(new Error(), failure), stderr);
  expect(await service.star()).toEqual(expected);
  finishGet?.();
  expect(await pending).toEqual(expected);
  expect(await service.status()).toEqual(expected);
  expect(run).toHaveBeenLastCalledWith(
    "gh",
    ["api", "--method", "PUT", endpoint],
    expect.any(Object),
    expect.any(Function),
  );
});

it("serves both parameterless RPCs on the shared Host channel", async () => {
  const fixture = createFixture({ externalOnly: true });
  try {
    expect(
      await fixture.host.handleClientRequest(GITHUB_STAR_ADD_METHOD, { repo: "other/repo" }),
    ).toMatchObject({ error: { code: -32602 } });
    respond(Object.assign(new Error(), { code: 1 }), "(HTTP 404)");
    expect(await fixture.host.handleClientRequest(GITHUB_STAR_STATUS_METHOD, {})).toEqual({
      result: unstarred,
    });
    respond();
    expect(await fixture.host.handleClientRequest(GITHUB_STAR_ADD_METHOD, {})).toEqual({
      result: starred,
    });
    expect(
      await fixture.host.handleClientRequest(GITHUB_STAR_PROMPT_ACTION_METHOD, { action: "other" }),
    ).toMatchObject({ error: { code: -32602 } });
    expect(await fixture.host.handleClientRequest(GITHUB_STAR_PROMPT_GET_METHOD, {})).toEqual({
      result: { ghAvailable: true, starred: true, showCard: false },
    });
  } finally {
    await stopFixture(fixture);
  }
});

it("shows the sidebar card in 3 stages (3 turns -> 3d+10 turns -> 14d+20 turns) and retires on 3 dismissals, open, or star", async () => {
  const DAY = 24 * 60 * 60 * 1000;
  const dir = mkdtempSync(join(tmpdir(), "codexhost-star-prompt-"));
  try {
    let clock = new Date(2026, 4, 1, 10, 0, 0).getTime();
    let probeResult = unstarred;
    const store = new GitHubStarPromptStore(
      () => Promise.resolve(probeResult),
      () => clock,
    );

    // Stage 1: appears on the same day after 3 completed turns.
    await store.recordCompletedTurn(dir);
    await store.recordCompletedTurn(dir);
    expect(await store.state(dir)).toEqual({ ghAvailable: true, starred: false, showCard: false });
    await store.recordCompletedTurn(dir);
    expect(await store.state(dir)).toEqual({ ghAvailable: true, starred: false, showCard: true });

    // 1st dismissal -> Stage 2 requires both >= 3 days and >= 10 more turns.
    expect(await store.applyAction(dir, "dismiss")).toEqual({
      ghAvailable: true,
      starred: false,
      showCard: false,
    });
    for (let i = 0; i < 10; i += 1) await store.recordCompletedTurn(dir);
    clock += 2 * DAY;
    expect(await store.state(dir)).toEqual({ ghAvailable: true, starred: false, showCard: false });
    clock += DAY;
    expect(await store.state(dir)).toEqual({ ghAvailable: true, starred: false, showCard: true });

    // 2nd dismissal -> Stage 3 requires both >= 14 days and >= 20 more turns.
    expect(await store.applyAction(dir, "dismiss")).toEqual({
      ghAvailable: true,
      starred: false,
      showCard: false,
    });
    clock += 14 * DAY;
    for (let i = 0; i < 19; i += 1) await store.recordCompletedTurn(dir);
    expect(await store.state(dir)).toEqual({ ghAvailable: true, starred: false, showCard: false });
    await store.recordCompletedTurn(dir);
    expect(await store.state(dir)).toEqual({ ghAvailable: true, starred: false, showCard: true });

    // 3rd dismissal retires permanently.
    expect(await store.applyAction(dir, "dismiss")).toEqual({
      ghAvailable: true,
      starred: false,
      showCard: false,
    });
    clock += 90 * DAY;
    for (let i = 0; i < 50; i += 1) await store.recordCompletedTurn(dir);
    expect(await store.state(dir)).toEqual({ ghAvailable: true, starred: false, showCard: false });

    // Opening GitHub retires immediately (including when gh is unavailable).
    const dir2 = mkdtempSync(join(tmpdir(), "codexhost-star-prompt-open-"));
    try {
      probeResult = unavailable;
      for (let i = 0; i < 3; i += 1) await store.recordCompletedTurn(dir2);
      expect(await store.state(dir2)).toEqual({
        ghAvailable: false,
        starred: false,
        showCard: true,
      });
      expect(await store.applyAction(dir2, "opened")).toEqual({
        ghAvailable: false,
        starred: false,
        showCard: false,
      });
      clock += 30 * DAY;
      for (let i = 0; i < 30; i += 1) await store.recordCompletedTurn(dir2);
      expect(await store.state(dir2)).toEqual({
        ghAvailable: false,
        starred: false,
        showCard: false,
      });
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }

    // Already starred via gh hides permanently even if gh becomes unavailable later.
    const dir3 = mkdtempSync(join(tmpdir(), "codexhost-star-prompt-gh-"));
    try {
      probeResult = starred;
      for (let i = 0; i < 3; i += 1) await store.recordCompletedTurn(dir3);
      expect(await store.state(dir3)).toEqual({
        ghAvailable: true,
        starred: true,
        showCard: false,
      });
      probeResult = unavailable;
      expect(await store.state(dir3)).toEqual({
        ghAvailable: false,
        starred: true,
        showCard: false,
      });
    } finally {
      rmSync(dir3, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
