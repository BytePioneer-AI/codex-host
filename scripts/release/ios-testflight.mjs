import { sign } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const ASC_API_BASE_URL = "https://api.appstoreconnect.apple.com";
export const DEFAULT_BUNDLE_ID = "ai.bytepioneer.codexhost.ios";
export const DEFAULT_RENEWAL_THRESHOLD_DAYS = 25;
export const DEFAULT_POLL_INTERVAL_MS = 20_000;
export const DEFAULT_POLL_TIMEOUT_MS = 25 * 60 * 1000;

const MS_PER_DAY = 86_400_000;
const APPROVED_EXTERNAL_STATES = new Set(["IN_BETA_TESTING", "BETA_APPROVED"]);
const IN_REVIEW_EXTERNAL_STATES = new Set(["WAITING_FOR_BETA_REVIEW", "IN_BETA_REVIEW"]);
const ALREADY_HANDLED_EXTERNAL_STATES = new Set([
  ...APPROVED_EXTERNAL_STATES,
  ...IN_REVIEW_EXTERNAL_STATES,
]);
const TRANSIENT_EXTERNAL_STATES = new Set([
  "PROCESSING",
  "WAITING_FOR_EXPORT_COMPLIANCE",
  "READY_FOR_BETA_TESTING",
]);
const FAILED_PROCESSING_STATES = new Set(["FAILED", "INVALID"]);
const ANOTHER_BUILD_IN_REVIEW_CODE = "ENTITY_UNPROCESSABLE.ANOTHER_BUILD_IN_REVIEW";
const MAX_REVIEW_SUBMISSION_ATTEMPTS = 3;

function isAnotherBuildInReviewResponse(status, body) {
  if (status !== 422) {
    return false;
  }
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  return errors.some(
    (entry) =>
      entry?.code === ANOTHER_BUILD_IN_REVIEW_CODE ||
      /another build.*in review/i.test(String(entry?.detail ?? "")),
  );
}

function isStrictlyOlderBuildNumber(candidateBuildNumber, targetBuildNumber) {
  const candidate = Number(candidateBuildNumber);
  const target = Number(targetBuildNumber);
  return (
    Number.isInteger(candidate) &&
    Number.isInteger(target) &&
    candidate > 0 &&
    target > 0 &&
    candidate < target
  );
}

function encodeBase64UrlJson(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function parseBooleanEnv(raw, defaultValue = false) {
  if (raw === undefined || raw === null || raw === "") {
    return defaultValue;
  }
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  return defaultValue;
}

function parsePositiveInt(raw, fallback) {
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return fallback;
  }
  return Math.floor(numeric);
}

function sanitizeErrorDetail(rawText, secrets = []) {
  let text = String(rawText ?? "")
    .replace(/\s+/g, " ")
    .trim();
  text = text.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]");
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      text = text.split(secret).join("[REDACTED]");
    }
  }
  if (text.length > 400) {
    text = `${text.slice(0, 400)}...`;
  }
  return text;
}

export function normalizeMarketingVersion(rawVersion) {
  const cleaned = String(rawVersion ?? "")
    .trim()
    .replace(/^v/i, "")
    .split(/[+-]/, 1)[0]
    .trim();

  if (!/^\d+(?:\.\d+)*$/.test(cleaned)) {
    throw new Error(`Invalid marketing version: ${String(rawVersion ?? "")}`);
  }
  return cleaned;
}

function tryNormalizeMarketingVersion(rawVersion) {
  if (rawVersion === undefined || rawVersion === null || rawVersion === "") {
    return null;
  }
  try {
    return normalizeMarketingVersion(rawVersion);
  } catch {
    return null;
  }
}

export function compareSemver(left, right) {
  const leftParts = normalizeMarketingVersion(left).split(".").map(Number);
  const rightParts = normalizeMarketingVersion(right).split(".").map(Number);
  const maxLength = Math.max(leftParts.length, rightParts.length);

  for (let index = 0; index < maxLength; index += 1) {
    const leftValue = leftParts[index] ?? 0;
    const rightValue = rightParts[index] ?? 0;
    if (leftValue < rightValue) return -1;
    if (leftValue > rightValue) return 1;
  }
  return 0;
}

function maxSemver(left, right) {
  const normalizedLeft = tryNormalizeMarketingVersion(left);
  const normalizedRight = tryNormalizeMarketingVersion(right);
  if (!normalizedLeft) {
    if (!normalizedRight) {
      throw new Error("At least one valid marketing version is required");
    }
    return normalizedRight;
  }
  if (!normalizedRight) {
    return normalizedLeft;
  }
  return compareSemver(normalizedLeft, normalizedRight) >= 0 ? normalizedLeft : normalizedRight;
}

