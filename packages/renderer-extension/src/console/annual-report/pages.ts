import { h } from "../dom.js";
import { createRendererSettingsIcon } from "../../settings/icons.js";
import { fill } from "../usage/format.js";
import {
  createFiveBucketBar,
  createHeatmapCalendar,
  createHourlyClockChart,
  createTrainTicketIllustration,
  createWashiTape,
} from "./charts.js";
import {
  SCRAPBOOK_HARNESS_COLORS,
  canDisplayCacheSavedUsd,
  canDisplayUsd,
  displayProjectLabel,
  formatAnnualDate,
  formatAnnualInteger,
  formatAnnualNightClock,
  formatAnnualPercent,
  formatAnnualTokens,
  formatAnnualTtft,
  formatAnnualUsd,
  formatHeroVolume,
  groupAnnualCreditsByHarness,
  resolveArchetypeDisplay,
  resolveJournalTitle,
  type AnnualReportPageId,
} from "./model.js";
import {
  renderCollaborationPage,
  renderMigrationPage,
  renderPosterPage,
  renderReasoningPage,
  renderScrapbookPageHeader,
  type RenderPageOptions,
} from "./pages-details.js";

export type { RenderPageOptions } from "./pages-details.js";

export function renderEmptyPage(document: Document, opts: RenderPageOptions): HTMLElement {
  const { report, ctx } = opts;
  return h(
    document,
    "section",
    { className: "ar-page ar-page--empty", "data-annual-page": "empty" },
    h(
      document,
      "div",
      { className: "ar-empty-card" },
      createWashiTape(document, "gold", "ar-tape--top-center"),
      h(
        document,
        "div",
        { className: "ar-empty-card__icon" },
        createRendererSettingsIcon("ticket", 28),
      ),
      h(
        document,
        "h2",
        { className: "ar-empty-card__title" },
        fill(ctx.messages.emptyTitle, { year: report.year }),
      ),
      h(
        document,
        "p",
        { className: "ar-empty-card__body" },
        fill(ctx.messages.emptyBody, { year: report.year }),
      ),
      h(
        document,
        "div",
        { className: "ar-seal-stamp" },
        createRendererSettingsIcon("shield-check", 14),
        h(document, "span", {}, ctx.messages.emptyHint),
      ),
    ),
  );
}

