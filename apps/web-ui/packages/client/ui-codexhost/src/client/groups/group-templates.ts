/** Reusable Group Chat templates: preset members, leader, collaboration policy and initial shared memory. */
import { scopeRelayV2StorageKey } from "@deepseek-ai/dsh-client-store";
import {
  DEFAULT_GROUP_MAX_AGENT_HOPS,
  GROUP_MEMORY_BYTES_PER_KB,
  GROUP_MEMORY_DEFAULT_KB,
  GROUP_MEMORY_HARD_MAX_BYTES,
  GROUP_MEMORY_MIN_BYTES,
  MAX_GROUP_AGENT_HOPS,
  groupUtf8ByteLength,
  harnessModelRefKey,
  type GroupMemberConfigSnapshot,
  type GroupRoom,
  type HarnessPermissionModeId,
} from "@codexhost/shared-contracts";
import { copyGroupConfiguration, type GroupCreateSeed } from "./group-create-seed.ts";
import type { DraftMember } from "./group-editor-draft.ts";

const GROUP_TEMPLATES_STORAGE_KEY = "codexhost-group-templates-v1";

export interface GroupTemplateMember {
  readonly displayName: string;
  readonly harnessId: string;
  readonly roleSlug?: string | undefined;
  readonly roleSnapshot?: GroupRoom["members"][number]["roleSnapshot"] | undefined;
  /** Harness model selection key (converted by the editor on submit). */
  readonly model?: string | undefined;
  readonly thinkingOptionId?: string | undefined;
  readonly permissionModeId?: HarnessPermissionModeId | undefined;
  /** True when the user explicitly chose a permission (including explicit default with no id). */
  readonly permissionTouched?: boolean | undefined;
}

export type GroupTemplateSeed = Omit<
  GroupCreateSeed,
  "initialMemory" | "memoryMaxBytes" | "members"
> & {
  readonly members: readonly GroupTemplateMember[];
};

export interface GroupTemplate {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly seed: GroupTemplateSeed;
  /** Initial group shared memory written to a new room. */
  readonly memory: string;
  readonly memoryMaxBytes?: number | undefined;
}

