import type { AnnualReportClassification, AnnualReportResult } from "@codexhost/shared-contracts";

import { h } from "../dom.js";
import { fill } from "../usage/format.js";
import {
  createArchetypeCrest,
  createCornerStampPair,
  createFlipCalendarCard,
  createMonthlyMigrationChart,
  createPostageStamp,
  createScallopedSticker,
  createWashiTape,
} from "./charts.js";
import {
  createBrainBulbStampSvg,
  createMapTrailSvg,
  createNightSkyOrnaments,
  createPadlockSvg,
  createPaperclipSvg,
  createPostalWavesSvg,
  createRobotSvg,
} from "./illustrations.js";
import {
  OTTO_POLAROID_NIGHT_URI,
  OTTO_POSTER_DAY_URI,
  OTTO_POSTER_NIGHT_URI,
  OTTO_ROUNDTABLE_URI,
  OTTO_STAMP_URI,
  WOODBLOCK_BRAIN_STAMP_URI,
  WOODBLOCK_ROBOT_URIS,
  createOttoImage,
} from "./otto-assets.js";
import {
  SCRAPBOOK_HARNESS_COLORS,
  canDisplayUsd,
  displayProjectLabel,
  displaySessionTitle,
  formatAnnualDuration,
  formatAnnualInteger,
  formatAnnualNightClock,
  formatAnnualPercent,
  formatAnnualTokens,
  formatAnnualUsd,
  formatHeroVolume,
  maskMiddleName,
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
  _privacyActive: boolean,
  _privacyBadgeText: string,
  theme: AnnualReportTheme = "day",
): HTMLElement {
  const isNight = theme === "night";
  const nightSky = isNight ? createNightSkyOrnaments(document) : null;

  return h(
    document,
    "header",
    { className: "ar-page__header" },
    h(
      document,
      "div",
      { className: "ar-page__top-row" },
      h(
        document,
        "span",
        { className: "ar-page__eyebrow-wrap" },
        nightSky ? nightSky.moon : null,
        h(document, "span", { className: "ar-page__eyebrow" }, eyebrow),
      ),
      h(
        document,
        "span",
        { className: "ar-page__tab" },
        h(document, "span", { className: "ar-page__tab-seam", "aria-hidden": "true" }),
        h(document, "span", {}, badgeText),
      ),
    ),
    h(
      document,
      "div",
      { className: "ar-page__title-wrap" },
      h(document, "h2", { className: "ar-page__title" }, title),
      nightSky ? nightSky.constellation : null,
    ),
    h(document, "div", { className: "ar-page__trail" }, createMapTrailSvg(document, isNight)),
  );
}

/** Page 05: 12-Month Stacked Migration & Top 5 Models / Projects. */
export function renderMigrationPage(document: Document, opts: RenderPageOptions): HTMLElement {
  const { report, classification, ctx, theme, privacy, pageNumber } = opts;
  const isNight = theme === "night";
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
    { className: isNight ? "ar-serrated-card is-night-glow" : "ar-serrated-card" },
    createWashiTape(document, isNight ? "gold" : "blue", "ar-tape--top-left"),
    !isNight ? createWashiTape(document, "blue", "ar-tape--top-right") : null,
    h(
      document,
      "div",
      { className: "ar-card-title-row" },
      isNight
        ? h(document, "span", { className: "ar-sparkle-mark", "aria-hidden": "true" }, "✦")
        : null,
      h(document, "h3", { className: "ar-card-title" }, chartTitle),
      isNight
        ? h(document, "span", { className: "ar-sparkle-mark", "aria-hidden": "true" }, "✦")
        : null,
    ),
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
                  title: displaySessionTitle(longestEpic.title, 0, privacy, ctx, 18),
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
      isNight ? ctx.messages.nightDataTab : String(pageNumber).padStart(2, "0"),
      privacyActive,
      ctx.messages.privacyOnBadge,
      theme,
    ),
    migrationCard,
    modelsCard || projectsCard
      ? h(document, "div", { className: "ar-two-col" }, modelsCard, projectsCard)
      : null,
  );
}

