/** Browser helpers for custom Group Chat avatar cropping, compression, and raw-binary upload. */
import {
  isCustomGroupAvatar,
  type CustomGroupAvatar,
} from "@codexhost/shared-contracts/group-chat";

export const GROUP_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const GROUP_AVATAR_SOURCE_MAX_BYTES = 12 * 1024 * 1024;
export const GROUP_AVATAR_OUTPUT_PX = 256;
export const GROUP_AVATAR_WEBP_QUALITY = 0.86;
export const GROUP_AVATAR_MIN_ZOOM = 1;
export const GROUP_AVATAR_MAX_ZOOM = 3;
export const GROUP_AVATAR_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

let groupAvatarUploadEnabled = true;

/** Toggle HTTP group avatar uploads (disabled when mounted inside Codex Desktop without a Web HTTP server). */
export function setGroupAvatarUploadEnabled(enabled: boolean): void {
  groupAvatarUploadEnabled = enabled;
}

export function isGroupAvatarUploadEnabled(): boolean {
  return groupAvatarUploadEnabled;
}

export type GroupAvatarUploadErrorCode = "too-large" | "invalid-type" | "decode" | "upload";

export class GroupAvatarUploadError extends Error {
  constructor(
    message: string,
    readonly code: GroupAvatarUploadErrorCode,
  ) {
    super(message);
  }
}

export interface GroupAvatarCropOptions {
  /** Normalized horizontal image shift in [-1, 1] (+1 shifts image right, showing left edge). */
  readonly panX: number;
  /** Normalized vertical image shift in [-1, 1] (+1 shifts image down, showing top edge). */
  readonly panY: number;
  /** Zoom factor in [1, 3]. */
  readonly zoom: number;
}

export interface SquareCropRect {
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
}

export interface CropPreviewLayout {
  readonly width: number;
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly scale: number;
  readonly maxOffsetX: number;
  readonly maxOffsetY: number;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Compute a clamped square source rectangle inside `(naturalWidth, naturalHeight)`
 * for the given normalized pan (`[-1, 1]`) and zoom (`[1, 3]`).
 */
export function computeSquareCropRect(
  naturalWidth: number,
  naturalHeight: number,
  crop: Partial<GroupAvatarCropOptions> = {},
): SquareCropRect {
  const safeW = Math.max(1, naturalWidth);
  const safeH = Math.max(1, naturalHeight);
  const minSide = Math.min(safeW, safeH);
  const zoom = clamp(crop.zoom ?? 1, GROUP_AVATAR_MIN_ZOOM, GROUP_AVATAR_MAX_ZOOM);
  const cropSize = minSide / zoom;
  const maxOffsetX = Math.max(0, (safeW - cropSize) / 2);
  const maxOffsetY = Math.max(0, (safeH - cropSize) / 2);
  const panX = clamp(crop.panX ?? 0, -1, 1);
  const panY = clamp(crop.panY ?? 0, -1, 1);
  const sx = clamp((safeW - cropSize) / 2 - panX * maxOffsetX, 0, Math.max(0, safeW - cropSize));
  const sy = clamp((safeH - cropSize) / 2 - panY * maxOffsetY, 0, Math.max(0, safeH - cropSize));
  return { sx, sy, sw: cropSize, sh: cropSize };
}

/**
 * Compute exact pixel positioning for an `<img>` inside a `frameSize × frameSize` square crop box
 * so the live preview matches `ctx.drawImage(..., sx, sy, sw, sh, ...)` pixel-for-pixel.
 */
export function computeCropPreviewLayout(
  naturalWidth: number,
  naturalHeight: number,
  frameSize: number,
  crop: Partial<GroupAvatarCropOptions> = {},
): CropPreviewLayout {
  const safeW = Math.max(1, naturalWidth);
  const safeH = Math.max(1, naturalHeight);
  const safeFrame = Math.max(1, frameSize);
  const rect = computeSquareCropRect(safeW, safeH, crop);
  const scale = safeFrame / rect.sw;
  const maxOffsetX = Math.max(0, (safeW - rect.sw) / 2);
  const maxOffsetY = Math.max(0, (safeH - rect.sh) / 2);
  return {
    width: safeW * scale,
    height: safeH * scale,
    left: -rect.sx * scale,
    top: -rect.sy * scale,
    scale,
    maxOffsetX,
    maxOffsetY,
  };
}

/** Extract the first supported image file (PNG/JPEG/WebP) from a drag or clipboard `DataTransfer`. */
export function extractGroupAvatarFile(dataTransfer: DataTransfer | null): File | null {
  if (dataTransfer === null) return null;
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    for (let i = 0; i < dataTransfer.files.length; i += 1) {
      const candidate = dataTransfer.files.item(i);
      if (candidate !== null && candidate.type.toLowerCase().startsWith("image/")) {
        return candidate;
      }
    }
    return dataTransfer.files.item(0);
  }
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (let i = 0; i < dataTransfer.items.length; i += 1) {
      const item = dataTransfer.items[i];
      if (item && item.kind === "file" && item.type.toLowerCase().startsWith("image/")) {
        const file = item.getAsFile();
        if (file !== null) return file;
      }
    }
  }
  return null;
}

