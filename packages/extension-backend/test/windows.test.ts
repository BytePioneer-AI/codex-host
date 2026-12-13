import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createExtensionWindows } from "../src/windows.js";

it("allows a retry after the installed window executable fails to spawn", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "extension-window-"));
  const executable = path.join(directory, "unlaunchable.exe");
  await writeFile(executable, "invalid executable", { mode: 0o600 });
  const windows = createExtensionWindows(executable, directory);
  try {
    expect(windows.available).toBe(true);
    const options = { url: "http://127.0.0.1:1234/", width: 240, height: 280 };
    await expect(windows.open(options)).rejects.toThrow();
    await expect(windows.open(options)).rejects.toThrow();
  } finally {
    await windows.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("rejects external Host routes before launching a main window", async () => {
  const windows = createExtensionWindows(process.execPath, tmpdir(), tmpdir());
  for (const route of [
    "https://example.com/",
    "//example.com/",
    "/settings",
    "/?token=secret",
    "/?TOKEN=secret",
    "/\\evil",
  ])
    await expect(windows.showHost(route)).rejects.toThrow("root-relative route");
});

it("rejects invalid Thread ids before launching a session window", async () => {
  const windows = createExtensionWindows(process.execPath, tmpdir(), tmpdir());
  for (const threadId of ["", "x".repeat(1025), "\uD800", 42 as unknown as string])
    await expect(windows.openSession?.(threadId)).rejects.toThrow("Thread id");
});

it("accepts Thread ids whose encoded session route exceeds the general route limit", async () => {
  const windows = createExtensionWindows(process.execPath, tmpdir(), tmpdir());
  // process.execPath (Node) exits nonzero on the shell's --data-dir flag, so a
  // validation pass surfaces as a launch failure, not a Thread id rejection.
  for (const threadId of ["é".repeat(340), "中".repeat(1024)])
    await expect(windows.openSession?.(threadId)).rejects.toThrow("could not be opened");
});

it("requires the Desktop Shell before opening a Thread", async () => {
  const windows = createExtensionWindows(process.execPath, tmpdir());
  await expect(windows.openSession?.("thread-1")).rejects.toThrow("navigation is unavailable");
});

it("marks click-through unsupported on Linux Wayland while keeping managed windows available", () => {
  const x11 = createExtensionWindows(
    process.execPath,
    tmpdir(),
    tmpdir(),
    { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" },
    "linux",
  );
  expect(x11.available).toBe(true);
  expect(x11.clickThroughSupported).toBe(true);

  const waylandDisplay = createExtensionWindows(
    process.execPath,
    tmpdir(),
    tmpdir(),
    { WAYLAND_DISPLAY: "wayland-0" },
    "linux",
  );
  expect(waylandDisplay.available).toBe(true);
  expect(waylandDisplay.clickThroughSupported).toBe(false);

  const waylandSession = createExtensionWindows(
    process.execPath,
    tmpdir(),
    tmpdir(),
    { XDG_SESSION_TYPE: "wayland" },
    "linux",
  );
  expect(waylandSession.available).toBe(true);
  expect(waylandSession.clickThroughSupported).toBe(false);

  const unavailable = createExtensionWindows(
    undefined,
    tmpdir(),
    tmpdir(),
    { DISPLAY: ":0" },
    "linux",
  );
  expect(unavailable.available).toBe(false);
  expect(unavailable.clickThroughSupported).toBe(false);
});
