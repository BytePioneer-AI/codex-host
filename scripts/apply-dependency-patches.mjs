/**
 * Apply dependency patches after `npm install`.
 *
 * npm installs the pinned packages, then this script applies patches for ACME
 * transport errors, document preview, terminal helpers, Markdown URL boundaries,
 * and Qwen Code SDK child stdin errors.
 * A patch already present is skipped so
 * repeated installs stay idempotent.
 */

import { chmodSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

const repositoryRoot = resolve(import.meta.dirname, "..");

/** Patch file and the installed package root it applies to. */
const patches = [
  ["patches/acme-client@5.4.0.patch", "node_modules/acme-client"],
  ["patches/@fortune-sheet__core@1.0.4.patch", "node_modules/@fortune-sheet/core"],
  ["patches/@fortune-sheet__react@1.0.4.patch", "node_modules/@fortune-sheet/react"],
  ["patches/exceljs@4.4.0.patch", "node_modules/exceljs"],
  ["patches/node-pty@1.2.0-beta.15.patch", "node_modules/node-pty"],
  ["patches/@qwen-code__sdk@0.1.26.patch", "node_modules/@qwen-code/sdk"],
  [
    "patches/mdast-util-gfm-autolink-literal@2.0.1.patch",
    "node_modules/mdast-util-gfm-autolink-literal",
  ],
  [
    "patches/mdast-util-gfm-autolink-literal@2.0.1-safari15.patch",
    "node_modules/mdast-util-gfm-autolink-literal",
  ],
  [
    "patches/micromark-extension-gfm-autolink-literal@2.1.0.patch",
    "node_modules/micromark-extension-gfm-autolink-literal",
  ],
];

/**
 * Run `git apply` with one patch and a package-relative target.
 * @param {string} patch - absolute patch path.
 * @param {string} directory - target directory relative to the repository root.
 * @param {boolean} reverse - check the reverse application instead of applying.
 * @returns {boolean} whether the command succeeded.
 */
function apply(patch, directory, reverse = false) {
  const result = spawnSync(
    "git",
    ["apply", "--directory", directory, "-p1", ...(reverse ? ["--reverse", "--check"] : []), patch],
    { cwd: repositoryRoot, stdio: "pipe", encoding: "utf8" },
  );
  return result.status === 0;
}

/**
 * A patch stacked on an earlier patch for the same package can share context lines,
 * so once the later patch is applied the earlier one no longer reverse-applies.
 * @param {number} index - index of the earlier patch in `patches`.
 * @returns {boolean} whether a later patch for the same package is applied.
 */
function appliedByLaterPatch(index) {
  const [, directory] = patches[index];
  for (let later = index + 1; later < patches.length; later += 1) {
    const [laterPatchFile, laterDirectory] = patches[later];
    if (laterDirectory !== directory) continue;
    if (apply(resolve(repositoryRoot, laterPatchFile), directory, true)) return true;
  }
  return false;
}

for (const [index, [patchFile, directory]] of patches.entries()) {
  const patch = resolve(repositoryRoot, patchFile);
  if (!existsSync(resolve(repositoryRoot, directory))) {
    throw new Error(`apply-dependency-patches: ${directory} is not installed`);
  }
  const content = readFileSync(patch, "utf8");
  if (content.length === 0) throw new Error(`apply-dependency-patches: ${patchFile} is empty`);
  if (apply(patch, directory, true)) continue;
  if (apply(patch, directory)) {
    console.log(`apply-dependency-patches: ${patchFile}`);
    continue;
  }
  if (appliedByLaterPatch(index)) continue;
  throw new Error(`apply-dependency-patches: ${patchFile} does not apply to ${directory}`);
}

// npm strips the executable bit from node-pty's prebuilt spawn helper.
for (const helper of [
  `node_modules/node-pty/prebuilds/${process.platform}-${process.arch}/spawn-helper`,
  "node_modules/node-pty/build/Release/spawn-helper",
]) {
  const path = resolve(repositoryRoot, helper);
  if (existsSync(path)) chmodSync(path, 0o755);
}