export interface GroupTemplateInput {
  readonly id?: string | undefined;
  readonly name: string;
  readonly seed: GroupCreateSeed;
  readonly memory: string;
  readonly memoryMaxBytes?: number | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseTemplateMember(raw: unknown): GroupTemplateMember | null {
  if (!isRecord(raw)) return null;
  const displayName = optionalString(raw.displayName)?.trim();
  const harnessId = optionalString(raw.harnessId)?.trim();
  if (!displayName || !harnessId) return null;
  const roleSlug = optionalString(raw.roleSlug)?.trim();
  const roleSnapshot = isRecord(raw.roleSnapshot)
    ? (raw.roleSnapshot as GroupRoom["members"][number]["roleSnapshot"])
    : undefined;
  const model = optionalString(raw.model);
  const thinkingOptionId = optionalString(raw.thinkingOptionId);
  const permissionModeId = optionalString(raw.permissionModeId);
  const permissionTouched = raw.permissionTouched === true;
  return {
    displayName,
    harnessId,
    ...(roleSlug ? { roleSlug } : {}),
    ...(roleSnapshot ? { roleSnapshot } : {}),
    ...(model ? { model } : {}),
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
    ...(permissionModeId ? { permissionModeId: permissionModeId as HarnessPermissionModeId } : {}),
    ...(permissionTouched ? { permissionTouched: true } : {}),
  };
}

function parseSeed(raw: unknown): GroupTemplateSeed | null {
  if (!isRecord(raw) || !Array.isArray(raw.members)) return null;
  const parsedMembers = raw.members.map(parseTemplateMember);
  if (parsedMembers.length === 0 || parsedMembers.some((member) => member === null)) return null;
  const members = parsedMembers as GroupTemplateMember[];
  const leaderIndexRaw = typeof raw.leaderIndex === "number" ? raw.leaderIndex : -1;
  const leaderIndex =
    Number.isInteger(leaderIndexRaw) && leaderIndexRaw >= 0 && leaderIndexRaw < members.length
      ? leaderIndexRaw
      : -1;
  const unmentionedPolicy =
    raw.unmentionedPolicy === "last_speaker" || raw.unmentionedPolicy === "all"
      ? raw.unmentionedPolicy
      : "none";
  const unmentionedMemberIndex =
    raw.unmentionedMemberIndex === null
      ? null
      : typeof raw.unmentionedMemberIndex === "number" &&
          Number.isInteger(raw.unmentionedMemberIndex) &&
          raw.unmentionedMemberIndex >= 0 &&
          raw.unmentionedMemberIndex < members.length
        ? raw.unmentionedMemberIndex
        : undefined;
  const maxAgentHopsRaw = raw.maxAgentHops;
  const maxAgentHops =
    typeof maxAgentHopsRaw === "number" &&
    Number.isInteger(maxAgentHopsRaw) &&
    maxAgentHopsRaw >= 0 &&
    maxAgentHopsRaw <= MAX_GROUP_AGENT_HOPS
      ? maxAgentHopsRaw
      : DEFAULT_GROUP_MAX_AGENT_HOPS;
  return {
    title: optionalString(raw.title) ?? "",
    defaultCwd: optionalString(raw.defaultCwd) ?? "",
    leaderIndex,
    lightweightMode: raw.lightweightMode === true,
    ...(unmentionedMemberIndex === undefined ? {} : { unmentionedMemberIndex }),
    unmentionedPolicy,
    allowAgentMentions: raw.allowAgentMentions !== false,
    maxAgentHops,
    members,
  };
}

function parseTemplate(raw: unknown): GroupTemplate | null {
  if (!isRecord(raw)) return null;
  const id = optionalString(raw.id)?.trim();
  const name = optionalString(raw.name)?.trim();
  const seed = parseSeed(raw.seed);
  if (!id || !name || !seed) return null;
  const memory = optionalString(raw.memory) ?? "";
  const memoryMaxBytes = normalizeTemplateMemoryMaxBytes(
    typeof raw.memoryMaxBytes === "number" ? raw.memoryMaxBytes : undefined,
  );
  const now = new Date(0).toISOString();
  return {
    id,
    name,
    createdAt: optionalString(raw.createdAt) ?? now,
    updatedAt: optionalString(raw.updatedAt) ?? now,
    seed,
    memory,
    ...(memoryMaxBytes === undefined ? {} : { memoryMaxBytes }),
  };
}

/** Parse persisted templates; malformed JSON or entries degrade to an empty/partial list. */
export function parseGroupTemplates(raw: unknown): GroupTemplate[] {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  const list = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.templates)
      ? value.templates
      : null;
  if (list === null) return [];
  const seen = new Set<string>();
  const templates: GroupTemplate[] = [];
  for (const entry of list) {
    const template = parseTemplate(entry);
    if (!template) continue;
    if (seen.has(template.id)) continue;
    seen.add(template.id);
    templates.push(template);
  }
  return templates;
}

function templatesStorageKey(): string {
  return scopeRelayV2StorageKey(GROUP_TEMPLATES_STORAGE_KEY);
}

export function loadGroupTemplates(): GroupTemplate[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(templatesStorageKey());
    if (!raw) return [];
    return parseGroupTemplates(raw);
  } catch {
    return [];
  }
}

export function saveGroupTemplates(templates: readonly GroupTemplate[]): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    const key = templatesStorageKey();
    if (templates.length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(templates));
    }
    return true;
  } catch {
    return false;
  }
}

export function normalizeTemplateMemoryMaxBytes(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value);
  if (rounded < GROUP_MEMORY_MIN_BYTES || rounded > GROUP_MEMORY_HARD_MAX_BYTES) return undefined;
  return rounded;
}

/** Parse a memory limit input as KB (up to 3 decimals) whose byte value is within the schema range. */
export function parseTemplateMemoryMaxKb(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d{1,3})?$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  const bytes = Math.round(parsed * GROUP_MEMORY_BYTES_PER_KB);
  if (bytes < GROUP_MEMORY_MIN_BYTES || bytes > GROUP_MEMORY_HARD_MAX_BYTES) return null;
  return parsed;
}

export function memoryMaxKbToBytes(kb: number): number {
  return Math.round(kb * GROUP_MEMORY_BYTES_PER_KB);
}

export function memoryMaxBytesToKbInput(bytes: number | undefined): string {
  if (bytes === undefined) return "";
  return String(Number((bytes / GROUP_MEMORY_BYTES_PER_KB).toFixed(3)));
}