export function createAscJwt({
  keyId,
  issuerId,
  privateKeyPem,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  if (!keyId || typeof keyId !== "string") {
    throw new Error("ASC keyId is required to sign JWT");
  }
  if (!issuerId || typeof issuerId !== "string") {
    throw new Error("ASC issuerId is required to sign JWT");
  }
  if (!privateKeyPem || typeof privateKeyPem !== "string") {
    throw new Error("ASC privateKeyPem is required to sign JWT");
  }

  const iat = Math.floor(nowSec);
  const header = encodeBase64UrlJson({ alg: "ES256", kid: keyId, typ: "JWT" });
  const payload = encodeBase64UrlJson({
    iss: issuerId,
    iat,
    exp: iat + 900,
    aud: "appstoreconnect-v1",
  });
  const signingInput = `${header}.${payload}`;
  const signature = sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: privateKeyPem,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");

  return `${signingInput}.${signature}`;
}

export function parseAscBuildsPayload(json) {
  const includedMap = new Map();
  for (const item of json?.included ?? []) {
    if (item?.type && item?.id) {
      includedMap.set(`${item.type}:${item.id}`, item);
    }
  }

  const records = [];
  for (const item of json?.data ?? []) {
    const preReleaseRef = item?.relationships?.preReleaseVersion?.data;
    const preRelease = preReleaseRef
      ? includedMap.get(`${preReleaseRef.type}:${preReleaseRef.id}`)
      : null;

    const betaDetailRef = item?.relationships?.buildBetaDetail?.data;
    const betaDetail = betaDetailRef
      ? includedMap.get(`${betaDetailRef.type}:${betaDetailRef.id}`)
      : null;

    const rawEncryption = item?.attributes?.usesNonExemptEncryption;

    records.push({
      id: item?.id ?? "",
      buildNumber: item?.attributes?.version !== undefined ? String(item.attributes.version) : "",
      marketingVersion:
        preRelease?.attributes?.version !== undefined && preRelease?.attributes?.version !== null
          ? String(preRelease.attributes.version)
          : null,
      processingState: item?.attributes?.processingState ?? null,
      expired: Boolean(item?.attributes?.expired),
      expirationDate: item?.attributes?.expirationDate ?? null,
      usesNonExemptEncryption: rawEncryption === undefined ? null : rawEncryption,
      internalBuildState: betaDetail?.attributes?.internalBuildState ?? null,
      externalBuildState: betaDetail?.attributes?.externalBuildState ?? null,
    });
  }
  return records;
}

export function selectExternalBetaGroups(groups) {
  const externalGroups = (groups ?? []).filter(
    (group) => group?.attributes?.isInternalGroup === false,
  );
  const publicLinkGroups = externalGroups.filter(
    (group) => group?.attributes?.publicLinkEnabled === true,
  );
  return publicLinkGroups.length > 0 ? publicLinkGroups : externalGroups;
}

function isUnexpiredValidBuild(build, nowMs) {
  if (!build || build.processingState !== "VALID" || build.expired) {
    return false;
  }
  if (!build.expirationDate) {
    return true;
  }
  const expirationMs = Date.parse(build.expirationDate);
  if (!Number.isFinite(expirationMs)) {
    return true;
  }
  return expirationMs > nowMs;
}

function computeDaysUntilExpiration(build, nowMs) {
  if (!build?.expirationDate) {
    return null;
  }
  const expirationMs = Date.parse(build.expirationDate);
  if (!Number.isFinite(expirationMs)) {
    return null;
  }
  return Math.max(0, Math.floor((expirationMs - nowMs) / MS_PER_DAY));
}

function findReferenceExternalBuild(builds, nowMs) {
  const activeValid = builds.filter((build) => isUnexpiredValidBuild(build, nowMs));
  if (activeValid.length === 0) {
    return null;
  }

  return (
    activeValid.find((build) => APPROVED_EXTERNAL_STATES.has(build.externalBuildState)) ??
    activeValid.find((build) => IN_REVIEW_EXTERNAL_STATES.has(build.externalBuildState)) ??
    null
  );
}

function findLatestApprovedVersion(builds, nowMs) {
  const activeApproved = builds.find(
    (build) =>
      isUnexpiredValidBuild(build, nowMs) &&
      APPROVED_EXTERNAL_STATES.has(build.externalBuildState) &&
      tryNormalizeMarketingVersion(build.marketingVersion) !== null,
  );
  if (activeApproved) {
    return tryNormalizeMarketingVersion(activeApproved.marketingVersion);
  }

  const anyApproved = builds.find(
    (build) =>
      APPROVED_EXTERNAL_STATES.has(build.externalBuildState) &&
      tryNormalizeMarketingVersion(build.marketingVersion) !== null,
  );
  return anyApproved ? tryNormalizeMarketingVersion(anyApproved.marketingVersion) : null;
}

function findLatestActiveValidVersion(builds, nowMs) {
  const activeValid = builds.find(
    (build) =>
      isUnexpiredValidBuild(build, nowMs) &&
      tryNormalizeMarketingVersion(build.marketingVersion) !== null,
  );
  return activeValid ? tryNormalizeMarketingVersion(activeValid.marketingVersion) : null;
}

function computeNextBuildNumber(runNumber, builds) {
  let maxExisting = 0;
  for (const build of builds) {
    const raw = String(build?.buildNumber ?? "").trim();
    if (/^\d+$/.test(raw)) {
      const value = Number.parseInt(raw, 10);
      if (Number.isSafeInteger(value) && value > maxExisting) {
        maxExisting = value;
      }
    }
  }
  const candidateRun = parsePositiveInt(runNumber, 1);
  return String(Math.max(candidateRun, maxExisting + 1));
}

export function isReleaseTagRef(ref) {
  const normalized = String(ref ?? "").trim();
  if (!normalized.startsWith("refs/tags/v")) {
    return false;
  }
  const version = normalized.slice("refs/tags/v".length);
  if (!/^\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    return false;
  }
  const dashIndex = version.indexOf("-");
  if (dashIndex === -1) {
    return true;
  }
  const prereleaseId = version.slice(dashIndex + 1);
  return !/^test(?:\.|$)/.test(prereleaseId);
}

export function decideTestFlightPlan({
  trigger,
  ref = "",
  packageVersion,
  runNumber,
  iosSourceChanged = false,
  versionMode = "auto",
  forceUpload = false,
  renewalThresholdDays = DEFAULT_RENEWAL_THRESHOLD_DAYS,
  builds = [],
  nowMs = Date.now(),
}) {
  const normalizedPackageVersion = normalizeMarketingVersion(packageVersion);
  const buildNumber = computeNextBuildNumber(runNumber, builds);
  const referenceBuild = findReferenceExternalBuild(builds, nowMs);
  const daysUntilExpiration = computeDaysUntilExpiration(referenceBuild, nowMs);
  const latestApprovedVersion = findLatestApprovedVersion(builds, nowMs);
  const latestActiveValidVersion = findLatestActiveValidVersion(builds, nowMs);
  const latestLiveVersion = latestApprovedVersion ?? latestActiveValidVersion;
  const threshold = Number.isFinite(Number(renewalThresholdDays))
    ? Number(renewalThresholdDays)
    : DEFAULT_RENEWAL_THRESHOLD_DAYS;

  if (trigger === "pull_request") {
    return {
      shouldUpload: false,
      marketingVersion: normalizedPackageVersion,
      buildNumber,
      reason: "pull-request",
      daysUntilExpiration,
    };
  }

  if (trigger === "push") {
    if (!isReleaseTagRef(ref)) {
      return {
        shouldUpload: false,
        marketingVersion: normalizedPackageVersion,
        buildNumber,
        reason: "non-release-push",
        daysUntilExpiration,
      };
    }
    const marketingVersion = maxSemver(normalizedPackageVersion, latestLiveVersion);
    if (iosSourceChanged === true) {
      return {
        shouldUpload: true,
        marketingVersion,
        buildNumber,
        reason: "ios-source-changed",
        daysUntilExpiration,
      };
    }
    return {
      shouldUpload: false,
      marketingVersion,
      buildNumber,
      reason: "no-ios-source-changes",
      daysUntilExpiration,
    };
  }

  if (trigger === "schedule") {
    const renewalMarketingVersion =
      latestApprovedVersion ?? latestActiveValidVersion ?? normalizedPackageVersion;
    if (!referenceBuild || daysUntilExpiration === null || daysUntilExpiration <= threshold) {
      return {
        shouldUpload: true,
        marketingVersion: renewalMarketingVersion,
        buildNumber,
        reason: "renewal-due",
        daysUntilExpiration,
      };
    }
    return {
      shouldUpload: false,
      marketingVersion: renewalMarketingVersion,
      buildNumber,
      reason: "not-expiring-soon",
      daysUntilExpiration,
    };
  }

  if (trigger === "workflow_dispatch") {
    const normalizedMode = String(versionMode || "auto").trim();
    const marketingVersion =
      normalizedMode === "reuse_live"
        ? (latestApprovedVersion ?? latestActiveValidVersion ?? normalizedPackageVersion)
        : maxSemver(normalizedPackageVersion, latestLiveVersion);

    if (forceUpload !== true) {
      return {
        shouldUpload: false,
        marketingVersion,
        buildNumber,
        reason: "manual-build-only",
        daysUntilExpiration,
      };
    }

    return {
      shouldUpload: true,
      marketingVersion,
      buildNumber,
      reason: normalizedMode === "reuse_live" ? "manual-reuse-live" : "manual-upload",
      daysUntilExpiration,
    };
  }

  return {
    shouldUpload: false,
    marketingVersion: normalizedPackageVersion,
    buildNumber,
    reason: `unsupported-trigger:${String(trigger ?? "")}`,
    daysUntilExpiration,
  };
}

function createAscClient({
  keyId,
  issuerId,
  privateKeyPem,
  apiBaseUrl = ASC_API_BASE_URL,
  fetchImpl = fetch,
  nowImpl = () => Date.now(),
}) {
  const baseUrl = apiBaseUrl.replace(/\/+$/, "");
  const secrets = [keyId, issuerId, privateKeyPem];

  return {
    async request(method, requestPath, { body, acceptedStatuses = [200, 201, 204] } = {}) {
      const jwt = createAscJwt({
        keyId,
        issuerId,
        privateKeyPem,
        nowSec: Math.floor(nowImpl() / 1000),
      });
      const url = requestPath.startsWith("http") ? requestPath : `${baseUrl}${requestPath}`;
      if (new URL(url).origin !== new URL(baseUrl).origin) {
        throw new Error(
          `Refusing to send App Store Connect credentials to unexpected origin: ${url}`,
        );
      }
      const headers = {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/json",
      };
      const init = { method, headers };
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }

      const response = await fetchImpl(url, init);
      const rawText = await response.text();
      let parsedBody = null;
      if (rawText) {
        try {
          parsedBody = JSON.parse(rawText);
        } catch {
          parsedBody = null;
        }
      }

      if (!acceptedStatuses.includes(response.status)) {
        const detail = sanitizeErrorDetail(rawText, [...secrets, jwt]);
        throw new Error(
          `App Store Connect API ${method} ${requestPath} failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
        );
      }

      return {
        status: response.status,
        body: parsedBody,
      };
    },
  };
}

async function lookupAppId(client, bundleId) {
  const { body } = await client.request(
    "GET",
    `/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}`,
  );
  const app = body?.data?.[0];
  if (!app?.id) {
    throw new Error(`No App Store Connect app found for bundle ID "${bundleId}"`);
  }
  return app.id;
}

async function fetchAllBuilds(client, appId) {
  const allBuilds = [];
  const seenUrls = new Set();
  let nextPath = `/v1/builds?filter[app]=${encodeURIComponent(appId)}&include=preReleaseVersion,buildBetaDetail&sort=-uploadedDate&limit=200`;

  while (nextPath) {
    if (seenUrls.has(nextPath)) {
      throw new Error(`Pagination cycle detected while listing App Store Connect builds`);
    }
    seenUrls.add(nextPath);
    const { body } = await client.request("GET", nextPath);
    allBuilds.push(...parseAscBuildsPayload(body));
    const rawNext = body?.links?.next;
    nextPath = typeof rawNext === "string" && rawNext.trim() ? rawNext.trim() : null;
  }

  return allBuilds;
}

export async function planTestFlightRun({
  trigger,
  ref = "",
  packageVersion,
  runNumber,
  iosSourceChanged = false,
  versionMode = "auto",
  forceUpload = false,
  renewalThresholdDays = DEFAULT_RENEWAL_THRESHOLD_DAYS,
  bundleId = DEFAULT_BUNDLE_ID,
  keyId = "",
  issuerId = "",
  privateKeyPem = "",
  apiBaseUrl = ASC_API_BASE_URL,
  fetchImpl = fetch,
  nowImpl = () => Date.now(),
  log = (line) => console.log(line),
}) {
  const hasCredentials = Boolean(keyId && issuerId && privateKeyPem);
  const isReleaseTagPush = trigger === "push" && isReleaseTagRef(ref);
  const skipMacosUnlessUploading = trigger === "schedule" || trigger === "push";
  const needsAscQuery =
    trigger === "schedule" ||
    (isReleaseTagPush && iosSourceChanged === true) ||
    (trigger === "workflow_dispatch" && forceUpload === true);

  if (!needsAscQuery) {
    const plan = decideTestFlightPlan({
      trigger,
      ref,
      packageVersion,
      runNumber,
      iosSourceChanged,
      versionMode,
      forceUpload,
      renewalThresholdDays,
      builds: [],
      nowMs: nowImpl(),
    });
    return {
      ...plan,
      shouldRunMacos: skipMacosUnlessUploading ? plan.shouldUpload : true,
    };
  }

  if (!hasCredentials) {
    if (trigger === "workflow_dispatch" && forceUpload === true) {
      throw new Error(
        "Missing required App Store Connect API secrets (APPLE_API_KEY_P8_BASE64, APPLE_API_KEY_ID, APPLE_API_ISSUER_ID)",
      );
    }
    log(
      `[ios-testflight] App Store Connect API secrets are not configured; skipping TestFlight upload for trigger "${trigger}".`,
    );
    return {
      shouldUpload: false,
      shouldRunMacos: !skipMacosUnlessUploading,
      marketingVersion: normalizeMarketingVersion(packageVersion),
      buildNumber: String(parsePositiveInt(runNumber, 1)),
      reason: "missing-asc-secrets",
      daysUntilExpiration: null,
    };
  }

  const client = createAscClient({
    keyId,
    issuerId,
    privateKeyPem,
    apiBaseUrl,
    fetchImpl,
    nowImpl,
  });

  const appId = await lookupAppId(client, bundleId);
  const builds = await fetchAllBuilds(client, appId);
  const plan = decideTestFlightPlan({
    trigger,
    ref,
    packageVersion,
    runNumber,
    iosSourceChanged,
    versionMode,
    forceUpload,
    renewalThresholdDays,
    builds,
    nowMs: nowImpl(),
  });

  return {
    ...plan,
    shouldRunMacos: skipMacosUnlessUploading ? plan.shouldUpload : true,
  };
}

function buildLocalizedWhatsNew({ marketingVersion, buildNumber, reason }) {
  const isRenewal = reason === "renewal-due" || reason === "manual-reuse-live";
  if (isRenewal) {
    return [
      [
        "zh-Hans",
        `TestFlight 例行续期构建（v${marketingVersion} #${buildNumber}），用于延续 90 天测试有效期。`,
      ],
      [
        "en-US",
        `Routine TestFlight renewal build (v${marketingVersion} #${buildNumber}) to extend the 90-day beta window.`,
      ],
    ];
  }
  return [
    [
      "zh-Hans",
      `codexhost iOS 公测更新（v${marketingVersion} #${buildNumber}），包含最新稳定性与使用体验改进。`,
    ],
    [
      "en-US",
      `codexhost iOS beta update (v${marketingVersion} #${buildNumber}) with the latest stability and experience improvements.`,
    ],
  ];
}

