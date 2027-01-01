// SPDX-License-Identifier: LGPL-3.0-only
// Fixed model catalog and room session reference encoding for OpenAI Dots.

import {
  harnessModelCatalogSchema,
  harnessModelRefSchema,
  type HarnessModelCatalog,
  type HarnessModelRef,
} from "@codexhost/shared-contracts";

export const OPENAI_DOTS_DEFAULT_MODEL_ID = "openai-dots-default";
export const OPENAI_DOTS_DEFAULT_MODEL_LABEL = "OpenAI Dots";

export const OPENAI_DOTS_DEFAULT_MODEL_REF: HarnessModelRef = harnessModelRefSchema.parse({
  id: OPENAI_DOTS_DEFAULT_MODEL_ID,
});

export const OPENAI_DOTS_MODEL_CATALOG: HarnessModelCatalog = harnessModelCatalogSchema.parse({
  models: [{ ref: OPENAI_DOTS_DEFAULT_MODEL_REF, label: OPENAI_DOTS_DEFAULT_MODEL_LABEL }],
  defaultModel: OPENAI_DOTS_DEFAULT_MODEL_REF,
  thinkingOptions: [],
});

export interface ParsedDotsRoomSession {
  readonly dotId: string;
  readonly roomId: string;
}

export function formatRoomSessionId(dotId: string, roomId: string): string {
  return `room:${dotId}:${roomId}`;
}

export function parseDotsRoomSessionId(nativeSessionId: string): ParsedDotsRoomSession | null {
  const trimmed = nativeSessionId.trim();
  if (!trimmed.startsWith("room:")) return null;
  const rest = trimmed.slice("room:".length);
  const sepIndex = rest.indexOf(":");
  if (sepIndex <= 0) return null;
  const dotId = rest.slice(0, sepIndex).trim();
  const roomId = rest.slice(sepIndex + 1).trim();
  if (!dotId || !roomId) return null;
  return { dotId, roomId };
}