/** Page 06: Deep Reasoning & Epic Battles. */
export function renderReasoningPage(document: Document, opts: RenderPageOptions): HTMLElement {
  const { report, classification, ctx, theme, privacy, pageNumber } = opts;
  const isNight = theme === "night";
  const privacyActive = privacy.hideCost || privacy.maskNames;
  const showUsd = canDisplayUsd(classification, privacy);
  const reasoningModels = report.byModel
    .filter((m) => m.reasoningTokens > 0)
    .sort((a, b) => b.reasoningTokens - a.reasoningTokens)
    .slice(0, 3);
  const tagModels = reasoningModels.length > 0 ? reasoningModels : report.byModel.slice(0, 3);
  const epics = report.topSessions.slice(0, 3);
  const archetype = resolveArchetypeDisplay(
    classification.primaryArchetype,
    report,
    classification,
    ctx,
  );

  // Left binder-punched lab card + Right brain-circuit lightbulb postage stamp
  const topSpotlight =
    report.totals.reasoningOutputTokens > 0
      ? h(
          document,
          "div",
          { className: "ar-reasoning-top" },
          h(
            document,
            "div",
            { className: "ar-punched-card ar-reasoning-hero" },
            createWashiTape(document, "gold", "ar-tape--top-center"),
            h(
              document,
              "div",
              { className: "ar-punch-holes", "aria-hidden": "true" },
              ...Array.from({ length: 5 }, () =>
                h(document, "span", { className: "ar-punch-hole" }),
              ),
            ),
            h(
              document,
              "div",
              { className: "ar-reasoning-hero__body" },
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
            ),
          ),
          h(
            document,
            "div",
            { className: "ar-brain-stamp", "aria-hidden": "true" },
            WOODBLOCK_BRAIN_STAMP_URI
              ? createOttoImage(
                  document,
                  WOODBLOCK_BRAIN_STAMP_URI,
                  "ar-brain-stamp__img",
                  180,
                  200,
                )
              : createBrainBulbStampSvg(document),
          ),
        )
      : null;

  // 3 torn-edge serrated washi-tape model tags
  const modelPills =
    tagModels.length > 0
      ? h(
          document,
          "div",
          { className: "ar-washi-tags" },
          ...tagModels.map((m, idx) =>
            h(
              document,
              "span",
              { className: `ar-washi-tag is-c${idx % 3}` },
              h(document, "span", { className: "ar-washi-tag__tape", "aria-hidden": "true" }),
              h(
                document,
                "span",
                { className: "ar-washi-tag__text" },
                ctx.modelName(m.model, m.harness),
              ),
            ),
          ),
        )
      : null;

  // Tri-fold creased kraft sheet with metallic paperclip + corner stamps + wavy postal red seal
  const epicsCard =
    epics.length > 0
      ? h(
          document,
          "div",
          { className: "ar-creased-kraft" },
          createWashiTape(document, "gold", "ar-tape--top-center"),
          h(
            document,
            "span",
            { className: "ar-paperclip-pin", "aria-hidden": "true" },
            createPaperclipSvg(document),
          ),
          h(
            document,
            "h3",
            { className: "ar-creased-kraft__title" },
            fill(ctx.messages.topEpicsTitle, { count: epics.length }),
          ),
          h(document, "div", { className: "ar-creased-kraft__underline", "aria-hidden": "true" }),
          h(
            document,
            "ol",
            { className: "ar-epics-list" },
            ...epics.map((session, idx) => {
              const duration = formatAnnualDuration(session.durationMs, ctx.locale);
              const baseMeta =
                session.contextUsagePercent !== undefined
                  ? fill(ctx.messages.epicMeta, {
                      duration,
                      models: Math.max(1, session.models.length),
                      ctx: formatAnnualPercent(session.contextUsagePercent, 0),
                    })
                  : session.turns !== undefined &&
                      session.turns > 0 &&
                      session.turns !== session.requests
                    ? fill(ctx.messages.epicMetaTurns, {
                        duration,
                        turns: formatAnnualInteger(session.turns, ctx.locale),
                        requests: formatAnnualInteger(session.requests, ctx.locale),
                      })
                    : fill(ctx.messages.epicMetaRequests, {
                        duration,
                        requests: formatAnnualInteger(session.requests, ctx.locale),
                      });
              const meta =
                showUsd && session.costUsd > 0
                  ? `${baseMeta} · ${formatAnnualUsd(session.costUsd)}`
                  : baseMeta;
              return h(
                document,
                "li",
                { className: "ar-epics-item" },
                h(
                  document,
                  "strong",
                  {
                    className: "ar-epics-item__name",
                    ...(!privacy.maskNames && session.title?.trim()
                      ? { title: session.title.trim() }
                      : {}),
                  },
                  `${idx + 1}. ${displaySessionTitle(session.title, idx, privacy, ctx, 34)}`,
                ),
                h(document, "div", { className: "ar-epics-item__meta" }, meta),
              );
            }),
          ),
          h(
            document,
            "div",
            { className: "ar-creased-kraft__footer" },
            createCornerStampPair(
              document,
              isNight ? "night-mountain" : "moon-mountain",
              "pines-orange",
              "ar-stamp-pair--inline",
            ),
            h(
              document,
              "div",
              { className: "ar-postal-cancel-wrap" },
              createPostalWavesSvg(document),
              h(
                document,
                "div",
                { className: "ar-round-stamp" },
                h(
                  document,
                  "span",
                  { className: "ar-round-stamp__star", "aria-hidden": "true" },
                  "★",
                ),
                h(document, "span", { className: "ar-round-stamp__title" }, archetype.title),
                h(document, "small", {}, String(report.year)),
                h(
                  document,
                  "span",
                  { className: "ar-round-stamp__star", "aria-hidden": "true" },
                  "★",
                ),
              ),
            ),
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
      theme,
    ),
    topSpotlight,
    modelPills,
    epicsCard,
  );
}

