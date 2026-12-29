import type { AnnualReportClassification, AnnualReportResult } from "@codexhost/shared-contracts";

import { h } from "../dom.js";
import { createRendererSettingsIcon } from "../../settings/icons.js";
import { fill } from "../usage/format.js";
import {
  createArchetypeCrest,
  createMonthlyMigrationChart,
  createTrainTicketIllustration,
  createWashiTape,
} from "./charts.js";
import {
  SCRAPBOOK_HARNESS_COLORS,
  canDisplayCacheSavedUsd,
  canDisplayUsd,
  displayMachineLabel,
  displayProjectLabel,
  displaySessionTitle,
  formatAnnualDuration,
  formatAnnualInteger,
  formatAnnualPercent,
  formatAnnualTokens,
  formatAnnualUsd,
  formatHeroVolume,
  resolveArchetypeDisplay,
  resolveJournalTitle,
  type AnnualReportFormatContext,
  type AnnualReportPrivacy,
  type AnnualReportTheme,
} from "./model.js";

export interface RenderPageOptions {
  readonly report: AnnualReportResult;
  readonly classification: AnnualReportClassification;
  readonly ctx: AnnualReportFormatContext;
  readonly theme: AnnualReportTheme;
  readonly privacy: AnnualReportPrivacy;
  readonly pageNumber: number;
  readonly totalPages: number;
}

export function renderScrapbookPageHeader(
  document: Document,
  eyebrow: string,
  title: string,
  badgeText: string,
  privacyActive: boolean,
  privacyBadgeText: string,
): HTMLElement {
  return h(
    document,
    "header",
    { className: "ar-page__header" },
    h(
      document,
      "div",
      { className: "ar-page__top-row" },
      h(document, "span", { className: "ar-page__eyebrow" }, eyebrow),
      privacyActive
        ? h(
            document,
            "span",
            { className: "ar-privacy-pill", "data-privacy-shield": "active" },
            createRendererSettingsIcon("shield-check", 12),
            h(document, "span", {}, privacyBadgeText),
          )
        : h(document, "span", { className: "ar-page__tab" }, badgeText),
    ),
    h(document, "h2", { className: "ar-page__title" }, title),
  );
}

export function renderMigrationPage(document: Document, opts: RenderPageOptions): HTMLElement {
  const { report, classification, ctx, privacy, pageNumber } = opts;
  const showUsd = canDisplayUsd(classification, privacy);
  const privacyActive = privacy.hideCost || privacy.maskNames;

  const singleHarness = !classification.visibility.showMultiHarnessMigration;
  const chartTitle =
    singleHarness && report.byHarness[0]
      ? fill(ctx.messages.singleHarnessChartTitle, {
          harness: ctx.harnessName(report.byHarness[0].harness),
        })
      : fill(ctx.messages.migrationChartTitle, { count: report.byHarness.length });

  const migrationCard = h(
    document,
    "div",
    { className: "ar-serrated-card" },
    createWashiTape(document, "blue", "ar-tape--top-left"),
    createWashiTape(document, "blue", "ar-tape--top-right"),
    h(document, "h3", { className: "ar-card-title" }, chartTitle),
    createMonthlyMigrationChart(document, report, ctx),
  );

  const topModels = report.byModel.slice(0, 5);
  const modelSum = report.byModel.reduce((acc, m) => acc + (m.tokens || m.requests), 0);
  const modelsCard =
    classification.visibility.showModels && topModels.length > 0
      ? h(
          document,
          "div",
          { className: "ar-note ar-note--lined" },
          createWashiTape(document, "gold", "ar-tape--top-center"),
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
              const share = modelSum > 0 ? ((row.tokens || row.requests) / modelSum) * 100 : 0;
              const bar = h(document, "span", { className: "ar-rank-bar__fill" });
              bar.style.width = `${Math.max(6, Math.round(share))}%`;
              bar.style.backgroundColor = "#df7438";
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

  const topProjects = report.byProject.slice(0, 5);
  const projectSum = report.byProject.reduce((acc, p) => acc + (p.tokens || p.requests), 0);
  const longestEpic = report.topSessions[0];
  const projectsCard =
    classification.visibility.showProjects && topProjects.length > 0
      ? h(
          document,
          "div",
          { className: "ar-folder" },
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
              const rightValue =
                showUsd && row.costUsd > 0
                  ? formatAnnualUsd(row.costUsd)
                  : formatAnnualPercent(share, 0);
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
                h(document, "strong", { className: "ar-folder__val" }, rightValue),
              );
            }),
          ),
          longestEpic
            ? h(
                document,
                "div",
                { className: "ar-epic-stamp" },
                fill(ctx.messages.epicStamp, {
                  title: displaySessionTitle(longestEpic.title, 0, privacy, ctx),
                  duration: formatAnnualDuration(longestEpic.durationMs, ctx.locale),
                }),
              )
            : null,
        )
      : null;

  return h(
    document,
    "section",
    { className: "ar-page ar-page--migration", "data-annual-page": "migration" },
    renderScrapbookPageHeader(
      document,
      ctx.messages.eyebrow,
      ctx.messages.migrationPageTitle,
      String(pageNumber).padStart(2, "0"),
      privacyActive,
      ctx.messages.privacyOnBadge,
    ),
    migrationCard,
    modelsCard || projectsCard
      ? h(document, "div", { className: "ar-two-col" }, modelsCard, projectsCard)
      : null,
  );
}

