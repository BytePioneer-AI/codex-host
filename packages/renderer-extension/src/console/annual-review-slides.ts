/*
 * 6-chapter editorial slide views for the CodexHost Machine-Wide Agent Annual Review.
 *
 * Visual primitives informed by MIT-licensed open-source references:
 * - Kanshō KPI Metric Card & Token Budget Meter (MIT License)
 * - Cult UI Gradient Analytics Chart (MIT License)
 * - SmoothUI Contribution Graph & TUFFUI Delivery Heatmap (MIT License)
 * - affectUI Change Summary & Clean Card grammar (MIT License)
 */

import type { AnnualReviewResult } from "@codexhost/shared-contracts";

import { h } from "./dom.js";
import type { AnnualReviewMessages } from "./annual-review-messages.js";
import {
  formatAnnualTokens,
  formatExactInt,
  formatLocalDate,
  formatMonthLong,
  formatMonthShort,
  formatOptionalCost,
  formatTimestampDate,
  seriesCssVar,
  type AnnualReviewPosterTheme,
  type AnnualReviewPrivacyOptions,
} from "./annual-review-format.js";
import { fill, niceCeiling, percent } from "./usage/format.js";
import { createRendererSettingsIcon } from "../settings/icons.js";

export {
  renderCollabSlide,
  renderPosterSlide,
  renderRhythmSlide,
} from "./annual-review-slides-tail.js";

const SVG_NS = "http://www.w3.org/2000/svg";

export interface AnnualReviewSlideContext {
  readonly document: Document;
  readonly data: AnnualReviewResult;
  readonly messages: AnnualReviewMessages;
  readonly locale: string;
  readonly scopeLabel: string | null;
  readonly isAllHosts: boolean;
  readonly harnessName: (id: string) => string;
  readonly onStartReview: () => void;
  readonly posterState: {
    theme: AnnualReviewPosterTheme;
    privacy: AnnualReviewPrivacyOptions;
    canCopyImage: boolean;
    onThemeChange: (theme: AnnualReviewPosterTheme) => void;
    onPrivacyChange: (key: keyof AnnualReviewPrivacyOptions, value: boolean) => void;
    onSavePng: (button: HTMLButtonElement) => void;
    onCopyPng: (button: HTMLButtonElement) => void;
  };
}

