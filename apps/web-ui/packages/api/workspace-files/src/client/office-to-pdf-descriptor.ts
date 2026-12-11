/**
 * Lightweight browser-side Remote descriptor for `@deepseek-ai/dsh-office-to-pdf`.
 * Mounted lazily when the deferred sidebar workspace-files plugin activates.
 */

import type {
  TypertCodec,
  TypertRemoteContribution,
  TypertSchema,
} from "@deepseek-ai/dsh-typert-protocol";

const CLIENT_JSON_SCHEMA: TypertSchema = {
  parse: (value: unknown) => value,
};

const createClientJsonSchema = (): TypertSchema => CLIENT_JSON_SCHEMA;

const CLIENT_JSON_CODEC: TypertCodec = {
  mode: "strict",
  typeSymbol: "client-json",
  create: createClientJsonSchema,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Runtime binary result decoder for `officeToPdf/render`, strictly equivalent
 * to the generated `RenderedDocumentBytes` Zod schema without importing `zod`.
 */
export function decodeRenderedDocumentBytes(value: unknown): {
  readonly missingFonts: string[];
  readonly generation: string;
  readonly offset: number;
  readonly data: Uint8Array;
  readonly eof: boolean;
  readonly absolutePath: string;
  readonly version: string;
  readonly bytes?: number;
} {
  if (!isPlainObject(value)) {
    throw new TypeError("officeToPdf/render: expected object result");
  }
  const { missingFonts, generation, offset, data, eof, absolutePath, version, bytes } = value;
  if (
    !Array.isArray(missingFonts) ||
    !missingFonts.every((font): font is string => typeof font === "string") ||
    typeof generation !== "string" ||
    !isFiniteNumber(offset) ||
    !(data instanceof Uint8Array) ||
    typeof eof !== "boolean" ||
    typeof absolutePath !== "string" ||
    typeof version !== "string" ||
    (bytes !== undefined && !isFiniteNumber(bytes))
  ) {
    throw new TypeError("officeToPdf/render: invalid binary result payload");
  }
  const decoded = {
    missingFonts: [...missingFonts],
    generation,
    offset,
    data,
    eof,
    absolutePath,
    version,
  };
  return bytes === undefined ? decoded : { ...decoded, bytes };
}

/** Zero-Zod routing descriptor matching `generated/remote.js` for `remote.officeToPdf`. */
export const OFFICE_TO_PDF_CLIENT_REMOTE: TypertRemoteContribution = {
  package: "@deepseek-ai/dsh-office-to-pdf",
  descriptors: [
    {
      id: "@deepseek-ai/dsh-office-to-pdf#officeToPdf/generation",
      service: "officeToPdf",
      namespace: "officeToPdf",
      method: "generation",
      implementation: "getGeneration",
      invocation: { kind: "direct" },
      parameters: [],
      cancellation: { parameter: "signal" },
      result: CLIENT_JSON_CODEC,
    },
    {
      id: "@deepseek-ai/dsh-office-to-pdf#officeToPdf/render",
      service: "officeToPdf",
      namespace: "officeToPdf",
      method: "render",
      invocation: { kind: "direct" },
      parameters: [
        {
          name: "workspaceFileScope",
          wire: "workspaceFileScopeId",
          source: "lookup",
          lookup: "workspaceFileScope",
          codec: CLIENT_JSON_CODEC,
        },
        { name: "path", wire: "path", source: "json", codec: CLIENT_JSON_CODEC },
        { name: "priority", wire: "priority", source: "json", codec: CLIENT_JSON_CODEC },
      ],
      cancellation: { parameter: "signal" },
      result: {
        mode: "strict",
        typeSymbol: "@deepseek-ai/dsh-office-to-pdf/types#RenderedDocumentBytes",
        create: createClientJsonSchema,
        decode: decodeRenderedDocumentBytes,
      },
    },
  ],
};
