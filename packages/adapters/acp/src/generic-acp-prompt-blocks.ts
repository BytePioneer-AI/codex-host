import type {
  Annotations,
  ContentBlock,
  EmbeddedResource,
  PromptCapabilities,
  ResourceLink,
} from "@agentclientprotocol/sdk";
import type { HostTextInput } from "@codexhost/harness-adapter";
import { GenericAcpError } from "./generic-acp-errors.js";

const IMAGE_DATA_URL_PATTERN = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]*)$/iu;
const AUDIO_DATA_URL_PATTERN = /^data:(audio\/[a-zA-Z0-9.+-]+);base64,([\s\S]*)$/iu;
const VALID_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

export type AcpPromptInputPart = HostTextInput | ContentBlock;

export interface CreateResourceLinkBlockOptions {
  readonly description?: string;
  readonly mimeType?: string;
  readonly size?: number;
  readonly title?: string;
  readonly annotations?: Annotations;
}

export type EmbeddedResourcePayload =
  string | { readonly text: string } | { readonly blob: string | Uint8Array };

export interface CreateEmbeddedResourceBlockOptions {
  readonly mimeType?: string;
  readonly annotations?: Annotations;
  /**
   * Optional capability check at construction time. `buildAcpPromptBlocks` also enforces
   * `promptCapabilities?.embeddedContext === true` on every `resource` block.
   */
  readonly promptCapabilities?: PromptCapabilities | null;
}

function normalizeBase64Payload(raw: string, label: string): string {
  const cleaned = raw.replace(/\s+/gu, "");
  if (cleaned.length === 0 || cleaned.length % 4 === 1 || !VALID_BASE64_PATTERN.test(cleaned)) {
    throw new GenericAcpError("invalidRequest", `Invalid base64 payload for ${label}`);
  }
  return cleaned;
}

function assertNonEmptyField(value: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || CONTROL_CHAR_PATTERN.test(value)) {
    throw new GenericAcpError(
      "invalidRequest",
      `${label} must be a non-empty string without control characters`,
    );
  }
  return value.trim();
}

function assertCapability(
  capabilities: PromptCapabilities | null | undefined,
  key: "image" | "audio" | "embeddedContext",
  label: string,
): void {
  if (capabilities?.[key] !== true) {
    throw new GenericAcpError(
      "unsupported",
      `This ACP agent does not advertise ${label} prompt support`,
    );
  }
}

/**
 * Creates a standard ACP `resource_link` content block (ACP v1 baseline capability).
 */
export function createResourceLinkBlock(
  uri: string,
  name: string,
  opts?: CreateResourceLinkBlockOptions,
): ResourceLink & { type: "resource_link" } {
  const cleanUri = assertNonEmptyField(uri, "resource_link.uri");
  const cleanName = assertNonEmptyField(name, "resource_link.name");
  if (opts?.size !== undefined && (!Number.isSafeInteger(opts.size) || opts.size < 0)) {
    throw new GenericAcpError(
      "invalidRequest",
      "resource_link.size must be a non-negative integer",
    );
  }
  return {
    type: "resource_link",
    uri: cleanUri,
    name: cleanName,
    ...(opts?.description !== undefined ? { description: opts.description } : {}),
    ...(opts?.mimeType !== undefined ? { mimeType: opts.mimeType } : {}),
    ...(opts?.size !== undefined ? { size: opts.size } : {}),
    ...(opts?.title !== undefined ? { title: opts.title } : {}),
    ...(opts?.annotations !== undefined ? { annotations: opts.annotations } : {}),
  };
}

/**
 * Creates a standard ACP embedded `resource` content block (`text` or base64 `blob`).
 * If `opts.promptCapabilities` is supplied, validates `embeddedContext === true` immediately.
 */
export function createEmbeddedResourceBlock(
  uri: string,
  textOrBlob: EmbeddedResourcePayload,
  opts?: CreateEmbeddedResourceBlockOptions,
): EmbeddedResource & { type: "resource" } {
  if (opts && "promptCapabilities" in opts) {
    assertCapability(opts.promptCapabilities, "embeddedContext", "embedded resource");
  }
  const cleanUri = assertNonEmptyField(uri, "resource.uri");
  const mimeTypeEntry = opts?.mimeType !== undefined ? { mimeType: opts.mimeType } : {};
  const annotationsEntry = opts?.annotations !== undefined ? { annotations: opts.annotations } : {};

  if (typeof textOrBlob === "string") {
    return {
      type: "resource",
      resource: { uri: cleanUri, text: textOrBlob, ...mimeTypeEntry },
      ...annotationsEntry,
    };
  }
  if ("text" in textOrBlob) {
    if (typeof textOrBlob.text !== "string") {
      throw new GenericAcpError("invalidRequest", "Embedded text resource must contain a string");
    }
    return {
      type: "resource",
      resource: { uri: cleanUri, text: textOrBlob.text, ...mimeTypeEntry },
      ...annotationsEntry,
    };
  }
  const blob =
    typeof textOrBlob.blob === "string"
      ? normalizeBase64Payload(textOrBlob.blob, "embedded resource blob")
      : Buffer.from(textOrBlob.blob).toString("base64");
  return {
    type: "resource",
    resource: { uri: cleanUri, blob, ...mimeTypeEntry },
    ...annotationsEntry,
  };
}

function convertTextInputPart(
  text: string,
  promptCapabilities: PromptCapabilities | null | undefined,
): ContentBlock {
  const trimmed = text.trim();
  const imageMatch = IMAGE_DATA_URL_PATTERN.exec(trimmed);
  if (imageMatch) {
    assertCapability(promptCapabilities, "image", "image");
    const mimeType = imageMatch[1]!.toLowerCase();
    const data = normalizeBase64Payload(imageMatch[2]!, `image (${mimeType})`);
    return { type: "image", mimeType, data };
  }

  const audioMatch = AUDIO_DATA_URL_PATTERN.exec(trimmed);
  if (audioMatch) {
    assertCapability(promptCapabilities, "audio", "audio");
    const mimeType = audioMatch[1]!.toLowerCase();
    const data = normalizeBase64Payload(audioMatch[2]!, `audio (${mimeType})`);
    return { type: "audio", mimeType, data };
  }

  return { type: "text", text };
}

/**
 * Converts `HostTextInput[]` (and optional structured ACP `ContentBlock` entries) into
 * standard ACP `ContentBlock[]`, strictly gating `image`, `audio`, and `resource` blocks
 * against the agent's advertised `PromptCapabilities`.
 */
export function buildAcpPromptBlocks(
  input: readonly AcpPromptInputPart[],
  promptCapabilities?: PromptCapabilities | null,
): ContentBlock[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new GenericAcpError("invalidRequest", "ACP prompt requires at least one content part");
  }

  const blocks: ContentBlock[] = [];
  for (const part of input) {
    switch (part.type) {
      case "text":
        blocks.push(convertTextInputPart(part.text, promptCapabilities));
        break;
      case "image":
        assertCapability(promptCapabilities, "image", "image");
        blocks.push({
          ...part,
          data: normalizeBase64Payload(part.data, `image (${part.mimeType})`),
        });
        break;
      case "audio":
        assertCapability(promptCapabilities, "audio", "audio");
        blocks.push({
          ...part,
          data: normalizeBase64Payload(part.data, `audio (${part.mimeType})`),
        });
        break;
      case "resource":
        assertCapability(promptCapabilities, "embeddedContext", "embedded resource");
        blocks.push(part);
        break;
      case "resource_link":
        blocks.push(part);
        break;
    }
  }
  return blocks;
}
