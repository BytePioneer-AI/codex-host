/**
 * Locate a folder dropped onto the Web composer on this Host. The page only
 * knows the folder's name and first-level entry names; this module finds the
 * local folder they describe and answers its absolute path. It reads one
 * directory level per candidate and never walks a dropped folder's contents.
 */
import { execFile } from "node:child_process";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  DROPPED_FOLDER_MAX_CANDIDATES,
  DROPPED_FOLDER_RESOLVE_METHOD,
  droppedFolderResolveParamsSchema,
  type DroppedFolderResolveParams,
  type DroppedFolderResolveResult,
} from "@codexhost/shared-contracts";
import { isRemoteWorkspaceScopeId } from "./remote-peer-workspace-files.ts";
import { RpcError, type RpcRegistry } from "./transport.ts";

/** Most index hits verified per request; common names beyond this become ambiguous. */
const MAX_VERIFIED = 64;
const INDEX_TIMEOUT_MS = 2_500;
const SCAN_BUDGET_MS = 2_000;
const SCAN_MAX_DEPTH = 5;
const MTIME_TOLERANCE_MS = 2_000;
/** Home subtrees the fallback scan skips; synced cloud folders under Library stay reachable via the index. */
const SCAN_SKIP = new Set(["node_modules", "Library", "AppData", "$RECYCLE.BIN"]);

type Folder = Omit<DroppedFolderResolveParams, "sessionId"> & { workspace?: string | undefined };

export interface DroppedFolderSearch {
  /** Absolute folder paths named `name` from a platform index, or undefined when none is available. */
  index(name: string, signal: AbortSignal): Promise<readonly string[] | undefined>;
  home(): string;
}

interface Match {
  readonly path: string;
  readonly exact: boolean;
  readonly mtimeMatch: boolean;
  readonly mtimeMs: number;
}

const nfc = (value: string): string => value.normalize("NFC");

/**
 * Resolve one dropped folder description to a local path.
 * @param folder - the page's description plus the session workspace, searched first.
 * @param signal - request lifetime.
 * @param search - index and home-directory seams (tests replace them).
 */
export async function resolveDroppedFolder(
  folder: Folder,
  signal: AbortSignal,
  search: DroppedFolderSearch = platformSearch,
): Promise<DroppedFolderResolveResult> {
  const children = folder.children.map(nfc);
  const want = { ...folder, name: nfc(folder.name), children };
  const seen = new Set<string>();
  const matches: Match[] = [];
  let verified = 0;
  // Set when a same-named candidate went unchecked, so a lone match is not proven unique.
  let truncated = false;
  const consider = async (candidates: Iterable<string>): Promise<void> => {
    for (const candidate of candidates) {
      signal.throwIfAborted();
      if (nfc(basename(candidate)) !== want.name) continue;
      if (verified >= MAX_VERIFIED) {
        truncated = true;
        return;
      }
      let real: string;
      try {
        real = await realpath(candidate);
      } catch {
        continue;
      }
      if (seen.has(real)) continue;
      seen.add(real);
      verified += 1;
      const match = await verify(candidate, want);
      if (match) matches.push(match);
    }
  };

  await consider(nearby(want, search.home()));
  const indexed = await search.index(want.name, signal);
  if (indexed) await consider(indexed);
  // Without an index, nearby hits alone cannot show that no other same-named folder exists.
  if ((indexed === undefined || matches.length === 0) && !truncated)
    await consider(await scanHome(want.name, search.home(), signal));
  return decide(matches, truncated);
}

/** `<root>/<name>` for the workspace, its ancestors, and the usual user folders. */
function nearby(folder: Folder, home: string): string[] {
  const roots: string[] = [];
  if (folder.workspace) {
    for (let dir = folder.workspace; ; dir = dirname(dir)) {
      roots.push(dir);
      if (dirname(dir) === dir) break;
    }
  }
  roots.push(home, join(home, "Desktop"), join(home, "Documents"), join(home, "Downloads"));
  const paths = roots.map((root) => join(root, folder.name));
  if (folder.workspace && nfc(basename(folder.workspace)) === folder.name)
    paths.unshift(folder.workspace);
  return paths;
}