export interface TemplateMemoryLimitInput {
  readonly valid: boolean;
  readonly bytes?: number | undefined;
}

/** Validate a KB memory-limit input. Blank means "use the default" (valid, no bytes). */
export function parseTemplateMemoryLimitInput(raw: string): TemplateMemoryLimitInput {
  if (raw.trim().length === 0) return { valid: true };
  const kb = parseTemplateMemoryMaxKb(raw);
  if (kb === null) return { valid: false };
  return { valid: true, bytes: memoryMaxKbToBytes(kb) };
}

/** Preserve the exact original bytes when the KB input text was not edited. */
export function resolveTemplateMemoryLimit(
  raw: string,
  initialBytes: number | undefined,
  initialKb: string,
): TemplateMemoryLimitInput {
  if (initialBytes !== undefined && raw.trim() === initialKb.trim()) {
    return { valid: true, bytes: initialBytes };
  }
  return parseTemplateMemoryLimitInput(raw);
}

export function defaultTemplateMemoryLimitBytes(): number {
  return GROUP_MEMORY_DEFAULT_KB * GROUP_MEMORY_BYTES_PER_KB;
}

export type TemplateMemoryError = "tooLarge";

/** Check that template/initial shared memory fits the configured (or default 4 KB) byte limit. */
export function validateTemplateMemory(
  memory: string,
  memoryMaxBytes: number | undefined,
): TemplateMemoryError | null {
  const limit = memoryMaxBytes ?? defaultTemplateMemoryLimitBytes();
  return groupUtf8ByteLength(memory) > limit ? "tooLarge" : null;
}

function stripSeedExtras(seed: GroupCreateSeed): GroupTemplateSeed {
  const { initialMemory: _initialMemory, memoryMaxBytes: _memoryMaxBytes, ...rest } = seed;
  return {
    ...rest,
    members: rest.members.map((member) => ({
      displayName: member.displayName,
      harnessId: member.harnessId,
      ...(member.roleSlug ? { roleSlug: member.roleSlug } : {}),
      ...(member.roleSnapshot ? { roleSnapshot: member.roleSnapshot } : {}),
      ...(member.model ? { model: member.model } : {}),
      ...(member.thinkingOptionId ? { thinkingOptionId: member.thinkingOptionId } : {}),
      ...(member.permissionModeId ? { permissionModeId: member.permissionModeId } : {}),
      ...(member.permissionTouched ? { permissionTouched: true } : {}),
    })),
  };
}

/** Build a template write input from a form/room seed plus its initial shared memory. */
export function createTemplateDraftFromSeed(
  name: string,
  seed: GroupCreateSeed,
  memory: string,
  memoryMaxBytes?: number,
): GroupTemplateInput {
  const normalizedMax = normalizeTemplateMemoryMaxBytes(memoryMaxBytes);
  return {
    name: name.trim(),
    seed: stripSeedExtras(seed),
    memory,
    ...(normalizedMax === undefined ? {} : { memoryMaxBytes: normalizedMax }),
  };
}

