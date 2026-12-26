import { describe, expect, it } from "vitest";
import {
  BROWSER_HANDBACK_NOTICE_PREFIX,
  formatBrowserHandbackNotice,
  parseBrowserHandbackNotice,
} from "../src/index.js";

describe("browser handback notice", () => {
  it("formats and round-trips notices with url and reason", () => {
    const formatted = formatBrowserHandbackNotice({
      tabKey: "collab:tab-1",
      url: "https://github.com/login",
      reason: "Please sign in to GitHub",
    });
    expect(formatted).toBe(
      `${BROWSER_HANDBACK_NOTICE_PREFIX} User handed back tab collab:tab-1 (https://github.com/login). Run 'codexhost browser snapshot' to inspect the latest page state and continue without repeating completed steps.\nReason: Please sign in to GitHub`,
    );
    expect(parseBrowserHandbackNotice(formatted)).toEqual({
      tabKey: "collab:tab-1",
      url: "https://github.com/login",
      reason: "Please sign in to GitHub",
    });
  });

  it("formats and round-trips notices without reason or without url", () => {
    const withoutReason = formatBrowserHandbackNotice({
      tabKey: "collab:tab-2",
      url: "http://localhost:3000/settings?tab=auth",
    });
    expect(parseBrowserHandbackNotice(withoutReason)).toEqual({
      tabKey: "collab:tab-2",
      url: "http://localhost:3000/settings?tab=auth",
    });

    const withoutUrl = formatBrowserHandbackNotice({
      tabKey: "collab:tab-3",
      reason: "Approve 2FA prompt",
    });
    expect(parseBrowserHandbackNotice(withoutUrl)).toEqual({
      tabKey: "collab:tab-3",
      reason: "Approve 2FA prompt",
    });
  });

  it("normalizes newlines and extra spaces inside reason", () => {
    const formatted = formatBrowserHandbackNotice({
      tabKey: "collab:tab-4",
      url: "https://example.com/auth",
      reason: "Complete\n  CAPTCHA\tcheck",
    });
    expect(parseBrowserHandbackNotice(formatted)).toEqual({
      tabKey: "collab:tab-4",
      url: "https://example.com/auth",
      reason: "Complete CAPTCHA check",
    });
  });

  it("rejects non-matching, quoted, or malformed inputs", () => {
    const valid = formatBrowserHandbackNotice({
      tabKey: "collab:tab-1",
      url: "https://github.com/login",
    });
    for (const candidate of [
      "",
      "hello world",
      `Quoted: ${valid}`,
      `${valid}\nExtra trailing line`,
      `${valid}\nReason:   `,
      `${BROWSER_HANDBACK_NOTICE_PREFIX} User handed back tab .`,
      `${BROWSER_HANDBACK_NOTICE_PREFIX} User handed back tab bad key (https://example.com). Run 'codexhost browser snapshot' to inspect the latest page state and continue without repeating completed steps.`,
      `${BROWSER_HANDBACK_NOTICE_PREFIX} User handed back tab collab:1 (). Run 'codexhost browser snapshot' to inspect the latest page state and continue without repeating completed steps.`,
      `${valid}\nReason: ok\nThird line`,
    ]) {
      expect(parseBrowserHandbackNotice(candidate)).toBeUndefined();
    }
  });
});
