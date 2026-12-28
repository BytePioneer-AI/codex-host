/*
 * Chapters 3-5 of the CodexHost Machine-Wide Agent Annual Review:
 * - Chapter 3: Coding Circadian Clock (7x24 Monday-first heatmap & archetype)
 * - Chapter 4: Multi-Agent Collaboration & Workbench
 * - Chapter 5: Commemorative Poster & Offline Privacy-Redacted Export
 *
 * Visual primitives informed by MIT-licensed open-source references:
 * - SmoothUI Contribution Graph & TUFFUI Delivery Heatmap (MIT License)
 * - Kanshō KPI Metric Card & affectUI Clean Card grammar (MIT License)
 */

import { h } from "./dom.js";
import {
  buildAnnualReviewPosterModel,
  formatAnnualTokens,
  formatDurationMs,
  formatExactInt,
  formatHourClock,
  formatHourRange,
  formatLocalDate,
  formatMonthDay,
  formatOptionalCost,
  formatWeekdayLong,
  formatWeekdayShort,
  hasMultiAgentCollaboration,
  seriesCssVar,
  type AnnualReviewPrivacyOptions,
} from "./annual-review-format.js";
import { renderAnnualReviewPosterPreview } from "./annual-review-poster.js";
import type { AnnualReviewSlideContext } from "./annual-review-slides.js";
import { chapterHeader } from "./annual-review-slides.js";
import { fill, percent } from "./usage/format.js";
import { createRendererSettingsIcon } from "../settings/icons.js";

/** Monday-first display order mapping into `hourlyByWeekday[weekday][hour]` (`0 = Sunday`). */
const MONDAY_FIRST_WEEKDAYS = [1, 2, 3, 4, 5, 6, 0] as const;

