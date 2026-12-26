import type { StoredThreadRecordV1 } from "@codexhost/mapping-store";
import type {
  GroupMember,
  GroupMessage,
  GroupRoom,
  HostThreadId,
} from "@codexhost/shared-contracts";

import type { HostRequestOrigin } from "./desktop-rpc.js";
import { withInjectedText, type InjectedTurnText } from "./external-thread-side-chat.js";
import {
  packGroupContextWithImages,
  type PackGroupContextOptions,
} from "./group-context-packer.js";
import { sidebarBrowserSkillPath } from "./sidebar-browser-skill.js";
import {
  UI_CARDS_PROMPT_OPEN,
  formatUiCardsFirstTurnPrompt,
  shouldInjectFirstTurnUiCardsPrompt,
} from "./ui-cards-prompt.js";

export interface SidebarBrowserPromptGateContext {
  readonly origin: HostRequestOrigin | "delegation" | "group" | "schedule";
  readonly isDelegatedChild?: boolean | undefined;
  readonly parentThreadId?: string | undefined;
  readonly isSubagent?: boolean | undefined;
  readonly isEphemeral?: boolean | undefined;
  readonly isSideChat?: boolean | undefined;
  readonly isRemoteMember?: boolean | undefined;
  readonly allowGroupPrompt?: boolean | undefined;
}

/**
 * Single-paragraph light prompt following the standard skill-discovery paradigm:
 * 1) Host context (CodexHost-managed session with shared sidebar browser),
 * 2) Natural intent description,
 * 3) Explicit exclusions,
 * 4) Unique read-first host-private Skill path in native OS syntax.
 */
export const SIDEBAR_BROWSER_PROMPT_OPEN = "<codexhost_browser>";
export const SIDEBAR_BROWSER_PROMPT_CLOSE = "</codexhost_browser>";

export function formatSidebarBrowserPrompt(
  input: {
    dataDirectory?: string | undefined;
    environment?: NodeJS.ProcessEnv | undefined;
    platform?: NodeJS.Platform | undefined;
  } = {},
): string {
  const skillPath = sidebarBrowserSkillPath(input);
  return (
    `${SIDEBAR_BROWSER_PROMPT_OPEN}` +
    "This CodexHost-managed session includes a built-in sidebar browser shared live with the user. " +
    "When a task calls for opening or debugging a local web app, interacting with rendered pages, " +
    "capturing desktop or mobile screenshots for visual verification, or inspecting and operating " +
    "real websites or admin consoles, you can control the same sidebar browser the user is watching " +
    "via the `codexhost browser` CLI. " +
    "Do not use it for static code reading, ordinary CLI or unit tests, or simple HTTP requests " +
    "that do not require a real browser. " +
    `Before running \`codexhost browser\`, read this host's private skill file at ${skillPath} ` +
    `for exact cross-platform commands and user-takeover rules.${SIDEBAR_BROWSER_PROMPT_CLOSE}`
  );
}

/**
 * Strict injection gate:
 * - 100% disabled for official Codex Desktop (`origin === "desktop"`), console, delegation, and schedule origins.
 * - 100% disabled for delegated child Threads (`isDelegatedChild` or non-empty `parentThreadId`), subagents, and ephemeral Threads.
 * - Enabled for ClientChannel (`origin === "client"`) first-turn sessions and ClientChannel-backed local group wakes.
 */
export function shouldInjectSidebarBrowserPrompt(
  context: SidebarBrowserPromptGateContext,
): boolean {
  if (context.isDelegatedChild === true) return false;
  if (typeof context.parentThreadId === "string" && context.parentThreadId.trim().length > 0) {
    return false;
  }
  if (context.isSubagent === true) return false;
  if (context.isEphemeral === true) return false;
  if (context.isSideChat === true) return false;
  if (context.origin === "client") return true;
  if (context.origin === "group") {
    return context.allowGroupPrompt === true && context.isRemoteMember !== true;
  }
  return false;
}

