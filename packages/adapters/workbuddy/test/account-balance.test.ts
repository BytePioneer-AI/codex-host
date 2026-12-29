import { spawn as realSpawn, type ChildProcess } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { lstatSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessAccountSnapshotSchema } from "@codexhost/shared-contracts";

import {
  WorkBuddyBalanceService,
  type WorkBuddyBalanceDependencies,
} from "../src/account-balance.js";
import { WORKBUDDY_DISTRIBUTIONS, type WorkBuddyDistribution } from "../src/distribution.js";

const FREE_CODE_1 = "TCACA_code_001_PqouKr6QWV";
const PAID_CODE_1 = "TCACA_code_002_AkiJS3ZHF5";

const services: WorkBuddyBalanceService[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const service of services.splice(0)) service.close();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "wb-balance-test-"));
  tempDirs.push(dir);
  return dir;
}

function deriveTestKey(secret: string): { key: Buffer; keyId: string } {
  const key = createHash("sha256").update(secret, "utf8").digest();
  const keyId = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return { key, keyId };
}

function encodeU32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0, 0);
  return out;
}

function encodeLengthPrefixed(value: string): Buffer {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([encodeU32(bytes.length), bytes]);
}

function sealEnvelope(
  plainText: string,
  secret: string,
  options: {
    suite?: number;
    tamperTag?: boolean;
    extraKey?: boolean;
    nonCanonicalNonce?: boolean;
  } = {},
): { $wbEncrypted: number; envelope: string } {
  const { key, keyId } = deriveTestKey(secret);
  const nonce = randomBytes(12);
  const suite = options.suite ?? 1;
  const aad = Buffer.concat([
    Buffer.from("WB-AAD\0", "ascii"),
    Buffer.from([1]),
    encodeLengthPrefixed("WBEV1"),
    encodeLengthPrefixed("sym-v1"),
    encodeU32(suite),
    encodeLengthPrefixed(keyId),
    Buffer.from([2, 0, 0]),
  ]);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    if (options.tamperTag) tag[0] = tag[0]! ^ 0xff;
    const envelopeObject: Record<string, unknown> = {
      suite,
      keyId,
      nonce: options.nonCanonicalNonce
        ? nonce.toString("base64").replace(/=+$/u, "") + "==="
        : nonce.toString("base64"),
      authTag: tag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
    if (options.extraKey) envelopeObject.extra = true;
    return {
      $wbEncrypted: 1,
      envelope: Buffer.from(JSON.stringify(envelopeObject), "utf8").toString("base64"),
    };
  } finally {
    key.fill(0);
  }
}

interface FixtureInfo {
  token: string;
  uid?: string;
  domain?: unknown;
  enterpriseId?: unknown;
  encryptedToken?: unknown;
}

async function writeInfoFile(
  directory: string,
  distribution: WorkBuddyDistribution,
  input: FixtureInfo,
  rootOverride?: string,
): Promise<string> {
  const root =
    rootOverride ?? path.join(directory, WORKBUDDY_DISTRIBUTIONS[distribution].dataFolderName);
  const authDir = path.join(root, "auth");
  mkdirSync(authDir, { recursive: true, mode: 0o700 });
  const file = path.join(authDir, `${WORKBUDDY_DISTRIBUTIONS[distribution].authenticationId}.info`);
  const body = {
    account: {
      uid: input.uid ?? "test-uid-001",
      ...(input.enterpriseId !== undefined ? { enterpriseId: input.enterpriseId } : {}),
    },
    auth: {
      accessToken: input.encryptedToken ?? input.token,
      ...(input.domain !== undefined ? { domain: input.domain } : {}),
    },
    accounts: [],
    allAccounts: [],
  };
  writeFileSync(file, JSON.stringify(body), { mode: 0o600 });
  return file;
}

interface FetchCall {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
  redirect: string | undefined;
  signal: AbortSignal | undefined;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function summaryPayload(input: {
  packages: Array<{ code: string; remain: unknown }>;
  subscriptionPackageCode?: string;
  isPaidUser?: boolean;
}): Record<string, unknown> {
  return {
    code: 0,
    data: {
      Packages: input.packages.map((item) => ({
        PackageCode: item.code,
        CycleRemainCapacity: item.remain,
      })),
      SubscriptionPackageCode: input.subscriptionPackageCode ?? "",
      IsPaidUser: input.isPaidUser ?? false,
    },
  };
}

function packagesPayload(
  accounts: unknown[] = [],
  totalCount = accounts.length,
): Record<string, unknown> {
  return { code: 0, data: { Accounts: accounts, TotalCount: totalCount } };
}

function createFetchMock(
  handler: (
    url: string,
    init: RequestInit | undefined,
    headers: Record<string, string>,
  ) => Response | Promise<Response>,
) {
  const calls: FetchCall[] = [];
  const fn = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawHeaders)) headers[key] = String(value);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({
      url,
      method: init?.method,
      headers,
      body,
      redirect: init?.redirect,
      signal: init?.signal ?? undefined,
    });
    return handler(url, init, headers);
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

