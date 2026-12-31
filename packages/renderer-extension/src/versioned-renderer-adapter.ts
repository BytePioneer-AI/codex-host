import { startAgentGroupSync } from "./agent-group-sync.js";
import { isOrbitComposer, orbitComposerKind } from "./renderer-composer-kind.js";
import {
  getAgentGroupPreferenceStore,
  setComposerAgentGroupHost,
} from "./agent-group-preference.js";
import {
  committedReactAncestors,
  createScopedDraftModelWriter,
  findScopedDraftModelBinding,
  REACT_FIBER_WALK_LIMIT_EVENT,
  type RendererHostRoute,
  type RendererHostRouting,
} from "@codexhost/desktop-control/renderer-bindings";
import { createRendererHostClients } from "./renderer-host-clients.js";
import { installIdleReleasePreferenceSync } from "./renderer-idle-release-preference.js";
import { installDesktopProjectSync } from "./desktop-project-sync.js";
import { installRendererHarnessPreferenceSync } from "./renderer-harness-preferences.js";
import {
  encodeHarnessPluginRoute,
  harnessIdSchema,
  harnessModelRefSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostThreadIdSchema,
  type ExternalThreadForkParams,
  type GitHubStarPromptActionParams,
  type ThreadHandoffParams,
  type HarnessModelRef,
  type HarnessPermissionModeId,
  type HarnessThinkingOptionId,
  type HostThreadId,
  type ThreadCommandExecuteParams,
  type HarnessCommandsInspectParams,
  type ThreadCommandsInspectParams,
  type ThreadInspectionParams,
  type ThreadModelSelectParams,
  type ThreadPermissionModeSelectParams,
  type ThreadThinkingSelectParams,
  type ThreadOwnershipListParams,
  type ThreadUsageInspection,
  type ThreadUsageInspectionParams,
} from "@codexhost/shared-contracts";

import type { RendererAgent } from "./agent-selection-state.js";
import { installRendererForkControl } from "./renderer-fork-control.js";
import { installRendererHandoffControl } from "./renderer-handoff-control.js";
import {
  createHarnessAccountsSubscriptionRelay,
  createThreadUsageSubscriptionRelay,
  type RendererModelClient,
  type NativeInferenceTarget,
} from "./renderer-model-client.js";

export const PI_TRANSPORT_MODEL_ID = "codexhost/pi-native";
export const PI_TRANSPORT_MODEL_PREFIX = `${PI_TRANSPORT_MODEL_ID}@`;
export const CLAUDE_CODE_TRANSPORT_MODEL_ID = "codexhost/claude-code-native";
export const CLAUDE_CODE_TRANSPORT_MODEL_PREFIX = `${CLAUDE_CODE_TRANSPORT_MODEL_ID}@`;
export const DEEPSEEK_HARNESS_TRANSPORT_MODEL_ID = "codexhost/deepseek-harness-native";
export const DEEPSEEK_HARNESS_TRANSPORT_MODEL_PREFIX = `${DEEPSEEK_HARNESS_TRANSPORT_MODEL_ID}@`;
export const OPENCODE_TRANSPORT_MODEL_ID = "codexhost/opencode-native";
export const OPENCODE_TRANSPORT_MODEL_PREFIX = `${OPENCODE_TRANSPORT_MODEL_ID}@`;
export const GROK_TRANSPORT_MODEL_ID = "codexhost/grok-native";
export const GROK_TRANSPORT_MODEL_PREFIX = `${GROK_TRANSPORT_MODEL_ID}@`;
export const OMP_TRANSPORT_MODEL_ID = "codexhost/omp-native";
export const OMP_TRANSPORT_MODEL_PREFIX = `${OMP_TRANSPORT_MODEL_ID}@`;
export const ANTIGRAVITY_TRANSPORT_MODEL_ID = "codexhost/antigravity-native";
export const ANTIGRAVITY_TRANSPORT_MODEL_PREFIX = `${ANTIGRAVITY_TRANSPORT_MODEL_ID}@`;

/** Hermes rides the shared harness-plugin route codec instead of a private prefix. */
export const HERMES_PLUGIN_ROUTE_PREFIX = "codexhost/plugin-v1@";

export function hermesTransportModelId(
  model?: HarnessModelRef,
  permissionModeId?: HarnessPermissionModeId,
): string {
  return encodeHarnessPluginRoute({
    harnessId: harnessIdSchema.parse("hermes"),
    ...(model ? { model: harnessModelRefSchema.parse(model) } : {}),
    ...(permissionModeId
      ? { permissionModeId: harnessPermissionModeIdSchema.parse(permissionModeId) }
      : {}),
  });
}

export type RendererAdapterState = "installing" | "ready" | "unsupported";

export interface LockedComposerSelection {
  agent: RendererAgent;
  composerId: string;
  phase: "locked";
  model?: HarnessModelRef;
  thinkingOptionId?: HarnessThinkingOptionId;
  permissionModeId?: HarnessPermissionModeId;
}

export interface RendererAdapterStatus {
  state: RendererAdapterState;
  reason:
    | "installing"
    | "ready"
    | "asset-import-failed"
    | "installation-failed"
    | "draft-prewarm-clear-failed"
    | "draft-routing-policy-unavailable"
    | "native-steering-policy-unavailable"
    | "react-fiber-walk-limit-exceeded";
  modelUpdates: number;
  hook: "request-bridge" | null;
}

type RendererAdapterStatusTransition = Pick<RendererAdapterStatus, "state" | "reason" | "hook">;

export function transitionRendererAdapterStatus(
  current: RendererAdapterStatus,
  next: RendererAdapterStatusTransition,
  publish: () => void,
): boolean {
  if (
    current.state === next.state &&
    current.reason === next.reason &&
    current.hook === next.hook
  ) {
    return false;
  }
  current.state = next.state;
  current.reason = next.reason;
  current.hook = next.hook;
  publish();
  return true;
}

interface PrewarmTarget {
  addNotificationCallback?: (
    method: string | readonly string[],
    callback: (notification: unknown) => void,
  ) => () => void;
  enqueueRequest?: (...args: unknown[]) => unknown;
  prewarmThreadStart?: (params: unknown, options?: unknown) => Promise<unknown> | unknown;
  sendRequest?: (method: string, params: unknown, options?: unknown) => Promise<unknown> | unknown;
  requestClient?: PrewarmTarget;
  hostId?: unknown;
  getHostId?: () => unknown;
}

export interface ModelPowerSelection {
  model: unknown;
  reasoningEffort: unknown;
  [key: string]: unknown;
}