/** Merge the sidebar browser prompt into native Codex `developerInstructions` without duplicating. */
export function mergeDeveloperInstructionsWithSidebarBrowserPrompt(
  existing: unknown,
  prompt: string | undefined,
): string | undefined {
  const current = typeof existing === "string" && existing.trim().length > 0 ? existing : undefined;
  if (!prompt) return current;
  if (!current) return prompt;
  if (current.includes(prompt)) return current;
  return `${current}\n\n${prompt}`;
}

/**
 * Compute ephemeral Turn-1 prefixes for External Harnesses (never touching Antigravity
 * `_meta.antigravity.systemPrompt.append`). Stripped from history replay via `InjectedTurnPrefix`.
 */
export function resolveExternalFirstTurnSidebarBrowserPrefixes(input: {
  readonly origin: HostRequestOrigin;
  readonly threadTurnsLength: number;
  readonly stored:
    | Pick<
        StoredThreadRecordV1,
        "turnMappings" | "injectedTurnPrefixes" | "subagent" | "attachedToThreadId" | "ephemeral"
      >
    | null
    | undefined;
  readonly isDelegatedChild: boolean;
  readonly dataDirectory?: string | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}): string[] {
  if (
    !shouldInjectSidebarBrowserPrompt({
      origin: input.origin,
      isDelegatedChild: input.isDelegatedChild,
      isSubagent: Boolean(input.stored?.subagent),
      isEphemeral: input.stored?.ephemeral === true,
      isSideChat: Boolean(input.stored?.attachedToThreadId),
    })
  ) {
    return [];
  }
  if (input.threadTurnsLength > 0) return [];
  if ((input.stored?.turnMappings.length ?? 0) > 0) return [];
  if ((input.stored?.injectedTurnPrefixes?.length ?? 0) > 0) return [];
  return [
    formatSidebarBrowserPrompt({
      dataDirectory: input.dataDirectory,
      environment: input.environment,
      platform: input.platform,
    }),
  ];
}

/** Combine held injected texts with optional ephemeral Turn-1 UI cards and sidebar browser prompts. */
export async function prepareExternalTurnInjection(input: {
  readonly stored: StoredThreadRecordV1 | null | undefined;
  readonly text: string;
  readonly hideInput: boolean;
  readonly allowUiCards?: boolean | undefined;
  readonly origin?: HostRequestOrigin | undefined;
  readonly threadId: HostThreadId;
  readonly threadTurnsLength: number;
  readonly hasDelegationParent: (threadId: HostThreadId) => Promise<boolean>;
  readonly environment?: NodeJS.ProcessEnv | undefined;
}): Promise<InjectedTurnText> {
  const extraPrefixes: string[] = [];
  if (
    input.allowUiCards === true &&
    shouldInjectFirstTurnUiCardsPrompt(input.stored, { hideInput: input.hideInput })
  ) {
    const pending = input.stored?.pendingInjectedText ?? [];
    if (!pending.some((entry) => entry.includes(UI_CARDS_PROMPT_OPEN))) {
      extraPrefixes.push(formatUiCardsFirstTurnPrompt({ environment: input.environment }));
    }
  }
  if (input.origin === "client" && !input.hideInput) {
    extraPrefixes.push(
      ...resolveExternalFirstTurnSidebarBrowserPrefixes({
        origin: input.origin,
        threadTurnsLength: input.threadTurnsLength,
        stored: input.stored,
        isDelegatedChild: await input.hasDelegationParent(input.threadId).catch(() => true),
        environment: input.environment,
      }),
    );
  }
  return withInjectedText(input.stored, input.text, input.hideInput, extraPrefixes);
}

const groupRoomLatestTriggerOrigin = new WeakMap<object, Map<string, HostRequestOrigin>>();

