#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_COOLDOWN_MINUTES = 10;
const DEFAULT_STALE_DAYS = 7;
const DEFAULT_RELEASE_THRESHOLD = 6;
const MS_PER_DAY = 86_400_000;
const DEFAULT_STATE_PATH = path.resolve(".codexhost/loop/state.json");
const OPEN_PR_LIMIT = 100;
const OPEN_ISSUE_LIMIT = 100;
const TERMINAL_PR_STATUSES = new Set(["merged", "closed", "reverted"]);
const TERMINAL_ISSUE_STATUSES = new Set(["closed"]);

const SKIP_LABELS = new Set(["暂缓", "on-hold", "automation:ignore"]);
const ISSUE_SKIP_LABELS = new Set([...SKIP_LABELS, "状态:进行中"]);
const SKIP_ISSUE_NUMBERS = new Set([43]);
const MAINTAINER_LOGINS = new Set(["iruriQ", "BytePioneer-AI"]);
const REGULAR_CONTRIBUTOR_MERGED_THRESHOLD = 5;
const FEATURE_ONLY_LABELS = new Set(["enhancement", "类型:功能请求", "haha😆"]);
const BUG_OR_INFO_LABELS = new Set(["bug", "类型:缺陷反馈", "awaiting-author", "needs-info"]);
const STACKED_DEPENDENCY_PATTERN =
  /(?:stacked\s+on(?:\s+[^.#\n]{0,40})?|depends\s+on|blocked\s+by|based\s+on|built\s+on|on\s+top\s+of|前置\s*PR[:：\s]*|依赖[:：\s]*|叠在[:：\s]*)\s*#(\d+)/i;

const RUST_PATH_PATTERN = /\.rs$|^Cargo\.(toml|lock)$|^crates\/|^apps\/desktop-shell\/src-tauri\//;
const INTERNAL_COMMIT_SCOPE_PATTERN = /^(automation|ci|release|repo-loop|docs|tests?|skills?)$/i;
const USER_FACING_COMMIT_PATTERN = /^(feat|fix|perf|revert)(?:\(([^)]+)\))?:/i;
const USER_FACING_STYLE_PATTERN = /^style\((ui|web-ui|desktop-shell|renderer-extension|icons)\):/i;

const UI_PATH_PATTERNS = [
  /^apps\/web-ui\//,
  /^apps\/desktop-shell\//,
  /^packages\/renderer-extension\//,
  /^packages\/console-server\/.*(ui|public|client|html|css)/i,
];

const HIGH_RISK_PATH_PATTERNS = [
  /^\.github\//,
  /^scripts\/release\//,
  /^crates\//,
  /^packages\/protocol-core\//,
  /^packages\/shared-contracts\//,
  /^package\.json$/,
  /^Cargo\.(toml|lock)$/,
];

const DOC_OR_TEST_PATTERNS = [
  /^docs\//,
  /^tests\//,
  /\/test\//,
  /\.test\.[cm]?[jt]sx?$/,
  /\.spec\.[cm]?[jt]sx?$/,
  /\.md$/,
];

function parseArgs(argv) {
  const args = {
    cooldownMinutes: DEFAULT_COOLDOWN_MINUTES,
    staleDays: DEFAULT_STALE_DAYS,
    releaseThreshold: DEFAULT_RELEASE_THRESHOLD,
    statePath: DEFAULT_STATE_PATH,
    exitCode: false,
    includeIssues: true,
    pending: false,
    markPr: null,
    markIssue: null,
    sha: null,
    updatedAt: null,
    status: null,
    note: "",
    roundInc: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--exit-code") {
      args.exitCode = true;
    } else if (token === "--no-issues") {
      args.includeIssues = false;
    } else if (token === "--pending") {
      args.pending = true;
    } else if (token === "--round-inc") {
      args.roundInc = true;
    } else if (token === "--cooldown-minutes") {
      args.cooldownMinutes = Number(argv[++i]);
    } else if (token === "--stale-days") {
      args.staleDays = Number(argv[++i]);
    } else if (token === "--release-threshold") {
      args.releaseThreshold = Number(argv[++i]);
    } else if (token === "--state-path") {
      args.statePath = path.resolve(argv[++i]);
    } else if (token === "--mark-pr") {
      args.markPr = String(argv[++i]);
    } else if (token === "--mark-issue") {
      args.markIssue = String(argv[++i]);
    } else if (token === "--sha") {
      args.sha = argv[++i];
    } else if (token === "--updated-at") {
      args.updatedAt = argv[++i];
    } else if (token === "--status") {
      args.status = argv[++i];
    } else if (token === "--note") {
      args.note = argv[++i] ?? "";
    } else if (token === "--help" || token === "-h") {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }

  return args;
}

function printUsage() {
  console.log(`Usage:
  node tools/repo-loop-preflight.mjs [--cooldown-minutes 10] [--stale-days 7] [--release-threshold 6] [--no-issues] [--exit-code]
  node tools/repo-loop-preflight.mjs --pending [--state-path <path>]
  node tools/repo-loop-preflight.mjs --mark-pr <num> --sha <oid> --status <status> [--round-inc] [--note <text>]
  node tools/repo-loop-preflight.mjs --mark-issue <num> --updated-at <iso> --status <status> [--note <text>]`);
}

function loadState(statePath) {
  if (!fs.existsSync(statePath)) {
    return { version: 1, prs: {}, issues: {} };
  }
  const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
  return {
    version: 1,
    prs: parsed.prs ?? {},
    issues: parsed.issues ?? {},
  };
}

function saveState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function archivePathForState(statePath) {
  return path.join(path.dirname(statePath), "archive.jsonl");
}

function appendArchiveRecord(statePath, record) {
  const archivePath = archivePathForState(statePath);
  fs.mkdirSync(path.dirname(archivePath), { recursive: true });
  fs.appendFileSync(archivePath, `${JSON.stringify(record)}\n`, "utf8");
}

function pruneCompletedState(
  state,
  statePath,
  openPrNumbers,
  openIssueNumbers,
  prListComplete,
  issueListComplete,
  nowIso,
) {
  let archivedPrCount = 0;
  let archivedIssueCount = 0;

  for (const [num, entry] of Object.entries(state.prs)) {
    const isTerminal = TERMINAL_PR_STATUSES.has(entry?.status);
    const noLongerOpen = prListComplete && !openPrNumbers.has(Number(num));
    if (!isTerminal && !noLongerOpen) continue;
    appendArchiveRecord(statePath, {
      archivedAt: nowIso,
      kind: "pr",
      number: Number(num),
      archiveReason: isTerminal ? `status:${entry.status}` : "no-longer-open",
      ...entry,
    });
    delete state.prs[num];
    archivedPrCount += 1;
  }

  for (const [num, entry] of Object.entries(state.issues)) {
    const isTerminal = TERMINAL_ISSUE_STATUSES.has(entry?.status);
    const noLongerOpen = issueListComplete && !openIssueNumbers.has(Number(num));
    if (!isTerminal && !noLongerOpen) continue;
    appendArchiveRecord(statePath, {
      archivedAt: nowIso,
      kind: "issue",
      number: Number(num),
      archiveReason: isTerminal ? `status:${entry.status}` : "no-longer-open",
      ...entry,
    });
    delete state.issues[num];
    archivedIssueCount += 1;
  }

  if (archivedPrCount > 0 || archivedIssueCount > 0) {
    saveState(statePath, state);
  }

  return { archivedPrCount, archivedIssueCount };
}

function appendDailyLog(logDir, line) {
  fs.mkdirSync(logDir, { recursive: true });
  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const timeStr = now.toISOString().slice(11, 19);
  const logPath = path.join(logDir, `daily-${dateStr}.md`);
  fs.appendFileSync(logPath, `- [${timeStr}Z] ${line}\n`, "utf8");
}

function runGhJson(ghArgs) {
  const stdout = execFileSync("gh", ghArgs, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(stdout || "[]");
}

function fetchOpenIssuesWithLastComment(limit = 100) {
  const query = `
    query($owner: String!, $name: String!, $limit: Int!) {
      repository(owner: $owner, name: $name) {
        issues(states: OPEN, first: $limit, orderBy: { field: UPDATED_AT, direction: DESC }) {
          nodes {
            number
            title
            url
            updatedAt
            createdAt
            author { login }
            labels(first: 20) { nodes { name } }
            comments(last: 1) {
              nodes {
                author { login }
                createdAt
              }
            }
          }
        }
      }
    }
  `;
  const response = runGhJson([
    "api",
    "graphql",
    "-F",
    "owner={owner}",
    "-F",
    "name={repo}",
    "-F",
    `limit=${limit}`,
    "-f",
    `query=${query}`,
  ]);
  const nodes = response?.data?.repository?.issues?.nodes ?? [];
  return nodes.map((issue) => ({
    number: issue.number,
    title: issue.title,
    url: issue.url,
    updatedAt: issue.updatedAt,
    createdAt: issue.createdAt,
    author: issue.author ?? null,
    labels: issue.labels?.nodes ?? [],
    lastComment: issue.comments?.nodes?.[0] ?? null,
  }));
}

function collectPendingUserDecisions(state, openPrs, openIssues) {
  const pendingStatuses = new Set(["awaiting-user", "escalated"]);
  const pendingPrs = [];
  for (const pr of openPrs) {
    const entry = state.prs[String(pr.number)];
    if (!entry || !pendingStatuses.has(entry.status)) continue;
    pendingPrs.push({
      number: pr.number,
      title: pr.title,
      author: pr.author?.login ?? "unknown",
      status: entry.status,
      additions: pr.additions ?? 0,
      deletions: pr.deletions ?? 0,
      headSha: pr.headRefOid,
      reviewedSha: entry.reviewedSha ?? null,
      hasNewCommits: Boolean(entry.reviewedSha && entry.reviewedSha !== pr.headRefOid),
      lastCheckedAt: entry.lastCheckedAt ?? null,
      note: entry.note ?? "",
      url: pr.url ?? null,
    });
  }

  const pendingIssues = [];
  for (const issue of openIssues) {
    const entry = state.issues[String(issue.number)];
    if (!entry || !pendingStatuses.has(entry.status)) continue;
    pendingIssues.push({
      number: issue.number,
      title: issue.title,
      author: issue.author?.login ?? "unknown",
      status: entry.status,
      updatedAt: issue.updatedAt,
      lastCheckedAt: entry.lastCheckedAt ?? null,
      note: entry.note ?? "",
      url: issue.url ?? null,
    });
  }

  return { pendingPrs, pendingIssues };
}

function handlePending(args) {
  const state = loadState(args.statePath);
  const openPrs = runGhJson([
    "pr",
    "list",
    "--state",
    "open",
    "--limit",
    String(OPEN_PR_LIMIT),
    "--json",
    "number,title,author,url,headRefOid,additions,deletions",
  ]);
  const openIssues = fetchOpenIssuesWithLastComment(OPEN_ISSUE_LIMIT);
  const { pendingPrs, pendingIssues } = collectPendingUserDecisions(state, openPrs, openIssues);
  console.log(
    JSON.stringify(
      {
        checkedAt: new Date().toISOString(),
        summary: {
          pendingPrCount: pendingPrs.length,
          pendingIssueCount: pendingIssues.length,
        },
        pendingPrs,
        pendingIssues,
      },
      null,
      2,
    ),
  );
}

function runGit(gitArgs) {
  return execFileSync("git", gitArgs, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function isUserFacingChange(subject, body) {
  const firstBodyLine = (body ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const effectiveTitle =
    subject.startsWith("Merge pull request #") && firstBodyLine ? firstBodyLine : subject;

  const match = effectiveTitle.match(USER_FACING_COMMIT_PATTERN);
  if (match) {
    const scope = (match[2] ?? "").trim();
    if (scope && INTERNAL_COMMIT_SCOPE_PATTERN.test(scope)) {
      return null;
    }
    return effectiveTitle;
  }

  if (USER_FACING_STYLE_PATTERN.test(effectiveTitle)) {
    return effectiveTitle;
  }

  if (
    subject.startsWith("Merge pull request #") &&
    /\/(feat|fix|perf)\//i.test(subject) &&
    !/\/(automation|ci|docs|test|chore)\//i.test(subject)
  ) {
    return effectiveTitle;
  }

  return null;
}

function computeReleaseReminder(threshold) {
  try {
    const tags = runGit(["tag", "--list", "v*", "--sort=-v:refname"])
      .split(/\r?\n/)
      .map((t) => t.trim())
      .filter((t) => /^v\d+\.\d+\.\d+$/.test(t));
    const latestStableTag = tags[0] ?? null;
    if (!latestStableTag) {
      return {
        latestStableTag: null,
        threshold,
        userFacingCount: 0,
        totalCommits: 0,
        shouldRemind: false,
        recentChanges: [],
      };
    }

    const rawLog = runGit([
      "log",
      "--first-parent",
      "--format=%s%x1f%b%x1e",
      `${latestStableTag}..HEAD`,
    ]);
    const entries = rawLog
      .split("\x1e")
      .map((chunk) => chunk.trim())
      .filter(Boolean);

    const userFacingChanges = [];
    for (const entry of entries) {
      const [subject = "", body = ""] = entry.split("\x1f");
      const title = isUserFacingChange(subject.trim(), body);
      if (title) {
        userFacingChanges.push(title);
      }
    }

    return {
      latestStableTag,
      threshold,
      userFacingCount: userFacingChanges.length,
      totalCommits: entries.length,
      shouldRemind: threshold > 0 && userFacingChanges.length >= threshold,
      recentChanges: userFacingChanges.slice(0, 12),
    };
  } catch {
    return {
      latestStableTag: null,
      threshold,
      userFacingCount: 0,
      totalCommits: 0,
      shouldRemind: false,
      recentChanges: [],
    };
  }
}

function computeStaleDays(nowMs, updatedAtIso, lastCheckedAtIso) {
  const updatedMs = Date.parse(updatedAtIso ?? "");
  const checkedMs = Date.parse(lastCheckedAtIso ?? "");
  const latestTouchMs = Math.max(
    Number.isFinite(updatedMs) ? updatedMs : 0,
    Number.isFinite(checkedMs) ? checkedMs : 0,
  );
  if (latestTouchMs <= 0) return 0;
  return Math.max(0, Math.floor((nowMs - latestTouchMs) / MS_PER_DAY));
}

function getAuthorMergedPrCount(authorLogin, cache) {
  if (!authorLogin || authorLogin === "unknown") return 0;
  if (cache.has(authorLogin)) return cache.get(authorLogin);
  try {
    const merged = runGhJson([
      "pr",
      "list",
      "--state",
      "merged",
      "--author",
      authorLogin,
      "--limit",
      String(REGULAR_CONTRIBUTOR_MERGED_THRESHOLD),
      "--json",
      "number",
    ]);
    const count = Array.isArray(merged) ? merged.length : 0;
    cache.set(authorLogin, count);
    return count;
  } catch {
    cache.set(authorLogin, 0);
    return 0;
  }
}

function findOpenDependencyPr(pr, openPrNumbers, openHeadRefToNumber) {
  const baseRef = pr.baseRefName ?? "";
  if (baseRef && baseRef !== "main" && openHeadRefToNumber.has(baseRef)) {
    const basePr = openHeadRefToNumber.get(baseRef);
    if (basePr !== pr.number) return basePr;
  }
  const body = pr.body ?? "";
  const match = body.match(STACKED_DEPENDENCY_PATTERN);
  if (match) {
    const depNumber = Number(match[1]);
    if (Number.isInteger(depNumber) && depNumber !== pr.number && openPrNumbers.has(depNumber)) {
      return depNumber;
    }
  }
  return null;
}

function classifyPr(pr, previousEntry, nowMs, cooldownMinutes, staleDaysThreshold, context) {
  const labels = (pr.labels ?? []).map((l) => l.name);
  const skipLabel = labels.find((name) => SKIP_LABELS.has(name));
  if (pr.isDraft) {
    return { actionable: false, reason: "draft" };
  }
  if (skipLabel) {
    return { actionable: false, reason: `label:${skipLabel}` };
  }

  const blockedByPr = findOpenDependencyPr(pr, context.openPrNumbers, context.openHeadRefToNumber);
  if (blockedByPr !== null) {
    return { actionable: false, reason: `stacked-on:#${blockedByPr}` };
  }

  const headSha = pr.headRefOid;
  const staleDays = computeStaleDays(nowMs, pr.updatedAt, previousEntry?.lastCheckedAt);
  let staleReason = null;

  if (previousEntry?.reviewedSha === headSha) {
    if (staleDays < staleDaysThreshold) {
      return {
        actionable: false,
        reason: `unchanged:${previousEntry.status ?? "reviewed"}`,
      };
    }
    staleReason = "unchanged-stale";
  }

  const detail = runGhJson([
    "pr",
    "view",
    String(pr.number),
    "--json",
    "files,commits,reviews,comments",
  ]);
  const commits = Array.isArray(detail.commits) ? detail.commits : [];
  const latestCommit = commits.length > 0 ? commits[commits.length - 1] : null;
  const lastActivityIso = latestCommit?.committedDate ?? pr.updatedAt;
  const lastActivityMs = Date.parse(lastActivityIso);

  if (!staleReason && labels.includes("awaiting-author")) {
    const authorLogin = pr.author?.login ?? "";
    const feedbackTimestamps = [
      ...(Array.isArray(detail.reviews) ? detail.reviews : []).map((r) => r.submittedAt),
      ...(Array.isArray(detail.comments) ? detail.comments : [])
        .filter((c) => (c.author?.login ?? "") !== authorLogin)
        .map((c) => c.createdAt),
    ];
    const latestFeedbackMs = feedbackTimestamps.reduce((max, iso) => {
      const ts = Date.parse(iso ?? "");
      return Number.isFinite(ts) && ts > max ? ts : max;
    }, 0);
    if (latestFeedbackMs > 0 && lastActivityMs <= latestFeedbackMs) {
      if (staleDays < staleDaysThreshold) {
        return {
          actionable: false,
          reason: "awaiting-author:no-new-commits",
        };
      }
      staleReason = "awaiting-author-stale";
    }
  }

  const minutesSinceActivity = Math.max(0, Math.floor((nowMs - lastActivityMs) / 60_000));

  if (!staleReason && minutesSinceActivity < cooldownMinutes) {
    return {
      actionable: false,
      reason: `cooldown:${minutesSinceActivity}m<${cooldownMinutes}m`,
    };
  }

  const files = (detail.files ?? []).map((f) => f.path);
  const prodFiles = files.filter((p) => !DOC_OR_TEST_PATTERNS.some((re) => re.test(p)));
  const isDocsOnly = prodFiles.length === 0;
  const hasUi = files.some((p) => UI_PATH_PATTERNS.some((re) => re.test(p)));
  const hasRust = files.some((p) => RUST_PATH_PATTERN.test(p));
  const highRiskPaths = files.filter((p) => HIGH_RISK_PATH_PATTERNS.some((re) => re.test(p)));

  const authorLogin = pr.author?.login ?? "unknown";
  const isMaintainer = MAINTAINER_LOGINS.has(authorLogin);
  const authorMergedPrCount = isMaintainer
    ? REGULAR_CONTRIBUTOR_MERGED_THRESHOLD
    : getAuthorMergedPrCount(authorLogin, context.mergedPrCountCache);
  const isFirstTimeContributor = !isMaintainer && authorMergedPrCount === 0;
  const isRegularContributor =
    !isMaintainer && authorMergedPrCount >= REGULAR_CONTRIBUTOR_MERGED_THRESHOLD;
  const totalChanges = (pr.additions ?? 0) + (pr.deletions ?? 0);

  let tier = "L1";
  if (
    highRiskPaths.length > 0 ||
    prodFiles.length > 10 ||
    isFirstTimeContributor ||
    (!isMaintainer && !isRegularContributor && (totalChanges > 150 || prodFiles.length > 5))
  ) {
    tier = "L3";
  } else if (!isMaintainer || hasUi || totalChanges > 150 || prodFiles.length > 5) {
    tier = "L2";
  }

  const dispatchMode =
    tier === "L1" && (isDocsOnly || (totalChanges <= 30 && !hasUi && !hasRust))
      ? "bundle"
      : "dedicated";

  const isIncremental = Boolean(
    previousEntry?.reviewedSha && previousEntry.reviewedSha !== headSha,
  );
  const rounds = previousEntry?.rounds ?? 0;

  return {
    actionable: true,
    item: {
      number: pr.number,
      title: pr.title,
      author: authorLogin,
      isMaintainer,
      authorMergedPrCount,
      isFirstTimeContributor,
      headRefName: pr.headRefName,
      headSha,
      previousSha: previousEntry?.reviewedSha ?? null,
      isIncremental,
      diffRange: isIncremental ? `${previousEntry.reviewedSha}..${headSha}` : null,
      isStale: Boolean(staleReason),
      staleDays: staleReason ? staleDays : 0,
      staleReason,
      rounds,
      circuitBreakerHit: rounds >= 2,
      tier,
      dispatchMode,
      isDocsOnly,
      hasUi,
      hasRust,
      highRiskPaths,
      additions: pr.additions ?? 0,
      deletions: pr.deletions ?? 0,
      changedFiles: pr.changedFiles ?? files.length,
      prodFileCount: prodFiles.length,
      minutesSinceActivity,
      labels,
    },
  };
}

function handleMarkPr(args) {
  if (!args.sha || !args.status) {
    throw new Error("--mark-pr requires --sha and --status");
  }
  const state = loadState(args.statePath);
  const existing = state.prs[args.markPr] ?? {};
  const nextRounds = (existing.rounds ?? 0) + (args.roundInc ? 1 : 0);
  const nowIso = new Date().toISOString();
  const entry = {
    reviewedSha: args.sha,
    status: args.status,
    rounds: nextRounds,
    lastCheckedAt: nowIso,
    note: args.note,
  };
  const archived = TERMINAL_PR_STATUSES.has(args.status);
  if (archived) {
    delete state.prs[args.markPr];
    appendArchiveRecord(args.statePath, {
      archivedAt: nowIso,
      kind: "pr",
      number: Number(args.markPr),
      archiveReason: `status:${args.status}`,
      ...entry,
    });
  } else {
    state.prs[args.markPr] = entry;
  }
  saveState(args.statePath, state);
  appendDailyLog(
    path.dirname(args.statePath),
    `PR #${args.markPr} (${args.sha.slice(0, 7)}) -> ${args.status}${args.note ? `: ${args.note}` : ""}`,
  );
  console.log(JSON.stringify({ ok: true, pr: args.markPr, archived, state: entry }, null, 2));
}

function handleMarkIssue(args) {
  if (!args.updatedAt || !args.status) {
    throw new Error("--mark-issue requires --updated-at and --status");
  }
  const state = loadState(args.statePath);
  const nowIso = new Date().toISOString();
  const entry = {
    updatedAt: args.updatedAt,
    status: args.status,
    lastCheckedAt: nowIso,
    note: args.note,
  };
  const archived = TERMINAL_ISSUE_STATUSES.has(args.status);
  if (archived) {
    delete state.issues[args.markIssue];
    appendArchiveRecord(args.statePath, {
      archivedAt: nowIso,
      kind: "issue",
      number: Number(args.markIssue),
      archiveReason: `status:${args.status}`,
      ...entry,
    });
  } else {
    state.issues[args.markIssue] = entry;
  }
  saveState(args.statePath, state);
  appendDailyLog(
    path.dirname(args.statePath),
    `Issue #${args.markIssue} -> ${args.status}${args.note ? `: ${args.note}` : ""}`,
  );
  console.log(JSON.stringify({ ok: true, issue: args.markIssue, archived, state: entry }, null, 2));
}

function runPreflight(args) {
  const state = loadState(args.statePath);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const openPrs = runGhJson([
    "pr",
    "list",
    "--state",
    "open",
    "--limit",
    String(OPEN_PR_LIMIT),
    "--json",
    "number,title,author,url,isDraft,labels,updatedAt,headRefName,baseRefName,headRefOid,additions,deletions,changedFiles,body",
  ]);

  const prContext = {
    openPrNumbers: new Set(openPrs.map((p) => p.number)),
    openHeadRefToNumber: new Map(
      openPrs.filter((p) => p.headRefName).map((p) => [p.headRefName, p.number]),
    ),
    mergedPrCountCache: new Map(),
  };

  const actionablePrs = [];
  const skippedPrs = [];

  for (const pr of openPrs) {
    const previousEntry = state.prs[String(pr.number)];
    const result = classifyPr(
      pr,
      previousEntry,
      nowMs,
      args.cooldownMinutes,
      args.staleDays,
      prContext,
    );
    if (result.actionable) {
      actionablePrs.push(result.item);
    } else {
      skippedPrs.push({
        number: pr.number,
        title: pr.title,
        reason: result.reason,
      });
    }
  }

  // Prioritize active PRs before stale ones, then incremental and smaller tiers
  const tierRank = { L1: 1, L2: 2, L3: 3 };
  actionablePrs.sort((a, b) => {
    if (a.isStale !== b.isStale) return a.isStale ? 1 : -1;
    if (a.isIncremental !== b.isIncremental) return a.isIncremental ? -1 : 1;
    return (tierRank[a.tier] ?? 9) - (tierRank[b.tier] ?? 9);
  });

  const actionableIssues = [];
  const skippedIssues = [];
  let openIssues = [];
  if (args.includeIssues) {
    openIssues = fetchOpenIssuesWithLastComment(OPEN_ISSUE_LIMIT);

    for (const issue of openIssues) {
      if (SKIP_ISSUE_NUMBERS.has(issue.number)) {
        skippedIssues.push({
          number: issue.number,
          title: issue.title,
          reason: "ignored-issue",
        });
        continue;
      }
      const labels = (issue.labels ?? []).map((l) => l.name);
      const skipLabel = labels.find((name) => ISSUE_SKIP_LABELS.has(name));
      if (skipLabel) {
        skippedIssues.push({
          number: issue.number,
          title: issue.title,
          reason: `label:${skipLabel}`,
        });
        continue;
      }
      const previous = state.issues[String(issue.number)];
      const staleDays = computeStaleDays(nowMs, issue.updatedAt, previous?.lastCheckedAt);
      const unchanged = previous?.updatedAt === issue.updatedAt;
      if (unchanged && staleDays < args.staleDays) {
        skippedIssues.push({
          number: issue.number,
          title: issue.title,
          reason: `unchanged:${previous.status ?? "triaged"}`,
        });
        continue;
      }

      const lastComment = issue.lastComment ?? null;
      const lastCommentAuthor = lastComment?.author?.login ?? "";
      const maintainerIsLastResponder = Boolean(
        lastComment && MAINTAINER_LOGINS.has(lastCommentAuthor),
      );
      const isFeatureOnly =
        labels.some((name) => FEATURE_ONLY_LABELS.has(name)) &&
        !labels.some((name) => BUG_OR_INFO_LABELS.has(name));

      let staleReason = unchanged ? "unchanged-stale" : null;
      if (maintainerIsLastResponder) {
        if (isFeatureOnly) {
          skippedIssues.push({
            number: issue.number,
            title: issue.title,
            reason: "maintainer-last-replied:enhancement",
          });
          continue;
        }
        if (staleDays < args.staleDays) {
          skippedIssues.push({
            number: issue.number,
            title: issue.title,
            reason: "maintainer-last-replied",
          });
          continue;
        }
        staleReason = "maintainer-last-replied-stale";
      }

      const isStale = Boolean(staleReason);
      actionableIssues.push({
        number: issue.number,
        title: issue.title,
        author: issue.author?.login ?? "unknown",
        updatedAt: issue.updatedAt,
        labels,
        previousStatus: previous?.status ?? null,
        isStale,
        staleDays: isStale ? staleDays : 0,
        staleReason,
      });
    }

    actionableIssues.sort((a, b) => {
      if (a.isStale !== b.isStale) return a.isStale ? 1 : -1;
      return Date.parse(b.updatedAt ?? "") - Date.parse(a.updatedAt ?? "");
    });
  }

  const openIssueNumbers = new Set(openIssues.map((issue) => issue.number));
  const { archivedPrCount, archivedIssueCount } = pruneCompletedState(
    state,
    args.statePath,
    prContext.openPrNumbers,
    openIssueNumbers,
    openPrs.length < OPEN_PR_LIMIT,
    args.includeIssues && openIssues.length < OPEN_ISSUE_LIMIT,
    nowIso,
  );

  const releaseReminder = computeReleaseReminder(args.releaseThreshold);
  const { pendingPrs, pendingIssues } = collectPendingUserDecisions(state, openPrs, openIssues);
  const hasWork = actionablePrs.length > 0 || actionableIssues.length > 0;
  const output = {
    checkedAt: nowIso,
    cooldownMinutes: args.cooldownMinutes,
    staleDays: args.staleDays,
    hasWork,
    releaseReminder,
    summary: {
      actionablePrCount: actionablePrs.length,
      skippedPrCount: skippedPrs.length,
      actionableIssueCount: actionableIssues.length,
      skippedIssueCount: skippedIssues.length,
      pendingUserPrCount: pendingPrs.length,
      pendingUserIssueCount: pendingIssues.length,
      archivedPrCount,
      archivedIssueCount,
    },
    actionablePrs,
    skippedPrs,
    actionableIssues,
    skippedIssues,
  };

  console.log(JSON.stringify(output, null, 2));

  if (args.exitCode && !hasWork) {
    process.exit(2);
  }
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.pending) {
    handlePending(args);
  } else if (args.markPr) {
    handleMarkPr(args);
  } else if (args.markIssue) {
    handleMarkIssue(args);
  } else {
    runPreflight(args);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
