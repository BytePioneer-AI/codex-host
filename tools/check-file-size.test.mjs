import { mkdtemp, mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  compareToBaseline,
  computeUpdatedBaseline,
  countLines,
  isExemptFile,
  readBaseline,
  runFileSizeCheck,
  scanRepositoryFiles,
} from "./check-file-size.mjs";

const tempDirs = [];

async function createTempRepo() {
  const dir = await mkdtemp(join(tmpdir(), "codexhost-file-size-"));
  tempDirs.push(dir);
  return dir;
}

async function writeLines(rootDir, relativePath, lineCount) {
  const filePath = join(rootDir, relativePath);
  await mkdir(dirname(filePath), { recursive: true });
  const content = lineCount === 0 ? "" : `${"line\n".repeat(lineCount)}`;
  await writeFile(filePath, content, "utf8");
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("file size scanning and exemptions", () => {
  it.each([
    ["empty file", "", 0],
    ["single line without newline", "const a = 1;", 1],
    ["single line with LF", "const a = 1;\n", 1],
    ["multiline with CRLF", "a\r\nb\r\nc\r\n", 3],
    ["multiline without trailing newline", "a\nb\nc", 3],
  ])("counts lines for %s", (_label, text, expected) => {
    expect(countLines(text)).toBe(expected);
  });

  it("ignores exempt directories and files when scanning", async () => {
    const rootDir = await createTempRepo();
    await writeLines(rootDir, "packages/a/src/real.ts", 12);
    await writeLines(rootDir, "crates/launcher/src/lib.rs", 15);
    await writeLines(rootDir, "packages/a/src/real.test.ts", 200);
    await writeLines(rootDir, "packages/a/src/real.spec.tsx", 200);
    await writeLines(rootDir, "packages/a/src/types.d.ts", 200);
    await writeLines(rootDir, "packages/a/src/prices.generated.ts", 200);
    await writeLines(rootDir, "packages/a/dist/bundle.js", 200);
    await writeLines(rootDir, "packages/a/vendor/dep.ts", 200);
    await writeLines(rootDir, "packages/a/test/helper.ts", 200);
    await writeLines(rootDir, "packages/a/fixtures/sample.ts", 200);
    await writeLines(rootDir, "packages/a/migrations/001.ts", 200);
    await writeLines(rootDir, "apps/web-ui/packages/a/generated/remote.js", 200);
    await writeLines(rootDir, "apps/web-ui/packages/a/host/typert.host.js", 200);
    await writeLines(rootDir, "apps/web-ui/packages/client/a/locales.ts", 200);
    await writeLines(rootDir, "packages/a/src/locales.ts", 20);
    await writeLines(rootDir, "crates/launcher/src/foo_tests.rs", 200);
    await writeLines(rootDir, "crates/updater/src/tests.rs", 200);
    await writeLines(rootDir, "crates/launcher/target/debug/out.rs", 200);

    expect(await scanRepositoryFiles({ rootDir })).toEqual({
      "crates/launcher/src/lib.rs": 15,
      "packages/a/src/locales.ts": 20,
      "packages/a/src/real.ts": 12,
    });
    expect(isExemptFile("packages/renderer-extension/src/settings/localization.ts")).toBe(true);
    expect(isExemptFile("apps/web-ui/packages/client/ui-primitives/src/icons/index.tsx")).toBe(
      true,
    );
  });
});

describe("file size ratchet baseline", () => {
  it("passes new files at/below ceiling and fails new files above ceiling", () => {
    const result = compareToBaseline(
      {
        "packages/a/src/ok.ts": 100,
        "packages/a/src/too-big.ts": 101,
      },
      {},
      100,
    );
    expect(result).toEqual({
      regressions: [
        { file: "packages/a/src/too-big.ts", lines: 101, allowed: 100, kind: "exceeded-ceiling" },
      ],
      stale: [],
    });
  });

  it("enforces recorded limits for baselined files and flags stale entries", () => {
    const baseline = {
      "packages/a/src/steady.ts": 150,
      "packages/a/src/grew.ts": 150,
      "packages/a/src/shrunk.ts": 180,
      "packages/a/src/resolved.ts": 140,
      "packages/a/src/deleted.ts": 160,
    };
    const current = {
      "packages/a/src/steady.ts": 150,
      "packages/a/src/grew.ts": 151,
      "packages/a/src/shrunk.ts": 130,
      "packages/a/src/resolved.ts": 100,
    };
    expect(compareToBaseline(current, baseline, 100)).toEqual({
      regressions: [
        { file: "packages/a/src/grew.ts", lines: 151, allowed: 150, kind: "exceeded-baseline" },
      ],
      stale: [
        { file: "packages/a/src/deleted.ts", lines: 0, allowed: 160, reason: "missing" },
        { file: "packages/a/src/resolved.ts", lines: 100, allowed: 140, reason: "below-ceiling" },
        { file: "packages/a/src/shrunk.ts", lines: 130, allowed: 180, reason: "shrunk" },
      ],
    });
  });

  it("update lowers shrunk entries, drops deleted/resolved entries, and never raises limits", async () => {
    const rootDir = await createTempRepo();
    const baselinePath = join(rootDir, "tools", "file-size-baseline.json");
    await mkdir(dirname(baselinePath), { recursive: true });

    await writeLines(rootDir, "packages/a/src/shrunk.ts", 140);
    await writeLines(rootDir, "packages/a/src/resolved.ts", 100);
    await writeLines(rootDir, "packages/a/src/deleted.ts", 160);
    await writeLines(rootDir, "packages/a/src/grew.ts", 150);

    // Seed initial baseline with ceiling 100.
    const seeded = await runFileSizeCheck({
      rootDir,
      baselinePath,
      maxLines: 100,
      update: true,
      seed: true,
    });
    expect(seeded.files).toEqual({
      "packages/a/src/deleted.ts": 160,
      "packages/a/src/grew.ts": 150,
      "packages/a/src/shrunk.ts": 140,
    });

    // Mutate files: shrink one, drop one below ceiling, delete one, grow one, add a new oversized file.
    await writeLines(rootDir, "packages/a/src/shrunk.ts", 120);
    await writeLines(rootDir, "packages/a/src/grew.ts", 170);
    await writeLines(rootDir, "packages/a/src/new-oversized.ts", 110);
    await unlink(join(rootDir, "packages/a/src/deleted.ts"));

    const updated = await runFileSizeCheck({
      rootDir,
      baselinePath,
      maxLines: 100,
      update: true,
    });
    expect(updated.files).toEqual({
      "packages/a/src/grew.ts": 150,
      "packages/a/src/shrunk.ts": 120,
    });
    expect(updated.regressions).toEqual([
      { file: "packages/a/src/grew.ts", lines: 170, allowed: 150, kind: "exceeded-baseline" },
      {
        file: "packages/a/src/new-oversized.ts",
        lines: 110,
        allowed: 100,
        kind: "exceeded-ceiling",
      },
    ]);

    // Verify persisted file matches sorted ratchet state and drops resolved entries cleanly.
    expect(await readBaseline(baselinePath)).toEqual({
      maxLines: 100,
      files: {
        "packages/a/src/grew.ts": 150,
        "packages/a/src/shrunk.ts": 120,
      },
    });

    // Dropping shrunk.ts to <= ceiling removes it completely on next --update.
    expect(
      computeUpdatedBaseline(
        { "packages/a/src/shrunk.ts": 100 },
        { "packages/a/src/shrunk.ts": 120 },
        { maxLines: 100 },
      ),
    ).toEqual({ files: {}, regressions: [] });
  });
});
