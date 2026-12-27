import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_BUNDLE_ID,
  compareSemver,
  createAscJwt,
  decideTestFlightPlan,
  distributeTestFlightBuild,
  isReleaseTagRef,
  normalizeMarketingVersion,
  parseAscBuildsPayload,
  planTestFlightRun,
  runIosTestFlightCli,
  selectExternalBetaGroups,
} from "../../scripts/release/ios-testflight.mjs";

const EPHEMERAL_EC_PAIR = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const TEST_KEY_ID = "TESTKEY001";
const TEST_ISSUER_ID = "00000000-0000-4000-8000-000000000001";
const NOW_MS = Date.parse("2026-12-23T03:00:00.000Z");

const cleanupDirs = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

function isoAfterDays(days, baseMs = NOW_MS) {
  return new Date(baseMs + days * 86_400_000).toISOString();
}

function makeResponse(status, body) {
  const text = body === undefined || body === null ? "" : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    async text() {
      return text;
    },
  };
}

function buildAscBuildsJson(items) {
  const data = [];
  const included = [];
  for (const item of items) {
    const preId = `pre-${item.id}`;
    const detailId = `detail-${item.id}`;
    data.push({
      id: item.id,
      type: "builds",
      attributes: {
        version: String(item.buildNumber),
        processingState: item.processingState ?? "VALID",
        expired: item.expired ?? false,
        expirationDate: item.expirationDate ?? isoAfterDays(60),
        usesNonExemptEncryption:
          item.usesNonExemptEncryption === undefined ? false : item.usesNonExemptEncryption,
      },
      relationships: {
        preReleaseVersion: item.marketingVersion
          ? { data: { type: "preReleaseVersions", id: preId } }
          : { data: null },
        buildBetaDetail: { data: { type: "buildBetaDetails", id: detailId } },
      },
    });
    if (item.marketingVersion) {
      included.push({
        id: preId,
        type: "preReleaseVersions",
        attributes: { version: item.marketingVersion },
      });
    }
    included.push({
      id: detailId,
      type: "buildBetaDetails",
      attributes: {
        internalBuildState: item.internalBuildState ?? "IN_BETA_TESTING",
        externalBuildState: item.externalBuildState ?? "IN_BETA_TESTING",
      },
    });
  }
  return { data, included };
}

describe("iOS TestFlight JWT and helpers", () => {
  it("signs an ES256 JWT verifiable with the corresponding P-256 public key", () => {
    const token = createAscJwt({
      keyId: TEST_KEY_ID,
      issuerId: TEST_ISSUER_ID,
      privateKeyPem: EPHEMERAL_EC_PAIR.privateKey,
      nowSec: 1_798_000_000,
    });

    const parts = token.split(".");
    expect(parts).toHaveLength(3);

    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    expect(header).toEqual({ alg: "ES256", kid: TEST_KEY_ID, typ: "JWT" });
    expect(payload).toEqual({
      iss: TEST_ISSUER_ID,
      iat: 1_798_000_000,
      exp: 1_798_000_900,
      aud: "appstoreconnect-v1",
    });

    const signingInput = `${parts[0]}.${parts[1]}`;
    const signature = Buffer.from(parts[2], "base64url");
    expect(signature.length).toBe(64);
    expect(
      verify(
        "sha256",
        Buffer.from(signingInput, "utf8"),
        { key: EPHEMERAL_EC_PAIR.publicKey, dsaEncoding: "ieee-p1363" },
        signature,
      ),
    ).toBe(true);
  });

  it("normalizes marketing versions, compares semver, parses ASC builds, and selects external beta groups", () => {
    expect(normalizeMarketingVersion("0.56.1-rc.1+42")).toBe("0.56.1");
    expect(normalizeMarketingVersion("v1.2.3+meta")).toBe("1.2.3");
    expect(() => normalizeMarketingVersion("not-a-version")).toThrow("Invalid marketing version");

    expect(compareSemver("0.56.1", "0.56.10")).toBe(-1);
    expect(compareSemver("1.2", "1.2.0")).toBe(0);
    expect(compareSemver("1.0.0", "0.99.9")).toBe(1);

    const parsed = parseAscBuildsPayload(
      buildAscBuildsJson([
        {
          id: "build-13",
          buildNumber: "13",
          marketingVersion: "0.56.1",
          processingState: "VALID",
          expired: false,
          expirationDate: "2027-03-01T00:00:00Z",
          usesNonExemptEncryption: null,
          internalBuildState: "IN_BETA_TESTING",
          externalBuildState: "READY_FOR_BETA_SUBMISSION",
        },
      ]),
    );
    expect(parsed).toEqual([
      {
        id: "build-13",
        buildNumber: "13",
        marketingVersion: "0.56.1",
        processingState: "VALID",
        expired: false,
        expirationDate: "2027-03-01T00:00:00Z",
        usesNonExemptEncryption: null,
        internalBuildState: "IN_BETA_TESTING",
        externalBuildState: "READY_FOR_BETA_SUBMISSION",
      },
    ]);

    const groups = [
      {
        id: "g-int",
        attributes: { name: "Internal", isInternalGroup: true, publicLinkEnabled: false },
      },
      {
        id: "g-ext-private",
        attributes: { name: "Private Beta", isInternalGroup: false, publicLinkEnabled: false },
      },
      {
        id: "g-ext-public",
        attributes: {
          name: "Public Beta",
          isInternalGroup: false,
          publicLinkEnabled: true,
          publicLink: "https://testflight.apple.com/join/EXAMPLE1",
        },
      },
    ];
    expect(selectExternalBetaGroups(groups).map((g) => g.id)).toEqual(["g-ext-public"]);
    expect(selectExternalBetaGroups(groups.slice(0, 2)).map((g) => g.id)).toEqual([
      "g-ext-private",
    ]);
  });
});

