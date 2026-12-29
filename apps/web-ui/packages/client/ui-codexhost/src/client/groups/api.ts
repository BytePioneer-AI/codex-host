/**
 * Browser RPC client for `codexhost/groups/*` endpoints.
 * Mirrors `ui-model-selection/src/client/roles.ts` JSON `client-request` envelope format.
 */
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import type { ModelCatalog } from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { isPreOptimizedImageFile } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  GROUP_ATTACHMENT_RPC_MAX_BYTES,
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_CANCEL_WAKE_METHOD,
  GROUPS_STEER_WAKE_METHOD,
  GROUPS_CREATE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
  GROUPS_INSPECT_MEMBER_CONFIG_METHOD,
  GROUPS_INSPECT_USAGE_METHOD,
  GROUPS_COMPACT_MEMBER_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_OPEN_LOCAL_FILE_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_ATTACHMENT_IMAGE_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_RESET_MEMBER_METHOD,
  GROUPS_RESET_MEMBERS_METHOD,
  GROUPS_STOP_METHOD,
  GROUPS_UPDATE_MEMBER_CONFIG_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_UPDATE_METHOD,
  GROUPS_UPLOAD_ATTACHMENT_METHOD,
  sanitizeGroupAttachmentFilename,
} from "@codexhost/shared-contracts/group-chat";
import { ROLES_LIST_METHOD } from "@codexhost/shared-contracts/roles";
import type {
  AgentRole,
  HarnessInspection,
  HarnessPermissionMode,
  GroupAttachment,
  GroupsAddMemberParams,
  GroupsAddMemberResult,
  GroupsCancelWakeParams,
  GroupsCancelWakeResult,
  GroupsSteerWakeParams,
  GroupsSteerWakeResult,
  GroupsCompactMemberParams,
  GroupsCompactMemberResult,
  GroupsCreateParams,
  GroupsCreateResult,
  GroupsDeleteParams,
  GroupsDeleteResult,
  GroupsGetParams,
  GroupsGetResult,
  GroupsInspectCwdParams,
  GroupsInspectCwdResult,
  GroupsInspectMemberConfigParams,
  GroupsInspectMemberConfigResult,
  GroupsInspectUsageParams,
  GroupsInspectUsageResult,
  GroupsListParams,
  GroupsListResult,
  GroupsOpenLocalFileParams,
  GroupsOpenLocalFileResult,
  GroupsPostMessageParams,
  GroupsPostMessageResult,
  GroupsReadAttachmentImageParams,
  GroupsReadAttachmentImageResult,
  GroupsReadMemoryParams,
  GroupsReadMemoryResult,
  GroupsReadMessagesParams,
  GroupsReadMessagesResult,
  GroupsRebindMemberParams,
  GroupsRebindMemberResult,
  GroupsRemoveMemberParams,
  GroupsRemoveMemberResult,
  GroupsResetMemberParams,
  GroupsResetMemberResult,
  GroupsResetMembersResult,
  GroupsStopParams,
  GroupsStopResult,
  GroupsUpdateMemberConfigParams,
  GroupsUpdateMemberConfigResult,
  GroupsUpdateMemberParams,
  GroupsUpdateMemberResult,
  GroupsUpdateMemoryParams,
  GroupsUpdateMemoryResult,
  GroupsUpdateParams,
  GroupsUpdateResult,
  GroupsUploadAttachmentResult,
  RolesListResult,
} from "@codexhost/shared-contracts";

export const GROUP_REQUEST_TIMEOUT_MS = 15_000;

export type GroupRpcTransport = <TResult>(
  method: string,
  args: Record<string, unknown>,
) => Promise<TResult>;

let customTransport: GroupRpcTransport | undefined;
let attachmentsUploadEnabled = true;
const transportChangeListeners = new Set<() => void>();

/** Register a cleanup hook fired whenever the active Group Chat RPC transport changes. */
export function onGroupRpcTransportChange(listener: () => void): () => void {
  transportChangeListeners.add(listener);
  return () => {
    transportChangeListeners.delete(listener);
  };
}

