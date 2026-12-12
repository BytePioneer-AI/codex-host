// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { HermesSolsticeParams, HermesSolsticeStatus } from "@codexhost/shared-contracts";

import { hermesSolsticeChinese } from "../src/settings/hermes-solstice-messages.js";
import { mountHermesSolsticeCard } from "../src/settings/hermes-solstice.js";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("Hermes Google AI Ultra card on Accounts settings page", () => {
  it("offers one-click Hermes install plus copyable terminal command when Hermes is not installed", async () => {
    const controller = new AbortController();
    const root = document.createElement("div");
    let installed = false;
    const installation = vi.fn(async () => {
      installed = true;
      return {
        currentVersion: "1.0.0",
        latestVersion: "1.0.0",
        updateAvailable: false,
        canUpdate: false,
      };
    });
    const hermesSolstice = vi.fn(async (): Promise<HermesSolsticeStatus> =>
      installed
        ? {
            phase: "login-required",
            hermesVersion: "1.0.0",
            pluginInstalled: true,
            pluginVersion: "1.0.0",
            authenticated: false,
            models: [{ id: "google-ai-ultra:gemini-4-neon", label: "Gemini 4 Neon" }],
          }
        : {
            phase: "hermes-not-installed",
            pluginInstalled: false,
            authenticated: false,
            models: [],
          },
    );

    const card = mountHermesSolsticeCard(
      root,
      controller.signal,
      () => ({ hermesSolstice, installation }),
      hermesSolsticeChinese,
    );
    root.append(card.section);

    await card.refresh();
    expect(card.section.hidden).toBe(false);
    expect(card.section.textContent).toContain("Hermes · Gemini 独立额度");
    expect(card.section.textContent).toContain("未安装");
    expect(card.section.textContent).not.toContain("hermes-agent.nousresearch.com/install.sh");
    const copyBtn = [...card.section.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("复制命令"),
    );
    expect(copyBtn?.title).toContain("hermes-agent.nousresearch.com/install.sh");

    const installBtn = [...card.section.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("一键安装 Hermes"),
    );
    expect(installBtn).toBeTruthy();
    installBtn?.click();
    await flushMicrotasks();
    await flushMicrotasks();

    expect(installation).toHaveBeenCalledWith({ harnessId: "hermes", action: "install" });
    expect(card.section.textContent).toContain("一键登录 Google（AI Ultra）");
    controller.abort();
  });

  it("chains plugin install into Google OAuth sign-in in one click and renders remote callback fallback", async () => {
    const controller = new AbortController();
    const root = document.createElement("div");
    const hermesSolstice = vi.fn(async (params: HermesSolsticeParams) => {
      if (params.action === "installPlugin") {
        return {
          phase: "login-required" as const,
          hermesVersion: "1.0.0",
          pluginInstalled: true,
          pluginVersion: "1.0.0",
          authenticated: false,
          models: [],
        };
      }
      if (params.action === "login") {
        return {
          phase: "login-required" as const,
          hermesVersion: "1.0.0",
          pluginInstalled: true,
          pluginVersion: "1.0.0",
          authenticated: false,
          models: [],
          activeLogin: {
            state: "waiting" as const,
            authUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=demo",
            canSubmitCallback: true,
          },
        };
      }
      return {
        phase: "plugin-not-installed" as const,
        hermesVersion: "1.0.0",
        pluginInstalled: false,
        authenticated: false,
        models: [],
      };
    });

    const card = mountHermesSolsticeCard(
      root,
      controller.signal,
      () => ({ hermesSolstice }),
      hermesSolsticeChinese,
    );
    root.append(card.section);

    await card.refresh();
    const loginBtn = [...card.section.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("一键登录 Google（AI Ultra）"),
    );
    expect(loginBtn).toBeTruthy();
    loginBtn?.click();
    await flushMicrotasks();
    await flushMicrotasks();

    expect(hermesSolstice).toHaveBeenCalledWith({ action: "installPlugin" });
    expect(hermesSolstice).toHaveBeenCalledWith({ action: "login" });
    expect(
      card.section.querySelector(
        'a[href="https://accounts.google.com/o/oauth2/v2/auth?client_id=demo"]',
      ),
    ).toBeTruthy();
    expect(card.section.textContent).toContain("粘贴远程回调链接");
    controller.abort();
  });

  it("renders enabled state with Gemini 4 models and masks email when privacy toggle is on", async () => {
    const controller = new AbortController();
    const root = document.createElement("div");
    const hermesSolstice = vi.fn(async (): Promise<HermesSolsticeStatus> => ({
      phase: "ready",
      hermesVersion: "1.0.0",
      pluginInstalled: true,
      pluginVersion: "1.0.0",
      authenticated: true,
      accountLabel: "alice@example.com",
      models: [
        { id: "google-ai-ultra:gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
        { id: "google-ai-ultra:gemini-4-neon", label: "Gemini 4 Neon" },
      ],
    }));

    const card = mountHermesSolsticeCard(
      root,
      controller.signal,
      () => ({ hermesSolstice }),
      hermesSolsticeChinese,
    );
    root.append(card.section);

    await card.refresh();
    expect(card.section.textContent).toContain("已启用");
    expect(card.section.textContent).toContain("独立于 Antigravity · 月度 Gemini 4 额度");
    expect(card.section.textContent).toContain("Gemini 4 Hydrogen");
    expect(card.section.textContent).toContain("Gemini 4 Neon");
    expect(card.section.textContent).toContain("alice@example.com");

    card.setHideEmails(true);
    expect(card.section.textContent).not.toContain("alice@example.com");
    controller.abort();
  });

  it("preserves installing state across tab remounts and prevents duplicate install clicks", async () => {
    const doc = document.implementation.createHTMLDocument("accounts-remount");
    let resolveInstall!: () => void;
    let installed = false;
    const installation = vi.fn(
      () =>
        new Promise<{
          currentVersion: string;
          latestVersion: string;
          updateAvailable: boolean;
          canUpdate: boolean;
        }>((resolve) => {
          resolveInstall = () => {
            installed = true;
            resolve({
              currentVersion: "1.0.0",
              latestVersion: "1.0.0",
              updateAvailable: false,
              canUpdate: false,
            });
          };
        }),
    );
    const hermesSolstice = vi.fn(async (): Promise<HermesSolsticeStatus> =>
      installed
        ? {
            phase: "login-required",
            hermesVersion: "1.0.0",
            pluginInstalled: true,
            pluginVersion: "1.0.0",
            authenticated: false,
            models: [{ id: "google-ai-ultra:gemini-4-neon", label: "Gemini 4 Neon" }],
          }
        : {
            phase: "hermes-not-installed",
            pluginInstalled: false,
            authenticated: false,
            models: [],
          },
    );

    const c1 = new AbortController();
    const r1 = doc.createElement("div");
    const card1 = mountHermesSolsticeCard(
      r1,
      c1.signal,
      () => ({ hermesSolstice, installation }),
      hermesSolsticeChinese,
    );
    r1.append(card1.section);
    await card1.refresh();

    const btn1 = [...card1.section.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("一键安装 Hermes"),
    );
    btn1?.click();
    expect(card1.section.textContent).toContain("安装中…");
    expect(card1.section.textContent).toContain("正在安装 Hermes…");

    c1.abort();
    const c2 = new AbortController();
    const r2 = doc.createElement("div");
    const card2 = mountHermesSolsticeCard(
      r2,
      c2.signal,
      () => ({ hermesSolstice, installation }),
      hermesSolsticeChinese,
    );
    r2.append(card2.section);
    card2.render();

    const btn2 = [...card2.section.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("正在安装 Hermes…"),
    );
    expect(btn2?.disabled).toBe(true);
    expect(card2.section.textContent).toContain("安装中…");
    expect(card2.section.textContent).not.toContain("切换页面不会中断安装");

    await card2.refresh();
    btn2?.click();
    expect(installation).toHaveBeenCalledTimes(1);

    resolveInstall();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(card2.section.textContent).toContain("一键登录 Google（AI Ultra）");
    c2.abort();
  });

  it("restores installing state and step-by-step stage from Host after a full page reload", async () => {
    const doc = document.implementation.createHTMLDocument("accounts-reload");
    const controller = new AbortController();
    const root = doc.createElement("div");
    const hermesSolstice = vi.fn(async (): Promise<HermesSolsticeStatus> => ({
      phase: "hermes-not-installed",
      pluginInstalled: false,
      authenticated: false,
      activeInstallation: "install",
      installProgress: { action: "install", stage: "cloning" },
      models: [],
    }));

    const card = mountHermesSolsticeCard(
      root,
      controller.signal,
      () => ({ hermesSolstice, installation: vi.fn() }),
      hermesSolsticeChinese,
    );
    root.append(card.section);
    await card.refresh();

    const btn = [...card.section.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("正在安装 Hermes…"),
    );
    expect(btn?.disabled).toBe(true);
    expect(card.section.textContent).toContain("2/4 拉取源码");
    const currentStep = card.section.querySelector('[aria-current="step"]');
    expect(currentStep?.textContent).toBe("2. 拉取源码");
    controller.abort();
  });
});