/** Chapter 3: Coding Circadian Clock — archetype + key stats + 7x24 Monday-first heatmap. */
export function renderRhythmSlide(ctx: AnnualReviewSlideContext): HTMLElement {
  const { document, data, messages, locale } = ctx;
  const rhythm = messages.rhythm;
  const r = data.rhythm;
  const archetype = rhythm.archetypes[r.archetype];

  const heroBanner = h(
    document,
    "div",
    { className: "console-annual-archetype" },
    h(
      document,
      "div",
      { className: "console-annual-archetype__icon" },
      createRendererSettingsIcon(r.archetype === "night_owl" ? "moon" : "clock", 22),
    ),
    h(
      document,
      "div",
      { className: "console-annual-archetype__copy" },
      h(document, "h3", { className: "console-annual-archetype__title" }, archetype.title),
      h(document, "p", { className: "console-annual-archetype__desc" }, archetype.summary),
    ),
    r.peakHour !== null || r.peakWeekday !== null
      ? h(
          document,
          "div",
          { className: "console-annual-archetype__tags" },
          r.peakHour !== null
            ? h(document, "span", { className: "console-annual-pill" }, formatHourRange(r.peakHour))
            : null,
          r.peakWeekday !== null
            ? h(
                document,
                "span",
                { className: "console-annual-pill" },
                formatWeekdayLong(r.peakWeekday, locale),
              )
            : null,
        )
      : null,
  );

  const streakRange = data.activity.longestStreakRange
    ? `${data.activity.longestStreakRange.start.slice(5)} – ${data.activity.longestStreakRange.end.slice(5)}`
    : undefined;
  const busiest = data.activity.busiestDay;

  const statItems = [
    {
      label: rhythm.peakHour,
      value: r.peakHour !== null ? formatHourClock(r.peakHour) : "—",
      sub: r.peakWeekday !== null ? formatWeekdayLong(r.peakWeekday, locale) : undefined,
    },
    {
      label: rhythm.lateNight,
      value: percent(r.lateNightShare),
      sub: fill(r.lateNightRequests > 0 ? rhythm.lateNightDetail : "{count}", {
        count: formatExactInt(r.lateNightRequests, locale),
        share: percent(r.lateNightShare),
      }),
    },
    {
      label: rhythm.longestStreak,
      value: fill(rhythm.streakDays, {
        days: formatExactInt(data.activity.longestStreakDays, locale),
      }),
      sub: streakRange,
    },
    {
      label: rhythm.busiestDay,
      value: busiest ? formatMonthDay(busiest.date, locale) : "—",
      sub: busiest
        ? fill(rhythm.busiestDayDetail, {
            tokens: formatAnnualTokens(busiest.totalTokens, locale),
            requests: formatExactInt(busiest.requests, locale),
          })
        : undefined,
    },
  ];

  // 7x24 heatmap (rows Monday..Sunday mapped via MONDAY_FIRST_WEEKDAYS into 0=Sun..6=Sat)
  let maxCell = 0;
  for (let w = 0; w < 7; w++) {
    const row = r.hourlyByWeekday[w];
    if (!row) continue;
    for (let hIdx = 0; hIdx < 24; hIdx++) {
      const val = row[hIdx] ?? 0;
      if (val > maxCell) maxCell = val;
    }
  }

  const readout = h(
    document,
    "span",
    { className: "console-annual-heatmap__readout" },
    rhythm.heatmapHoverHint,
  );

  const grid = h(document, "div", {
    className: "console-annual-heatmap__grid",
    role: "grid",
    "aria-label": rhythm.heatmapTitle,
  });

  grid.append(h(document, "span", { className: "console-annual-heatmap__corner" }));
  for (let hour = 0; hour < 24; hour++) {
    const isLateNight = hour < 5;
    grid.append(
      h(
        document,
        "span",
        {
          className: [
            "console-annual-heatmap__hour",
            isLateNight ? "is-late" : "",
            hour === 23 ? "is-last" : "",
          ]
            .filter(Boolean)
            .join(" "),
        },
        hour % 6 === 0 || hour === 23 ? String(hour).padStart(2, "0") : "",
      ),
    );
  }

  for (const weekday of MONDAY_FIRST_WEEKDAYS) {
    const dayShort = formatWeekdayShort(weekday, locale);
    const dayLong = formatWeekdayLong(weekday, locale);
    grid.append(h(document, "span", { className: "console-annual-heatmap__day" }, dayShort));
    const row = r.hourlyByWeekday[weekday] ?? [];
    for (let hour = 0; hour < 24; hour++) {
      const count = row[hour] ?? 0;
      const level = count > 0 && maxCell > 0 ? Math.min(5, Math.ceil((count / maxCell) * 5)) : 0;
      const isLate = hour < 5;
      const detail = fill(rhythm.heatmapCellDetail, {
        day: dayLong,
        hour: formatHourRange(hour),
        count: formatExactInt(count, locale),
      });
      const cell = h(document, "button", {
        type: "button",
        className: `console-annual-heatmap__cell is-level-${level}${isLate ? " is-late" : ""}`,
        "aria-label": detail,
        title: detail,
        "data-weekday": String(weekday),
        "data-hour": String(hour),
      });
      const announce = (): void => {
        readout.textContent = detail;
      };
      cell.addEventListener("pointerenter", announce);
      cell.addEventListener("focus", announce);
      cell.addEventListener("click", announce);
      grid.append(cell);
    }
  }

  const heatmapCard = h(
    document,
    "div",
    { className: "console-annual-card" },
    h(
      document,
      "div",
      { className: "console-annual-card__head-row" },
      h(document, "span", { className: "console-annual-card__head" }, rhythm.heatmapTitle),
      h(document, "span", { className: "console-annual-chip-mini" }, rhythm.lateNightZone),
    ),
    h(document, "div", { className: "console-annual-heatmap" }, grid),
    h(
      document,
      "div",
      { className: "console-annual-heatmap__foot" },
      readout,
      h(
        document,
        "div",
        { className: "console-annual-heatmap__legend", "aria-hidden": "true" },
        h(document, "span", {}, rhythm.heatmapLegendLess),
        ...[0, 1, 2, 3, 4, 5].map((lv) =>
          h(document, "i", { className: `console-annual-heatmap__swatch is-level-${lv}` }),
        ),
        h(document, "span", {}, rhythm.heatmapLegendMore),
      ),
    ),
  );

  return h(
    document,
    "section",
    { className: "console-annual-slide", "data-annual-slide": "3" },
    chapterHeader(document, rhythm.chapterTag, rhythm.title, rhythm.subtitle),
    heroBanner,
    h(
      document,
      "div",
      { className: "console-annual-stat-quad" },
      ...statItems.map((item) =>
        h(
          document,
          "div",
          { className: "console-annual-kpi" },
          h(document, "span", { className: "console-annual-kpi__label" }, item.label),
          h(document, "strong", { className: "console-annual-kpi__value is-compact" }, item.value),
          item.sub ? h(document, "span", { className: "console-annual-kpi__sub" }, item.sub) : null,
        ),
      ),
    ),
    heatmapCard,
  );
}

