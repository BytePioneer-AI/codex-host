const CF_GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";
const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const USAGE_CACHE_TTL_MS = 60_000;
const MS_PER_DAY = 86_400_000;

export const CF_PLAN_LIMITS = {
  free: {
    workersDailyRequests: 100_000,
    workersMonthlyRequests: null,
    r2StorageBytes: 10 * 1024 * 1024 * 1024, // 10 GiB
    r2ClassAMonthly: 1_000_000,
    r2ClassBMonthly: 10_000_000,
    d1StorageBytes: 5 * 1024 * 1024 * 1024, // 5 GiB
    d1DailyRowsRead: 5_000_000,
    d1DailyRowsWritten: 100_000,
    d1MonthlyRowsRead: null,
    d1MonthlyRowsWritten: null,
  },
  paid: {
    workersDailyRequests: null,
    workersMonthlyRequests: 10_000_000,
    r2StorageBytes: 10 * 1024 * 1024 * 1024, // 10 GiB included
    r2ClassAMonthly: 1_000_000,
    r2ClassBMonthly: 10_000_000,
    d1StorageBytes: 5 * 1024 * 1024 * 1024, // 5 GiB included
    d1DailyRowsRead: null,
    d1DailyRowsWritten: null,
    d1MonthlyRowsRead: 25_000_000_000,
    d1MonthlyRowsWritten: 50_000_000,
  },
};

const R2_CLASS_B_ACTIONS = new Set([
  "GetObject",
  "HeadObject",
  "HeadBucket",
  "GetBucketEncryption",
  "GetBucketLocation",
  "GetBucketCors",
  "GetBucketLifecycleConfiguration",
  "GetBucketNotification",
  "GetBucketSippy",
  "UsageSummary",
]);

const R2_FREE_ACTIONS = new Set([
  "DeleteObject",
  "DeleteObjects",
  "AbortMultipartUpload",
  "DeleteBucket",
  "DeleteBucketCors",
  "DeleteBucketLifecycleConfiguration",
  "DeleteBucketEncryption",
]);

const CF_USAGE_GRAPHQL_QUERY = `
query CodexHostAdminUsage(
  $accountTag: string!,
  $storageStartDate: Date!,
  $monthStartDate: Date!,
  $todayDate: Date!,
  $todayStartIso: Time!,
  $sevenDaysAgoIso: Time!
) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      r2Storage: r2StorageAdaptiveGroups(
        limit: 200,
        filter: { date_geq: $storageStartDate },
        orderBy: [datetime_DESC]
      ) {
        dimensions {
          bucketName
          datetime
        }
        max {
          payloadSize
          metadataSize
          objectCount
        }
      }
      r2OpsMonth: r2OperationsAdaptiveGroups(
        limit: 500,
        filter: { date_geq: $monthStartDate }
      ) {
        dimensions {
          bucketName
          actionType
        }
        sum {
          requests
        }
      }
      d1Today: d1AnalyticsAdaptiveGroups(
        limit: 100,
        filter: { date_geq: $todayDate }
      ) {
        dimensions {
          databaseId
        }
        sum {
          readQueries
          writeQueries
          rowsRead
          rowsWritten
        }
      }
      d1Month: d1AnalyticsAdaptiveGroups(
        limit: 200,
        filter: { date_geq: $monthStartDate }
      ) {
        dimensions {
          databaseId
        }
        sum {
          readQueries
          writeQueries
          rowsRead
          rowsWritten
        }
      }
      workersToday: workersInvocationsAdaptive(
        limit: 100,
        filter: { datetime_geq: $todayStartIso }
      ) {
        dimensions {
          scriptName
        }
        sum {
          requests
          errors
          subrequests
        }
      }
      workers7d: workersInvocationsAdaptive(
        limit: 200,
        filter: { datetime_geq: $sevenDaysAgoIso }
      ) {
        dimensions {
          scriptName
        }
        sum {
          requests
          errors
          subrequests
        }
      }
    }
  }
}
`;