describe("decideTestFlightPlan", () => {
  const sampleBuilds = [
    {
      id: "b-20",
      buildNumber: "20",
      marketingVersion: "0.56.1",
      processingState: "VALID",
      expired: false,
      expirationDate: isoAfterDays(40),
      usesNonExemptEncryption: false,
      internalBuildState: "IN_BETA_TESTING",
      externalBuildState: "IN_BETA_TESTING",
    },
    {
      id: "b-12",
      buildNumber: "12",
      marketingVersion: "0.55.0",
      processingState: "VALID",
      expired: true,
      expirationDate: isoAfterDays(-5),
      usesNonExemptEncryption: false,
      internalBuildState: "EXPIRED",
      externalBuildState: "EXPIRED",
    },
  ];

  it("never uploads on pull_request, branch pushes, test tags, or release tags without iOS source changes", () => {
    const prPlan = decideTestFlightPlan({
      trigger: "pull_request",
      packageVersion: "0.57.0-beta.1",
      runNumber: 5,
      iosSourceChanged: true,
      builds: sampleBuilds,
      nowMs: NOW_MS,
    });
    expect(prPlan.shouldUpload).toBe(false);
    expect(prPlan.reason).toBe("pull-request");
    expect(prPlan.marketingVersion).toBe("0.57.0");
    expect(prPlan.buildNumber).toBe("21");

    const branchPushPlan = decideTestFlightPlan({
      trigger: "push",
      ref: "refs/heads/main",
      packageVersion: "0.57.0",
      runNumber: 25,
      iosSourceChanged: true,
      builds: sampleBuilds,
      nowMs: NOW_MS,
    });
    expect(branchPushPlan.shouldUpload).toBe(false);
    expect(branchPushPlan.reason).toBe("non-release-push");

    const testTagPushPlan = decideTestFlightPlan({
      trigger: "push",
      ref: "refs/tags/v0.57.0-test.1",
      packageVersion: "0.57.0",
      runNumber: 25,
      iosSourceChanged: true,
      builds: sampleBuilds,
      nowMs: NOW_MS,
    });
    expect(testTagPushPlan.shouldUpload).toBe(false);
    expect(testTagPushPlan.reason).toBe("non-release-push");
    expect(isReleaseTagRef("refs/tags/v0.57.0")).toBe(true);
    expect(isReleaseTagRef("refs/tags/v0.57.0-rc.1")).toBe(true);
    expect(isReleaseTagRef("refs/tags/v0.57.0-test")).toBe(false);

    const unchangedTagPlan = decideTestFlightPlan({
      trigger: "push",
      ref: "refs/tags/v0.57.0",
      packageVersion: "0.57.0",
      runNumber: 25,
      iosSourceChanged: false,
      builds: sampleBuilds,
      nowMs: NOW_MS,
    });
    expect(unchangedTagPlan.shouldUpload).toBe(false);
    expect(unchangedTagPlan.reason).toBe("no-ios-source-changes");
    expect(unchangedTagPlan.buildNumber).toBe("25");
  });

  it("uploads on release tag push with iOS source changes using maxSemver and monotonic buildNumber", () => {
    const newerPkgPlan = decideTestFlightPlan({
      trigger: "push",
      ref: "refs/tags/v0.57.0",
      packageVersion: "0.57.0",
      runNumber: 15,
      iosSourceChanged: true,
      builds: sampleBuilds,
      nowMs: NOW_MS,
    });
    expect(newerPkgPlan).toMatchObject({
      shouldUpload: true,
      marketingVersion: "0.57.0",
      buildNumber: "21",
      reason: "ios-source-changed",
    });

    const olderPkgPlan = decideTestFlightPlan({
      trigger: "push",
      ref: "refs/tags/v0.56.0",
      packageVersion: "0.56.0",
      runNumber: 99,
      iosSourceChanged: true,
      builds: sampleBuilds,
      nowMs: NOW_MS,
    });
    expect(olderPkgPlan).toMatchObject({
      shouldUpload: true,
      marketingVersion: "0.56.1",
      buildNumber: "99",
      reason: "ios-source-changed",
    });
  });

  it("skips schedule when >25 days remain and renews with approved marketingVersion when <=25 days remain", () => {
    const skipPlan = decideTestFlightPlan({
      trigger: "schedule",
      packageVersion: "0.58.0",
      runNumber: 10,
      builds: sampleBuilds,
      nowMs: NOW_MS,
    });
    expect(skipPlan).toMatchObject({
      shouldUpload: false,
      reason: "not-expiring-soon",
      daysUntilExpiration: 40,
      marketingVersion: "0.56.1",
    });

    const expiringBuilds = [
      {
        id: "b-22",
        buildNumber: "22",
        marketingVersion: "0.58.0",
        processingState: "VALID",
        expired: false,
        expirationDate: isoAfterDays(88),
        usesNonExemptEncryption: false,
        internalBuildState: "IN_BETA_TESTING",
        externalBuildState: "READY_FOR_BETA_SUBMISSION",
      },
      {
        id: "b-21",
        buildNumber: "21",
        marketingVersion: "0.56.1",
        processingState: "VALID",
        expired: false,
        expirationDate: isoAfterDays(20),
        usesNonExemptEncryption: false,
        internalBuildState: "IN_BETA_TESTING",
        externalBuildState: "IN_BETA_TESTING",
      },
    ];
    const renewPlan = decideTestFlightPlan({
      trigger: "schedule",
      packageVersion: "0.59.0",
      runNumber: 5,
      builds: expiringBuilds,
      nowMs: NOW_MS,
    });
    expect(renewPlan).toMatchObject({
      shouldUpload: true,
      marketingVersion: "0.56.1",
      buildNumber: "23",
      reason: "renewal-due",
      daysUntilExpiration: 20,
    });

    const noBuildsPlan = decideTestFlightPlan({
      trigger: "schedule",
      packageVersion: "0.59.0",
      runNumber: 7,
      builds: [],
      nowMs: NOW_MS,
    });
    expect(noBuildsPlan).toMatchObject({
      shouldUpload: true,
      marketingVersion: "0.59.0",
      buildNumber: "7",
      reason: "renewal-due",
      daysUntilExpiration: null,
    });

    const unsubmittedOnlyBuilds = [
      {
        id: "b-30",
        buildNumber: "30",
        marketingVersion: "0.59.0",
        processingState: "VALID",
        expired: false,
        expirationDate: isoAfterDays(80),
        usesNonExemptEncryption: false,
        internalBuildState: "IN_BETA_TESTING",
        externalBuildState: "READY_FOR_BETA_SUBMISSION",
      },
      {
        id: "b-19",
        buildNumber: "19",
        marketingVersion: "0.56.1",
        processingState: "VALID",
        expired: true,
        expirationDate: isoAfterDays(-2),
        usesNonExemptEncryption: false,
        internalBuildState: "EXPIRED",
        externalBuildState: "EXPIRED",
      },
    ];
    const recoveryPlan = decideTestFlightPlan({
      trigger: "schedule",
      packageVersion: "0.59.0",
      runNumber: 5,
      builds: unsubmittedOnlyBuilds,
      nowMs: NOW_MS,
    });
    expect(recoveryPlan).toMatchObject({
      shouldUpload: true,
      marketingVersion: "0.59.0",
      buildNumber: "31",
      reason: "renewal-due",
      daysUntilExpiration: null,
    });
  });

  it("handles workflow_dispatch upload toggle and versionMode choices", () => {
    const buildOnly = decideTestFlightPlan({
      trigger: "workflow_dispatch",
      packageVersion: "0.58.0",
      runNumber: 30,
      forceUpload: false,
      versionMode: "auto",
      builds: sampleBuilds,
      nowMs: NOW_MS,
    });
    expect(buildOnly.shouldUpload).toBe(false);
    expect(buildOnly.reason).toBe("manual-build-only");

    const reuseLive = decideTestFlightPlan({
      trigger: "workflow_dispatch",
      packageVersion: "0.58.0",
      runNumber: 10,
      forceUpload: true,
      versionMode: "reuse_live",
      builds: sampleBuilds,
      nowMs: NOW_MS,
    });
    expect(reuseLive).toMatchObject({
      shouldUpload: true,
      marketingVersion: "0.56.1",
      buildNumber: "21",
      reason: "manual-reuse-live",
    });

    const packageMode = decideTestFlightPlan({
      trigger: "workflow_dispatch",
      packageVersion: "0.58.0",
      runNumber: 10,
      forceUpload: true,
      versionMode: "package",
      builds: sampleBuilds,
      nowMs: NOW_MS,
    });
    expect(packageMode).toMatchObject({
      shouldUpload: true,
      marketingVersion: "0.58.0",
      buildNumber: "21",
      reason: "manual-upload",
    });
  });
});