function defaultPersonalHandler(options?: {
  summary?: Record<string, unknown>;
  paid?: Record<string, unknown>;
  free?: Record<string, unknown>;
}) {
  return (url: string) => {
    if (url.endsWith("/billing/meter/get-user-resource-summary")) {
      return jsonResponse(
        options?.summary ?? summaryPayload({ packages: [{ code: PAID_CODE_1, remain: 355.14 }] }),
      );
    }
    if (url.endsWith("/billing/meter/get-user-resource-paid-packages")) {
      return jsonResponse(options?.paid ?? packagesPayload());
    }
    if (url.endsWith("/billing/meter/get-user-resource-free-packages")) {
      return jsonResponse(options?.free ?? packagesPayload());
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
}

function makeService(options: {
  distribution?: WorkBuddyDistribution;
  platform?: NodeJS.Platform;
  directory: string;
  environment?: NodeJS.ProcessEnv;
  dependencies?: WorkBuddyBalanceDependencies;
  label?: string;
}): WorkBuddyBalanceService {
  const distribution = options.distribution ?? "global";
  const service = new WorkBuddyBalanceService({
    distribution,
    platform: options.platform ?? process.platform,
    environment: options.environment ?? { HOME: options.directory },
    label: options.label ?? WORKBUDDY_DISTRIBUTIONS[distribution].displayName,
    dependencies: options.dependencies ?? {},
  });
  services.push(service);
  return service;
}

/** Runs the real WORKBUDDY_BALANCE_INFO_SCRIPT under process.execPath with a _linkedBinding shim. */
async function nodeChildHarness(options: {
  directory: string;
  secret: string;
  onSpawn?: (command: string, args: readonly string[]) => void;
}) {
  const shimPath = path.join(options.directory, "wb-test-binding-shim.cjs");
  writeFileSync(
    shimPath,
    [
      "const original = process._linkedBinding ? process._linkedBinding.bind(process) : null;",
      "process._linkedBinding = (name) => {",
      '  if (name === "electron_browser_workbuddy_storage") {',
      "    return { loggerGet: () => JSON.stringify({ version: 1, atRestSecretKey: process.env.WB_TEST_AT_REST_KEY }) };",
      "  }",
      "  return original ? original(name) : undefined;",
      "};",
    ].join("\n"),
    "utf8",
  );
  let spawnCount = 0;
  const spawn: NonNullable<WorkBuddyBalanceDependencies["spawn"]> = (
    command,
    args,
    spawnOptions,
  ) => {
    spawnCount += 1;
    options.onSpawn?.(command, args);
    return realSpawn(process.execPath, [...args], {
      ...spawnOptions,
      env: {
        ...(spawnOptions.env ?? {}),
        NODE_OPTIONS: `--require ${shimPath}`,
        WB_TEST_AT_REST_KEY: options.secret,
      },
    });
  };
  return { spawn, count: () => spawnCount };
}

function nodePlainTextSpawn(): NonNullable<WorkBuddyBalanceDependencies["spawn"]> {
  return (command, args, options) => realSpawn(command, [...args], options);
}

function fakeChildProcess() {
  const child = new EventEmitter() as EventEmitter & Partial<ChildProcess>;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => true);
  return child;
}

describe("WorkBuddyBalanceService credential decryption and security", () => {
  it("decrypts encrypted .info accessToken through the real child script and sends native headers to the fixed global origin", async () => {
    const dir = await tempDir();
    const secret = randomBytes(32).toString("base64");
    const token = `synthetic-test-token-${randomBytes(6).toString("hex")}`;
    await writeInfoFile(dir, "global", {
      token,
      uid: "synthetic-uid-9",
      domain: "tenant.example.test",
      encryptedToken: sealEnvelope(token, secret),
    });
    const child = await nodeChildHarness({ directory: dir, secret });
    const mock = createFetchMock(defaultPersonalHandler());

    const service = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: child.spawn,
        resolveElectronExecutable: () => process.execPath,
      },
    });

    const balance = await service.refreshBalance();
    expect(balance).toEqual({
      amount: 355.14,
      currency: "credits",
      label: "WorkBuddy",
    });
    expect(service.credits()).toBeNull();
    expect(mock.calls.length).toBe(3);
    const expectedHeaders = {
      Authorization: `Bearer ${token}`,
      "X-User-Id": "synthetic-uid-9",
      "X-Domain": "tenant.example.test",
      Accept: "application/json",
      "Content-Type": "application/json",
      "Accept-Language": "en",
    };
    for (const call of mock.calls) {
      expect(call.url.startsWith("https://www.workbuddy.ai/billing/meter/")).toBe(true);
      expect(call.method).toBe("POST");
      expect(call.redirect).toBe("error");
      for (const [key, value] of Object.entries(expectedHeaders)) {
        expect(call.headers[key]).toBe(value);
      }
    }
  });

  it("accepts a plaintext accessToken without requiring Electron _linkedBinding", async () => {
    const dir = await tempDir();
    const token = "plain-token-abcdef123456";
    await writeInfoFile(dir, "global", { token });
    const mock = createFetchMock(defaultPersonalHandler());
    let spawnCommand = "";
    const service = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        resolveElectronExecutable: () => process.execPath,
        spawn: (command, args, spawnOptions) => {
          spawnCommand = command;
          return realSpawn(command, [...args], spawnOptions);
        },
      },
    });
    expect(spawnCommand).toBe("");
    const balance = await service.refreshBalance();
    expect(balance?.amount).toBe(355.14);
    expect(spawnCommand).toBe(process.execPath);
    expect(mock.calls[0]?.headers.Authorization).toBe(`Bearer ${token}`);
    expect(mock.calls[0]?.headers["X-Domain"]).toBeUndefined();
  });

  it("never requests paid packages for free-only CN summaries unless refresh is forced", async () => {
    const dir = await tempDir();
    await writeInfoFile(dir, "cn", { token: "cn-token-1234567890" });
    const mock = createFetchMock(
      defaultPersonalHandler({
        summary: summaryPayload({
          packages: [{ code: FREE_CODE_1, remain: 166.90000015 }],
        }),
      }),
    );
    const service = makeService({
      distribution: "cn",
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: nodePlainTextSpawn(),
        resolveElectronExecutable: () => process.execPath,
      },
    });

    const rows = await service.inspectAccounts();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.balance).toEqual({
      amount: 166.9,
      currency: "credits",
      label: "WorkBuddy CN",
    });
    const urls = mock.calls.map((call) => call.url);
    expect(
      urls.filter((url) => url.endsWith("/billing/meter/get-user-resource-paid-packages")),
    ).toHaveLength(0);
    expect(
      urls.filter((url) => url.endsWith("/billing/meter/get-user-resource-summary")),
    ).toHaveLength(1);
    expect(
      urls.filter((url) => url.endsWith("/billing/meter/get-user-resource-free-packages")),
    ).toHaveLength(1);
    expect(mock.calls.every((call) => call.url.startsWith("https://www.workbuddy.cn/"))).toBe(true);
    expect(mock.calls.every((call) => call.headers["Accept-Language"] === "zh")).toBe(true);
    const freeCall = mock.calls.find((call) =>
      call.url.endsWith("/billing/meter/get-user-resource-free-packages"),
    );
    expect(freeCall?.body).toMatchObject({ PageNumber: 1, PageSize: 200, Status: [0, 3] });
    expect(String(freeCall?.body?.SlicePeriodStartTime)).toMatch(/^\d{4}-\d{2}-\d{2} 00:00:00$/u);
    expect(String(freeCall?.body?.SlicePeriodEndTime)).toMatch(/^\d{4}-\d{2}-\d{2} 23:59:59$/u);

    // Forced refresh bypasses cooldown and queries paid packages too.
    await service.inspectAccounts({ refresh: true });
    expect(
      mock.calls.filter((call) =>
        call.url.endsWith("/billing/meter/get-user-resource-paid-packages"),
      ),
    ).toHaveLength(1);
  });

  it("queries paid packages for non-free summaries and paginates page 2", async () => {
    const dir = await tempDir();
    await writeInfoFile(dir, "cn", { token: "cn-token-1234567890" });
    const paidPageAccounts = Array.from({ length: 200 }, (_, index) => ({
      ResourceId: `r-${index}`,
    }));
    let paidCalls = 0;
    const mock = createFetchMock((url) => {
      if (url.endsWith("/billing/meter/get-user-resource-summary")) {
        return jsonResponse(
          summaryPayload({
            packages: [
              { code: FREE_CODE_1, remain: 10 },
              { code: PAID_CODE_1, remain: 20.25 },
            ],
            subscriptionPackageCode: PAID_CODE_1,
            isPaidUser: true,
          }),
        );
      }
      if (url.endsWith("/billing/meter/get-user-resource-paid-packages")) {
        paidCalls += 1;
        return jsonResponse(
          paidCalls % 2 === 0
            ? packagesPayload([{ ResourceId: "r-200" }], 201)
            : packagesPayload(paidPageAccounts, 201),
        );
      }
      if (url.endsWith("/billing/meter/get-user-resource-free-packages")) {
        return jsonResponse(packagesPayload([{ ResourceId: "r-free" }], 1));
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const service = makeService({
      distribution: "cn",
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: nodePlainTextSpawn(),
        resolveElectronExecutable: () => process.execPath,
      },
    });
    await service.inspectAccounts();
    const paidRequests = mock.calls.filter((call) =>
      call.url.endsWith("/billing/meter/get-user-resource-paid-packages"),
    );
    expect(paidRequests.map((call) => call.body?.PageNumber)).toEqual([1, 2]);
    expect(paidRequests[0]?.body).toMatchObject({
      PageSize: 200,
      Status: [0, 3],
      NeedRenewInfo: true,
    });
    expect(service.balance()?.amount).toBe(30.25);
  });

  it("fails closed on symlink, missing, or oversized .info before spawning and honors CODEBUDDY_AUTH_FILE_PATH", async () => {
    const dir = await tempDir();
    const target = await writeInfoFile(dir, "global", { token: "token-for-symlink-123" });
    const symlinkRoot = path.join(dir, "link-root");
    mkdirSync(path.join(symlinkRoot, "auth"), { recursive: true });
    symlinkSync(target, path.join(symlinkRoot, "auth", "workbuddy-desktop-ai.info"));

    const mock = createFetchMock(defaultPersonalHandler());
    const spawnSpy = vi.fn();
    const symlinkService = new WorkBuddyBalanceService({
      distribution: "global",
      platform: process.platform,
      environment: { WORKBUDDY_CONFIG_DIR: symlinkRoot },
      label: "WorkBuddy",
      dependencies: {
        fetch: mock.fetch,
        spawn: spawnSpy,
        resolveElectronExecutable: () => process.execPath,
      },
    });
    services.push(symlinkService);
    expect(await symlinkService.inspectAccounts()).toEqual([]);
    expect(await symlinkService.refreshBalance()).toBeNull();
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(mock.calls).toHaveLength(0);

    const overrideService = new WorkBuddyBalanceService({
      distribution: "global",
      platform: process.platform,
      environment: {
        CODEBUDDY_AUTH_FILE_PATH: target,
        WORKBUDDY_CONFIG_DIR: path.join(dir, "missing"),
      },
      label: "WorkBuddy",
      dependencies: {
        fetch: mock.fetch,
        spawn: nodePlainTextSpawn(),
        resolveElectronExecutable: () => process.execPath,
      },
    });
    services.push(overrideService);
    expect((await overrideService.refreshBalance())?.amount).toBe(355.14);

    const bigFile = path.join(dir, "big.info");
    writeFileSync(bigFile, Buffer.alloc(16 * 1024 * 1024 + 1, 0x61));
    const spawnBefore = spawnSpy.mock.calls.length;
    const bigService = new WorkBuddyBalanceService({
      distribution: "global",
      platform: process.platform,
      environment: { CODEBUDDY_AUTH_FILE_PATH: bigFile },
      label: "WorkBuddy",
      dependencies: {
        fetch: mock.fetch,
        spawn: spawnSpy,
        resolveElectronExecutable: () => process.execPath,
      },
    });
    services.push(bigService);
    expect(await bigService.refreshBalance()).toBeNull();
    expect(spawnSpy.mock.calls.length).toBe(spawnBefore);
    expect(lstatSync(bigFile).isFile()).toBe(true);
  });

  it.each([
    ["tampered GCM tag", "tamperTag"],
    ["wrong keyId", "wrongKeyId"],
    ["unsupported suite", "suite"],
    ["extra inner key", "extraKey"],
    ["non-canonical nonce base64", "nonCanonical"],
    ["asym-v1 wrapper", "asymWrapper"],
    ["header injection in decrypted token", "badTokenHeader"],
  ])(
    "rejects malformed or hostile credential envelopes (%s) without any fetch",
    async (_label, kind) => {
      const dir = await tempDir();
      const secret = randomBytes(32).toString("base64");
      const token =
        kind === "badTokenHeader"
          ? "bad-token\r\nX-Injected: 1"
          : `safe-token-${randomBytes(4).toString("hex")}`;
      let encryptedToken: Record<string, unknown> = sealEnvelope(token, secret);
      if (kind === "tamperTag") encryptedToken = sealEnvelope(token, secret, { tamperTag: true });
      if (kind === "suite") encryptedToken = sealEnvelope(token, secret, { suite: 2 });
      if (kind === "extraKey") encryptedToken = sealEnvelope(token, secret, { extraKey: true });
      if (kind === "nonCanonical") {
        encryptedToken = sealEnvelope(token, secret, { nonCanonicalNonce: true });
      }
      if (kind === "wrongKeyId") {
        const inner = JSON.parse(
          Buffer.from(encryptedToken.envelope as string, "base64").toString("utf8"),
        ) as Record<string, unknown>;
        inner.keyId = "0123456789abcdef";
        encryptedToken = {
          $wbEncrypted: 1,
          envelope: Buffer.from(JSON.stringify(inner), "utf8").toString("base64"),
        };
      }
      if (kind === "asymWrapper") {
        encryptedToken = { ...encryptedToken, scheme: "asym-v1" };
      }
      await writeInfoFile(dir, "global", { token, encryptedToken });
      const child = await nodeChildHarness({ directory: dir, secret });
      const mock = createFetchMock(defaultPersonalHandler());
      const service = makeService({
        directory: dir,
        dependencies: {
          fetch: mock.fetch,
          spawn: child.spawn,
          resolveElectronExecutable: () => process.execPath,
        },
      });
      expect(await service.refreshBalance()).toBeNull();
      expect(child.count()).toBe(1); // non-retriable credential errors do not hammer child spawns inside one flight
      expect(await service.inspectAccounts()).toEqual([]); // within cooldown: no extra spawn
      expect(child.count()).toBe(1);
      expect(mock.calls).toHaveLength(0);
    },
  );

  it("rejects all-zero at-rest key payloads even with a matching envelope", async () => {
    const dir = await tempDir();
    const zeroSecret = Buffer.alloc(32).toString("base64");
    await writeInfoFile(dir, "global", {
      token: "token-1234567890",
      encryptedToken: sealEnvelope("token-1234567890", zeroSecret),
    });
    const child = await nodeChildHarness({ directory: dir, secret: zeroSecret });
    const mock = createFetchMock(defaultPersonalHandler());
    const service = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: child.spawn,
        resolveElectronExecutable: () => process.execPath,
      },
    });
    expect(await service.refreshBalance()).toBeNull();
    expect(mock.calls).toHaveLength(0);
  });

  it("rejects hostile enterpriseId, header-unsafe uid/domain without downgrading to personal or fetching", async () => {
    const dir = await tempDir();
    const mock = createFetchMock(defaultPersonalHandler());
    const dependencies: WorkBuddyBalanceDependencies = {
      fetch: mock.fetch,
      spawn: nodePlainTextSpawn(),
      resolveElectronExecutable: () => process.execPath,
    };

    await writeInfoFile(dir, "global", {
      token: "enterprise-token-123456",
      enterpriseId: "ent-1\r\nX-Admin: 1",
    });
    const entService = makeService({ directory: dir, dependencies });
    expect(await entService.refreshBalance()).toBeNull();
    expect(await entService.inspectAccounts()).toEqual([]);

    await writeInfoFile(dir, "global", { token: "token-123456789", uid: "uid with space" });
    const uidService = makeService({ directory: dir, dependencies });
    expect(await uidService.refreshBalance()).toBeNull();

    await writeInfoFile(dir, "global", {
      token: "token-123456789",
      domain: "bad domain with space",
    });
    const domainService = makeService({ directory: dir, dependencies });
    expect(await domainService.inspectAccounts()).toEqual([]);

    expect(mock.calls).toHaveLength(0);
  });

  it("discards child stderr, caps child stdout at 64 KiB with SIGKILL, and validates child JSON fields", async () => {
    const dir = await tempDir();
    await writeInfoFile(dir, "global", { token: "token-123456789" });
    const mock = createFetchMock(defaultPersonalHandler());

    const overflowChild = fakeChildProcess();
    const overflowService = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: () => {
          queueMicrotask(() => {
            overflowChild.stderr?.write("SECRET_STDERR token=secret-xyz\n");
            overflowChild.stdout?.write(Buffer.alloc(70 * 1024, 0x61));
          });
          return overflowChild as unknown as ChildProcess;
        },
        resolveElectronExecutable: () => process.execPath,
      },
    });
    expect(await overflowService.refreshBalance()).toBeNull();
    expect(overflowChild.kill).toHaveBeenCalledWith("SIGKILL");
    expect(mock.calls).toHaveLength(0);

    for (const badOutput of [
      { token: "bad\nheader", uid: "u" },
      { token: "good-token-123", uid: "u\ninject" },
      { token: "good-token-123", uid: "u", enterpriseId: "" },
      { token: "good-token-123", uid: "u", extraUnknown: true },
    ]) {
      const invalidChild = fakeChildProcess();
      const invalidService = makeService({
        directory: dir,
        dependencies: {
          fetch: mock.fetch,
          spawn: () => {
            queueMicrotask(() => {
              invalidChild.stdout?.write(JSON.stringify(badOutput));
              invalidChild.stdout?.end();
              invalidChild.emit("close", 0, null);
            });
            return invalidChild as unknown as ChildProcess;
          },
          resolveElectronExecutable: () => process.execPath,
        },
      });
      expect(await invalidService.refreshBalance()).toBeNull();
    }
    expect(mock.calls).toHaveLength(0);
  });

  it("kills a hanging child after childTimeoutMs and skips when Electron executable is unavailable", async () => {
    const dir = await tempDir();
    await writeInfoFile(dir, "global", { token: "token-123456789" });
    const hangingChild = fakeChildProcess();
    const mock = createFetchMock(defaultPersonalHandler());
    const timeoutService = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        childTimeoutMs: 60,
        totalTimeoutMs: 2_000,
        spawn: () => hangingChild as unknown as ChildProcess,
        resolveElectronExecutable: () => process.execPath,
      },
    });
    const started = Date.now();
    expect(await timeoutService.refreshBalance()).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(hangingChild.kill).toHaveBeenCalledWith("SIGKILL");
    expect(mock.calls).toHaveLength(0);

    const noElectronSpawn = vi.fn();
    const noElectron = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: noElectronSpawn,
        resolveElectronExecutable: () => undefined,
      },
    });
    expect(await noElectron.refreshBalance()).toBeNull();
    expect(await noElectron.refreshCredits()).toBeNull();
    expect(await noElectron.inspectAccounts()).toEqual([]);
    expect(noElectronSpawn).not.toHaveBeenCalled();
    expect(mock.calls).toHaveLength(0);
  });
});