export async function distributeTestFlightBuild({
  marketingVersion,
  buildNumber,
  reason = "ios-source-changed",
  bundleId = DEFAULT_BUNDLE_ID,
  keyId,
  issuerId,
  privateKeyPem,
  apiBaseUrl = ASC_API_BASE_URL,
  fetchImpl = fetch,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nowImpl = () => Date.now(),
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
  log = (line) => console.log(line),
}) {
  if (!keyId || !issuerId || !privateKeyPem) {
    throw new Error(
      "Missing required App Store Connect API credentials for TestFlight distribution",
    );
  }
  const targetVersion = normalizeMarketingVersion(marketingVersion);
  const targetBuildNumber = String(buildNumber ?? "").trim();
  if (!targetBuildNumber) {
    throw new Error("buildNumber is required for TestFlight distribution");
  }

  const client = createAscClient({
    keyId,
    issuerId,
    privateKeyPem,
    apiBaseUrl,
    fetchImpl,
    nowImpl,
  });

  const appId = await lookupAppId(client, bundleId);
  const startedAtMs = nowImpl();
  let targetBuild = null;
  let pollAttempt = 0;

  while (true) {
    pollAttempt += 1;
    const builds = await fetchAllBuilds(client, appId);
    const matched = builds.find(
      (build) =>
        build.buildNumber === targetBuildNumber &&
        tryNormalizeMarketingVersion(build.marketingVersion) === targetVersion,
    );

    if (matched) {
      if (FAILED_PROCESSING_STATES.has(matched.processingState)) {
        throw new Error(
          `TestFlight build v${targetVersion} (#${targetBuildNumber}) ended with processingState=${matched.processingState}`,
        );
      }
      if (matched.processingState === "VALID") {
        targetBuild = matched;
        log(
          `[ios-testflight] Build v${targetVersion} (#${targetBuildNumber}) is VALID after ${pollAttempt} poll(s).`,
        );
        break;
      }
      log(
        `[ios-testflight] Poll #${pollAttempt}: build v${targetVersion} (#${targetBuildNumber}) state=${matched.processingState ?? "UNKNOWN"}.`,
      );
    } else {
      log(
        `[ios-testflight] Poll #${pollAttempt}: waiting for build v${targetVersion} (#${targetBuildNumber}) to appear in App Store Connect.`,
      );
    }

    if (nowImpl() - startedAtMs >= pollTimeoutMs) {
      throw new Error(
        `Timed out after ${Math.round(pollTimeoutMs / 1000)}s waiting for TestFlight build v${targetVersion} (#${targetBuildNumber}) to become VALID`,
      );
    }
    await sleepImpl(pollIntervalMs);
  }

  let encryptionComplianceUpdated = false;
  if (targetBuild.usesNonExemptEncryption === null) {
    await client.request("PATCH", `/v1/builds/${encodeURIComponent(targetBuild.id)}`, {
      body: {
        data: {
          type: "builds",
          id: targetBuild.id,
          attributes: {
            usesNonExemptEncryption: false,
          },
        },
      },
    });
    encryptionComplianceUpdated = true;
    log("[ios-testflight] Set usesNonExemptEncryption=false on build.");
  }

  const localizationsResponse = await client.request(
    "GET",
    `/v1/builds/${encodeURIComponent(targetBuild.id)}/betaBuildLocalizations`,
  );
  const existingLocalizations = new Map();
  for (const item of localizationsResponse.body?.data ?? []) {
    const locale = item?.attributes?.locale;
    if (locale && item?.id) {
      existingLocalizations.set(locale, item.id);
    }
  }

  const desiredLocalizations = buildLocalizedWhatsNew({
    marketingVersion: targetVersion,
    buildNumber: targetBuildNumber,
    reason,
  });
  const updatedLocales = [];

  for (const [locale, whatsNew] of desiredLocalizations) {
    const existingId = existingLocalizations.get(locale);
    if (existingId) {
      await client.request(
        "PATCH",
        `/v1/betaBuildLocalizations/${encodeURIComponent(existingId)}`,
        {
          body: {
            data: {
              type: "betaBuildLocalizations",
              id: existingId,
              attributes: { whatsNew },
            },
          },
        },
      );
    } else {
      await client.request("POST", "/v1/betaBuildLocalizations", {
        body: {
          data: {
            type: "betaBuildLocalizations",
            attributes: { locale, whatsNew },
            relationships: {
              build: {
                data: {
                  type: "builds",
                  id: targetBuild.id,
                },
              },
            },
          },
        },
      });
    }
    updatedLocales.push(locale);
  }
  log(
    `[ios-testflight] Updated TestFlight release notes for locales: ${updatedLocales.join(", ")}.`,
  );

  const groupsResponse = await client.request(
    "GET",
    `/v1/apps/${encodeURIComponent(appId)}/betaGroups`,
  );
  const externalGroups = selectExternalBetaGroups(groupsResponse.body?.data ?? []);
  const attachedGroups = [];

  for (const group of externalGroups) {
    await client.request(
      "POST",
      `/v1/betaGroups/${encodeURIComponent(group.id)}/relationships/builds`,
      {
        body: {
          data: [{ type: "builds", id: targetBuild.id }],
        },
        acceptedStatuses: [200, 204, 409],
      },
    );
    attachedGroups.push({
      name: group.attributes?.name ?? "External Group",
      publicLinkEnabled: Boolean(group.attributes?.publicLinkEnabled),
      publicLink: group.attributes?.publicLink ?? null,
    });
  }
  log(
    attachedGroups.length > 0
      ? `[ios-testflight] Attached build to external beta group(s): ${attachedGroups.map((g) => g.name).join(", ")}.`
      : "[ios-testflight] No external beta groups found for app; skipped group attachment.",
  );

  const readBetaDetail = async () => {
    const detailResp = await client.request(
      "GET",
      `/v1/builds/${encodeURIComponent(targetBuild.id)}/buildBetaDetail`,
    );
    return {
      internalBuildState:
        detailResp.body?.data?.attributes?.internalBuildState ?? targetBuild.internalBuildState,
      externalBuildState:
        detailResp.body?.data?.attributes?.externalBuildState ?? targetBuild.externalBuildState,
    };
  };

  let betaDetail = await readBetaDetail();
  const settleDelayMs = Math.min(pollIntervalMs, 3_000);
  const settleDeadlineMs = nowImpl() + pollTimeoutMs;
  while (TRANSIENT_EXTERNAL_STATES.has(betaDetail.externalBuildState)) {
    if (nowImpl() >= settleDeadlineMs) {
      throw new Error(
        `Timed out waiting for externalBuildState to settle for build v${targetVersion} (#${targetBuildNumber}); last state=${betaDetail.externalBuildState}`,
      );
    }
    await sleepImpl(settleDelayMs);
    betaDetail = await readBetaDetail();
  }
  let submittedForReview = false;
  const expiredSupersededBuilds = [];

  if (betaDetail.externalBuildState === "READY_FOR_BETA_SUBMISSION") {
    const reviewSubmissionBody = {
      data: {
        type: "betaAppReviewSubmissions",
        relationships: {
          build: {
            data: {
              type: "builds",
              id: targetBuild.id,
            },
          },
        },
      },
    };

    const submitForReview = () =>
      client.request("POST", "/v1/betaAppReviewSubmissions", {
        body: reviewSubmissionBody,
        acceptedStatuses: [200, 201, 409, 422],
      });

    let submissionResp = await submitForReview();
    if (isAnotherBuildInReviewResponse(submissionResp.status, submissionResp.body)) {
      const allBuilds = await fetchAllBuilds(client, appId);
      const blockingBuilds = allBuilds.filter(
        (build) =>
          build.id !== targetBuild.id &&
          !build.expired &&
          IN_REVIEW_EXTERNAL_STATES.has(build.externalBuildState),
      );
      const olderBlockingBuilds = blockingBuilds.filter((build) =>
        isStrictlyOlderBuildNumber(build.buildNumber, targetBuildNumber),
      );

      if (blockingBuilds.length > 0 && olderBlockingBuilds.length === blockingBuilds.length) {
        for (const blockingBuild of olderBlockingBuilds) {
          await client.request("PATCH", `/v1/builds/${encodeURIComponent(blockingBuild.id)}`, {
            body: {
              data: {
                type: "builds",
                id: blockingBuild.id,
                attributes: {
                  expired: true,
                },
              },
            },
          });
          expiredSupersededBuilds.push(blockingBuild.buildNumber);
          log(
            `[ios-testflight] Expired superseded in-review build v${blockingBuild.marketingVersion ?? "UNKNOWN"} (#${blockingBuild.buildNumber}) to unblock Beta App Review.`,
          );
        }

        for (let attempt = 1; attempt < MAX_REVIEW_SUBMISSION_ATTEMPTS; attempt += 1) {
          submissionResp = await submitForReview();
          if (!isAnotherBuildInReviewResponse(submissionResp.status, submissionResp.body)) {
            break;
          }
          if (attempt + 1 < MAX_REVIEW_SUBMISSION_ATTEMPTS) {
            await sleepImpl(settleDelayMs);
          }
        }
      }
    }

    if (submissionResp.status === 422) {
      const detail = sanitizeErrorDetail(JSON.stringify(submissionResp.body ?? {}), [
        keyId,
        issuerId,
        privateKeyPem,
      ]);
      throw new Error(
        `App Store Connect API POST /v1/betaAppReviewSubmissions failed with HTTP 422${detail ? `: ${detail}` : ""}`,
      );
    }

    submittedForReview = true;
    betaDetail = await readBetaDetail();
    log(
      `[ios-testflight] Submitted build for external Beta App Review (final externalBuildState=${betaDetail.externalBuildState ?? "UNKNOWN"}).`,
    );
  } else if (ALREADY_HANDLED_EXTERNAL_STATES.has(betaDetail.externalBuildState)) {
    log(
      `[ios-testflight] Build already approved or in review (externalBuildState=${betaDetail.externalBuildState}); skipping review submission.`,
    );
  } else {
    log(
      `[ios-testflight] External build state is ${betaDetail.externalBuildState ?? "UNKNOWN"}; review submission not triggered.`,
    );
  }

  return {
    marketingVersion: targetVersion,
    buildNumber: targetBuildNumber,
    expirationDate: targetBuild.expirationDate,
    encryptionComplianceUpdated,
    updatedLocales,
    attachedGroups,
    submittedForReview,
    ...(expiredSupersededBuilds.length > 0 ? { expiredSupersededBuilds } : {}),
    internalBuildState: betaDetail.internalBuildState,
    externalBuildState: betaDetail.externalBuildState,
  };
}

