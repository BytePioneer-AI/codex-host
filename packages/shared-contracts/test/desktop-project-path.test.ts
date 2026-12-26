import { expect, it } from "vitest";
import { desktopProjectPathKey, workspaceRootPathKey } from "../src/desktop-project-definitions.js";

it.each([
  ["/Workspace/App", "/workspace/app"],
  ["/Workspace/App/", "/workspace/app"],
  ["/", "/"],
  ["C:\\Work\\Project", "/mnt/c/work/project"],
  ["C:\\Work\\Project\\", "/mnt/c/work/project"],
  ["C:\\", "/mnt/c"],
  ["\\\\?\\C:\\Work\\Project", "/mnt/c/work/project"],
  ["\\\\wsl.localhost\\Ubuntu\\home\\Work", "/home/work"],
  ["\\\\wsl.localhost\\Ubuntu\\home\\Work\\", "/home/work"],
  ["\\\\wsl$\\Ubuntu", "/"],
  ["\\\\?\\UNC\\Server\\Share\\Work", "//server/share/work"],
  ["\\\\?\\UNC\\Server\\Share\\Work\\", "//server/share/work"],
  ["\\\\Other\\Share\\Work", "//other/share/work"],
])("matches the Desktop sidebar path %s", (path, key) => {
  expect(desktopProjectPathKey(path)).toBe(key);
});

it.each([
  ["/work/API", "/work/API"],
  ["/work/api/", "/work/api"],
  ["/", "/"],
  ["C:\\Work\\API\\", "/mnt/c/work/api"],
  ["c:/work/api", "/mnt/c/work/api"],
  ["\\\\Server\\Share\\API\\", "//server/share/api"],
])("preserves POSIX case and normalizes Windows paths for %s", (path, key) => {
  expect(workspaceRootPathKey(path)).toBe(key);
});