export interface RendererDraftPrewarmPolicy {
  state: "ready";
  hostId: string;
  readonly requestTarget?: () => unknown;
  readonly requiresCreationMode?: true;
  select(
    model: string | null,
    draftId?: string,
    creationModes?: readonly Record<string, unknown>[],
  ): boolean;
  clear(): Promise<void>;
}

interface RendererDraftPrewarmPolicyTarget {
  __codexhostHostRoutingV1?: RendererHostRouting;
  setTimeout(handler: TimerHandler, timeout?: number): number;
}

const DRAFT_PREWARM_POLICY_WAIT_TIMEOUT_MS = 10_000;
const DRAFT_PREWARM_POLICY_POLL_INTERVAL_MS = 25;

declare global {
  interface Window {
    __codexhostMainProcessTitlePolicyV1?: { state: "ready" };
    __codexhostDraftPrewarmPolicyV1?: RendererDraftPrewarmPolicy;
    __codexhostHostRoutingV1?: RendererHostRouting;
    __codexhostRpcSteeringV1?: { controller: unknown; forHost?: unknown; release?(): void };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function decodeOpenCodeTransportModelId(value: unknown): {
  model?: HarnessModelRef;
  thinkingOptionId?: HarnessThinkingOptionId;
  permissionModeId?: HarnessPermissionModeId;
} | null {
  if (value === OPENCODE_TRANSPORT_MODEL_ID) return {};
  if (typeof value !== "string" || !value.startsWith(OPENCODE_TRANSPORT_MODEL_PREFIX)) return null;
  const components = value.slice(OPENCODE_TRANSPORT_MODEL_PREFIX.length).split("@");
  if (components.length < 1 || components.length > 3) return null;
  const [modelId, permissionModeId, thinkingOptionId] = components;
  if (components.length === 2 && !permissionModeId) return null;
  if (components.length === 3 && !thinkingOptionId) return null;
  const model = harnessModelRefSchema.safeParse({ id: modelId });
  if (!model.success) return null;
  const permissionMode = permissionModeId
    ? harnessPermissionModeIdSchema.safeParse(permissionModeId)
    : null;
  if (permissionMode && !permissionMode.success) return null;
  const thinking = thinkingOptionId
    ? harnessThinkingOptionIdSchema.safeParse(thinkingOptionId)
    : null;
  if (thinking && !thinking.success) return null;
  return {
    model: model.data,
    ...(permissionMode?.success ? { permissionModeId: permissionMode.data } : {}),
    ...(thinking?.success ? { thinkingOptionId: thinking.data } : {}),
  };
}

export function isOpenCodeTransportModelId(value: unknown): value is string {
  return decodeOpenCodeTransportModelId(value) !== null;
}

export function decodeGrokTransportModelId(value: unknown): {
  model?: HarnessModelRef;
  thinkingOptionId?: HarnessThinkingOptionId;
  permissionModeId?: HarnessPermissionModeId;
} | null {
  if (value === GROK_TRANSPORT_MODEL_ID) return {};
  if (typeof value !== "string" || !value.startsWith(GROK_TRANSPORT_MODEL_PREFIX)) return null;
  const components = value.slice(GROK_TRANSPORT_MODEL_PREFIX.length).split("@");
  if (components.length < 1 || components.length > 3) return null;
  const [modelId, permissionModeId, thinkingOptionId] = components;
  if (components.length === 2 && !permissionModeId) return null;
  if (components.length === 3 && !thinkingOptionId) return null;
  const model = harnessModelRefSchema.safeParse({ id: modelId });
  if (!model.success) return null;
  const permissionMode = permissionModeId
    ? harnessPermissionModeIdSchema.safeParse(permissionModeId)
    : null;
  if (permissionMode && !permissionMode.success) return null;
  const thinking = thinkingOptionId
    ? harnessThinkingOptionIdSchema.safeParse(thinkingOptionId)
    : null;
  if (thinking && !thinking.success) return null;
  return {
    model: model.data,
    ...(permissionMode?.success ? { permissionModeId: permissionMode.data } : {}),
    ...(thinking?.success ? { thinkingOptionId: thinking.data } : {}),
  };
}

export function decodeClaudeTransportModelId(value: unknown): {
  model?: HarnessModelRef;
  thinkingOptionId?: HarnessThinkingOptionId;
  permissionModeId?: HarnessPermissionModeId;
} | null {
  if (value === CLAUDE_CODE_TRANSPORT_MODEL_ID) return {};
  if (typeof value !== "string" || !value.startsWith(CLAUDE_CODE_TRANSPORT_MODEL_PREFIX)) {
    return null;
  }
  const components = value.slice(CLAUDE_CODE_TRANSPORT_MODEL_PREFIX.length).split("@");
  if (components.length < 1 || components.length > 3) return null;
  const [modelId, permissionModeId, thinkingOptionId] = components;
  if (components.length === 2 && !permissionModeId) return null;
  if (components.length === 3 && !thinkingOptionId) return null;
  const model = harnessModelRefSchema.safeParse({ id: modelId });
  if (!model.success) return null;
  const permissionMode = permissionModeId
    ? harnessPermissionModeIdSchema.safeParse(permissionModeId)
    : null;
  if (permissionMode && !permissionMode.success) return null;
  const thinking = thinkingOptionId
    ? harnessThinkingOptionIdSchema.safeParse(thinkingOptionId)
    : null;
  if (thinking && !thinking.success) return null;
  return {
    model: model.data,
    ...(permissionMode?.success ? { permissionModeId: permissionMode.data } : {}),
    ...(thinking?.success ? { thinkingOptionId: thinking.data } : {}),
  };
}

export function isGrokTransportModelId(value: unknown): value is string {
  return decodeGrokTransportModelId(value) !== null;
}

export function isClaudeTransportModelId(value: unknown): value is string {
  return decodeClaudeTransportModelId(value) !== null;
}

export function decodeDeepSeekHarnessTransportModelId(value: unknown): {
  model?: HarnessModelRef;
  permissionModeId?: HarnessPermissionModeId;
} | null {
  if (value === DEEPSEEK_HARNESS_TRANSPORT_MODEL_ID) return {};
  if (typeof value !== "string" || !value.startsWith(DEEPSEEK_HARNESS_TRANSPORT_MODEL_PREFIX)) {
    return null;
  }
  const components = value.slice(DEEPSEEK_HARNESS_TRANSPORT_MODEL_PREFIX.length).split("@");
  if (components.length < 1 || components.length > 2) return null;
  const [modelId, permissionModeId] = components;
  if (components.length === 2 && !permissionModeId) return null;
  const model = harnessModelRefSchema.safeParse({ id: modelId });
  if (!model.success) return null;
  const permissionMode = permissionModeId
    ? harnessPermissionModeIdSchema.safeParse(permissionModeId)
    : null;
  if (permissionMode && !permissionMode.success) return null;
  return {
    model: model.data,
    ...(permissionMode?.success ? { permissionModeId: permissionMode.data } : {}),
  };
}

export function isDeepSeekHarnessTransportModelId(value: unknown): value is string {
  return decodeDeepSeekHarnessTransportModelId(value) !== null;
}

export function decodePiTransportModelId(value: unknown): {
  model?: HarnessModelRef;
  thinkingOptionId?: HarnessThinkingOptionId;
} | null {
  if (value === PI_TRANSPORT_MODEL_ID) return {};
  if (typeof value !== "string" || !value.startsWith(PI_TRANSPORT_MODEL_PREFIX)) return null;
  const components = value.slice(PI_TRANSPORT_MODEL_PREFIX.length).split("@");
  if (components.length < 1 || components.length > 2) return null;
  const [modelId, thinkingOptionId] = components;
  if (components.length === 2 && !thinkingOptionId) return null;
  const model = harnessModelRefSchema.safeParse({ id: modelId });
  if (!model.success) return null;
  const thinking = thinkingOptionId
    ? harnessThinkingOptionIdSchema.safeParse(thinkingOptionId)
    : null;
  if (thinking && !thinking.success) return null;
  return {
    model: model.data,
    ...(thinking?.success ? { thinkingOptionId: thinking.data } : {}),
  };
}

export function isPiTransportModelId(value: unknown): value is string {
  return decodePiTransportModelId(value) !== null;
}

export function decodeOmpTransportModelId(value: unknown): {
  model?: HarnessModelRef;
  permissionModeId?: HarnessPermissionModeId;
  thinkingOptionId?: HarnessThinkingOptionId;
} | null {
  if (value === OMP_TRANSPORT_MODEL_ID) return {};
  if (typeof value !== "string" || !value.startsWith(OMP_TRANSPORT_MODEL_PREFIX)) return null;
  const components = value.slice(OMP_TRANSPORT_MODEL_PREFIX.length).split("@");
  if (components.length < 1 || components.length > 3) return null;
  const [modelId, permissionOrThinkingId, thinkingOptionId] = components;
  if (components.length === 2 && !permissionOrThinkingId) return null;
  if (components.length === 3 && !permissionOrThinkingId) return null;
  const model = harnessModelRefSchema.safeParse({ id: modelId });
  if (!model.success) return null;
  const permissionMode =
    components.length === 3
      ? harnessPermissionModeIdSchema.safeParse(permissionOrThinkingId)
      : null;
  if (permissionMode && !permissionMode.success) return null;
  const thinking =
    components.length === 2
      ? harnessThinkingOptionIdSchema.safeParse(permissionOrThinkingId)
      : thinkingOptionId
        ? harnessThinkingOptionIdSchema.safeParse(thinkingOptionId)
        : null;
  if (thinking && !thinking.success) return null;
  return {
    model: model.data,
    ...(permissionMode?.success ? { permissionModeId: permissionMode.data } : {}),
    ...(thinking?.success ? { thinkingOptionId: thinking.data } : {}),
  };
}

export function isOmpTransportModelId(value: unknown): value is string {
  return decodeOmpTransportModelId(value) !== null;
}

export function decodeAntigravityTransportModelId(value: unknown): {
  model?: HarnessModelRef;
  permissionModeId?: HarnessPermissionModeId;
  thinkingOptionId?: HarnessThinkingOptionId;
} | null {
  if (value === ANTIGRAVITY_TRANSPORT_MODEL_ID) return {};
  if (typeof value !== "string" || !value.startsWith(ANTIGRAVITY_TRANSPORT_MODEL_PREFIX)) {
    return null;
  }
  const components = value.slice(ANTIGRAVITY_TRANSPORT_MODEL_PREFIX.length).split("@");
  if (components.length < 1 || components.length > 3) return null;
  const [modelId, permissionModeId, thinkingOptionId] = components;
  if (components.length === 2 && !permissionModeId) return null;
  if (components.length === 3 && !thinkingOptionId) return null;
  const model = harnessModelRefSchema.safeParse({ id: modelId });
  const permission = permissionModeId
    ? harnessPermissionModeIdSchema.safeParse(permissionModeId)
    : null;
  if (!model.success || (permission && !permission.success)) return null;
  const thinking = thinkingOptionId
    ? harnessThinkingOptionIdSchema.safeParse(thinkingOptionId)
    : null;
  if (thinking && !thinking.success) return null;
  return {
    model: model.data,
    ...(permission?.success ? { permissionModeId: permission.data } : {}),
    ...(thinking?.success ? { thinkingOptionId: thinking.data } : {}),
  };
}

export function isAntigravityTransportModelId(value: unknown): value is string {
  return decodeAntigravityTransportModelId(value) !== null;
}

export function threadIdFromComposerModelTarget(
  target: readonly unknown[] | null,
): HostThreadId | null {
  if (
    target?.[0] !== "conversation" ||
    typeof target[1] !== "string" ||
    target[1].trim().length === 0
  ) {
    return null;
  }
  return hostThreadIdSchema.parse(target[1]);
}

function isCurrentRequestBridge(value: unknown): value is PrewarmTarget {
  return (
    isRecord(value) &&
    typeof value.hostId === "string" &&
    value.hostId.length > 0 &&
    typeof value.sendRequest === "function" &&
    typeof value.prewarmThreadStart === "function" &&
    typeof value.enqueueRequest === "function"
  );
}

function requestTargetOwnerFromHookState(value: unknown): PrewarmTarget | null {
  if (!isRecord(value)) return null;
  const ownerFrom = (candidate: unknown): PrewarmTarget | null => {
    if (!isRecord(candidate)) return null;
    const requestClient = candidate.requestClient;
    const bridge = isCurrentRequestBridge(requestClient)
      ? requestClient
      : isCurrentRequestBridge(candidate)
        ? candidate
        : null;
    if (!bridge) return null;
    return typeof candidate.sendRequest === "function" ? (candidate as PrewarmTarget) : bridge;
  };
  return ownerFrom(value) ?? ownerFrom(value.manager);
}

export function findActivePrewarmTargets(root: ParentNode): PrewarmTarget[] {
  const editor = root.querySelector<HTMLElement>(
    '[data-codex-composer], [contenteditable="true"][role="textbox"]',
  );
  if (!editor) return [];

  let fiberElement: Element | undefined = [editor, ...editor.querySelectorAll("*")].find(
    (element) =>
      Object.getOwnPropertyNames(element).some((name) => name.startsWith("__reactFiber$")),
  );
  for (let ancestor = editor.parentElement; !fiberElement && ancestor;) {
    if (Object.getOwnPropertyNames(ancestor).some((name) => name.startsWith("__reactFiber$"))) {
      fiberElement = ancestor;
      break;
    }
    ancestor = ancestor.parentElement;
  }
  const fiberName = fiberElement
    ? Object.getOwnPropertyNames(fiberElement).find((name) => name.startsWith("__reactFiber$"))
    : null;
  const firstFiber =
    fiberElement && fiberName
      ? Object.getOwnPropertyDescriptor(fiberElement, fiberName)?.value
      : null;
  if ((typeof firstFiber !== "object" && typeof firstFiber !== "function") || !firstFiber) {
    return [];
  }

  const targets = new Set<PrewarmTarget>();
  for (const fiber of committedReactAncestors(firstFiber)) {
    let hook = fiber.memoizedState as { memoizedState?: unknown; next?: unknown } | null;
    for (let hookIndex = 0; hook && hookIndex < 100; hookIndex += 1) {
      const owner = requestTargetOwnerFromHookState(hook.memoizedState);
      if (owner) targets.add(owner);
      hook =
        typeof hook.next === "object" && hook.next !== null
          ? (hook.next as { memoizedState?: unknown; next?: unknown })
          : null;
    }
  }
  return [...targets];
}

function findComposerFiber(composer?: Element): {
  return?: unknown;
  updateQueue?: unknown;
  memoizedProps?: unknown;
} | null {
  const selector = '[data-codex-composer], [contenteditable="true"][role="textbox"]';
  const editor =
    composer?.matches(selector) === true
      ? composer
      : (composer ?? document).querySelector<HTMLElement>(selector);
  let fiberElement: Element | null = editor;
  let fiberName: string | undefined;
  for (let depth = 0; fiberElement && depth < 12; depth += 1) {
    fiberName = Object.getOwnPropertyNames(fiberElement).find((name) =>
      name.startsWith("__reactFiber$"),
    );
    if (fiberName) break;
    fiberElement = fiberElement.parentElement;
  }
  return fiberElement && fiberName
    ? (Object.getOwnPropertyDescriptor(fiberElement, fiberName)?.value as {
        return?: unknown;
        updateQueue?: unknown;
        memoizedProps?: unknown;
      } | null)
    : null;
}

function findComposerConversationThreadId(composer?: Element): HostThreadId | null | undefined {
  let threadId: HostThreadId | undefined;
  let fiber = findComposerFiber(composer);
  for (let depth = 0; fiber && depth < 120; depth += 1) {
    const props = fiber.memoizedProps;
    if (isRecord(props) && "conversationId" in props && props.conversationId != null) {
      const candidate = hostThreadIdSchema.safeParse(props.conversationId);
      if (!candidate.success || (threadId !== undefined && threadId !== candidate.data)) {
        return null;
      }
      threadId = candidate.data;
    }
    const parent = fiber.return;
    fiber =
      (typeof parent === "object" || typeof parent === "function") && parent !== null
        ? (parent as typeof fiber)
        : null;
  }
  return threadId;
}

function isLegacySevenSlotDraftWrapper(value: unknown): value is readonly unknown[] {
  if (
    !Array.isArray(value) ||
    value.length !== 7 ||
    value[3] !== value[5] ||
    value[3] !== value[6] ||
    !isRecord(value[3]) ||
    typeof value[3].get !== "function" ||
    (typeof value[2] !== "string" && value[2] !== null)
  ) {
    return false;
  }
  try {
    const draft = value[3].get();
    return isRecord(draft) && "modelSettings" in draft && "isManuallyChanged" in draft;
  } catch {
    return false;
  }
}

function duplicatedClientNewThreadId(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const ids = value.filter(
    (item): item is string => typeof item === "string" && item.startsWith("client-new-thread:"),
  );
  if (ids.length < 2 || ids.some((id) => id !== ids[0])) return null;
  return ids[0] ?? null;
}

function draftIdFromMemoValue(value: unknown): string | null {
  if (
    isLegacySevenSlotDraftWrapper(value) &&
    typeof value[2] === "string" &&
    value[2].startsWith("client-new-thread:")
  ) {
    return value[2];
  }
  // Codex 26.908 stores the same client-new-thread identity twice in a longer
  // memo-cache tuple (length 13/19 observed) instead of the seven-slot atom.
  return duplicatedClientNewThreadId(value);
}

type ComposerDomIdentity =
  | { kind: "unsupported" }
  | { kind: "draft" }
  | { kind: "conversation"; threadId: HostThreadId }
  | { kind: "ambiguous" };

export function findComposerDomIdentity(composer: Element): ComposerDomIdentity {
  // Codex 26.818 renders one direct portal marker inside the Composer root. The
  // conversation attribute is omitted for an unsubmitted client-new-thread and
  // populated once that draft is bound to a real Thread. Prefer this scoped DOM
  // contract over arbitrary ancestor props: remote project pages can carry a
  // background/prewarm conversationId above an otherwise-new Composer.
  const children = Array.from(composer.children ?? []);
  const portals = children.filter((child) => child.hasAttribute("data-above-composer-portal"));
  if (portals.length === 0) return { kind: "unsupported" };
  if (portals.length !== 1) return { kind: "ambiguous" };

  const value = portals[0]?.getAttribute("data-above-composer-conversation-id");
  if (value === null) return { kind: "draft" };
  const candidate = hostThreadIdSchema.safeParse(value);
  return candidate.success
    ? { kind: "conversation", threadId: candidate.data }
    : { kind: "ambiguous" };
}

function findComposerDraftIds(composer: Element): Set<string> {
  const draftIds = new Set<string>();
  let fiber = findComposerFiber(composer);
  for (let depth = 0; fiber && depth < 120; depth += 1) {
    const updateQueue = fiber.updateQueue;
    const memoCache = isRecord(updateQueue) ? updateQueue.memoCache : null;
    const data = isRecord(memoCache) && Array.isArray(memoCache.data) ? memoCache.data : [];
    for (const value of data) {
      const draftId = draftIdFromMemoValue(value);
      if (draftId) draftIds.add(draftId);
    }
    const parent = fiber.return;
    fiber =
      (typeof parent === "object" || typeof parent === "function") && parent !== null
        ? (parent as typeof fiber)
        : null;
  }
  return draftIds;
}

export function findComposerModelTarget(composer: Element): readonly unknown[] | null {
  if (orbitComposerKind(composer) !== "codex") return null;
  const domIdentity = findComposerDomIdentity(composer);
  if (domIdentity.kind === "ambiguous") return null;
  if (domIdentity.kind === "conversation") {
    return ["conversation", domIdentity.threadId];
  }
  const draftIds = findComposerDraftIds(composer);
  if (domIdentity.kind === "draft") {
    return draftIds.size === 1 ? ["default", draftIds.values().next().value] : null;
  }

  // Older supported Desktop builds do not expose the scoped portal marker.
  // Retain their reviewed Fiber fallback, including fail-closed ambiguity.
  const conversationThreadId = findComposerConversationThreadId(composer);
  if (conversationThreadId === null) return null;
  if (conversationThreadId !== undefined) return ["conversation", conversationThreadId];

  if (draftIds.size !== 1) return null;
  return ["default", draftIds.values().next().value];
}

export type RendererComposerModelContractState = "draft" | "conversation" | "missing" | "ambiguous";

export function inspectComposerModelContract(
  composer: Element,
): RendererComposerModelContractState {
  const target = findComposerModelTarget(composer);
  if (target?.[0] === "default") return "draft";
  if (target?.[0] === "conversation") return "conversation";
  const domIdentity = findComposerDomIdentity(composer);
  if (domIdentity.kind === "ambiguous") return "ambiguous";
  return "missing";
}

export function isMainProcessTitlePolicyReady(value: unknown): boolean {
  return isRecord(value) && value.state === "ready";
}

export function isDraftPrewarmPolicyReady(value: unknown): value is RendererDraftPrewarmPolicy {
  return (
    isRecord(value) &&
    value.state === "ready" &&
    typeof value.hostId === "string" &&
    value.hostId.length > 0 &&
    typeof value.select === "function" &&
    typeof value.clear === "function"
  );
}

export async function waitForRendererDraftPrewarmPolicy(
  target: RendererDraftPrewarmPolicyTarget,
  composer?: Element,
): Promise<RendererDraftPrewarmPolicy> {
  const deadline = Date.now() + DRAFT_PREWARM_POLICY_WAIT_TIMEOUT_MS;
  while (true) {
    const policy = target.__codexhostHostRoutingV1?.forComposer(composer)?.policy;
    if (isDraftPrewarmPolicyReady(policy)) return policy;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Renderer draft prewarm policy is unavailable");
    await new Promise<void>((resolve) => {
      target.setTimeout(resolve, Math.min(DRAFT_PREWARM_POLICY_POLL_INTERVAL_MS, remaining));
    });
  }
}

export function modelSelectionForAgent(
  officialSelection: ModelPowerSelection | null,
  reasoningEffort: unknown,
  agent: RendererAgent,
  model?: HarnessModelRef,
  thinkingOptionId?: HarnessThinkingOptionId,
  permissionModeId?: HarnessPermissionModeId,
): ModelPowerSelection | null {
  if (agent === "codex") return officialSelection;
  return {
    model: encodeHarnessPluginRoute({
      harnessId: harnessIdSchema.parse(agent),
      ...(model ? { model } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(permissionModeId ? { permissionModeId } : {}),
    }),
    reasoningEffort,
  };
}

export type ApplyRendererDraftAgent = (
  agent: RendererAgent,
  model?: HarnessModelRef,
  thinkingOptionId?: HarnessThinkingOptionId,
  permissionModeId?: HarnessPermissionModeId,
  composer?: Element,
  options?: {
    deferPrewarm?: boolean;
    onNativeDefaultsRestored?: ((defaults: Record<string, unknown>) => void) | undefined;
  },
) => boolean;

export function installCurrentRendererAdapter(): {
  status: RendererAdapterStatus;
  modelControl: RendererModelClient | null;
  applyAgent: ApplyRendererDraftAgent;
  canOpenHandoff(composer: Element, hostId?: string | null): boolean;
  openHandoff(composer: Element, targetHarnessId?: string, anchor?: HTMLElement): boolean;
  dispose(): void;
} {
  let disposed = false;
  let modelUpdates = 0;
  const liveStatus: RendererAdapterStatus = {
    state: "installing",
    reason: "installing",
    modelUpdates: 0,
    hook: null,
  };
  const updateStatus = (
    state: RendererAdapterState,
    reason: RendererAdapterStatus["reason"],
    hook: RendererAdapterStatus["hook"],
  ): void => {
    liveStatus.modelUpdates = modelUpdates;
    transitionRendererAdapterStatus(liveStatus, { state, reason, hook }, () => {
      window.dispatchEvent(new CustomEvent("codexhost:renderer-adapter-status"));
    });
  };

  const usageSubscription = createThreadUsageSubscriptionRelay();
  const harnessAccountsSubscription = createHarnessAccountsSubscriptionRelay();
  const idleReleaseSync = installIdleReleasePreferenceSync(window);
  const desktopProjectSync = installDesktopProjectSync(window);
  const preferencesSync = installRendererHarnessPreferenceSync(window);
  const clients = createRendererHostClients(() => window.__codexhostHostRoutingV1, window);
  // Each Host owns its Harness order and Main/More layout. Settings → Connections edits the
  // selected Host tab; the Composer's picker reads the Composer's Host.
  const groupSyncs = new Map<string, ReturnType<typeof startAgentGroupSync>>();
  const connectGroupSync = (hostId: string): void => {
    let sync = groupSyncs.get(hostId);
    if (!sync) {
      sync = startAgentGroupSync(
        getAgentGroupPreferenceStore(hostId),
        () => (disposed ? null : clients.forHost(hostId)),
        // Legacy browser order migrates only into the local Host.
        { migrateLegacy: hostId === "local" },
      );
      groupSyncs.set(hostId, sync);
    }
    sync.connect();
  };
  // Host discovery walks React fibers synchronously; a walk that hit its bound
  // explains why no route was found, instead of a generic unavailable policy.
  let fiberWalkLimited = false;
  const onFiberWalkLimit = (): void => {
    fiberWalkLimited = true;
  };
  window.addEventListener(REACT_FIBER_WALK_LIMIT_EVENT, onFiberWalkLimit);
  const currentRequestRoute = (): RendererHostRoute | null => {
    fiberWalkLimited = false;
    const route = disposed ? null : (window.__codexhostHostRoutingV1?.forComposer() ?? null);
    const client = clients.forRoute(route);
    usageSubscription.connect(client);
    // A ready local route already validated this connection in this operation.
    // Remote routes still resolve the local settings owner independently.
    const localClient = disposed
      ? null
      : route?.hostId === "local"
        ? client
        : clients.forHost("local");
    // The Settings page reads the Composer's Host or the local Host. Its Harness Account
    // notifications follow that connection the same way Usage does, so a Host that replaces its
    // client keeps updating a page that stays open.
    harnessAccountsSubscription.connect(client ?? localClient);
    idleReleaseSync.connect(localClient);
    desktopProjectSync.connect(localClient);
    if (!disposed) {
      // Existing syncs reconnect too, so a Host that left discovery drops its stale client and
      // its store stops reporting "ready".
      const groupHostIds = new Set([
        "local",
        ...groupSyncs.keys(),
        ...(window.__codexhostHostRoutingV1?.knownHostIds?.() ?? []),
      ]);
      if (route) groupHostIds.add(route.hostId);
      for (const hostId of groupHostIds) connectGroupSync(hostId);
    }
    setComposerAgentGroupHost(client && route ? route.hostId : "local");
    preferencesSync.connect("local", localClient);
    if (route?.hostId && route.hostId !== "local") preferencesSync.connect(route.hostId, client);
    // Adapter readiness describes native connections, not a unique global
    // Composer route. Never use this aggregate readiness to choose a request Host.
    const connected =
      !disposed &&
      (client !== null ||
        localClient !== null ||
        (window.__codexhostHostRoutingV1?.knownHostIds?.() ?? []).some(
          (hostId) => window.__codexhostHostRoutingV1?.forHost(hostId) != null,
        ));
    const manager = route?.manager;
    const needsRpcSteering =
      manager != null && "kind" in manager && manager.kind === "main-process-rpc";
    // Each external Composer gates on this binding itself. Aggregate readiness stays "ready" so a
    // discovery failure cannot hold the Renderer Session, and with it official Codex, hostage.
    const steeringReady = !needsRpcSteering || window.__codexhostRpcSteeringV1 !== undefined;
    updateStatus(
      connected ? "ready" : "installing",
      connected && !steeringReady
        ? "native-steering-policy-unavailable"
        : connected
          ? "ready"
          : fiberWalkLimited
            ? "react-fiber-walk-limit-exceeded"
            : "draft-routing-policy-unavailable",
      connected ? "request-bridge" : null,
    );
    return route;
  };
  const currentModelClient = (): RendererModelClient => {
    const client = clients.forRoute(currentRequestRoute());
    if (!client) throw new Error("Renderer Model request manager is unavailable");
    return client;
  };
  // The Settings page can open on native pages without a Composer. Host-level
  // settings requests keep the Composer's Host when there is one and otherwise
  // fall back to the local Host instead of failing.
  const settingsModelClient = (): RendererModelClient => {
    const client =
      clients.forRoute(currentRequestRoute()) ?? (disposed ? null : clients.forHost("local"));
    if (!client) throw new Error("Renderer Model request manager is unavailable");
    return client;
  };
  const modelControl: RendererModelClient = Object.freeze({
    currentHostId: (composer?: Element) => {
      if (composer) {
        return disposed
          ? null
          : (window.__codexhostHostRoutingV1?.hostIdForComposer(composer) ?? null);
      }
      const route = currentRequestRoute();
      // Preserve known Host identity even when its native manager is disconnected.
      return disposed
        ? null
        : (route?.hostId ?? window.__codexhostHostRoutingV1?.hostIdForComposer() ?? null);
    },
    knownHostIds: () => (disposed ? [] : (window.__codexhostHostRoutingV1?.knownHostIds?.() ?? [])),
    clientForHost: (hostId: string) => (disposed ? null : clients.forHost(hostId)),
    listHarnessPlugins: async () => {
      const client = settingsModelClient();
      if (!client.listHarnessPlugins) throw new Error("Harness plugin directory is unavailable");
      return client.listHarnessPlugins();
    },
    forkThread: (input: ExternalThreadForkParams) => currentModelClient().forkThread(input),
    handoffCapabilities: (
      input: Parameters<NonNullable<RendererModelClient["handoffCapabilities"]>>[0],
    ) => {
      const client = currentModelClient();
      return client.handoffCapabilities
        ? client.handoffCapabilities(input)
        : Promise.resolve({ watchRebindV1: false });
    },
    handoffThread: (input: ThreadHandoffParams) => currentModelClient().handoffThread(input),
    inspectHarness: (...args: Parameters<RendererModelClient["inspectHarness"]>) =>
      currentModelClient().inspectHarness(...args),
    inspectCodexStatus: async (
      ...args: Parameters<NonNullable<RendererModelClient["inspectCodexStatus"]>>
    ) => {
      const client = settingsModelClient();
      if (!client.inspectCodexStatus) throw new Error("Codex status is unavailable");
      return client.inspectCodexStatus(...args);
    },
    codexInstallation: async (
      ...args: Parameters<NonNullable<RendererModelClient["codexInstallation"]>>
    ) => {
      const client = settingsModelClient();
      if (!client.codexInstallation) throw new Error("Codex version management is unavailable");
      return client.codexInstallation(...args);
    },
    inspectThread: (input: ThreadInspectionParams) => currentModelClient().inspectThread(input),
    usesIndependentNativeInference: async (input?: NativeInferenceTarget) => {
      const client = currentModelClient();
      return client.usesIndependentNativeInference
        ? client.usesIndependentNativeInference(input)
        : false;
    },
    inspectHarnessCommands: (input: HarnessCommandsInspectParams) =>
      currentModelClient().inspectHarnessCommands(input),
    inspectThreadCommands: (input: ThreadCommandsInspectParams) =>
      currentModelClient().inspectThreadCommands(input),
    executeThreadCommand: (input: ThreadCommandExecuteParams) =>
      currentModelClient().executeThreadCommand(input),
    inspectThreadUsage: (input: ThreadUsageInspectionParams) =>
      currentModelClient().inspectThreadUsage(input),
    subscribeThreadUsage: (listener: (update: ThreadUsageInspection) => void) =>
      usageSubscription.subscribe(listener),
    listThreadOwnership: (input: ThreadOwnershipListParams) =>
      currentModelClient().listThreadOwnership(input),
    selectThreadModel: (input: ThreadModelSelectParams) =>
      currentModelClient().selectThreadModel(input),
    selectThreadThinking: (input: ThreadThinkingSelectParams) =>
      currentModelClient().selectThreadThinking(input),
    selectThreadPermissionMode: (input: ThreadPermissionModeSelectParams) =>
      currentModelClient().selectThreadPermissionMode(input),
    checkUpdate: () => settingsModelClient().checkUpdate(),
    startUpdate: (params?: Parameters<RendererModelClient["startUpdate"]>[0]) =>
      settingsModelClient().startUpdate({ ...params, restartTarget: "desktop" }),
    readUpdateStatus: () => settingsModelClient().readUpdateStatus(),
    restartWhenIdle: async (
      params?: Parameters<NonNullable<RendererModelClient["restartWhenIdle"]>>[0],
    ) => {
      const client = settingsModelClient();
      if (!client.restartWhenIdle) {
        throw new Error("Restart when idle is unavailable");
      }
      return client.restartWhenIdle({ ...params, restartTarget: "desktop" });
    },
    cancelRestartWhenIdle: async () => {
      const client = settingsModelClient();
      if (!client.cancelRestartWhenIdle) {
        throw new Error("Cancel restart when idle is unavailable");
      }
      return client.cancelRestartWhenIdle();
    },
    readUpdateRecovery: async () => {
      const client = settingsModelClient();
      return (await client.readUpdateRecovery?.()) ?? null;
    },
    dismissUpdateRecovery: async () => {
      const client = settingsModelClient();
      return (await client.dismissUpdateRecovery?.()) ?? { dismissed: false };
    },
    readUpdatePreferences: async () => {
      const client = settingsModelClient();
      if (!client.readUpdatePreferences) {
        throw new Error("Update preferences are unavailable");
      }
      return client.readUpdatePreferences();
    },
    setUpdatePreferences: async (
      params: Parameters<NonNullable<RendererModelClient["setUpdatePreferences"]>>[0],
    ) => {
      const client = settingsModelClient();
      if (!client.setUpdatePreferences) {
        throw new Error("Update preferences are unavailable");
      }
      return client.setUpdatePreferences(params);
    },
    async getGitHubStarStatus() {
      const client = disposed ? null : clients.forHost("local");
      return (await client?.getGitHubStarStatus?.()) ?? { ghAvailable: false, starred: false };
    },
    async starGitHubRepository() {
      const client = disposed ? null : clients.forHost("local");
      return (await client?.starGitHubRepository?.()) ?? { ghAvailable: false, starred: false };
    },
    async getGitHubStarPrompt() {
      const client = disposed ? null : clients.forHost("local");
      return (
        (await client?.getGitHubStarPrompt?.()) ?? {
          ghAvailable: false,
          starred: false,
          showCard: false,
        }
      );
    },
    async sendGitHubStarPromptAction(params: GitHubStarPromptActionParams) {
      const client = disposed ? null : clients.forHost("local");
      return (
        (await client?.sendGitHubStarPromptAction?.(params)) ?? {
          ghAvailable: false,
          starred: false,
          showCard: false,
        }
      );
    },
    openWeb: async () => {
      const client = disposed ? null : clients.forHost("local");
      if (!client?.openWeb) throw new Error("The local Host is unavailable");
      return client.openWeb();
    },
    // The CodexHost window runs on this machine, so the local Host opens it.
    openDesktopShell: async () => {
      const client = disposed ? null : clients.forHost("local");
      if (!client?.openDesktopShell) throw new Error("The local Host is unavailable");
      return client.openDesktopShell();
    },
    // The console lives on this machine, so it is always opened through the local Host.
    openConsole: async () => {
      const client = disposed ? null : clients.forHost("local");
      if (!client?.openConsole) throw new Error("The codexhost console is unavailable");
      return client.openConsole();
    },
    inspectCodexAccountUsage: (
      input: Parameters<NonNullable<RendererModelClient["inspectCodexAccountUsage"]>>[0],
    ) => {
      const client = settingsModelClient();
      if (!client.inspectCodexAccountUsage) throw new Error("Codex Account Usage is unavailable");
      return client.inspectCodexAccountUsage(input);
    },
    consumeCodexResetCredit: (
      input: Parameters<NonNullable<RendererModelClient["consumeCodexResetCredit"]>>[0],
    ) => {
      const client = settingsModelClient();
      if (!client.consumeCodexResetCredit) {
        throw new Error("Codex reset card redemption is unavailable");
      }
      return client.consumeCodexResetCredit(input);
    },
    listHarnessAccountSources: () => {
      const client = settingsModelClient();
      if (!client.listHarnessAccountSources) {
        throw new Error("Harness account source discovery is unavailable");
      }
      return client.listHarnessAccountSources();
    },
    inspectHarnessAccount: (
      input: Parameters<NonNullable<RendererModelClient["inspectHarnessAccount"]>>[0],
    ) => {
      const client = settingsModelClient();
      if (!client.inspectHarnessAccount) {
        throw new Error("Harness account inspection is unavailable");
      }
      return client.inspectHarnessAccount(input);
    },
    listHarnessAccounts: (
      input?: Parameters<NonNullable<RendererModelClient["listHarnessAccounts"]>>[0],
    ) => {
      const client = settingsModelClient();
      if (!client.listHarnessAccounts) throw new Error("Harness account inspection is unavailable");
      return client.listHarnessAccounts(input);
    },
    credentialImports: (
      request: Parameters<NonNullable<RendererModelClient["credentialImports"]>>[0],
      targetHarnessId?: string,
    ) => {
      const client = settingsModelClient();
      if (!client.credentialImports) throw new Error("Credential imports are unavailable");
      return client.credentialImports(request, targetHarnessId);
    },
    harnessAuth: (params: Parameters<NonNullable<RendererModelClient["harnessAuth"]>>[0]) => {
      const client = settingsModelClient();
      if (!client.harnessAuth) throw new Error("Harness authentication is unavailable");
      return client.harnessAuth(params);
    },
    installation: (input: Parameters<NonNullable<RendererModelClient["installation"]>>[0]) => {
      const client = settingsModelClient();
      if (!client.installation) throw new Error("Harness installation is unavailable");
      return client.installation(input);
    },
    listCodexAccounts: () => settingsModelClient().listCodexAccounts(),
    refreshCodexAccounts: () => {
      const client = settingsModelClient();
      return client.refreshCodexAccounts?.() ?? client.listCodexAccounts();
    },
    subscribeCodexAccounts: (
      listener: Parameters<NonNullable<RendererModelClient["subscribeCodexAccounts"]>>[0],
    ) => {
      const client = settingsModelClient();
      if (!client.subscribeCodexAccounts) throw new Error("Codex Account updates are unavailable");
      return client.subscribeCodexAccounts(listener);
    },
    subscribeHarnessAccounts: (
      listener: Parameters<NonNullable<RendererModelClient["subscribeHarnessAccounts"]>>[0],
    ) => {
      // `settingsModelClient` also re-resolves the connection the subscription follows.
      const client = settingsModelClient();
      if (!client.subscribeHarnessAccounts) {
        throw new Error("Harness Account updates are unavailable");
      }
      return harnessAccountsSubscription.subscribe(listener);
    },
  });
  const forkControl = installRendererForkControl({
    getClient: () => modelControl,
    reportError: (error) => {
      console.error(
        "codexhost external Thread Fork failed",
        error instanceof Error ? error.name : "UnknownError",
      );
    },
  });
  const handoffControl = installRendererHandoffControl({
    getClient: () => (disposed ? null : modelControl),
    getHostId: (composer) => modelControl.currentHostId?.(composer) ?? null,
    resolveComposerThreadId: (composer) =>
      threadIdFromComposerModelTarget(findComposerModelTarget(composer)),
    mountTrigger: false,
    reportError: (error) => {
      console.error(
        "codexhost Thread Handoff failed",
        error instanceof Error ? error.name : "UnknownError",
      );
    },
  });

  const selectedPolicies = new Map<string, RendererDraftPrewarmPolicy>();
  const draftModels = createScopedDraftModelWriter();
  const deferredDraftCarriers = new Map<string, string>();
  const handleRoutingPolicyChange = (): void => {
    currentRequestRoute();
    handoffControl.refresh();
  };
  window.addEventListener("codexhost:draft-prewarm-policy-changed", handleRoutingPolicyChange);
  currentRequestRoute();

  const applyAgent: ApplyRendererDraftAgent = (
    agent,
    model,
    thinkingOptionId,
    permissionModeId,
    composer,
    { deferPrewarm = false, onNativeDefaultsRestored } = {},
  ): boolean => {
    if (disposed || (composer && isOrbitComposer(composer))) return false;
    const selection = modelSelectionForAgent(
      null,
      null,
      agent,
      model,
      thinkingOptionId,
      permissionModeId,
    );
    const carrier = selection?.model;
    if (carrier !== null && carrier !== undefined && typeof carrier !== "string") return false;
    const rejectDraftSwitch = (reason: string): false => {
      console.warn("codexhost draft Agent switch unavailable", { reason, agent });
      return false;
    };
    const route = window.__codexhostHostRoutingV1?.forComposer(composer);
    if (!route) return rejectDraftSwitch("draft-route-unavailable");
    try {
      const target = composer ? findComposerModelTarget(composer) : null;
      if (target?.[0] === "conversation") return true;
      if (target?.[0] !== "default" || typeof target[1] !== "string" || !composer)
        return agent === "codex" || rejectDraftSwitch("draft-identity-unavailable");
      const draftKey = target[1];
      const binding = findScopedDraftModelBinding(composer, draftKey);
      const deferred = deferredDraftCarriers.get(draftKey);
      if (!binding || !route.policy.scopedCreation) {
        return (
          (agent === "codex" && !draftModels.has(draftKey) && deferred === undefined) ||
          rejectDraftSwitch(binding ? "scoped-creation-unavailable" : "draft-writer-unverified")
        );
      }
      if (carrier && route.policy.requiresCreationMode && !binding.creationModes?.length)
        return rejectDraftSwitch("draft-submit-mode-unverified");
      const previous = deferred ?? draftModels.model(draftKey);
      // Register before changing the native draft. The role binding also marks the
      // committed mode after the switch, and again at submission.
      const policyChanged = route.policy.select(
        carrier ?? null,
        draftKey,
        binding.creationModes,
        deferPrewarm,
      );
      try {
        const defaults = draftModels.apply(
          draftKey,
          binding,
          deferPrewarm ? null : (carrier ?? null),
        );
        if (defaults) onNativeDefaultsRestored?.(defaults);
      } catch (error) {
        try {
          route.policy.select(previous, draftKey, binding.creationModes, deferred !== undefined);
        } catch (rollbackError) {
          console.warn("Could not restore draft routing", { draftKey, agent, rollbackError });
        }
        throw error;
      }
      if (deferPrewarm && carrier) deferredDraftCarriers.set(draftKey, carrier);
      else deferredDraftCarriers.delete(draftKey);
      if (policyChanged) {
        modelUpdates += 1;
        liveStatus.modelUpdates = modelUpdates;
      }
      selectedPolicies.set(route.hostId, route.policy);
    } catch {
      updateStatus("installing", "draft-routing-policy-unavailable", null);
      return rejectDraftSwitch("draft-routing-policy-unavailable");
    }
    return true;
  };
  return {
    status: liveStatus,
    modelControl,
    applyAgent,
    canOpenHandoff: (composer: Element, hostId?: string | null) =>
      handoffControl.canOpenForComposer(composer, hostId),
    openHandoff: (composer: Element, targetHarnessId?: string, anchor?: HTMLElement) =>
      handoffControl.openForComposer(composer, {
        ...(targetHarnessId === undefined ? {} : { targetHarnessId }),
        ...(anchor === undefined ? {} : { anchor }),
      }),
    dispose() {
      if (disposed) return;
      disposed = true;
      deferredDraftCarriers.clear();
      draftModels.dispose();
      window.removeEventListener(
        "codexhost:draft-prewarm-policy-changed",
        handleRoutingPolicyChange,
      );
      window.removeEventListener(REACT_FIBER_WALK_LIMIT_EVENT, onFiberWalkLimit);
      const cleanups = [
        ...[...selectedPolicies.values()].map((policy) => () => policy.select(null)),
        () => forkControl.dispose(),
        () => handoffControl.dispose(),
        ...[...groupSyncs.values()].map((stop) => () => stop()),
        () => clients.dispose(),
        () => usageSubscription.dispose(),
        () => harnessAccountsSubscription.dispose(),
        () => idleReleaseSync.dispose(),
        () => desktopProjectSync.dispose(),
        () => preferencesSync.dispose(),
      ];
      selectedPolicies.clear();
      for (const cleanup of cleanups) {
        try {
          cleanup();
        } catch {
          // Every owned resource must still be released if an external cleanup fails.
        }
      }
    },
  };
}