async function resolvePrivateKeyPem(env) {
  if (env.APPLE_API_KEY_P8_BASE64 && env.APPLE_API_KEY_P8_BASE64.trim()) {
    return Buffer.from(env.APPLE_API_KEY_P8_BASE64.trim(), "base64").toString("utf8");
  }
  if (env.APPLE_API_KEY_PATH && env.APPLE_API_KEY_PATH.trim()) {
    return readFile(env.APPLE_API_KEY_PATH.trim(), "utf8");
  }
  return "";
}

async function writeGithubOutputs(outputPath, values) {
  if (!outputPath) {
    return;
  }
  const lines = Object.entries(values).map(([key, value]) => {
    const serialized = value === null || value === undefined ? "" : String(value);
    if (/[\r\n]/.test(serialized)) {
      throw new Error(`Multiline GitHub output value is not supported for key "${key}"`);
    }
    return `${key}=${serialized}\n`;
  });
  await appendFile(outputPath, lines.join(""), "utf8");
}

function formatDistributionSummary(result) {
  const groupLines =
    result.attachedGroups.length > 0
      ? result.attachedGroups
          .map((group) => (group.publicLink ? `${group.name} (${group.publicLink})` : group.name))
          .join("<br>")
      : "None";

  return [
    "### iOS TestFlight Distribution",
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Version | \`${result.marketingVersion}\` (Build \`${result.buildNumber}\`) |`,
    `| Expiration | \`${result.expirationDate ?? "N/A"}\` |`,
    `| External Beta Groups | ${groupLines} |`,
    `| Internal Build State | \`${result.internalBuildState ?? "UNKNOWN"}\` |`,
    `| External Build State | \`${result.externalBuildState ?? "UNKNOWN"}\` |`,
    `| Beta Review Submitted | \`${result.submittedForReview}\` |`,
    `| Release Notes Updated | \`${result.updatedLocales.join(", ")}\` |`,
    "",
  ].join("\n");
}