/** Chapter 4: Multi-Agent Collaboration & Workbench (CH Exclusive). */
export function renderCollabSlide(ctx: AnnualReviewSlideContext): HTMLElement {
  const { document, data, messages, locale, harnessName } = ctx;
  const collab = messages.collab;
  const c = data.collaboration;
  const hasMultiAgent = hasMultiAgentCollaboration(data);

  const header = chapterHeader(
    document,
    collab.chapterTag,
    hasMultiAgent ? collab.title : collab.workbenchOnlyTitle,
    hasMultiAgent ? collab.subtitle : collab.workbenchOnlySubtitle,
  );

  const statRow = hasMultiAgent
    ? [
        {
          label: collab.statDelegations,
          value: formatExactInt(c.delegatedSubsessions, locale),
          sub:
            c.subagentTokenShare !== null
              ? `${collab.statSubagentShare} ${percent(c.subagentTokenShare)}`
              : undefined,
        },
        {
          label: collab.statGroupRooms,
          value: formatExactInt(c.groupRooms, locale),
          sub: fill(collab.statGroupTurns, { count: formatExactInt(c.groupTurns, locale) }),
        },
        {
          label: collab.statExternalThreads,
          value: formatExactInt(c.externalThreads, locale),
          sub: fill(collab.statTotalTurns, { count: formatExactInt(c.totalTurns, locale) }),
        },
        {
          label: collab.gearTitle,
          value: `${c.installedExtensionsCount + c.customRolesCount}`,
          sub: [
            fill(collab.extensionsCount, { count: c.installedExtensionsCount }),
            fill(collab.customRolesCount, { count: c.customRolesCount }),
          ].join(" · "),
        },
      ]
    : [
        {
          label: collab.statExternalThreads,
          value: formatExactInt(c.externalThreads, locale),
          sub: fill(collab.statTotalTurns, { count: formatExactInt(c.totalTurns, locale) }),
        },
        {
          label: collab.projectsTitle,
          value: formatExactInt(c.topProjects.length, locale),
        },
        {
          label: collab.gearTitle,
          value: fill(collab.extensionsCount, { count: c.installedExtensionsCount }),
          sub: fill(collab.customRolesCount, { count: c.customRolesCount }),
        },
      ];

  const delegationCard =
    c.topDelegationPairs.length > 0
      ? h(
          document,
          "div",
          { className: "console-annual-card" },
          h(
            document,
            "div",
            { className: "console-annual-card__head" },
            collab.delegationFlowsTitle,
          ),
          h(
            document,
            "ul",
            { className: "console-annual-flows" },
            ...c.topDelegationPairs.map((pair, idx) => {
              const maxCount = Math.max(1, c.topDelegationPairs[0]?.count ?? 1);
              const bar = h(document, "span", { className: "console-annual-rowbar__fill" });
              bar.style.width = `${Math.max(6, (pair.count / maxCount) * 100)}%`;
              bar.style.background = seriesCssVar(idx);
              return h(
                document,
                "li",
                { className: "console-annual-flow-row" },
                h(
                  document,
                  "div",
                  { className: "console-annual-flow-row__top" },
                  h(
                    document,
                    "span",
                    { className: "console-annual-flow-row__pair" },
                    h(document, "strong", {}, harnessName(pair.fromHarness)),
                    createRendererSettingsIcon("chevron-right", 13),
                    h(document, "strong", {}, harnessName(pair.toHarness)),
                  ),
                  h(
                    document,
                    "span",
                    { className: "console-annual-flow-row__count" },
                    formatExactInt(pair.count, locale),
                  ),
                ),
                h(document, "div", { className: "console-annual-rowbar" }, bar),
              );
            }),
          ),
        )
      : null;

  const rolesCard =
    c.topRoles.length > 0
      ? h(
          document,
          "div",
          { className: "console-annual-card" },
          h(document, "div", { className: "console-annual-card__head" }, collab.rolesTitle),
          h(
            document,
            "div",
            { className: "console-annual-roles" },
            ...c.topRoles.map((role, idx) => {
              const badge = h(document, "span", { className: "console-annual-role__icon" });
              badge.style.setProperty("--role-accent", seriesCssVar(idx));
              badge.append(createRendererSettingsIcon("accounts", 15));
              return h(
                document,
                "div",
                { className: "console-annual-role" },
                badge,
                h(
                  document,
                  "div",
                  { className: "console-annual-role__copy" },
                  h(document, "strong", { className: "console-annual-role__name" }, role.name),
                  h(
                    document,
                    "span",
                    { className: "console-annual-role__meta" },
                    fill(collab.roleUses, { count: formatExactInt(role.count, locale) }),
                  ),
                ),
              );
            }),
          ),
        )
      : null;

  const projectsCard = h(
    document,
    "div",
    { className: "console-annual-card" },
    h(document, "div", { className: "console-annual-card__head" }, collab.projectsTitle),
    c.topProjects.length > 0
      ? h(
          document,
          "ul",
          { className: "console-annual-projects" },
          ...c.topProjects.slice(0, 5).map((proj, idx) => {
            const maxTok = Math.max(1, c.topProjects[0]?.totalTokens ?? 1);
            const bar = h(document, "span", { className: "console-annual-rowbar__fill" });
            bar.style.width = `${Math.max(4, (proj.totalTokens / maxTok) * 100)}%`;
            bar.style.background = seriesCssVar(idx);
            const projCost = formatOptionalCost(proj.costUsd);
            return h(
              document,
              "li",
              { className: "console-annual-project-row" },
              h(
                document,
                "div",
                { className: "console-annual-project-row__top" },
                h(
                  document,
                  "span",
                  { className: "console-annual-project-row__name", title: proj.name },
                  createRendererSettingsIcon("folder-open", 13),
                  h(document, "strong", {}, proj.name),
                ),
                h(
                  document,
                  "span",
                  { className: "console-annual-project-row__val" },
                  [formatAnnualTokens(proj.totalTokens, locale), projCost]
                    .filter(Boolean)
                    .join(" · "),
                ),
              ),
              h(
                document,
                "div",
                { className: "console-annual-project-row__foot" },
                h(document, "div", { className: "console-annual-rowbar" }, bar),
                h(
                  document,
                  "span",
                  { className: "console-annual-agent-row__meta" },
                  fill(collab.projectMeta, {
                    days: formatExactInt(proj.activeDays, locale),
                    sessions: formatExactInt(proj.sessions, locale),
                  }),
                ),
              ),
            );
          }),
        )
      : h(
          document,
          "p",
          { className: "console-annual-muted" },
          fill(collab.noProjects, { year: data.year }),
        ),
  );

  const marathon = c.longestSession;
  const marathonCard =
    marathon && marathon.turns > 0
      ? h(
          document,
          "div",
          { className: "console-annual-marathon" },
          h(
            document,
            "div",
            { className: "console-annual-marathon__head" },
            createRendererSettingsIcon("flame", 15),
            h(document, "span", {}, collab.marathonTitle),
            h(
              document,
              "span",
              { className: "console-annual-chip-mini" },
              harnessName(marathon.harness),
            ),
          ),
          h(
            document,
            "strong",
            { className: "console-annual-marathon__title", title: marathon.title ?? "" },
            marathon.title || collab.untitledSession,
          ),
          h(
            document,
            "div",
            { className: "console-annual-marathon__meta" },
            [
              fill(collab.marathonTurns, { turns: formatExactInt(marathon.turns, locale) }),
              formatDurationMs(marathon.durationMs, locale),
              marathon.date ? formatLocalDate(marathon.date, locale) : null,
            ]
              .filter(Boolean)
              .join(" · "),
          ),
        )
      : null;

  const rightColumn = h(
    document,
    "div",
    { className: "console-annual-collab-col" },
    projectsCard,
    marathonCard,
  );
  const leftColumn =
    delegationCard || rolesCard
      ? h(document, "div", { className: "console-annual-collab-col" }, delegationCard, rolesCard)
      : null;

  return h(
    document,
    "section",
    { className: "console-annual-slide", "data-annual-slide": "4" },
    header,
    h(
      document,
      "div",
      {
        className: hasMultiAgent ? "console-annual-stat-quad" : "console-annual-kpi-trio",
      },
      ...statRow.map((item) =>
        h(
          document,
          "div",
          { className: "console-annual-kpi" },
          h(document, "span", { className: "console-annual-kpi__label" }, item.label),
          h(document, "strong", { className: "console-annual-kpi__value is-compact" }, item.value),
          item.sub ? h(document, "span", { className: "console-annual-kpi__sub" }, item.sub) : null,
        ),
      ),
    ),
    leftColumn
      ? h(document, "div", { className: "console-annual-collab-grid" }, leftColumn, rightColumn)
      : rightColumn,
    !hasMultiAgent
      ? h(
          document,
          "footer",
          { className: "console-annual-footnote" },
          createRendererSettingsIcon("delegation", 14),
          h(document, "span", {}, collab.collabHint),
        )
      : null,
  );
}