/** Validate a user-selected source file before staging it in the crop preview. */
export function validateGroupAvatarSourceFile(file: File): void {
  const mime = file.type.trim().toLowerCase();
  if (!GROUP_AVATAR_MIME_TYPES.has(mime)) {
    throw new GroupAvatarUploadError("Use a PNG, JPEG, or WebP image.", "invalid-type");
  }
  if (file.size <= 0) {
    throw new GroupAvatarUploadError("Image file is empty.", "decode");
  }
  if (file.size > GROUP_AVATAR_SOURCE_MAX_BYTES) {
    throw new GroupAvatarUploadError("Image exceeds the 12 MB source limit.", "too-large");
  }
}

function encodeCanvasBlob(
  canvas: HTMLCanvasElement,
  mime: "image/webp" | "image/png",
  quality?: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, quality);
  });
}

function loadImageElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      if (img.naturalWidth <= 0 || img.naturalHeight <= 0) {
        reject(new GroupAvatarUploadError("Image has zero dimensions.", "decode"));
        return;
      }
      resolve(img);
    };
    img.onerror = () => reject(new GroupAvatarUploadError("Could not decode image.", "decode"));
    img.src = url;
  });
}

export interface PreparedGroupAvatar {
  readonly blob: Blob;
  readonly mime: "image/webp" | "image/png" | "image/jpeg";
}

/**
 * Crop and compress a user-selected avatar image onto a `256×256` square WebP (with PNG fallback).
 */
export async function prepareCustomGroupAvatarBlob(
  source: File | HTMLImageElement,
  crop: Partial<GroupAvatarCropOptions> = {},
  outputPx = GROUP_AVATAR_OUTPUT_PX,
): Promise<PreparedGroupAvatar> {
  let image: HTMLImageElement;
  let ownedObjectUrl: string | null = null;
  if (source instanceof File) {
    validateGroupAvatarSourceFile(source);
    ownedObjectUrl = URL.createObjectURL(source);
    try {
      image = await loadImageElement(ownedObjectUrl);
    } catch (error) {
      URL.revokeObjectURL(ownedObjectUrl);
      throw error;
    }
  } else {
    image = source;
    if (image.naturalWidth <= 0 || image.naturalHeight <= 0) {
      throw new GroupAvatarUploadError("Image has zero dimensions.", "decode");
    }
  }

  try {
    const rect = computeSquareCropRect(image.naturalWidth, image.naturalHeight, crop);
    const canvas = document.createElement("canvas");
    canvas.width = outputPx;
    canvas.height = outputPx;
    const ctx = canvas.getContext("2d");
    if (ctx === null) {
      throw new GroupAvatarUploadError("Canvas rendering is unavailable.", "decode");
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.clearRect(0, 0, outputPx, outputPx);
    ctx.drawImage(image, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, outputPx, outputPx);

    const webp = await encodeCanvasBlob(canvas, "image/webp", GROUP_AVATAR_WEBP_QUALITY);
    if (webp !== null && webp.size > 0 && webp.type === "image/webp") {
      if (webp.size > GROUP_AVATAR_MAX_BYTES) {
        throw new GroupAvatarUploadError("Images must be 2 MB or smaller.", "too-large");
      }
      return { blob: webp, mime: "image/webp" };
    }

    const png = await encodeCanvasBlob(canvas, "image/png");
    if (png === null || png.size === 0) {
      throw new GroupAvatarUploadError("Could not encode avatar image.", "decode");
    }
    if (png.size > GROUP_AVATAR_MAX_BYTES) {
      throw new GroupAvatarUploadError("Images must be 2 MB or smaller.", "too-large");
    }
    return { blob: png, mime: "image/png" };
  } finally {
    if (ownedObjectUrl !== null) {
      URL.revokeObjectURL(ownedObjectUrl);
    }
  }
}

export interface GroupAvatarUploadResult {
  readonly avatar: CustomGroupAvatar;
  readonly url: string;
}

/**
 * Validate and upload a custom Group Chat avatar via raw binary POST.
 * @param blob - Prepared PNG, JPEG, or WebP blob (`<= 2 MiB`).
 */
export async function uploadGroupAvatar(
  blob: Blob,
  mimeOverride?: string,
): Promise<GroupAvatarUploadResult> {
  const mime = (mimeOverride ?? blob.type).trim().toLowerCase();
  if (!GROUP_AVATAR_MIME_TYPES.has(mime)) {
    throw new GroupAvatarUploadError("Use a PNG, JPEG, or WebP image.", "invalid-type");
  }
  if (blob.size <= 0) {
    throw new GroupAvatarUploadError("Image file is empty.", "decode");
  }
  if (blob.size > GROUP_AVATAR_MAX_BYTES) {
    throw new GroupAvatarUploadError("Images must be 2 MB or smaller.", "too-large");
  }
  const response = await fetch("api/codexhost/groups/avatar", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": mime },
    body: blob,
  });
  const body = (await response.json().catch(() => ({}))) as {
    avatar?: string;
    url?: string;
    error?: string;
  };
  if (!response.ok || !isCustomGroupAvatar(body.avatar)) {
    throw new GroupAvatarUploadError(
      body.error ?? `HTTP ${String(response.status)}`,
      response.status === 413 ? "too-large" : response.status === 415 ? "invalid-type" : "upload",
    );
  }
  return {
    avatar: body.avatar,
    url:
      typeof body.url === "string"
        ? body.url
        : `/group-avatars/custom/${encodeURIComponent(body.avatar.slice("custom:".length))}`,
  };
}