function renderTicketPage(document: Document, opts: RenderPageOptions): HTMLElement {
  const { report, classification, ctx, theme, privacy, pageNumber } = opts;
  const showUsd = canDisplayUsd(classification, privacy);
  const hero = formatHeroVolume(report, classification, ctx);
  const privacyActive = privacy.hideCost || privacy.maskNames;

  const ticketHeader =
    classification.profile === "U3_credits_unpriced"
      ? fill(ctx.messages.ticketCreditsHeader, { year: report.year })
      : classification.profile === "U6_light_newcomer"
        ? fill(ctx.messages.ticketLightHeader, { year: report.year })
        : fill(ctx.messages.ticketHeader, { year: report.year });

  const subParts: string[] = [];
  if (hero.secondary) subParts.push(hero.secondary);
  if (showUsd && report.totals.costUsd > 0) {
    subParts.push(
      fill(ctx.messages.equivalentCost, { cost: formatAnnualUsd(report.totals.costUsd) }),
    );
  }

  const ticket = h(
    document,
    "div",
    {
      className:
        classification.profile === "U3_credits_unpriced"
          ? "ar-ticket ar-ticket--teal"
          : "ar-ticket ar-ticket--blue",
    },
    createWashiTape(document, "blue", "ar-tape--top-left"),
    createWashiTape(document, "gold", "ar-tape--bottom-right"),
    h(
      document,
      "div",
      { className: "ar-ticket__inner" },
      h(document, "div", { className: "ar-ticket__kicker" }, ticketHeader),
      h(document, "div", { className: "ar-ticket__hero" }, hero.primary),
      subParts.length > 0
        ? h(document, "div", { className: "ar-ticket__sub" }, subParts.join(" · "))
        : null,
      h(
        document,
        "div",
        { className: "ar-ticket__art" },
        createTrainTicketIllustration(document, theme),
      ),
    ),
  );

  const statRow = h(
    document,
    "div",
    { className: "ar-stub-pair" },
    h(
      document,
      "div",
      { className: "ar-mini-stub ar-mini-stub--yellow" },
      createWashiTape(document, "gold", "ar-tape--top-center"),
      h(document, "span", { className: "ar-mini-stub__label" }, ctx.messages.activeDaysLabel),
      h(
        document,
        "strong",
        { className: "ar-mini-stub__val" },
        fill(ctx.messages.activeDaysUnit, {
          count: formatAnnualInteger(report.streaks.activeDays, ctx.locale),
        }),
      ),
    ),
    h(
      document,
      "div",
      { className: "ar-mini-stub ar-mini-stub--sky" },
      createWashiTape(document, "blue", "ar-tape--top-center"),
      h(document, "span", { className: "ar-mini-stub__label" }, ctx.messages.streakLabel),
      h(
        document,
        "strong",
        { className: "ar-mini-stub__val" },
        fill(ctx.messages.streakUnit, {
          count: formatAnnualInteger(report.streaks.longestStreak, ctx.locale),
        }),
      ),
    ),
  );

  const activeMachines = (report.machines ?? []).filter((m) => m.requests > 0 || m.tokens > 0);
  const machineStamp =
    activeMachines.length >= 2
      ? h(
          document,
          "span",
          { className: "ar-postal-stamp" },
          `Peer Hub · ${fill(ctx.messages.machinesStamp, { count: activeMachines.length })}`,
        )
      : null;

  return h(
    document,
    "section",
    { className: "ar-page ar-page--ticket", "data-annual-page": "ticket" },
    renderScrapbookPageHeader(
      document,
      ctx.messages.eyebrow,
      resolveJournalTitle(report, classification, ctx.messages),
      String(pageNumber).padStart(2, "0"),
      privacyActive,
      ctx.messages.privacyOnBadge,
    ),
    ticket,
    statRow,
    h(
      document,
      "div",
      { className: "ar-ticket-footer" },
      machineStamp,
      h(
        document,
        "div",
        { className: "ar-seal-stamp" },
        createRendererSettingsIcon("shield-check", 14),
        h(document, "span", {}, ctx.messages.localSeal),
      ),
    ),
  );
}

