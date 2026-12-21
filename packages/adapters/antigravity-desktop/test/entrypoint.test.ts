import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";

it("runs only the invoked Desktop entry on Node versions without import.meta.main", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agd entry #"));
  try {
    await build({
      absWorkingDir: join(import.meta.dirname, ".."),
      entryPoints: { sidecar: "src/sidecar.ts", stop: "src/stop-main.ts" },
      outdir: dir,
      outExtension: { ".js": ".mjs" },
      platform: "node",
      format: "esm",
      bundle: true,
      define: { "import.meta.main": "undefined" },
      banner: {
        js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
      },
    });
    const run = (...args: string[]) =>
      spawnSync(process.execPath, args, {
        cwd: dir,
        input: "{}",
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, HOME: dir, USERPROFILE: dir, ANTIGRAVITY_EXECUTABLE_DATA_DIR: "" },
        timeout: 4000,
      });
    for (const name of ["sidecar.mjs", "stop.mjs"]) {
      const url = pathToFileURL(join(dir, name)).href;
      const imported = run(
        "--input-type=module",
        "-e",
        "await import(" + JSON.stringify(url) + ")",
      );
      expect(imported.status, imported.stderr).toBe(0);
      expect(imported.stdout).toBe("");
    }
    expect.soft(run("stop.mjs").stdout.trim()).toBe("{}");
    expect(run("sidecar.mjs").stderr).toContain("configurationRequired");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
