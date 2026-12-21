/** Pure comparison & unified line-diff helpers for curated Role catalog updates. */
import { materializedCatalogAvatar } from "@codexhost/shared-contracts/roles";
import type { AgentRole, RoleCatalogEntry } from "@codexhost/shared-contracts";

export type RoleCatalogInstallState = "new" | "installed" | "update";

export type RoleDiffRow =
  | {
      readonly type: "context" | "added" | "removed";
      readonly oldLine?: number;
      readonly newLine?: number;
      readonly text: string;
    }
  | {
      readonly type: "collapsed";
      readonly count: number;
    };

export interface RoleCatalogComparison {
  readonly status: RoleCatalogInstallState;
  readonly hasChanges: boolean;
  readonly nameChanged: boolean;
  readonly descriptionChanged: boolean;
  readonly avatarChanged: boolean;
  readonly accentColorChanged: boolean;
  readonly instructionsChanged: boolean;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly rows: readonly RoleDiffRow[];
}

const CONTEXT_LINES = 2;
const MAX_LCS_CELLS = 250_000;

function splitLines(text: string): string[] {
  const normalized = text.replace(/\r\n/gu, "\n").trimEnd();
  return normalized.length === 0 ? [] : normalized.split("\n");
}

function rawLineDiff(
  before: readonly string[],
  after: readonly string[],
): Array<Extract<RoleDiffRow, { type: "context" | "added" | "removed" }>> {
  let prefix = 0;
  const maxPrefix = Math.min(before.length, after.length);
  while (prefix < maxPrefix && before[prefix] === after[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  const maxSuffix = Math.min(before.length - prefix, after.length - prefix);
  while (
    suffix < maxSuffix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const out: Array<Extract<RoleDiffRow, { type: "context" | "added" | "removed" }>> = [];
  for (let i = 0; i < prefix; i += 1) {
    out.push({ type: "context", oldLine: i + 1, newLine: i + 1, text: before[i] ?? "" });
  }

  const midBefore = before.slice(prefix, before.length - suffix);
  const midAfter = after.slice(prefix, after.length - suffix);
  const m = midBefore.length;
  const n = midAfter.length;

  if (m === 0 && n === 0) {
    // identical
  } else if (m === 0) {
    for (let j = 0; j < n; j += 1) {
      out.push({ type: "added", newLine: prefix + j + 1, text: midAfter[j] ?? "" });
    }
  } else if (n === 0) {
    for (let i = 0; i < m; i += 1) {
      out.push({ type: "removed", oldLine: prefix + i + 1, text: midBefore[i] ?? "" });
    }
  } else if (m * n > MAX_LCS_CELLS) {
    for (let i = 0; i < m; i += 1) {
      out.push({ type: "removed", oldLine: prefix + i + 1, text: midBefore[i] ?? "" });
    }
    for (let j = 0; j < n; j += 1) {
      out.push({ type: "added", newLine: prefix + j + 1, text: midAfter[j] ?? "" });
    }
  } else {
    const stride = n + 1;
    const dp = new Uint32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i -= 1) {
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midBefore[i] === midAfter[j]) {
          dp[row + j] = (dp[nextRow + j + 1] ?? 0) + 1;
        } else {
          const down = dp[nextRow + j] ?? 0;
          const right = dp[row + j + 1] ?? 0;
          dp[row + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midBefore[i] === midAfter[j]) {
        out.push({
          type: "context",
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
          text: midBefore[i] ?? "",
        });
        i += 1;
        j += 1;
      } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + j + 1] ?? 0)) {
        out.push({ type: "removed", oldLine: prefix + i + 1, text: midBefore[i] ?? "" });
        i += 1;
      } else {
        out.push({ type: "added", newLine: prefix + j + 1, text: midAfter[j] ?? "" });
        j += 1;
      }
    }
    while (i < m) {
      out.push({ type: "removed", oldLine: prefix + i + 1, text: midBefore[i] ?? "" });
      i += 1;
    }
    while (j < n) {
      out.push({ type: "added", newLine: prefix + j + 1, text: midAfter[j] ?? "" });
      j += 1;
    }
  }

  for (let k = 0; k < suffix; k += 1) {
    const oldIdx = before.length - suffix + k;
    const newIdx = after.length - suffix + k;
    out.push({
      type: "context",
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
      text: before[oldIdx] ?? "",
    });
  }

  return out;
}

