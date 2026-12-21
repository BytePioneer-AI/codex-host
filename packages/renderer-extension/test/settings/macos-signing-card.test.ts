// @vitest-environment jsdom
import type { MacOsLocalSigningStatus, UpdateCheckResult } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RendererSettingsPageScope } from "../../src/settings/core.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";
import {
  createDefaultRendererSettingsPages,
  type RendererUpdateClient,
} from "../../src/settings/pages.js";

const messages = rendererSettingsMessages("en");
const cleanups: (() => void)[] = [];

const signingStatus = (
  overrides: Partial<MacOsLocalSigningStatus> = {},
): MacOsLocalSigningStatus => ({
  supported: true,
  enabled: false,
  certificatePresent: false,
  appSignedWithLocalCert: false,
  appSignedWithDeveloperId: false,
  appPath: "/Applications/codexhost.app",
  certificateName: "CodexHost Local Signer",
  certificateSha1: null,
  ...overrides,
});

const macosCheck = (updateAvailable = true): UpdateCheckResult => ({
  currentVersion: "0.28.2",
  installation: "macos-dmg",
  latestVersion: updateAvailable ? "0.29.0" : "0.28.2",
  updateAvailable,
  installationAvailable: updateAvailable,
  releaseNotes: null,
  releaseNotesUrl: null,
  status: null,
  error: null,
});

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function mountUpdates(client: RendererUpdateClient) {
  const page = createDefaultRendererSettingsPages(messages, () => client).find(
    ({ id }) => id === "updates",
  );
  if (!page) throw new Error("Updates page is not registered");
  const content = document.createElement("main");
  document.body.append(content);
  const scope = new RendererSettingsPageScope();
  const cleanup = page.mount({
    content,
    signal: scope.signal,
    runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
  });
  cleanups.push(() => {
    scope.dispose();
    cleanup?.();
  });
  await flush();
  return content;
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("Updates page macOS local signing controls", () => {
  it("toggles local signing via switch with busy state and no enabled badge pill", async () => {
    const enabledStatus = signingStatus({
      enabled: true,
      certificatePresent: true,
      appSignedWithLocalCert: true,
      certificateSha1: "53DCA7F81873FBB433FB4873628452BC22C7CE73",
    });
    const setupDeferred = Promise.withResolvers<MacOsLocalSigningStatus>();
    const removeDeferred = Promise.withResolvers<MacOsLocalSigningStatus>();
    const client: RendererUpdateClient = {
      checkUpdate: vi.fn(async () => macosCheck(true)),
      startUpdate: vi.fn(async () => {
        throw new Error("not used");
      }),
      readUpdateStatus: vi.fn(async () => ({ status: null })),
      getMacOsSigningStatus: vi.fn(async () => signingStatus()),
      setupMacOsSigning: vi.fn(() => setupDeferred.promise),
      removeMacOsSigning: vi.fn(() => removeDeferred.promise),
    };

    const content = await mountUpdates(client);
    const card = content.querySelector<HTMLElement>(".settings-macos-signing");
    expect(card?.hidden).toBe(false);
    expect(card?.textContent).toContain(messages.updateOptionsGroup);
    expect(card?.textContent).toContain(messages.macosSigningTitle);
    expect(card?.querySelector('[role="tooltip"]')?.textContent).toContain(
      messages.macosSigningHelpLines[0],
    );

    const switchInput = () =>
      card?.querySelector<HTMLInputElement>('input[type="checkbox"][role="switch"]');
    expect(switchInput()?.checked).toBe(false);
    expect(switchInput()?.disabled).toBe(false);

    switchInput()?.click();
    expect(client.setupMacOsSigning).toHaveBeenCalledOnce();
    expect(switchInput()?.disabled).toBe(true);
    expect(card?.textContent).toContain(messages.macosSigningSettingUp);

    setupDeferred.resolve(enabledStatus);
    await flush();

    expect(switchInput()?.checked).toBe(true);
    expect(switchInput()?.disabled).toBe(false);
    expect(card?.querySelector(".settings-macos-signing__badge")).toBeNull();

    switchInput()?.click();
    expect(client.removeMacOsSigning).toHaveBeenCalledOnce();
    expect(switchInput()?.disabled).toBe(true);
    expect(card?.textContent).toContain(messages.macosSigningRemoving);

    removeDeferred.resolve(signingStatus());
    await flush();

    expect(switchInput()?.checked).toBe(false);
    expect(switchInput()?.disabled).toBe(false);
  });

  it("shows warning badge and Re-sign action when enabled app needs re-signing, and surfaces errors as alert", async () => {
    const needsResignStatus = signingStatus({
      enabled: true,
      certificatePresent: true,
      appSignedWithLocalCert: false,
    });
    const client: RendererUpdateClient = {
      checkUpdate: vi.fn(async () => macosCheck(false)),
      startUpdate: vi.fn(async () => {
        throw new Error("not used");
      }),
      readUpdateStatus: vi.fn(async () => ({ status: null })),
      getMacOsSigningStatus: vi.fn(async () => needsResignStatus),
      setupMacOsSigning: vi.fn(async () => {
        throw new Error("Keychain permission denied");
      }),
      removeMacOsSigning: vi.fn(async () => signingStatus()),
    };

    const content = await mountUpdates(client);
    const card = content.querySelector<HTMLElement>(".settings-macos-signing");
    const badge = card?.querySelector<HTMLElement>(".settings-macos-signing__badge");
    expect(badge?.dataset.state).toBe("warn");
    expect(badge?.textContent).toBe(messages.macosSigningStatusNeedsResign);

    const resignButton = [...(card?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
      (button) => button.textContent === messages.macosSigningResignButton,
    );
    expect(resignButton).toBeDefined();
    resignButton?.click();
    await flush();

    expect(client.setupMacOsSigning).toHaveBeenCalledOnce();
    const alert = card?.querySelector<HTMLElement>('[role="alert"]');
    expect(alert?.textContent).toBe("Keychain permission denied");
  });

  it("hides the local signing card for non-macos-dmg installations", async () => {
    const client: RendererUpdateClient = {
      checkUpdate: vi.fn(async () => ({ ...macosCheck(true), installation: "npm" })),
      startUpdate: vi.fn(async () => {
        throw new Error("not used");
      }),
      readUpdateStatus: vi.fn(async () => ({ status: null })),
      getMacOsSigningStatus: vi.fn(async () => signingStatus()),
    };

    const content = await mountUpdates(client);
    const card = content.querySelector<HTMLElement>(".settings-macos-signing");
    expect(card?.hidden).toBe(true);
    expect(client.getMacOsSigningStatus).not.toHaveBeenCalled();
  });

  it("hides the entire section when the app uses Developer ID signing and has no legacy local signing", async () => {
    const client: RendererUpdateClient = {
      checkUpdate: vi.fn(async () => macosCheck(false)),
      startUpdate: vi.fn(async () => {
        throw new Error("not used");
      }),
      readUpdateStatus: vi.fn(async () => ({ status: null })),
      getMacOsSigningStatus: vi.fn(async () =>
        signingStatus({
          appSignedWithDeveloperId: true,
          enabled: false,
          certificatePresent: false,
        }),
      ),
    };

    const content = await mountUpdates(client);
    const card = content.querySelector<HTMLElement>(".settings-macos-signing");
    expect(card?.hidden).toBe(true);
    expect(client.getMacOsSigningStatus).toHaveBeenCalledOnce();
  });

  it("offers only a legacy certificate cleanup button on Developer ID signed apps with legacy local signing, and hides after cleanup", async () => {
    const removeDeferred = Promise.withResolvers<MacOsLocalSigningStatus>();
    const client: RendererUpdateClient = {
      checkUpdate: vi.fn(async () => macosCheck(false)),
      startUpdate: vi.fn(async () => {
        throw new Error("not used");
      }),
      readUpdateStatus: vi.fn(async () => ({ status: null })),
      getMacOsSigningStatus: vi.fn(async () =>
        signingStatus({
          appSignedWithDeveloperId: true,
          enabled: true,
          certificatePresent: true,
          certificateSha1: "53DCA7F81873FBB433FB4873628452BC22C7CE73",
        }),
      ),
      setupMacOsSigning: vi.fn(async () => {
        throw new Error("setup should not be called");
      }),
      removeMacOsSigning: vi.fn(() => removeDeferred.promise),
    };

    const content = await mountUpdates(client);
    const card = content.querySelector<HTMLElement>(".settings-macos-signing");
    expect(card?.hidden).toBe(false);
    expect(card?.textContent).toContain(messages.macosSigningLegacyCleanupTitle);
    expect(card?.textContent).toContain(messages.macosSigningLegacyCleanupDescription);

    const switchWrap = card?.querySelector<HTMLElement>(".settings-affect-switch");
    expect(switchWrap?.hidden).toBe(true);
    expect(card?.querySelector(".settings-macos-signing__badge")).toBeNull();

    const visibleButtons = [...(card?.querySelectorAll<HTMLButtonElement>("button") ?? [])].filter(
      (button) => !button.hidden && !button.closest("[hidden]"),
    );
    expect(visibleButtons.map((button) => button.textContent)).toEqual([
      messages.macosSigningLegacyCleanupButton,
    ]);

    visibleButtons[0]?.click();
    expect(client.removeMacOsSigning).toHaveBeenCalledOnce();
    expect(client.setupMacOsSigning).not.toHaveBeenCalled();
    expect(visibleButtons[0]?.disabled).toBe(true);
    expect(visibleButtons[0]?.textContent).toBe(messages.macosSigningLegacyCleaningUp);

    removeDeferred.resolve(
      signingStatus({
        appSignedWithDeveloperId: true,
        enabled: false,
        certificatePresent: false,
      }),
    );
    await flush();

    expect(card?.hidden).toBe(true);
  });
});
