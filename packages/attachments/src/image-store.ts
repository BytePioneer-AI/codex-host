/** Shared Web-owned image bytes. Host stores the same immutable files beside Web. */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { imageSize } from "image-size";
import {
  ATTACHMENT_DATA_DIRECTORY,
  ATTACHMENT_IMAGE_DIRECTORY,
  WEB_IMAGE_ATTACHMENT_PREFIX,
  WEB_IMAGE_LIMITS,
} from "./constants.js";
import { AttachmentStoreError } from "./errors.js";

const FORMATS: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};
const LEAF = /^([a-f0-9]{64})\.(png|jpg|webp|gif)$/u;

export interface WebImageRef {
  attachmentId: string;
  mediaType: string;
  bytes: number;
  width: number;
  height: number;
}
export interface PreparedImage {
  bytes: Buffer;
  leaf: string;
  ref: WebImageRef;
}

function invalid(reason: string, message: string): never {
  throw new AttachmentStoreError("session/attachment-invalid", message, reason);
}
function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function inspectImageHeader(bytes: Buffer, mediaType?: string) {
  if (!bytes.length) return invalid("INVALID_IMAGE", "Image is empty.");
  if (bytes.length > WEB_IMAGE_LIMITS.maxImageBytes)
    return invalid("IMAGE_TOO_LARGE", "Image exceeds 50 MiB.");
  // Reject non-raster formats before invoking any format-specific header parser.
  const raster =
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ||
    ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6)) ||
    (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP");
  if (!raster)
    return invalid("INVALID_IMAGE", "Only PNG, JPEG, WebP and GIF images are supported.");
  let size: ReturnType<typeof imageSize>;
  try {
    size = imageSize(bytes);
  } catch {
    return invalid("INVALID_IMAGE", "Image header is invalid.");
  }
  const actual = size.type ? FORMATS[size.type] : undefined;
  if (!actual)
    return invalid("INVALID_IMAGE", "Only PNG, JPEG, WebP and GIF images are supported.");
  if (mediaType && mediaType !== actual)
    return invalid("IMAGE_TYPE_MISMATCH", "Image bytes do not match the declared type.");
  const { width, height } = size;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0)
    return invalid("INVALID_IMAGE", "Image dimensions are invalid.");
  if (width * height > WEB_IMAGE_LIMITS.maxImagePixels)
    return invalid("IMAGE_TOO_MANY_PIXELS", "Image exceeds 64 million pixels.");
  return { mediaType: actual, width, height, extension: size.type };
}

export function inspectImage(bytes: Buffer, mediaType?: string): PreparedImage {
  const { mediaType: actual, width, height, extension } = inspectImageHeader(bytes, mediaType);
  const leaf = `${digest(bytes)}.${extension}`;
  return {
    bytes,
    leaf,
    ref: {
      attachmentId: `${WEB_IMAGE_ATTACHMENT_PREFIX}${leaf}`,
      mediaType: actual,
      bytes: bytes.length,
      width,
      height,
    },
  };
}

/** Read an owned image without following links or allocating an unbounded buffer. */
function readOwnedImage(directory: string, leaf: string): Buffer {
  const path = join(directory, leaf);
  let fd: number | undefined;
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error("Image symlink refused");
    if (realpathSync.native(path) !== path) throw new Error("Image path changed");
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(fd);
    if (!before.isFile()) throw new Error("Invalid image file");
    if (before.size > WEB_IMAGE_LIMITS.maxImageBytes)
      invalid("IMAGE_TOO_LARGE", "Image exceeds 50 MiB.");
    const buffer = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    const after = fstatSync(fd);
    if (length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs)
      throw new Error("Image changed while reading");
    return buffer.subarray(0, length);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export class WebImageStore {
  readonly directory: string;

  constructor(dataDirectory: string) {
    const directory = join(dataDirectory, ATTACHMENT_DATA_DIRECTORY, ATTACHMENT_IMAGE_DIRECTORY);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (lstatSync(directory).isSymbolicLink())
      throw new Error("Web image directory must not be a symlink");
    // Match fs/promises.realpath's native Windows representation (drive case,
    // junction resolution and expanded 8.3 names), not the JS fallback spelling.
    this.directory = realpathSync.native(directory);
    if (/[\u0000-\u001f\u007f]/u.test(this.directory))
      throw new Error("Web image directory cannot contain control characters");
  }

  /** Save a validated image into the canonical, immutable image directory. */
  store(image: PreparedImage): string {
    const temporary = join(this.directory, randomUUID() + ".tmp");
    try {
      writeFileSync(temporary, image.bytes, { flag: "wx", mode: 0o600 });
      return this.publish(temporary, image.leaf);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  /** Publish a fully written, validated image without replacing another writer's object. */
  publish(source: string, leaf: string): string {
    const path = join(this.directory, leaf);
    try {
      linkSync(source, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      this.read(WEB_IMAGE_ATTACHMENT_PREFIX + leaf);
    }
    return path;
  }

  /** Read only an owned immutable object; never a browser-supplied filesystem path. */
  read(id: string): PreparedImage {
    const leaf = id.startsWith(WEB_IMAGE_ATTACHMENT_PREFIX)
      ? id.slice(WEB_IMAGE_ATTACHMENT_PREFIX.length)
      : "";
    if (!LEAF.test(leaf)) return invalid("INVALID_IMAGE", "Invalid Web image reference.");
    try {
      const image = inspectImage(readOwnedImage(this.directory, leaf));
      if (image.leaf !== leaf) throw new Error("Image content changed");
      return image;
    } catch (error) {
      if (
        error instanceof AttachmentStoreError &&
        (error.reason === "IMAGE_TOO_LARGE" || error.reason === "IMAGE_TOO_MANY_PIXELS")
      )
        throw error;
      throw new AttachmentStoreError(
        "session/attachment-not-found",
        "The saved Web image is unavailable.",
      );
    }
  }

  /** Identify an owned object without requiring its bytes to still be present. */
  idForPath(path: string): string | undefined {
    if (!isAbsolute(path) || path.split(/[\\/]/u).includes("..")) return undefined;
    const leaf = path.split(/[\\/]/u).at(-1) ?? "";
    if (!LEAF.test(leaf)) return undefined;
    const directory = dirname(resolve(path));
    if (directory !== this.directory) return undefined;
    return `${WEB_IMAGE_ATTACHMENT_PREFIX}${leaf}`;
  }
}