export function renderReasoningPage(document: Document, opts: RenderPageOptions): HTMLElement {
  const { report, classification, ctx, privacy, pageNumber } = opts;
  const privacyActive = privacy.hideCost || privacy.maskNames;
  const reasoningModels = report.byModel
    .filter((m) => m.reasoningTokens > 0)
    .sort((a, b) => b.reasoningTokens - a.reasoningTokens)
    .slice(0, 3);
  const epics = report.topSessions.slice(0, 3);
  const archetype = resolveArchetypeDisplay(
    classification.primaryArchetype,
    report,
    classification,
    ctx,
  );

  const heroCard =
    report.totals.reasoningOutputTokens > 0
      ? h(
          document,
          "div",
          { className: "ar-reasoning-hero" },
          createWashiTape(document, "gold", "ar-tape--top-center"),
          h(
            document,
            "div",
            { className: "ar-reasoning-hero__big" },
            fill(ctx.messages.reasoningHero, {
              tokens: formatAnnualTokens(report.totals.reasoningOutputTokens, ctx.locale),
            }),
          ),
          classification.reasoningRatioPercent !== null
            ? h(
                document,
                "div",
                { className: "ar-reasoning-hero__ribbon" },
                fill(ctx.messages.reasoningShare, {
                  ratio: formatAnnualPercent(classification.reasoningRatioPercent, 0),
                }),
              )
            : null,
        )
      : null;

  const modelPills =
    reasoningModels.length > 0
      ? h(
          document,
          "div",
          { className: "ar-washi-tags" },
          ...reasoningModels.map((m, idx) =>
            h(
              document,
              "span",
              { className: `ar-washi-tag is-c${idx % 3}` },
              ctx.modelName(m.model, m.harness),
            ),
          ),
        )
      : null;

  const epicsCard =
    epics.length > 0
      ? h(
          document,
          "div",
          { className: "ar-epics-sheet" },
          createWashiTape(document, "gold", "ar-tape--top-center"),
          h(document, "span", { className: "ar-paperclip", "aria-hidden": "true" }),
          h(
            document,
            "h3",
            { className: "ar-epics-sheet__title" },
            fill(ctx.messages.topEpicsTitle, { count: epics.length }),
          ),
          h(
            document,
            "ol",
            { className: "ar-epics-list" },
            ...epics.map((session, idx) => {
              const duration = formatAnnualDuration(session.durationMs, ctx.locale);
              const meta =
                session.contextUsagePercent !== undefined
                  ? fill(ctx.messages.epicMeta, {
                      duration,
                      models: Math.max(1, session.models.length),
                      ctx: formatAnnualPercent(session.contextUsagePercent, 0),
                    })
                  : fill(ctx.messages.epicMetaTurns, {
                      duration,
                      turns: formatAnnualInteger(session.turns ?? session.requests, ctx.locale),
                      requests: formatAnnualInteger(session.requests, ctx.locale),
                    });
              return h(
                document,
                "li",
                { className: "ar-epics-item" },
                h(
                  document,
                  "strong",
                  { className: "ar-epics-item__name" },
                  `${idx + 1}. ${displaySessionTitle(session.title, idx, privacy, ctx)}`,
                ),
                h(document, "div", { className: "ar-epics-item__meta" }, meta),
              );
            }),
          ),
          h(
            document,
            "div",
            { className: "ar-round-stamp ar-round-stamp--corner" },
            h(document, "span", {}, archetype.title),
            h(document, "small", {}, String(report.year)),
          ),
        )
      : null;

  return h(
    document,
    "section",
    { className: "ar-page ar-page--reasoning", "data-annual-page": "reasoning" },
    renderScrapbookPageHeader(
      document,
      ctx.messages.eyebrow,
      ctx.messages.reasoningPageTitle,
      String(pageNumber).padStart(2, "0"),
      privacyActive,
      ctx.messages.privacyOnBadge,
    ),
    heroCard,
    modelPills,
    epicsCard,
  );
}