/** Override the Group Chat RPC transport (e.g. Codex Desktop Host IPC instead of Web HTTP). */
export function setGroupRpcTransport(transport: GroupRpcTransport | undefined): void {
  if (customTransport === transport) return;
  customTransport = transport;
  for (const listener of [...transportChangeListeners]) {
    try {
      listener();
    } catch {
      // Ignore cleanup listener errors when swapping transports.
    }
  }
}

/** Whether a custom non-HTTP Group Chat RPC transport is installed. */
export function hasCustomGroupRpcTransport(): boolean {
  return customTransport !== undefined;
}

/** Enable or disable HTTP attachment uploads (disabled in hosts without Web upload routes). */
export function setGroupAttachmentsEnabled(enabled: boolean): void {
  attachmentsUploadEnabled = enabled;
}

export function isGroupAttachmentsEnabled(): boolean {
  return attachmentsUploadEnabled;
}

/** A failed Group Chat RPC, keeping the server's structured error code. */
export class GroupRequestError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "GroupRequestError";
  }
}

interface GroupCallOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal | undefined;
}

const READ_CALL_OPTIONS: GroupCallOptions = { timeoutMs: GROUP_REQUEST_TIMEOUT_MS };

/** Detect JSON-RPC `-32601` / `RendererMethodUnavailableError` from older Hosts. */
export function isUnsupportedRpcMethodError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("name" in error && error.name === "RendererMethodUnavailableError") return true;
  const code =
    "code" in error ? error.code : "jsonRpcCode" in error ? error.jsonRpcCode : undefined;
  return code === -32601;
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  if (typeof DOMException === "function") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function withAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(createAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function groupCall<TResult>(
  method: string,
  args: Record<string, unknown>,
  options?: GroupCallOptions,
): Promise<TResult> {
  options?.signal?.throwIfAborted();
  if (customTransport !== undefined) {
    return withAbortSignal(customTransport<TResult>(method, args), options?.signal);
  }
  const url = method.startsWith("codexhost/")
    ? `api/codexhost/${method.slice("codexhost/".length)}`
    : `api/${method}`;
  const timeoutMs = options?.timeoutMs;
  const controller =
    (timeoutMs !== undefined || options?.signal !== undefined) &&
    typeof AbortController === "function"
      ? new AbortController()
      : undefined;
  let timedOut = false;
  const externalSignal = options?.signal;
  const onExternalAbort = (): void => {
    controller?.abort(externalSignal?.reason);
  };
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer =
    controller === undefined || timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      ...(controller === undefined ? {} : { signal: controller.signal }),
      body: JSON.stringify({
        type: "client-request",
        rpcId: randomUUID(),
        method,
        payload: { args },
      }),
    });
    if (!response.ok) {
      throw new GroupRequestError(`HTTP ${String(response.status)}`, "http");
    }
    const envelope = (await response.json()) as {
      result:
        { ok: true; value: TResult } | { ok: false; error: { message: string; code: string } };
    };
    if (!envelope.result.ok) {
      throw new GroupRequestError(envelope.result.error.message, envelope.result.error.code);
    }
    return envelope.result.value;
  } catch (error: unknown) {
    if (timedOut) {
      throw new GroupRequestError("Group Chat request timed out.", "timeout");
    }
    throw error;
  } finally {
    externalSignal?.removeEventListener("abort", onExternalAbort);
    if (timer !== undefined) clearTimeout(timer);
  }
}

const UPLOAD_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const IMAGE_EXT_TO_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};
const GROUP_PHOTO_MAX_LONG_EDGE = 8192;
const GROUP_PHOTO_PIXEL_BUDGET = 6_600_000;
const GROUP_PHOTO_COMPRESS_BYTES = 4 * 1024 * 1024;
const GROUP_JPEG_QUALITY = 0.92;
const GROUP_WEBP_QUALITY = 0.94;

