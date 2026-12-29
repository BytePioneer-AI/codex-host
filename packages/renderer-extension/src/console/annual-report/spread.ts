import { h } from "../dom.js";
import { fill } from "../usage/format.js";
import {
  createFiveBucketBar,
  createHeatmapCalendar,
  createMonthlyMigrationChart,
  createWashiTape,
} from "./charts.js";
import {
  canDisplayCacheSavedUsd,
  canDisplayUsd,
  displayProjectLabel,
  formatAnnualDate,
  formatAnnualInteger,
  formatAnnualNightClock,
  formatAnnualPercent,
  formatAnnualUsd,
  formatHeroVolume,
  groupAnnualCreditsByHarness,
  resolveArchetypeDisplay,
  resolveJournalTitle,
} from "./model.js";
import type { RenderPageOptions } from "./pages-details.js";
import { renderEmptyPage } from "./pages.js";

/** Renders the desktop 16:9 open-notebook full overview spread (collapses cleanly on narrow viewports). */
export function renderAnnualReportSpread(
  document: Document,
  opts: Omit<RenderPageOptions, "pageNumber" | "totalPages">,
): HTMLElement {
  const { report, classification, ctx, privacy } = opts;
  if (classification.profile === "U0_empty") {
    return renderEmptyPage(document, { ...opts, pageNumber: 1, totalPages: 1 });
  }

  const showUsd = canDisplayUsd(classification, privacy);
  const showSaved = canDisplayCacheSavedUsd(classification, privacy);
  const privacyActive = privacy.hideCost || privacy.maskNames;
  const hero = formatHeroVolume(report, classification, ctx);
  const archetype = resolveArchetypeDisplay(
    classification.primaryArchetype,
    report,
    classification,
    ctx,
  );
  const activeMachines = (report.machines ?? []).filter((m) => m.requests > 0 || m.tokens > 0);
  const secondStamp =
    activeMachines.length >= 2
      ? fill(ctx.messages.machinesStamp, { count: activeMachines.length })
      : fill(ctx.messages.harnessesStamp, {
          count: Math.max(1, classification.activeHarnessesCount),
        });

  const spreadHeader = h(
    document,
    "header",
    { className: "ar-spread__header" },
    h(
      document,
      "div",
      { className: "ar-spread__brand" },
      h(
        document,
        "h2",
        { className: "ar-spread__title" },
        `CodexHost ${resolveJournalTitle(report, classification, ctx.messages)}`,
      ),
      h(document, "p", { className: "ar-spread__sub" }, ctx.messages.subtitle),
    ),
    h(
      document,
      "div",
      { className: "ar-spread__stamps" },
      h(
        document,
        "span",
        { className: "ar-postal-stamp" },
        fill(ctx.messages.activeDaysStamp, {
          count: formatAnnualInteger(report.streaks.activeDays, ctx.locale),
        }),
      ),
      h(document, "span", { className: "ar-postal-stamp" }, secondStamp),
      h(
        document,
        "span",
        { className: "ar-postal-stamp" },
        privacyActive ? ctx.messages.privacyOnBadge : ctx.messages.localStampShort,
      ),
    ),
  );

  const credits = groupAnnualCreditsByHarness(report.credits, ctx);
  const leftCol = h(
    document,
    "div",
    { className: "ar-spread__col ar-spread__col--left" },
    h(
      document,
      "div",
      { className: "ar-spread-ticket" },
      createWashiTape(document, "mint", "ar-tape--top-center"),
      h(
        document,
        "div",
        { className: "ar-spread-ticket__main" },
        h(document, "strong", { className: "ar-spread-ticket__hero" }, hero.primary),
      ),
      h(
        document,
        "div",
        { className: "ar-spread-ticket__side" },
        showUsd && report.totals.costUsd > 0
          ? h(
              document,
              "div",
              { className: "ar-spread-ticket__usd" },
              fill(ctx.messages.equivalentCost, { cost: formatAnnualUsd(report.totals.costUsd) }),
            )
          : null,
        h(
          document,
          "div",
          { className: "ar-spread-ticket__req" },
          fill(ctx.messages.requestsUnit, {
            count: formatAnnualInteger(report.totals.requests, ctx.locale),
          }),
        ),
      ),
    ),
    classification.visibility.showFiveBuckets
      ? createFiveBucketBar(document, report.totals, ctx, { compact: true })
      : credits.length > 0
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
            ...credits
              .slice(0, 3)
              .map((c) =>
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
    classification.cacheHitRatePercent !== null
      ? h(
          document,
          "div",
          { className: "ar-medallion ar-medallion--compact" },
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
                { className: "ar-medallion__pill" },
                fill(ctx.messages.cacheSavedLabel, {
                  saved: formatAnnualUsd(report.totals.cacheSavedUsd),
                }),
              )
            : null,
        )
      : h(
          document,
          "div",
          { className: "ar-mini-stub ar-mini-stub--yellow" },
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

  const centerCol = h(
    document,
    "div",
    { className: "ar-spread__col ar-spread__col--center" },
    h(
      document,
      "div",
      { className: "ar-looseleaf ar-looseleaf--compact" },
      createWashiTape(document, "peach", "ar-tape--top-center"),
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
        report.streaks.peakDay
          ? h(
              document,
              "span",
              { className: "ar-pill-coral" },
              `${fill(ctx.messages.streakUnit, { count: report.streaks.longestStreak })} · ${formatAnnualDate(report.streaks.peakDay.date, ctx.locale)}`,
            )
          : null,
      ),
      createHeatmapCalendar(document, report, ctx, { showUsd, compact: true }),
    ),
    h(
      document,
      "div",
      { className: "ar-note ar-note--paper ar-note--compact" },
      h(
        document,
        "h3",
        { className: "ar-note__title" },
        classification.visibility.showMultiHarnessMigration
          ? fill(ctx.messages.migrationChartTitle, { count: report.byHarness.length })
          : report.byHarness[0]
            ? fill(ctx.messages.singleHarnessChartTitle, {
                harness: ctx.harnessName(report.byHarness[0].harness),
              })
            : ctx.messages.migrationPageTitle,
      ),
      createMonthlyMigrationChart(document, report, ctx, { compact: true }),
    ),
  );

  const topProjects = report.byProject.slice(0, 3);
  const projectSum = report.byProject.reduce((acc, p) => acc + (p.tokens || p.requests), 0);
  const c = report.collaboration;
  const collabLines: string[] = [];
  if (c.handoffsTotal > 0) {
    collabLines.push(fill(ctx.messages.handoffsTitle, { count: c.handoffsTotal }));
  }
  if (c.delegationsTotal + c.subagentsTotal > 0) {
    collabLines.push(
      fill(ctx.messages.delegationSpawned, { count: c.delegationsTotal + c.subagentsTotal }),
    );
  }
  if (c.groupRoomsActive > 0) {
    collabLines.push(fill(ctx.messages.groupRooms, { count: c.groupRoomsActive }));
  }
  if (c.scheduleRunsTotal > 0) {
    collabLines.push(
      fill(ctx.messages.schedulesRuns, {
        count: c.scheduleRunsTotal,
        rate: formatAnnualPercent(
          (c.scheduleSucceededRuns / Math.max(1, c.scheduleRunsTotal)) * 100,
          0,
        ),
      }),
    );
  }

  const stickyNote =
    collabLines.length > 0
      ? h(
          document,
          "div",
          { className: "ar-note ar-note--yellow ar-note--compact" },
          h(document, "span", { className: "ar-paperclip", "aria-hidden": "true" }),
          h(document, "h3", { className: "ar-note__title" }, ctx.messages.collabPageTitle),
          h(
            document,
            "ul",
            { className: "ar-bullet-list" },
            ...collabLines.slice(0, 4).map((line) => h(document, "li", {}, line)),
          ),
        )
      : report.byModel.length > 0
        ? h(
            document,
            "div",
            { className: "ar-note ar-note--yellow ar-note--compact" },
            h(document, "span", { className: "ar-paperclip", "aria-hidden": "true" }),
            h(
              document,
              "h3",
              { className: "ar-note__title" },
              fill(ctx.messages.topModelsTitle, {
                shown: Math.min(3, report.byModel.length),
                total: report.totalModels || report.byModel.length,
              }),
            ),
            h(
              document,
              "ul",
              { className: "ar-bullet-list" },
              ...report.byModel
                .slice(0, 3)
                .map((m, i) =>
                  h(document, "li", {}, `${i + 1}. ${ctx.modelName(m.model, m.harness)}`),
                ),
            ),
          )
        : null;

  const rightCol = h(
    document,
    "div",
    { className: "ar-spread__col ar-spread__col--right" },
    topProjects.length > 0
      ? h(
          document,
          "div",
          { className: "ar-folder ar-folder--compact" },
          h(
            document,
            "h3",
            { className: "ar-folder__title" },
            fill(ctx.messages.topProjectsTitle, { shown: topProjects.length }),
          ),
          h(
            document,
            "ul",
            { className: "ar-folder__list" },
            ...topProjects.map((row, idx) => {
              const share = projectSum > 0 ? ((row.tokens || row.requests) / projectSum) * 100 : 0;
              return h(
                document,
                "li",
                { className: "ar-folder__row" },
                h(
                  document,
                  "span",
                  { className: "ar-folder__name" },
                  `${idx + 1}. ${displayProjectLabel(row.project, idx, privacy, ctx)}`,
                ),
                h(
                  document,
                  "strong",
                  { className: "ar-folder__val" },
                  showUsd && row.costUsd > 0
                    ? formatAnnualUsd(row.costUsd)
                    : formatAnnualPercent(share, 0),
                ),
              );
            }),
          ),
        )
      : null,
    stickyNote,
    h(
      document,
      "div",
      { className: "ar-wax-seal", "data-annual-archetype": archetype.id },
      h(document, "span", { className: "ar-wax-seal__label" }, ctx.messages.posterArchetypeLabel),
      h(document, "strong", { className: "ar-wax-seal__title" }, archetype.title),
      report.clock.latestNightTime
        ? h(
            document,
            "small",
            { className: "ar-wax-seal__meta" },
            formatAnnualNightClock(report.clock.latestNightTime, ctx.locale),
          )
        : null,
    ),
  );

  return h(
    document,
    "section",
    { className: "ar-spread", "data-annual-view": "spread" },
    spreadHeader,
    h(document, "div", { className: "ar-spread__grid" }, leftCol, centerCol, rightCol),
  );
}
