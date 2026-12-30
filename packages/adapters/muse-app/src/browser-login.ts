// SPDX-License-Identifier: LGPL-3.0-or-later
// Cookie parsing and temporary isolated Chrome/Edge CDP login helper for Meta Muse (muse.ai).

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import WebSocket from "ws";

export interface MuseBrowserLoginSession {
  readonly cookies: () => Promise<Record<string, string>>;
  close(): Promise<void>;
}

/** Parses Cookie header, Copy as cURL, Netscape cookie jar, or JSON cookie collections. */
export function parseMuseCookieInput(rawInput: string | undefined): {
  cookies: Record<string, string>;
  cookieHeader: string;
} {
  const input = rawInput?.trim() ?? "";
  if (!input) {
    throw new Error("Muse session cookies are required");
  }
  if (input.includes("\0")) {
    throw new Error("Muse session cookies contain invalid control characters");
  }

  const cookies: Record<string, string> = {};
  const addPair = (rawName: string, rawValue: string): void => {
    const name = rawName.trim();
    const value = rawValue.trim();
    if (!name || !value) return;
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u.test(name)) return;
    if (/[\r\n\0]/u.test(value)) return;
    cookies[name] = value;
  };

  if (input.startsWith("{") || input.startsWith("[")) {
    try {
      const parsed = JSON.parse(input) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === "object" && !Array.isArray(item)) {
            const record = item as Record<string, unknown>;
            if (typeof record.name === "string" && typeof record.value === "string") {
              addPair(record.name, record.value);
            }
          }
        }
      } else if (parsed && typeof parsed === "object") {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === "string") addPair(key, value);
        }
      }
    } catch {
      // Fall through to text parsers.
    }
  }

  if (Object.keys(cookies).length === 0 && /\bcurl\b/iu.test(input)) {
    const headerMatch =
      /(?:-H|--header)\s+['"]cookie\s*:\s*([^'"]+)['"]/iu.exec(input) ??
      /(?:-b|--cookie)\s+['"]([^'"]+)['"]/iu.exec(input);
    if (headerMatch?.[1]) {
      parseCookieHeaderLine(headerMatch[1], addPair);
    }
  }

  if (Object.keys(cookies).length === 0 && input.includes("\t")) {
    for (const line of input.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed || (trimmed.startsWith("#") && !trimmed.startsWith("#HttpOnly_"))) continue;
      const cols = trimmed.replace(/^#HttpOnly_/u, "").split("\t");
      if (cols.length >= 7) {
        const domain = cols[0]!.toLowerCase();
        if (!domain.includes("muse.ai") && !domain.includes("metaaivm.com")) continue;
        addPair(cols[5]!, cols[6]!);
      }
    }
  }

  if (Object.keys(cookies).length === 0) {
    parseCookieHeaderLine(input.replace(/^cookie\s*:\s*/iu, ""), addPair);
  }

  const entries = Object.entries(cookies);
  if (entries.length === 0) {
    throw new Error(
      "Could not parse any valid cookies. Paste a Cookie header, Copy as cURL, or Netscape cookie jar.",
    );
  }
  return {
    cookies,
    cookieHeader: entries.map(([name, value]) => `${name}=${value}`).join("; "),
  };
}

function parseCookieHeaderLine(line: string, addPair: (name: string, value: string) => void): void {
  for (const segment of line.split(";")) {
    const eq = segment.indexOf("=");
    if (eq <= 0) continue;
    addPair(segment.slice(0, eq), segment.slice(eq + 1));
  }
}

export function detectLocalChromiumExecutable(platform: string = process.platform): string | null {
  const candidates =
    platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : platform === "win32"
        ? [
            path.join(
              process.env.PROGRAMFILES ?? "C:\\Program Files",
              "Google\\Chrome\\Application\\chrome.exe",
            ),
            path.join(
              process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)",
              "Microsoft\\Edge\\Application\\msedge.exe",
            ),
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/microsoft-edge",
          ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export async function launchIsolatedCdpBrowser(
  executable: string,
  startUrl: string,
): Promise<MuseBrowserLoginSession> {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "codexhost-muse-login-"));
  let child: ChildProcess | undefined;
  let closed = false;

  const cleanup = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (child && child.exitCode === null) child.kill("SIGKILL");
          resolve();
        }, 2_000);
        timer.unref();
        child?.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  };

  try {
    child = spawn(
      executable,
      [
        `--user-data-dir=${profileDir}`,
        "--remote-debugging-port=0",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        startUrl,
      ],
      { stdio: ["ignore", "ignore", "pipe"], windowsHide: false },
    );

    const wsUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for temporary browser DevTools endpoint")),
        15_000,
      );
      timer.unref();
      let stderr = "";
      child!.stderr?.setEncoding("utf8");
      child!.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
        const match =
          /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/u.exec(
            stderr,
          );
        if (match?.[1]) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      child!.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child!.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Temporary browser exited before ready (code ${code ?? "null"})`));
      });
    });

    const readCookies = async (): Promise<Record<string, string>> => {
      if (closed) return {};
      const ws = new WebSocket(wsUrl);
      return new Promise<Record<string, string>>((resolve, reject) => {
        const timer = setTimeout(() => {
          ws.terminate();
          reject(new Error("CDP Storage.getCookies timed out"));
        }, 5_000);
        timer.unref();
        ws.once("open", () => {
          ws.send(JSON.stringify({ id: 1, method: "Storage.getCookies", params: {} }));
        });
        ws.once("message", (raw) => {
          clearTimeout(timer);
          ws.close();
          try {
            const parsed = JSON.parse(String(raw)) as {
              result?: { cookies?: Array<{ name?: string; value?: string; domain?: string }> };
            };
            const out: Record<string, string> = {};
            for (const cookie of parsed.result?.cookies ?? []) {
              const domain = (cookie.domain ?? "").toLowerCase();
              if (!domain.includes("muse.ai") && !domain.includes("metaaivm.com")) continue;
              if (cookie.name && cookie.value) out[cookie.name] = cookie.value;
            }
            resolve(out);
          } catch (error) {
            reject(error);
          }
        });
        ws.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });
    };

    return { cookies: readCookies, close: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