function resolveDeclaredImageMime(file: File): string | undefined {
  const raw = file.type.trim().toLowerCase();
  if (raw === "image/jpg") return "image/jpeg";
  if (UPLOAD_IMAGE_MIMES.has(raw)) return raw;
  return undefined;
}

function resolveImageMime(file: File): string | undefined {
  const declared = resolveDeclaredImageMime(file);
  if (declared !== undefined) return declared;
  const extMatch = /\.[^.\s]+$/u.exec(file.name.toLowerCase());
  if (extMatch) return IMAGE_EXT_TO_MIME[extMatch[0]];
  return undefined;
}

// Multiple of 3 and safely below V8's Function.prototype.apply argument cap.
const BASE64_CHUNK_BYTES = 15_360;

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += BASE64_CHUNK_BYTES) {
    const chunk = bytes.subarray(offset, Math.min(offset + BASE64_CHUNK_BYTES, bytes.byteLength));
    parts.push(btoa(String.fromCharCode.apply(null, chunk as unknown as number[])));
  }
  return parts.join("");
}

async function readBlobBytes(blob: Blob, signal?: AbortSignal): Promise<Uint8Array> {
  signal?.throwIfAborted();
  if (typeof blob.arrayBuffer === "function") {
    const buffer = await withAbortSignal(blob.arrayBuffer(), signal);
    signal?.throwIfAborted();
    return new Uint8Array(buffer);
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    const cleanup = (): void => {
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      cleanup();
      try {
        reader.abort();
      } catch {
        // Ignore abort errors on completed FileReader instances.
      }
      reject(signal ? createAbortError(signal) : new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    reader.onload = () => {
      cleanup();
      resolve(new Uint8Array(reader.result as ArrayBuffer));
    };
    reader.onerror = () => {
      cleanup();
      reject(reader.error ?? new Error("Failed to read attachment bytes"));
    };
    reader.readAsArrayBuffer(blob);
  });
}

async function encodeGroupCanvasBlob(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  mime: string,
  quality?: number,
): Promise<Blob | null> {
  try {
    if ("convertToBlob" in canvas && typeof canvas.convertToBlob === "function") {
      return await canvas.convertToBlob(
        quality === undefined ? { type: mime } : { type: mime, quality },
      );
    }
    const htmlCanvas = canvas as HTMLCanvasElement;
    return await new Promise<Blob | null>((resolve) => htmlCanvas.toBlob(resolve, mime, quality));
  } catch {
    return null;
  }
}

async function prepareImageForUpload(
  file: File,
): Promise<{ readonly file: File; readonly mime?: string }> {
  const rawType = file.type.trim().toLowerCase();
  const knownMime = resolveImageMime(file);
  if (isPreOptimizedImageFile(file) && file.size <= GROUP_ATTACHMENT_RPC_MAX_BYTES) {
    return knownMime ? { file, mime: knownMime } : { file };
  }
  const isHeic =
    rawType === "image/heic" || rawType === "image/heif" || /\.(?:heic|heif)$/iu.test(file.name);
  const isPhotoMime =
    knownMime === "image/jpeg" || knownMime === "image/png" || knownMime === "image/webp";
  const isConvertible = isHeic || isPhotoMime;

  if (!isConvertible || typeof createImageBitmap !== "function") {
    return knownMime ? { file, mime: knownMime } : { file };
  }
  let bitmap: ImageBitmap | null = null;
  let canvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const longest = Math.max(bitmap.width, bitmap.height, 1);
    const pixels = Math.max(1, bitmap.width * bitmap.height);
    let scale = 1;
    if (longest > GROUP_PHOTO_MAX_LONG_EDGE) {
      scale = Math.min(scale, GROUP_PHOTO_MAX_LONG_EDGE / longest);
    }
    if (pixels > GROUP_PHOTO_PIXEL_BUDGET) {
      scale = Math.min(scale, Math.sqrt(GROUP_PHOTO_PIXEL_BUDGET / pixels));
    }
    if (!isHeic && scale >= 1 && file.size <= GROUP_PHOTO_COMPRESS_BYTES) {
      return knownMime ? { file, mime: knownMime } : { file };
    }
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    if (
      typeof OffscreenCanvas === "function" &&
      typeof OffscreenCanvas.prototype.convertToBlob === "function"
    ) {
      canvas = new OffscreenCanvas(width, height);
    } else if (typeof document !== "undefined" && typeof document.createElement === "function") {
      const htmlCanvas = document.createElement("canvas");
      htmlCanvas.width = width;
      htmlCanvas.height = height;
      canvas = htmlCanvas;
    } else {
      return knownMime ? { file, mime: knownMime } : { file };
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return knownMime ? { file, mime: knownMime } : { file };
    ctx.imageSmoothingEnabled = true;
    if ("imageSmoothingQuality" in ctx) {
      ctx.imageSmoothingQuality = "high";
    }
    ctx.drawImage(bitmap, 0, 0, width, height);

    let blob: Blob | null = null;
    let targetMime: string = "image/jpeg";
    if (knownMime === "image/png" || knownMime === "image/webp") {
      const webp = await encodeGroupCanvasBlob(canvas, "image/webp", GROUP_WEBP_QUALITY);
      if (webp !== null && webp.type === "image/webp" && webp.size > 0 && webp.size < file.size) {
        blob = webp;
        targetMime = "image/webp";
      } else if (scale < 1) {
        const png =
          webp !== null && webp.type === "image/png"
            ? webp
            : await encodeGroupCanvasBlob(canvas, "image/png");
        if (png !== null && png.type === "image/png" && png.size > 0 && png.size < file.size) {
          blob = png;
          targetMime = "image/png";
        }
      }
    } else {
      const jpeg = await encodeGroupCanvasBlob(canvas, "image/jpeg", GROUP_JPEG_QUALITY);
      if (
        jpeg !== null &&
        jpeg.type === "image/jpeg" &&
        jpeg.size > 0 &&
        (isHeic || jpeg.size < file.size)
      ) {
        blob = jpeg;
        targetMime = "image/jpeg";
      }
    }
    if (!blob) {
      return knownMime ? { file, mime: knownMime } : { file };
    }
    const nextExt =
      targetMime === "image/webp" ? ".webp" : targetMime === "image/png" ? ".png" : ".jpg";
    const nextName = file.name
      ? `${file.name.replace(/\.[^.]*$/u, "")}${nextExt}`
      : `photo${nextExt}`;
    return {
      file: new File([blob], nextName, { type: targetMime, lastModified: file.lastModified }),
      mime: targetMime,
    };
  } catch {
    return knownMime ? { file, mime: knownMime } : { file };
  } finally {
    if (canvas !== null) {
      canvas.width = 0;
      canvas.height = 0;
    }
    bitmap?.close();
  }
}

export function isDirectGroupAttachmentId(attachmentId: string): boolean {
  return attachmentId.startsWith("web-file:") || attachmentId.startsWith("web-image:");
}

export function canUploadGroupAttachments(room: {
  readonly remote?: { readonly attachments?: boolean } | undefined;
}): boolean {
  if (!isGroupAttachmentsEnabled()) return false;
  return room.remote === undefined || room.remote.attachments === true;
}

export function groupAttachmentImageUrl(attachmentId: string, roomId?: string): string {
  const params = new URLSearchParams({ id: attachmentId });
  if (roomId !== undefined) params.set("roomId", roomId);
  return `api/codexhost/groups/image?${params.toString()}`;
}

export function groupAttachmentDownloadUrl(
  attachmentId: string,
  options?: { readonly roomId?: string; readonly name?: string },
): string {
  const params = new URLSearchParams({ id: attachmentId });
  if (options?.roomId !== undefined) params.set("roomId", options.roomId);
  if (options?.name !== undefined) params.set("name", options.name);
  return `api/codexhost/groups/download?${params.toString()}`;
}

export function formatAttachmentBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function uploadGroupAttachment(
  roomId: string,
  rawFile: File,
  options?: { readonly signal?: AbortSignal | undefined },
): Promise<GroupAttachment> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const { file, mime } = await prepareImageForUpload(rawFile);
  signal?.throwIfAborted();
  const uploadTransport = customTransport;
  if (uploadTransport !== undefined) {
    const maxMiB = Math.round(GROUP_ATTACHMENT_RPC_MAX_BYTES / (1024 * 1024));
    if (file.size > GROUP_ATTACHMENT_RPC_MAX_BYTES) {
      throw new GroupRequestError(
        `Attachment exceeds the ${String(maxMiB)} MiB Desktop upload limit (${formatAttachmentBytes(file.size)}).`,
        "attachment_too_large",
      );
    }
    const bytes = await readBlobBytes(file, signal);
    if (bytes.byteLength > GROUP_ATTACHMENT_RPC_MAX_BYTES) {
      throw new GroupRequestError(
        `Attachment exceeds the ${String(maxMiB)} MiB Desktop upload limit (${formatAttachmentBytes(bytes.byteLength)}).`,
        "attachment_too_large",
      );
    }
    const dataBase64 = bytesToBase64(bytes);
    const trimmedName = file.name.trim();
    const safeName =
      trimmedName.length === 0
        ? undefined
        : trimmedName.length <= 256
          ? trimmedName
          : sanitizeGroupAttachmentFilename(trimmedName);
    // Only send `mediaType` when declared by the File/Blob (or canvas conversion), never when
    // guessed solely from a filename extension, so host-runtime can safely downgrade forged files.
    const declaredMime = resolveDeclaredImageMime(file);
    try {
      const result = await withAbortSignal(
        uploadTransport<GroupsUploadAttachmentResult>(GROUPS_UPLOAD_ATTACHMENT_METHOD, {
          roomId,
          ...(safeName !== undefined ? { name: safeName } : {}),
          ...(declaredMime !== undefined ? { mediaType: declaredMime } : {}),
          dataBase64,
        }),
        signal,
      );
      return result.attachment;
    } catch (error: unknown) {
      if (isUnsupportedRpcMethodError(error)) {
        throw new GroupRequestError(
          "This Host version does not support Desktop Group Chat attachment uploads yet. Update CodexHost and try again.",
          "method_unavailable",
        );
      }
      if (error instanceof GroupRequestError) throw error;
      if (error instanceof Error && error.name === "AbortError") throw error;
      throw new GroupRequestError(
        error instanceof Error && error.message ? error.message : String(error),
        "upload",
      );
    }
  }
  const params = new URLSearchParams({
    roomId,
    ...(file.name ? { name: file.name } : {}),
    ...(mime ? { imageMediaType: mime } : {}),
  });
  const response = await fetch(`api/codexhost/groups/upload?${params.toString()}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/octet-stream" },
    ...(signal === undefined ? {} : { signal }),
    body: file,
  });
  const body = (await response.json().catch(() => null)) as
    | { ok: true; value: GroupAttachment }
    | { ok: false; error?: { message?: string; code?: string } }
    | null;
  if (!response.ok || !body || !body.ok) {
    throw new GroupRequestError(
      body && !body.ok && body.error?.message
        ? body.error.message
        : `HTTP ${String(response.status)}`,
      body && !body.ok && body.error?.code ? body.error.code : "upload",
    );
  }
  return body.value;
}

const GROUP_MODEL_CATALOG_CACHE_TTL_MS = 30_000;
const groupModelCatalogCache = new Map<
  string,
  { readonly value: ModelCatalog; readonly expiresAt: number }
>();
const groupModelCatalogInFlight = new Map<string, Promise<ModelCatalog>>();
let groupModelCatalogGeneration = 0;
const groupModelCatalogHostGenerations = new Map<string, number>();

function groupModelCatalogKey(hostId: string, harnessId?: string): string {
  return `${hostId}\0${harnessId ?? ""}`;
}

export function clearGroupModelCatalogCache(hostId?: string): void {
  if (hostId === undefined) {
    groupModelCatalogGeneration += 1;
    groupModelCatalogHostGenerations.clear();
    groupModelCatalogCache.clear();
    groupModelCatalogInFlight.clear();
    return;
  }
  groupModelCatalogHostGenerations.set(
    hostId,
    (groupModelCatalogHostGenerations.get(hostId) ?? 0) + 1,
  );
  const prefix = `${hostId}\0`;
  const refreshPrefix = `refresh\0${prefix}`;
  for (const key of groupModelCatalogCache.keys()) {
    if (key.startsWith(prefix)) groupModelCatalogCache.delete(key);
  }
  for (const key of groupModelCatalogInFlight.keys()) {
    if (key.startsWith(prefix) || key.startsWith(refreshPrefix)) {
      groupModelCatalogInFlight.delete(key);
    }
  }
}

export const groupsApi = {
  list(
    params: GroupsListParams = {},
    options?: { readonly signal?: AbortSignal | undefined },
  ): Promise<GroupsListResult> {
    return groupCall<GroupsListResult>(GROUPS_LIST_METHOD, params, {
      ...READ_CALL_OPTIONS,
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    });
  },
  get(params: GroupsGetParams): Promise<GroupsGetResult> {
    return groupCall<GroupsGetResult>(GROUPS_GET_METHOD, params, READ_CALL_OPTIONS);
  },
  create(params: GroupsCreateParams): Promise<GroupsCreateResult> {
    return groupCall<GroupsCreateResult>(GROUPS_CREATE_METHOD, params);
  },
  update(params: GroupsUpdateParams): Promise<GroupsUpdateResult> {
    return groupCall<GroupsUpdateResult>(GROUPS_UPDATE_METHOD, params);
  },
  stop(params: GroupsStopParams): Promise<GroupsStopResult> {
    return groupCall<GroupsStopResult>(GROUPS_STOP_METHOD, params, READ_CALL_OPTIONS);
  },
  steerWake(params: GroupsSteerWakeParams): Promise<GroupsSteerWakeResult> {
    return groupCall<GroupsSteerWakeResult>(GROUPS_STEER_WAKE_METHOD, params);
  },
  cancelWake(params: GroupsCancelWakeParams): Promise<GroupsCancelWakeResult> {
    return groupCall<GroupsCancelWakeResult>(GROUPS_CANCEL_WAKE_METHOD, params, READ_CALL_OPTIONS);
  },
  delete(params: GroupsDeleteParams): Promise<GroupsDeleteResult> {
    return groupCall<GroupsDeleteResult>(GROUPS_DELETE_METHOD, params);
  },
  addMember(params: GroupsAddMemberParams): Promise<GroupsAddMemberResult> {
    return groupCall<GroupsAddMemberResult>(GROUPS_ADD_MEMBER_METHOD, params);
  },
  updateMember(params: GroupsUpdateMemberParams): Promise<GroupsUpdateMemberResult> {
    return groupCall<GroupsUpdateMemberResult>(GROUPS_UPDATE_MEMBER_METHOD, params);
  },
  removeMember(params: GroupsRemoveMemberParams): Promise<GroupsRemoveMemberResult> {
    return groupCall<GroupsRemoveMemberResult>(GROUPS_REMOVE_MEMBER_METHOD, params);
  },
  rebindMember(params: GroupsRebindMemberParams): Promise<GroupsRebindMemberResult> {
    return groupCall<GroupsRebindMemberResult>(GROUPS_REBIND_MEMBER_METHOD, params);
  },
  resetMember(params: GroupsResetMemberParams): Promise<GroupsResetMemberResult> {
    return groupCall<GroupsResetMemberResult>(GROUPS_RESET_MEMBER_METHOD, params);
  },
  resetMembers(roomId: string): Promise<GroupsResetMembersResult> {
    return groupCall<GroupsResetMembersResult>(GROUPS_RESET_MEMBERS_METHOD, { roomId });
  },
  postMessage(params: GroupsPostMessageParams): Promise<GroupsPostMessageResult> {
    return groupCall<GroupsPostMessageResult>(GROUPS_POST_MESSAGE_METHOD, params);
  },
  readMessages(params: GroupsReadMessagesParams): Promise<GroupsReadMessagesResult> {
    return groupCall<GroupsReadMessagesResult>(
      GROUPS_READ_MESSAGES_METHOD,
      params,
      READ_CALL_OPTIONS,
    );
  },
  readMemory(params: GroupsReadMemoryParams): Promise<GroupsReadMemoryResult> {
    return groupCall<GroupsReadMemoryResult>(GROUPS_READ_MEMORY_METHOD, params, READ_CALL_OPTIONS);
  },
  updateMemory(params: GroupsUpdateMemoryParams): Promise<GroupsUpdateMemoryResult> {
    return groupCall<GroupsUpdateMemoryResult>(GROUPS_UPDATE_MEMORY_METHOD, params);
  },
  async inspectPermissions(
    harnessId: string,
    cwd: string,
    refresh: boolean,
    hostId?: string,
  ): Promise<readonly HarnessPermissionMode[] | undefined> {
    const inspection = await groupCall<HarnessInspection>(
      "codexhost/harness/inspect",
      {
        harnessId,
        ...(cwd ? { cwd } : {}),
        ...(refresh ? { refresh: true } : {}),
        ...(hostId ? { hostId } : {}),
      },
      READ_CALL_OPTIONS,
    );
    return inspection.status === "ready" ? (inspection.permissionModes?.modes ?? []) : undefined;
  },
  async loadModelCatalog(
    hostId: string,
    options?: { readonly refresh?: boolean; readonly harnessId?: string },
  ): Promise<ModelCatalog> {
    const refresh = options?.refresh === true;
    const key = groupModelCatalogKey(hostId, options?.harnessId);
    if (!refresh) {
      const cached = groupModelCatalogCache.get(key);
      if (cached !== undefined && Date.now() < cached.expiresAt) {
        return cached.value;
      }
      const pending = groupModelCatalogInFlight.get(key);
      if (pending !== undefined) return pending;
    } else {
      groupModelCatalogCache.delete(key);
    }
    const flightKey = refresh ? `refresh\0${key}` : key;
    const existingRefresh = refresh ? groupModelCatalogInFlight.get(flightKey) : undefined;
    if (existingRefresh !== undefined) return existingRefresh;

    const generation = groupModelCatalogGeneration;
    const hostGeneration = groupModelCatalogHostGenerations.get(hostId) ?? 0;
    const flight = (async (): Promise<ModelCatalog> => {
      try {
        const value = await groupCall<ModelCatalog>(
          "session/modelCatalog",
          {
            hostId,
            ...(refresh ? { refresh: true } : {}),
            ...(options?.harnessId ? { harnessId: options.harnessId } : {}),
          },
          READ_CALL_OPTIONS,
        );
        if (
          generation === groupModelCatalogGeneration &&
          (groupModelCatalogHostGenerations.get(hostId) ?? 0) === hostGeneration &&
          groupModelCatalogInFlight.get(flightKey) === flight
        ) {
          groupModelCatalogCache.set(key, {
            value,
            expiresAt: Date.now() + GROUP_MODEL_CATALOG_CACHE_TTL_MS,
          });
        }
        return value;
      } catch (error) {
        if (error instanceof GroupRequestError && error.code === "host/no-harness") {
          return {
            groups: [],
            routableProviders: [],
            failures: [],
            notInstalled: [],
          };
        }
        throw error;
      }
    })().finally(() => {
      if (groupModelCatalogInFlight.get(flightKey) === flight) {
        groupModelCatalogInFlight.delete(flightKey);
      }
    });
    groupModelCatalogInFlight.set(flightKey, flight);
    return flight;
  },
  async listRoles(hostId: string, locale?: string): Promise<readonly AgentRole[]> {
    const result = await groupCall<RolesListResult>(
      ROLES_LIST_METHOD,
      {
        hostId,
        ...(locale ? { locale } : {}),
      },
      READ_CALL_OPTIONS,
    );
    return result.roles;
  },
  inspectCwd(params: GroupsInspectCwdParams): Promise<GroupsInspectCwdResult> {
    return groupCall<GroupsInspectCwdResult>(GROUPS_INSPECT_CWD_METHOD, params, READ_CALL_OPTIONS);
  },
  inspectMemberConfig(
    params: GroupsInspectMemberConfigParams,
  ): Promise<GroupsInspectMemberConfigResult> {
    return groupCall<GroupsInspectMemberConfigResult>(
      GROUPS_INSPECT_MEMBER_CONFIG_METHOD,
      params,
      READ_CALL_OPTIONS,
    );
  },
  updateMemberConfig(
    params: GroupsUpdateMemberConfigParams,
  ): Promise<GroupsUpdateMemberConfigResult> {
    return groupCall<GroupsUpdateMemberConfigResult>(
      GROUPS_UPDATE_MEMBER_CONFIG_METHOD,
      params,
      READ_CALL_OPTIONS,
    );
  },
  inspectUsage(params: GroupsInspectUsageParams): Promise<GroupsInspectUsageResult> {
    return groupCall<GroupsInspectUsageResult>(
      GROUPS_INSPECT_USAGE_METHOD,
      params,
      READ_CALL_OPTIONS,
    );
  },
  compactMember(params: GroupsCompactMemberParams): Promise<GroupsCompactMemberResult> {
    return groupCall<GroupsCompactMemberResult>(GROUPS_COMPACT_MEMBER_METHOD, params);
  },
  readAttachmentImage(
    params: GroupsReadAttachmentImageParams,
    options?: { readonly signal?: AbortSignal | undefined },
  ): Promise<GroupsReadAttachmentImageResult> {
    return groupCall<GroupsReadAttachmentImageResult>(GROUPS_READ_ATTACHMENT_IMAGE_METHOD, params, {
      ...READ_CALL_OPTIONS,
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    });
  },
  async openLocalFile(
    params: GroupsOpenLocalFileParams,
    options?: { readonly signal?: AbortSignal | undefined },
  ): Promise<GroupsOpenLocalFileResult> {
    try {
      return await groupCall<GroupsOpenLocalFileResult>(GROUPS_OPEN_LOCAL_FILE_METHOD, params, {
        ...READ_CALL_OPTIONS,
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error: unknown) {
      if (isUnsupportedRpcMethodError(error)) {
        throw new GroupRequestError(
          "This Host version does not support opening local files from Desktop Group Chat yet. Update CodexHost and try again.",
          "method_unavailable",
        );
      }
      throw error;
    }
  },
  async searchSessions(
    query: string,
    signal: AbortSignal,
    hostId?: string,
  ): Promise<readonly { readonly sessionId: SessionId; readonly snippet: string }[]> {
    const request: { query: string; hostId?: string } = {
      query,
      ...(hostId !== undefined ? { hostId } : {}),
    };
    if (customTransport !== undefined) {
      const value = await customTransport<{
        items?: readonly { readonly sessionId: SessionId; readonly snippet: string }[];
      }>("session/search", { request });
      return Array.isArray(value?.items) ? value.items : [];
    }
    const response = await fetch("api/session/search", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      signal,
      body: JSON.stringify({
        type: "client-request",
        rpcId: randomUUID(),
        method: "session/search",
        payload: { args: { request } },
      }),
    });
    if (!response.ok) return [];
    const envelope = (await response.json()) as {
      result?:
        | {
            ok: true;
            value: {
              items?: readonly { readonly sessionId: SessionId; readonly snippet: string }[];
            };
          }
        | { ok: false };
    };
    if (!envelope.result || !envelope.result.ok) return [];
    return Array.isArray(envelope.result.value?.items) ? envelope.result.value.items : [];
  },
};