function renderCreditsComputePage(document: Document, opts: RenderPageOptions): HTMLElement {
  const { report, classification, ctx, privacy, pageNumber } = opts;
  const credits = groupAnnualCreditsByHarness(report.credits, ctx);
  const topModels = report.byModel.slice(0, 4);
  const modelSum = topModels.reduce((acc, m) => acc + (m.requests || m.tokens), 0);
  const topProject = report.byProject[0];
  const projectSum = report.byProject.reduce((acc, p) => acc + (p.requests || p.tokens), 0);
  const archetype = resolveArchetypeDisplay(
    classification.primaryArchetype,
    report,
    classification,
    ctx,
  );
  const privacyActive = privacy.hideCost || privacy.maskNames;

  const creditsCard = h(
    document,
    "div",
    { className: "ar-note ar-note--paper" },
    createWashiTape(document, "mint", "ar-tape--top-center"),
    h(document, "h3", { className: "ar-note__title" }, ctx.messages.creditsCardTitle),
    h(
      document,
      "ul",
      { className: "ar-rank-list" },
      ...credits.map((entry, idx) => {
        const bar = h(document, "span", { className: "ar-rank-bar__fill" });
        bar.style.width = `${Math.max(10, Math.round(entry.share * 100))}%`;
        bar.style.backgroundColor =
          SCRAPBOOK_HARNESS_COLORS[idx % SCRAPBOOK_HARNESS_COLORS.length]!;
        return h(
          document,
          "li",
          { className: "ar-rank-row" },
          h(
            document,
            "div",
            { className: "ar-rank-row__top" },
            h(document, "span", { className: "ar-rank-row__name" }, entry.label),
            h(document, "strong", { className: "ar-rank-row__val" }, entry.formatted),
          ),
          h(document, "div", { className: "ar-rank-bar" }, bar),
        );
      }),
    ),
    h(document, "p", { className: "ar-note__footnote" }, ctx.messages.creditsCardNote),
  );

  const modelsCard =
    topModels.length > 0
      ? h(
          document,
          "div",
          { className: "ar-note ar-note--yellow ar-note--punched-top" },
          createWashiTape(document, "stripe", "ar-tape--top-center"),
          h(
            document,
            "h3",
            { className: "ar-note__title" },
            fill(ctx.messages.topModelsTitle, {
              shown: topModels.length,
              total: report.totalModels || topModels.length,
            }),
          ),
          h(
            document,
            "ul",
            { className: "ar-rank-list" },
            ...topModels.map((row, idx) => {
              const share = modelSum > 0 ? ((row.requests || row.tokens) / modelSum) * 100 : 0;
              const bar = h(document, "span", { className: "ar-rank-bar__fill" });
              bar.style.width = `${Math.max(8, Math.round(share))}%`;
              bar.style.backgroundColor =
                SCRAPBOOK_HARNESS_COLORS[idx % SCRAPBOOK_HARNESS_COLORS.length]!;
              return h(
                document,
                "li",
                { className: "ar-rank-row" },
                h(
                  document,
                  "div",
                  { className: "ar-rank-row__top" },
                  h(
                    document,
                    "span",
                    { className: "ar-rank-row__name" },
                    `${idx + 1}. ${ctx.modelName(row.model, row.harness)}`,
                  ),
                  h(
                    document,
                    "strong",
                    { className: "ar-rank-row__val" },
                    formatAnnualPercent(share, 0),
                  ),
                ),
                h(document, "div", { className: "ar-rank-bar" }, bar),
              );
            }),
          ),
        )
      : null;

  const folderFooter =
    topProject || report.clock.peakHour !== null
      ? h(
          document,
          "div",
          { className: "ar-folder ar-folder--compact" },
          h(
            document,
            "div",
            { className: "ar-folder__body" },
            topProject
              ? h(
                  document,
                  "div",
                  { className: "ar-folder__line" },
                  `Top 1: ${displayProjectLabel(topProject.project, 0, privacy, ctx)} (${formatAnnualPercent(
                    projectSum > 0
                      ? ((topProject.requests || topProject.tokens) / projectSum) * 100
                      : 100,
                    0,
                  )})`,
                )
              : null,
            report.clock.peakHour !== null
              ? h(
                  document,
                  "div",
                  { className: "ar-folder__line" },
                  fill(ctx.messages.lightRhythmPeak, {
                    hour: String(report.clock.peakHour).padStart(2, "0"),
                  }),
                )
              : null,
          ),
          h(
            document,
            "div",
            { className: "ar-round-stamp" },
            h(document, "span", {}, archetype.title),
            h(document, "small", {}, String(report.year)),
          ),
        )
      : null;

  return h(
    document,
    "section",
    { className: "ar-page ar-page--compute-credits", "data-annual-page": "compute" },
    renderScrapbookPageHeader(
      document,
      ctx.messages.eyebrow,
      fill(ctx.messages.creditsTitle, { year: report.year }),
      String(pageNumber).padStart(2, "0"),
      privacyActive,
      ctx.messages.privacyOnBadge,
    ),
    h(document, "div", { className: "ar-two-col" }, creditsCard, modelsCard),
    folderFooter,
  );
}