/** Dedicated Group Chat Spotlight Page: Multi-Agent Roundtable, MVP Speaker & Max Auto-Relay. */
export function renderGroupChatPage(document: Document, opts: RenderPageOptions): HTMLElement {
  const { report, classification, ctx, theme, privacy, pageNumber } = opts;
  const isNight = theme === "night";
  const privacyActive = privacy.hideCost || privacy.maskNames;
  const c = report.collaboration;
  const v = classification.visibility;

  const avgPerRoom =
    c.groupRoomsActive > 0 ? Math.max(1, Math.round(c.groupAgentMessages / c.groupRoomsActive)) : 0;
  const isDirector = c.groupAgentMessages >= 30 && c.groupMaxHops >= 4;

  // Hero serrated roundtable ticket (teal frame in Day, warm cream in Night)
  const ticketWrap = h(
    document,
    "div",
    { className: "ar-ticket-wrap ar-ticket-wrap--tilted" },
    createWashiTape(document, isNight ? "mint" : "blue", "ar-tape--ticket-tl"),
    createWashiTape(document, "gold", "ar-tape--ticket-br"),
    isNight ? createPostageStamp(document, "night-mountain", "ar-stamp-tile--ticket-right") : null,
    h(
      document,
      "div",
      { className: isNight ? "ar-ticket ar-ticket--night-cream" : "ar-ticket ar-ticket--teal" },
      h(
        document,
        "div",
        { className: "ar-ticket__inner" },
        h(document, "div", { className: "ar-ticket__kicker" }, ctx.messages.groupTicketKicker),
        h(
          document,
          "div",
          { className: "ar-gc-hero" },
          fill(ctx.messages.groupHeroSummary, {
            rooms: formatAnnualInteger(c.groupRoomsActive, ctx.locale),
            messages: formatAnnualInteger(c.groupAgentMessages, ctx.locale),
          }),
        ),
        c.groupMaxHops > 0
          ? h(
              document,
              "div",
              { className: "ar-ticket__sub" },
              fill(ctx.messages.groupMaxHops, { count: c.groupMaxHops }),
            )
          : null,
        h(
          document,
          "div",
          { className: "ar-gc-art-wrap" },
          createOttoImage(document, OTTO_ROUNDTABLE_URI, "ar-otto-roundtable", 540, 439),
        ),
      ),
    ),
  );

  // Left card: Yellow tilted sticky note for MVP Speaker (groupTopSpeaker)
  const speaker = c.groupTopSpeaker;
  const speakerLabel = speaker
    ? speaker.harness
      ? ctx.harnessName(speaker.harness)
      : privacy.maskNames
        ? maskMiddleName(speaker.name) || `${ctx.messages.maskedSessionPrefix} #1`
        : speaker.name
    : ctx.harnessName(report.byHarness[0]?.harness ?? "codex");
  const speakerVariant = speaker?.harness
    ? ((Math.max(
        0,
        report.byHarness.findIndex((row) => row.harness === speaker.harness),
      ) % 4) as 0 | 1 | 2 | 3)
    : 1;

  const speakerCard = h(
    document,
    "div",
    { className: "ar-gc-speaker" },
    createWashiTape(document, "gold", "ar-tape--top-center"),
    h(document, "div", { className: "ar-gc-speaker__kicker" }, ctx.messages.groupSpeakerKicker),
    h(
      document,
      "div",
      { className: "ar-gc-speaker__row" },
      WOODBLOCK_ROBOT_URIS[speakerVariant]
        ? createOttoImage(
            document,
            WOODBLOCK_ROBOT_URIS[speakerVariant],
            "ar-robot-img ar-robot-img--speaker",
            192,
            198,
          )
        : createRobotSvg(document, speakerVariant),
      h(
        document,
        "div",
        { className: "ar-gc-speaker__meta" },
        h(document, "strong", { className: "ar-gc-speaker__name" }, speakerLabel),
        speaker && speaker.messages > 0
          ? h(
              document,
              "span",
              { className: "ar-gc-speaker__count" },
              fill(ctx.messages.groupSpeakerCount, {
                count: formatAnnualInteger(speaker.messages, ctx.locale),
              }),
            )
          : null,
      ),
    ),
  );

  // Right card: Mint/Blue perforated stub for Max Auto-Relay hops
  const relayStub = h(
    document,
    "div",
    { className: "ar-gc-relay" },
    createWashiTape(document, isNight ? "mint" : "blue", "ar-tape--top-center"),
    h(
      document,
      "div",
      { className: "ar-gc-relay__inner" },
      h(document, "div", { className: "ar-gc-relay__kicker" }, ctx.messages.groupRelayKicker),
      h(
        document,
        "strong",
        { className: "ar-gc-relay__val" },
        fill(ctx.messages.groupRelayValue, { count: Math.max(1, c.groupMaxHops) }),
      ),
      h(
        document,
        "span",
        { className: isDirector ? "ar-gc-relay__badge is-director" : "ar-gc-relay__badge" },
        isDirector ? ctx.messages.groupRelayDirectorBadge : ctx.messages.groupRelayActiveBadge,
      ),
    ),
  );

  // Bottom kraft memo card with paperclip, avg turns/room & stamp pair
  const metaPills: HTMLElement[] = [];
  if (avgPerRoom > 0) {
    metaPills.push(
      h(
        document,
        "span",
        { className: "ar-relay-chip" },
        fill(ctx.messages.groupAvgPerRoom, { avg: formatAnnualInteger(avgPerRoom, ctx.locale) }),
      ),
    );
  }
  if (v.showHandoffs && c.handoffsTotal > 0) {
    metaPills.push(
      h(
        document,
        "span",
        { className: "ar-relay-chip is-accent" },
        fill(ctx.messages.handoffsTitle, {
          count: formatAnnualInteger(c.handoffsTotal, ctx.locale),
        }),
      ),
    );
  }

  const memoCard = h(
    document,
    "div",
    { className: "ar-gc-memo" },
    h(
      document,
      "span",
      { className: "ar-gc-memo__clip", "aria-hidden": "true" },
      createPaperclipSvg(document),
    ),
    h(
      document,
      "div",
      { className: "ar-gc-memo__body" },
      h(document, "p", { className: "ar-gc-memo__quote" }, ctx.messages.groupRelayFlowNote),
      metaPills.length > 0
        ? h(document, "div", { className: "ar-gc-memo__pills" }, ...metaPills)
        : null,
    ),
    createCornerStampPair(
      document,
      isNight ? "night-mountain" : "moon-mountain",
      "pines-orange",
      "ar-stamp-pair--inline",
    ),
  );

  return h(
    document,
    "section",
    { className: "ar-page ar-page--group-chat", "data-annual-page": "group-chat" },
    renderScrapbookPageHeader(
      document,
      ctx.messages.eyebrow,
      ctx.messages.groupPageTitle,
      String(pageNumber).padStart(2, "0"),
      privacyActive,
      ctx.messages.privacyOnBadge,
      theme,
    ),
    ticketWrap,
    h(document, "div", { className: "ar-gc-pair" }, speakerCard, relayStub),
    memoCard,
  );
}