/**
 * Record the latest write/trigger origin (`client` vs `desktop` etc.) for a Group Room so a
 * subsequent official Desktop post overrides any earlier ClientChannel activity and prevents
 * cross-origin prompt injection.
 */
export function recordGroupRoomTriggerOrigin(
  owner: object,
  roomId: string,
  origin: HostRequestOrigin,
): void {
  if (!roomId) return;
  let origins = groupRoomLatestTriggerOrigin.get(owner);
  if (!origins) {
    origins = new Map<string, HostRequestOrigin>();
    groupRoomLatestTriggerOrigin.set(owner, origins);
  }
  origins.set(roomId, origin);
}

/** Record that a Group Room was created or messaged from a ClientChannel client (never official Desktop). */
export function markGroupClientChannelRoom(owner: object, roomId: string): void {
  recordGroupRoomTriggerOrigin(owner, roomId, "client");
}

export function isGroupClientChannelRoom(owner: object, roomId: string): boolean {
  return groupRoomLatestTriggerOrigin.get(owner)?.get(roomId) === "client";
}

/** Resolve the optional local Group Chat first-wake sidebar browser prompt, excluding Desktop & delegated children. */
export async function resolveGroupMemberSidebarBrowserPrompt(
  owner: object,
  roomId: string,
  member: { readonly threadId: HostThreadId; readonly hostId?: string | undefined },
  options: {
    readonly store: object;
    readonly dataDir?: string | undefined;
    readonly environment?: NodeJS.ProcessEnv | undefined;
  },
): Promise<string | undefined> {
  const lookup = (
    options.store as {
      getDelegationByChild?: (childHostThreadId: HostThreadId) => Promise<unknown | null>;
    }
  ).getDelegationByChild;
  const isDelegatedChild =
    member.hostId === undefined && typeof lookup === "function"
      ? Boolean(await lookup.call(options.store, member.threadId).catch(() => true))
      : false;
  if (
    !shouldInjectSidebarBrowserPrompt({
      origin: "group",
      isDelegatedChild,
      isRemoteMember: member.hostId !== undefined,
      allowGroupPrompt: isGroupClientChannelRoom(owner, roomId),
    })
  ) {
    return undefined;
  }
  return formatSidebarBrowserPrompt({
    dataDirectory: options.dataDir,
    environment: options.environment,
  });
}

/** Resolve optional sidebar browser first-wake prompt and pack Group Room context in one call. */
export async function packGroupContextWithSidebarBrowserPrompt(
  owner: object,
  room: GroupRoom,
  member: GroupMember,
  messages: readonly GroupMessage[],
  input: {
    readonly memoryContent: string | undefined;
    readonly compacted: boolean;
    readonly activities: PackGroupContextOptions["activities"];
    readonly supersededBySelfSeq?: number | undefined;
    readonly hostOptions: {
      readonly store: object;
      readonly dataDir?: string | undefined;
      readonly environment?: NodeJS.ProcessEnv | undefined;
    };
  },
): Promise<ReturnType<typeof packGroupContextWithImages>> {
  const includeMemory =
    input.memoryContent !== undefined &&
    (input.compacted ||
      member.lastRosterVersion === 0 ||
      member.lastMemoryVersion !== room.memoryVersion);
  const sidebarBrowserPrompt = await resolveGroupMemberSidebarBrowserPrompt(
    owner,
    room.roomId,
    member,
    input.hostOptions,
  );
  return packGroupContextWithImages(room, member, messages, {
    ...(input.memoryContent !== undefined
      ? { memory: { version: room.memoryVersion, content: input.memoryContent } }
      : {}),
    includeMemory,
    forceRules: input.compacted,
    activities: input.activities,
    ...(input.supersededBySelfSeq !== undefined
      ? { supersededBySelfSeq: input.supersededBySelfSeq }
      : {}),
    ...(sidebarBrowserPrompt ? { sidebarBrowserPrompt } : {}),
  });
}