function renderComputePage(document: Document, opts: RenderPageOptions): HTMLElement {
  const { report, classification, ctx, privacy, pageNumber } = opts;
  if (
    classification.profile === "U3_credits_unpriced" &&
    classification.visibility.showCredits &&
    !classification.visibility.showFiveBuckets
  ) {
    return renderCreditsComputePage(document, opts);
  }

  const showUsd = canDisplayUsd(classification, privacy);
  const showSaved = canDisplayCacheSavedUsd(classification, privacy);
  const privacyActive = privacy.hideCost || privacy.maskNames;
  const credits = groupAnnualCreditsByHarness(report.credits, ctx);

  const heroLeft =
    classification.totalTokens > 0
      ? `${formatAnnualTokens(classification.totalTokens, ctx.locale)} Token`
      : fill(ctx.messages.requestsUnit, {
          count: formatAnnualInteger(report.totals.requests, ctx.locale),
        });
  const heroRight = showUsd
    ? fill(ctx.messages.equivalentCost, { cost: formatAnnualUsd(report.totals.costUsd) })
    : report.totals.totalSessions > 0
      ? fill(ctx.messages.sessionsUnit, {
          count: formatAnnualInteger(report.totals.totalSessions, ctx.locale),
        })
      : null;

  const ledgerCard = h(
    document,
    "div",
    { className: "ar-ledger-ticket" },
    createWashiTape(document, "gold", "ar-tape--top-left"),
    createWashiTape(document, "peach", "ar-tape--top-right"),
    h(
      document,
      "div",
      { className: "ar-ledger-ticket__kicker" },
      fill(ctx.messages.computeTicketHeader, {
        requests: formatAnnualInteger(report.totals.requests, ctx.locale),
      }),
    ),
    h(
      document,
      "div",
      { className: "ar-ledger-ticket__hero-row" },
      h(document, "strong", { className: "ar-ledger-ticket__hero" }, heroLeft),
      heroRight ? h(document, "span", { className: "ar-ledger-ticket__divider" }, "") : null,
      heroRight ? h(document, "strong", { className: "ar-ledger-ticket__hero" }, heroRight) : null,
    ),
    classification.visibility.showFiveBuckets
      ? createFiveBucketBar(document, report.totals, ctx)
      : null,
    classification.visibility.showCredits && credits.length > 0
      ? h(
          document,
          "div",
          { className: "ar-credits-inline" },
          h(
            document,
            "div",
            { className: "ar-credits-inline__title" },
            ctx.messages.creditsCardTitle,
          ),
          ...credits.map((c) =>
            h(
              document,
              "div",
              { className: "ar-credits-inline__row" },
              h(document, "span", {}, c.label),
              h(document, "strong", {}, c.formatted),
            ),
          ),
        )
      : null,
  );

  const cacheCard =
    classification.visibility.showCacheHitRate && classification.cacheHitRatePercent !== null
      ? h(
          document,
          "div",
          { className: "ar-medallion" },
          createWashiTape(document, "blue", "ar-tape--top-center"),
          h(document, "div", { className: "ar-medallion__ribbon" }, ctx.messages.cacheBadgeTitle),
          h(
            document,
            "strong",
            { className: "ar-medallion__big" },
            fill(ctx.messages.cacheHitLabel, {
              rate: formatAnnualPercent(classification.cacheHitRatePercent, 1),
            }),
          ),
          showSaved
            ? h(
                document,
                "div",
                { className: "ar-medallion__sub" },
                fill(ctx.messages.cacheOriginalVsActual, {
                  orig: formatAnnualUsd(report.totals.costUsd + report.totals.cacheSavedUsd),
                  actual: formatAnnualUsd(report.totals.costUsd),
                }),
              )
            : h(
                document,
                "div",
                { className: "ar-medallion__sub" },
                fill(ctx.messages.cacheHitOnlySub, { year: report.year }),
              ),
          showSaved
            ? h(
                document,
                "div",
                { className: "ar-medallion__pill" },
                fill(ctx.messages.cacheSavedLabel, {
                  saved: formatAnnualUsd(report.totals.cacheSavedUsd),
                }),
              )
            : null,
        )
      : null;

  const perf = report.performance;
  const perfLines: string[] = [];
  if (classification.visibility.showPerformance) {
    if (perf.peakTps !== null) {
      perfLines.push(
        fill(ctx.messages.perfPeakTps, { value: `${Math.round(perf.peakTps)} tok/s` }),
      );
    }
    if (perf.avgTtftMs !== null) {
      perfLines.push(
        fill(ctx.messages.perfAvgTtft, { value: formatAnnualTtft(perf.avgTtftMs, ctx.locale) }),
      );
    }
    if (perf.maxContextUsagePercent !== null) {
      perfLines.push(
        fill(ctx.messages.perfMaxContext, {
          value: formatAnnualPercent(perf.maxContextUsagePercent, 0),
        }),
      );
    }
    if (report.streaks.activeDays > 0 && classification.totalTokens > 0) {
      perfLines.push(
        fill(ctx.messages.perfDailyAvg, {
          value: formatAnnualTokens(
            Math.round(classification.totalTokens / report.streaks.activeDays),
            ctx.locale,
          ),
        }),
      );
    }
  } else {
    if (report.totals.totalSessions > 0) {
      perfLines.push(
        fill(ctx.messages.perfSessions, {
          value: formatAnnualInteger(report.totals.totalSessions, ctx.locale),
        }),
      );
    }
    if (report.totals.totalTurns > 0) {
      perfLines.push(
        fill(ctx.messages.perfTurns, {
          value: formatAnnualInteger(report.totals.totalTurns, ctx.locale),
        }),
      );
    }
    if (report.streaks.activeDays > 0) {
      perfLines.push(
        fill(ctx.messages.perfDailyReq, {
          value: formatAnnualInteger(
            Math.round(report.totals.requests / report.streaks.activeDays),
            ctx.locale,
          ),
        }),
      );
    }
  }

  const perfCard =
    perfLines.length > 0
      ? h(
          document,
          "div",
          { className: "ar-kraft-note" },
          h(document, "span", { className: "ar-paperclip", "aria-hidden": "true" }),
          h(document, "h3", { className: "ar-kraft-note__title" }, ctx.messages.perfTitle),
          h(
            document,
            "ul",
            { className: "ar-kraft-note__list" },
            ...perfLines.map((line) => h(document, "li", {}, line)),
          ),
        )
      : null;

  return h(
    document,
    "section",
    { className: "ar-page ar-page--compute", "data-annual-page": "compute" },
    renderScrapbookPageHeader(
      document,
      ctx.messages.eyebrow,
      fill(ctx.messages.computePageTitle, { year: report.year }),
      String(pageNumber).padStart(2, "0"),
      privacyActive,
      ctx.messages.privacyOnBadge,
    ),
    ledgerCard,
    cacheCard || perfCard
      ? h(document, "div", { className: "ar-two-col ar-two-col--balanced" }, cacheCard, perfCard)
      : null,
  );
}