describe("WorkBuddyBalanceService billing semantics", () => {
  it("queries enterprise /v2 endpoint with enterprise headers and never fabricates 0 on invalid limits", async () => {
    const dir = await tempDir();
    await writeInfoFile(dir, "global", {
      token: "ent-token-123456",
      enterpriseId: "enterprise-42",
      domain: "ent.example.test",
    });
    let responseBody: Record<string, unknown> = {
      code: 0,
      data: { limitNum: 1000, credit: 234.56 },
    };
    const mock = createFetchMock((url) => {
      if (url === "https://www.workbuddy.ai/v2/billing/meter/get-enterprise-user-usage") {
        return jsonResponse(responseBody);
      }
      throw new Error(`Unexpected non-enterprise URL: ${url}`);
    });
    const service = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: nodePlainTextSpawn(),
        resolveElectronExecutable: () => process.execPath,
      },
    });

    const balance = await service.refreshBalance();
    expect(balance).toEqual({
      amount: 765.44,
      currency: "credits",
      label: "WorkBuddy",
    });
    expect(service.credits()).toBeNull();
    expect(mock.calls).toHaveLength(1);
    const entCall = mock.calls[0]!;
    expect(entCall.url).toBe("https://www.workbuddy.ai/v2/billing/meter/get-enterprise-user-usage");
    expect(entCall.body).toEqual({});
    expect(entCall.headers["X-Enterprise-Id"]).toBe("enterprise-42");
    expect(entCall.headers["X-Tenant-Id"]).toBe("enterprise-42");
    expect(entCall.headers["X-Domain"]).toBe("ent.example.test");
    expect(entCall.redirect).toBe("error");

    const rows = await service.inspectAccounts();
    expect(rows).toEqual([{ label: "WorkBuddy", balance }]);
    expect(harnessAccountSnapshotSchema.safeParse(rows[0]).success).toBe(true);

    // Remaining below zero clamps to 0 from a real limitNum.
    responseBody = { code: 0, data: { limitNum: 100, credit: 250 } };
    expect((await service.inspectAccounts({ refresh: true }))[0]?.balance?.amount).toBe(0);
    expect(service.balance()?.amount).toBe(0);

    // A fresh response with the same zero balance is still a successful check.
    expect(await service.inspectAccounts({ refresh: true })).toEqual([
      { label: "WorkBuddy", balance: { amount: 0, currency: "credits", label: "WorkBuddy" } },
    ]);

    // Missing/non-finite/invalid negative limitNum fails closed and retains prior stale value.
    for (const data of [{}, { limitNum: "100", credit: 1 }, { limitNum: -2 }]) {
      responseBody = { code: 0, data };
      const failedRows = await service.inspectAccounts({ refresh: true });
      expect(failedRows).toEqual([
        {
          label: "WorkBuddy",
          freshness: "cached",
          balance: { amount: 0, currency: "credits", label: "WorkBuddy" },
        },
      ]);
      expect(service.balance()?.amount).toBe(0);
    }

    // Non-zero numeric code with missing usable data fails closed too.
    responseBody = { code: 40301, data: { limitNum: 500 } };
    expect(await service.inspectAccounts({ refresh: true })).toEqual([
      {
        label: "WorkBuddy",
        freshness: "cached",
        balance: { amount: 0, currency: "credits", label: "WorkBuddy" },
      },
    ]);

    // limitNum === -1 -> unlimited creditBalance and null balance.
    responseBody = { code: 0, data: { limitNum: -1 } };
    const unlimitedRows = await service.inspectAccounts({ refresh: true });
    expect(service.balance()).toBeNull();
    expect(service.credits()).toEqual({
      periodType: "unknown",
      creditBalance: { unlimited: true },
    });
    expect(unlimitedRows).toEqual([
      {
        label: "WorkBuddy",
        credits: { periodType: "unknown", creditBalance: { unlimited: true } },
      },
    ]);
    expect(harnessAccountSnapshotSchema.safeParse(unlimitedRows[0]).success).toBe(true);
  });

  it("fails closed on fresh invalid enterprise limits (never returns a fabricated zero)", async () => {
    const dir = await tempDir();
    await writeInfoFile(dir, "global", { token: "ent-token-123456", enterpriseId: "ent-9" });
    const mock = createFetchMock(() => jsonResponse({ code: 0, data: { limitNum: "500" } }));
    const service = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: nodePlainTextSpawn(),
        resolveElectronExecutable: () => process.execPath,
      },
    });
    expect(await service.refreshBalance()).toBeNull();
    expect(service.balance()).toBeNull();
    expect(await service.inspectAccounts()).toEqual([]);
  });

  it("sums positive CycleRemainCapacity across summary packages with native toCount semantics and precision rounding", async () => {
    const dir = await tempDir();
    await writeInfoFile(dir, "global", { token: "token-1234567890" });
    const remainValues: unknown[] = [355.14000063, 10.05, "12.5", -5, 0, "not-a-number", null];
    const mock = createFetchMock(
      defaultPersonalHandler({
        summary: summaryPayload({
          packages: remainValues.map((remain, index) => ({
            code: `${FREE_CODE_1}_${index}`,
            remain,
          })),
        }),
      }),
    );
    const service = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: nodePlainTextSpawn(),
        resolveElectronExecutable: () => process.execPath,
      },
    });
    const expectedAmount = Math.round((355.14000063 + 10.05 + 12.5) * 100) / 100;
    expect(await service.refreshBalance()).toEqual({
      amount: expectedAmount,
      currency: "credits",
      label: "WorkBuddy",
    });
  });

  it("preserves a real zero personal balance", async () => {
    const dir = await tempDir();
    await writeInfoFile(dir, "global", { token: "token-1234567890" });
    const mock = createFetchMock(
      defaultPersonalHandler({
        summary: summaryPayload({ packages: [{ code: FREE_CODE_1, remain: 0 }] }),
      }),
    );
    const service = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: nodePlainTextSpawn(),
        resolveElectronExecutable: () => process.execPath,
      },
    });
    expect((await service.refreshBalance())?.amount).toBe(0);
  });

  it("never sends Authorization off the fixed distribution origin even when auth.domain or env URL points elsewhere", async () => {
    const dir = await tempDir();
    await writeInfoFile(dir, "cn", {
      token: "token-cn-fixed-origin",
      domain: "evil.example.test",
    });
    const mock = createFetchMock(defaultPersonalHandler());
    const service = new WorkBuddyBalanceService({
      distribution: "cn",
      platform: process.platform,
      environment: {
        WORKBUDDYCN_CONFIG_DIR: path.join(dir, WORKBUDDY_DISTRIBUTIONS.cn.dataFolderName),
        WORKBUDDY_ENDPOINT: "https://evil.example.test",
        CODEBUDDY_ENDPOINT: "https://evil.example.test",
        HTTPS_PROXY: "https://proxy.evil.example.test",
      },
      label: "WorkBuddy CN",
      dependencies: {
        fetch: mock.fetch,
        spawn: nodePlainTextSpawn(),
        resolveElectronExecutable: () => process.execPath,
      },
    });
    services.push(service);
    expect((await service.refreshBalance())?.amount).toBe(355.14);
    expect(mock.calls.length).toBeGreaterThan(0);
    for (const call of mock.calls) {
      expect(new URL(call.url).origin).toBe("https://www.workbuddy.cn");
      expect(call.headers["X-Domain"]).toBe("evil.example.test");
    }
  });

  it("is all-or-nothing across the three personal sources, keeps stale value, retries retriable errors with backoff, and honors cooldown", async () => {
    const dir = await tempDir();
    await writeInfoFile(dir, "global", { token: "token-retry-cooldown" });
    let nowMs = 1_000_000;
    const sleeps: number[] = [];
    let paidMode: "ok" | "400" | "500" | "biz" = "ok";
    let summaryMissingData = false;
    let summaryValue = 50;
    const mock = createFetchMock((url) => {
      if (url.endsWith("/billing/meter/get-user-resource-summary")) {
        if (summaryMissingData) return jsonResponse({ code: 0 });
        return jsonResponse(
          summaryPayload({ packages: [{ code: PAID_CODE_1, remain: summaryValue }] }),
        );
      }
      if (url.endsWith("/billing/meter/get-user-resource-paid-packages")) {
        if (paidMode === "400") return jsonResponse({ code: 1001, msg: "bad" }, 400);
        if (paidMode === "500") return jsonResponse({ code: 1500, msg: "server" }, 500);
        if (paidMode === "biz") return jsonResponse({ code: 40301, msg: "biz" });
        return jsonResponse(packagesPayload([{ ResourceId: "paid-1" }]));
      }
      if (url.endsWith("/billing/meter/get-user-resource-free-packages")) {
        return jsonResponse(packagesPayload());
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const service = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: nodePlainTextSpawn(),
        resolveElectronExecutable: () => process.execPath,
        now: () => nowMs,
        random: () => 0.5,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        cooldownMs: 60_000,
      },
    });

    // Fresh read where paid fails non-retriably (400): whole read fails, nothing fabricated.
    paidMode = "400";
    expect(await service.inspectAccounts()).toEqual([]);
    expect(service.balance()).toBeNull();
    const callsAfterFirstFailure = mock.calls.length;
    const paidAttemptsFirst = mock.calls.filter((call) =>
      call.url.endsWith("/billing/meter/get-user-resource-paid-packages"),
    ).length;
    expect(paidAttemptsFirst).toBe(1);

    // Cooldown records failed attempts too: immediate second inspect does zero HTTP.
    expect(await service.inspectAccounts()).toEqual([]);
    expect(mock.calls.length).toBe(callsAfterFirstFailure);

    // Advance past cooldown: 500 is retriable -> 3 attempts with deterministic 1s / 2s backoff.
    nowMs += 61_000;
    paidMode = "500";
    expect(await service.refreshBalance()).toBeNull();
    const paid500Attempts = mock.calls.filter((call) =>
      call.url.endsWith("/billing/meter/get-user-resource-paid-packages"),
    ).length;
    expect(paid500Attempts - paidAttemptsFirst).toBe(3);
    expect(sleeps).toEqual([1_000, 2_000]);
    expect(service.balance()).toBeNull();

    // 200 missing data is also retried 3 times.
    nowMs += 61_000;
    sleeps.length = 0;
    summaryMissingData = true;
    const summaryBefore = mock.calls.filter((call) =>
      call.url.endsWith("/billing/meter/get-user-resource-summary"),
    ).length;
    expect(await service.refreshBalance()).toBeNull();
    const summaryAfter = mock.calls.filter((call) =>
      call.url.endsWith("/billing/meter/get-user-resource-summary"),
    ).length;
    expect(summaryAfter - summaryBefore).toBe(3);
    summaryMissingData = false;

    // A non-zero business code is deterministic: fail fast without retry backoff.
    nowMs += 61_000;
    sleeps.length = 0;
    paidMode = "biz";
    const paidBizBefore = mock.calls.filter((call) =>
      call.url.endsWith("/billing/meter/get-user-resource-paid-packages"),
    ).length;
    expect(await service.refreshBalance()).toBeNull();
    const paidBizAfter = mock.calls.filter((call) =>
      call.url.endsWith("/billing/meter/get-user-resource-paid-packages"),
    ).length;
    expect(paidBizAfter - paidBizBefore).toBe(1);
    expect(sleeps).toEqual([]);

    // Good baseline read succeeds (force bypasses cooldown).
    nowMs += 61_000;
    paidMode = "ok";
    summaryValue = 123.45;
    await service.refreshBalance();
    expect(service.balance()?.amount).toBe(123.45);

    // Partial failure after a success retains stale balance (not partial sum, not 0).
    nowMs += 61_000;
    paidMode = "400";
    summaryValue = 999;
    expect(await service.inspectAccounts()).toEqual([
      {
        label: "WorkBuddy",
        balance: { amount: 123.45, currency: "credits", label: "WorkBuddy" },
      },
    ]);
    expect(service.balance()?.amount).toBe(123.45);

    // Non-forced inspect within cooldown serves stale without HTTP.
    const countBeforeCooldown = mock.calls.length;
    expect(await service.inspectAccounts()).toHaveLength(1);
    expect(mock.calls.length).toBe(countBeforeCooldown);
  });

  it("caps HTTP response bodies at 4 MiB and handles invalid JSON 2xx without poisoning later reads", async () => {
    const dir = await tempDir();
    await writeInfoFile(dir, "global", { token: "token-body-limits" });
    let mode: "badJson" | "oversize" | "ok" = "badJson";
    const mock = createFetchMock((url) => {
      if (url.endsWith("/billing/meter/get-user-resource-summary")) {
        if (mode === "badJson") return new Response("{not json", { status: 200 });
        if (mode === "oversize") {
          const chunk = new Uint8Array(1024 * 1024).fill(0x20);
          let sent = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent >= 6) {
                controller.close();
                return;
              }
              sent += 1;
              controller.enqueue(chunk);
            },
          });
          return new Response(stream, { status: 200 });
        }
        return jsonResponse(summaryPayload({ packages: [{ code: PAID_CODE_1, remain: 88.8 }] }));
      }
      return jsonResponse(packagesPayload());
    });
    let nowMs = 10_000;
    const service = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: nodePlainTextSpawn(),
        resolveElectronExecutable: () => process.execPath,
        now: () => nowMs,
        random: () => 0.5,
        sleep: async () => {},
        cooldownMs: 1_000,
      },
    });

    expect(await service.refreshBalance()).toBeNull();
    nowMs += 2_000;
    mode = "oversize";
    expect(await service.refreshBalance()).toBeNull();
    nowMs += 2_000;
    mode = "ok";
    expect((await service.refreshBalance())?.amount).toBe(88.8);
  });

  it("re-reads credentials once on HTTP 401 and retries once, and stops after two rounds on persistent 401", async () => {
    const dir = await tempDir();
    const oldToken = "old-token-1234567890";
    const newToken = "brand-new-token-abcdefghijklmno";
    const infoFile = await writeInfoFile(dir, "global", { token: oldToken });
    const child = await nodeChildHarness({
      directory: dir,
      secret: randomBytes(32).toString("base64"),
    });
    const seenAuth: string[] = [];
    let mode: "rotateOn401" | "persistent401" = "rotateOn401";
    const mock = createFetchMock((url, _init, headers) => {
      seenAuth.push(headers.Authorization ?? "");
      if (mode === "persistent401" || headers.Authorization === `Bearer ${oldToken}`) {
        if (mode === "rotateOn401" && url.endsWith("/billing/meter/get-user-resource-summary")) {
          writeFileSync(
            infoFile,
            JSON.stringify({
              account: { uid: "test-uid-001" },
              auth: { accessToken: newToken },
            }),
            "utf8",
          );
        }
        return jsonResponse({ code: 401 }, 401);
      }
      if (url.endsWith("/billing/meter/get-user-resource-summary")) {
        return jsonResponse(summaryPayload({ packages: [{ code: PAID_CODE_1, remain: 77.5 }] }));
      }
      return jsonResponse(packagesPayload());
    });

    const service = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: child.spawn,
        resolveElectronExecutable: () => process.execPath,
      },
    });

    // Round 1 uses oldToken (401 on summary), re-reads .info via child (spawn #2) -> round 2 succeeds with newToken.
    expect((await service.refreshBalance())?.amount).toBe(77.5);
    expect(child.count()).toBe(2);
    expect(seenAuth.some((header) => header === `Bearer ${newToken}`)).toBe(true);

    // Persistent 401 on a fresh forced attempt after cooldown: at most 2 credential reads (2 child spawns)
    // and stale balance retained.
    mode = "persistent401";
    const spawnsBefore = child.count();
    expect(await service.inspectAccounts({ refresh: true })).toEqual([
      {
        label: "WorkBuddy",
        freshness: "cached",
        balance: { amount: 77.5, currency: "credits", label: "WorkBuddy" },
      },
    ]);
    expect(child.count() - spawnsBefore).toBeLessThanOrEqual(2);
    expect(child.count() - spawnsBefore).toBeGreaterThanOrEqual(1);
    expect(service.balance()?.amount).toBe(77.5);
  });

  it("single-flights concurrent refreshes and deduplicates concurrent forced and non-forced reads", async () => {
    const dir = await tempDir();
    await writeInfoFile(dir, "global", { token: "token-single-flight" });
    const child = await nodeChildHarness({
      directory: dir,
      secret: randomBytes(32).toString("base64"),
    });
    let inFlightPeak = 0;
    let inFlight = 0;
    const mock = createFetchMock(async (url) => {
      inFlight += 1;
      inFlightPeak = Math.max(inFlightPeak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      return defaultPersonalHandler()(url);
    });
    const service = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: child.spawn,
        resolveElectronExecutable: () => process.execPath,
      },
    });

    const [balance, credits, rows] = await Promise.all([
      service.refreshBalance(),
      service.refreshCredits(),
      service.inspectAccounts(),
      service.inspectAccounts({ refresh: true }),
    ]);
    expect(balance?.amount).toBe(355.14);
    expect(credits).toBeNull();
    expect(rows).toHaveLength(1);
    expect(child.count()).toBe(1);
    expect(mock.calls).toHaveLength(3);
    expect(inFlightPeak).toBeLessThanOrEqual(3);
  });

  it("isolates accounts by .info fingerprint, exposes non-secret accountCacheVersion, and never leaks tokens", async () => {
    const dir = await tempDir();
    const infoFile = await writeInfoFile(dir, "global", { token: "account-A-token-secret-123" });
    let tokenRemain = 100;
    const mock = createFetchMock((url) => {
      if (url.endsWith("/billing/meter/get-user-resource-summary")) {
        const remain = mock.calls
          .find((call) => call.headers.Authorization)
          ?.headers.Authorization?.includes("account-B")
          ? 500
          : tokenRemain;
        return jsonResponse(summaryPayload({ packages: [{ code: PAID_CODE_1, remain }] }));
      }
      return jsonResponse(packagesPayload());
    });
    const service = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: nodePlainTextSpawn(),
        resolveElectronExecutable: () => process.execPath,
        cooldownMs: 60_000,
      },
    });

    const versionA = service.accountCacheVersion();
    expect(versionA).toBeTruthy();
    expect(versionA).not.toContain("account-A");
    expect(versionA).not.toContain("secret");
    expect((await service.refreshBalance())?.amount).toBe(100);

    // Switch account on disk without force: fingerprint change bypasses cooldown and never serves A's balance.
    tokenRemain = 500;
    writeFileSync(
      infoFile,
      JSON.stringify({
        account: { uid: "different-uid-B" },
        auth: { accessToken: "account-B-token-secret-456" },
      }),
      { encoding: "utf8", flag: "w" },
    );
    const versionB = service.accountCacheVersion();
    expect(versionB).not.toBe(versionA);
    const balanceB = await service.refreshBalance();
    expect(balanceB?.amount).toBe(500);

    // If B's file disappears, inspectAccounts returns [] rather than B's old balance and version becomes null.
    const { unlinkSync } = await import("node:fs");
    unlinkSync(infoFile);
    expect(service.accountCacheVersion()).toBeNull();
    expect(await service.inspectAccounts()).toEqual([]);
  });

  it("invalidates cached readings immediately when .info changes, including mid-flight", async () => {
    const dir = await tempDir();
    const infoFile = await writeInfoFile(dir, "global", { token: "token-A" });
    let holdA = false;
    let releaseA: (() => void) | undefined;
    let aRequestStarted!: () => void;
    const aStarted = new Promise<void>((resolve) => {
      aRequestStarted = resolve;
    });
    const mock = createFetchMock(async (url, init, headers) => {
      if (url.endsWith("/billing/meter/get-user-resource-summary")) {
        const auth = headers.Authorization ?? "";
        if (holdA && auth.includes("token-A")) {
          aRequestStarted();
          await new Promise<void>((resolve, reject) => {
            const signal = init?.signal;
            if (signal?.aborted) {
              reject(signal.reason ?? new Error("aborted"));
              return;
            }
            signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), {
              once: true,
            });
            releaseA = resolve;
          });
          return jsonResponse(summaryPayload({ packages: [{ code: PAID_CODE_1, remain: 100 }] }));
        }
        return jsonResponse(
          summaryPayload({
            packages: [{ code: PAID_CODE_1, remain: auth.includes("token-B") ? 500 : 100 }],
          }),
        );
      }
      return jsonResponse(packagesPayload());
    });
    const service = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: nodePlainTextSpawn(),
        resolveElectronExecutable: () => process.execPath,
      },
    });
    const writeAccount = (uid: string, token: string) =>
      writeFileSync(
        infoFile,
        JSON.stringify({ account: { uid }, auth: { accessToken: token } }),
        "utf8",
      );

    expect((await service.refreshBalance())?.amount).toBe(100);
    // Switching .info without a new attempt must invalidate synchronous getters immediately.
    writeAccount("uid-B", "token-B");
    expect(service.balance()).toBeNull();
    expect(service.credits()).toBeNull();
    expect((await service.refreshBalance())?.amount).toBe(500);

    // Switching .info while a request is in flight drops the old response and refreshes the new account.
    writeAccount("uid-A", "token-A");
    expect((await service.refreshBalance())?.amount).toBe(100);
    holdA = true;
    const pending = service.inspectAccounts({ refresh: true });
    await aStarted;
    writeAccount("uid-B2", "token-B");
    expect(service.balance()).toBeNull();
    releaseA?.();
    expect(await pending).toEqual([
      {
        label: "WorkBuddy",
        balance: { amount: 500, currency: "credits", label: "WorkBuddy" },
      },
    ]);
    expect(service.balance()?.amount).toBe(500);
  });

  it("does not let an in-flight free-only CN background read satisfy a forced refresh", async () => {
    const dir = await tempDir();
    await writeInfoFile(dir, "cn", { token: "cn-token-force-flight" });
    let freeRequests = 0;
    let releaseFirstFree!: () => void;
    const firstFree = new Promise<void>((resolve) => {
      releaseFirstFree = resolve;
    });
    let firstFreeStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstFreeStarted = resolve;
    });
    const mock = createFetchMock(async (url) => {
      if (url.endsWith("/billing/meter/get-user-resource-summary")) {
        return jsonResponse(summaryPayload({ packages: [{ code: FREE_CODE_1, remain: 166.9 }] }));
      }
      if (url.endsWith("/billing/meter/get-user-resource-paid-packages")) {
        return jsonResponse(packagesPayload());
      }
      if (url.endsWith("/billing/meter/get-user-resource-free-packages")) {
        freeRequests += 1;
        if (freeRequests === 1) {
          firstFreeStarted();
          await firstFree;
        }
        return jsonResponse(packagesPayload());
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const service = makeService({
      distribution: "cn",
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: nodePlainTextSpawn(),
        resolveElectronExecutable: () => process.execPath,
      },
    });

    const background = service.inspectAccounts();
    await started;
    const forced = service.inspectAccounts({ refresh: true });
    releaseFirstFree();
    const [backgroundRows, forcedRows] = await Promise.all([background, forced]);
    expect(backgroundRows).toHaveLength(1);
    expect(forcedRows).toHaveLength(1);
    const urls = mock.calls.map((call) => call.url);
    expect(
      urls.filter((url) => url.endsWith("/billing/meter/get-user-resource-summary")),
    ).toHaveLength(2);
    expect(
      urls.filter((url) => url.endsWith("/billing/meter/get-user-resource-free-packages")),
    ).toHaveLength(2);
    expect(
      urls.filter((url) => url.endsWith("/billing/meter/get-user-resource-paid-packages")),
    ).toHaveLength(1);
  });

  it("aborts in-flight work on close(), kills active children, and performs zero work after close", async () => {
    const dir = await tempDir();
    await writeInfoFile(dir, "global", { token: "token-close-lifecycle" });

    // Part 1: close during in-flight HTTP aborts fetch signal and resolves cleanly.
    let observedSignal: AbortSignal | undefined;
    let resolveFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      resolveFetchStarted = resolve;
    });
    const mock = createFetchMock(async (_url, init) => {
      observedSignal = init?.signal ?? undefined;
      resolveFetchStarted();
      await new Promise<void>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return reject(new Error("expected signal"));
        if (signal.aborted) return reject(signal.reason ?? new Error("aborted"));
        signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), {
          once: true,
        });
      });
      return jsonResponse(packagesPayload());
    });
    const service = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: nodePlainTextSpawn(),
        resolveElectronExecutable: () => process.execPath,
      },
    });
    const pending = service.refreshBalance();
    await fetchStarted;
    service.close();
    expect(await pending).toBeNull();
    expect(observedSignal?.aborted).toBe(true);
    expect(service.balance()).toBeNull();
    expect(service.credits()).toBeNull();
    expect(service.accountCacheVersion()).toBeNull();

    const callsAfterClose = mock.calls.length;
    expect(await service.refreshBalance()).toBeNull();
    expect(await service.refreshCredits()).toBeNull();
    expect(await service.inspectAccounts()).toEqual([]);
    expect(await service.inspectAccount()).toBeNull();
    expect(mock.calls.length).toBe(callsAfterClose);

    // Part 2: close while child is hung kills it with SIGKILL and settles pending inspectAccounts to [].
    const hungChild = fakeChildProcess();
    let resolveSpawned!: () => void;
    const spawned = new Promise<void>((resolve) => {
      resolveSpawned = resolve;
    });
    const childService = makeService({
      directory: dir,
      dependencies: {
        fetch: mock.fetch,
        spawn: () => {
          resolveSpawned();
          return hungChild as unknown as ChildProcess;
        },
        resolveElectronExecutable: () => process.execPath,
      },
    });
    const childPending = childService.inspectAccounts();
    await spawned;
    childService.close();
    expect(await childPending).toEqual([]);
    expect(hungChild.kill).toHaveBeenCalledWith("SIGKILL");
  });
});