/** Page 07: Our Relay Diary / Collaboration HQ. */
export function renderCollaborationPage(document: Document, opts: RenderPageOptions): HTMLElement {
  const { report, classification, ctx, theme, privacy, pageNumber } = opts;
  const isNight = theme === "night";
  const c = report.collaboration;
  const v = classification.visibility;
  const privacyActive = privacy.hideCost || privacy.maskNames;

  // Top yellow sticky note: Best Relay Duo + handoff count (or group/delegation fallback)
  const topPair = c.topHandoffPairs[0];
  const stickyTitle =
    v.showHandoffs && topPair ? ctx.messages.bestRelayPartner : ctx.messages.collabPageTitle;
  const stickyPairText =
    v.showHandoffs && topPair
      ? `${ctx.harnessName(topPair.sourceHarness)} ⇄ ${ctx.harnessName(topPair.targetHarness)}`
      : c.groupTopSpeaker
        ? fill(ctx.messages.groupTopSpeaker, {
            name: c.groupTopSpeaker.harness
              ? ctx.harnessName(c.groupTopSpeaker.harness)
              : c.groupTopSpeaker.name,
          })
        : fill(ctx.messages.delegationSpawned, {
            count: formatAnnualInteger(c.delegationsTotal + c.subagentsTotal, ctx.locale),
          });
  const stickyCountText =
    v.showHandoffs && c.handoffsTotal > 0
      ? fill(ctx.messages.handoffPairCount, {
          count: formatAnnualInteger(c.handoffsTotal, ctx.locale),
        })
      : c.groupAgentMessages > 0
        ? fill(ctx.messages.groupMessages, {
            count: formatAnnualInteger(c.groupAgentMessages, ctx.locale),
          })
        : null;

  const topHeroRow = h(
    document,
    "div",
    { className: "ar-relay-hero" },
    h(
      document,
      "div",
      { className: "ar-relay-sticky" },
      createWashiTape(document, "gold", "ar-tape--top-center"),
      h(document, "div", { className: "ar-relay-sticky__kicker" }, stickyTitle),
      h(document, "strong", { className: "ar-relay-sticky__pair" }, stickyPairText),
      stickyCountText
        ? h(document, "div", { className: "ar-relay-sticky__count" }, stickyCountText)
        : null,
    ),
    createCornerStampPair(
      document,
      isNight ? "night-mountain" : "moon-mountain",
      "pines-orange",
      "ar-stamp-pair--relay",
    ),
  );

  // Two torn-edge ribbons (teal left + warm orange right)
  const leftRibbonText = v.showGroupChats
    ? fill(ctx.messages.groupRooms, {
        count: formatAnnualInteger(c.groupRoomsActive, ctx.locale),
      })
    : c.delegationsTotal + c.subagentsTotal > 0
      ? fill(ctx.messages.delegationSpawned, {
          count: formatAnnualInteger(c.delegationsTotal + c.subagentsTotal, ctx.locale),
        })
      : null;

  const rightRibbonText =
    v.showGroupChats && c.groupMaxHops > 0
      ? fill(ctx.messages.groupMaxHops, { count: c.groupMaxHops })
      : c.maxDelegationTreeSize > 1
        ? fill(ctx.messages.delegationTree, { count: c.maxDelegationTreeSize })
        : c.forksTotal + c.sideChatsTotal > 0
          ? fill(ctx.messages.delegationForks, {
              count: formatAnnualInteger(c.forksTotal + c.sideChatsTotal, ctx.locale),
            })
          : null;

  const ribbonRow =
    leftRibbonText || rightRibbonText
      ? h(
          document,
          "div",
          { className: "ar-relay-ribbons" },
          leftRibbonText
            ? h(
                document,
                "div",
                { className: "ar-torn-ribbon ar-torn-ribbon--teal" },
                createWashiTape(document, "blue", "ar-tape--ribbon-tl"),
                h(document, "span", {}, leftRibbonText),
              )
            : null,
          rightRibbonText
            ? h(
                document,
                "div",
                { className: "ar-torn-ribbon ar-torn-ribbon--orange" },
                createWashiTape(document, "peach", "ar-tape--ribbon-tr"),
                h(document, "span", {}, rightRibbonText),
              )
            : null,
        )
      : null;

  // Perforated white inspection slip with checkbox + metallic paperclip
  const scheduleSuccess =
    c.scheduleRunsTotal > 0 ? (c.scheduleSucceededRuns / c.scheduleRunsTotal) * 100 : 100;
  const slipText = v.showSchedules
    ? fill(ctx.messages.scheduleSleptRuns, {
        count: formatAnnualInteger(c.scheduleRunsTotal, ctx.locale),
        rate: formatAnnualPercent(scheduleSuccess, 0),
      })
    : c.uiCardsTotal > 0
      ? fill(ctx.messages.delegationCards, {
          count: formatAnnualInteger(c.uiCardsSubmitted || c.uiCardsTotal, ctx.locale),
        })
      : c.topRole
        ? fill(ctx.messages.topRoleStamp, {
            name: c.topRole.name,
            count: formatAnnualInteger(c.topRole.count, ctx.locale),
          })
        : null;

  const inspectionSlip = slipText
    ? h(
        document,
        "div",
        { className: "ar-relay-slip-wrap" },
        h(
          document,
          "div",
          { className: "ar-relay-slip" },
          h(
            document,
            "div",
            { className: "ar-relay-slip__inner" },
            h(document, "span", { className: "ar-relay-slip__check", "aria-hidden": "true" }, "✓"),
            h(document, "span", { className: "ar-relay-slip__text" }, slipText),
          ),
        ),
        h(
          document,
          "span",
          { className: "ar-relay-slip__clip", "aria-hidden": "true" },
          createPaperclipSvg(document),
        ),
      )
    : null;

  // Compact high-density capsules for remaining collaboration metrics & multi-machine Peer Hub
  const chips: HTMLElement[] = [];
  if (v.showGroupChats && c.groupAgentMessages > 0 && c.handoffsTotal > 0) {
    chips.push(
      h(
        document,
        "span",
        { className: "ar-relay-chip" },
        fill(ctx.messages.groupMessages, {
          count: formatAnnualInteger(c.groupAgentMessages, ctx.locale),
        }),
      ),
    );
  }
  const spawned = c.delegationsTotal + c.subagentsTotal;
  if (spawned > 0) {
    chips.push(
      h(
        document,
        "span",
        { className: "ar-relay-chip" },
        fill(ctx.messages.delegationSpawned, { count: formatAnnualInteger(spawned, ctx.locale) }),
      ),
    );
  }
  if (v.showTopRole && c.topRole) {
    chips.push(
      h(
        document,
        "span",
        { className: "ar-relay-chip is-accent" },
        fill(ctx.messages.topRoleStamp, {
          name: c.topRole.name,
          count: formatAnnualInteger(c.topRole.count, ctx.locale),
        }),
      ),
    );
  }
  const chipsRow =
    chips.length > 0 ? h(document, "div", { className: "ar-relay-chips" }, ...chips) : null;

  // Bottom cozy late-night dual-screen Polaroid
  const polaroidLine1 = report.clock.latestNightTime
    ? fill(ctx.messages.polaroidLateCommit, {
        time: formatAnnualNightClock(report.clock.latestNightTime, ctx.locale),
      })
    : fill(ctx.messages.polaroidWeekend, {
        rate: formatAnnualPercent(classification.weekendRatioPercent, 0),
      });
  const polaroidLine2 = fill(ctx.messages.polaroidWeekend, {
    rate: formatAnnualPercent(classification.weekendRatioPercent, 0),
  });

  const polaroid = h(
    document,
    "div",
    { className: "ar-polaroid-wrap" },
    h(
      document,
      "div",
      { className: "ar-polaroid" },
      createWashiTape(document, "gold", "ar-tape--top-center"),
      h(
        document,
        "div",
        { className: "ar-polaroid__photo" },
        createOttoImage(
          document,
          OTTO_POLAROID_NIGHT_URI,
          "ar-otto-polaroid ar-otto-polaroid--wide",
          640,
          324,
        ),
      ),
      h(
        document,
        "div",
        { className: "ar-polaroid__caption" },
        h(document, "div", { className: "ar-polaroid__line" }, polaroidLine1),
        polaroidLine2 !== polaroidLine1
          ? h(document, "div", { className: "ar-polaroid__line" }, polaroidLine2)
          : null,
      ),
    ),
    createPostageStamp(
      document,
      isNight ? "night-mountain" : "mountain-blue",
      "ar-stamp-tile--polaroid-bl",
    ),
  );

  return h(
    document,
    "section",
    { className: "ar-page ar-page--collab", "data-annual-page": "collaboration" },
    renderScrapbookPageHeader(
      document,
      ctx.messages.eyebrow,
      ctx.messages.relayPageTitle,
      String(pageNumber).padStart(2, "0"),
      privacyActive,
      ctx.messages.privacyOnBadge,
      theme,
    ),
    topHeroRow,
    ribbonRow,
    inspectionSlip,
    chipsRow,
    polaroid,
  );
}

