import { describe, expect, it, vi } from "vitest";
import { raceVersionedCatalog } from "../src/index.js";

interface MockCatalog {
  readonly id: string;
  readonly generatedAt: string;
}

const T0 = "2026-12-01T00:00:00.000Z";
const T1 = "2026-12-02T00:00:00.000Z";
const T2 = "2026-12-03T00:00:00.000Z";
const T3 = "2026-12-04T00:00:00.000Z";

const getTimestampMs = (item: MockCatalog) => Date.parse(item.generatedAt);

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

describe("raceVersionedCatalog", () => {
  it("rejects stale mirrors faster than primary and waits for authoritative primary", async () => {
    let slowMirrorAborted = false;
    const outcome = await raceVersionedCatalog<MockCatalog>({
      primaryUrl: "https://primary.example/catalog.json",
      mirrorUrls: ["https://fastly.example/catalog.json", "https://gcore.example/catalog.json"],
      minTimestampMs: Date.parse(T2),
      getTimestampMs,
      fetcher: async (url, signal) => {
        if (url.includes("fastly")) {
          // Stale mirror responds immediately (faster than primary).
          return { id: "stale-fastly", generatedAt: T1 };
        }
        if (url.includes("gcore")) {
          await delay(5_000, signal).catch((error) => {
            slowMirrorAborted = true;
            throw error;
          });
          return { id: "slow-gcore", generatedAt: T2 };
        }
        await delay(25, signal);
        return { id: "fresh-primary", generatedAt: T3 };
      },
    });

    expect(outcome).toEqual({
      result: { id: "fresh-primary", generatedAt: T3 },
      url: "https://primary.example/catalog.json",
      fromMirror: false,
    });
    expect(slowMirrorAborted).toBe(true);
  });

  it("rejects when primary fails and all mirrors only return stale catalogs below baseline", async () => {
    await expect(
      raceVersionedCatalog<MockCatalog>({
        primaryUrl: "https://primary.example/catalog.json",
        mirrorUrls: ["https://fastly.example/catalog.json", "https://cdn.example/catalog.json"],
        minTimestampMs: Date.parse(T2),
        getTimestampMs,
        fetcher: async (url) => {
          if (url.includes("primary")) {
            throw new Error("HTTP 503");
          }
          return { id: "stale", generatedAt: url.includes("fastly") ? T1 : T0 };
        },
      }),
    ).rejects.toThrow("HTTP 503");
  });

  it("returns accepted mirror immediately on normal load, aborts other mirrors, and fires onPrimaryFresher", async () => {
    let primaryAborted = false;
    let slowMirrorAborted = false;
    let releasePrimary!: () => void;
    const primaryGate = new Promise<void>((resolve) => {
      releasePrimary = resolve;
    });
    const fresherUpdates: MockCatalog[] = [];

    const outcome = await raceVersionedCatalog<MockCatalog>({
      primaryUrl: "https://primary.example/catalog.json",
      mirrorUrls: ["https://fastly.example/catalog.json", "https://gcore.example/catalog.json"],
      minTimestampMs: Date.parse(T1),
      preferPrimaryGraceMs: 0,
      getTimestampMs,
      onPrimaryFresher: (result) => {
        fresherUpdates.push(result);
      },
      fetcher: async (url, signal) => {
        if (url.includes("fastly")) {
          return { id: "mirror-v2", generatedAt: T2 };
        }
        if (url.includes("gcore")) {
          await delay(5_000, signal).catch((error) => {
            slowMirrorAborted = true;
            throw error;
          });
          return { id: "gcore-v2", generatedAt: T2 };
        }
        signal.addEventListener("abort", () => {
          primaryAborted = true;
        });
        await primaryGate;
        return { id: "primary-v3", generatedAt: T3 };
      },
    });

    expect(outcome).toEqual({
      result: { id: "mirror-v2", generatedAt: T2 },
      url: "https://fastly.example/catalog.json",
      fromMirror: true,
    });
    expect(slowMirrorAborted).toBe(true);
    expect(primaryAborted).toBe(false);
    expect(fresherUpdates).toEqual([]);

    releasePrimary();
    await vi.waitFor(() => {
      expect(fresherUpdates).toEqual([{ id: "primary-v3", generatedAt: T3 }]);
    });
  });

  it("holds same-timestamp mirror during active refresh grace window to prefer fresher primary", async () => {
    const outcome = await raceVersionedCatalog<MockCatalog>({
      primaryUrl: "https://primary.example/catalog.json",
      mirrorUrls: ["https://fastly.example/catalog.json"],
      minTimestampMs: Date.parse(T1),
      preferPrimaryGraceMs: 500,
      getTimestampMs,
      fetcher: async (url, signal) => {
        if (url.includes("fastly")) {
          return { id: "mirror-old", generatedAt: T1 };
        }
        await delay(25, signal);
        return { id: "primary-new", generatedAt: T2 };
      },
    });

    expect(outcome).toEqual({
      result: { id: "primary-new", generatedAt: T2 },
      url: "https://primary.example/catalog.json",
      fromMirror: false,
    });
  });

  it("does not wait grace window on active refresh when mirror is already strictly fresher than baseline", async () => {
    let releasePrimary!: () => void;
    const primaryGate = new Promise<void>((resolve) => {
      releasePrimary = resolve;
    });
    const fresherUpdates: MockCatalog[] = [];

    const startedAt = Date.now();
    const outcome = await raceVersionedCatalog<MockCatalog>({
      primaryUrl: "https://primary.example/catalog.json",
      mirrorUrls: ["https://fastly.example/catalog.json"],
      minTimestampMs: Date.parse(T1),
      preferPrimaryGraceMs: 5_000,
      getTimestampMs,
      onPrimaryFresher: (result) => {
        fresherUpdates.push(result);
      },
      fetcher: async (url) => {
        if (url.includes("fastly")) {
          return { id: "mirror-v2", generatedAt: T2 };
        }
        await primaryGate;
        return { id: "primary-v3", generatedAt: T3 };
      },
    });

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(outcome.fromMirror).toBe(true);
    expect(outcome.result.id).toBe("mirror-v2");

    releasePrimary();
    await vi.waitFor(() => {
      expect(fresherUpdates).toEqual([{ id: "primary-v3", generatedAt: T3 }]);
    });
  });

  it("falls back to held mirror when primary exceeds grace window and still catches up via onPrimaryFresher", async () => {
    let releasePrimary!: () => void;
    const primaryGate = new Promise<void>((resolve) => {
      releasePrimary = resolve;
    });
    const fresherUpdates: MockCatalog[] = [];

    const outcome = await raceVersionedCatalog<MockCatalog>({
      primaryUrl: "https://primary.example/catalog.json",
      mirrorUrls: ["https://fastly.example/catalog.json"],
      minTimestampMs: Date.parse(T1),
      preferPrimaryGraceMs: 35,
      getTimestampMs,
      onPrimaryFresher: (result) => {
        fresherUpdates.push(result);
      },
      fetcher: async (url) => {
        if (url.includes("fastly")) {
          return { id: "mirror-v1", generatedAt: T1 };
        }
        await primaryGate;
        return { id: "primary-v2", generatedAt: T2 };
      },
    });

    expect(outcome).toEqual({
      result: { id: "mirror-v1", generatedAt: T1 },
      url: "https://fastly.example/catalog.json",
      fromMirror: true,
    });

    releasePrimary();
    await vi.waitFor(() => {
      expect(fresherUpdates).toEqual([{ id: "primary-v2", generatedAt: T2 }]);
    });
  });

  it("falls back immediately to held mirror when primary fails during grace window, and enforces timeoutMs on stalled background primary", async () => {
    const startedAt = Date.now();
    const fallbackOutcome = await raceVersionedCatalog<MockCatalog>({
      primaryUrl: "https://primary.example/catalog.json",
      mirrorUrls: ["https://fastly.example/catalog.json"],
      minTimestampMs: Date.parse(T1),
      preferPrimaryGraceMs: 5_000,
      getTimestampMs,
      fetcher: async (url, signal) => {
        if (url.includes("fastly")) {
          return { id: "mirror-v1", generatedAt: T1 };
        }
        await delay(10, signal);
        throw new Error("HTTP 502");
      },
    });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(fallbackOutcome.result.id).toBe("mirror-v1");

    let primaryTimedOut = false;
    const fastOutcome = await raceVersionedCatalog<MockCatalog>({
      primaryUrl: "https://primary.example/catalog.json",
      mirrorUrls: ["https://fastly.example/catalog.json"],
      timeoutMs: 50,
      getTimestampMs,
      onPrimaryFresher: () => undefined,
      fetcher: async (url, signal) => {
        if (url.includes("fastly")) {
          return { id: "mirror-v1", generatedAt: T1 };
        }
        await delay(5_000, signal).catch((error) => {
          primaryTimedOut = true;
          throw error;
        });
        return { id: "primary-never", generatedAt: T2 };
      },
    });
    expect(fastOutcome.result.id).toBe("mirror-v1");
    await vi.waitFor(() => {
      expect(primaryTimedOut).toBe(true);
    });
  });

  it("rejects unparseable or non-positive timestamps when a valid baseline exists", async () => {
    await expect(
      raceVersionedCatalog<MockCatalog>({
        primaryUrl: "https://primary.example/catalog.json",
        mirrorUrls: ["https://fastly.example/catalog.json", "https://cdn.example/catalog.json"],
        minTimestampMs: Date.parse(T2),
        getTimestampMs: (item) => (item.generatedAt === "zero" ? 0 : Date.parse(item.generatedAt)),
        fetcher: async (url) => {
          if (url.includes("fastly")) {
            return { id: "nan-mirror", generatedAt: "not-a-date" };
          }
          if (url.includes("cdn")) {
            return { id: "zero-mirror", generatedAt: "zero" };
          }
          throw new Error("HTTP 503");
        },
      }),
    ).rejects.toThrow("stale catalog");
  });

  it("re-validates held bestMirror against dynamic baseline on grace timeout and primary failure", async () => {
    // 1) Grace timeout after baseline advances to T2 must reject held T1 mirror.
    let baselineMs = Date.parse(T1);
    await expect(
      raceVersionedCatalog<MockCatalog>({
        primaryUrl: "https://primary.example/catalog.json",
        mirrorUrls: ["https://fastly.example/catalog.json"],
        minTimestampMs: () => baselineMs,
        preferPrimaryGraceMs: 40,
        getTimestampMs,
        fetcher: async (url, signal) => {
          if (url.includes("fastly")) {
            setTimeout(() => {
              baselineMs = Date.parse(T2);
            }, 10);
            return { id: "mirror-v1", generatedAt: T1 };
          }
          await delay(5_000, signal);
          return { id: "primary-never", generatedAt: T3 };
        },
      }),
    ).rejects.toThrow("stale catalog");

    // 2) Primary failure during grace after baseline advances to T2 must reject held T1 mirror.
    baselineMs = Date.parse(T1);
    await expect(
      raceVersionedCatalog<MockCatalog>({
        primaryUrl: "https://primary.example/catalog.json",
        mirrorUrls: ["https://fastly.example/catalog.json"],
        minTimestampMs: () => baselineMs,
        preferPrimaryGraceMs: 500,
        getTimestampMs,
        fetcher: async (url, signal) => {
          if (url.includes("fastly")) {
            return { id: "mirror-v1", generatedAt: T1 };
          }
          await delay(15, signal);
          baselineMs = Date.parse(T2);
          throw new Error("HTTP 503");
        },
      }),
    ).rejects.toThrow("stale catalog");
  });
});
