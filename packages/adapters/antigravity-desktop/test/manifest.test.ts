import { readFile } from "node:fs/promises";

import { expect, it } from "vitest";

const packageRoot = new URL("../", import.meta.url);

it("publishes the official Antigravity icon as a packaged plugin asset", async () => {
  const manifest = JSON.parse(await readFile(new URL("./manifest.json", packageRoot), "utf8")) as {
    icon?: string;
  };
  const packageJson = JSON.parse(
    await readFile(new URL("./package.json", packageRoot), "utf8"),
  ) as { files?: string[] };
  expect(manifest.icon).toBe("./assets/icon.svg");
  expect(packageJson.files).toContain("assets");
  expect(await readFile(new URL("./assets/icon.svg", packageRoot), "utf8")).toMatch(/^<svg\s/u);
});
