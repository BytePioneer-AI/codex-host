import path from "node:path";

import { ArtifactsStoreError, type ArtifactsStore } from "@codexhost/mapping-store";
import {
  ARTIFACT_ERROR_CODES,
  ARTIFACT_INLINE_FILE_MAX_BYTES,
  artifactCreateUserParamsSchema,
  type ArtifactCreateUserParams,
  type ArtifactDetail,
  type ArtifactUserCreateKind,
} from "@codexhost/shared-contracts";

const DEFAULT_USER_CREATE_ENTRY_PATH: Readonly<Record<ArtifactUserCreateKind, string>> = {
  document: "document.md",
  diagram: "whiteboard.excalidraw",
  web: "index.html",
};

const ALLOWED_USER_CREATE_EXTENSIONS: Readonly<
  Record<ArtifactUserCreateKind, ReadonlySet<string>>
> = {
  document: new Set([".md", ".markdown"]),
  diagram: new Set([".excalidraw", ".mmd", ".mermaid", ".svg"]),
  web: new Set([".html", ".htm"]),
};

const ALLOWED_USER_CREATE_EXTENSIONS_LABEL: Readonly<Record<ArtifactUserCreateKind, string>> = {
  document: ".md, .markdown",
  diagram: ".excalidraw, .mmd, .mermaid, .svg",
  web: ".html, .htm",
};

export async function createUserArtifact(
  store: ArtifactsStore,
  params: ArtifactCreateUserParams,
): Promise<ArtifactDetail> {
  const parsed = artifactCreateUserParamsSchema.parse(params);
  const resolvedEntryPath = parsed.entryPath ?? DEFAULT_USER_CREATE_ENTRY_PATH[parsed.kind];
  const ext = path.posix.extname(resolvedEntryPath).toLowerCase();
  const allowedExtensions = ALLOWED_USER_CREATE_EXTENSIONS[parsed.kind];

  if (!allowedExtensions.has(ext)) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
      `Entry path "${resolvedEntryPath}" is not supported for user-created ${parsed.kind} artifact (allowed: ${ALLOWED_USER_CREATE_EXTENSIONS_LABEL[parsed.kind]})`,
      {
        kind: parsed.kind,
        entryPath: resolvedEntryPath,
      },
    );
  }

  const data = Buffer.from(parsed.content, "utf8");
  if (data.byteLength > ARTIFACT_INLINE_FILE_MAX_BYTES) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.INLINE_TOO_LARGE,
      `Artifact content for "${resolvedEntryPath}" (${data.byteLength} bytes) exceeds inline limit (${ARTIFACT_INLINE_FILE_MAX_BYTES} bytes)`,
      {
        path: resolvedEntryPath,
        byteLength: data.byteLength,
        maxInlineBytes: ARTIFACT_INLINE_FILE_MAX_BYTES,
      },
    );
  }

  return store.create({
    kind: parsed.kind,
    title: parsed.title,
    entryPath: resolvedEntryPath,
    projectPath: parsed.projectPath ?? null,
    authorKind: "user",
    note: parsed.note ?? null,
    files: [{ path: resolvedEntryPath, data }],
  });
}