export async function runIosTestFlightCli(
  argv,
  {
    env = process.env,
    fetchImpl = fetch,
    sleepImpl,
    nowImpl,
    log = (line) => console.log(line),
  } = {},
) {
  const command = argv[0];
  if (command !== "plan" && command !== "distribute") {
    throw new Error("Usage: node scripts/release/ios-testflight.mjs <plan|distribute>");
  }

  const privateKeyPem = await resolvePrivateKeyPem(env);
  const keyId = (env.APPLE_API_KEY_ID ?? "").trim();
  const issuerId = (env.APPLE_API_ISSUER_ID ?? "").trim();
  const bundleId = (env.BUNDLE_ID ?? DEFAULT_BUNDLE_ID).trim() || DEFAULT_BUNDLE_ID;

  if (command === "plan") {
    const result = await planTestFlightRun({
      trigger: (env.EVENT_NAME ?? "").trim(),
      ref: (env.GITHUB_REF ?? "").trim(),
      packageVersion: (env.PACKAGE_VERSION ?? "").trim(),
      runNumber: env.RUN_NUMBER,
      iosSourceChanged: parseBooleanEnv(env.IOS_SOURCE_CHANGED, false),
      versionMode: (env.VERSION_MODE ?? "auto").trim() || "auto",
      forceUpload: parseBooleanEnv(env.UPLOAD_TESTFLIGHT, false),
      renewalThresholdDays: parsePositiveInt(
        env.RENEWAL_THRESHOLD_DAYS,
        DEFAULT_RENEWAL_THRESHOLD_DAYS,
      ),
      bundleId,
      keyId,
      issuerId,
      privateKeyPem,
      fetchImpl,
      nowImpl,
      log,
    });

    await writeGithubOutputs(env.GITHUB_OUTPUT, {
      should_run_macos: result.shouldRunMacos,
      should_upload: result.shouldUpload,
      marketing_version: result.marketingVersion,
      build_number: result.buildNumber,
      reason: result.reason,
      days_until_expiration: result.daysUntilExpiration ?? "",
    });

    log(
      `[ios-testflight] Plan: should_run_macos=${result.shouldRunMacos}, should_upload=${result.shouldUpload}, version=${result.marketingVersion} (#${result.buildNumber}), reason=${result.reason}, days_until_expiration=${result.daysUntilExpiration ?? "N/A"}`,
    );
    return result;
  }

  const result = await distributeTestFlightBuild({
    marketingVersion: (env.MARKETING_VERSION ?? "").trim(),
    buildNumber: (env.BUILD_NUMBER ?? "").trim(),
    reason: (env.REASON ?? "ios-source-changed").trim() || "ios-source-changed",
    bundleId,
    keyId,
    issuerId,
    privateKeyPem,
    fetchImpl,
    sleepImpl,
    nowImpl,
    pollIntervalMs: parsePositiveInt(env.POLL_INTERVAL_MS, DEFAULT_POLL_INTERVAL_MS),
    pollTimeoutMs: parsePositiveInt(env.POLL_TIMEOUT_MS, DEFAULT_POLL_TIMEOUT_MS),
    log,
  });

  if (env.GITHUB_STEP_SUMMARY) {
    await appendFile(env.GITHUB_STEP_SUMMARY, formatDistributionSummary(result), "utf8");
  }

  log(
    `[ios-testflight] Distributed v${result.marketingVersion} (#${result.buildNumber}): internal=${result.internalBuildState ?? "UNKNOWN"}, external=${result.externalBuildState ?? "UNKNOWN"}, submitted=${result.submittedForReview}`,
  );
  return result;
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invoked === import.meta.url) {
  runIosTestFlightCli(process.argv.slice(2)).catch((error) => {
    console.error(`codexhost ios-testflight: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  });
}