function randomTemplateId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    /* fall through to timestamp id */
  }
  return `tpl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Create or update a template; a matching name (or explicit id) updates in place. */
export function upsertGroupTemplate(
  templates: readonly GroupTemplate[],
  input: GroupTemplateInput,
): GroupTemplate[] {
  const name = input.name.trim();
  if (name.length === 0 || input.seed.members.length === 0) return [...templates];
  const now = new Date().toISOString();
  const seed = stripSeedExtras(input.seed);
  const memoryMaxBytes = normalizeTemplateMemoryMaxBytes(input.memoryMaxBytes);
  const byId = input.id !== undefined ? templates.findIndex((item) => item.id === input.id) : -1;
  const byName = templates.findIndex((item) => item.name.trim() === name);
  const index = byId >= 0 ? byId : byName;
  if (index >= 0) {
    const existing = templates[index]!;
    const next: GroupTemplate = {
      id: existing.id,
      name,
      createdAt: existing.createdAt,
      updatedAt: now,
      seed,
      memory: input.memory,
      ...(memoryMaxBytes === undefined ? {} : { memoryMaxBytes }),
    };
    return templates.map((item, idx) => (idx === index ? next : item));
  }
  const created: GroupTemplate = {
    id: input.id ?? randomTemplateId(),
    name,
    createdAt: now,
    updatedAt: now,
    seed,
    memory: input.memory,
    ...(memoryMaxBytes === undefined ? {} : { memoryMaxBytes }),
  };
  return [...templates, created];
}

export function deleteGroupTemplate(
  templates: readonly GroupTemplate[],
  id: string,
): GroupTemplate[] {
  return templates.filter((item) => item.id !== id);
}

/** Expand a template into a fresh create seed for the New Group editor. */
export function templateToCreateSeed(template: GroupTemplate): GroupCreateSeed {
  const { seed } = template;
  return {
    ...seed,
    members: seed.members.map((member) => ({ ...member })),
    initialMemory: template.memory,
    ...(template.memoryMaxBytes === undefined ? {} : { memoryMaxBytes: template.memoryMaxBytes }),
  };
}

export function templateMemberToDraft(
  member: GroupTemplateMember,
  key: string,
  copyIndex: number,
): DraftMember {
  const kind = member.roleSlug ? "role" : "harness";
  return {
    key,
    copyIndex,
    kind,
    ...(member.roleSlug ? { roleSlug: member.roleSlug } : {}),
    ...(member.roleSnapshot ? { roleSnapshot: member.roleSnapshot } : {}),
    roleAvatar: member.roleSnapshot?.avatar,
    roleAccent: member.roleSnapshot?.accentColor,
    harnessId: member.harnessId,
    defaultName: member.displayName,
    displayName: member.displayName,
    ...(member.model ? { model: member.model } : {}),
    ...(member.thinkingOptionId ? { thinkingOptionId: member.thinkingOptionId } : {}),
    ...(member.permissionModeId ? { permissionModeId: member.permissionModeId } : {}),
    permissionTouched: member.permissionTouched === true || member.permissionModeId !== undefined,
    worktree: false,
  };
}

export interface TemplateDraftMemberLike {
  readonly kind: DraftMember["kind"];
  readonly harnessId?: string | undefined;
  readonly roleSlug?: string | undefined;
  readonly roleSnapshot?: GroupRoom["members"][number]["roleSnapshot"] | undefined;
  readonly displayName: string;
  readonly defaultName: string;
  readonly permissionTouched?: boolean | undefined;
  readonly model?: string | undefined;
  readonly thinkingOptionId?: string | undefined;
  readonly permissionModeId?: HarnessPermissionModeId | undefined;
}

/** Extract a template member from an editor draft row (fresh-session members only). */
export function templateMemberFromDraft(item: TemplateDraftMemberLike): GroupTemplateMember {
  const displayName = item.displayName.trim() || item.defaultName;
  const isRole = (item.kind === "role" || item.kind === "existing") && item.roleSlug !== undefined;
  return {
    displayName,
    harnessId: item.harnessId ?? "codex",
    ...(isRole ? { roleSlug: item.roleSlug } : {}),
    ...(isRole && item.roleSnapshot ? { roleSnapshot: item.roleSnapshot } : {}),
    ...(item.model ? { model: item.model } : {}),
    ...(item.thinkingOptionId ? { thinkingOptionId: item.thinkingOptionId } : {}),
    ...(item.permissionTouched === true && item.permissionModeId
      ? { permissionModeId: item.permissionModeId }
      : {}),
    ...(item.permissionTouched === true ? { permissionTouched: true } : {}),
  };
}

let cachedTemplates: readonly GroupTemplate[] | null = null;
const templateListeners = new Set<() => void>();
let storageListenerAttached = false;

function attachStorageListener(): void {
  if (storageListenerAttached || typeof window === "undefined") return;
  storageListenerAttached = true;
  try {
    window.addEventListener("storage", (event) => {
      if (event.key !== null && event.key !== templatesStorageKey()) return;
      cachedTemplates = loadGroupTemplates();
      for (const listener of templateListeners) listener();
    });
  } catch {
    /* ignore environments without window events */
  }
}

export function getGroupTemplatesSnapshot(): readonly GroupTemplate[] {
  attachStorageListener();
  if (cachedTemplates === null) cachedTemplates = loadGroupTemplates();
  return cachedTemplates;
}

export function subscribeGroupTemplates(listener: () => void): () => void {
  attachStorageListener();
  templateListeners.add(listener);
  return () => {
    templateListeners.delete(listener);
  };
}

function emitGroupTemplates(next: readonly GroupTemplate[]): void {
  cachedTemplates = next;
  for (const listener of templateListeners) listener();
}

export interface GroupTemplateMutationResult {
  readonly templates: readonly GroupTemplate[];
  readonly persisted: boolean;
}

/** Save against the latest storage state (not a stale tab snapshot), then persist and notify. */
export function saveGroupTemplate(input: GroupTemplateInput): GroupTemplateMutationResult {
  attachStorageListener();
  const latest = loadGroupTemplates();
  const next = upsertGroupTemplate(latest, input);
  const persisted = saveGroupTemplates(next);
  if (persisted) emitGroupTemplates(next);
  const snapshot = persisted ? next : latest;
  return { templates: snapshot, persisted };
}

export function removeGroupTemplate(id: string): GroupTemplateMutationResult {
  attachStorageListener();
  const latest = loadGroupTemplates();
  const next = deleteGroupTemplate(latest, id);
  const persisted = saveGroupTemplates(next);
  if (persisted) emitGroupTemplates(next);
  const snapshot = persisted ? next : latest;
  return { templates: snapshot, persisted };
}

/** Test helper: drop the in-memory snapshot so the next read reloads from storage. */
export function resetGroupTemplatesCache(): void {
  cachedTemplates = null;
}

export interface TemplateMemberConfig {
  readonly harnessId?: string | undefined;
  readonly model?: string | undefined;
  readonly thinkingOptionId?: string | undefined;
}

export type TemplateMemberConfigMap = Readonly<Record<string, TemplateMemberConfig>>;

/** Convert per-member live config snapshots into template member overrides keyed by memberId. */
export function templateMemberConfigFromSnapshots(
  snapshots: Readonly<Record<string, GroupMemberConfigSnapshot>>,
): TemplateMemberConfigMap {
  const result: Record<string, TemplateMemberConfig> = {};
  for (const [memberId, snapshot] of Object.entries(snapshots)) {
    const model = snapshot.effectiveModel ? harnessModelRefKey(snapshot.effectiveModel) : undefined;
    const thinkingOptionId = snapshot.effectiveThinkingOptionId;
    if (model || thinkingOptionId) {
      result[memberId] = {
        ...(snapshot.harnessId ? { harnessId: snapshot.harnessId } : {}),
        ...(model ? { model } : {}),
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
      };
    }
  }
  return result;
}

/** Overlay per-member model/thinking config onto a copied seed's active members by memberId. */
export function applyMemberConfigToSeed(
  seed: GroupCreateSeed,
  room: GroupRoom,
  config: TemplateMemberConfigMap | undefined,
): GroupCreateSeed {
  if (!config) return seed;
  const activeMembers = room.members.filter((member) => member.status !== "removed");
  let changed = false;
  const members = seed.members.map((member, index) => {
    const memberId = activeMembers[index]?.memberId;
    const override = memberId === undefined ? undefined : config[memberId];
    if (!override) return member;
    if (override.harnessId !== undefined && override.harnessId !== member.harnessId) return member;
    changed = true;
    return {
      ...member,
      ...(override.model ? { model: override.model } : {}),
      ...(override.thinkingOptionId ? { thinkingOptionId: override.thinkingOptionId } : {}),
    };
  });
  return changed ? { ...seed, members } : seed;
}

export interface CreateModalSeedOptions {
  readonly initialMemory?: string | undefined;
  readonly memoryMaxBytes?: number | undefined;
  readonly memberConfig?: TemplateMemberConfigMap | undefined;
}

/** Build the create-modal seed for an existing room, applying shared memory and member config overrides. */
export function buildRoomCreateSeed(
  room: GroupRoom,
  options?: CreateModalSeedOptions,
): GroupCreateSeed {
  const base = copyGroupConfiguration(room);
  const withConfig = applyMemberConfigToSeed(base, room, options?.memberConfig);
  const initialMemory = options?.initialMemory;
  const memoryMaxBytes = options?.memoryMaxBytes ?? room.memoryMaxBytes;
  return {
    ...withConfig,
    ...(initialMemory !== undefined && initialMemory.length > 0 ? { initialMemory } : {}),
    ...(memoryMaxBytes !== undefined ? { memoryMaxBytes } : {}),
  };
}
