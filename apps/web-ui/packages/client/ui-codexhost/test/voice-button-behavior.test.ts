import { describe, expect, it } from "vitest";
import {
  isVoiceButtonVisible,
  resolveVoiceButtonClick,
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