function svgEl(
  document: Document,
  tag: string,
  attrs: Record<string, string | number>,
): SVGElement {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

export function chapterHeader(
  document: Document,
  tag: string,
  title: string,
  subtitle: string,
): HTMLElement {
  return h(
    document,
    "header",
    { className: "console-annual-chapter-head" },
    h(document, "span", { className: "console-annual-chapter-tag" }, tag),
    h(document, "h2", { className: "console-annual-chapter-title" }, title),
    h(document, "p", { className: "console-annual-chapter-sub" }, subtitle),
  );
}

/** Chapter 0: Cover — monumental year, first seen date, active days, and all covered local Agents. */
export function renderCoverSlide(ctx: AnnualReviewSlideContext): HTMLElement {
  const { document, data, messages, locale, scopeLabel, isAllHosts } = ctx;
  const cover = messages.cover;
  const covered = data.coverage.coveredHarnesses;
  const activeAgentCount = data.usage.byHarness.length;

  const sinceText =
    data.activity.firstSeenAtMs !== null
      ? fill(cover.sinceDate, { date: formatTimestampDate(data.activity.firstSeenAtMs, locale) })
      : null;
  const spanText =
    data.activity.yearFirstActiveDate && data.activity.yearLastActiveDate
      ? fill(cover.activeSpan, {
          first: formatLocalDate(data.activity.yearFirstActiveDate, locale),
          last: formatLocalDate(data.activity.yearLastActiveDate, locale),
        })
      : null;

  const stats = [
    { label: cover.statActiveDays, value: formatExactInt(data.activity.activeDays, locale) },
    { label: cover.statTokens, value: formatAnnualTokens(data.usage.totalTokens, locale) },
    { label: cover.statRequests, value: formatExactInt(data.usage.requests, locale) },
    {
      label: cover.statAgents,
      value:
        covered.length > 0 ? `${activeAgentCount} / ${covered.length}` : String(activeAgentCount),
    },
  ];

  const startBtn = h(
    document,
    "button",
    {
      type: "button",
      className: "console-annual-cta",
      "data-annual-start": "true",
    },
    h(document, "span", {}, messages.startReview),
    createRendererSettingsIcon("chevron-right", 16),
  );
  startBtn.addEventListener("click", ctx.onStartReview);

  return h(
    document,
    "section",
    { className: "console-annual-slide console-annual-cover", "data-annual-slide": "0" },
    h(
      document,
      "div",
      { className: "console-annual-cover__top" },
      h(document, "span", { className: "console-annual-chapter-tag" }, cover.kicker),
      scopeLabel
        ? h(
            document,
            "span",
            { className: "console-annual-pill" },
            createRendererSettingsIcon("server", 12),
            h(document, "span", {}, scopeLabel),
          )
        : null,
    ),
    h(
      document,
      "div",
      { className: "console-annual-cover__hero" },
      h(document, "div", { className: "console-annual-cover__year" }, String(data.year)),
      h(
        document,
        "h2",
        { className: "console-annual-cover__headline" },
        fill(cover.headline, { year: data.year }),
      ),
      h(
        document,
        "p",
        { className: "console-annual-cover__lead" },
        isAllHosts ? messages.allMachinesSubtitle : messages.subtitle,
      ),
      sinceText || spanText
        ? h(
            document,
            "div",
            { className: "console-annual-cover__dates" },
            sinceText ? h(document, "span", {}, sinceText) : null,
            sinceText && spanText
              ? h(
                  document,
                  "span",
                  { className: "console-annual-cover__sep", "aria-hidden": "true" },
                  "·",
                )
              : null,
            spanText ? h(document, "span", {}, spanText) : null,
          )
        : null,
    ),
    h(
      document,
      "div",
      { className: "console-annual-cover__stats" },
      ...stats.map((item) =>
        h(
          document,
          "div",
          { className: "console-annual-kpi" },
          h(document, "span", { className: "console-annual-kpi__label" }, item.label),
          h(document, "strong", { className: "console-annual-kpi__value" }, item.value),
        ),
      ),
    ),
    covered.length > 0
      ? h(
          document,
          "div",
          { className: "console-annual-cover__agents" },
          h(
            document,
            "span",
            { className: "console-annual-cover__agents-label" },
            cover.coveredHeading,
          ),
          h(
            document,
            "div",
            { className: "console-annual-badges" },
            ...covered.map((item, idx) => {
              const dot = h(document, "i", {
                className: "console-annual-dot",
                "aria-hidden": "true",
              });
              if (item.hasData) dot.style.background = seriesCssVar(idx);
              return h(
                document,
                "span",
                {
                  className: item.hasData
                    ? "console-annual-agent-chip is-active"
                    : "console-annual-agent-chip is-idle",
                },
                dot,
                h(document, "span", {}, item.name),
              );
            }),
          ),
        )
      : null,
    h(
      document,
      "div",
      { className: "console-annual-cover__actions" },
      startBtn,
      h(document, "span", { className: "console-annual-cover__hint" }, cover.keyboardHint),
    ),
  );
}

/** Chapter 1: Machine-Wide Agent Arsenal — primary Agent spotlight + proportion bar + coverage note. */
export function renderArsenalSlide(ctx: AnnualReviewSlideContext): HTMLElement {
  const { document, data, messages, locale, harnessName } = ctx;
  const arsenal = messages.arsenal;
  const agents = data.usage.byHarness;
  const primary = agents[0] ?? null;

  const primaryCard = primary
    ? h(
        document,
        "div",
        { className: "console-annual-spotlight" },
        h(
          document,
          "div",
          { className: "console-annual-spotlight__head" },
          h(
            document,
            "div",
            { className: "console-annual-spotlight__title-wrap" },
            h(
              document,
              "span",
              { className: "console-annual-badge is-accent" },
              createRendererSettingsIcon("sparkles", 12),
              h(document, "span", {}, arsenal.primaryBadge),
            ),
            h(
              document,
              "h3",
              { className: "console-annual-spotlight__name" },
              harnessName(primary.harness),
            ),
            h(
              document,
              "p",
              { className: "console-annual-spotlight__desc" },
              fill(arsenal.primaryHeadline, {
                name: harnessName(primary.harness),
                share: percent(primary.shareOfTokens),
              }),
            ),
          ),
          h(
            document,
            "div",
            { className: "console-annual-spotlight__share" },
            h(
              document,
              "strong",
              { className: "console-annual-spotlight__pct" },
              percent(primary.shareOfTokens),
            ),
            h(
              document,
              "span",
              { className: "console-annual-spotlight__pct-sub" },
              fill(arsenal.shareOfRequests, { share: percent(primary.shareOfRequests) }),
            ),
          ),
        ),
        h(
          document,
          "dl",
          { className: "console-annual-spotlight__facts" },
          h(
            document,
            "div",
            {},
            h(document, "dt", {}, arsenal.tokens),
            h(document, "dd", {}, formatAnnualTokens(primary.totalTokens, locale)),
          ),
          h(
            document,
            "div",
            {},
            h(document, "dt", {}, arsenal.requests),
            h(document, "dd", {}, formatExactInt(primary.requests, locale)),
          ),
          h(
            document,
            "div",
            {},
            h(document, "dt", {}, arsenal.cost),
            h(document, "dd", {}, formatOptionalCost(primary.costUsd) ?? arsenal.unpriced),
          ),
          h(
            document,
            "div",
            {},
            h(document, "dt", {}, arsenal.activeDays),
            h(document, "dd", {}, formatExactInt(primary.activeDays, locale)),
          ),
          primary.topModel
            ? h(
                document,
                "div",
                {},
                h(document, "dt", {}, arsenal.favoriteModel),
                h(document, "dd", { title: primary.topModel }, primary.topModel),
              )
            : null,
          primary.firstActiveMonth !== null
            ? h(
                document,
                "div",
                {},
                h(document, "dt", {}, arsenal.firstActiveMonth),
                h(document, "dd", {}, formatMonthLong(primary.firstActiveMonth, locale)),
              )
            : null,
        ),
      )
    : h(
        document,
        "div",
        { className: "console-annual-empty-card" },
        fill(arsenal.noAgentData, { year: data.year }),
      );

  const proportionBlock =
    agents.length > 0
      ? h(
          document,
          "div",
          { className: "console-annual-card" },
          h(document, "div", { className: "console-annual-card__head" }, arsenal.proportionTitle),
          h(
            document,
            "div",
            { className: "console-annual-segbar", "aria-hidden": "true" },
            ...agents.map((item, idx) => {
              const seg = h(document, "span", { className: "console-annual-segbar__seg" });
              seg.style.width = `${Math.max(item.shareOfTokens > 0 ? 1.5 : 0, item.shareOfTokens * 100)}%`;
              seg.style.background = seriesCssVar(idx);
              return seg;
            }),
          ),
          h(
            document,
            "ul",
            { className: "console-annual-agent-rows" },
            ...agents.map((item, idx) => {
              const dot = h(document, "i", {
                className: "console-annual-dot",
                "aria-hidden": "true",
              });
              dot.style.background = seriesCssVar(idx);
              const fillEl = h(document, "span", { className: "console-annual-rowbar__fill" });
              fillEl.style.width = `${Math.max(item.shareOfTokens > 0 ? 2 : 0, item.shareOfTokens * 100)}%`;
              fillEl.style.background = seriesCssVar(idx);

              return h(
                document,
                "li",
                { className: "console-annual-agent-row" },
                h(
                  document,
                  "div",
                  { className: "console-annual-agent-row__main" },
                  dot,
                  h(
                    document,
                    "div",
                    { className: "console-annual-agent-row__id" },
                    h(
                      document,
                      "strong",
                      { className: "console-annual-agent-row__name" },
                      harnessName(item.harness),
                    ),
                    item.topModel
                      ? h(
                          document,
                          "span",
                          { className: "console-annual-agent-row__model", title: item.topModel },
                          item.topModel,
                        )
                      : null,
                  ),
                  h(
                    document,
                    "div",
                    { className: "console-annual-agent-row__nums" },
                    h(document, "strong", {}, formatAnnualTokens(item.totalTokens, locale)),
                    h(document, "span", {}, percent(item.shareOfTokens)),
                  ),
                ),
                h(
                  document,
                  "div",
                  { className: "console-annual-agent-row__foot" },
                  h(document, "div", { className: "console-annual-rowbar" }, fillEl),
                  h(
                    document,
                    "span",
                    { className: "console-annual-agent-row__meta" },
                    [
                      `${formatExactInt(item.requests, locale)} ${arsenal.requests}`,
                      formatOptionalCost(item.costUsd) ?? arsenal.unpriced,
                      `${formatExactInt(item.activeDays, locale)}d`,
                    ].join(" · "),
                  ),
                ),
              );
            }),
          ),
        )
      : null;

  const coveredTotal = data.coverage.coveredHarnesses.length;
  const coveredActive = data.coverage.coveredHarnesses.filter((item) => item.hasData).length;
  const coverageBits: string[] = [];
  if (coveredTotal > 0) {
    coverageBits.push(
      fill(arsenal.coverageSummary, {
        active: coveredActive,
        total: coveredTotal,
        year: data.year,
      }),
    );
  }
  if (data.coverage.earliestRecordedAtMs !== null && data.coverage.latestRecordedAtMs !== null) {
    coverageBits.push(
      fill(arsenal.coverageRange, {
        start: formatTimestampDate(data.coverage.earliestRecordedAtMs, locale),
        end: formatTimestampDate(data.coverage.latestRecordedAtMs, locale),
      }),
    );
  }
  if (data.coverage.partialDataNotice) coverageBits.push(arsenal.partialNotice);
  if (data.coverage.failures.length > 0) {
    coverageBits.push(fill(arsenal.failuresNotice, { count: data.coverage.failures.length }));
  }

  return h(
    document,
    "section",
    { className: "console-annual-slide", "data-annual-slide": "1" },
    chapterHeader(document, arsenal.chapterTag, arsenal.title, arsenal.subtitle),
    primaryCard,
    proportionBlock,
    coverageBits.length > 0
      ? h(
          document,
          "footer",
          { className: "console-annual-footnote" },
          createRendererSettingsIcon("info", 14),
          h(document, "span", {}, coverageBits.join(" · ")),
        )
      : null,
  );
}

/** Chapter 2: Compute Ledger & Cache Savings — giant KPIs + 12-month interactive SVG curve + Top models. */
export function renderComputeSlide(ctx: AnnualReviewSlideContext): HTMLElement {
  const { document, data, messages, locale, harnessName } = ctx;
  const compute = messages.compute;
  const u = data.usage;

  const uncachedInput = Math.max(0, u.inputTokens - u.cacheReadTokens - u.cacheWriteTokens);
  const cacheTotal = u.cacheReadTokens + u.cacheWriteTokens;
  const denom = Math.max(1, u.totalTokens);

  const tokenCard = h(
    document,
    "div",
    { className: "console-annual-kpi-card" },
    h(document, "span", { className: "console-annual-kpi-card__label" }, compute.totalTokens),
    h(
      document,
      "strong",
      { className: "console-annual-kpi-card__hero" },
      formatAnnualTokens(u.totalTokens, locale),
    ),
    h(
      document,
      "div",
      { className: "console-annual-mini-split", "aria-hidden": "true" },
      (() => {
        const s1 = h(document, "span", { className: "is-input" });
        s1.style.width = `${(uncachedInput / denom) * 100}%`;
        return s1;
      })(),
      (() => {
        const s2 = h(document, "span", { className: "is-cache" });
        s2.style.width = `${(cacheTotal / denom) * 100}%`;
        return s2;
      })(),
      (() => {
        const s3 = h(document, "span", { className: "is-output" });
        s3.style.width = `${(u.outputTokens / denom) * 100}%`;
        return s3;
      })(),
    ),
    h(
      document,
      "div",
      { className: "console-annual-kpi-card__splits" },
      h(
        document,
        "span",
        {},
        h(document, "em", {}, compute.uncachedInput),
        formatAnnualTokens(uncachedInput, locale),
      ),
      h(
        document,
        "span",
        {},
        h(document, "em", {}, compute.cacheTokens),
        formatAnnualTokens(cacheTotal, locale),
      ),
      h(
        document,
        "span",
        {},
        h(document, "em", {}, compute.outputTokens),
        formatAnnualTokens(u.outputTokens, locale),
      ),
    ),
  );

  const costVal = formatOptionalCost(u.costUsd);
  const costCard = h(
    document,
    "div",
    { className: "console-annual-kpi-card" },
    h(document, "span", { className: "console-annual-kpi-card__label" }, compute.apiCost),
    h(
      document,
      "strong",
      {
        className: costVal
          ? "console-annual-kpi-card__hero"
          : "console-annual-kpi-card__hero is-muted",
      },
      costVal ?? messages.arsenal.unpriced,
    ),
    h(
      document,
      "span",
      { className: "console-annual-kpi-card__sub" },
      costVal
        ? fill(compute.requestsCount, { count: formatExactInt(u.requests, locale) })
        : fill(compute.unpricedNote, { year: data.year }),
    ),
  );

  const savingsVal =
    u.estimatedCacheSavingsUsd !== null && u.estimatedCacheSavingsUsd > 0
      ? formatOptionalCost(u.estimatedCacheSavingsUsd)
      : null;
  const cacheCard = h(
    document,
    "div",
    { className: "console-annual-kpi-card" },
    h(document, "span", { className: "console-annual-kpi-card__label" }, compute.cacheHitRate),
    h(
      document,
      "strong",
      {
        className:
          u.cacheHitRate !== null
            ? "console-annual-kpi-card__hero is-accent"
            : "console-annual-kpi-card__hero is-muted",
      },
      u.cacheHitRate !== null ? percent(u.cacheHitRate) : "—",
    ),
    savingsVal
      ? h(
          document,
          "span",
          { className: "console-annual-badge is-savings" },
          createRendererSettingsIcon("zap", 12),
          h(document, "span", {}, fill(compute.cacheSaved, { amount: savingsVal })),
        )
      : h(
          document,
          "span",
          { className: "console-annual-kpi-card__sub" },
          u.cacheHitRate !== null
            ? fill(compute.cacheReadVolume, {
                tokens: formatAnnualTokens(u.cacheReadTokens, locale),
              })
            : compute.cacheUnavailable,
        ),
  );

  // 12-month editorial SVG area + polyline chart
  const monthly = data.activity.monthly;
  let peakIndex = 0;
  let peakValue = -1;
  monthly.forEach((m, i) => {
    if (m.totalTokens > peakValue) {
      peakValue = m.totalTokens;
      peakIndex = i;
    }
  });
  const ceiling = niceCeiling(Math.max(1, peakValue));
  const chartW = 640;
  const chartH = 164;
  const padL = 16;
  const padR = 16;
  const padT = 18;
  const padB = 26;
  const plotW = chartW - padL - padR;
  const plotH = chartH - padT - padB;
  const stepX = plotW / 11;

  const points = monthly.map((m, idx) => ({
    x: padL + idx * stepX,
    y: padT + plotH - (m.totalTokens / ceiling) * plotH,
    month: m,
  }));

  const gradId = `annual-curve-grad-${data.year}`;
  const chartSvg = svgEl(document, "svg", {
    viewBox: `0 0 ${chartW} ${chartH}`,
    class: "console-annual-curve-svg",
    role: "img",
    "aria-label": compute.monthlyTitle,
  });

  const defs = svgEl(document, "defs", {});
  const areaGrad = svgEl(document, "linearGradient", {
    id: gradId,
    x1: "0",
    y1: "0",
    x2: "0",
    y2: "1",
  });
  areaGrad.append(
    svgEl(document, "stop", {
      offset: "0%",
      "stop-color": "var(--usage-series-1)",
      "stop-opacity": "0.28",
    }),
    svgEl(document, "stop", {
      offset: "100%",
      "stop-color": "var(--usage-series-1)",
      "stop-opacity": "0.01",
    }),
  );
  defs.append(areaGrad);
  chartSvg.append(defs);

  // Quiet horizontal gridlines
  for (const frac of [0, 0.5, 1]) {
    const gy = padT + plotH * (1 - frac);
    chartSvg.append(
      svgEl(document, "line", {
        x1: padL,
        x2: chartW - padR,
        y1: gy,
        y2: gy,
        class: "console-annual-curve-grid",
      }),
    );
  }

  // Area fill + smooth polyline
  const linePath = points
    .map((pt, i) => `${i === 0 ? "M" : "L"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
    .join(" ");
  const areaPath =
    `${linePath} L${points[11]!.x.toFixed(1)},${(padT + plotH).toFixed(1)} ` +
    `L${points[0]!.x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`;

  chartSvg.append(
    svgEl(document, "path", { d: areaPath, fill: `url(#${gradId})` }),
    svgEl(document, "path", { d: linePath, class: "console-annual-curve-line" }),
  );

  const readout = h(document, "div", { className: "console-annual-curve-readout" });
  const nodeElements: SVGCircleElement[] = [];

  const selectMonth = (idx: number): void => {
    const item = monthly[idx];
    if (!item) return;
    nodeElements.forEach((el, i) => el.classList.toggle("is-active", i === idx));
    const parts: string[] = [
      fill(compute.monthDetail, {
        month: formatMonthLong(item.month, locale),
        tokens: formatAnnualTokens(item.totalTokens, locale),
        requests: formatExactInt(item.requests, locale),
      }),
    ];
    const mCost = formatOptionalCost(item.costUsd);
    if (mCost) parts.push(mCost);
    if (item.topHarness) {
      parts.push(fill(compute.monthTopAgent, { name: harnessName(item.topHarness) }));
    }
    if (item.topModel) {
      parts.push(fill(compute.monthTopModel, { name: item.topModel }));
    }
    readout.textContent = parts.join(" · ");
  };

  points.forEach((pt, idx) => {
    const hit = svgEl(document, "circle", {
      cx: pt.x.toFixed(1),
      cy: pt.y.toFixed(1),
      r: 12,
      class: "console-annual-curve-hit",
      tabindex: "0",
      role: "button",
      "aria-label": formatMonthLong(pt.month.month, locale),
    });
    const dot = svgEl(document, "circle", {
      cx: pt.x.toFixed(1),
      cy: pt.y.toFixed(1),
      r: idx === peakIndex && peakValue > 0 ? 4.5 : 3,
      class:
        idx === peakIndex && peakValue > 0
          ? "console-annual-curve-dot is-peak is-active"
          : "console-annual-curve-dot",
    }) as SVGCircleElement;
    nodeElements.push(dot);

    hit.addEventListener("pointerenter", () => selectMonth(idx));
    hit.addEventListener("focus", () => selectMonth(idx));
    hit.addEventListener("click", () => selectMonth(idx));

    const label = svgEl(document, "text", {
      x: pt.x.toFixed(1),
      y: chartH - 6,
      "text-anchor": idx === 0 ? "start" : idx === 11 ? "end" : "middle",
      class: "console-annual-curve-label",
    });
    label.textContent = formatMonthShort(pt.month.month, locale);

    chartSvg.append(label, dot, hit);
  });
  selectMonth(peakIndex);

  const monthlyCard = h(
    document,
    "div",
    { className: "console-annual-card" },
    h(
      document,
      "div",
      { className: "console-annual-card__head-row" },
      h(document, "span", { className: "console-annual-card__head" }, compute.monthlyTitle),
      peakValue > 0
        ? h(
            document,
            "span",
            { className: "console-annual-badge is-accent" },
            fill(compute.peakMonthBadge, { month: formatMonthShort(peakIndex + 1, locale) }),
          )
        : null,
    ),
    chartSvg,
    readout,
  );

  // Top 5 Models leaderboard
  const topModels = u.byModel.slice(0, 5);
  const modelsCard = h(
    document,
    "div",
    { className: "console-annual-card" },
    h(
      document,
      "div",
      { className: "console-annual-card__head" },
      fill(compute.topModelsTitle, { year: data.year }),
    ),
    topModels.length > 0
      ? h(
          document,
          "ol",
          { className: "console-annual-models" },
          ...topModels.map((model, idx) => {
            const barFill = h(document, "span", { className: "console-annual-rowbar__fill" });
            barFill.style.width = `${Math.max(model.shareOfTokens > 0 ? 2 : 0, model.shareOfTokens * 100)}%`;
            barFill.style.background = seriesCssVar(idx);
            const mCost = formatOptionalCost(model.costUsd);
            return h(
              document,
              "li",
              { className: "console-annual-model-row" },
              h(document, "span", { className: "console-annual-rank" }, String(idx + 1)),
              h(
                document,
                "div",
                { className: "console-annual-model-row__body" },
                h(
                  document,
                  "div",
                  { className: "console-annual-model-row__top" },
                  h(
                    document,
                    "strong",
                    { className: "console-annual-model-row__name", title: model.model },
                    model.label,
                  ),
                  model.harness
                    ? h(
                        document,
                        "span",
                        { className: "console-annual-chip-mini" },
                        harnessName(model.harness),
                      )
                    : null,
                  h(
                    document,
                    "span",
                    { className: "console-annual-model-row__val" },
                    [
                      formatAnnualTokens(model.totalTokens, locale),
                      mCost,
                      percent(model.shareOfTokens),
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  ),
                ),
                h(document, "div", { className: "console-annual-rowbar" }, barFill),
              ),
            );
          }),
        )
      : h(
          document,
          "p",
          { className: "console-annual-muted" },
          fill(compute.noModels, { year: data.year }),
        ),
  );

  return h(
    document,
    "section",
    { className: "console-annual-slide", "data-annual-slide": "2" },
    chapterHeader(document, compute.chapterTag, compute.title, compute.subtitle),
    h(document, "div", { className: "console-annual-kpi-trio" }, tokenCard, costCard, cacheCard),
    monthlyCard,
    modelsCard,
  );
}