export function renderCollaborationPage(document: Document, opts: RenderPageOptions): HTMLElement {
  const { report, classification, ctx, privacy, pageNumber } = opts;
  const c = report.collaboration;
  const v = classification.visibility;
  const privacyActive = privacy.hideCost || privacy.maskNames;

  const handoffsCard =
    v.showHandoffs && c.handoffsTotal > 0
      ? h(
          document,
          "div",
          { className: "ar-note ar-note--paper ar-note--wide" },
          createWashiTape(document, "gold", "ar-tape--top-left"),
          createWashiTape(document, "gold", "ar-tape--top-right"),
          h(
            document,
            "h3",
            { className: "ar-note__title" },
            fill(ctx.messages.handoffsTitle, {
              count: formatAnnualInteger(c.handoffsTotal, ctx.locale),
            }),
          ),
          h(
            document,
            "ul",
            { className: "ar-handoff-list" },
            ...c.topHandoffPairs.slice(0, 3).map((pair) =>
              h(
                document,
                "li",
                { className: "ar-handoff-row" },
                h(
                  document,
                  "span",
                  { className: "ar-pill-outline" },
                  ctx.harnessName(pair.sourceHarness),
                ),
                h(document, "span", { className: "ar-handoff-arrow", "aria-hidden": "true" }, "→"),
                h(
                  document,
                  "span",
                  { className: "ar-pill-outline" },
                  ctx.harnessName(pair.targetHarness),
                ),
                h(
                  document,
                  "strong",
                  { className: "ar-handoff-count" },
                  fill(ctx.messages.handoffTimes, {
                    count: formatAnnualInteger(pair.count, ctx.locale),
                  }),
                ),
              ),
            ),
          ),
        )
      : null;

  const cards: HTMLElement[] = [];

  if (v.showGroupChats) {
    cards.push(
      h(
        document,
        "div",
        { className: "ar-note ar-note--mint" },
        createWashiTape(document, "blue", "ar-tape--top-center"),
        h(document, "h3", { className: "ar-note__title" }, ctx.messages.groupChatTitle),
        h(
          document,
          "ul",
          { className: "ar-bullet-list" },
          h(
            document,
            "li",
            {},
            fill(ctx.messages.groupRooms, {
              count: formatAnnualInteger(c.groupRoomsActive, ctx.locale),
            }),
          ),
          h(
            document,
            "li",
            {},
            fill(ctx.messages.groupMessages, {
              count: formatAnnualInteger(c.groupAgentMessages, ctx.locale),
            }),
          ),
          c.groupMaxHops > 0
            ? h(document, "li", {}, fill(ctx.messages.groupMaxHops, { count: c.groupMaxHops }))
            : null,
          c.groupTopSpeaker
            ? h(
                document,
                "li",
                {},
                fill(ctx.messages.groupTopSpeaker, {
                  name: c.groupTopSpeaker.harness
                    ? ctx.harnessName(c.groupTopSpeaker.harness)
                    : c.groupTopSpeaker.name,
                }),
              )
            : null,
        ),
      ),
    );
  }

  if (v.showDelegations || v.showUiCards) {
    const spawned = c.delegationsTotal + c.subagentsTotal;
    const forksAndSides = c.forksTotal + c.sideChatsTotal;
    cards.push(
      h(
        document,
        "div",
        { className: "ar-note ar-note--lined" },
        h(document, "span", { className: "ar-paperclip", "aria-hidden": "true" }),
        h(document, "h3", { className: "ar-note__title" }, ctx.messages.delegationTitle),
        h(
          document,
          "ul",
          { className: "ar-bullet-list" },
          spawned > 0
            ? h(
                document,
                "li",
                {},
                fill(ctx.messages.delegationSpawned, {
                  count: formatAnnualInteger(spawned, ctx.locale),
                }),
              )
            : null,
          c.maxDelegationTreeSize > 1
            ? h(
                document,
                "li",
                {},
                fill(ctx.messages.delegationTree, { count: c.maxDelegationTreeSize }),
              )
            : null,
          forksAndSides > 0
            ? h(
                document,
                "li",
                {},
                fill(ctx.messages.delegationForks, {
                  count: formatAnnualInteger(forksAndSides, ctx.locale),
                }),
              )
            : null,
          c.uiCardsTotal > 0
            ? h(
                document,
                "li",
                {},
                fill(ctx.messages.delegationCards, {
                  count: formatAnnualInteger(c.uiCardsSubmitted || c.uiCardsTotal, ctx.locale),
                }),
              )
            : null,
        ),
      ),
    );
  }

  if (v.showSchedules) {
    const successRate =
      c.scheduleRunsTotal > 0 ? (c.scheduleSucceededRuns / c.scheduleRunsTotal) * 100 : 100;
    cards.push(
      h(
        document,
        "div",
        { className: "ar-note ar-note--paper" },
        h(document, "h3", { className: "ar-note__title" }, ctx.messages.schedulesTitle),
        h(
          document,
          "ul",
          { className: "ar-bullet-list" },
          h(
            document,
            "li",
            {},
            fill(ctx.messages.schedulesRuns, {
              count: formatAnnualInteger(c.scheduleRunsTotal, ctx.locale),
              rate: formatAnnualPercent(successRate, 0),
            }),
          ),
          c.scheduleNightRuns > 0
            ? h(
                document,
                "li",
                {},
                fill(ctx.messages.schedulesNight, {
                  count: formatAnnualInteger(c.scheduleNightRuns, ctx.locale),
                }),
              )
            : null,
        ),
      ),
    );
  }

  const activeMachines = (report.machines ?? []).filter((m) => m.requests > 0 || m.tokens > 0);
  if (v.showMachines && activeMachines.length >= 2) {
    const sum = activeMachines.reduce((acc, m) => acc + (m.tokens || m.requests), 0);
    cards.push(
      h(
        document,
        "div",
        { className: "ar-machines-card" },
        h(document, "div", { className: "ar-machines-card__head" }, ctx.messages.machinesTitle),
        h(
          document,
          "ul",
          { className: "ar-rank-list" },
          ...activeMachines.slice(0, 4).map((m, idx) => {
            const share = sum > 0 ? ((m.tokens || m.requests) / sum) * 100 : 0;
            const bar = h(document, "span", { className: "ar-rank-bar__fill" });
            bar.style.width = `${Math.max(8, Math.round(share))}%`;
            bar.style.backgroundColor = idx === 0 ? "#df9c4c" : "#6ea8c9";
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
                  displayMachineLabel(m.label, idx, privacy, ctx),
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
      ),
    );
  }

  const roleStamp =
    v.showTopRole && c.topRole
      ? h(
          document,
          "div",
          { className: "ar-role-stamp" },
          fill(ctx.messages.topRoleStamp, {
            name: c.topRole.name,
            count: formatAnnualInteger(c.topRole.count, ctx.locale),
          }),
        )
      : null;

  return h(
    document,
    "section",
    { className: "ar-page ar-page--collab", "data-annual-page": "collaboration" },
    renderScrapbookPageHeader(
      document,
      ctx.messages.eyebrow,
      ctx.messages.collabPageTitle,
      String(pageNumber).padStart(2, "0"),
      privacyActive,
      ctx.messages.privacyOnBadge,
    ),
    handoffsCard,
    cards.length > 0 ? h(document, "div", { className: "ar-two-col" }, ...cards) : null,
    roleStamp,
  );
}

export function renderPosterPage(document: Document, opts: RenderPageOptions): HTMLElement {
  const { report, classification, ctx, theme, privacy, pageNumber } = opts;
  const showSaved = canDisplayCacheSavedUsd(classification, privacy);
  const privacyActive = privacy.hideCost || privacy.maskNames;
  const hero = formatHeroVolume(report, classification, ctx);
  const primary = resolveArchetypeDisplay(
    classification.primaryArchetype,
    report,
    classification,
    ctx,
  );
  const secondary = classification.secondaryArchetypes.map((id) =>
    resolveArchetypeDisplay(id, report, classification, ctx),
  );

  const heroTicket = h(
    document,
    "div",
    { className: "ar-ticket ar-ticket--poster" },
    createWashiTape(document, "mint", "ar-tape--top-left"),
    createWashiTape(document, "gold", "ar-tape--bottom-right"),
    h(
      document,
      "div",
      { className: "ar-ticket__inner" },
      h(document, "div", { className: "ar-ticket__hero" }, hero.primary),
      hero.secondary ? h(document, "div", { className: "ar-ticket__sub" }, hero.secondary) : null,
      h(
        document,
        "div",
        { className: "ar-ticket__art" },
        createTrainTicketIllustration(document, theme),
      ),
    ),
  );

  const leftBadge = showSaved
    ? h(
        document,
        "div",
        { className: "ar-medallion ar-medallion--compact" },
        createWashiTape(document, "gold", "ar-tape--top-center"),
        h(document, "div", { className: "ar-medallion__ribbon" }, ctx.messages.cacheBadgeTitle),
        h(
          document,
          "strong",
          { className: "ar-medallion__big" },
          fill(ctx.messages.cacheSavedLabel, {
            saved: formatAnnualUsd(report.totals.cacheSavedUsd),
          }),
        ),
      )
    : classification.cacheHitRatePercent !== null
      ? h(
          document,
          "div",
          { className: "ar-mini-stub ar-mini-stub--sky" },
          createWashiTape(document, "gold", "ar-tape--top-center"),
          h(document, "span", { className: "ar-mini-stub__label" }, ctx.messages.cacheBadgeTitle),
          h(
            document,
            "strong",
            { className: "ar-mini-stub__val" },
            formatAnnualPercent(classification.cacheHitRatePercent, 1),
          ),
        )
      : h(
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
        );

  const rightBadge = h(
    document,
    "div",
    { className: "ar-calendar-badge" },
    createWashiTape(document, "mint", "ar-tape--top-center"),
    h(document, "div", { className: "ar-calendar-badge__head" }, ctx.messages.activeDaysLabel),
    h(
      document,
      "strong",
      { className: "ar-calendar-badge__val" },
      fill(ctx.messages.activeDaysUnit, {
        count: formatAnnualInteger(report.streaks.activeDays, ctx.locale),
      }),
    ),
  );

  let privacyProjectsStrip: HTMLElement | null = null;
  if (privacyActive && report.byProject.length > 0) {
    const projectSum = report.byProject.reduce((acc, p) => acc + (p.tokens || p.requests), 0);
    const top3 = report.byProject.slice(0, 3);
    const top3Sum = top3.reduce((acc, p) => acc + (p.tokens || p.requests), 0);
    const rows = top3.map((row, idx) => ({
      label: displayProjectLabel(row.project, idx, privacy, ctx),
      share: projectSum > 0 ? ((row.tokens || row.requests) / projectSum) * 100 : 0,
      color: SCRAPBOOK_HARNESS_COLORS[idx % SCRAPBOOK_HARNESS_COLORS.length]!,
    }));
    const rest = Math.max(0, projectSum - top3Sum);
    if (rest > 0 && report.byProject.length > 3) {
      rows.push({
        label: ctx.messages.posterOtherProjects,
        share: projectSum > 0 ? (rest / projectSum) * 100 : 0,
        color: SCRAPBOOK_HARNESS_COLORS[3],
      });
    }
    privacyProjectsStrip = h(
      document,
      "div",
      { className: "ar-note ar-note--paper ar-note--punched-left" },
      h(document, "h3", { className: "ar-note__title" }, ctx.messages.posterShareDistTitle),
      h(
        document,
        "ul",
        { className: "ar-rank-list" },
        ...rows.map((entry) => {
          const bar = h(document, "span", { className: "ar-rank-bar__fill" });
          bar.style.width = `${Math.max(8, Math.round(entry.share))}%`;
          bar.style.backgroundColor = entry.color;
          return h(
            document,
            "li",
            { className: "ar-rank-row" },
            h(
              document,
              "div",
              { className: "ar-rank-row__top" },
              h(document, "span", { className: "ar-rank-row__name" }, entry.label),
              h(
                document,
                "strong",
                { className: "ar-rank-row__val" },
                formatAnnualPercent(entry.share, 0),
              ),
            ),
            h(document, "div", { className: "ar-rank-bar" }, bar),
          );
        }),
      ),
    );
  }

  return h(
    document,
    "section",
    { className: "ar-page ar-page--poster", "data-annual-page": "poster" },
    renderScrapbookPageHeader(
      document,
      ctx.messages.eyebrow,
      resolveJournalTitle(report, classification, ctx.messages),
      String(pageNumber).padStart(2, "0"),
      privacyActive,
      ctx.messages.privacyOnBadge,
    ),
    heroTicket,
    h(document, "div", { className: "ar-poster-mid" }, leftBadge, rightBadge),
    privacyProjectsStrip,
    createArchetypeCrest(document, primary, secondary, ctx.messages.posterArchetypeLabel, theme),
    privacyActive
      ? h(
          document,
          "div",
          { className: "ar-privacy-footer" },
          createRendererSettingsIcon("shield-check", 13),
          h(document, "span", {}, ctx.messages.privacyFooter),
        )
      : null,
  );
}