/** Accept a folder only when every name the page saw exists in it; an empty description matches only empty folders. */
async function verify(path: string, folder: Folder): Promise<Match | undefined> {
  try {
    const info = await stat(path);
    if (!info.isDirectory()) return undefined;
    const entries = (await readdir(path)).map(nfc);
    const present = new Set(entries);
    if (!folder.children.every((child) => present.has(child))) return undefined;
    if (folder.children.length === 0 && entries.length > 0) return undefined;
    return {
      path,
      exact: folder.complete && entries.length === folder.children.length,
      mtimeMatch:
        folder.lastModified !== undefined &&
        Math.abs(info.mtimeMs - folder.lastModified) < MTIME_TOLERANCE_MS,
      mtimeMs: info.mtimeMs,
    };
  } catch {
    return undefined;
  }
}

/**
 * Pick a folder only when it is the sole match or strictly better than the
 * runner-up, and every same-named candidate was checked.
 */
export function decide(matches: readonly Match[], truncated = false): DroppedFolderResolveResult {
  const ranked = [...matches].sort(
    (a, b) =>
      Number(b.exact) - Number(a.exact) ||
      Number(b.mtimeMatch) - Number(a.mtimeMatch) ||
      b.mtimeMs - a.mtimeMs,
  );
  const [best, second] = ranked;
  if (!best) return { status: "not-found" };
  if (truncated)
    return {
      status: "ambiguous",
      candidates: ranked.slice(0, DROPPED_FOLDER_MAX_CANDIDATES).map((match) => match.path),
    };
  if (
    !second ||
    (best.exact && !second.exact) ||
    (best.exact === second.exact && best.mtimeMatch && !second.mtimeMatch)
  )
    return { status: "resolved", path: best.path };
  return {
    status: "ambiguous",
    candidates: ranked.slice(0, DROPPED_FOLDER_MAX_CANDIDATES).map((match) => match.path),
  };
}

/** Bounded breadth-first walk of the home folder for Hosts without a name index. */
async function scanHome(name: string, home: string, signal: AbortSignal): Promise<string[]> {
  const deadline = Date.now() + SCAN_BUDGET_MS;
  const found: string[] = [];
  let level = [home];
  for (let depth = 0; depth < SCAN_MAX_DEPTH && level.length > 0; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      if (signal.aborted || Date.now() > deadline || found.length >= MAX_VERIFIED) return found;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const linked = entry.isSymbolicLink();
        if (!entry.isDirectory() && !linked) continue;
        const path = join(dir, entry.name);
        if (nfc(entry.name) === name) found.push(path);
        // Links are matched but not followed, so the walk cannot cycle.
        if (linked || entry.name.startsWith(".") || SCAN_SKIP.has(entry.name)) continue;
        next.push(path);
      }
    }
    level = next;
  }
  return found;
}

const platformSearch: DroppedFolderSearch = {
  home: homedir,
  index: (name, signal) => {
    if (process.platform !== "darwin") return Promise.resolve(undefined);
    const literal = name.replace(/[\\"*?]/gu, (char) => `\\${char}`);
    const query = `kMDItemFSName == "${literal}" && kMDItemContentType == "public.folder"`;
    return new Promise((resolve) => {
      execFile(
        "/usr/bin/mdfind",
        ["-0", query],
        { timeout: INDEX_TIMEOUT_MS, maxBuffer: 1024 * 1024, signal },
        (_error, stdout) => {
          // A timeout or truncated buffer still yields usable leading paths.
          const text = typeof stdout === "string" ? stdout : "";
          resolve(text.split("\0").filter((path) => path !== ""));
        },
      );
    });
  },
};

/**
 * Register the resolve RPC.
 * @param workspace - server-owned local workspace of a session or draft, if any.
 */
export function registerDroppedFolders(
  rpc: RpcRegistry,
  workspace: (sessionId: string) => string | undefined,
): void {
  rpc.register(DROPPED_FOLDER_RESOLVE_METHOD, async (args, context) => {
    const parsed = droppedFolderResolveParamsSchema.safeParse(args.request);
    if (!parsed.success)
      throw new RpcError("gateway/bad-request", "A dropped folder description is required.");
    const { sessionId, ...folder } = parsed.data;
    // A folder dropped from another machine's browser cannot be found on this Host.
    if (context.relay || (context.auth !== undefined && !context.auth.local))
      return { status: "unsupported" } satisfies DroppedFolderResolveResult;
    if (isRemoteWorkspaceScopeId(sessionId))
      return { status: "unsupported" } satisfies DroppedFolderResolveResult;
    return resolveDroppedFolder(
      { ...folder, workspace: workspace(sessionId) },
      context.signal ?? new AbortController().signal,
    );
  });
}
