import {
  LiveHarnessCommandCatalog,
  type HarnessCommandInvocation,
  type HarnessResult,
} from "@codexhost/harness-adapter";
import {
  harnessCommandCatalogSchema,
  type HarnessCommandCatalog,
} from "@codexhost/shared-contracts";

export const OPENCODE_COMPACT_COMMAND_ID = "opencode.compact";
export const OPENCODE_LIVE_COMMAND_ID_PREFIX = "opencode.slash.";
export const OPENCODE_COMMAND_DISCOVERY_TIMEOUT_MS = 5_000;

export const OPENCODE_STATIC_COMMAND_CATALOG: HarnessCommandCatalog =
  harnessCommandCatalogSchema.parse({
    source: "static",
    commands: [
      {
        id: OPENCODE_COMPACT_COMMAND_ID,
        invocation: "/compact",
        localizations: { "zh-CN": { label: "压缩上下文", description: "压缩当前对话上下文" } },
        label: "Compact context",
        description: "Compact the current OpenCode Session context",
        argumentMode: "none",
      },
    ],
  });

export interface OpenCodeLiveCommandEntry {
  readonly name: string;
  readonly description?: string;
  readonly source?: string;
}

function normalizeCommandName(raw: string): string {
  return raw.trim().replace(/^\/+/u, "");
}

/**
 * Session-scoped live command catalog for OpenCode v1 and v2.
 *
 * Wraps {@link LiveHarnessCommandCatalog} so built-in `/compact` stays intact,
 * common excluded commands are dropped, native skills are excluded from the
 * slash menu, and successful live fetches explicitly carry `source: "live"`.
 */
export class OpenCodeLiveCommandCatalog {
  readonly staticCatalog: HarnessCommandCatalog = OPENCODE_STATIC_COMMAND_CATALOG;
  readonly #live = new LiveHarnessCommandCatalog({
    idPrefix: OPENCODE_LIVE_COMMAND_ID_PREFIX,
    builtIns: OPENCODE_STATIC_COMMAND_CATALOG,
  });
  #catalog: HarnessCommandCatalog = OPENCODE_STATIC_COMMAND_CATALOG;
  #liveLoaded = false;
  #refreshInFlight: Promise<HarnessCommandCatalog> | null = null;

  get catalog(): HarnessCommandCatalog {
    return this.#catalog;
  }

  get isLive(): boolean {
    return this.#liveLoaded;
  }

  update(
    live: readonly OpenCodeLiveCommandEntry[] | null,
    excludedSkillNames?: Iterable<string>,
  ): HarnessCommandCatalog {
    if (live === null) {
      this.#liveLoaded = false;
      this.#live.update(null);
      this.#catalog = OPENCODE_STATIC_COMMAND_CATALOG;
      return this.#catalog;
    }

    const skills = new Set<string>();
    if (excludedSkillNames) {
      for (const raw of excludedSkillNames) {
        const normalized = normalizeCommandName(raw);
        if (normalized) skills.add(normalized);
      }
    }

    const filtered: Array<{ name: string; description?: string }> = [];
    for (const entry of live) {
      if (entry.source === "skill") continue;
      if (typeof entry.name !== "string") continue;
      const name = normalizeCommandName(entry.name);
      if (!name || /\s/u.test(name)) continue;
      if (entry.source === undefined && skills.has(name)) continue;
      filtered.push({
        name,
        ...(typeof entry.description === "string" && entry.description.trim()
          ? { description: entry.description }
          : {}),
      });
    }

    const merged = this.#live.update(filtered);
    this.#liveLoaded = true;
    this.#catalog = harnessCommandCatalogSchema.parse({
      ...merged,
      source: "live",
    });
    return this.#catalog;
  }

  resolveCommand(commandId: string): { name: string } | null {
    if (!commandId.startsWith(OPENCODE_LIVE_COMMAND_ID_PREFIX)) return null;
    const descriptor = this.#catalog.commands.find(({ id }) => id === commandId);
    if (!descriptor) return null;
    return { name: descriptor.invocation.slice(1) };
  }

  refresh(
    fetchers: {
      listCommands: () => Promise<readonly OpenCodeLiveCommandEntry[]>;
      listSkills?: () => Promise<readonly { readonly name: string }[]>;
    },
    timeoutMs = OPENCODE_COMMAND_DISCOVERY_TIMEOUT_MS,
  ): Promise<HarnessCommandCatalog> {
    return (this.#refreshInFlight ??= refreshOpenCodeCommandCatalog(
      this,
      fetchers,
      timeoutMs,
    ).finally(() => {
      this.#refreshInFlight = null;
    }));
  }
}

export function parseLiveCommandArguments(
  args: HarnessCommandInvocation["arguments"],
): HarnessResult<string> {
  if (!args || Object.keys(args).length === 0) {
    return { ok: true, value: "" };
  }
  const invalidKey = Object.keys(args).some((key) => key !== "text");
  if (invalidKey || (args.text !== undefined && typeof args.text !== "string")) {
    return {
      ok: false,
      error: {
        code: "invalidRequest",
        message: "OpenCode command arguments must be text",
        retryable: false,
      },
    };
  }
  return { ok: true, value: typeof args.text === "string" ? args.text.trim() : "" };
}

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("OpenCode command discovery timed out")),
        timeoutMs,
      );
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export async function refreshOpenCodeCommandCatalog(
  catalog: OpenCodeLiveCommandCatalog,
  fetchers: {
    listCommands: () => Promise<readonly OpenCodeLiveCommandEntry[]>;
    listSkills?: () => Promise<readonly { readonly name: string }[]>;
  },
  timeoutMs = OPENCODE_COMMAND_DISCOVERY_TIMEOUT_MS,
): Promise<HarnessCommandCatalog> {
  const boundedTimeoutMs = Math.max(1, Math.min(timeoutMs, OPENCODE_COMMAND_DISCOVERY_TIMEOUT_MS));
  const commandsPromise = raceWithTimeout(fetchers.listCommands(), boundedTimeoutMs);
  const skillsPromise = fetchers.listSkills
    ? raceWithTimeout(fetchers.listSkills(), boundedTimeoutMs).catch(() => [])
    : Promise.resolve([]);

  try {
    const [commands, skills] = await Promise.all([commandsPromise, skillsPromise]);
    return catalog.update(
      commands,
      skills.map(({ name }) => name),
    );
  } catch {
    return catalog.update(null);
  }
}
