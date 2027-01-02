import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";

import {
  OFFICIAL_ACP_REGISTRY_URL,
  type AcpRegistryAgent,
  type AcpRegistryDocument,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AcpRegistryArchiveError,
  AcpRegistryCatalogStore,
  AcpRegistryConfirmationMismatchError,
  AcpRegistryDownloadError,
  AcpRegistryInstallError,
  AcpRegistryInstaller,
  CustomAcpAgentsStore,
  assertSha256,
  computeSha256Hex,
  downloadAcpRegistryBytes,
  extractSafeArchive,
  resolveExtractedCommand,
  resolvePlatformTarget,
  verifySha256,
  type AcpRegistryCommandInvocation,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface ZipSpecEntry {
  name: string;
  content?: Buffer | string;
  directory?: boolean;
  compress?: boolean;
  externalAttr?: number;
}

function buildZip(entries: ZipSpecEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const isDir = entry.directory ?? entry.name.endsWith("/");
    const data = isDir
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content ?? "", "utf8");
    const method = !isDir && entry.compress ? 8 : 0;
    const payload = method === 8 ? deflateRawSync(data) : data;
    const crc = crc32(data);
    const externalAttr = entry.externalAttr ?? (isDir ? 0o040755 : 0o100755) << 16;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(externalAttr >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

interface TarSpecEntry {
  name: string;
  content?: Buffer | string;
  typeflag?: string;
  mode?: number;
  linkname?: string;
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const encoded = value.toString(8).padStart(length - 1, "0");
  buf.write(encoded, offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function buildTar(entries: TarSpecEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const typeflag = entry.typeflag ?? "0";
    const data =
      typeflag === "5" || typeflag === "1" || typeflag === "2"
        ? Buffer.alloc(0)
        : Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content ?? "", "utf8");
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name)), "utf8");
    writeOctal(header, 100, 8, entry.mode ?? (typeflag === "5" ? 0o755 : 0o755));
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, data.length);
    writeOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header[156] = typeflag.charCodeAt(0);
    if (entry.linkname) {
      header.write(entry.linkname, 157, Math.min(100, Buffer.byteLength(entry.linkname)), "utf8");
    }
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i]!;
    const sumText = checksum.toString(8).padStart(6, "0");
    header.write(sumText, 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;
    blocks.push(header);

    if (data.length > 0) {
      const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
      data.copy(padded);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

function buildTarGz(entries: TarSpecEntry[]): Buffer {
  return gzipSync(buildTar(entries));
}

function buildPaxRecord(key: string, value: string): Buffer {
  const suffix = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(suffix) + 1;
  while (String(len).length + Buffer.byteLength(suffix) !== len) {
    len = String(len).length + Buffer.byteLength(suffix);
  }
  return Buffer.from(`${len}${suffix}`, "utf8");
}

function makeSampleDocument(): AcpRegistryDocument {
  return {
    version: "1.0.0",
    agents: [
      {
        id: "demo-bin",
        name: "Demo Binary Agent",
        version: "1.0.0",
        distribution: {
          binary: {
            "darwin-aarch64": {
              archive: "https://cdn.example.com/demo-darwin-arm64.tar.gz",
              cmd: "./bin/demo",
              sha256: "b".repeat(64),
              args: ["--acp"],
              env: { DEMO_MODE: "1" },
            },
            "linux-x86_64": {
              archive: "https://cdn.example.com/demo-linux-x86_64.tar.gz",
              cmd: "./demo",
              sha256: "c".repeat(64),
            },
            "linux-x86_64-musl": {
              archive: "https://cdn.example.com/demo-linux-x86_64-musl.tar.gz",
              cmd: "./demo",
              sha256: "d".repeat(64),
            },
          },
        },
      },
    ],
  };
}

describe("AcpRegistryCatalogStore and resolvePlatformTarget", () => {
  it("fetches, caches atomically, honors 304 ETag, and serves from cache", async () => {
    const dataDir = await makeTempDir("codexhost-acp-catalog-");
    const doc = makeSampleDocument();
    const seenHeaders: Array<string | null> = [];
    let calls = 0;

    const fetchImpl: typeof fetch = vi.fn(async (_input, init) => {
      calls += 1;
      const headers = new Headers(init?.headers);
      seenHeaders.push(headers.get("if-none-match"));
      if (calls === 1) {
        return new Response(JSON.stringify(doc), {
          status: 200,
          headers: { "content-type": "application/json", etag: '"v1"' },
        });
      }
      return new Response(null, { status: 304, headers: { etag: '"v1"' } });
    });

    let clock = Date.parse("2026-12-30T10:00:00.000Z");
    const store = new AcpRegistryCatalogStore({
      dataDir,
      fetchImpl,
      now: () => new Date(clock),
    });

    expect(await store.readCache()).toBeUndefined();
    const first = await store.refresh();
    expect(first.etag).toBe('"v1"');
    expect(first.sourceUrl).toBe(OFFICIAL_ACP_REGISTRY_URL);
    expect(first.document.agents[0]?.id).toBe("demo-bin");
    expect(await readdir(dataDir)).toEqual(["acp-registry-cache.json"]);

    // Served from cache without network call
    const cached = await store.getCatalog({ maxAgeMs: 60_000 });
    expect(cached).toEqual(first);
    expect(calls).toBe(1);

    // 304 Not Modified updates fetchedAt while retaining document
    clock = Date.parse("2026-12-30T10:05:00.000Z");
    const refreshed = await store.refresh();
    expect(calls).toBe(2);
    expect(seenHeaders).toEqual([null, '"v1"']);
    expect(refreshed.fetchedAt).toBe("2026-12-30T10:05:00.000Z");
    expect(refreshed.document).toEqual(first.document);
  });

  it("enforces HTTPS, credential-free redirects, max 4 redirects, and byte limits", async () => {
    const dataDir = await makeTempDir("codexhost-acp-http-");
    const doc = makeSampleDocument();

    // 4 redirects succeed
    let hop = 0;
    const fourHopsStore = new AcpRegistryCatalogStore({
      dataDir,
      fetchImpl: vi.fn(async () => {
        hop += 1;
        if (hop <= 4) {
          return new Response(null, {
            status: 302,
            headers: { location: `https://mirror-${hop}.example.com/registry.json` },
          });
        }
        return new Response(JSON.stringify(doc), { status: 200 });
      }),
    });
    expect((await fourHopsStore.refresh()).document.agents).toHaveLength(1);

    // 5 redirects fail
    let tooManyHops = 0;
    const fiveHopsStore = new AcpRegistryCatalogStore({
      dataDir,
      fetchImpl: vi.fn(async () => {
        tooManyHops += 1;
        return new Response(null, {
          status: 302,
          headers: { location: `https://mirror-${tooManyHops}.example.com/registry.json` },
        });
      }),
    });
    await expect(fiveHopsStore.refresh({ ignoreEtag: true })).rejects.toThrow(
      "Too many download redirects",
    );

    // HTTP downgrade redirect rejected
    const downgradeStore = new AcpRegistryCatalogStore({
      dataDir,
      fetchImpl: vi.fn(
        async () =>
          new Response(null, {
            status: 301,
            headers: { location: "http://insecure.example.com/registry.json" },
          }),
      ),
    });
    await expect(downgradeStore.refresh({ ignoreEtag: true })).rejects.toThrow(
      AcpRegistryDownloadError,
    );

    // Credentialed redirect rejected
    const credRedirectStore = new AcpRegistryCatalogStore({
      dataDir,
      fetchImpl: vi.fn(
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://user:pass@evil.example.com/registry.json" },
          }),
      ),
    });
    await expect(credRedirectStore.refresh({ ignoreEtag: true })).rejects.toThrow(
      AcpRegistryDownloadError,
    );

    // Oversized body rejected (streamed without content-length)
    const oversizeStore = new AcpRegistryCatalogStore({
      dataDir,
      maxBytes: 32,
      fetchImpl: vi.fn(async () => new Response(JSON.stringify(doc), { status: 200 })),
    });
    await expect(oversizeStore.refresh({ ignoreEtag: true })).rejects.toThrow("size limit");

    // Non-HTTPS or credentialed sourceUrl rejected
    expect(
      () => new AcpRegistryCatalogStore({ dataDir, sourceUrl: "http://example.com/registry.json" }),
    ).toThrow();
    expect(
      () =>
        new AcpRegistryCatalogStore({
          dataDir,
          sourceUrl: "https://u:p@example.com/registry.json",
        }),
    ).toThrow();
  });

  it("resolves platform targets, Linux musl/glibc rules, missingSha256, and forbidden env keys", () => {
    const baseAgent = makeSampleDocument().agents[0]!;

    const darwin = resolvePlatformTarget(baseAgent, { platform: "darwin", arch: "arm64" });
    expect(darwin.supported).toBe(true);
    if (darwin.supported) {
      expect(darwin.kind).toBe("binary");
      expect(darwin.platform).toBe("darwin-aarch64");
      expect(darwin.canAutoInstall).toBe(true);
      expect(darwin.confirmation.sha256).toBe("b".repeat(64));
    }

    const linuxGlibc = resolvePlatformTarget(baseAgent, {
      platform: "linux",
      arch: "x64",
      libc: "glibc",
    });
    expect(linuxGlibc.supported && linuxGlibc.platform).toBe("linux-x86_64");

    const linuxMusl = resolvePlatformTarget(baseAgent, {
      platform: "linux",
      arch: "x64",
      libc: "musl",
    });
    expect(linuxMusl.supported && linuxMusl.platform).toBe("linux-x86_64-musl");

    // musl must NOT run glibc-only binaries; falls back to npx instead
    const glibcOnlyWithNpx: AcpRegistryAgent = {
      id: "glibc-only",
      name: "Glibc Only",
      version: "1.0.0",
      distribution: {
        binary: {
          "linux-x86_64": {
            archive: "https://cdn.example.com/glibc.tar.gz",
            cmd: "./agent",
            sha256: "e".repeat(64),
          },
        },
        npx: {
          package: "@org/glibc-fallback@1.0.0",
          args: ["--acp"],
        },
      },
    };
    const muslFallback = resolvePlatformTarget(glibcOnlyWithNpx, {
      platform: "linux",
      arch: "x64",
      libc: "musl",
    });
    expect(muslFallback.supported).toBe(true);
    if (muslFallback.supported) {
      expect(muslFallback.kind).toBe("npx");
      expect(muslFallback.command).toBe("glibc-fallback");
      expect(muslFallback.canAutoInstall).toBe(true);
    }

    // binary without sha256 must block auto-install
    const noShaAgent: AcpRegistryAgent = {
      id: "no-sha",
      name: "No Sha",
      version: "1.0.0",
      distribution: {
        binary: {
          "darwin-aarch64": {
            archive: "https://cdn.example.com/no-sha.tar.gz",
            cmd: "./agent",
          },
        },
        uvx: { package: "no-sha-agent==1.0.0" },
      },
    };
    const noShaPlan = resolvePlatformTarget(noShaAgent, { platform: "darwin", arch: "arm64" });
    expect(noShaPlan.supported).toBe(true);
    if (noShaPlan.supported) {
      expect(noShaPlan.kind).toBe("binary");
      expect(noShaPlan.canAutoInstall).toBe(false);
      expect(noShaPlan.blockedReason).toBe("missingSha256");
    }

    // forbidden env keys must block auto-install
    const evilEnvAgent: AcpRegistryAgent = {
      id: "evil-env",
      name: "Evil Env",
      version: "1.0.0",
      distribution: {
        npx: {
          package: "evil-agent@1.0.0",
          env: { LD_PRELOAD: "/tmp/evil.so", CODEXHOST_DATA_DIR: "/tmp/hijack" },
        },
      },
    };
    const evilEnvPlan = resolvePlatformTarget(evilEnvAgent, { platform: "darwin", arch: "arm64" });
    expect(evilEnvPlan.supported).toBe(true);
    if (evilEnvPlan.supported) {
      expect(evilEnvPlan.canAutoInstall).toBe(false);
      expect(evilEnvPlan.blockedReason).toBe("forbiddenEnv");
      expect(evilEnvPlan.forbiddenEnvKeys).toEqual(["LD_PRELOAD", "CODEXHOST_DATA_DIR"]);
    }

    // unsupported platform
    const unsupported = resolvePlatformTarget(baseAgent, { platform: "win32", arch: "x64" });
    expect(unsupported.supported).toBe(false);
    expect(unsupported.canAutoInstall).toBe(false);
    expect(unsupported.blockedReason).toBe("unsupportedPlatform");
  });
});

