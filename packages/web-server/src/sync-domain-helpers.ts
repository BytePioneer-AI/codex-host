import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  agentRoleSchema,
  harnessDisplayEntriesSchema,
  type AgentRole,
  type HarnessDisplayEntries,
} from "@codexhost/shared-contracts";
import { z } from "zod";

export const SYNC_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const SYNC_SKILL_MAX_BYTES = 128 * 1024;
export const SYNC_SKILL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;

export type SyncAvatarExt = "png" | "jpg" | "jpeg" | "webp";

const AVATAR_CONTENT_TYPES: Record<SyncAvatarExt, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

export function atomicWriteFileSync(
  filePath: string,
  data: string | Uint8Array,
  mode = 0o600,
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${String(process.pid)}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, data, { mode, flag: "wx" });
    renameSync(temp, filePath);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function detectAvatarExtensionAndMime(
  bytes: Uint8Array,
  filename: string,
): { ext: SyncAvatarExt; contentType: string } | null {
  if (bytes.byteLength === 0 || bytes.byteLength > SYNC_AVATAR_MAX_BYTES) return null;
  const lower = filename.toLowerCase();
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    lower.endsWith(".png") &&
    buf.length >= 8 &&
    buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return { ext: "png", contentType: AVATAR_CONTENT_TYPES.png };
  }
  if (
    (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) &&
    buf.length >= 3 &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff
  ) {
    const ext = lower.endsWith(".jpeg") ? "jpeg" : "jpg";
    return { ext, contentType: AVATAR_CONTENT_TYPES[ext] };
  }
  if (
    lower.endsWith(".webp") &&
    buf.length >= 12 &&
    buf.toString("latin1", 0, 4) === "RIFF" &&
    buf.toString("latin1", 8, 12) === "WEBP"
  ) {
    return { ext: "webp", contentType: AVATAR_CONTENT_TYPES.webp };
  }
  return null;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseSingleYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === "string") return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return trimmed;
}

/** Parse simple YAML frontmatter used by `RoleStore` (`roles/*.md`). */
export function parseRoleMarkdown(
  text: string,
  slug: string,
  fallbackUpdatedAt: string,
): AgentRole | null {
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)(?:\r?\n)?/u.exec(text);
  if (!header) return null;
  const lines = (header[1] ?? "").split(/\r?\n/u);
  const metadata: Record<string, string> = {};

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const match = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/u.exec(line);
    if (!match) continue;
    const key = match[1]!;
    const rest = match[2] ?? "";
    if (rest === "|" || rest === "|-" || rest === ">" || rest === ">-") {
      const folded = rest.startsWith(">");
      const blockLines: string[] = [];
      let indent: number | undefined;
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1]!;
        if (nextLine.trim() === "") {
          blockLines.push("");
          i += 1;
          continue;
        }
        const leadingSpaces = /^([ \t]+)/u.exec(nextLine)?.[1]?.length ?? 0;
        if (leadingSpaces === 0) break;
        indent ??= leadingSpaces;
        blockLines.push(nextLine.slice(Math.min(indent, leadingSpaces)));
        i += 1;
      }
      while (blockLines.length > 0 && blockLines.at(-1) === "") blockLines.pop();
      metadata[key] = folded ? blockLines.join(" ") : blockLines.join("\n");
    } else {
      metadata[key] = parseSingleYamlScalar(rest);
    }
  }

  const instructions = text.slice(header[0].length);
  const parsed = agentRoleSchema.safeParse({
    updatedAt: fallbackUpdatedAt,
    ...metadata,
    slug,
    instructions,
  });
  return parsed.success ? parsed.data : null;
}

function formatYamlScalar(value: string): string {
  if (
    value === "" ||
    /[\r\n:#"'{}[\],&*!|>%@`\\]|^\s|\s$|^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/iu.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

export function serializeRoleMarkdown(role: AgentRole): string {
  const orderedEntries: Array<[string, string | undefined]> = [
    ["name", role.name],
    ["description", role.description],
    ["avatar", role.avatar],
    ["accentColor", role.accentColor],
    ["harnessId", role.harnessId],
    ["model", role.model],
    ["thinkingOptionId", role.thinkingOptionId],
    ["updatedAt", role.updatedAt],
  ];
  const yamlLines = orderedEntries
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([key, value]) => `${key}: ${formatYamlScalar(value)}`);
  return `---\n${yamlLines.join("\n")}\n---\n\n${role.instructions}`;
}

export const whitelistedFlatPreferencesSchema = z
  .object({
    language: z.string().trim().min(1).max(64).optional(),
    locale: z.string().trim().min(1).max(64).optional(),
    theme: z.enum(["light", "dark", "system"]).optional(),
    appearance: z.enum(["light", "dark", "system"]).optional(),
    fontSize: z.number().int().min(10).max(22).optional(),
    uiFont: z.string().max(100).optional(),
    codeFont: z.string().max(100).optional(),
    sidebarOrder: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(128)
          .refine((v) => !/[\\/]/u.test(v)),
      )
      .max(100)
      .optional(),
    navigationOrder: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(128)
          .refine((v) => !/[\\/]/u.test(v)),
      )
      .max(100)
      .optional(),
    compactMode: z.boolean().optional(),
  })
  .strip();

