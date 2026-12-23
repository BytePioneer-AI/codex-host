import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Atomically writes `content` to `filePath` via a sibling temporary file,
 * enforcing restrictive Unix permissions (`0o600` by default) and fsyncing before rename.
 */
export function writeFileAtomicSync(
  filePath: string,
  content: string | Buffer,
  mode = 0o600,
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(filePath);
  const tmpName = `.${base}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, "wx", mode);
    if (process.platform !== "win32") {
      fs.fchmodSync(fd, mode);
    }
    const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure on cleanup path
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore missing temp file
    }
    throw error;
  }
}

export function writeJsonAtomicSync(filePath: string, value: unknown, mode = 0o600): void {
  writeFileAtomicSync(filePath, `${JSON.stringify(value)}\n`, mode);
}