describe("planTestFlightRun & CLI plan", () => {
  it("gracefully degrades when secrets are missing on schedule/push, and throws when forced via workflow_dispatch", async () => {
    const logs = [];
    const schedulePlan = await planTestFlightRun({
      trigger: "schedule",
      packageVersion: "0.56.1",
      runNumber: 14,
      log: (line) => logs.push(line),
    });
    expect(schedulePlan).toMatchObject({
      shouldRunMacos: false,
      shouldUpload: false,
      reason: "missing-asc-secrets",
    });

    const pushPlan = await planTestFlightRun({
      trigger: "push",
      ref: "refs/tags/v0.56.1",
      packageVersion: "0.56.1",
      runNumber: 14,
      iosSourceChanged: true,
      log: (line) => logs.push(line),
    });
    expect(pushPlan).toMatchObject({
      shouldRunMacos: false,
      shouldUpload: false,
      reason: "missing-asc-secrets",
    });

    const unchangedTagPlan = await planTestFlightRun({
      trigger: "push",
      ref: "refs/tags/v0.56.1",
      packageVersion: "0.56.1",
      runNumber: 14,
      iosSourceChanged: false,
      log: (line) => logs.push(line),
    });
    expect(unchangedTagPlan).toMatchObject({
      shouldRunMacos: false,
      shouldUpload: false,
      reason: "no-ios-source-changes",
    });

    await expect(
      planTestFlightRun({
        trigger: "workflow_dispatch",
        packageVersion: "0.56.1",
        runNumber: 14,
        forceUpload: true,
      }),
    ).rejects.toThrow("Missing required App Store Connect API secrets");
  });

  it("queries ASC API on schedule and writes GITHUB_OUTPUT cleanly via CLI", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ios-tf-plan-"));
    cleanupDirs.push(dir);
    const githubOutputPath = path.join(dir, "github_output.txt");

    const fetchImpl = async (url) => {
      if (url.includes(`/v1/apps?filter[bundleId]=${encodeURIComponent(DEFAULT_BUNDLE_ID)}`)) {
        return makeResponse(200, { data: [{ id: "app-mock-1" }] });
      }
      if (url.includes("/v1/builds?filter[app]=app-mock-1")) {
        return makeResponse(
          200,
          buildAscBuildsJson([
            {
              id: "b-50",
              buildNumber: "50",
              marketingVersion: "0.56.1",
              expirationDate: isoAfterDays(70),
              externalBuildState: "IN_BETA_TESTING",
            },
          ]),
        );
      }
      return makeResponse(404, { errors: [{ detail: "unexpected" }] });
    };

    const result = await runIosTestFlightCli(["plan"], {
      env: {
        EVENT_NAME: "schedule",
        PACKAGE_VERSION: "0.57.0",
        RUN_NUMBER: "12",
        APPLE_API_KEY_ID: TEST_KEY_ID,
        APPLE_API_ISSUER_ID: TEST_ISSUER_ID,
        APPLE_API_KEY_P8_BASE64: Buffer.from(EPHEMERAL_EC_PAIR.privateKey, "utf8").toString(
          "base64",
        ),
        GITHUB_OUTPUT: githubOutputPath,
      },
      fetchImpl,
      nowImpl: () => NOW_MS,
      log: () => {},
    });

    expect(result.shouldRunMacos).toBe(false);
    expect(result.shouldUpload).toBe(false);

    const outputText = await readFile(githubOutputPath, "utf8");
    expect(outputText).toContain("should_run_macos=false\n");
    expect(outputText).toContain("should_upload=false\n");
    expect(outputText).toContain("marketing_version=0.56.1\n");
    expect(outputText).toContain("build_number=51\n");
    expect(outputText).toContain("reason=not-expiring-soon\n");
    expect(outputText).toContain("days_until_expiration=70\n");
  });

  it("follows links.next pagination to find approved external builds and max build number beyond page 1", async () => {
    const page2Url = "https://api.appstoreconnect.apple.com/v1/builds?cursor=page2";
    const requestedUrls = [];
    const fetchImpl = async (url) => {
      requestedUrls.push(url);
      if (url.includes(`/v1/apps?filter[bundleId]=${encodeURIComponent(DEFAULT_BUNDLE_ID)}`)) {
        return makeResponse(200, { data: [{ id: "app-paged" }] });
      }
      if (url === page2Url) {
        return makeResponse(
          200,
          buildAscBuildsJson([
            {
              id: "b-99",
              buildNumber: "99",
              marketingVersion: "0.56.1",
              expirationDate: isoAfterDays(15),
              externalBuildState: "IN_BETA_TESTING",
            },
          ]),
        );
      }
      if (url.includes("/v1/builds?filter[app]=app-paged")) {
        return makeResponse(200, {
          ...buildAscBuildsJson([
            {
              id: "b-80",
              buildNumber: "80",
              marketingVersion: "0.58.0",
              expirationDate: isoAfterDays(85),
              externalBuildState: "READY_FOR_BETA_SUBMISSION",
            },
          ]),
          links: { next: page2Url },
        });
      }
      return makeResponse(404, { errors: [{ detail: "unexpected" }] });
    };

    const plan = await planTestFlightRun({
      trigger: "schedule",
      packageVersion: "0.59.0",
      runNumber: 12,
      keyId: TEST_KEY_ID,
      issuerId: TEST_ISSUER_ID,
      privateKeyPem: EPHEMERAL_EC_PAIR.privateKey,
      fetchImpl,
      nowImpl: () => NOW_MS,
      log: () => {},
    });

    expect(requestedUrls).toContain(page2Url);
    expect(plan).toMatchObject({
      shouldUpload: true,
      shouldRunMacos: true,
      marketingVersion: "0.56.1",
      buildNumber: "100",
      reason: "renewal-due",
      daysUntilExpiration: 15,
    });
  });

  it("refuses cross-origin pagination links without leaking credentials", async () => {
    const requestedUrls = [];
    const fetchImpl = async (url) => {
      requestedUrls.push(url);
      if (url.includes(`/v1/apps?filter[bundleId]=${encodeURIComponent(DEFAULT_BUNDLE_ID)}`)) {
        return makeResponse(200, { data: [{ id: "app-bad-next" }] });
      }
      if (url.includes("/v1/builds?filter[app]=app-bad-next")) {
        return makeResponse(200, {
          ...buildAscBuildsJson([]),
          links: { next: "https://evil.example/v1/builds?cursor=page2" },
        });
      }
      return makeResponse(500, {});
    };

    await expect(
      planTestFlightRun({
        trigger: "schedule",
        packageVersion: "0.59.0",
        runNumber: 12,
        keyId: TEST_KEY_ID,
        issuerId: TEST_ISSUER_ID,
        privateKeyPem: EPHEMERAL_EC_PAIR.privateKey,
        fetchImpl,
        nowImpl: () => NOW_MS,
        log: () => {},
      }),
    ).rejects.toThrow("unexpected origin");
    expect(requestedUrls.some((url) => url.includes("evil.example"))).toBe(false);
  });
});