export function diffRoleInstructions(
  beforeText: string,
  afterText: string,
): {
  readonly addedLines: number;
  readonly removedLines: number;
  readonly rows: readonly RoleDiffRow[];
} {
  const before = splitLines(beforeText);
  const after = splitLines(afterText);
  const raw = rawLineDiff(before, after);

  let addedLines = 0;
  let removedLines = 0;
  const keep = new Uint8Array(raw.length);

  for (let idx = 0; idx < raw.length; idx += 1) {
    const row = raw[idx];
    if (row === undefined || row.type === "context") continue;
    if (row.type === "added") addedLines += 1;
    if (row.type === "removed") removedLines += 1;
    const from = Math.max(0, idx - CONTEXT_LINES);
    const to = Math.min(raw.length - 1, idx + CONTEXT_LINES);
    for (let k = from; k <= to; k += 1) {
      keep[k] = 1;
    }
  }

  if (addedLines === 0 && removedLines === 0) {
    return { addedLines: 0, removedLines: 0, rows: [] };
  }

  const rows: RoleDiffRow[] = [];
  let hidden = 0;
  for (let idx = 0; idx < raw.length; idx += 1) {
    const row = raw[idx];
    if (row === undefined) continue;
    if (keep[idx] === 1) {
      if (hidden > 0) {
        rows.push({ type: "collapsed", count: hidden });
        hidden = 0;
      }
      rows.push(row);
    } else {
      hidden += 1;
    }
  }
  if (hidden > 0) {
    rows.push({ type: "collapsed", count: hidden });
  }

  return { addedLines, removedLines, rows };
}

export function compareCatalogRole(
  entry: RoleCatalogEntry,
  existingRole: AgentRole | undefined,
  localizedName: string,
  localizedDescription: string,
): RoleCatalogComparison {
  if (existingRole === undefined) {
    return {
      status: "new",
      hasChanges: false,
      nameChanged: false,
      descriptionChanged: false,
      avatarChanged: false,
      accentColorChanged: false,
      instructionsChanged: false,
      addedLines: 0,
      removedLines: 0,
      rows: [],
    };
  }

  const nameChanged = existingRole.name.trim() !== localizedName.trim();
  const descriptionChanged = existingRole.description.trim() !== localizedDescription.trim();
  const expectedAvatar = entry.avatar.startsWith("catalog:")
    ? materializedCatalogAvatar(entry.avatar)
    : entry.avatar;
  const avatarChanged = existingRole.avatar !== expectedAvatar;
  const accentColorChanged = existingRole.accentColor !== entry.accentColor;
  const instructionsChanged =
    existingRole.instructions.replace(/\r\n/gu, "\n").trim() !==
    entry.instructions.replace(/\r\n/gu, "\n").trim();

  const hasChanges =
    nameChanged || descriptionChanged || avatarChanged || accentColorChanged || instructionsChanged;

  const entryTime = Date.parse(entry.updatedAt);
  const localTime = Date.parse(existingRole.updatedAt);
  const catalogIsNewer =
    Number.isFinite(entryTime) && Number.isFinite(localTime) && entryTime > localTime;

  const diff = instructionsChanged
    ? diffRoleInstructions(existingRole.instructions, entry.instructions)
    : { addedLines: 0, removedLines: 0, rows: [] };

  return {
    status: hasChanges && catalogIsNewer ? "update" : "installed",
    hasChanges,
    nameChanged,
    descriptionChanged,
    avatarChanged,
    accentColorChanged,
    instructionsChanged,
    addedLines: diff.addedLines,
    removedLines: diff.removedLines,
    rows: diff.rows,
  };
}