function renderLightPartnerPage(document: Document, opts: RenderPageOptions): HTMLElement {
  const { report, classification, ctx, privacy, pageNumber } = opts;
  const showSaved = canDisplayCacheSavedUsd(classification, privacy);
  const privacyActive = privacy.hideCost || privacy.maskNames;
  const topHarness = report.byHarness[0];
  const harnessSum = report.byHarness.reduce(
    (acc, r) => acc + (r.tokens || r.requests || r.sessions),
    0,
  );
  const topHarnessShare =
    topHarness && harnessSum > 0
      ? ((topHarness.tokens || topHarness.requests || topHarness.sessions) / harnessSum) * 100
      : 100;
  const topModel = report.byModel[0];
  const topProject = report.byProject[0];
  const projectSum = report.byProject.reduce((acc, r) => acc + (r.tokens || r.requests), 0);
  const topProjectShare =
    topProject && projectSum > 0
      ? ((topProject.tokens || topProject.requests) / projectSum) * 100
      : 100;

  const partnerCard = topHarness
    ? h(
        document,
        "div",
        { className: "ar-partner-card" },
        createWashiTape(document, "gold", "ar-tape--top-left"),
        createWashiTape(document, "gold", "ar-tape--top-right"),
        h(
          document,
          "div",
          { className: "ar-partner-card__kicker" },
          ctx.messages.lightPartnerTitle,
        ),
        h(
          document,
          "div",
          { className: "ar-partner-card__hero" },
          `${ctx.harnessName(topHarness.harness)} · ${formatAnnualPercent(topHarnessShare, 0)}`,
        ),
        topModel
          ? h(
              document,
              "div",
              { className: "ar-partner-card__line" },
              fill(ctx.messages.lightFavoriteModel, {
                model: ctx.modelName(topModel.model, topModel.harness),
              }),
            )
          : null,
        classification.cacheHitRatePercent !== null
          ? h(
              document,
              "div",
              { className: "ar-partner-card__line" },
              `${fill(ctx.messages.lightCacheLine, {
                rate: formatAnnualPercent(classification.cacheHitRatePercent, 1),
              })}${
                showSaved
                  ? ` (${fill(ctx.messages.cacheSavedLabel, {
                      saved: formatAnnualUsd(report.totals.cacheSavedUsd),
                    })})`
                  : ""
              }`,
            )
          : null,
      )
    : null;

  const projectSticky = topProject
    ? h(
        document,
        "div",
        { className: "ar-note ar-note--yellow" },
        createWashiTape(document, "gold", "ar-tape--top-center"),
        h(document, "div", { className: "ar-note__kicker" }, ctx.messages.lightTopProjectTitle),
        h(
          document,
          "strong",
          { className: "ar-note__big" },
          displayProjectLabel(topProject.project, 0, privacy, ctx),
        ),
        h(
          document,
          "div",
          { className: "ar-note__sub" },
          fill(ctx.messages.lightTopProjectShare, {
            share: formatAnnualPercent(topProjectShare, 0),
          }),
        ),
      )
    : null;

  const rhythmSticky = h(
    document,
    "div",
    { className: "ar-note ar-note--paper" },
    createWashiTape(document, "gold", "ar-tape--top-center"),
    h(
      document,
      "div",
      { className: "ar-note__line" },
      fill(ctx.messages.lightRhythmStreak, {
        count: formatAnnualInteger(report.streaks.longestStreak, ctx.locale),
      }),
    ),
    report.clock.peakHour !== null
      ? h(
          document,
          "div",
          { className: "ar-note__line" },
          fill(ctx.messages.lightRhythmPeak, {
            hour: String(report.clock.peakHour).padStart(2, "0"),
          }),
        )
      : null,
    h(
      document,
      "div",
      { className: "ar-round-stamp ar-round-stamp--inline" },
      h(document, "span", {}, ctx.messages.lightFooterStamp),
    ),
  );

  return h(
    document,
    "section",
    { className: "ar-page ar-page--light", "data-annual-page": "light-partner" },
    renderScrapbookPageHeader(
      document,
      ctx.messages.eyebrow,
      fill(ctx.messages.lightTitle, { year: report.year }),
      String(pageNumber).padStart(2, "0"),
      privacyActive,
      ctx.messages.privacyOnBadge,
    ),
    partnerCard,
    h(document, "div", { className: "ar-two-col" }, projectSticky, rhythmSticky),
  );
}

