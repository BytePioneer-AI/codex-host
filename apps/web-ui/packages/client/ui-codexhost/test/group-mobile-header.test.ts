import { describe, expect, it } from "vitest";
import {
  deriveMobileGroupHeaderSummary,
  GROUP_MOBILE_CONTEXT_ALERT_PERCENT,
} from "../src/client/groups/mobile-header.ts";

describe("deriveMobileGroupHeaderSummary", () => {
  it("prioritizes needs-input and high context (>= 80%) and lights the controls alert dot", () => {
    const summary = deriveMobileGroupHeaderSummary({
      room: { relayPaused: false },
      memberCount: 3,
      memberNeedsYouCount: 0,
      delegatedThreads: { activeCount: 1, runningCount: 0, needsYouCount: 1 },
      usageSummary: { maxContextPercent: 84 },
      canOpenWorkspaceSidebar: true,
      workspaceName: "codex-host",
    });

    expect(GROUP_MOBILE_CONTEXT_ALERT_PERCENT).toBe(80);
    expect(summary.showControlsAlertDot).toBe(true);
    expect(summary.hasHighContext).toBe(true);
    expect(summary.rightFirstSlot).toBe("subsessions");
    expect(summary.highlightSegments).toEqual([
      { kind: "needsYou", tone: "warning", count: 1 },
      { kind: "highContext", tone: "warning", percentText: "84%" },
    ]);
  });

  it("shows running subsessions accent in running state without lighting the alert dot below 80%", () => {
    const summary = deriveMobileGroupHeaderSummary({
      room: { relayPaused: false },
      memberCount: 3,
      memberNeedsYouCount: 0,
      delegatedThreads: { activeCount: 1, runningCount: 1, needsYouCount: 0 },
      usageSummary: { maxContextPercent: 44 },
      canOpenWorkspaceSidebar: true,
      workspaceName: "codex-host",
    });

    expect(summary.showControlsAlertDot).toBe(false);
    expect(summary.rightFirstSlot).toBe("subsessions");
    expect(summary.highlightSegments).toEqual([
      { kind: "subsessionsRunning", tone: "accent", count: 1 },
    ]);
  });

  it("shows workspace quick button and workspace subtitle in idle state when workspace is supported", () => {
    const summary = deriveMobileGroupHeaderSummary({
      room: { relayPaused: false },
      memberCount: 3,
      memberNeedsYouCount: 0,
      delegatedThreads: { activeCount: 0, runningCount: 0, needsYouCount: 0 },
      usageSummary: { maxContextPercent: 28 },
      canOpenWorkspaceSidebar: true,
      workspaceName: "codex-host",
    });

    expect(summary.showControlsAlertDot).toBe(false);
    expect(summary.rightFirstSlot).toBe("workspace");
    expect(summary.highlightSegments).toEqual([
      { kind: "workspace", tone: "neutral", workspaceName: "codex-host" },
    ]);
  });

  it("surfaces paused relay in idle state and omits workspace slot when unsupported", () => {
    const summary = deriveMobileGroupHeaderSummary({
      room: { relayPaused: true },
      memberCount: 2,
      memberNeedsYouCount: 0,
      delegatedThreads: { activeCount: 0, runningCount: 0, needsYouCount: 0 },
      usageSummary: { maxContextPercent: undefined },
      canOpenWorkspaceSidebar: false,
      workspaceName: "",
    });

    expect(summary.showControlsAlertDot).toBe(false);
    expect(summary.rightFirstSlot).toBe("none");
    expect(summary.highlightSegments).toEqual([{ kind: "relayPaused", tone: "warning" }]);
  });

  it("treats 79.6% (rounding to 80%) as high-context warning even when idle", () => {
    const summary = deriveMobileGroupHeaderSummary({
      room: { relayPaused: false },
      memberCount: 3,
      memberNeedsYouCount: 0,
      delegatedThreads: { activeCount: 0, runningCount: 0, needsYouCount: 0 },
      usageSummary: { maxContextPercent: 79.6 },
      canOpenWorkspaceSidebar: true,
      workspaceName: "codex-host",
    });

    expect(summary.hasHighContext).toBe(true);
    expect(summary.showControlsAlertDot).toBe(true);
    expect(summary.highlightSegments).toEqual([
      { kind: "highContext", tone: "warning", percentText: "80%" },
    ]);
  });
});
