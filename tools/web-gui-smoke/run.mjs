/* global document */
/**
 * Lightweight, zero-assertion Web GUI crash/health smoke runner.
 *
 * Boots a fully isolated shared Host (`packages/host-runtime`) + Web server (`@codexhost/web-server`)
 * on ephemeral local ports with a throwaway temp HOME/dataDir, `CODEXHOST_WEB_SERVICE=0`, and the
 * deterministic `tools/fake-harness/` plugin installed into `<dataDir>/plugins/`.
 *
 * Walks core Web UI surfaces across desktop + mobile viewports, light + dark themes, and EN + zh-CN,
 * including a full Fake Harness streaming + approval interaction turn. Fails immediately on uncaught
 * page errors, renderer/server crashes, visible ErrorBoundaries, fatal React console errors, or HTTP 5xx.
 *
 * Usage:
 *   node tools/web-gui-smoke/run.mjs [--out <dir>] [--browser-path <path>] [--timeout-ms <ms>] [--keep-temp]
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { chromium } from "@playwright/test";
import { installFakeHarnessPlugin } from "../fake-harness/install.mjs";

const TOOL_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TOOL_DIR, "../..");
const HOST_RUNTIME_ENTRY = join(REPO_ROOT, "packages/host-runtime/dist/main.js");
const WEB_SERVER_ROOT = join(REPO_ROOT, "packages/web-server");
const WEB_UI_ROOT = join(REPO_ROOT, "apps/web-ui");
const WEB_UI_DIST_INDEX = join(WEB_UI_ROOT, "apps/web/dist/index.html");

const FATAL_CONSOLE_PATTERNS = [
  /Maximum update depth exceeded/iu,
  /Too many re-renders/iu,
  /getSnapshot should be cached/iu,
  /Minified React error/iu,
];

function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      out: { type: "string" },
      "browser-path": { type: "string" },
      "timeout-ms": { type: "string" },
      "keep-temp": { type: "boolean", default: false },
    },
    allowPositionals: false,
  });

  const timeoutMs = values["timeout-ms"] ? Number(values["timeout-ms"]) : 25_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) {
    throw new Error("--timeout-ms must be a number >= 1000");
  }

  const outDir = values.out
    ? resolve(values.out)
    : mkdtempSync(join(tmpdir(), "codexhost-web-smoke-out-"));
  mkdirSync(outDir, { recursive: true });

  return {
    outDir,
    browserPath: values["browser-path"] ?? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    timeoutMs,
    keepTemp: Boolean(values["keep-temp"]),
  };
}

function cleanBaseEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.toUpperCase().startsWith("CODEXHOST_") &&
        key !== "NODE_OPTIONS" &&
        key !== "NODE_PATH",
    ),
  );
}

async function stopProcess(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolveExit) => {
    child.once("exit", () => resolveExit());
  });
  child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }, 5000);
  await exited;
  clearTimeout(timer);
}

async function waitForFileContent(filePath, timeoutMs, isAborted) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const abortReason = isAborted();
    if (abortReason) throw new Error(abortReason);
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, "utf8").trim();
      if (content.length > 0) return content;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ready file ${filePath}`);
}

async function startIsolatedRuntime(tempRoot, timeoutMs, children, onFatalExit) {
  const homeDir = join(tempRoot, "home");
  const dataDir = join(tempRoot, "data");
  const webDataDir = join(tempRoot, "web-data");
  const codexHomeDir = join(tempRoot, "codex-home");
  const workspaceDir = join(tempRoot, "workspace");
  const bundledPluginsDir = join(tempRoot, "bundled-plugins");
  const readyFile = join(tempRoot, "shared-host.ready");

  for (const dir of [homeDir, dataDir, webDataDir, codexHomeDir, workspaceDir, bundledPluginsDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(workspaceDir, "smoke-check.txt"), "baseline\n", "utf8");
  writeFileSync(
    join(bundledPluginsDir, "enabled.json"),
    `${JSON.stringify({ version: 1, enabled: [] })}\n`,
    "utf8",
  );
  installFakeHarnessPlugin(dataDir);

  const sharedEnv = {
    ...cleanBaseEnv(),
    HOME: homeDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: join(tempRoot, "local-app-data"),
    XDG_RUNTIME_DIR: join(tempRoot, "xdg-runtime"),
    CODEXHOST_DATA_DIR: dataDir,
    CODEX_HOME: codexHomeDir,
    CODEXHOST_WEB_SERVICE: "0",
    CODEXHOST_CONSOLE_PORT: "0",
    CODEXHOST_EXTERNAL_CLIENT_PORT: "off",
  };
  mkdirSync(sharedEnv.LOCALAPPDATA, { recursive: true });
  mkdirSync(sharedEnv.XDG_RUNTIME_DIR, { recursive: true });

  const hostLogs = [];
  const webLogs = [];
  let hostExitedReason = null;

  const hostChild = spawn(
    process.execPath,
    [
      HOST_RUNTIME_ENTRY,
      "--codexhost-shared-host",
      "--data",
      dataDir,
      "--plugins",
      bundledPluginsDir,
      "--codex-home",
      codexHomeDir,
      "--ready-file",
      readyFile,
    ],
    {
      cwd: REPO_ROOT,
      env: sharedEnv,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  children.host = hostChild;
  hostChild.once("error", (error) => {
    hostExitedReason = `Shared Host failed: ${error.message}`;
    if (!children.stopping) onFatalExit(hostExitedReason);
  });
  hostChild.stdout.on("data", (chunk) => hostLogs.push(String(chunk)));
  hostChild.stderr.on("data", (chunk) => hostLogs.push(String(chunk)));
  hostChild.once("exit", (code, signal) => {
    if (!children.stopping) {
      hostExitedReason = `Shared Host exited prematurely (code=${String(code)}, signal=${String(signal)})`;
      onFatalExit(hostExitedReason);
    }
  });

  const readyMessage = await waitForFileContent(readyFile, timeoutMs, () => hostExitedReason);
  if (readyMessage !== "ready") {
    throw new Error(`Shared Host failed to start: ${readyMessage}\n${hostLogs.join("")}`);
  }

  if (children.stopping) throw new Error("Smoke run interrupted");
  const webChild = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "src/main.ts",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--data",
      webDataDir,
      "--ch-data",
      dataDir,
      "--workspace",
      workspaceDir,
      "--no-auth",
      "--web-build-root",
      WEB_UI_ROOT,
    ],
    {
      cwd: WEB_SERVER_ROOT,
      env: sharedEnv,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  children.web = webChild;
  webChild.stdout.on("data", (chunk) => webLogs.push(String(chunk)));
  webChild.stderr.on("data", (chunk) => webLogs.push(String(chunk)));
  webChild.once("exit", (code, signal) => {
    if (!children.stopping) {
      onFatalExit(`Web server exited prematurely (code=${String(code)}, signal=${String(signal)})`);
    }
  });

  const serverUrl = await new Promise((resolveUrl, rejectUrl) => {
    const lines = createInterface({ input: webChild.stdout });
    const timer = setTimeout(() => {
      lines.close();
      rejectUrl(new Error(`Web server startup timed out:\n${webLogs.join("")}`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      lines.close();
      webChild.stdout.resume();
    };
    lines.on("line", (line) => {
      const match = /^codexhost web: (http:\/\/\S+)/u.exec(line);
      if (match) {
        cleanup();
        resolveUrl(match[1]);
      }
    });
    webChild.once("error", (error) => {
      cleanup();
      rejectUrl(error);
    });
    webChild.once("exit", (code, signal) => {
      cleanup();
      rejectUrl(
        new Error(
          `Web server exited before listening (code=${String(code)}, signal=${String(signal)}):\n${webLogs.join("")}`,
        ),
      );
    });
  });

  return {
    serverUrl,
    serverOrigin: new URL(serverUrl).origin,
    getLogsTail() {
      return {
        host: hostLogs.join("").slice(-4000),
        web: webLogs.join("").slice(-4000),
      };
    },
  };
}

async function launchBrowser(browserPath) {
  // The runner must finish stopping Host and Web before exiting on Ctrl+C.
  const launchOptions = {
    headless: true,
    handleSIGINT: false,
    handleSIGTERM: false,
    args: process.platform === "linux" ? ["--no-sandbox"] : [],
  };
  if (browserPath) {
    const browser = await chromium.launch({
      ...launchOptions,
      executablePath: browserPath,
    });
    return { browser, kind: `executable:${browserPath}` };
  }

  try {
    const browser = await chromium.launch({
      ...launchOptions,
      channel: "chrome",
    });
    return { browser, kind: "channel:chrome" };
  } catch (chromeError) {
    try {
      const browser = await chromium.launch(launchOptions);
      return { browser, kind: "playwright:chromium" };
    } catch (chromiumError) {
      throw new Error(
        `Failed to launch system Chrome (${chromeError instanceof Error ? chromeError.message : String(chromeError)}) ` +
          `and Playwright Chromium (${chromiumError instanceof Error ? chromiumError.message : String(chromiumError)}). ` +
          "Pass --browser-path <executable> to specify a browser binary.",
        { cause: chromiumError },
      );
    }
  }
}

async function selectAppearanceSettings(page, dialog, { theme, locale }, timeoutMs) {
  const appearanceNav = dialog
    .locator('button:has-text("Appearance"):visible, button:has-text("外观与显示"):visible')
    .first();
  if (await appearanceNav.isVisible().catch(() => false)) {
    await appearanceNav.click();
    await page.waitForTimeout(250);
  }

  if (locale) {
    const trigger = dialog.locator('button[aria-haspopup="menu"]:has(> span[lang]):visible');
    await trigger.click({ timeout: timeoutMs });
    await page
      .locator(`[role="menuitemradio"]:visible span[lang="${locale}"]`)
      .click({ timeout: timeoutMs });
    await waitForThemeAndLocale(page, { locale }, timeoutMs);
  }

  if (theme) {
    const themeBtn = dialog
      .locator(
        theme === "dark"
          ? 'button:has-text("Dark"):visible, button:has-text("深色"):visible'
          : 'button:has-text("Light"):visible, button:has-text("浅色"):visible',
      )
      .first();
    await themeBtn.waitFor({ state: "visible", timeout: Math.min(timeoutMs, 5000) });
    await themeBtn.click();
    await page.waitForTimeout(200);
  }

  await waitForThemeAndLocale(page, { theme, locale }, timeoutMs);
}

function attachPageWatchdogs(page, serverOrigin, fatalErrors) {
  page.on("pageerror", (error) => {
    fatalErrors.push({
      kind: "pageerror",
      message: error?.stack || error?.message || String(error),
    });
  });

  page.on("crash", () => {
    fatalErrors.push({
      kind: "page-crash",
      message: "Browser renderer process crashed",
    });
  });

  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    for (const pattern of FATAL_CONSOLE_PATTERNS) {
      if (pattern.test(text)) {
        fatalErrors.push({
          kind: "fatal-react-console-error",
          message: text,
        });
        break;
      }
    }
  });

  page.on("response", (response) => {
    const status = response.status();
    const url = response.url();
    if (status >= 500 && url.startsWith(serverOrigin)) {
      fatalErrors.push({
        kind: "http-5xx",
        status,
        url,
        message: `Unexpected HTTP ${status} from local Web server: ${url}`,
      });
    }
  });
}

async function checkDomHealth(page, fatalErrors) {
  const domIssue = await page.evaluate(() => {
    const root = document.getElementById("root");
    if (!root || root.childElementCount === 0) {
      return "Empty #root container (blank screen)";
    }
    const postMountRecovery = document.getElementById("codexhost-post-mount-recovery");
    if (postMountRecovery) {
      return `Visible post-mount recovery overlay: ${postMountRecovery.textContent?.trim().slice(0, 200) ?? ""}`;
    }
    for (const slotError of document.querySelectorAll("[data-slot-error]")) {
      const rect = slotError.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return `Visible SlotErrorBoundary (${slotError.getAttribute("data-slot-error")}): ${slotError.textContent?.trim().slice(0, 200) ?? ""}`;
      }
    }
    return null;
  });

  if (domIssue) {
    fatalErrors.push({ kind: "error-boundary", message: domIssue });
  }
  if (fatalErrors.length > 0) {
    const summary = fatalErrors.map((e) => `[${e.kind}] ${e.message}`).join("\n");
    throw new Error(`Fatal smoke error(s) detected:\n${summary}`);
  }
}

async function waitForShellReady(page, timeoutMs) {
  await page.waitForFunction(
    () => {
      const root = document.getElementById("root");
      if (!root || root.childElementCount === 0) return false;
      return Boolean(
        document.querySelector("[data-composer-card]") ||
        document.querySelector("[data-harness-trigger]") ||
        document.querySelector("textarea"),
      );
    },
    null,
    { timeout: timeoutMs },
  );
  await page.waitForTimeout(350);
}

async function dismissOnboardingIfPresent(page) {
  // Fresh profiles may display a welcome/onboarding modal. Dismiss it gently if visible.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const dialog = page.locator('[role="dialog"]').first();
    if (!(await dialog.isVisible().catch(() => false))) return;
    const dismissBtn = dialog
      .locator(
        'button:has-text("Skip"), button:has-text("Get started"), button:has-text("Continue"), button:has-text("Done"), button:has-text("Close"), button:has-text("跳过"), button:has-text("开始"), button:has-text("关闭")',
      )
      .first();
    if (await dismissBtn.isVisible().catch(() => false)) {
      await dismissBtn.click();
      await page.waitForTimeout(250);
    } else {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);
    }
  }
}

async function waitForThemeAndLocale(page, { theme, locale }, timeoutMs) {
  const expectedDark = theme === undefined ? null : theme === "dark";
  const expectedLangPrefix = locale === undefined ? null : locale === "zh" ? "zh" : "en";
  await page.waitForFunction(
    ({ wantDark, wantLang }) => {
      const isDark = document.body.hasAttribute("data-ds-dark-theme");
      const lang = (document.documentElement.lang || "").toLowerCase();
      const darkOk = wantDark === null || isDark === wantDark;
      const langOk = wantLang === null || lang.startsWith(wantLang);
      return darkOk && langOk;
    },
    { wantDark: expectedDark, wantLang: expectedLangPrefix },
    { timeout: Math.min(timeoutMs, 10_000) },
  );
  await page.waitForTimeout(250);
}

async function findComposerInput(page) {
  const locator = page
    .locator(
      '[data-composer-card] textarea, [data-composer-card] [contenteditable="true"], [data-composer-card] [role="textbox"], textarea',
    )
    .first();
  await locator.waitFor({ state: "visible", timeout: 15_000 });
  return locator;
}

async function openSettingsModal(page, timeoutMs) {
  const trigger = page
    .locator(
      'button[aria-haspopup="dialog"][aria-label*="Setting" i]:visible, button[aria-haspopup="dialog"][aria-label*="设置"]:visible',
    )
    .first();
  if (!(await trigger.isVisible().catch(() => false))) {
    // On mobile viewports, open the left sidebar drawer first so the settings trigger becomes visible.
    const openSidebarBtn = page
      .locator('button[aria-label="Open sidebar"]:visible, button[aria-label="打开侧边栏"]:visible')
      .first();
    if (await openSidebarBtn.isVisible().catch(() => false)) {
      await openSidebarBtn.click();
      await page.waitForTimeout(350);
    }
  }
  await trigger.waitFor({ state: "visible", timeout: timeoutMs });
  await trigger.click();
  const dialog = page.locator('[role="dialog"]:visible').last();
  await dialog.waitFor({ state: "visible", timeout: timeoutMs });
  await page.waitForTimeout(250);
  return dialog;
}

async function walkSettingsSections(page, dialog, fatalErrors, maxSections = 5) {
  const navButtons = dialog.locator("nav button, [role='tablist'] button, aside button");
  const count = await navButtons.count();
  const visited = [];
  const limit = Math.min(count, maxSections);
  for (let i = 0; i < limit; i += 1) {
    const btn = navButtons.nth(i);
    if (!(await btn.isVisible().catch(() => false))) continue;
    if (await btn.isDisabled().catch(() => true)) continue;
    const label = ((await btn.textContent().catch(() => "")) ?? "").trim();
    await btn.click();
    await page.waitForTimeout(180);
    await checkDomHealth(page, fatalErrors);
    visited.push(label || `section-${i + 1}`);
  }
  return visited;
}

async function closeDialog(page) {
  const dialog = page.locator('[role="dialog"]:visible').last();
  if (!(await dialog.isVisible().catch(() => false))) return;
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden", timeout: 5000 }).catch(async () => {
    const closeBtn = dialog
      .locator('button[aria-label*="Close" i]:visible, button[aria-label*="关闭"]:visible')
      .first();
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click();
      await dialog.waitFor({ state: "hidden", timeout: 5000 }).catch(() => undefined);
    }
  });
  await page.waitForTimeout(200);
}

async function run() {
  const startedAt = new Date().toISOString();
  const startMs = Date.now();
  const options = parseCliArgs(process.argv.slice(2));

  if (!existsSync(HOST_RUNTIME_ENTRY)) {
    throw new Error(
      `Missing compiled host-runtime (${HOST_RUNTIME_ENTRY}). Run "npm run typecheck" or "npm run build:typescript" first.`,
    );
  }
  if (!existsSync(WEB_UI_DIST_INDEX)) {
    throw new Error(
      `Missing built Web UI (${WEB_UI_DIST_INDEX}). Run "npm run build:web:ui" first.`,
    );
  }

  const tempRoot = mkdtempSync(join(tmpdir(), "codexhost-web-smoke-run-"));
  const fatalErrors = [];
  const steps = [];
  const screenshots = [];

  let runtime;
  let browser;
  let browserKind = "unknown";
  let currentPage = null;

  const takeScreenshot = async (page, filename) => {
    const filePath = join(options.outDir, filename);
    await page.screenshot({ path: filePath, fullPage: false });
    screenshots.push(filePath);
    return filePath;
  };

  const runStep = async (name, fn) => {
    const stepStart = Date.now();
    try {
      const detail = await fn();
      if (currentPage) {
        await checkDomHealth(currentPage, fatalErrors);
      } else if (fatalErrors.length > 0) {
        throw new Error(fatalErrors.map((e) => `[${e.kind}] ${e.message}`).join("\n"));
      }
      steps.push({
        name,
        status: "passed",
        durationMs: Date.now() - stepStart,
        ...(detail ? { detail } : {}),
      });
    } catch (error) {
      let failureScreenshot;
      if (currentPage) {
        try {
          failureScreenshot = await takeScreenshot(currentPage, `failure-${name}.png`);
        } catch {
          // Best-effort failure capture.
        }
      }
      steps.push({
        name,
        status: "failed",
        durationMs: Date.now() - stepStart,
        error: error instanceof Error ? error.message : String(error),
        ...(failureScreenshot ? { failureScreenshot } : {}),
      });
      throw error;
    }
  };

  const children = {};
  const cleanup = async () => {
    await browser?.close().catch(() => undefined);
    children.stopping ??= Promise.all([stopProcess(children.web), stopProcess(children.host)]);
    await children.stopping;
    if (!options.keepTemp) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  };
  const handleSignal = async (signal) => {
    await cleanup();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", () => void handleSignal("SIGINT"));
  process.once("SIGTERM", () => void handleSignal("SIGTERM"));

  let failureMessage;

  try {
    await runStep("boot-isolated-runtime", async () => {
      runtime = await startIsolatedRuntime(tempRoot, options.timeoutMs, children, (reason) => {
        fatalErrors.push({ kind: "process-exit", message: reason });
      });
      return { serverUrl: runtime.serverUrl };
    });

    await runStep("launch-browser", async () => {
      const launched = await launchBrowser(options.browserPath);
      browser = launched.browser;
      browserKind = launched.kind;
      return { browser: browserKind };
    });

    const desktopContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      locale: "en-US",
      colorScheme: "light",
    });
    const desktopPage = await desktopContext.newPage();
    currentPage = desktopPage;
    attachPageWatchdogs(desktopPage, runtime.serverOrigin, fatalErrors);

    await runStep("desktop-light-en-shell", async () => {
      await desktopPage.goto(runtime.serverUrl, {
        waitUntil: "domcontentloaded",
        timeout: options.timeoutMs,
      });
      await waitForShellReady(desktopPage, options.timeoutMs);
      await dismissOnboardingIfPresent(desktopPage);
      await waitForThemeAndLocale(desktopPage, { theme: "light", locale: "zh" }, options.timeoutMs);
      const dialog = await openSettingsModal(desktopPage, options.timeoutMs);
      await selectAppearanceSettings(desktopPage, dialog, { locale: "en" }, options.timeoutMs);
      await closeDialog(desktopPage);
      await waitForThemeAndLocale(desktopPage, { theme: "light", locale: "en" }, options.timeoutMs);
      const screenshot = await takeScreenshot(desktopPage, "01-desktop-light-en-shell.png");
      return { screenshot };
    });

    await runStep("desktop-sidebar-views", async () => {
      const sidebarButtons = desktopPage.locator(
        'aside button:not([aria-haspopup="dialog"]), nav button:not([aria-haspopup="dialog"])',
      );
      const count = await sidebarButtons.count();
      const clicked = [];
      for (let i = 0; i < Math.min(count, 4); i += 1) {
        const btn = sidebarButtons.nth(i);
        if (!(await btn.isVisible().catch(() => false))) continue;
        if (await btn.isDisabled().catch(() => true)) continue;
        const label =
          ((await btn.getAttribute("aria-label").catch(() => "")) ?? "") ||
          ((await btn.textContent().catch(() => "")) ?? "").trim();
        // Skip destructive/delete/archive actions.
        if (/delete|remove|archive|删除|归档/iu.test(label)) continue;
        await btn.click();
        await desktopPage.waitForTimeout(200);
        await checkDomHealth(desktopPage, fatalErrors);
        clicked.push(label || `sidebar-btn-${i + 1}`);
      }
      // Ensure we are back on an active composer view.
      const newSessionBtn = desktopPage
        .locator('button[aria-label*="New" i], button[aria-label*="新建"]')
        .first();
      if (await newSessionBtn.isVisible().catch(() => false)) {
        await newSessionBtn.click();
        await desktopPage.waitForTimeout(250);
      }
      await waitForShellReady(desktopPage, options.timeoutMs);
      return { clicked };
    });

    await runStep("desktop-harness-and-model-menus", async () => {
      const harnessTrigger = desktopPage.locator("[data-harness-trigger]").first();
      await harnessTrigger.waitFor({ state: "visible", timeout: options.timeoutMs });
      await harnessTrigger.click();
      const menu = desktopPage.locator('[role="menu"]').first();
      await menu.waitFor({ state: "visible", timeout: options.timeoutMs });
      await desktopPage.waitForTimeout(200);
      const menuShot = await takeScreenshot(desktopPage, "02-desktop-light-en-harness-menu.png");

      const fakeOption = menu
        .locator('button[role="menuitem"]')
        .filter({ hasText: /^\s*Fake Smoke\s*$/i })
        .first();
      if (await fakeOption.isVisible().catch(() => false)) {
        await fakeOption.click();
      } else {
        const fallbackOption = menu
          .locator('button[role="menuitem"]', { hasText: /Fake Smoke/i })
          .last();
        await fallbackOption.waitFor({ state: "visible", timeout: options.timeoutMs });
        await fallbackOption.click();
      }
      await desktopPage.waitForTimeout(350);

      // Exercise the model/thinking selector menu if visible in the composer toolbar.
      let modelMenuOpened = false;
      const modelTrigger = desktopPage
        .locator('[data-composer-card] button[aria-haspopup="menu"]:not([data-harness-trigger])')
        .first();
      if (await modelTrigger.isVisible().catch(() => false)) {
        await modelTrigger.click();
        await desktopPage.waitForTimeout(250);
        modelMenuOpened = await desktopPage
          .locator('[role="menu"]')
          .first()
          .isVisible()
          .catch(() => false);
        await desktopPage.keyboard.press("Escape");
        await desktopPage.waitForTimeout(200);
      }
      return { screenshot: menuShot, modelMenuOpened };
    });

    await runStep("desktop-fake-harness-approval-turn", async () => {
      const input = await findComposerInput(desktopPage);
      await input.click();
      await input.fill("Please run smoke approval check");
      await desktopPage.keyboard.press("Enter");

      const approvalPanel = desktopPage
        .locator("[data-approval-key], [data-approval-panel]")
        .first();
      await approvalPanel.waitFor({ state: "visible", timeout: options.timeoutMs });
      await desktopPage.waitForTimeout(250);
      const approvalShot = await takeScreenshot(
        desktopPage,
        "03-desktop-light-en-approval-card.png",
      );

      const allowButton = approvalPanel
        .locator('button:has-text("Allow"), button:has-text("允许")')
        .first();
      await allowButton.click({ timeout: options.timeoutMs });

      await approvalPanel.waitFor({ state: "hidden", timeout: options.timeoutMs });
      // Wait for the streamed post-approval completion message to settle.
      await desktopPage.waitForFunction(
        () => document.body.innerText.includes("verified the Fake Smoke turn completed cleanly."),
        null,
        { timeout: options.timeoutMs },
      );
      await desktopPage.waitForTimeout(450);
      const completedShot = await takeScreenshot(
        desktopPage,
        "04-desktop-light-en-turn-complete.png",
      );
      return { approvalShot, completedShot };
    });

    await runStep("desktop-light-en-settings", async () => {
      const dialog = await openSettingsModal(desktopPage, options.timeoutMs);
      const screenshot = await takeScreenshot(desktopPage, "05-desktop-light-en-settings.png");
      const visited = await walkSettingsSections(desktopPage, dialog, fatalErrors, 5);
      await closeDialog(desktopPage);
      return { screenshot, visited };
    });

    await runStep("desktop-dark-zh-shell-and-settings", async () => {
      const dialog = await openSettingsModal(desktopPage, options.timeoutMs);
      await selectAppearanceSettings(
        desktopPage,
        dialog,
        { theme: "dark", locale: "zh" },
        options.timeoutMs,
      );
      const settingsShot = await takeScreenshot(desktopPage, "06-desktop-dark-zh-settings.png");
      const visited = await walkSettingsSections(desktopPage, dialog, fatalErrors, 3);
      await closeDialog(desktopPage);
      const shellShot = await takeScreenshot(desktopPage, "07-desktop-dark-zh-shell.png");
      return { settingsShot, shellShot, visited };
    });

    await runStep("desktop-dark-zh-diff-turn", async () => {
      const input = await findComposerInput(desktopPage);
      await input.click();
      await input.fill("Run smoke diff tool check");
      await desktopPage.keyboard.press("Enter");
      await desktopPage
        .locator("[data-turn-changes]", { hasText: "smoke-check.txt" })
        .waitFor({ state: "visible", timeout: options.timeoutMs });
      const screenshot = await takeScreenshot(desktopPage, "08-desktop-dark-zh-diff-turn.png");
      return { screenshot };
    });

    await desktopContext.close();
    currentPage = null;

    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      locale: "zh-CN",
      colorScheme: "dark",
      hasTouch: true,
      isMobile: true,
    });
    const mobilePage = await mobileContext.newPage();
    currentPage = mobilePage;
    attachPageWatchdogs(mobilePage, runtime.serverOrigin, fatalErrors);

    await runStep("mobile-dark-zh-shell", async () => {
      await mobilePage.goto(runtime.serverUrl, {
        waitUntil: "domcontentloaded",
        timeout: options.timeoutMs,
      });
      await waitForShellReady(mobilePage, options.timeoutMs);
      await dismissOnboardingIfPresent(mobilePage);
      await waitForThemeAndLocale(mobilePage, { theme: "dark", locale: "zh" }, options.timeoutMs);
      const screenshot = await takeScreenshot(mobilePage, "09-mobile-dark-zh-shell.png");
      return { screenshot };
    });

    await runStep("mobile-light-en-shell-and-settings", async () => {
      const dialog = await openSettingsModal(mobilePage, options.timeoutMs);
      await selectAppearanceSettings(
        mobilePage,
        dialog,
        { theme: "light", locale: "en" },
        options.timeoutMs,
      );
      const settingsShot = await takeScreenshot(mobilePage, "10-mobile-light-en-settings.png");
      const visited = await walkSettingsSections(mobilePage, dialog, fatalErrors, 2);
      await closeDialog(mobilePage);
      const shellShot = await takeScreenshot(mobilePage, "11-mobile-light-en-shell.png");
      return { settingsShot, shellShot, visited };
    });

    await mobileContext.close();
    currentPage = null;
  } catch (error) {
    failureMessage = error instanceof Error ? error.message : String(error);
  } finally {
    await cleanup();
    if (fatalErrors.length > 0) {
      failureMessage ??= fatalErrors.map((e) => `[${e.kind}] ${e.message}`).join("\n");
    }
    const ok = failureMessage === undefined;
    if (!ok) process.exitCode = 1;

    const elapsedMs = Date.now() - startMs;
    const report = {
      ok,
      startedAt,
      elapsedMs,
      stepCount: steps.length,
      browser: browserKind,
      outDir: options.outDir,
      steps,
      fatalErrors,
      screenshots,
      ...(failureMessage ? { error: failureMessage } : {}),
      ...(!ok && runtime ? { logsTail: runtime.getLogsTail() } : {}),
    };
    const reportPath = join(options.outDir, "report.json");
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

    const statusLabel = ok ? "PASS" : "FAIL";
    console.log(
      `[web-gui-smoke] ${statusLabel} (${steps.filter((s) => s.status === "passed").length}/${steps.length} steps, ${(elapsedMs / 1000).toFixed(1)}s, browser=${browserKind})`,
    );
    console.log(`[web-gui-smoke] report: ${reportPath}`);
    if (!ok && failureMessage) {
      console.error(`[web-gui-smoke] error: ${failureMessage}`);
    }
  }
}

await run();