/** Chapter 5: Commemorative Poster & Offline Privacy-Redacted Export. */
export function renderPosterSlide(ctx: AnnualReviewSlideContext): HTMLElement {
  const { document, data, messages, locale, scopeLabel, harnessName, posterState } = ctx;
  const poster = messages.poster;

  const model = buildAnnualReviewPosterModel({
    data,
    messages,
    locale,
    privacy: posterState.privacy,
    scopeLabel,
    harnessName,
  });

  const preview = renderAnnualReviewPosterPreview(document, model, posterState.theme);

  const themeSwitcher = h(
    document,
    "div",
    { className: "console-annual-control-block" },
    h(document, "span", { className: "console-annual-control-label" }, poster.themeLabel),
    h(
      document,
      "div",
      { className: "console-annual-theme-switch", role: "group", "aria-label": poster.themeLabel },
      ...(
        [
          { value: "dark", label: poster.themeDark, icon: "moon" },
          { value: "light", label: poster.themeLight, icon: "sun" },
        ] as const
      ).map((choice) => {
        const btn = h(
          document,
          "button",
          {
            type: "button",
            className: "console-annual-theme-btn",
            "aria-pressed": posterState.theme === choice.value ? "true" : "false",
            "data-poster-theme-btn": choice.value,
          },
          createRendererSettingsIcon(choice.icon, 14),
          h(document, "span", {}, choice.label),
        );
        btn.addEventListener("click", () => posterState.onThemeChange(choice.value));
        return btn;
      }),
    ),
  );

  const privacyToggles: readonly { key: keyof AnnualReviewPrivacyOptions; label: string }[] = [
    { key: "hideProjectNames", label: poster.hideProjects },
    { key: "hideCost", label: poster.hideCost },
    { key: "hideSessionTitles", label: poster.hideSessionTitles },
  ];

  const privacyCard = h(
    document,
    "div",
    { className: "console-annual-control-block" },
    h(
      document,
      "span",
      { className: "console-annual-control-label" },
      createRendererSettingsIcon("shield-check", 13),
      h(document, "span", {}, poster.privacyTitle),
    ),
    h(
      document,
      "div",
      { className: "console-annual-switches" },
      ...privacyToggles.map((item) => {
        const checked = posterState.privacy[item.key];
        const btn = h(
          document,
          "button",
          {
            type: "button",
            role: "switch",
            "aria-checked": checked ? "true" : "false",
            className: "console-annual-switch-row",
            "data-annual-privacy": item.key,
          },
          h(document, "span", { className: "console-annual-switch-row__label" }, item.label),
          h(
            document,
            "span",
            { className: "console-annual-switch", "aria-hidden": "true" },
            h(document, "span", { className: "console-annual-switch__thumb" }),
          ),
        );
        btn.addEventListener("click", () => posterState.onPrivacyChange(item.key, !checked));
        return btn;
      }),
    ),
  );

  const saveBtn = h(
    document,
    "button",
    {
      type: "button",
      className: "console-annual-export-btn is-primary",
      "data-annual-save-png": "true",
    },
    createRendererSettingsIcon("download", 15),
    h(document, "span", {}, poster.savePng),
  );
  saveBtn.addEventListener("click", () => posterState.onSavePng(saveBtn));

  let copyBtn: HTMLButtonElement | null = null;
  if (posterState.canCopyImage) {
    copyBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "console-annual-export-btn",
        "data-annual-copy-png": "true",
      },
      createRendererSettingsIcon("copy", 15),
      h(document, "span", {}, poster.copyImage),
    );
    copyBtn.addEventListener("click", () => posterState.onCopyPng(copyBtn!));
  }

  const dock = h(
    document,
    "aside",
    { className: "console-annual-poster-dock" },
    themeSwitcher,
    privacyCard,
    h(document, "div", { className: "console-annual-export-actions" }, saveBtn, copyBtn),
  );

  return h(
    document,
    "section",
    { className: "console-annual-slide", "data-annual-slide": "5" },
    chapterHeader(document, poster.chapterTag, poster.title, poster.subtitle),
    h(
      document,
      "div",
      { className: "console-annual-poster-layout" },
      h(document, "div", { className: "console-annual-poster-stage" }, preview),
      dock,
    ),
  );
}
