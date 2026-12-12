#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_STATE_PATH = path.resolve(".codexhost/feature-loop/state.json");
const DEFAULT_CANDIDATE_LIMIT = 10;
const DEFAULT_CLAIM_WINDOW_DAYS = 14;
const DEFAULT_DEFER_DAYS = 14;
const OPEN_ISSUE_LIMIT = 100;
const OPEN_PR_LIMIT = 100;
const MS_PER_DAY = 86_400_000;

const MAINTAINER_LOGINS = new Set(["iruriQ", "BytePioneer-AI"]);
const SKIP_ISSUE_NUMBERS = new Set([43, 1816]);
const ELIGIBLE_LABELS = new Set(["状态:欢迎认领", "help wanted"]);
const EXCLUDED_ISSUE_LABELS = new Set([
  "状态:进行中",
  "状态:已有解决PR",
  "暂缓",
  "on-hold",
  "待方案决策",
  "automation:ignore",
  "needs-info",
  "awaiting-author",
  "question",
  "duplicate",
  "invalid",
  "wontfix",
]);

const TERMINAL_ISSUE_STATUSES = new Set(["done", "closed", "merged"]);
const ACTIVE_TRACKED_STATUSES = new Set(["approved", "in_progress", "pr_opened"]);

const PRIORITY_WEIGHTS = new Map([
  ["优先级:紧急", 100],
  ["优先级:高", 70],
  ["优先级:中", 40],
  ["优先级:低", 10],
]);

