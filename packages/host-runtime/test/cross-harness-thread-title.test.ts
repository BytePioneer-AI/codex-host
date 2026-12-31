import type { HarnessAdapter, HarnessSampleRequest } from "@codexhost/harness-adapter";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TITLE_PROVIDER_COOLDOWN_MS,
  ThreadTitleGenerator,
} from "../src/cross-harness-thread-title.js";
import { decodeThreadTitleSample } from "../src/native-thread-title.js";

afterEach(() => vi.useRealTimers());

function makeAdapter(
  id: string,
  sample: (request: HarnessSampleRequest) => Promise<string>,
): HarnessAdapter {
  return {
    harnessId: id as HarnessAdapter["harnessId"],
    sample,
    inspect: async () => {
      throw new Error("unexpected inspect");
    },
    open: async () => {
      throw new Error("unexpected open");
    },
    close: async () => undefined,
  };
}

describe("decodeThreadTitleSample", () => {
  it("accepts raw and fenced JSON titles and rejects unstructured output", () => {
    expect(decodeThreadTitleSample('{"title":"Timer fix"}')).toBe("Timer fix");
    expect(decodeThreadTitleSample('```json\n{"title":"  Timer fix  "}\n```')).toBe("Timer fix");
    expect(decodeThreadTitleSample("Timer fix")).toBeNull();
    expect(decodeThreadTitleSample('{"title":""}')).toBeNull();
    expect(decodeThreadTitleSample(`{"title":"${"x".repeat(61)}"}`)).toBeNull();
  });
});

describe("ThreadTitleGenerator", () => {
  const input = { prompt: "Fix the timer leak", cwd: "/synthetic", threadId: "t-1" };

  it("prefers native Codex and never invokes fallback adapters when Codex succeeds", async () => {
    const agySample = vi.fn(async () => '{"title":"Agy title"}');
    const nativeGenerate = vi.fn(async () => "Codex title");
    const generator = new ThreadTitleGenerator({
      nativeGenerate,
      adapters: () => new Map([["antigravity", makeAdapter("antigravity", agySample)]]),
    });

    expect(await generator.generate(input)).toBe("Codex title");
    expect(nativeGenerate).toHaveBeenCalledTimes(1);
    expect(agySample).not.toHaveBeenCalled();
  });

  it("cools down failing Codex for 5 minutes and skips it on subsequent requests", async () => {
    let now = 1_000_000;
    const nativeGenerate = vi.fn(async () => null);
    const agySample = vi.fn(async () => '{"title":"Agy title"}');
    const generator = new ThreadTitleGenerator({
      nativeGenerate,
      adapters: () => new Map([["antigravity", makeAdapter("antigravity", agySample)]]),
      now: () => now,
    });

    expect(await generator.generate(input)).toBe("Agy title");
    expect(nativeGenerate).toHaveBeenCalledTimes(1);

    now += TITLE_PROVIDER_COOLDOWN_MS - 1;
    expect(await generator.generate(input)).toBe("Agy title");
    expect(nativeGenerate).toHaveBeenCalledTimes(1);

    now += 1;
    nativeGenerate.mockResolvedValueOnce("Codex recovered");
    expect(await generator.generate(input)).toBe("Codex recovered");
    expect(nativeGenerate).toHaveBeenCalledTimes(2);
  });

  it("clears codex cooldown immediately when reset('codex') is called", async () => {
    const nativeGenerate = vi.fn(async () => null);
    const generator = new ThreadTitleGenerator({ nativeGenerate });

    expect(await generator.generate(input)).toBeNull();
    expect(nativeGenerate).toHaveBeenCalledTimes(1);

    expect(await generator.generate(input)).toBeNull();
    expect(nativeGenerate).toHaveBeenCalledTimes(1);

    generator.reset("codex");
    nativeGenerate.mockResolvedValueOnce("Recovered");
    expect(await generator.generate(input)).toBe("Recovered");
    expect(nativeGenerate).toHaveBeenCalledTimes(2);
  });

  it("tries current thread's own sampler before fallback pool and skips duplicating it in pool", async () => {
    const ownSample = vi.fn(async () => {
      throw new Error("own failed");
    });
    const claudeSample = vi.fn(async () => '{"title":"Claude pool title"}');
    const generator = new ThreadTitleGenerator({
      loadedThread: () => ({ harnessId: "antigravity" }),
      adapters: () =>
        new Map([
          ["antigravity", makeAdapter("antigravity", ownSample)],
          ["claude-code", makeAdapter("claude-code", claudeSample)],
        ]),
    });

    expect(await generator.generate(input)).toBe("Claude pool title");
    expect(ownSample).toHaveBeenCalledTimes(1);
    expect(claudeSample).toHaveBeenCalledTimes(1);
  });

  it("falls back to current thread session.sample when adapter has no sample method", async () => {
    const sessionSample = vi.fn(async () => '{"title":"Session sample title"}');
    const agySample = vi.fn(async () => '{"title":"Pool title"}');
    const generator = new ThreadTitleGenerator({
      loadedThread: () => ({ harnessId: "custom-harness", session: { sample: sessionSample } }),
      adapters: () => new Map([["antigravity", makeAdapter("antigravity", agySample)]]),
    });

    expect(await generator.generate(input)).toBe("Session sample title");
    expect(sessionSample).toHaveBeenCalledTimes(1);
    expect(agySample).not.toHaveBeenCalled();
  });

  it("aborts timed-out samples, cools down the provider, and moves to the next pool provider", async () => {
    vi.useFakeTimers();
    let agyAborted = false;
    const agySample = vi.fn(
      (request: HarnessSampleRequest) =>
        new Promise<string>((_, reject) => {
          request.signal.addEventListener("abort", () => {
            agyAborted = true;
            reject(request.signal.reason);
          });
        }),
    );
    const claudeSample = vi.fn(async () => '{"title":"Claude backup"}');
    const generator = new ThreadTitleGenerator({
      adapters: () =>
        new Map([
          ["antigravity", makeAdapter("antigravity", agySample)],
          ["claude-code", makeAdapter("claude-code", claudeSample)],
        ]),
      timeoutMs: 50,
    });

    const pending = generator.generate(input);
    await vi.advanceTimersByTimeAsync(50);
    expect(await pending).toBe("Claude backup");
    expect(agyAborted).toBe(true);
    expect(agySample).toHaveBeenCalledTimes(1);

    // Second call skips cooling-down antigravity immediately.
    expect(await generator.generate(input)).toBe("Claude backup");
    expect(agySample).toHaveBeenCalledTimes(1);
    expect(claudeSample).toHaveBeenCalledTimes(2);
  });

  it("returns null gracefully when all providers fail or are unavailable", async () => {
    const generator = new ThreadTitleGenerator({
      nativeGenerate: async () => null,
      adapters: () =>
        new Map([
          ["antigravity", makeAdapter("antigravity", async () => "not json")],
          [
            "claude-code",
            makeAdapter("claude-code", async () => {
              throw new Error("boom");
            }),
          ],
        ]),
    });

    expect(await generator.generate(input)).toBeNull();
  });
});