const SAFE_FONT_PATTERN = /^[^\u0000-\u001f\u007f;{},\\"'><]*$/u;

export const whitelistedUiSettingsSchema = z
  .object({
    "ui-theme": z
      .object({
        preference: z.enum(["light", "dark", "system"]).optional(),
        fontSize: z.number().int().min(10).max(22).optional(),
        uiFont: z.string().max(100).regex(SAFE_FONT_PATTERN).optional(),
        codeFont: z.string().max(100).regex(SAFE_FONT_PATTERN).optional(),
      })
      .strip()
      .optional(),
    locale: z
      .object({
        preference: z
          .string()
          .regex(/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u)
          .optional(),
      })
      .strip()
      .optional(),
    "ui-settings": z.object({ enabled: z.boolean().optional() }).strip().optional(),
    "ui-settings-general": z
      .object({ welcomeNoticeVersion: z.string().max(64).optional() })
      .strip()
      .optional(),
    "ui-conversation": z
      .object({
        busyEnter: z.enum(["queue", "steer"]).optional(),
        pasteMarkdownMode: z.enum(["rendered", "plain"]).optional(),
      })
      .strip()
      .optional(),
    "ui-chat": z
      .object({
        transcriptView: z
          .enum(["compact", "standard", "detailed", "verbose", "normal", "expanded"])
          .optional(),
        performanceUsage: z.enum(["compact", "detailed"]).optional(),
        linkOpening: z.enum(["sidebar", "new-tab"]).optional(),
      })
      .strip()
      .optional(),
    "ui-sidebar-browser": z
      .object({
        searchEngine: z.enum(["bing", "google", "baidu", "duckduckgo"]).optional(),
        addressOpening: z.enum(["sidebar", "new-tab"]).optional(),
      })
      .strip()
      .optional(),
  })
  .strip();

export type WhitelistedFlatPreferences = z.infer<typeof whitelistedFlatPreferencesSchema>;
export type WhitelistedUiSettings = z.infer<typeof whitelistedUiSettingsSchema>;

export interface SyncedPreferencesPayload {
  formatVersion: 1;
  updatedAt: string;
  preferences?: WhitelistedFlatPreferences | undefined;
  uiSettings?: WhitelistedUiSettings | undefined;
  harnessDisplayEntries?: HarnessDisplayEntries | undefined;
}

export const syncedPreferencesDocumentSchema = z.object({
  formatVersion: z.literal(1),
  updatedAt: z.iso.datetime(),
  preferences: whitelistedFlatPreferencesSchema.optional(),
  uiSettings: whitelistedUiSettingsSchema.optional(),
  harnessDisplayEntries: harnessDisplayEntriesSchema.optional(),
});

function pruneEmptyObject<T extends Record<string, unknown>>(obj: T): T | undefined {
  const entries = Object.entries(obj).filter(([, v]) => v !== undefined);
  return entries.length > 0 ? (Object.fromEntries(entries) as T) : undefined;
}

export function sanitizeFlatPreferences(raw: unknown): WhitelistedFlatPreferences | undefined {
  const parsed = whitelistedFlatPreferencesSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  return pruneEmptyObject(parsed.data);
}

export function sanitizeUiSettingsRecord(raw: unknown): WhitelistedUiSettings | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const extracted: Record<string, unknown> = {};
  for (const [ns, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (entry && typeof entry === "object" && !Array.isArray(entry) && "user" in entry) {
      extracted[ns] = (entry as { user?: unknown }).user;
    } else {
      extracted[ns] = entry;
    }
  }
  const parsed = whitelistedUiSettingsSchema.safeParse(extracted);
  if (!parsed.success) return undefined;
  const cleaned: Record<string, unknown> = {};
  for (const [ns, val] of Object.entries(parsed.data)) {
    if (val && typeof val === "object") {
      const pruned = pruneEmptyObject(val as Record<string, unknown>);
      if (pruned) cleaned[ns] = pruned;
    }
  }
  return Object.keys(cleaned).length > 0 ? (cleaned as WhitelistedUiSettings) : undefined;
}

export function readJsonSafe(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

export function validatePlainTextSkillContent(bytes: Uint8Array): string | null {
  if (bytes.byteLength === 0 || bytes.byteLength > SYNC_SKILL_MAX_BYTES) return null;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    if (bytes[i] === 0) return null;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}