describe("distributeTestFlightBuild", () => {
  it("polls PROCESSING -> VALID, patches encryption & existing localization, creates missing localization, attaches public group (tolerating 409), and submits review", async () => {
    const calls = [];
    const sleeps = [];
    let pollCount = 0;
    let detailReadCount = 0;

    const fetchImpl = async (url, init = {}) => {
      const parsed = new URL(url);
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ method, path: parsed.pathname, body });

      if (method === "GET" && parsed.pathname === "/v1/apps") {
        return makeResponse(200, { data: [{ id: "app-1" }] });
      }
      if (method === "GET" && parsed.pathname === "/v1/builds") {
        pollCount += 1;
        return makeResponse(
          200,
          buildAscBuildsJson([
            {
              id: "build-88",
              buildNumber: "88",
              marketingVersion: "0.57.0",
              processingState: pollCount === 1 ? "PROCESSING" : "VALID",
              expirationDate: "2027-03-23T00:00:00Z",
              usesNonExemptEncryption: null,
              internalBuildState: "IN_BETA_TESTING",
              externalBuildState: "READY_FOR_BETA_SUBMISSION",
            },
          ]),
        );
      }
      if (method === "PATCH" && parsed.pathname === "/v1/builds/build-88") {
        return makeResponse(200, { data: { id: "build-88" } });
      }
      if (method === "GET" && parsed.pathname === "/v1/builds/build-88/betaBuildLocalizations") {
        return makeResponse(200, {
          data: [
            {
              id: "loc-zh-existing",
              type: "betaBuildLocalizations",
              attributes: { locale: "zh-Hans", whatsNew: "" },
            },
          ],
        });
      }
      if (method === "PATCH" && parsed.pathname === "/v1/betaBuildLocalizations/loc-zh-existing") {
        return makeResponse(200, { data: { id: "loc-zh-existing" } });
      }
      if (method === "POST" && parsed.pathname === "/v1/betaBuildLocalizations") {
        return makeResponse(201, { data: { id: "loc-en-new" } });
      }
      if (method === "GET" && parsed.pathname === "/v1/apps/app-1/betaGroups") {
        return makeResponse(200, {
          data: [
            {
              id: "grp-internal",
              attributes: { name: "Core Team", isInternalGroup: true, publicLinkEnabled: false },
            },
            {
              id: "grp-public",
              attributes: {
                name: "Public Testers",
                isInternalGroup: false,
                publicLinkEnabled: true,
                publicLink: "https://testflight.apple.com/join/MOCKLINK",
              },
            },
          ],
        });
      }
      if (
        method === "POST" &&
        parsed.pathname === "/v1/betaGroups/grp-public/relationships/builds"
      ) {
        return makeResponse(409, { errors: [{ title: "Already attached" }] });
      }
      if (method === "GET" && parsed.pathname === "/v1/builds/build-88/buildBetaDetail") {
        detailReadCount += 1;
        const externalBuildState =
          detailReadCount === 1
            ? "READY_FOR_BETA_TESTING"
            : detailReadCount === 2
              ? "READY_FOR_BETA_SUBMISSION"
              : "WAITING_FOR_BETA_REVIEW";
        return makeResponse(200, {
          data: {
            id: "detail-build-88",
            attributes: {
              internalBuildState: "IN_BETA_TESTING",
              externalBuildState,
            },
          },
        });
      }
      if (method === "POST" && parsed.pathname === "/v1/betaAppReviewSubmissions") {
        return makeResponse(201, { data: { id: "sub-1" } });
      }
      return makeResponse(500, { unexpected: `${method} ${parsed.pathname}` });
    };

    let currentMs = NOW_MS;
    const result = await distributeTestFlightBuild({
      marketingVersion: "0.57.0",
      buildNumber: "88",
      reason: "ios-source-changed",
      keyId: TEST_KEY_ID,
      issuerId: TEST_ISSUER_ID,
      privateKeyPem: EPHEMERAL_EC_PAIR.privateKey,
      fetchImpl,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
        currentMs += ms;
      },
      nowImpl: () => currentMs,
      pollIntervalMs: 5_000,
      pollTimeoutMs: 60_000,
      log: () => {},
    });

    expect(sleeps).toEqual([5_000, 3_000]);
    expect(result).toEqual({
      marketingVersion: "0.57.0",
      buildNumber: "88",
      expirationDate: "2027-03-23T00:00:00Z",
      encryptionComplianceUpdated: true,
      updatedLocales: ["zh-Hans", "en-US"],
      attachedGroups: [
        {
          name: "Public Testers",
          publicLinkEnabled: true,
          publicLink: "https://testflight.apple.com/join/MOCKLINK",
        },
      ],
      submittedForReview: true,
      internalBuildState: "IN_BETA_TESTING",
      externalBuildState: "WAITING_FOR_BETA_REVIEW",
    });

    expect(
      calls.find((c) => c.method === "PATCH" && c.path === "/v1/builds/build-88")?.body,
    ).toEqual({
      data: {
        type: "builds",
        id: "build-88",
        attributes: { usesNonExemptEncryption: false },
      },
    });
    expect(
      calls.find(
        (c) => c.method === "PATCH" && c.path === "/v1/betaBuildLocalizations/loc-zh-existing",
      )?.body.data.attributes.whatsNew,
    ).toContain("v0.57.0 #88");
    expect(
      calls.find((c) => c.method === "POST" && c.path === "/v1/betaBuildLocalizations")?.body.data
        .attributes.locale,
    ).toBe("en-US");
    expect(
      calls.some((c) => c.method === "POST" && c.path === "/v1/betaAppReviewSubmissions"),
    ).toBe(true);
  });

  it("skips review submission when build is already IN_BETA_TESTING and writes step summary via CLI", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ios-tf-dist-"));
    cleanupDirs.push(dir);
    const summaryPath = path.join(dir, "summary.md");
    const calls = [];

    const fetchImpl = async (url, init = {}) => {
      const parsed = new URL(url);
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ method, path: parsed.pathname, body });

      if (method === "GET" && parsed.pathname === "/v1/apps") {
        return makeResponse(200, { data: [{ id: "app-1" }] });
      }
      if (method === "GET" && parsed.pathname === "/v1/builds") {
        return makeResponse(
          200,
          buildAscBuildsJson([
            {
              id: "build-89",
              buildNumber: "89",
              marketingVersion: "0.56.1",
              processingState: "VALID",
              expirationDate: "2027-03-23T00:00:00Z",
              usesNonExemptEncryption: false,
              internalBuildState: "IN_BETA_TESTING",
              externalBuildState: "IN_BETA_TESTING",
            },
          ]),
        );
      }
      if (method === "GET" && parsed.pathname === "/v1/builds/build-89/betaBuildLocalizations") {
        return makeResponse(200, {
          data: [
            { id: "loc-zh", attributes: { locale: "zh-Hans", whatsNew: "" } },
            { id: "loc-en", attributes: { locale: "en-US", whatsNew: "" } },
          ],
        });
      }
      if (method === "PATCH" && parsed.pathname.startsWith("/v1/betaBuildLocalizations/")) {
        return makeResponse(200, { data: { id: "ok" } });
      }
      if (method === "GET" && parsed.pathname === "/v1/apps/app-1/betaGroups") {
        return makeResponse(200, {
          data: [
            {
              id: "grp-public",
              attributes: {
                name: "Public Testers",
                isInternalGroup: false,
                publicLinkEnabled: true,
                publicLink: "https://testflight.apple.com/join/MOCKLINK",
              },
            },
          ],
        });
      }
      if (
        method === "POST" &&
        parsed.pathname === "/v1/betaGroups/grp-public/relationships/builds"
      ) {
        return makeResponse(204, null);
      }
      if (method === "GET" && parsed.pathname === "/v1/builds/build-89/buildBetaDetail") {
        return makeResponse(200, {
          data: {
            id: "detail-89",
            attributes: {
              internalBuildState: "IN_BETA_TESTING",
              externalBuildState: "IN_BETA_TESTING",
            },
          },
        });
      }
      return makeResponse(500, { unexpected: `${method} ${parsed.pathname}` });
    };

    const result = await runIosTestFlightCli(["distribute"], {
      env: {
        MARKETING_VERSION: "0.56.1",
        BUILD_NUMBER: "89",
        REASON: "renewal-due",
        APPLE_API_KEY_ID: TEST_KEY_ID,
        APPLE_API_ISSUER_ID: TEST_ISSUER_ID,
        APPLE_API_KEY_P8_BASE64: Buffer.from(EPHEMERAL_EC_PAIR.privateKey, "utf8").toString(
          "base64",
        ),
        GITHUB_STEP_SUMMARY: summaryPath,
      },
      fetchImpl,
      sleepImpl: async () => {},
      nowImpl: () => NOW_MS,
      log: () => {},
    });

    expect(result.encryptionComplianceUpdated).toBe(false);
    expect(result.submittedForReview).toBe(false);
    expect(result.externalBuildState).toBe("IN_BETA_TESTING");
    expect(calls.some((c) => c.path === "/v1/betaAppReviewSubmissions")).toBe(false);
    expect(calls.some((c) => c.method === "PATCH" && c.path === "/v1/builds/build-89")).toBe(false);

    const zhPatch = calls.find(
      (c) => c.method === "PATCH" && c.path === "/v1/betaBuildLocalizations/loc-zh",
    );
    expect(zhPatch?.body.data.attributes.whatsNew).toContain("例行续期");
    expect(zhPatch?.body.data.attributes.whatsNew).not.toContain("功能与当前公测版本保持一致");
    const enPatch = calls.find(
      (c) => c.method === "PATCH" && c.path === "/v1/betaBuildLocalizations/loc-en",
    );
    expect(enPatch?.body.data.attributes.whatsNew).not.toMatch(/no functional changes/i);

    const summary = await readFile(summaryPath, "utf8");
    expect(summary).toContain("`0.56.1` (Build `89`)");
    expect(summary).toContain("Public Testers (https://testflight.apple.com/join/MOCKLINK)");
    expect(summary).toContain("`IN_BETA_TESTING`");
    expect(summary).not.toContain(TEST_KEY_ID);
    expect(summary).not.toContain(TEST_ISSUER_ID);
  });

  it.each(["FAILED", "INVALID"])(
    "fails immediately when ASC build processingState is %s",
    async (processingState) => {
      const sleeps = [];
      const fetchImpl = async (url) => {
        if (url.includes("/v1/apps")) {
          return makeResponse(200, { data: [{ id: "app-1" }] });
        }
        if (url.includes("/v1/builds")) {
          return makeResponse(
            200,
            buildAscBuildsJson([
              {
                id: "build-bad",
                buildNumber: "90",
                marketingVersion: "0.57.0",
                processingState,
              },
            ]),
          );
        }
        return makeResponse(500, {});
      };

      await expect(
        distributeTestFlightBuild({
          marketingVersion: "0.57.0",
          buildNumber: "90",
          keyId: TEST_KEY_ID,
          issuerId: TEST_ISSUER_ID,
          privateKeyPem: EPHEMERAL_EC_PAIR.privateKey,
          fetchImpl,
          sleepImpl: async (ms) => sleeps.push(ms),
          log: () => {},
        }),
      ).rejects.toThrow(`processingState=${processingState}`);
      expect(sleeps).toEqual([]);
    },
  );

  it("waits on transient externalBuildState even with no external groups and throws on timeout", async () => {
    const sleeps = [];
    let currentMs = NOW_MS;
    const fetchImpl = async (url, init = {}) => {
      const parsed = new URL(url);
      const method = init.method ?? "GET";
      if (method === "GET" && parsed.pathname === "/v1/apps") {
        return makeResponse(200, { data: [{ id: "app-1" }] });
      }
      if (method === "GET" && parsed.pathname === "/v1/builds") {
        return makeResponse(
          200,
          buildAscBuildsJson([
            {
              id: "build-stuck",
              buildNumber: "91",
              marketingVersion: "0.57.0",
              processingState: "VALID",
              usesNonExemptEncryption: false,
              externalBuildState: "WAITING_FOR_EXPORT_COMPLIANCE",
            },
          ]),
        );
      }
      if (method === "GET" && parsed.pathname === "/v1/builds/build-stuck/betaBuildLocalizations") {
        return makeResponse(200, {
          data: [
            { id: "loc-zh", attributes: { locale: "zh-Hans", whatsNew: "" } },
            { id: "loc-en", attributes: { locale: "en-US", whatsNew: "" } },
          ],
        });
      }
      if (method === "PATCH" && parsed.pathname.startsWith("/v1/betaBuildLocalizations/")) {
        return makeResponse(200, { data: { id: "ok" } });
      }
      if (method === "GET" && parsed.pathname === "/v1/apps/app-1/betaGroups") {
        return makeResponse(200, { data: [] });
      }
      if (method === "GET" && parsed.pathname === "/v1/builds/build-stuck/buildBetaDetail") {
        return makeResponse(200, {
          data: {
            id: "detail-stuck",
            attributes: {
              internalBuildState: "IN_BETA_TESTING",
              externalBuildState: "WAITING_FOR_EXPORT_COMPLIANCE",
            },
          },
        });
      }
      return makeResponse(500, {});
    };

    await expect(
      distributeTestFlightBuild({
        marketingVersion: "0.57.0",
        buildNumber: "91",
        keyId: TEST_KEY_ID,
        issuerId: TEST_ISSUER_ID,
        privateKeyPem: EPHEMERAL_EC_PAIR.privateKey,
        fetchImpl,
        sleepImpl: async (ms) => {
          sleeps.push(ms);
          currentMs += ms;
        },
        nowImpl: () => currentMs,
        pollIntervalMs: 1_000,
        pollTimeoutMs: 2_500,
        log: () => {},
      }),
    ).rejects.toThrow("last state=WAITING_FOR_EXPORT_COMPLIANCE");
    expect(sleeps).toEqual([1_000, 1_000, 1_000]);
  });

  it("expires superseded older in-review builds on 422 ANOTHER_BUILD_IN_REVIEW and retries submission", async () => {
    const calls = [];
    let olderExpired = false;
    let submitted = false;

    const fetchImpl = async (url, init = {}) => {
      const parsed = new URL(url);
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ method, path: parsed.pathname, body });

      if (method === "GET" && parsed.pathname === "/v1/apps") {
        return makeResponse(200, { data: [{ id: "app-1" }] });
      }
      if (method === "GET" && parsed.pathname === "/v1/builds") {
        return makeResponse(
          200,
          buildAscBuildsJson([
            {
              id: "build-45",
              buildNumber: "45",
              marketingVersion: "0.59.0",
              processingState: "VALID",
              usesNonExemptEncryption: false,
              externalBuildState: "READY_FOR_BETA_SUBMISSION",
            },
            {
              id: "build-39",
              buildNumber: "39",
              marketingVersion: "0.59.0",
              processingState: "VALID",
              expired: olderExpired,
              usesNonExemptEncryption: false,
              externalBuildState: olderExpired ? "EXPIRED" : "IN_BETA_REVIEW",
            },
            {
              id: "build-33",
              buildNumber: "33",
              marketingVersion: "0.59.0",
              processingState: "VALID",
              expired: false,
              usesNonExemptEncryption: false,
              externalBuildState: "IN_BETA_TESTING",
            },
          ]),
        );
      }
      if (method === "GET" && parsed.pathname === "/v1/builds/build-45/betaBuildLocalizations") {
        return makeResponse(200, {
          data: [
            { id: "loc-zh", attributes: { locale: "zh-Hans", whatsNew: "" } },
            { id: "loc-en", attributes: { locale: "en-US", whatsNew: "" } },
          ],
        });
      }
      if (method === "PATCH" && parsed.pathname.startsWith("/v1/betaBuildLocalizations/")) {
        return makeResponse(200, { data: { id: "ok" } });
      }
      if (method === "GET" && parsed.pathname === "/v1/apps/app-1/betaGroups") {
        return makeResponse(200, {
          data: [
            {
              id: "group-ext",
              attributes: {
                name: "Public Testers",
                isInternalGroup: false,
                publicLinkEnabled: true,
                publicLink: "https://testflight.apple.com/join/MOCKLINK",
              },
            },
          ],
        });
      }
      if (
        method === "POST" &&
        parsed.pathname === "/v1/betaGroups/group-ext/relationships/builds"
      ) {
        return makeResponse(204, null);
      }
      if (method === "GET" && parsed.pathname === "/v1/builds/build-45/buildBetaDetail") {
        return makeResponse(200, {
          data: {
            id: "detail-45",
            attributes: {
              internalBuildState: "IN_BETA_TESTING",
              externalBuildState: submitted
                ? "WAITING_FOR_BETA_REVIEW"
                : "READY_FOR_BETA_SUBMISSION",
            },
          },
        });
      }
      if (method === "PATCH" && parsed.pathname === "/v1/builds/build-39") {
        olderExpired = body?.data?.attributes?.expired === true;
        return makeResponse(200, { data: { id: "build-39" } });
      }
      if (method === "POST" && parsed.pathname === "/v1/betaAppReviewSubmissions") {
        if (!olderExpired) {
          return makeResponse(422, {
            errors: [
              {
                status: "422",
                code: "ENTITY_UNPROCESSABLE.ANOTHER_BUILD_IN_REVIEW",
                detail: "Another build is already in review.",
              },
            ],
          });
        }
        submitted = true;
        return makeResponse(201, { data: { id: "sub-45" } });
      }
      return makeResponse(500, {});
    };

    const result = await distributeTestFlightBuild({
      marketingVersion: "0.59.0",
      buildNumber: "45",
      keyId: TEST_KEY_ID,
      issuerId: TEST_ISSUER_ID,
      privateKeyPem: EPHEMERAL_EC_PAIR.privateKey,
      fetchImpl,
      sleepImpl: async () => {},
      log: () => {},
    });

    expect(result.submittedForReview).toBe(true);
    expect(result.expiredSupersededBuilds).toEqual(["39"]);
    expect(result.externalBuildState).toBe("WAITING_FOR_BETA_REVIEW");
    expect(
      calls.some(
        (c) =>
          c.method === "PATCH" &&
          c.path === "/v1/builds/build-39" &&
          c.body?.data?.attributes?.expired === true,
      ),
    ).toBe(true);
    expect(calls.some((c) => c.method === "PATCH" && c.path === "/v1/builds/build-33")).toBe(false);
  });

  it("refuses to expire a newer in-review build on 422 ANOTHER_BUILD_IN_REVIEW", async () => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      const parsed = new URL(url);
      const method = init.method ?? "GET";
      calls.push({ method, path: parsed.pathname });

      if (method === "GET" && parsed.pathname === "/v1/apps") {
        return makeResponse(200, { data: [{ id: "app-1" }] });
      }
      if (method === "GET" && parsed.pathname === "/v1/builds") {
        return makeResponse(
          200,
          buildAscBuildsJson([
            {
              id: "build-44",
              buildNumber: "44",
              marketingVersion: "0.59.0",
              processingState: "VALID",
              usesNonExemptEncryption: false,
              externalBuildState: "READY_FOR_BETA_SUBMISSION",
            },
            {
              id: "build-50",
              buildNumber: "50",
              marketingVersion: "0.59.0",
              processingState: "VALID",
              expired: false,
              usesNonExemptEncryption: false,
              externalBuildState: "IN_BETA_REVIEW",
            },
          ]),
        );
      }
      if (method === "GET" && parsed.pathname === "/v1/builds/build-44/betaBuildLocalizations") {
        return makeResponse(200, {
          data: [
            { id: "loc-zh", attributes: { locale: "zh-Hans", whatsNew: "" } },
            { id: "loc-en", attributes: { locale: "en-US", whatsNew: "" } },
          ],
        });
      }
      if (method === "PATCH" && parsed.pathname.startsWith("/v1/betaBuildLocalizations/")) {
        return makeResponse(200, { data: { id: "ok" } });
      }
      if (method === "GET" && parsed.pathname === "/v1/apps/app-1/betaGroups") {
        return makeResponse(200, { data: [] });
      }
      if (method === "GET" && parsed.pathname === "/v1/builds/build-44/buildBetaDetail") {
        return makeResponse(200, {
          data: {
            id: "detail-44",
            attributes: {
              internalBuildState: "IN_BETA_TESTING",
              externalBuildState: "READY_FOR_BETA_SUBMISSION",
            },
          },
        });
      }
      if (method === "POST" && parsed.pathname === "/v1/betaAppReviewSubmissions") {
        return makeResponse(422, {
          errors: [
            {
              status: "422",
              code: "ENTITY_UNPROCESSABLE.ANOTHER_BUILD_IN_REVIEW",
              detail: "Another build is already in review.",
            },
          ],
        });
      }
      return makeResponse(500, {});
    };

    await expect(
      distributeTestFlightBuild({
        marketingVersion: "0.59.0",
        buildNumber: "44",
        keyId: TEST_KEY_ID,
        issuerId: TEST_ISSUER_ID,
        privateKeyPem: EPHEMERAL_EC_PAIR.privateKey,
        fetchImpl,
        sleepImpl: async () => {},
        log: () => {},
      }),
    ).rejects.toThrow("ANOTHER_BUILD_IN_REVIEW");
    expect(calls.some((c) => c.method === "PATCH" && c.path === "/v1/builds/build-50")).toBe(false);
  });
});
