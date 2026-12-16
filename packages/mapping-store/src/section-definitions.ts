import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, rename, rm, type FileHandle } from "node:fs/promises";

import { z } from "zod";

import { storedThreadSectionSchema, type StoredThreadSection } from "./section-placements.js";

/**
 * Local custom Thread section definitions owned by the Host.
 *
 * When the official Codex app-server is unavailable, the Host persists user-created
 * sections here and merges them with official sections whenever the official app-server
 * is available.
 */

export const storedSectionDefinitionsFileV1Schema = z
  .object({
    formatVersion: z.literal(1),
    sections: z.array(storedThreadSectionSchema),
  })
  .superRefine((file, context) => {
    const seen = new Set<string>();
    for (const [index, section] of file.sections.entries()) {
      if (!section.name.trim()) {
        context.addIssue({
          code: "custom",
          path: ["sections", index, "name"],
          message: "Thread section name must not be empty",
        });
      }
      if (seen.has(section.id)) {
        context.addIssue({
          code: "custom",
          path: ["sections", index, "id"],
          message: "Thread section definitions must have unique IDs",
        });
      }
      seen.add(section.id);
    }
  });

export interface SectionDefinitionPatch {
  name: string;
  appearance?: StoredThreadSection["appearance"];
}

export function parseSectionDefinitions(value: unknown): StoredThreadSection[] {
  return storedSectionDefinitionsFileV1Schema.parse(value).sections as StoredThreadSection[];
}

export async function readSectionDefinitionsFile(file: string): Promise<StoredThreadSection[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return [];
    throw error;
  }
  return parseSectionDefinitions(JSON.parse(text));
}

export async function writeSectionDefinitionsFile(
  file: string,
  sections: readonly StoredThreadSection[],
): Promise<StoredThreadSection[]> {
  const parsed = parseSectionDefinitions({ formatVersion: 1, sections });
  const temp = `${file}.tmp-${randomUUID()}`;
  let handle: FileHandle | null = null;
  try {
    handle = await open(temp, "wx", constants.S_IRUSR | constants.S_IWUSR);
    await handle.writeFile(
      `${JSON.stringify({ formatVersion: 1, sections: parsed }, null, 2)}\n`,
      "utf8",
    );
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temp, file);
    return parsed;
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}