const EXTERNAL_CLAIM_PATTERN =
  /\b(claim(ing|ed)?\s+(this|it)|i('ll| will| can| am going to)\s+(take|pick\s+up|work\s+on|implement)\s+(this|it)|working\s+on\s+(this|it|a\s+pr))\b|我来(做|认领|实现|修|接手)|我认领|已认领|正在做这个|正在实现/i;

function parseArgs(argv) {
  const args = {
    statePath: DEFAULT_STATE_PATH,
    limit: DEFAULT_CANDIDATE_LIMIT,
    claimWindowDays: DEFAULT_CLAIM_WINDOW_DAYS,
    deferDays: DEFAULT_DEFER_DAYS,
    exitCode: false,
    list: false,
    include: [],
    markIssue: null,
    status: null,
    pr: null,
    branch: null,
    worktree: null,
    thread: null,
    scope: null,
    nonGoals: null,
    note: "",
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--exit-code") {
      args.exitCode = true;
    } else if (token === "--list") {
      args.list = true;
    } else if (token === "--state-path") {
      args.statePath = path.resolve(argv[++i]);
    } else if (token === "--limit") {
      args.limit = Number(argv[++i]);
    } else if (token === "--claim-window-days") {
      args.claimWindowDays = Number(argv[++i]);
    } else if (token === "--defer-days") {
      args.deferDays = Number(argv[++i]);
    } else if (token === "--include") {
      const n = Number(argv[++i]);
      if (Number.isInteger(n) && n > 0) args.include.push(n);
    } else if (token === "--mark-issue") {
      args.markIssue = String(argv[++i]);
    } else if (token === "--status") {
      args.status = argv[++i];
    } else if (token === "--pr") {
      args.pr = Number(argv[++i]);
    } else if (token === "--branch") {
      args.branch = argv[++i];
    } else if (token === "--worktree") {
      args.worktree = argv[++i];
    } else if (token === "--thread") {
      args.thread = argv[++i];
    } else if (token === "--scope") {
      args.scope = argv[++i];
    } else if (token === "--non-goals") {
      args.nonGoals = argv[++i];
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
  node tools/feature-loop-preflight.mjs [--limit 10] [--include <issueNum>] [--exit-code] [--state-path <path>]
  node tools/feature-loop-preflight.mjs --list [--state-path <path>]
  node tools/feature-loop-preflight.mjs --mark-issue <num> --status <proposed|approved|in_progress|pr_opened|deferred|rejected|done> [--pr <prNum>] [--branch <name>] [--worktree <path>] [--thread <id>] [--scope <text>] [--non-goals <text>] [--defer-days 14] [--note <text>]`);
}

function loadState(statePath) {
  if (!fs.existsSync(statePath)) {
    return { version: 1, issues: {} };
  }
  const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
  return {
    version: 1,
    issues: parsed.issues ?? {},
  };
}

function saveState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function appendArchiveRecord(statePath, record) {
  const archivePath = path.join(path.dirname(statePath), "archive.jsonl");
  fs.mkdirSync(path.dirname(archivePath), { recursive: true });
  fs.appendFileSync(archivePath, `${JSON.stringify(record)}\n`, "utf8");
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
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(stdout || "[]");
}

function fetchOpenIssuesWithTimeline(limit = OPEN_ISSUE_LIMIT) {
  const query = `
    query($owner: String!, $name: String!, $limit: Int!) {
      repository(owner: $owner, name: $name) {
        issues(states: OPEN, first: $limit, orderBy: { field: UPDATED_AT, direction: DESC }) {
          nodes {
            number
            title
            url
            createdAt
            updatedAt
            author { login }
            assignees(first: 10) { nodes { login } }
            labels(first: 20) { nodes { name } }
            reactions { totalCount }
            comments(last: 5) {
              totalCount
              nodes {
                author { login }
                createdAt
                body
              }
            }
            timelineItems(itemTypes: [CROSS_REFERENCED_EVENT, CONNECTED_EVENT], last: 20) {
              nodes {
                __typename
                ... on CrossReferencedEvent {
                  isCrossRepository
                  source {
                    __typename
                    ... on PullRequest {
                      number
                      state
                      isDraft
                      title
                      headRefName
                      author { login }
                    }
                  }
                }
                ... on ConnectedEvent {
                  subject {
                    __typename
                    ... on PullRequest {
                      number
                      state
                      isDraft
                      title
                      headRefName
                      author { login }
                    }
                  }
                }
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
  return response?.data?.repository?.issues?.nodes ?? [];
}

function fetchOpenPrs(limit = OPEN_PR_LIMIT) {
  return runGhJson([
    "pr",
    "list",
    "--state",
    "open",
    "--limit",
    String(limit),
    "--json",
    "number,title,url,author,isDraft,headRefName,headRefOid,mergeStateStatus,updatedAt,labels,body",
  ]);
}

function fetchPrDetailForAttention(prNumber) {
  return runGhJson(["pr", "view", String(prNumber), "--json", "statusCheckRollup,comments"]);
}

function collectLinkedOpenPrs(issue, openPrsByIssueRef) {
  const linked = new Map();
  for (const item of issue.timelineItems?.nodes ?? []) {
    if (item?.__typename === "CrossReferencedEvent" && item.isCrossRepository) continue;
    const pr =
      item?.__typename === "CrossReferencedEvent"
        ? item.source
        : item?.__typename === "ConnectedEvent"
          ? item.subject
          : null;
    if (pr?.__typename === "PullRequest" && pr.state === "OPEN") {
      linked.set(pr.number, {
        number: pr.number,
        isDraft: Boolean(pr.isDraft),
        author: pr.author?.login ?? "unknown",
        headRefName: pr.headRefName ?? "",
      });
    }
  }
  for (const pr of openPrsByIssueRef.get(issue.number) ?? []) {
    if (!linked.has(pr.number)) {
      linked.set(pr.number, {
        number: pr.number,
        isDraft: Boolean(pr.isDraft),
        author: pr.author?.login ?? "unknown",
        headRefName: pr.headRefName ?? "",
      });
    }
  }
  return [...linked.values()];
}

function indexOpenPrsByIssueRef(openPrs) {
  const byIssue = new Map();
  const refPattern =
    /(?:closes|close|closed|fixes|fix|fixed|resolves|resolve|resolved|refs?|part\s+of|issue)[ \t:-]*#(\d+)\b/gi;
  const branchPattern = /(?:^|\/)issue-(\d+)(?:\b|[-_])/i;

  for (const pr of openPrs) {
    const refs = new Set();
    const text = `${pr.title ?? ""}\n${pr.body ?? ""}`;
    for (const match of text.matchAll(refPattern)) {
      refs.add(Number(match[1]));
    }
    const branchMatch = (pr.headRefName ?? "").match(branchPattern);
    if (branchMatch) {
      refs.add(Number(branchMatch[1]));
    }
    for (const issueNum of refs) {
      if (!byIssue.has(issueNum)) byIssue.set(issueNum, []);
      byIssue.get(issueNum).push(pr);
    }
  }
  return byIssue;
}

function findRecentExternalClaim(issue, nowMs, claimWindowDays) {
  const windowMs = claimWindowDays * MS_PER_DAY;
  for (const comment of issue.comments?.nodes ?? []) {
    const author = comment?.author?.login ?? "";
    if (!author || MAINTAINER_LOGINS.has(author)) continue;
    const createdMs = Date.parse(comment.createdAt ?? "");
    if (!Number.isFinite(createdMs) || nowMs - createdMs > windowMs) continue;
    if (EXTERNAL_CLAIM_PATTERN.test(comment.body ?? "")) {
      return { author, createdAt: comment.createdAt };
    }
  }
  return null;
}

function computePriorityScore(issue, labels, nowMs) {
  let priorityWeight = 25;
  for (const label of labels) {
    const weight = PRIORITY_WEIGHTS.get(label);
    if (weight !== undefined) {
      priorityWeight = Math.max(priorityWeight, weight);
    }
  }
  const reactions = issue.reactions?.totalCount ?? 0;
  const comments = issue.comments?.totalCount ?? 0;
  const ageDays = Math.max(
    0,
    Math.floor((nowMs - (Date.parse(issue.createdAt ?? "") || nowMs)) / MS_PER_DAY),
  );
  return priorityWeight + Math.min(reactions * 4 + comments * 2, 24) + Math.min(ageDays, 20) * 0.5;
}

function inspectOwnPrAttention(pr, trackedEntry) {
  const reasons = [];
  const labels = (pr.labels ?? []).map((l) => l.name);
  if (labels.includes("awaiting-author") || labels.includes("待修改")) {
    reasons.push("label:awaiting-author");
  }
  if (pr.mergeStateStatus === "DIRTY") {
    reasons.push("merge-conflict");
  }
  const failingChecks = (pr.statusCheckRollup ?? [])
    .filter((check) => {
      const conclusion = (check.conclusion ?? check.state ?? "").toUpperCase();
      return ["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED"].includes(conclusion);
    })
    .map((check) => check.name ?? check.context ?? "unknown");
  if (failingChecks.length > 0) {
    reasons.push(`ci-failed:${failingChecks.join(",")}`);
  }

  const lastCheckedMs = Date.parse(trackedEntry?.lastCheckedAt ?? "");
  const comments = pr.comments ?? [];
  const latestComment = comments[comments.length - 1] ?? null;
  if (latestComment) {
    const commentMs = Date.parse(latestComment.createdAt ?? "");
    const author = latestComment.author?.login ?? "";
    const isFreshComment =
      Number.isFinite(commentMs) && (!Number.isFinite(lastCheckedMs) || commentMs > lastCheckedMs);
    if (isFreshComment && (author === "coderabbitai" || MAINTAINER_LOGINS.has(author))) {
      reasons.push(`new-review-comment:${author}`);
    }
  }

  return reasons;
}

function handleList(args) {
  const state = loadState(args.statePath);
  const entries = Object.entries(state.issues).map(([num, entry]) => ({
    issue: Number(num),
    ...entry,
  }));
  console.log(
    JSON.stringify({ statePath: args.statePath, count: entries.length, issues: entries }, null, 2),
  );
}

function handleMarkIssue(args) {
  if (!args.status) {
    throw new Error("--mark-issue requires --status");
  }
  const state = loadState(args.statePath);
  const existing = state.issues[args.markIssue] ?? {};
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const entry = {
    ...existing,
    status: args.status,
    lastCheckedAt: nowIso,
    ...(args.pr !== null ? { prNumber: args.pr } : {}),
    ...(args.branch !== null ? { branch: args.branch } : {}),
    ...(args.worktree !== null ? { worktree: args.worktree } : {}),
    ...(args.thread !== null ? { threadId: args.thread } : {}),
    ...(args.scope !== null ? { approvedScope: args.scope } : {}),
    ...(args.nonGoals !== null ? { nonGoals: args.nonGoals } : {}),
    ...(args.note ? { note: args.note } : {}),
  };

  if (args.status === "deferred") {
    entry.deferUntil = new Date(nowMs + args.deferDays * MS_PER_DAY).toISOString();
  } else {
    delete entry.deferUntil;
  }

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
    `Issue #${args.markIssue} -> ${args.status}${entry.prNumber ? ` (PR #${entry.prNumber})` : ""}${args.note ? `: ${args.note}` : ""}`,
  );
  console.log(JSON.stringify({ ok: true, issue: args.markIssue, archived, state: entry }, null, 2));
}

function runPreflight(args) {
  const state = loadState(args.statePath);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const openPrs = fetchOpenPrs(OPEN_PR_LIMIT);
  const openIssues = fetchOpenIssuesWithTimeline(OPEN_ISSUE_LIMIT);
  const openIssueNumbers = new Set(openIssues.map((i) => i.number));
  const openPrsByNumber = new Map(openPrs.map((pr) => [pr.number, pr]));
  const openPrsByIssueRef = indexOpenPrsByIssueRef(openPrs);
  const includeSet = new Set(args.include);

  // Auto-archive tracked issues that are no longer open (and whose tracked PR is no longer open)
  let archivedIssueCount = 0;
  const issueListComplete = openIssues.length < OPEN_ISSUE_LIMIT;
  for (const [num, entry] of Object.entries(state.issues)) {
    const issueNum = Number(num);
    const prStillOpen = entry.prNumber ? openPrsByNumber.has(entry.prNumber) : false;
    const isTerminal = TERMINAL_ISSUE_STATUSES.has(entry.status);
    const issueClosed = issueListComplete && !openIssueNumbers.has(issueNum) && !prStillOpen;
    if (!isTerminal && !issueClosed) continue;
    appendArchiveRecord(args.statePath, {
      archivedAt: nowIso,
      kind: "issue",
      number: issueNum,
      archiveReason: isTerminal ? `status:${entry.status}` : "issue-closed",
      ...entry,
    });
    delete state.issues[num];
    archivedIssueCount += 1;
  }
  if (archivedIssueCount > 0) {
    saveState(args.statePath, state);
  }

  // 1. Check Feature Loop own open PRs needing attention (CI failure, conflict, review feedback)
  const trackedByPr = new Map();
  for (const [num, entry] of Object.entries(state.issues)) {
    if (entry.prNumber) {
      trackedByPr.set(entry.prNumber, { issueNumber: Number(num), ...entry });
    }
  }
  const ownPrsNeedingAttention = [];
  for (const pr of openPrs) {
    const author = pr.author?.login ?? "";
    if (!MAINTAINER_LOGINS.has(author)) continue;
    const tracked = trackedByPr.get(pr.number) ?? null;
    const isFeatureLoopBranch = /^feat\/issue-\d+/i.test(pr.headRefName ?? "");
    if (!tracked && !isFeatureLoopBranch) continue;
    const detail = fetchPrDetailForAttention(pr.number);
    const reasons = inspectOwnPrAttention({ ...pr, ...detail }, tracked);
    if (reasons.length > 0) {
      ownPrsNeedingAttention.push({
        prNumber: pr.number,
        title: pr.title,
        url: pr.url,
        branch: pr.headRefName,
        headSha: pr.headRefOid,
        isDraft: Boolean(pr.isDraft),
        mergeState: pr.mergeStateStatus,
        issueNumber: tracked?.issueNumber ?? null,
        threadId: tracked?.threadId ?? null,
        worktree: tracked?.worktree ?? null,
        approvedScope: tracked?.approvedScope ?? null,
        nonGoals: tracked?.nonGoals ?? null,
        reasons,
      });
    }
  }

  // 2. Active tracked issues
  const inProgressIssues = [];
  for (const [num, entry] of Object.entries(state.issues)) {
    if (!ACTIVE_TRACKED_STATUSES.has(entry.status)) continue;
    const pr = entry.prNumber ? (openPrsByNumber.get(entry.prNumber) ?? null) : null;
    inProgressIssues.push({
      number: Number(num),
      status: entry.status,
      prNumber: entry.prNumber ?? null,
      prStillOpen: Boolean(pr),
      branch: entry.branch ?? null,
      worktree: entry.worktree ?? null,
      threadId: entry.threadId ?? null,
      approvedScope: entry.approvedScope ?? null,
      nonGoals: entry.nonGoals ?? null,
      lastCheckedAt: entry.lastCheckedAt ?? null,
      note: entry.note ?? "",
    });
  }

  // 3. Eligible candidate feature issues
  const candidates = [];
  const skippedIssues = [];

  for (const issue of openIssues) {
    const labels = (issue.labels?.nodes ?? []).map((l) => l.name);
    const forced = includeSet.has(issue.number);
    const hasEligibleLabel = labels.some((l) => ELIGIBLE_LABELS.has(l));
    if (!forced && !hasEligibleLabel) continue;

    if (SKIP_ISSUE_NUMBERS.has(issue.number)) {
      skippedIssues.push({ number: issue.number, title: issue.title, reason: "ignored-issue" });
      continue;
    }

    const excludedLabel = labels.find((l) => EXCLUDED_ISSUE_LABELS.has(l));
    if (!forced && excludedLabel) {
      skippedIssues.push({
        number: issue.number,
        title: issue.title,
        reason: `label:${excludedLabel}`,
      });
      continue;
    }

    const tracked = state.issues[String(issue.number)];
    if (!forced && tracked) {
      if (ACTIVE_TRACKED_STATUSES.has(tracked.status) || tracked.status === "rejected") {
        skippedIssues.push({
          number: issue.number,
          title: issue.title,
          reason: `tracked:${tracked.status}`,
        });
        continue;
      }
      if (tracked.status === "deferred") {
        const deferUntilMs = Date.parse(tracked.deferUntil ?? "");
        if (Number.isFinite(deferUntilMs) && nowMs < deferUntilMs) {
          skippedIssues.push({
            number: issue.number,
            title: issue.title,
            reason: `deferred-until:${tracked.deferUntil.slice(0, 10)}`,
          });
          continue;
        }
      }
    }

    const linkedOpenPrs = collectLinkedOpenPrs(issue, openPrsByIssueRef);
    if (linkedOpenPrs.length > 0) {
      skippedIssues.push({
        number: issue.number,
        title: issue.title,
        reason: `linked-open-pr:${linkedOpenPrs.map((p) => `#${p.number}${p.isDraft ? "(draft)" : ""}`).join(",")}`,
      });
      continue;
    }

    const externalAssignees = (issue.assignees?.nodes ?? [])
      .map((a) => a.login)
      .filter((login) => login && !MAINTAINER_LOGINS.has(login));
    if (externalAssignees.length > 0) {
      skippedIssues.push({
        number: issue.number,
        title: issue.title,
        reason: `assigned:${externalAssignees.join(",")}`,
      });
      continue;
    }

    const recentClaim = findRecentExternalClaim(issue, nowMs, args.claimWindowDays);
    if (!forced && recentClaim) {
      skippedIssues.push({
        number: issue.number,
        title: issue.title,
        reason: `recent-claim:${recentClaim.author}`,
      });
      continue;
    }

    candidates.push({
      number: issue.number,
      title: issue.title,
      url: issue.url,
      author: issue.author?.login ?? "unknown",
      createdAt: issue.createdAt,
      updatedAt: issue.updatedAt,
      labels,
      reactions: issue.reactions?.totalCount ?? 0,
      comments: issue.comments?.totalCount ?? 0,
      priorityScore: computePriorityScore(issue, labels, nowMs),
      forced,
      previousStatus: tracked?.status ?? null,
    });
  }

  candidates.sort((a, b) => {
    if (a.forced !== b.forced) return a.forced ? -1 : 1;
    if (b.priorityScore !== a.priorityScore) return b.priorityScore - a.priorityScore;
    return Date.parse(a.createdAt ?? "") - Date.parse(b.createdAt ?? "");
  });

  const limitedCandidates = args.limit > 0 ? candidates.slice(0, args.limit) : candidates;
  const hasWork = ownPrsNeedingAttention.length > 0 || limitedCandidates.length > 0;

  const output = {
    checkedAt: nowIso,
    hasWork,
    summary: {
      ownPrsNeedingAttentionCount: ownPrsNeedingAttention.length,
      inProgressCount: inProgressIssues.length,
      totalCandidateCount: candidates.length,
      returnedCandidateCount: limitedCandidates.length,
      skippedCount: skippedIssues.length,
      archivedIssueCount,
    },
    ownPrsNeedingAttention,
    inProgressIssues,
    candidates: limitedCandidates,
    skippedIssues,
  };

  console.log(JSON.stringify(output, null, 2));
  if (args.exitCode && !hasWork) {
    process.exit(2);
  }
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.list) {
    handleList(args);
  } else if (args.markIssue) {
    handleMarkIssue(args);
  } else {
    runPreflight(args);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