function renderCalendarPage(document: Document, opts: RenderPageOptions): HTMLElement {
  const { report, classification, ctx, privacy, pageNumber } = opts;
  const showUsd = canDisplayUsd(classification, privacy);
  const privacyActive = privacy.hideCost || privacy.maskNames;
  const archetype = resolveArchetypeDisplay(
    classification.primaryArchetype,
    report,
    classification,
    ctx,
  );

  const heatmapCard = h(
    document,
    "div",
    { className: "ar-looseleaf" },
    createWashiTape(document, "gold", "ar-tape--top-left"),
    createWashiTape(document, "blue", "ar-tape--top-right"),
    h(
      document,
      "div",
      { className: "ar-looseleaf__header" },
      h(
        document,
        "h3",
        { className: "ar-looseleaf__title" },
        fill(ctx.messages.heatmapTitle, { year: report.year }),
      ),
      h(
        document,
        "span",
        { className: "ar-pill-coral" },
        fill(ctx.messages.heatmapSummary, {
          active: formatAnnualInteger(report.streaks.activeDays, ctx.locale),
          streak: formatAnnualInteger(report.streaks.longestStreak, ctx.locale),
        }),
      ),
    ),
    createHeatmapCalendar(document, report, ctx, { showUsd }),
  );

  const peakDay = report.streaks.peakDay;
  const peakCard = peakDay
    ? h(
        document,
        "div",
        { className: "ar-note ar-note--yellow" },
        createWashiTape(document, "stripe", "ar-tape--top-center"),
        h(document, "div", { className: "ar-note__kicker" }, ctx.messages.peakDayTitle),
        h(
          document,
          "strong",
          { className: "ar-note__huge" },
          formatAnnualDate(peakDay.date, ctx.locale),
        ),
        h(
          document,
          "div",
          { className: "ar-note__sub" },
          `${fill(ctx.messages.peakDayMeta, {
            tokens: formatAnnualTokens(peakDay.tokens, ctx.locale),
            requests: formatAnnualInteger(peakDay.requests, ctx.locale),
          })}${showUsd && peakDay.costUsd > 0 ? ` · ${formatAnnualUsd(peakDay.costUsd)}` : ""}`,
        ),
      )
    : null;

  const clockCard = classification.visibility.showClock
    ? h(
        document,
        "div",
        { className: "ar-note ar-note--mint" },
        createWashiTape(document, "gold", "ar-tape--top-right"),
        h(document, "h3", { className: "ar-note__title" }, ctx.messages.clockTitle),
        createHourlyClockChart(document, report.hourly),
        h(
          document,
          "div",
          { className: "ar-note__sub" },
          fill(ctx.messages.clockMeta, {
            night: formatAnnualPercent(classification.lateNightRatioPercent, 0),
            weekend: formatAnnualPercent(classification.weekendRatioPercent, 0),
          }),
        ),
      )
    : null;

  const bannerText =
    classification.visibility.showLatestNightTime && report.clock.latestNightTime
      ? fill(ctx.messages.latestNightBanner, {
          time: formatAnnualNightClock(report.clock.latestNightTime, ctx.locale),
          archetype: archetype.title,
        })
      : report.clock.peakHour !== null
        ? fill(ctx.messages.chronotypeBanner, {
            hour: String(report.clock.peakHour).padStart(2, "0"),
            archetype: archetype.title,
          })
        : null;

  const banner = bannerText
    ? h(
        document,
        "div",
        { className: "ar-night-strip" },
        createWashiTape(document, "gold", "ar-tape--strip-left"),
        createWashiTape(document, "gold", "ar-tape--strip-right"),
        h(document, "span", {}, bannerText),
      )
    : null;

  return h(
    document,
    "section",
    { className: "ar-page ar-page--calendar", "data-annual-page": "calendar" },
    renderScrapbookPageHeader(
      document,
      ctx.messages.eyebrow,
      ctx.messages.calendarPageTitle,
      String(pageNumber).padStart(2, "0"),
      privacyActive,
      ctx.messages.privacyOnBadge,
    ),
    heatmapCard,
    peakCard || clockCard
      ? h(document, "div", { className: "ar-two-col" }, peakCard, clockCard)
      : null,
    banner,
  );
}

/** Renders one dynamic story page matching `pageId`. */
export function renderAnnualReportStoryPage(
  document: Document,
  pageId: AnnualReportPageId,
  opts: RenderPageOptions,
): HTMLElement {
  switch (pageId) {
    case "empty":
      return renderEmptyPage(document, opts);
    case "ticket":
      return renderTicketPage(document, opts);
    case "compute":
      return renderComputePage(document, opts);
    case "light-partner":
      return renderLightPartnerPage(document, opts);
    case "calendar":
      return renderCalendarPage(document, opts);
    case "migration":
      return renderMigrationPage(document, opts);
    case "reasoning":
      return renderReasoningPage(document, opts);
    case "collaboration":
      return renderCollaborationPage(document, opts);
    case "poster":
      return renderPosterPage(document, opts);
  }
}