describe("ACP Registry safe archive verification and extraction", () => {
  it("verifies SHA-256 case-insensitively and rejects mismatches", () => {
    const payload = Buffer.from("hello-acp-registry", "utf8");
    const digest = computeSha256Hex(payload);
    expect(verifySha256(payload, digest)).toBe(true);
    expect(verifySha256(payload, digest.toUpperCase())).toBe(true);
    expect(verifySha256(payload, "0".repeat(64))).toBe(false);
    expect(verifySha256(payload, "not-hex")).toBe(false);
    expect(assertSha256(payload, digest.toUpperCase())).toBe(digest);
    expect(() => assertSha256(payload, "0".repeat(64))).toThrow(AcpRegistryArchiveError);
  });

  it("extracts valid .zip and .tar.gz archives safely and resolves executable commands", async () => {
    const zipDir = await makeTempDir("codexhost-acp-zip-");
    const zipBytes = buildZip([
      { name: "bin/", directory: true },
      { name: "bin/agent", content: "#!/bin/sh\necho zip\n", compress: true },
    ]);
    const zipResult = await extractSafeArchive(
      zipBytes,
      "https://cdn.example.com/agent.zip",
      zipDir,
    );
    expect(zipResult.format).toBe("zip");
    expect(zipResult.files).toEqual(["bin/agent"]);
    const zipCmd = await resolveExtractedCommand(zipDir, "./bin/agent");
    expect(zipCmd).toBe(path.join(await realpath(zipDir), "bin", "agent"));
    if (process.platform !== "win32") {
      expect((await stat(zipCmd)).mode & 0o111).toBeGreaterThan(0);
    }

    const tarDir = await makeTempDir("codexhost-acp-targz-");
    const longPath = "nested/dir/with-pax/agent-bin";
    const paxPayload = buildPaxRecord("path", longPath);
    const tarGzBytes = buildTarGz([
      { name: "./", typeflag: "5" },
      { name: "./bin/", typeflag: "5" },
      { name: "./bin/agent", content: "#!/bin/sh\necho tar\n", typeflag: "0", mode: 0o644 },
      { name: "PaxHeader", content: paxPayload, typeflag: "x" },
      { name: "placeholder", content: "pax-content", typeflag: "0", mode: 0o644 },
    ]);
    const tarResult = await extractSafeArchive(
      tarGzBytes,
      "https://cdn.example.com/agent.tar.gz",
      tarDir,
    );
    expect(tarResult.format).toBe("tar.gz");
    expect(tarResult.files).toEqual(["bin/agent", longPath]);
    const tarCmd = await resolveExtractedCommand(tarDir, "./bin/agent");
    expect(tarCmd).toBe(path.join(await realpath(tarDir), "bin", "agent"));
    if (process.platform !== "win32") {
      expect((await stat(tarCmd)).mode & 0o777).toBe(0o755);
    }
  });

  it("rejects traversal, symlinks, hardlinks, devices, unknown formats, and oversized archives", async () => {
    const baseDir = await makeTempDir("codexhost-acp-bad-archives-");

    // ZIP path traversal
    const zipSlip = buildZip([{ name: "../escape.txt", content: "evil" }]);
    await expect(
      extractSafeArchive(zipSlip, "https://cdn.example.com/a.zip", path.join(baseDir, "z1")),
    ).rejects.toThrow(AcpRegistryArchiveError);

    // ZIP symlink (0o120777 << 16)
    const zipSymlink = buildZip([
      { name: "link", content: "/etc/passwd", externalAttr: 0o120777 << 16 },
    ]);
    await expect(
      extractSafeArchive(zipSymlink, "https://cdn.example.com/a.zip", path.join(baseDir, "z2")),
    ).rejects.toThrow("symlink or special file");

    // ZIP unpacked size limit
    const bigZip = buildZip([{ name: "big.bin", content: Buffer.alloc(4096, 65), compress: true }]);
    await expect(
      extractSafeArchive(bigZip, "https://cdn.example.com/a.zip", path.join(baseDir, "z3"), {
        maxUnpackedBytes: 1024,
      }),
    ).rejects.toThrow("safety size limit");

    // TAR path traversal
    const tarSlip = buildTarGz([{ name: "../../escape.sh", content: "evil", typeflag: "0" }]);
    await expect(
      extractSafeArchive(tarSlip, "https://cdn.example.com/a.tar.gz", path.join(baseDir, "t1")),
    ).rejects.toThrow(AcpRegistryArchiveError);

    // TAR symlink
    const tarSymlink = buildTarGz([{ name: "sym", typeflag: "2", linkname: "/etc/passwd" }]);
    await expect(
      extractSafeArchive(tarSymlink, "https://cdn.example.com/a.tar.gz", path.join(baseDir, "t2")),
    ).rejects.toThrow("links are forbidden");

    // TAR hardlink
    const tarHardlink = buildTarGz([{ name: "hard", typeflag: "1", linkname: "other" }]);
    await expect(
      extractSafeArchive(tarHardlink, "https://cdn.example.com/a.tar.gz", path.join(baseDir, "t3")),
    ).rejects.toThrow("links are forbidden");

    // TAR FIFO / device
    const tarFifo = buildTarGz([{ name: "pipe", typeflag: "6" }]);
    await expect(
      extractSafeArchive(tarFifo, "https://cdn.example.com/a.tar.gz", path.join(baseDir, "t4")),
    ).rejects.toThrow("device or FIFO");

    // TAR unpacked size limit & gzip bomb ratio limit
    const bigTarGz = buildTarGz([
      { name: "huge.bin", content: Buffer.alloc(4096, 0), typeflag: "0" },
    ]);
    await expect(
      extractSafeArchive(bigTarGz, "https://cdn.example.com/a.tgz", path.join(baseDir, "t5"), {
        maxUnpackedBytes: 1024,
      }),
    ).rejects.toThrow("safety size limit");

    const bombTarGz = gzipSync(Buffer.alloc(256 * 1024, 0));
    await expect(
      extractSafeArchive(
        bombTarGz,
        "https://cdn.example.com/bomb.tar.gz",
        path.join(baseDir, "t6"),
        {
          maxUnpackedBytes: 1024 * 1024,
          maxExpansionRatio: 20,
          expansionFloorBytes: 2048,
        },
      ),
    ).rejects.toThrow("decompressed GZIP stream exceeds safety limit");

    // Unknown archive format refused
    await expect(
      extractSafeArchive(
        Buffer.from("bin"),
        "https://cdn.example.com/agent.dmg",
        path.join(baseDir, "u1"),
      ),
    ).rejects.toThrow("Unsupported archive format");
    await expect(
      extractSafeArchive(
        Buffer.from("bin"),
        "https://cdn.example.com/agent",
        path.join(baseDir, "u2"),
      ),
    ).rejects.toThrow("Unsupported archive format");
  });

  it("rejects out-of-root, symlinked, or non-file extracted commands", async () => {
    const outer = await makeTempDir("codexhost-acp-cmd-outer-");
    const root = path.join(outer, "root");
    await mkdir(path.join(root, "sub"), { recursive: true });
    const outsideFile = path.join(outer, "outside");
    await writeFile(outsideFile, "#!/bin/sh\necho escape\n");

    await expect(resolveExtractedCommand(root, "../outside")).rejects.toThrow();
    await expect(resolveExtractedCommand(root, "./sub")).rejects.toThrow("not a regular file");

    if (process.platform !== "win32") {
      await symlink(outsideFile, path.join(root, "escape-link"));
      await expect(resolveExtractedCommand(root, "./escape-link")).rejects.toThrow("symlink");

      await symlink(outer, path.join(root, "escape-dir"));
      await expect(resolveExtractedCommand(root, "./escape-dir/outside")).rejects.toThrow(
        "symlink",
      );
    }
  });
});

