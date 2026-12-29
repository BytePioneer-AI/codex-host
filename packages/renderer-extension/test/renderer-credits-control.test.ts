import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  creditsPeriodLabel,
  formatRendererBalance,
  formatRendererCreditsReset,
  mountRendererCreditsControl,
  productLabel,
  rendererCreditsTone,
  renderRendererCreditsControl,
  type RendererCreditsControl,
} from "../src/renderer-credits-control.js";
import { formatRendererCreditsPercent } from "../src/renderer-usage-control.js";

describe("Renderer credits control", () => {
  it.each([null, { parentElement: null }])(
    "hides credits and closes the popover without an attached placement anchor (%j)",
    (anchor) => {
      const root = { style: { display: "inline-flex" } };
      const trigger = { setAttribute: vi.fn() };
      const popover = { hidden: false, matches: () => true, hidePopover: vi.fn() };
      const control = { root, trigger, popover, anchor } as unknown as RendererCreditsControl;

      expect(renderRendererCreditsControl(control, { usedPercent: 19, periodType: "weekly" })).toBe(
        false,
      );
      expect(root.style.display).toBe("none");
      expect(popover.hidePopover).toHaveBeenCalledOnce();
      expect(popover.hidden).toBe(true);
      expect(trigger.setAttribute).toHaveBeenCalledWith("aria-expanded", "false");
    },
  );

  it("formats a prepaid balance with its currency and falls back for unknown codes", () => {
    expect(formatRendererBalance({ amount: 12.34, currency: "CNY" }, "zh-CN")).toBe("¥12.34");
    expect(formatRendererBalance({ amount: 3, currency: "USD" })).toBe("$3.00");
    expect(formatRendererBalance({ amount: 1.5, currency: "not-a-code" })).toBe("1.50 not-a-code");
    expect(formatRendererBalance({ amount: 355.14, currency: "credits" }, "zh-CN")).toBe("355.14");
    expect(formatRendererBalance({ amount: 0, currency: "credits" }, "en")).toBe("0");
  });

  it("maps used percent into a status tone", () => {
    expect(rendererCreditsTone(0)).toBe("ok");
    expect(rendererCreditsTone(52)).toBe("ok");
    expect(rendererCreditsTone(70)).toBe("warn");
    expect(rendererCreditsTone(89.9)).toBe("warn");
    expect(rendererCreditsTone(90)).toBe("hot");
  });

  it("formats the compact percent and period label", () => {
    expect(formatRendererCreditsPercent(47)).toBe("47%");
    expect(creditsPeriodLabel("weekly")).toBe("Weekly limit");
    expect(creditsPeriodLabel("monthly")).toBe("Monthly limit");
    expect(creditsPeriodLabel("five_hour")).toBe("5-hour limit");
    expect(creditsPeriodLabel("seven_day")).toBe("7-day limit");
    expect(creditsPeriodLabel("unknown")).toBe("Account limit");
    expect(creditsPeriodLabel("weekly", "zh-CN")).toBe("周额度");
    expect(creditsPeriodLabel("monthly", "zh-CN")).toBe("月额度");
    expect(creditsPeriodLabel("five_hour", "zh-CN")).toBe("5 小时额度");
    expect(creditsPeriodLabel("seven_day", "zh-CN")).toBe("7 天额度");
    expect(creditsPeriodLabel("unknown", "zh-CN")).toBe("账号额度");
    expect(formatRendererCreditsReset("not-a-date")).toBe("not-a-date");
  });

  it("uses structured periods and scopes, never display-string parsing", () => {
    const window = {
      product: "arbitrary native wording",
      usagePercent: 12,
      periodType: "five_hour" as const,
      scope: { id: "group-1", label: "Model group" },
    };
    expect(productLabel(window)).toBe("Model group · 5-hour limit");
    expect(productLabel(window, "zh-CN")).toBe("Model group · 5 小时额度");
    expect(productLabel({ ...window, product: "different punctuation" }, "zh-CN")).toBe(
      "Model group · 5 小时额度",
    );
    expect(productLabel({ product: "GrokBuild", usagePercent: 12 })).toBe("GrokBuild");
    expect(productLabel({ product: "7-day window", usagePercent: 12 }, "zh-CN")).toBe(
      "7-day window",
    );
    expect(
      productLabel(
        { product: "custom", usagePercent: 12, localizations: { "zh-CN": { label: "专属额度" } } },
        "zh-CN",
      ),
    ).toBe("专属额度");
  });

  it("formats a same-day reset as a precise time and every other reset as a dated time", () => {
    // Built with the local Date constructor throughout (never a bare UTC ISO string against a
    // separately-computed "now") so the "same calendar day" check holds regardless of the
    // machine's own timezone.
    const now = new Date(2026, 7, 25, 12, 0, 0);
    const sameDayReset = new Date(2026, 7, 25, 16, 12, 0);
    const nextWeekReset = new Date(2026, 8, 5, 18, 0, 0);

    expect(formatRendererCreditsReset(sameDayReset.toISOString(), now)).toBe(
      `${sameDayReset.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })} today`,
    );
    expect(formatRendererCreditsReset(sameDayReset.toISOString(), now, "zh-CN")).toBe(
      `今天 ${sameDayReset.toLocaleTimeString("zh-CN", { hour: "numeric", minute: "2-digit" })}`,
    );
    expect(formatRendererCreditsReset(nextWeekReset.toISOString(), now)).toBe(
      nextWeekReset.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }),
    );
  });

  it("keeps the time when a near-term reset has crossed local midnight", () => {
    const now = new Date(2026, 7, 25, 23, 0, 0);
    const justAfterMidnight = new Date(2026, 7, 26, 0, 10, 0);
    expect(formatRendererCreditsReset(justAfterMidnight.toISOString(), now)).toBe(
      justAfterMidnight.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }),
    );
  });

  describe("Desktop credits placement and popover", () => {
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;

    let dom: JSDOM;
    let control: RendererCreditsControl;
    let anchor: HTMLElement;

    beforeEach(() => {
      dom = new JSDOM("<!doctype html><body><span id='anchor'></span></body>");
      globalThis.window = dom.window as unknown as Window & typeof globalThis;
      globalThis.document = dom.window.document;
      control = mountRendererCreditsControl("composer-1");
      anchor = document.getElementById("anchor")!;
      control.place(anchor);
    });

    afterEach(() => {
      control.dispose();
      dom.window.close();
      vi.useRealTimers();
      globalThis.window = originalWindow;
      globalThis.document = originalDocument;
    });

    it("restores the latest credits when the permission anchor comes back", () => {
      renderRendererCreditsControl(control, { periodType: "monthly", usedPercent: 20 });
      control.root.remove();
      control.anchor = null;
      renderRendererCreditsControl(control, { periodType: "monthly", usedPercent: 45 });
      control.place(anchor);
      expect(control.root.style.display).toBe("inline-flex");
      expect(control.trigger.textContent).toContain("55%");
      control.root.remove();
      control.anchor = null;
      renderRendererCreditsControl(control, null, "en", { amount: 12, currency: "USD" });
      renderRendererCreditsControl(control, null);
      control.place(anchor);
      expect(control.root.style.display).toBe("none");
    });

    it("updates only the open countdown when the snapshot stays the same", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-23T11:58:00Z"));
      renderRendererCreditsControl(control, {
        periodType: "monthly",
        usedPercent: 12,
        resetsAt: "2026-12-23T12:00:00Z",
      });
      control.trigger.click();
      const line = control.popover.querySelector("[data-codexhost-reset-at]")!;
      expect(line.textContent).toBe("Resets in 2m");
      vi.advanceTimersByTime(60_000);
      control.refreshCountdown();
      expect(line.textContent).toBe("Resets in 1m");
      const text = line.firstChild;
      control.refreshCountdown();
      expect(line.firstChild).toBe(text);
      control.trigger.click();
      vi.advanceTimersByTime(60_000);
      control.refreshCountdown();
      expect(line.textContent).toBe("Resets in 1m");
      control.trigger.click();
      expect(line.textContent).toBe("Resets soon");
    });

    it("renders monthly window with coexisting Credits balance and credits-only mode", () => {
      expect(
        renderRendererCreditsControl(
          control,
          {
            usedPercent: 0,
            periodType: "monthly",
            resetsAt: "2026-12-23T12:00:00.000Z",
            creditBalance: { balance: 62103.09905 },
          },
          "zh-CN",
        ),
      ).toBe(true);
      expect(control.trigger.textContent).toContain("100%");
      expect(control.popover.textContent).toContain("月额度");
      expect(
        control.popover.querySelector("[data-codexhost-credit-balance]")?.textContent,
      ).toContain("62,104");

      // Credits-only account (no percentage window) renders balance mode without hiding.
      expect(
        renderRendererCreditsControl(
          control,
          {
            periodType: "unknown",
            creditBalance: { unlimited: true },
          },
          "en",
        ),
      ).toBe(true);
      expect(control.root.getAttribute("data-codexhost-credits-mode")).toBe("balance");
      expect(control.trigger.textContent).toContain("Unlimited");
      expect(
        control.popover.querySelector("[data-codexhost-credit-balance]")?.textContent,
      ).toContain("Unlimited");
    });

    it("renders a credits-denominated balance pill and popover without currency symbols", () => {
      const balance = { amount: 355.14, currency: "credits", label: "WorkBuddy" };
      expect(renderRendererCreditsControl(control, null, "zh-CN", balance)).toBe(true);
      expect(control.root.getAttribute("data-codexhost-credits-mode")).toBe("balance");
      expect(control.root.style.display).toBe("inline-flex");
      expect(control.trigger.textContent?.trim()).toBe("355.14");
      expect(control.trigger.title).toBe("WorkBuddy 余额 355.14 积分");
      expect(control.trigger.getAttribute("aria-label")).toBe("WorkBuddy 余额 355.14 积分");
      expect(control.popover.textContent).toContain("WorkBuddy");
      expect(control.popover.textContent).toContain("余额 · 积分");
      expect(control.popover.textContent).toContain("355.14");
      expect(control.popover.textContent).not.toMatch(/[¥$]/u);

      expect(renderRendererCreditsControl(control, null, "en", balance)).toBe(true);
      expect(control.trigger.textContent?.trim()).toBe("355.14");
      expect(control.trigger.title).toBe("WorkBuddy Balance 355.14 Credits");
      expect(control.popover.textContent).toContain("Balance · Credits");
      expect(control.popover.textContent).not.toMatch(/[¥$]/u);

      expect(
        renderRendererCreditsControl(control, null, "zh-CN", {
          amount: 0,
          currency: "credits",
          label: "WorkBuddy",
        }),
      ).toBe(true);
      expect(control.trigger.textContent?.trim()).toBe("0");
      expect(control.trigger.title).toBe("WorkBuddy 余额 0 积分");

      // Enterprise unlimited uses the creditBalance branch and still renders Unlimited.
      expect(
        renderRendererCreditsControl(
          control,
          { periodType: "unknown", creditBalance: { unlimited: true } },
          "zh-CN",
        ),
      ).toBe(true);
      expect(control.trigger.textContent).toContain("无限额度");
    });
  });
});