function formatUtcDate(ms) {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatUtcMonthStart(ms) {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}-01`;
}

function sanitizeErrorMessage(raw, secret) {
  let msg = String(raw || "unknown_error")
    .replace(/\s+/g, " ")
    .trim();
  if (secret) {
    msg = msg.split(secret).join("[redacted]");
  }
  return msg.slice(0, 200);
}

function resolvePlan(env) {
  const raw = typeof env?.CF_PLAN === "string" ? env.CF_PLAN.trim().toLowerCase() : "free";
  return raw === "paid" ? "paid" : "free";
}

function classifyR2Action(actionType) {
  const action = String(actionType || "");
  if (R2_FREE_ACTIONS.has(action)) return "free";
  if (R2_CLASS_B_ACTIONS.has(action)) return "B";
  return "A";
}

function aggregateUsage({ accountNode, d1RestList }) {
  // 1. R2 storage (latest snapshot per bucket) + monthly operations
  const bucketMap = new Map();
  const getOrCreateBucket = (bucketName) => {
    let entry = bucketMap.get(bucketName);
    if (!entry) {
      entry = {
        bucketName,
        latestTs: "",
        payloadBytes: 0,
        metadataBytes: 0,
        totalBytes: 0,
        objectCount: 0,
        classAOps: 0,
        classBOps: 0,
      };
      bucketMap.set(bucketName, entry);
    }
    return entry;
  };

  for (const group of accountNode?.r2Storage || []) {
    const bucketName = String(group?.dimensions?.bucketName || "").trim();
    if (!bucketName) continue;
    const ts = String(group?.dimensions?.datetime || group?.dimensions?.date || "");
    const entry = getOrCreateBucket(bucketName);
    if (!entry.latestTs || ts >= entry.latestTs) {
      entry.latestTs = ts;
      const payloadBytes = Number(group?.max?.payloadSize ?? 0);
      const metadataBytes = Number(group?.max?.metadataSize ?? 0);
      entry.payloadBytes = payloadBytes;
      entry.metadataBytes = metadataBytes;
      entry.totalBytes = payloadBytes + metadataBytes;
      entry.objectCount = Number(group?.max?.objectCount ?? 0);
    }
  }

  let monthClassAOps = 0;
  let monthClassBOps = 0;
  for (const group of accountNode?.r2OpsMonth || []) {
    const bucketName = String(group?.dimensions?.bucketName || "unknown").trim();
    const actionType = group?.dimensions?.actionType;
    const reqs = Number(group?.sum?.requests ?? 0);
    if (reqs <= 0) continue;
    const cls = classifyR2Action(actionType);
    const entry = getOrCreateBucket(bucketName);
    if (cls === "A") {
      entry.classAOps += reqs;
      monthClassAOps += reqs;
    } else if (cls === "B") {
      entry.classBOps += reqs;
      monthClassBOps += reqs;
    }
  }

  let r2TotalBytes = 0;
  let r2PayloadBytes = 0;
  let r2MetadataBytes = 0;
  let r2TotalObjects = 0;
  const buckets = Array.from(bucketMap.values())
    .map(({ latestTs: _latestTs, ...rest }) => {
      r2TotalBytes += rest.totalBytes;
      r2PayloadBytes += rest.payloadBytes;
      r2MetadataBytes += rest.metadataBytes;
      r2TotalObjects += rest.objectCount;
      return rest;
    })
    .sort((a, b) => b.totalBytes - a.totalBytes || a.bucketName.localeCompare(b.bucketName));

  // 2. D1 analytics + optional REST file_size
  const d1Map = new Map();
  const getOrCreateDb = (databaseId) => {
    let entry = d1Map.get(databaseId);
    if (!entry) {
      entry = {
        databaseId,
        name: null,
        sizeBytes: null,
        todayRowsRead: 0,
        todayRowsWritten: 0,
        todayQueries: 0,
        monthRowsRead: 0,
        monthRowsWritten: 0,
        monthQueries: 0,
      };
      d1Map.set(databaseId, entry);
    }
    return entry;
  };

  let d1TotalSizeBytes = null;
  if (Array.isArray(d1RestList)) {
    d1TotalSizeBytes = 0;
    for (const dbItem of d1RestList) {
      const uuid = String(dbItem?.uuid || "").trim();
      if (!uuid) continue;
      const entry = getOrCreateDb(uuid);
      entry.name = typeof dbItem.name === "string" && dbItem.name ? dbItem.name : entry.name;
      const size = Number(dbItem.file_size ?? 0);
      entry.sizeBytes = Number.isFinite(size) ? size : 0;
      d1TotalSizeBytes += entry.sizeBytes;
    }
  }

  const d1TodayTotals = { rowsRead: 0, rowsWritten: 0, queries: 0 };
  for (const group of accountNode?.d1Today || []) {
    const databaseId = String(group?.dimensions?.databaseId || "unknown").trim();
    const sum = group?.sum || {};
    const rowsRead = Number(sum.rowsRead ?? 0);
    const rowsWritten = Number(sum.rowsWritten ?? 0);
    const queries = Number(
      sum.queryCount ?? Number(sum.readQueries ?? 0) + Number(sum.writeQueries ?? 0),
    );
    const entry = getOrCreateDb(databaseId);
    entry.todayRowsRead += rowsRead;
    entry.todayRowsWritten += rowsWritten;
    entry.todayQueries += queries;
    d1TodayTotals.rowsRead += rowsRead;
    d1TodayTotals.rowsWritten += rowsWritten;
    d1TodayTotals.queries += queries;
  }

  const d1MonthTotals = { rowsRead: 0, rowsWritten: 0, queries: 0 };
  for (const group of accountNode?.d1Month || []) {
    const databaseId = String(group?.dimensions?.databaseId || "unknown").trim();
    const sum = group?.sum || {};
    const rowsRead = Number(sum.rowsRead ?? 0);
    const rowsWritten = Number(sum.rowsWritten ?? 0);
    const queries = Number(
      sum.queryCount ?? Number(sum.readQueries ?? 0) + Number(sum.writeQueries ?? 0),
    );
    const entry = getOrCreateDb(databaseId);
    entry.monthRowsRead += rowsRead;
    entry.monthRowsWritten += rowsWritten;
    entry.monthQueries += queries;
    d1MonthTotals.rowsRead += rowsRead;
    d1MonthTotals.rowsWritten += rowsWritten;
    d1MonthTotals.queries += queries;
  }

  const databases = Array.from(d1Map.values()).sort(
    (a, b) =>
      b.todayRowsRead + b.todayRowsWritten - (a.todayRowsRead + a.todayRowsWritten) ||
      (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0) ||
      (a.name || a.databaseId).localeCompare(b.name || b.databaseId),
  );

  // 3. Workers invocations (today & 7d)
  const scriptMap = new Map();
  const getOrCreateScript = (scriptName) => {
    let entry = scriptMap.get(scriptName);
    if (!entry) {
      entry = {
        scriptName,
        todayRequests: 0,
        todayErrors: 0,
        todaySubrequests: 0,
        last7dRequests: 0,
        last7dErrors: 0,
        last7dSubrequests: 0,
      };
      scriptMap.set(scriptName, entry);
    }
    return entry;
  };

  const workersTodayTotals = { requests: 0, errors: 0, subrequests: 0 };
  for (const group of accountNode?.workersToday || []) {
    const scriptName = String(group?.dimensions?.scriptName || "unknown").trim();
    const sum = group?.sum || {};
    const requests = Number(sum.requests ?? 0);
    const errors = Number(sum.errors ?? 0);
    const subrequests = Number(sum.subrequests ?? 0);
    const entry = getOrCreateScript(scriptName);
    entry.todayRequests += requests;
    entry.todayErrors += errors;
    entry.todaySubrequests += subrequests;
    workersTodayTotals.requests += requests;
    workersTodayTotals.errors += errors;
    workersTodayTotals.subrequests += subrequests;
  }

  const workers7dTotals = { requests: 0, errors: 0, subrequests: 0 };
  for (const group of accountNode?.workers7d || []) {
    const scriptName = String(group?.dimensions?.scriptName || "unknown").trim();
    const sum = group?.sum || {};
    const requests = Number(sum.requests ?? 0);
    const errors = Number(sum.errors ?? 0);
    const subrequests = Number(sum.subrequests ?? 0);
    const entry = getOrCreateScript(scriptName);
    entry.last7dRequests += requests;
    entry.last7dErrors += errors;
    entry.last7dSubrequests += subrequests;
    workers7dTotals.requests += requests;
    workers7dTotals.errors += errors;
    workers7dTotals.subrequests += subrequests;
  }

  const scripts = Array.from(scriptMap.values()).sort(
    (a, b) =>
      b.todayRequests - a.todayRequests ||
      b.last7dRequests - a.last7dRequests ||
      a.scriptName.localeCompare(b.scriptName),
  );

  return {
    r2: {
      totalBytes: r2TotalBytes,
      payloadBytes: r2PayloadBytes,
      metadataBytes: r2MetadataBytes,
      totalObjects: r2TotalObjects,
      monthClassAOps,
      monthClassBOps,
      buckets,
    },
    d1: {
      totalSizeBytes: d1TotalSizeBytes,
      today: d1TodayTotals,
      month: d1MonthTotals,
      databases,
    },
    workers: {
      today: workersTodayTotals,
      last7d: workers7dTotals,
      scripts,
    },
  };
}

export function createAdminCfUsageMonitor() {
  let cacheEntry = null;

  return {
    async fetchUsage({ env, url, fetchImpl = fetch, nowMs = Date.now() }) {
      const accountId = typeof env?.CF_ACCOUNT_ID === "string" ? env.CF_ACCOUNT_ID.trim() : "";
      const apiToken =
        typeof env?.CF_ANALYTICS_API_TOKEN === "string" ? env.CF_ANALYTICS_API_TOKEN.trim() : "";
      const plan = resolvePlan(env);

      if (!accountId || !apiToken) {
        return {
          status: 200,
          payload: {
            ok: true,
            configured: false,
            plan,
            planLimits: CF_PLAN_LIMITS,
            setupHint: {
              missing: [
                ...(!accountId ? ["CF_ACCOUNT_ID"] : []),
                ...(!apiToken ? ["CF_ANALYTICS_API_TOKEN"] : []),
              ],
              commands: [
                "npx wrangler secret put CF_ACCOUNT_ID",
                "npx wrangler secret put CF_ANALYTICS_API_TOKEN",
              ],
              permissions: ["Account Analytics: Read", "D1: Read（可选，用于读取 D1 库体积）"],
            },
          },
        };
      }

      const forceRefresh =
        url?.searchParams?.get("refresh") === "1" || url?.searchParams?.get("refresh") === "true";
      if (
        !forceRefresh &&
        cacheEntry &&
        cacheEntry.accountId === accountId &&
        cacheEntry.plan === plan &&
        nowMs < cacheEntry.expiresAt
      ) {
        return {
          status: 200,
          payload: {
            ...cacheEntry.payload,
            cached: true,
          },
        };
      }

      const todayDate = formatUtcDate(nowMs);
      const storageStartDate = formatUtcDate(nowMs - MS_PER_DAY);
      const monthStartDate = formatUtcMonthStart(nowMs);
      const todayStartIso = `${todayDate}T00:00:00Z`;
      const sevenDaysAgoIso = `${formatUtcDate(nowMs - 6 * MS_PER_DAY)}T00:00:00Z`;

      const authHeaders = {
        authorization: `Bearer ${apiToken}`,
        accept: "application/json",
      };

      const partialErrors = [];
      let accountNode = null;
      let d1RestList = null;

      const [gqlOutcome, d1RestOutcome] = await Promise.allSettled([
        fetchImpl(CF_GRAPHQL_URL, {
          method: "POST",
          headers: {
            ...authHeaders,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            query: CF_USAGE_GRAPHQL_QUERY,
            variables: {
              accountTag: accountId,
              storageStartDate,
              monthStartDate,
              todayDate,
              todayStartIso,
              sevenDaysAgoIso,
            },
          }),
        }),
        fetchImpl(`${CF_API_BASE}/accounts/${encodeURIComponent(accountId)}/d1/database`, {
          method: "GET",
          headers: authHeaders,
        }),
      ]);

      if (gqlOutcome.status === "rejected") {
        return {
          status: 502,
          payload: {
            ok: false,
            configured: true,
            error: "cloudflare_graphql_failed",
            message: sanitizeErrorMessage(
              gqlOutcome.reason?.message || gqlOutcome.reason,
              apiToken,
            ),
          },
        };
      }

      const gqlRes = gqlOutcome.value;
      let gqlJson = null;
      try {
        gqlJson = await gqlRes.json();
      } catch {
        gqlJson = null;
      }

      if (!gqlRes.ok) {
        const errMsg = gqlJson?.errors?.[0]?.message || `Cloudflare GraphQL HTTP ${gqlRes.status}`;
        return {
          status: 502,
          payload: {
            ok: false,
            configured: true,
            error: "cloudflare_graphql_error",
            message: sanitizeErrorMessage(errMsg, apiToken),
          },
        };
      }

      if (Array.isArray(gqlJson?.errors) && gqlJson.errors.length > 0) {
        for (const err of gqlJson.errors.slice(0, 5)) {
          partialErrors.push(
            sanitizeErrorMessage(err?.message || "GraphQL partial error", apiToken),
          );
        }
      }
      accountNode = gqlJson?.data?.viewer?.accounts?.[0] ?? {};

      if (d1RestOutcome.status === "fulfilled") {
        const d1Res = d1RestOutcome.value;
        if (d1Res.ok) {
          try {
            const d1Json = await d1Res.json();
            if (Array.isArray(d1Json?.result)) {
              d1RestList = d1Json.result;
            }
          } catch {
            partialErrors.push("D1 数据库列表解析失败");
          }
        } else if (d1Res.status === 401 || d1Res.status === 403) {
          partialErrors.push("Token 未授予 D1:Read 权限，已跳过 D1 文件体积查询");
        } else {
          partialErrors.push(`D1 REST 查询失败（HTTP ${d1Res.status}）`);
        }
      } else {
        partialErrors.push(
          `D1 REST 请求异常：${sanitizeErrorMessage(d1RestOutcome.reason?.message || d1RestOutcome.reason, apiToken)}`,
        );
      }

      const aggregated = aggregateUsage({ accountNode, d1RestList });
      const payload = {
        ok: true,
        configured: true,
        plan,
        planLimits: CF_PLAN_LIMITS,
        fetchedAt: new Date(nowMs).toISOString(),
        cached: false,
        cacheTtlSec: Math.floor(USAGE_CACHE_TTL_MS / 1000),
        partialErrors,
        ...aggregated,
      };

      cacheEntry = {
        accountId,
        plan,
        expiresAt: nowMs + USAGE_CACHE_TTL_MS,
        payload,
      };

      return { status: 200, payload };
    },
  };
}

const defaultMonitor = createAdminCfUsageMonitor();

export async function handleAdminCloudflareUsage({ env, url, fetchImpl, nowMs }) {
  return defaultMonitor.fetchUsage({ env, url, fetchImpl, nowMs });
}