/** Page 08: Ultimate Share Poster. */
export function renderPosterPage(document: Document, opts: RenderPageOptions): HTMLElement {
  const { report, classification, ctx, theme, privacy, pageNumber } = opts;
  const isNight = theme === "night";
  const showUsd = canDisplayUsd(classification, privacy);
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

  // Compact 3:1 hero ticket (full-width artwork banner + crisp corner stamp, zero scroll overflow)
  const heroTicket = h(
    document,
    "div",
    { className: "ar-ticket-wrap ar-ticket-wrap--tilted ar-ticket-wrap--poster" },
    createWashiTape(document, isNight ? "mint" : "blue", "ar-tape--ticket-tl"),
    createWashiTape(document, "gold", "ar-tape--ticket-br"),
    OTTO_STAMP_URI
      ? createOttoImage(document, OTTO_STAMP_URI, "ar-otto-poster-stamp", 240, 228)
      : createPostageStamp(
          document,
          isNight ? "night-mountain" : "mountain-blue",
          "ar-stamp-tile--ticket-right",
        ),
    h(
      document,
      "div",
      { className: isNight ? "ar-ticket ar-ticket--night-cream" : "ar-ticket ar-ticket--blue" },
      h(
        document,
        "div",
        { className: "ar-ticket__inner" },
        h(document, "div", { className: "ar-ticket__hero" }, hero.primary),
        hero.secondary
          ? h(document, "div", { className: "ar-ticket__rule", "aria-hidden": "true" })
          : null,
        hero.secondary
          ? h(
              document,
              "div",
              { className: "ar-ticket__sub ar-ticket__sub--strong" },
              hero.secondary,
            )
          : null,
        h(
          document,
          "div",
          { className: "ar-ticket__art" },
          createOttoImage(
            document,
            isNight ? OTTO_POSTER_NIGHT_URI : OTTO_POSTER_DAY_URI,
            "ar-otto-train",
            720,
            240,
          ),
        ),
      ),
    ),
  );

  // --- PRIVACY-SHIELD SHARE POSTER ---
  if (privacyActive) {
    const twinStubs = h(
      document,
      "div",
      { className: "ar-stub-pair" },
      h(
        document,
        "div",
        { className: "ar-mini-stub-wrap ar-mini-stub-wrap--left" },
        createWashiTape(document, "gold", "ar-tape--top-center"),
        h(
          document,
          "div",
          { className: "ar-mini-stub ar-mini-stub--yellow" },
          h(
            document,
            "div",
            { className: "ar-mini-stub__inner" },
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
        ),
      ),
      h(
        document,
        "div",
        { className: "ar-mini-stub-wrap ar-mini-stub-wrap--right" },
        createWashiTape(document, "blue", "ar-tape--top-center"),
        h(
          document,
          "div",
          { className: "ar-mini-stub ar-mini-stub--sky" },
          h(
            document,
            "div",
            { className: "ar-mini-stub__inner" },
            h(
              document,
              "span",
              { className: "ar-mini-stub__label" },
              classification.cacheHitRatePercent !== null
                ? ctx.messages.cacheBadgeTitle
                : ctx.messages.streakLabel,
            ),
            h(
              document,
              "strong",
              { className: "ar-mini-stub__val" },
              classification.cacheHitRatePercent !== null
                ? formatAnnualPercent(classification.cacheHitRatePercent, 1)
                : fill(ctx.messages.streakUnit, {
                    count: formatAnnualInteger(report.streaks.longestStreak, ctx.locale),
                  }),
            ),
          ),
        ),
      ),
    );

    let privacyProjectsStrip: HTMLElement | null = null;
    if (report.byProject.length > 0) {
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
        { className: "ar-punched-card ar-privacy-dist" },
        createWashiTape(document, "gold", "ar-tape--top-center"),
        h(
          document,
          "div",
          { className: "ar-punch-holes", "aria-hidden": "true" },
          ...Array.from({ length: 5 }, () => h(document, "span", { className: "ar-punch-hole" })),
        ),
        h(
          document,
          "div",
          { className: "ar-privacy-dist__body" },
          h(
            document,
            "div",
            { className: "ar-privacy-dist__head" },
            h(document, "span", { className: "ar-privacy-dist__rule", "aria-hidden": "true" }),
            h(
              document,
              "h3",
              { className: "ar-privacy-dist__title" },
              ctx.messages.posterShareDistTitle,
            ),
            h(document, "span", { className: "ar-privacy-dist__rule", "aria-hidden": "true" }),
          ),
          h(
            document,
            "ul",
            { className: "ar-privacy-bars" },
            ...rows.map((entry) => {
              const fillEl = h(document, "span", { className: "ar-privacy-bars__fill" });
              fillEl.style.width = `${Math.max(10, Math.round(entry.share))}%`;
              fillEl.style.backgroundColor = entry.color;
              return h(
                document,
                "li",
                { className: "ar-privacy-bars__row" },
                h(
                  document,
                  "span",
                  { className: "ar-privacy-bars__label" },
                  `${entry.label} (${formatAnnualPercent(entry.share, 0)})`,
                ),
                h(document, "span", { className: "ar-privacy-bars__track" }, fillEl),
              );
            }),
          ),
        ),
      );
    }

    // Triple colorful serrated mini-stubs (Partners / Handoffs / Schedules, with graceful fallbacks)
    const c = report.collaboration;
    const tripleItems = [
      {
        tone: "yellow",
        val: fill(ctx.messages.countUnitPeople, {
          count: formatAnnualInteger(Math.max(1, classification.activeHarnessesCount), ctx.locale),
        }),
        label: ctx.messages.triplePartners,
      },
      c.handoffsTotal > 0
        ? {
            tone: "sky",
            val: fill(ctx.messages.countUnitTimes, {
              count: formatAnnualInteger(c.handoffsTotal, ctx.locale),
            }),
            label: ctx.messages.tripleHandoffs,
          }
        : {
            tone: "sky",
            val: formatAnnualInteger(
              Math.max(1, report.totalModels || report.byModel.length),
              ctx.locale,
            ),
            label: ctx.messages.tripleModels,
          },
      c.scheduleRunsTotal > 0
        ? {
            tone: "lavender",
            val: fill(ctx.messages.countUnitTimes, {
              count: formatAnnualInteger(c.scheduleRunsTotal, ctx.locale),
            }),
            label: ctx.messages.tripleSchedules,
          }
        : {
            tone: "lavender",
            val: fill(ctx.messages.streakUnit, {
              count: formatAnnualInteger(report.streaks.longestStreak, ctx.locale),
            }),
            label: ctx.messages.tripleStreak,
          },
    ] as const;

    const tripleStubs = h(
      document,
      "div",
      { className: "ar-stub-triple" },
      ...tripleItems.map((item) =>
        h(
          document,
          "div",
          { className: `ar-mini-stub-wrap ar-mini-stub-wrap--triple` },
          h(
            document,
            "div",
            { className: `ar-mini-stub ar-mini-stub--${item.tone} ar-mini-stub--compact` },
            h(
              document,
              "div",
              { className: "ar-mini-stub__inner" },
              h(document, "strong", { className: "ar-mini-stub__val" }, item.val),
              h(document, "span", { className: "ar-mini-stub__label" }, item.label),
            ),
          ),
        ),
      ),
    );

    const padlockArchetypeSeal = h(
      document,
      "div",
      { className: "ar-ticket-footer", "data-annual-archetype": primary.id },
      createCornerStampPair(
        document,
        isNight ? "night-mountain" : "mountain-blue",
        "pines-orange",
        "ar-stamp-pair--inline",
      ),
      h(
        document,
        "div",
        { className: "ar-seal-stamp ar-seal-stamp--hero" },
        createPadlockSvg(document, 18),
        h(document, "span", {}, primary.title),
      ),
      h(
        document,
        "span",
        { className: "ar-clip-ornament", "aria-hidden": "true" },
        createPaperclipSvg(document),
      ),
    );

    return h(
      document,
      "section",
      { className: "ar-page ar-page--poster is-privacy", "data-annual-page": "poster" },
      renderScrapbookPageHeader(
        document,
        ctx.messages.eyebrow,
        resolveJournalTitle(report, classification, ctx.messages),
        String(pageNumber).padStart(2, "0"),
        false,
        "",
        theme,
      ),
      heroTicket,
      twinStubs,
      privacyProjectsStrip,
      tripleStubs,
      padlockArchetypeSeal,
    );
  }

  // --- STANDARD / MIDNIGHT ULTIMATE POSTER ---
  const leftSticker =
    showUsd && report.totals.costUsd > 0
      ? createScallopedSticker(document, {
          variant: "round",
          theme,
          kicker: ctx.messages.annualSpendShort,
          primary: formatAnnualUsd(report.totals.costUsd),
          showCoins: true,
          tapeVariant: "gold",
        })
      : createScallopedSticker(document, {
          variant: "round",
          theme,
          kicker: ctx.messages.streakLabel,
          primary: fill(ctx.messages.streakUnit, {
            count: formatAnnualInteger(report.streaks.longestStreak, ctx.locale),
          }),
          showCoins: false,
          tapeVariant: "gold",
        });

  const rightCalendar = createFlipCalendarCard(
    document,
    ctx.messages.activeDaysLabel,
    fill(ctx.messages.activeDaysUnit, {
      count: formatAnnualInteger(report.streaks.activeDays, ctx.locale),
    }),
  );

  return h(
    document,
    "section",
    { className: "ar-page ar-page--poster", "data-annual-page": "poster" },
    renderScrapbookPageHeader(
      document,
      ctx.messages.eyebrow,
      resolveJournalTitle(report, classification, ctx.messages),
      String(pageNumber).padStart(2, "0"),
      false,
      ctx.messages.privacyOnBadge,
      theme,
    ),
    heroTicket,
    h(
      document,
      "div",
      { className: "ar-poster-mid" },
      leftSticker,
      rightCalendar,
      h(
        document,
        "span",
        { className: "ar-clip-ornament ar-clip-ornament--poster", "aria-hidden": "true" },
        createPaperclipSvg(document),
      ),
    ),
    createArchetypeCrest(document, primary, secondary, ctx.messages.posterArchetypeLabel, theme),
  );
}
