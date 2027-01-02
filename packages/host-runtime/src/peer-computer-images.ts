import childProcess from "node:child_process";
import { promisify } from "node:util";
import { lstat, readdir, readFile, mkdtemp, writeFile, rm, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const marker = ".codexhost-images-v1";
const retention = 24 * 60 * 60 * 1000;
async function protectWindowsDirectory(directory: string, environment: NodeJS.ProcessEnv) {
  if (process.platform !== "win32") return;
  const launcher =
    environment.CODEXHOST_LAUNCHER_EXECUTABLE ?? process.env.CODEXHOST_LAUNCHER_EXECUTABLE;
  if (!launcher || !path.isAbsolute(launcher))
    throw new Error("A native CodexHost launcher is required to protect Windows screenshots");
  await promisify(childProcess.execFile)(
    launcher,
    ["internal", "computer-files", "private-dir", directory],
    {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 16384,
    },
  );
}
export async function cleanupComputerImages(base: string, now = Date.now()) {
  for (const name of await readdir(base)) {
    if (!/^codexhost-computer-[a-zA-Z0-9]{6}$/u.test(name)) continue;
    const directory = path.join(base, name);
    try {
      const info = await lstat(directory);
      if (
        !info.isDirectory() ||
        (process.platform !== "win32" && (info.uid !== process.getuid?.() || info.mode & 0o077))
      )
        continue;
      const manifest = path.join(directory, marker);
      const saved = await lstat(manifest);
      if (!saved.isFile() || saved.size > 65536 || now - saved.mtimeMs < retention) continue;
      const entries: unknown = JSON.parse(await readFile(manifest, "utf8"));
      if (
        !Array.isArray(entries) ||
        !entries.every(
          (item) => typeof item === "string" && /^[a-zA-Z0-9_-]+-\d+-\d+\.(png|jpg)$/u.test(item),
        )
      )
        continue;
      for (const item of entries) await rm(path.join(directory, item), { force: true });
      await unlink(manifest);
      await rmdir(directory);
    } catch {
      /* Other users, incomplete saves and concurrently removed directories are skipped. */
    }
  }
}
/** Writes image content to local files so Agents read pixels from disk, not from JSON. */
export async function saveImageContent(
  value: unknown,
  hostId: string,
  base = tmpdir(),
  environment: NodeJS.ProcessEnv = process.env,
): Promise<unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    !Array.isArray((value as { content?: unknown }).content)
  ) {
    return value;
  }
  const result = value as { content: Array<Record<string, unknown>> };
  let directory: string | undefined;
  const stamp = `${hostId.replace(/[^A-Za-z0-9_-]/gu, "_")}-${Date.now()}`;
  let index = 0;
  const content = [];
  const images: string[] = [];
  try {
    for (const item of result.content) {
      if (item.type === "image" && typeof item.data === "string") {
        if (!directory) {
          await cleanupComputerImages(base);
          directory = await mkdtemp(path.join(base, "codexhost-computer-"));
          await protectWindowsDirectory(directory, environment);
        }
        const mimeType = typeof item.mimeType === "string" ? item.mimeType : "image/png";
        const extension = mimeType === "image/jpeg" ? "jpg" : "png";
        const file = path.join(directory, `${stamp}-${index++}.${extension}`);
        const bytes = Buffer.from(item.data, "base64");
        await writeFile(file, bytes, { mode: 0o600, flag: "wx" });
        images.push(path.basename(file));
        content.push({ type: "image", path: file, mimeType, bytes: bytes.byteLength });
      } else {
        content.push(item);
      }
    }
    if (directory)
      await writeFile(path.join(directory, marker), JSON.stringify(images), {
        mode: 0o600,
        flag: "wx",
      });
    return { ...result, content };
  } catch (error) {
    if (directory) await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
