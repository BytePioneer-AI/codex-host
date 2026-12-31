import { describe, expect, it, vi } from "vitest";
import {
  isVoiceButtonVisible,
  resolveVoiceButtonClick,
  runVoiceTriggerClick,
  type VoiceTriggerClickOptions,
} from "../src/client/voice-button-behavior.ts";

describe("composer voice button behavior", () => {
  it("stays visible when voice is unconfigured and routes clicks to the setup guide", () => {
    const visible = isVoiceButtonVisible({ live: false, hidden: false, phase: "idle" });
    expect(visible).toBe(true);
    expect(resolveVoiceButtonClick(false)).toBe("show-setup");
  });

  it("hides the idle button when the hide setting is enabled unless recording is live", () => {
    expect(isVoiceButtonVisible({ live: false, hidden: true, phase: "idle" })).toBe(false);
    expect(isVoiceButtonVisible({ live: true, hidden: true, phase: "recording" })).toBe(true);
    expect(isVoiceButtonVisible({ live: false, hidden: false, phase: "idle", inCall: true })).toBe(
      false,
    );
  });

  it("starts transcription when configured and ignores non-idle phases", () => {
    expect(resolveVoiceButtonClick(true)).toBe("start");
    expect(isVoiceButtonVisible({ live: false, hidden: false, phase: "transcribing" })).toBe(false);
  });
});

function triggerOptions(
  overrides: Partial<VoiceTriggerClickOptions> = {},
): VoiceTriggerClickOptions {
  return {
    available: false,
    loaded: false,
    isLocked: () => false,
    getCachedAvailable: () => false,
    start: vi.fn(),
    refreshStatus: vi.fn(async () => true),
    setSetupOpen: vi.fn(),
    setStatusError: vi.fn(),
    ...overrides,
  };
}

describe("composer voice trigger click", () => {
  it("starts recording when the first status refresh confirms availability", async () => {
    let cachedAvailable = false;
    const options = triggerOptions({
      refreshStatus: vi.fn(async () => {
        cachedAvailable = true;
        return true;
      }),
      getCachedAvailable: () => cachedAvailable,
    });
    runVoiceTriggerClick(options);
    await Promise.resolve();
    await Promise.resolve();
    expect(options.start).toHaveBeenCalledTimes(1);
    expect(options.setSetupOpen).not.toHaveBeenCalled();
    expect(options.setStatusError).toHaveBeenCalledWith(false);
  });

  it("shows a retryable error instead of the setup guide when the status request fails", async () => {
    const options = triggerOptions({ refreshStatus: vi.fn(async () => false) });
    runVoiceTriggerClick(options);
    await Promise.resolve();
    await Promise.resolve();
    expect(options.start).not.toHaveBeenCalled();
    expect(options.setStatusError).toHaveBeenLastCalledWith(true);
    expect(options.setSetupOpen).toHaveBeenCalledWith(true);
  });

  it("opens the setup guide once the refresh confirms voice is unavailable", async () => {
    const options = triggerOptions();
    runVoiceTriggerClick(options);
    await Promise.resolve();
    await Promise.resolve();
    expect(options.setStatusError).toHaveBeenLastCalledWith(false);
    expect(options.setSetupOpen).toHaveBeenCalledWith(true);
    expect(options.start).not.toHaveBeenCalled();
  });

  it("does not start or open the guide when the session locks during the refresh", async () => {
    let cachedAvailable = false;
    const options = triggerOptions({
      isLocked: () => true,
      refreshStatus: vi.fn(async () => {
        cachedAvailable = true;
        return true;
      }),
      getCachedAvailable: () => cachedAvailable,
    });
    runVoiceTriggerClick(options);
    await Promise.resolve();
    await Promise.resolve();
    expect(options.start).not.toHaveBeenCalled();
    expect(options.setSetupOpen).not.toHaveBeenCalled();
  });

  it("toggles the setup guide when the loaded status says voice is unavailable", () => {
    const options = triggerOptions({ loaded: true });
    runVoiceTriggerClick(options);
    expect(options.setSetupOpen).toHaveBeenCalledWith(expect.any(Function));
    expect(options.refreshStatus).not.toHaveBeenCalled();
  });
});
