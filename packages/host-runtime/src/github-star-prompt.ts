import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  GitHubStarPromptActionParams,
  GitHubStarPromptState,
  GitHubStarState,
} from "@codexhost/shared-contracts";
import { githubStar } from "./github-star.js";

export const GITHUB_STAR_PROMPT_FILE = "github-star-prompt-v1.json";
export const GITHUB_STAR_FIRST_SHOW_TURNS = 3;
export const GITHUB_STAR_MAX_DISMISSALS = 3;

const DAY_MS = 24 * 60 * 60 * 1000;
const REAPPEAR_STAGES: readonly { readonly pauseMs: number; readonly extraTurns: number }[] = [
  // After 1st dismissal: wait 3 days and 10 more completed turns.
  { pauseMs: 3 * DAY_MS, extraTurns: 10 },
  // After 2nd dismissal: wait 14 days and 20 more completed turns.
  { pauseMs: 14 * DAY_MS, extraTurns: 20 },
];
const MAX_TURNS = 1_000_000;

export interface GitHubStarPromptRecord {
  version: 1;
  /** Number of normal completed user turns observed on this host. */
  turns: number;
  /** True once starred locally or confirmed starred via `gh`. */
  starred: boolean;
  /** True once the user opened the GitHub repository page from a Star prompt. */
  opened: boolean;
  /** How many times the user dismissed the sidebar card (retires at GITHUB_STAR_MAX_DISMISSALS). */
  dismissals: number;
  /** Timestamp (ms) of the most recent dismissal. */
  dismissedAt: number | null;
  /** Completed turn count recorded at the most recent dismissal. */
  turnsAtDismissal: number;
  /** Set once the current stage threshold is met; cleared upon starring, opening, or dismissing. */
  cardDue: boolean;
}

function emptyRecord(): GitHubStarPromptRecord {
  return {
    version: 1,
    turns: 0,
    starred: false,
    opened: false,
    dismissedAt: null,
    dismissals: 0,
    turnsAtDismissal: 0,
    cardDue: false,
  };
}

function clampCount(value: unknown, max: number = MAX_TURNS): number {
  return Number.isSafeInteger(value) && (value as number) > 0 ? Math.min(value as number, max) : 0;
}

export function parseGitHubStarPromptRecord(raw: unknown): GitHubStarPromptRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyRecord();
  const data = raw as Record<string, unknown>;
  const dismissedAt =
    typeof data.dismissedAt === "number" && Number.isFinite(data.dismissedAt)
      ? data.dismissedAt
      : null;
  const legacyDismissals = data.dismissed === true ? 1 : 0;
  const dismissals = Math.max(
    clampCount(data.dismissals, GITHUB_STAR_MAX_DISMISSALS),
    legacyDismissals,
  );
  return {
    version: 1,
    turns: clampCount(data.turns),
    starred: data.starred === true,
    opened: data.opened === true,
    dismissals: Math.min(dismissals, GITHUB_STAR_MAX_DISMISSALS),
    dismissedAt,
    turnsAtDismissal: clampCount(data.turnsAtDismissal),
    cardDue: data.cardDue === true,
  };
}

function isEnded(record: GitHubStarPromptRecord): boolean {
  return record.starred || record.opened || record.dismissals >= GITHUB_STAR_MAX_DISMISSALS;
}

function isDueNow(record: GitHubStarPromptRecord, nowMs: number): boolean {
  if (isEnded(record)) return false;
  if (record.dismissals === 0) {
    return record.turns >= GITHUB_STAR_FIRST_SHOW_TURNS;
  }
  const stage = REAPPEAR_STAGES[record.dismissals - 1];
  if (!stage || record.dismissedAt === null) return false;
  return (
    nowMs - record.dismissedAt >= stage.pauseMs &&
    record.turns - record.turnsAtDismissal >= stage.extraTurns
  );
}

async function readPromptRecord(dataDir: string): Promise<GitHubStarPromptRecord> {
  try {
    const raw = await readFile(join(dataDir, GITHUB_STAR_PROMPT_FILE), "utf8");
    return parseGitHubStarPromptRecord(JSON.parse(raw));
  } catch {
    return emptyRecord();
  }
}

async function writePromptRecord(dataDir: string, record: GitHubStarPromptRecord): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  const target = join(dataDir, GITHUB_STAR_PROMPT_FILE);
  const temp = `${target}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  try {
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Tracks local usage thresholds and staged cooldowns for the sidebar GitHub Star card.
 * Stored strictly on disk in the local CodexHost data directory; never transmitted remotely.
 */
export class GitHubStarPromptStore {
  #queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly probe: () => Promise<GitHubStarState> = () => githubStar.status(),
    private readonly now: () => number = () => Date.now(),
  ) {}

  #serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(task, task);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  async state(dataDir: string): Promise<GitHubStarPromptState> {
    const [gh, record] = await Promise.all([
      this.probe(),
      this.#serialize(() => readPromptRecord(dataDir)),
    ]);
    if (gh.starred && !record.starred) {
      await this.markStarred(dataDir).catch(() => undefined);
      return { ghAvailable: gh.ghAvailable, starred: true, showCard: false };
    }
    const starred = gh.starred || record.starred;
    const effective = starred ? { ...record, starred: true } : record;
    return {
      ghAvailable: gh.ghAvailable,
      starred,
      showCard: !isEnded(effective) && (effective.cardDue || isDueNow(effective, this.now())),
    };
  }

  recordCompletedTurn(dataDir: string): Promise<void> {
    return this.#serialize(async () => {
      const current = await readPromptRecord(dataDir);
      if (isEnded(current)) return;
      const nowMs = this.now();
      const turns = Math.min(current.turns + 1, MAX_TURNS);
      const next: GitHubStarPromptRecord = {
        ...current,
        turns,
      };
      if (!next.cardDue && isDueNow(next, nowMs)) {
        next.cardDue = true;
      }
      await writePromptRecord(dataDir, next);
    });
  }

  markStarred(dataDir: string): Promise<void> {
    return this.#serialize(async () => {
      const current = await readPromptRecord(dataDir);
      if (current.starred && !current.cardDue) return;
      await writePromptRecord(dataDir, { ...current, starred: true, cardDue: false });
    });
  }

  applyAction(
    dataDir: string,
    action: GitHubStarPromptActionParams["action"],
  ): Promise<GitHubStarPromptState> {
    if (action === "shown") {
      return this.state(dataDir);
    }
    return this.#serialize(async () => {
      const current = await readPromptRecord(dataDir);
      const next: GitHubStarPromptRecord =
        action === "dismiss"
          ? {
              ...current,
              dismissals: Math.min(current.dismissals + 1, GITHUB_STAR_MAX_DISMISSALS),
              dismissedAt: this.now(),
              turnsAtDismissal: current.turns,
              cardDue: false,
            }
          : action === "starred"
            ? { ...current, starred: true, cardDue: false }
            : { ...current, opened: true, cardDue: false };
      await writePromptRecord(dataDir, next);
      const gh = await this.probe();
      return {
        ghAvailable: gh.ghAvailable,
        starred: gh.starred || next.starred,
        showCard: false,
      };
    });
  }
}

export const githubStarPrompt = new GitHubStarPromptStore();