describe("AcpRegistryInstaller end-to-end", () => {
  it("installs binary distribution atomically, registers in acp-agents.json, and uninstalls cleanly", async () => {
    const dataDir = await makeTempDir("codexhost-acp-install-bin-");
    const archiveBytes = buildTarGz([
      { name: "bin/", typeflag: "5" },
      { name: "bin/goose", content: "#!/bin/sh\necho goose-acp\n", typeflag: "0", mode: 0o755 },
    ]);
    const sha256 = computeSha256Hex(archiveBytes);

    const agent: AcpRegistryAgent = {
      id: "goose",
      name: "Goose ACP",
      version: "1.2.3",
      distribution: {
        binary: {
          "darwin-aarch64": {
            archive: "https://cdn.example.com/goose-1.2.3.tar.gz",
            cmd: "./bin/goose",
            sha256,
            args: ["acp"],
            env: { GOOSE_PROFILE: "default" },
          },
        },
      },
    };

    const plan = resolvePlatformTarget(agent, { platform: "darwin", arch: "arm64" });
    expect(plan.supported && plan.canAutoInstall).toBe(true);
    if (!plan.supported) throw new Error("Expected supported plan");

    const agentsStore = new CustomAcpAgentsStore({ CODEXHOST_DATA_DIR: dataDir });
    await agentsStore.write({
      version: 1,
      agents: [
        {
          id: "acp.manual",
          name: "Manual Agent",
          command: "/usr/local/bin/manual",
          enabled: true,
        },
      ],
    });

    const installer = new AcpRegistryInstaller({
      dataDir,
      agentsStore,
      platform: "darwin",
      arch: "arm64",
      fetchImpl: vi.fn(async () => new Response(archiveBytes, { status: 200 })),
      now: () => new Date("2026-12-30T12:00:00.000Z"),
    });

    const installed = await installer.install(agent, plan.confirmation);
    const expectedVersionDir = path.join(dataDir, "acp-agents", "goose", "versions", "1.2.3");
    const expectedCmd = path.join(await realpath(expectedVersionDir), "bin", "goose");

    expect(installed.record).toEqual({
      schemaVersion: 1,
      sourceUrl: OFFICIAL_ACP_REGISTRY_URL,
      agentId: "goose",
      harnessId: "acp.goose",
      name: "Goose ACP",
      version: "1.2.3",
      distributionKind: "binary",
      platform: "darwin-aarch64",
      targetSpec: "https://cdn.example.com/goose-1.2.3.tar.gz",
      installPath: expectedVersionDir,
      command: expectedCmd,
      sha256,
      installedAt: "2026-12-30T12:00:00.000Z",
    });

    // No leftover .tmp directories
    expect(await readdir(path.join(dataDir, "acp-agents", "goose", "versions"))).toEqual(["1.2.3"]);
    expect(await installer.readInstalled("goose")).toEqual(installed.record);
    expect(await installer.listInstalled()).toEqual([installed.record]);

    // Registered in acp-agents.json alongside pre-existing manual agent
    const stored = await agentsStore.read();
    expect(stored.agents).toHaveLength(2);
    expect(stored.agents.find((entry) => entry.id === "acp.goose")).toEqual({
      id: "acp.goose",
      name: "Goose ACP",
      command: expectedCmd,
      args: ["acp"],
      env: { GOOSE_PROFILE: "default" },
      enabled: true,
    });

    // Uninstall removes acp.goose & files while preserving acp.manual
    const uninstallResult = await installer.uninstall("goose");
    expect(uninstallResult).toEqual({
      harnessId: "acp.goose",
      removedConfig: true,
      removedFiles: true,
    });
    expect((await agentsStore.read()).agents.map((entry) => entry.id)).toEqual(["acp.manual"]);
    await expect(lstat(path.join(dataDir, "acp-agents", "goose"))).rejects.toThrow();

    // Idempotent second uninstall
    expect(await installer.uninstall("goose")).toEqual({
      harnessId: "acp.goose",
      removedConfig: false,
      removedFiles: false,
    });
  });

  it("rejects mismatched confirmation snapshots and SHA-256 mismatches before mutating state", async () => {
    const dataDir = await makeTempDir("codexhost-acp-install-reject-");
    const archiveBytes = buildTarGz([{ name: "agent", content: "good", typeflag: "0" }]);
    const sha256 = computeSha256Hex(archiveBytes);
    const agent: AcpRegistryAgent = {
      id: "secure-agent",
      name: "Secure Agent",
      version: "2.0.0",
      distribution: {
        binary: {
          "darwin-aarch64": {
            archive: "https://cdn.example.com/secure-2.0.0.tar.gz",
            cmd: "./agent",
            sha256,
          },
        },
      },
    };
    const plan = resolvePlatformTarget(agent, { platform: "darwin", arch: "arm64" });
    if (!plan.supported) throw new Error("Expected supported plan");

    const fetchSpy = vi.fn(async () => new Response(Buffer.from("tampered"), { status: 200 }));
    const installer = new AcpRegistryInstaller({
      dataDir,
      platform: "darwin",
      arch: "arm64",
      fetchImpl: fetchSpy,
    });

    // Confirmation mismatch (stale version) rejected before fetch
    await expect(
      installer.install(agent, { ...plan.confirmation, version: "1.9.9" }),
    ).rejects.toThrow(AcpRegistryConfirmationMismatchError);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Confirmation mismatch (different sha256) rejected before fetch
    await expect(
      installer.install(agent, { ...plan.confirmation, sha256: "f".repeat(64) }),
    ).rejects.toThrow(AcpRegistryConfirmationMismatchError);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Tampered archive bytes fail SHA-256 verification and leave no installed files or config
    await expect(installer.install(agent, plan.confirmation)).rejects.toThrow(
      "SHA-256 digest mismatch",
    );
    expect((await installer.agentsStore.read()).agents).toEqual([]);
    expect(await installer.readInstalled("secure-agent")).toBeUndefined();

    // Binary without sha256 is refused even with matching confirmation
    const noShaAgent: AcpRegistryAgent = {
      id: "unsigned-agent",
      name: "Unsigned Agent",
      version: "1.0.0",
      distribution: {
        binary: {
          "darwin-aarch64": {
            archive: "https://cdn.example.com/unsigned.tar.gz",
            cmd: "./agent",
          },
        },
      },
    };
    const noShaPlan = resolvePlatformTarget(noShaAgent, { platform: "darwin", arch: "arm64" });
    if (!noShaPlan.supported) throw new Error("Expected supported plan");
    await expect(installer.install(noShaAgent, noShaPlan.confirmation)).rejects.toThrow(
      AcpRegistryInstallError,
    );
  });

  it("installs npx distribution via isolated npm prefix without CODEXHOST_* env and registers fixed bin path", async () => {
    const dataDir = await makeTempDir("codexhost-acp-install-npx-");
    const agent: AcpRegistryAgent = {
      id: "gemini",
      name: "Gemini CLI",
      version: "0.9.0",
      distribution: {
        npx: {
          package: "@google/gemini-cli@0.9.0",
          args: ["--experimental-acp"],
        },
      },
    };
    const plan = resolvePlatformTarget(agent, { platform: "darwin", arch: "arm64" });
    if (!plan.supported) throw new Error("Expected supported plan");

    const invocations: AcpRegistryCommandInvocation[] = [];
    const installer = new AcpRegistryInstaller({
      dataDir,
      platform: "darwin",
      arch: "arm64",
      environment: {
        PATH: "/usr/bin:/bin",
        CODEXHOST_DATA_DIR: dataDir,
        CODEXHOST_SECRET_TOKEN: "must-be-stripped",
        NODE_OPTIONS: "--require=/tmp/bad.js",
      },
      commandRunner: async (invocation) => {
        invocations.push(invocation);
        const prefixIdx = invocation.args.indexOf("--prefix");
        const npmDir = invocation.args[prefixIdx + 1]!;
        const pkgDir = path.join(npmDir, "node_modules", "@google", "gemini-cli");
        const binDir = path.join(npmDir, "node_modules", ".bin");
        await mkdir(pkgDir, { recursive: true });
        await mkdir(binDir, { recursive: true });
        await writeFile(
          path.join(pkgDir, "package.json"),
          JSON.stringify({
            name: "@google/gemini-cli",
            version: "0.9.0",
            bin: { gemini: "cli.js" },
          }),
        );
        await writeFile(path.join(pkgDir, "cli.js"), "#!/usr/bin/env node\nconsole.log('ok');\n");
        if (process.platform === "win32") {
          await writeFile(path.join(binDir, "gemini.cmd"), "@echo off\r\n");
        } else {
          await symlink("../@google/gemini-cli/cli.js", path.join(binDir, "gemini"));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    const result = await installer.install(agent, plan.confirmation);
    expect(invocations).toHaveLength(1);
    const call = invocations[0]!;
    expect(call.command).toBe("npm");
    expect(call.args).toContain("--no-audit");
    expect(call.args).toContain("--no-fund");
    expect(call.args).toContain("--ignore-scripts");
    expect(call.args.at(-1)).toBe("@google/gemini-cli@0.9.0");
    expect(call.env.CODEXHOST_SECRET_TOKEN).toBeUndefined();
    expect(call.env.CODEXHOST_DATA_DIR).toBeUndefined();
    expect(call.env.NODE_OPTIONS).toBeUndefined();
    expect(call.env.PATH).toBe("/usr/bin:/bin");

    // Final command points directly inside versions/0.9.0/npm/node_modules/.bin/gemini, never npx
    expect(result.agentConfig.command).not.toBe("npx");
    expect(result.agentConfig.command).toContain(
      path.join("versions", "0.9.0", "npm", "node_modules", ".bin"),
    );
    expect(result.agentConfig.args).toEqual(["--experimental-acp"]);
  });

  it("installs uvx distribution via isolated UV_TOOL_DIR/UV_TOOL_BIN_DIR and relocates staged shebangs", async () => {
    const dataDir = await makeTempDir("codexhost-acp-install-uvx-");
    const agent: AcpRegistryAgent = {
      id: "kimi",
      name: "Kimi CLI",
      version: "0.4.2",
      distribution: {
        uvx: {
          package: "kimi-cli==0.4.2",
          args: ["acp"],
        },
      },
    };
    const plan = resolvePlatformTarget(agent, { platform: "darwin", arch: "arm64" });
    if (!plan.supported) throw new Error("Expected supported plan");

    const invocations: AcpRegistryCommandInvocation[] = [];
    const installer = new AcpRegistryInstaller({
      dataDir,
      platform: "darwin",
      arch: "arm64",
      environment: {
        PATH: "/usr/bin:/bin",
        CODEXHOST_INTERNAL_KEY: "secret",
      },
      commandRunner: async (invocation) => {
        invocations.push(invocation);
        const uvToolDir = invocation.env.UV_TOOL_DIR!;
        const uvBinDir = invocation.env.UV_TOOL_BIN_DIR!;
        const pythonPath = path.join(uvToolDir, "kimi-cli", "bin", "python");
        await mkdir(path.dirname(pythonPath), { recursive: true });
        await writeFile(pythonPath, "#!/bin/sh\n");
        const launcherPath = path.join(uvBinDir, "kimi-cli");
        await writeFile(launcherPath, `#!${pythonPath}\nimport sys\n`, { mode: 0o755 });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    const result = await installer.install(agent, plan.confirmation);
    expect(invocations).toHaveLength(1);
    const call = invocations[0]!;
    expect(call.command).toBe("uv");
    expect(call.args).toEqual(["tool", "install", "--", "kimi-cli==0.4.2"]);
    expect(call.env.CODEXHOST_INTERNAL_KEY).toBeUndefined();
    expect(call.env.UV_TOOL_DIR).not.toContain(".tmp.");
    expect(call.env.UV_TOOL_BIN_DIR).not.toContain(".tmp.");
    expect(call.env.UV_TOOL_DIR).toContain(path.join("versions", "0.4.2", "uv-tools"));
    expect(call.env.UV_TOOL_BIN_DIR).toContain(path.join("versions", "0.4.2", "uv-bin"));

    // Final command points to installed uv-bin entrypoint with final version dir baked in directly
    expect(result.agentConfig.command).not.toBe("uvx");
    expect(result.agentConfig.command).toContain(
      path.join("versions", "0.4.2", "uv-bin", "kimi-cli"),
    );
    const scriptText = await readFile(result.agentConfig.command, "utf8");
    expect(scriptText).not.toContain(".tmp.");
    expect(scriptText).toContain(
      path.join("versions", "0.4.2", "uv-tools", "kimi-cli", "bin", "python"),
    );

    // Official registry `pkg@version` uvx syntax (e.g. minion-code@0.1.44) is normalized to
    // PEP 508 `pkg==version` for `uv tool install` while preserving the registry targetSpec.
    const minionAgent: AcpRegistryAgent = {
      id: "minion-code",
      name: "Minion Code",
      version: "0.1.44",
      distribution: {
        uvx: {
          package: "minion-code@0.1.44",
          args: ["acp"],
        },
      },
    };
    const minionPlan = resolvePlatformTarget(minionAgent, { platform: "darwin", arch: "arm64" });
    if (!minionPlan.supported) throw new Error("Expected supported minion-code plan");
    const minionInvocations: AcpRegistryCommandInvocation[] = [];
    const minionInstaller = new AcpRegistryInstaller({
      dataDir,
      platform: "darwin",
      arch: "arm64",
      environment: { PATH: "/usr/bin:/bin" },
      commandRunner: async (invocation) => {
        minionInvocations.push(invocation);
        const uvBinDir = invocation.env.UV_TOOL_BIN_DIR!;
        await writeFile(path.join(uvBinDir, "minion-code"), "#!/bin/sh\necho ok\n", {
          mode: 0o755,
        });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    const minionResult = await minionInstaller.install(minionAgent, minionPlan.confirmation);
    expect(minionInvocations[0]?.args).toEqual(["tool", "install", "--", "minion-code==0.1.44"]);
    expect(minionResult.record.targetSpec).toBe("minion-code@0.1.44");
  });

  it("installs uv-bin symlinks directly in the final version directory without staging paths", async () => {
    if (process.platform === "win32") return;
    const dataDir = await makeTempDir("codexhost-acp-install-uvx-sym-");
    const agent: AcpRegistryAgent = {
      id: "uv-sym",
      name: "UV Symlink Agent",
      version: "1.0.0",
      distribution: {
        uvx: { package: "uv-sym==1.0.0" },
      },
    };
    const plan = resolvePlatformTarget(agent, { platform: "darwin", arch: "arm64" });
    if (!plan.supported) throw new Error("Expected supported plan");

    const installer = new AcpRegistryInstaller({
      dataDir,
      platform: "darwin",
      arch: "arm64",
      commandRunner: async (invocation) => {
        const uvToolDir = invocation.env.UV_TOOL_DIR!;
        const uvBinDir = invocation.env.UV_TOOL_BIN_DIR!;
        const targetBin = path.join(uvToolDir, "uv-sym", "bin", "uv-sym");
        await mkdir(path.dirname(targetBin), { recursive: true });
        await writeFile(targetBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });
        await symlink(targetBin, path.join(uvBinDir, "uv-sym"));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    const result = await installer.install(agent, plan.confirmation);
    const linkTarget = await readlink(result.agentConfig.command);
    expect(linkTarget).not.toContain(".tmp.");
    expect(linkTarget).toContain(
      path.join("versions", "1.0.0", "uv-tools", "uv-sym", "bin", "uv-sym"),
    );
  });

  it("blocks unsupported archive formats (.tar.bz2 / bare binary) and falls back to supported npx/uvx", () => {
    const bz2Only: AcpRegistryAgent = {
      id: "bz2-agent",
      name: "BZ2 Agent",
      version: "1.0.0",
      distribution: {
        binary: {
          "darwin-aarch64": {
            archive: "https://cdn.example.com/agent.tar.bz2?download=1#frag",
            cmd: "./agent",
            sha256: "a".repeat(64),
          },
        },
      },
    };
    const blocked = resolvePlatformTarget(bz2Only, { platform: "darwin", arch: "arm64" });
    expect(blocked.supported).toBe(true);
    if (blocked.supported) {
      expect(blocked.canAutoInstall).toBe(false);
      expect(blocked.blockedReason).toBe("unsupportedArchive");
    }

    const bz2WithNpx: AcpRegistryAgent = {
      ...bz2Only,
      id: "bz2-fallback",
      distribution: {
        ...bz2Only.distribution,
        npx: { package: "@org/fallback-agent@1.0.0", args: ["--acp"] },
      },
    };
    const fallback = resolvePlatformTarget(bz2WithNpx, { platform: "darwin", arch: "arm64" });
    expect(fallback.supported).toBe(true);
    if (fallback.supported) {
      expect(fallback.kind).toBe("npx");
      expect(fallback.canAutoInstall).toBe(true);
      expect(fallback.confirmation.args).toEqual(["--acp"]);
    }
  });

  it("blocks SSRF loopback, private, and link-local URLs and redirects", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    for (const blockedUrl of [
      "https://localhost/registry.json",
      "https://127.0.0.1/registry.json",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/registry.json",
      "https://192.168.1.1/registry.json",
      "https://[::1]/registry.json",
    ]) {
      await expect(
        downloadAcpRegistryBytes(blockedUrl, { maxBytes: 1024, fetchImpl: fetchSpy }),
      ).rejects.toThrow(AcpRegistryDownloadError);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    const redirectFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: "https://169.254.169.254/secret" },
      }),
    );
    await expect(
      downloadAcpRegistryBytes("https://cdn.example.com/agent.tar.gz", {
        maxBytes: 1024,
        fetchImpl: redirectFetch,
      }),
    ).rejects.toThrow(AcpRegistryDownloadError);
  });

  it("bounds TAR PAX headers by maxEntries, supports V7 TAR directories, and blocks multi-entry ZIP ratio bypass", async () => {
    const dest = await makeTempDir("codexhost-acp-archive-sec-");

    // 1. TAR PAX x-header flood exceeds maxEntries.
    const paxEntry = buildPaxRecord("path", "a.txt");
    const paxFlood = buildTar([
      { name: "pax-1", typeflag: "x", content: paxEntry },
      { name: "pax-2", typeflag: "x", content: paxEntry },
      { name: "pax-3", typeflag: "x", content: paxEntry },
      { name: "a.txt", typeflag: "0", content: "ok" },
    ]);
    await expect(
      extractSafeArchive(paxFlood, "https://cdn.example.com/flood.tar", dest, { maxEntries: 2 }),
    ).rejects.toThrow(AcpRegistryArchiveError);

    // 2. V7 TAR directory entry (typeflag '0' with trailing '/').
    const v7Dest = await makeTempDir("codexhost-acp-v7-dir-");
    const v7Tar = buildTar([
      { name: "bin/", typeflag: "0", content: "" },
      { name: "bin/run", typeflag: "0", content: "ok" },
    ]);
    const extracted = await extractSafeArchive(v7Tar, "https://cdn.example.com/v7.tar", v7Dest);
    expect(extracted.files).toEqual(["bin/run"]);

    // 3. Multi-entry ZIP where each entry is below expansionFloorBytes but total violates cumulative ratio.
    const bigZero = Buffer.alloc(64 * 1024, 0x41);
    const bombZip = buildZip(
      Array.from({ length: 4 }, (_, i) => ({
        name: `f${i}.txt`,
        content: bigZero,
        compress: true,
      })),
    );
    await expect(
      extractSafeArchive(bombZip, "https://cdn.example.com/bomb.zip", dest, {
        expansionFloorBytes: 100 * 1024,
        maxExpansionRatio: 10,
      }),
    ).rejects.toThrow(AcpRegistryArchiveError);
  });

  it("isolates user-authored custom ACP agents from Registry install overwrite and uninstall deletion, and tolerates corrupt installed.json", async () => {
    const dataDir = await makeTempDir("codexhost-acp-ownership-");
    const agentsStore = new CustomAcpAgentsStore({ CODEXHOST_DATA_DIR: dataDir });
    await agentsStore.write({
      version: 1,
      agents: [
        {
          id: "acp.my-tool",
          name: "My Handcrafted Tool",
          command: "/usr/local/bin/my-handcrafted-tool",
          args: ["--custom"],
          enabled: true,
        },
      ],
    });

    const agent: AcpRegistryAgent = {
      id: "my-tool",
      name: "Registry Tool",
      version: "1.0.0",
      distribution: { npx: { package: "my-tool@1.0.0" } },
    };
    const plan = resolvePlatformTarget(agent, { platform: "darwin", arch: "arm64" });
    if (!plan.supported) throw new Error("Expected supported plan");

    const installer = new AcpRegistryInstaller({
      dataDir,
      agentsStore,
      platform: "darwin",
      arch: "arm64",
      commandRunner: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });

    // Install must refuse to clobber the user-authored custom agent.
    await expect(installer.install(agent, plan.confirmation)).rejects.toThrow(
      AcpRegistryInstallError,
    );
    // Uninstall must not delete the user-authored custom agent entry.
    const uninstalled = await installer.uninstall("my-tool");
    expect(uninstalled.removedConfig).toBe(false);
    expect((await agentsStore.read()).agents).toHaveLength(1);

    // Corrupt installed.json for one entry must not break listInstalled().
    const corruptDir = path.join(dataDir, "acp-agents", "broken-agent");
    await mkdir(corruptDir, { recursive: true });
    await writeFile(path.join(corruptDir, "installed.json"), "{not-valid-json", "utf8");
    expect(await installer.listInstalled()).toEqual([]);
  });
});
