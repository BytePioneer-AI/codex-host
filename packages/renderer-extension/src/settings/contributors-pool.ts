import { renderPoolAvatarNode } from "./contributors-avatar-loader.js";
import {
  CODEXHOST_EVOLUTION_MILESTONES,
  type ContributorEntry,
  type ContributorReleaseTag,
  type ContributorsDataset,
  type ContributorTier,
  type EvolutionMilestoneId,
} from "./contributors-data.js";
import {
  ContributorsPoolEngine,
  getInitials,
  getMorandiColor,
  type PhysicsBody,
  type PoolThemeMode,
} from "./contributors-pool-engine.js";

const SVG_NS = "http://www.w3.org/2000/svg";

export interface EvolutionMilestoneCopy {
  readonly label: string;
  readonly summary: string;
}

export interface ContributorsPoolCopy {
  readonly title: string;
  readonly contributorsUnit: string;
  readonly prsUnit: string;
  readonly commitsUnit: string;
  readonly releasesUnit: string;
  readonly searchPlaceholder: string;
  readonly searchAriaLabel: string;
  readonly searchClearAriaLabel: string;
  readonly zeroGLabel: string;
  readonly shakeLabel: string;
  readonly replayLabel: string;
  readonly playPauseAriaLabel: string;
  readonly timelineAriaLabel: string;
  readonly desktopHint: string;
  readonly touchHint: string;
  readonly mergedPrLabel: string;
  readonly commitsLabel: string;
  readonly firstJoinedLabel: string;
  readonly cohortPeers: (count: number) => string;
  readonly cohortSolo: string;
  readonly desktopCardHint: string;
  readonly githubProfileButton: string;
  readonly closeCardAriaLabel: string;
  readonly watermarkSubtitle: (contributors: number, prs: number) => string;
  readonly tierLabels: Readonly<Record<ContributorTier, string>>;
  readonly legendShown: string;
  readonly legendUnshown: string;
  readonly legendReleaseNode: string;
  readonly tooltipReleases: (count: number) => string;
  readonly tooltipActivity: (count: number) => string;
  readonly tooltipNewContributors: (count: number) => string;
  readonly tooltipInitPhase: string;
  readonly milestones: Readonly<Record<EvolutionMilestoneId, EvolutionMilestoneCopy>>;
}

interface TimelineBarBucket {
  readonly barIdx: number;
  readonly isPrelude: boolean;
  readonly startTagIdx: number;
  readonly endTagIdx: number;
  readonly startTagName: string;
  readonly endTagName: string;
  readonly date: string;
  readonly releaseCount: number;
  readonly activity: number;
  readonly newContributors: number;
  readonly heightPct: number;
  readonly hasReleaseDot: boolean;
  milestoneId: EvolutionMilestoneId | null;
}

interface ResolvedMilestone {
  readonly id: EvolutionMilestoneId;
  readonly barIdx: number;
  readonly tagIdx: number;
  readonly displayTag: string;
  readonly date: string;
  readonly pct: number;
  readonly mobileVisible: boolean;
  readonly showBottomLabel: boolean;
}

const PRELUDE_WEIGHTS = [0.36, 0.48, 0.42, 0.58, 0.5, 0.64, 0.56, 0.7, 0.6, 0.66] as const;

function interpolatePreludeDate(index: number, total: number, publicDate: string): string {
  const startMs = Date.parse("2026-07-26T00:00:00Z");
  const endMs = Date.parse(`${publicDate || "2026-08-09"}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return "2026-07-26";
  }
  const ratio = total <= 1 ? 0 : index / total;
  const d = new Date(startMs + (endMs - startMs) * ratio);
  return d.toISOString().slice(0, 10);
}

function buildEvolutionTimeline(dataset: ContributorsDataset): {
  bars: TimelineBarBucket[];
  milestones: ResolvedMilestone[];
} {
  const tags = dataset.tags;
  const nTags = tags.length;
  if (nTags === 0) {
    return { bars: [], milestones: [] };
  }

  const usePrelude = nTags >= 10 && tags[0]!.name === "v0.1.0";
  const preludeCount = usePrelude ? PRELUDE_WEIGHTS.length : 0;
  const releaseBarCount = Math.min(nTags, usePrelude ? 42 : Math.max(1, Math.min(52, nTags)));

  const rawBuckets: Array<{
    isPrelude: boolean;
    startTagIdx: number;
    endTagIdx: number;
    startTagName: string;
    endTagName: string;
    date: string;
    releaseCount: number;
    activity: number;
    newContributors: number;
    hasReleaseDot: boolean;
    fixedRatio?: number;
  }> = [];

  if (usePrelude) {
    const publicDate = tags[0]!.date || "2026-08-09";
    for (let i = 0; i < preludeCount; i++) {
      rawBuckets.push({
        isPrelude: true,
        startTagIdx: 0,
        endTagIdx: 0,
        startTagName: i === 0 ? "init" : `pre-v0.1`,
        endTagName: i === 0 ? "init" : `pre-v0.1`,
        date: interpolatePreludeDate(i, preludeCount, publicDate),
        releaseCount: 0,
        activity: Math.round(6 + PRELUDE_WEIGHTS[i]! * 18),
        newContributors: i === 0 ? 1 : 0,
        hasReleaseDot: i === 0,
        fixedRatio: PRELUDE_WEIGHTS[i]!,
      });
    }
  }

  for (let b = 0; b < releaseBarCount; b++) {
    const startIdx = Math.floor((b * nTags) / releaseBarCount);
    const nextStart = Math.floor(((b + 1) * nTags) / releaseBarCount);
    const endIdx = Math.max(startIdx, Math.min(nTags - 1, nextStart - 1));
    const slice: ContributorReleaseTag[] = [];
    let activity = 0;
    let newContribs = 0;
    for (let t = startIdx; t <= endIdx; t++) {
      const item = tags[t]!;
      slice.push(item);
      activity += item.weight;
      newContribs += item.newContributors;
    }
    const first = slice[0]!;
    const last = slice[slice.length - 1]!;
    rawBuckets.push({
      isPrelude: false,
      startTagIdx: startIdx,
      endTagIdx: endIdx,
      startTagName: first.name,
      endTagName: last.name,
      date: last.date || first.date || "",
      releaseCount: slice.length,
      activity: Math.max(1, activity),
      newContributors: newContribs,
      hasReleaseDot: true,
    });
  }

  // Smooth sqrt height normalization so active bursts stand out without crushing quieter phases
  const releaseScores = rawBuckets
    .filter((b) => !b.isPrelude)
    .map((b) => Math.sqrt(b.activity + b.newContributors * 10));
  const maxScore = Math.max(1, ...releaseScores);
  const minScore = Math.min(...releaseScores);
  const span = Math.max(0.001, maxScore - minScore);

  const bars: TimelineBarBucket[] = rawBuckets.map((raw, idx) => {
    let heightPct: number;
    if (raw.fixedRatio !== undefined) {
      heightPct = Math.round(24 + raw.fixedRatio * 56);
    } else {
      const score = Math.sqrt(raw.activity + raw.newContributors * 10);
      const norm = (score - minScore) / span;
      heightPct = Math.round(24 + norm * 76);
    }
    return {
      barIdx: idx,
      isPrelude: raw.isPrelude,
      startTagIdx: raw.startTagIdx,
      endTagIdx: raw.endTagIdx,
      startTagName: raw.startTagName,
      endTagName: raw.endTagName,
      date: raw.date,
      releaseCount: raw.releaseCount,
      activity: raw.activity,
      newContributors: raw.newContributors,
      heightPct,
      hasReleaseDot: raw.hasReleaseDot,
      milestoneId: null,
    };
  });

  // Resolve real CodexHost history milestones onto bar indices
  const totalBars = Math.max(1, bars.length - 1);
  const resolved: ResolvedMilestone[] = [];
  const usedBars = new Set<number>();

  for (const spec of CODEXHOST_EVOLUTION_MILESTONES) {
    let barIdx = -1;
    let tagIdx = 0;
    let displayTag = spec.displayTag;
    let date = spec.date;

    if (spec.tagName === null) {
      if (!usePrelude) continue;
      barIdx = 0;
      tagIdx = 0;
    } else if (spec.tagName === "__latest__") {
      barIdx = bars.length - 1;
      tagIdx = nTags - 1;
      displayTag = tags[nTags - 1]!.name;
      date = tags[nTags - 1]!.date || "";
    } else {
      const foundTagIdx = tags.findIndex((t) => t.name === spec.tagName);
      if (foundTagIdx < 0) continue;
      tagIdx = foundTagIdx;
      date = tags[foundTagIdx]!.date || spec.date;
      const foundBar = bars.find(
        (b) => !b.isPrelude && foundTagIdx >= b.startTagIdx && foundTagIdx <= b.endTagIdx,
      );
      if (!foundBar) continue;
      barIdx = foundBar.barIdx;
    }

    if (barIdx < 0 || usedBars.has(barIdx)) continue;
    usedBars.add(barIdx);
    bars[barIdx]!.milestoneId = spec.id;
    resolved.push({
      id: spec.id,
      barIdx,
      tagIdx,
      displayTag,
      date,
      pct: (barIdx / totalBars) * 100,
      mobileVisible: Boolean(spec.mobileVisible),
      showBottomLabel: true,
    });
  }

  // Prevent bottom label crowding when two milestones are closer than 15% apart
  const finalMilestones: ResolvedMilestone[] = [];
  let lastShownPct = -100;
  for (let i = 0; i < resolved.length; i++) {
    const item = resolved[i]!;
    const isEdge = i === 0 || i === resolved.length - 1;
    const nextItem = resolved[i + 1];
    const minGap = i === 1 ? 16.5 : 14;
    const tooClosePrev = !isEdge && item.pct - lastShownPct < minGap;
    const tooCloseLast =
      !isEdge &&
      nextItem !== undefined &&
      resolved.length - 1 === i + 1 &&
      nextItem.pct - item.pct < 15;
    const showBottomLabel = isEdge || (!tooClosePrev && !tooCloseLast);
    if (showBottomLabel) {
      lastShownPct = item.pct;
    }
    finalMilestones.push({ ...item, showBottomLabel });
  }

  return { bars, milestones: finalMilestones };
}

export interface ContributorsPoolController {
  updateDataset(next: ContributorsDataset): void;
  destroy(): void;
}

function createSvg(
  doc: Document,
  viewBox: string,
  paths: ReadonlyArray<{ tag: "path" | "circle"; attrs: Record<string, string> }>,
  filled = false,
): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("aria-hidden", "true");
  if (filled) {
    svg.setAttribute("fill", "currentColor");
  } else {
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.8");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
  }
  for (const item of paths) {
    const el = doc.createElementNS(SVG_NS, item.tag);
    for (const [k, v] of Object.entries(item.attrs)) {
      el.setAttribute(k, v);
    }
    svg.append(el);
  }
  return svg;
}

function detectHostTheme(doc: Document, hostEl: HTMLElement): PoolThemeMode {
  const win = doc.defaultView;
  if (win && typeof win.getComputedStyle === "function") {
    try {
      const cs = win.getComputedStyle(hostEl);
      if (cs.colorScheme === "dark") return "dark";
      if (cs.colorScheme === "light") return "light";
    } catch {
      // Ignore computed style failure in synthetic test DOMs.
    }
  }
  const body = doc.body;
  if (body?.hasAttribute?.("data-ds-dark-theme")) return "dark";
  const docEl = doc.documentElement;
  const explicit =
    docEl?.getAttribute?.("data-theme") ??
    body?.getAttribute?.("data-theme") ??
    hostEl.getAttribute?.("data-theme");
  if (explicit === "dark") return "dark";
  if (explicit === "light") return "light";
  if (docEl?.classList?.contains("dark") || body?.classList?.contains("dark")) return "dark";

  if (win && typeof win.matchMedia === "function") {
    try {
      return win.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    } catch {
      return "dark";
    }
  }
  return "dark";
}

function tierColorCssVar(tier: ContributorTier): string {
  switch (tier) {
    case "core":
      return "var(--cp-tier-core)";
    case "active":
      return "var(--cp-tier-active)";
    case "regular":
      return "var(--cp-tier-regular)";
    default:
      return "var(--cp-tier-community)";
  }
}

export function mountContributorsPool(
  container: HTMLElement,
  initialDataset: ContributorsDataset,
  copy: ContributorsPoolCopy,
  signal: AbortSignal,
): ContributorsPoolController {
  const doc = container.ownerDocument;
  const win = doc.defaultView;

  const shell = doc.createElement("div");
  shell.className = "about-shell";

  const panel = doc.createElement("section");
  panel.className = "about-panel cp-panel";
  panel.setAttribute("aria-label", copy.title);

  // Header bar: Title + inline metrics + compact controls
  const header = doc.createElement("header");
  header.className = "cp-header";

  const headerLeft = doc.createElement("div");
  headerLeft.className = "cp-header-left";
  const titleEl = doc.createElement("h2");
  titleEl.className = "cp-title";
  titleEl.textContent = copy.title;

  const metrics = doc.createElement("div");
  metrics.className = "cp-metrics";

  const statContributors = doc.createElement("strong");
  statContributors.textContent = initialDataset.stats.contributors.toLocaleString();
  const statPrs = doc.createElement("strong");
  statPrs.textContent = initialDataset.stats.prs.toLocaleString();
  const statCommits = doc.createElement("strong");
  statCommits.textContent = initialDataset.stats.commits.toLocaleString();
  const statReleases = doc.createElement("strong");
  statReleases.textContent = initialDataset.stats.releases.toLocaleString();

  const makeMetricItem = (strong: HTMLElement, unit: string): HTMLSpanElement => {
    const span = doc.createElement("span");
    span.append(strong, ` ${unit}`);
    return span;
  };
  const makeSep = (): HTMLSpanElement => {
    const sep = doc.createElement("span");
    sep.className = "cp-metric-sep";
    sep.setAttribute("aria-hidden", "true");
    sep.textContent = "·";
    return sep;
  };

  metrics.append(
    makeMetricItem(statContributors, copy.contributorsUnit),
    makeSep(),
    makeMetricItem(statPrs, copy.prsUnit),
    makeSep(),
    makeMetricItem(statCommits, copy.commitsUnit),
    makeSep(),
    makeMetricItem(statReleases, copy.releasesUnit),
  );
  headerLeft.append(titleEl, metrics);

  const toolbar = doc.createElement("div");
  toolbar.className = "cp-toolbar";

  // Compact search box
  const searchBox = doc.createElement("div");
  searchBox.className = "cp-search";
  const searchIcon = createSvg(doc, "0 0 24 24", [
    { tag: "circle", attrs: { cx: "11", cy: "11", r: "7" } },
    { tag: "path", attrs: { d: "m20 20-3.5-3.5" } },
  ]);
  const searchInput = doc.createElement("input");
  searchInput.type = "text";
  searchInput.className = "cp-search-input";
  searchInput.placeholder = copy.searchPlaceholder;
  searchInput.autocomplete = "off";
  searchInput.spellcheck = false;
  searchInput.setAttribute("aria-label", copy.searchAriaLabel);

  const searchBadge = doc.createElement("span");
  searchBadge.className = "cp-search-badge";

  const searchClear = doc.createElement("button");
  searchClear.type = "button";
  searchClear.className = "cp-search-clear";
  searchClear.setAttribute("aria-label", copy.searchClearAriaLabel);
  searchClear.append(
    createSvg(doc, "0 0 24 24", [{ tag: "path", attrs: { d: "M18 6 6 18M6 6l12 12" } }]),
  );
  searchBox.append(searchIcon, searchInput, searchBadge, searchClear);

  const zeroGBtn = doc.createElement("button");
  zeroGBtn.type = "button";
  zeroGBtn.className = "cp-btn";
  zeroGBtn.setAttribute("aria-pressed", "false");
  zeroGBtn.append(
    createSvg(doc, "0 0 24 24", [
      { tag: "circle", attrs: { cx: "12", cy: "12", r: "7" } },
      { tag: "path", attrs: { d: "M4.5 9.5c4.5-2.5 10.5-2.5 15 0" } },
      { tag: "path", attrs: { d: "M4.5 14.5c4.5 2.5 10.5 2.5 15 0" } },
    ]),
    (() => {
      const s = doc.createElement("span");
      s.textContent = copy.zeroGLabel;
      return s;
    })(),
  );

  const shakeBtn = doc.createElement("button");
  shakeBtn.type = "button";
  shakeBtn.className = "cp-btn";
  shakeBtn.append(
    createSvg(doc, "0 0 24 24", [
      {
        tag: "path",
        attrs: { d: "M4 12h2M18 12h2M7.5 7.5 9 9M15 15l1.5 1.5M16.5 7.5 15 9M9 15l-1.5 1.5" },
      },
      { tag: "circle", attrs: { cx: "12", cy: "12", r: "2.5" } },
    ]),
    (() => {
      const s = doc.createElement("span");
      s.textContent = copy.shakeLabel;
      return s;
    })(),
  );

  const replayBtn = doc.createElement("button");
  replayBtn.type = "button";
  replayBtn.className = "cp-btn";
  replayBtn.append(
    createSvg(doc, "0 0 24 24", [
      { tag: "path", attrs: { d: "M3 12a9 9 0 1 0 3-6.7L3 8" } },
      { tag: "path", attrs: { d: "M3 3v5h5" } },
    ]),
    (() => {
      const s = doc.createElement("span");
      s.textContent = copy.replayLabel;
      return s;
    })(),
  );

  toolbar.append(searchBox, zeroGBtn, shakeBtn, replayBtn);
  header.append(headerLeft, toolbar);

  // Physics pool stage
  const inset = doc.createElement("div");
  inset.className = "cp-inset";

  const canvas = doc.createElement("canvas");
  canvas.className = "cp-canvas";
  inset.append(canvas);

  const isCoarsePointer = Boolean(win?.matchMedia?.("(pointer: coarse)")?.matches);
  const whisperHint = doc.createElement("div");
  whisperHint.className = "cp-hint";
  whisperHint.textContent = isCoarsePointer ? copy.touchHint : copy.desktopHint;
  inset.append(whisperHint);

  // Floating version spotlight pill synced with timeline hover/scrub
  const verSpotlight = doc.createElement("div");
  verSpotlight.className = "cp-ver-spotlight";
  verSpotlight.setAttribute("aria-hidden", "true");
  const verSpotlightTag = doc.createElement("span");
  verSpotlightTag.className = "cp-ver-spotlight-tag";
  const verSpotlightList = doc.createElement("div");
  verSpotlightList.className = "cp-ver-spotlight-list";
  verSpotlight.append(verSpotlightTag, verSpotlightList);
  inset.append(verSpotlight);

  // Floating hover/selection card
  const hoverCard = doc.createElement("div");
  hoverCard.className = "cp-card";
  hoverCard.setAttribute("role", "dialog");
  hoverCard.setAttribute("aria-hidden", "true");

  const hcHead = doc.createElement("div");
  hcHead.className = "cp-card-head";
  const hcAvatarWrap = doc.createElement("div");
  hcAvatarWrap.className = "cp-card-avatar";
  const hcIdentity = doc.createElement("div");
  hcIdentity.className = "cp-card-identity";
  const hcLoginRow = doc.createElement("div");
  hcLoginRow.className = "cp-card-login-row";
  const hcLogin = doc.createElement("div");
  hcLogin.className = "cp-card-login";
  const hcCloseBtn = doc.createElement("button");
  hcCloseBtn.type = "button";
  hcCloseBtn.className = "cp-card-close";
  hcCloseBtn.setAttribute("aria-label", copy.closeCardAriaLabel);
  hcCloseBtn.append(
    createSvg(doc, "0 0 24 24", [{ tag: "path", attrs: { d: "M18 6 6 18M6 6l12 12" } }]),
  );
  hcLoginRow.append(hcLogin, hcCloseBtn);

  const hcTierRow = doc.createElement("div");
  hcTierRow.className = "cp-card-tier-row";
  const hcTierDot = doc.createElement("span");
  hcTierDot.className = "cp-card-tier-dot";
  const hcTierText = doc.createElement("span");
  hcTierText.className = "cp-card-tier-text";
  hcTierRow.append(hcTierDot, hcTierText);
  hcIdentity.append(hcLoginRow, hcTierRow);
  hcHead.append(hcAvatarWrap, hcIdentity);

  const hcStats = doc.createElement("div");
  hcStats.className = "cp-card-stats";
  const hcPrPill = doc.createElement("div");
  hcPrPill.className = "cp-card-stat pr";
  const hcPrVal = doc.createElement("strong");
  const hcPrLabel = doc.createElement("span");
  hcPrLabel.textContent = copy.mergedPrLabel;
  hcPrPill.append(
    createSvg(
      doc,
      "0 0 16 16",
      [
        {
          tag: "path",
          attrs: {
            d: "M5.45 5.154A4.25 4.25 0 0 0 9.25 7.5h1.378a2.251 2.251 0 1 1 0 1.5H9.25A5.734 5.734 0 0 1 5 7.123v3.505a2.25 2.25 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.95-.218ZM4.25 13.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm8.5-4.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM5 3.25a.75.75 0 1 0-1.5 0 .75.75 0 0 0 1.5 0Z",
          },
        },
      ],
      true,
    ),
    hcPrVal,
    hcPrLabel,
  );

  const hcCommitPill = doc.createElement("div");
  hcCommitPill.className = "cp-card-stat";
  const hcCommitVal = doc.createElement("strong");
  const hcCommitLabel = doc.createElement("span");
  hcCommitLabel.textContent = copy.commitsLabel;
  hcCommitPill.append(
    createSvg(
      doc,
      "0 0 16 16",
      [
        {
          tag: "path",
          attrs: {
            d: "M11.93 8.5a4.002 4.002 0 0 1-7.86 0H.75a.75.75 0 0 1 0-1.5h3.32a4.002 4.002 0 0 1 7.86 0h3.32a.75.75 0 0 1 0 1.5Zm-1.43-.75a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Z",
          },
        },
      ],
      true,
    ),
    hcCommitVal,
    hcCommitLabel,
  );
  hcStats.append(hcPrPill, hcCommitPill);

  const hcMeta = doc.createElement("div");
  hcMeta.className = "cp-card-meta";
  const hcFirstWrap = doc.createElement("span");
  const hcFirstTag = doc.createElement("code");
  hcFirstWrap.append(`${copy.firstJoinedLabel} `, hcFirstTag);
  const hcFirstDate = doc.createElement("span");
  hcMeta.append(hcFirstWrap, hcFirstDate);

  const hcCohort = doc.createElement("div");
  hcCohort.className = "cp-card-cohort";
  const hcCohortLeft = doc.createElement("span");
  hcCohortLeft.className = "cp-card-cohort-pill";
  const hcCohortDot = doc.createElement("span");
  hcCohortDot.className = "cp-card-cohort-dot";
  const hcCohortText = doc.createElement("span");
  hcCohortLeft.append(hcCohortDot, hcCohortText);
  const hcCohortWindow = doc.createElement("span");
  hcCohortWindow.className = "cp-card-cohort-win";
  hcCohort.append(hcCohortLeft, hcCohortWindow);

  const hcFootDesktop = doc.createElement("div");
  hcFootDesktop.className = "cp-card-foot-desktop";
  const hcFootText = doc.createElement("span");
  hcFootText.textContent = copy.desktopCardHint;
  const hcFootArrow = doc.createElement("span");
  hcFootArrow.setAttribute("aria-hidden", "true");
  hcFootArrow.textContent = "↗";
  hcFootDesktop.append(hcFootText, hcFootArrow);

  const hcActions = doc.createElement("div");
  hcActions.className = "cp-card-actions";
  const hcGithubLink = doc.createElement("a");
  hcGithubLink.className = "cp-card-github";
  hcGithubLink.target = "_blank";
  hcGithubLink.rel = "noopener noreferrer";
  const hcGithubLabel = doc.createElement("span");
  hcGithubLabel.textContent = copy.githubProfileButton;
  const hcGithubArrow = doc.createElement("span");
  hcGithubArrow.setAttribute("aria-hidden", "true");
  hcGithubArrow.textContent = "↗";
  hcGithubLink.append(hcGithubLabel, hcGithubArrow);
  hcActions.append(hcGithubLink);

  hoverCard.append(hcHead, hcStats, hcMeta, hcCohort, hcFootDesktop, hcActions);
  inset.append(hoverCard);

  // Evolution Histogram Timeline Footer
  const timeline = doc.createElement("footer");
  timeline.className = "cp-evo";

  const evoTop = doc.createElement("div");
  evoTop.className = "cp-evo-top";

  const evoLeft = doc.createElement("div");
  evoLeft.className = "cp-evo-left";

  const tlPlayBtn = doc.createElement("button");
  tlPlayBtn.type = "button";
  tlPlayBtn.className = "cp-play-btn";
  tlPlayBtn.setAttribute("aria-label", copy.playPauseAriaLabel);
  const tlIconPlay = createSvg(
    doc,
    "0 0 24 24",
    [{ tag: "path", attrs: { d: "M7 5.5v13l11-6.5-11-6.5Z" } }],
    true,
  );
  const tlIconPause = createSvg(
    doc,
    "0 0 24 24",
    [{ tag: "path", attrs: { d: "M7 5h3.5v14H7V5Zm6.5 0H17v14h-3.5V5Z" } }],
    true,
  );
  tlIconPlay.style.display = "none";
  tlPlayBtn.append(tlIconPlay, tlIconPause);

  const tlCurrentTag = doc.createElement("span");
  tlCurrentTag.className = "cp-evo-ver";
  tlCurrentTag.textContent = initialDataset.stats.latestTag;

  const tlCurrentDate = doc.createElement("span");
  tlCurrentDate.className = "cp-evo-date";
  tlCurrentDate.textContent = initialDataset.tags[initialDataset.tags.length - 1]?.date ?? "";

  const tlStagePill = doc.createElement("span");
  tlStagePill.className = "cp-evo-stage";
  tlStagePill.textContent = copy.milestones.now.label;

  const tlCountRatio = doc.createElement("span");
  tlCountRatio.className = "cp-evo-ratio";
  tlCountRatio.textContent = `${initialDataset.stats.contributors} / ${initialDataset.stats.contributors}`;

  evoLeft.append(tlPlayBtn, tlCurrentTag, tlCurrentDate, tlStagePill, tlCountRatio);

  const evoLegend = doc.createElement("div");
  evoLegend.className = "cp-evo-legend";
  const makeLegendItem = (kind: string, text: string): HTMLSpanElement => {
    const item = doc.createElement("span");
    item.className = "cp-evo-legend-item";
    const swatch = doc.createElement("span");
    swatch.className = `cp-evo-swatch ${kind}`;
    swatch.setAttribute("aria-hidden", "true");
    const label = doc.createElement("span");
    label.textContent = text;
    item.append(swatch, label);
    return item;
  };
  evoLegend.append(
    makeLegendItem("shown", copy.legendShown),
    makeLegendItem("unshown", copy.legendUnshown),
    makeLegendItem("node", copy.legendReleaseNode),
  );
  evoTop.append(evoLeft, evoLegend);

  // Scrubber stage: floating tooltip + bars + playhead + release dot rail
  const evoTrackArea = doc.createElement("div");
  evoTrackArea.className = "cp-evo-track-area";
  evoTrackArea.setAttribute("role", "slider");
  evoTrackArea.setAttribute("tabindex", "0");
  evoTrackArea.setAttribute("aria-label", copy.timelineAriaLabel);
  evoTrackArea.setAttribute("aria-valuemin", "0");
  evoTrackArea.setAttribute("aria-valuemax", String(Math.max(0, initialDataset.tags.length - 1)));
  evoTrackArea.setAttribute("aria-valuenow", String(Math.max(0, initialDataset.tags.length - 1)));

  const evoTooltip = doc.createElement("div");
  evoTooltip.className = "cp-evo-tooltip";
  evoTooltip.setAttribute("aria-hidden", "true");
  const evoTipRange = doc.createElement("span");
  evoTipRange.className = "cp-evo-tip-range";
  const evoTipMeta = doc.createElement("span");
  evoTipMeta.className = "cp-evo-tip-meta";
  evoTooltip.append(evoTipRange, evoTipMeta);

  const evoBarsWrap = doc.createElement("div");
  evoBarsWrap.className = "cp-evo-bars";

  const evoPlayhead = doc.createElement("div");
  evoPlayhead.className = "cp-evo-playhead";
  evoPlayhead.setAttribute("aria-hidden", "true");

  const evoRail = doc.createElement("div");
  evoRail.className = "cp-evo-rail";
  const evoRailProgress = doc.createElement("div");
  evoRailProgress.className = "cp-evo-rail-progress";
  const evoDotsWrap = doc.createElement("div");
  evoDotsWrap.className = "cp-evo-dots";
  evoRail.append(evoRailProgress, evoDotsWrap);

  evoTrackArea.append(evoTooltip, evoBarsWrap, evoPlayhead, evoRail);

  const tlMilestones = doc.createElement("div");
  tlMilestones.className = "cp-evo-milestones";

  timeline.append(evoTop, evoTrackArea, tlMilestones);
  panel.append(header, inset, timeline);
  shell.append(panel);
  container.append(shell);

  // Safely short-circuit in non-Canvas test environments (e.g. FakeDocument in pages.test.ts)
  const ctx =
    typeof canvas.getContext === "function" ? canvas.getContext("2d", { alpha: true }) : null;
  if (!ctx || !win) {
    return {
      updateDataset(next) {
        statContributors.textContent = next.stats.contributors.toLocaleString();
        statPrs.textContent = next.stats.prs.toLocaleString();
        statCommits.textContent = next.stats.commits.toLocaleString();
        statReleases.textContent = next.stats.releases.toLocaleString();
        tlCurrentTag.textContent = next.stats.latestTag;
        tlCountRatio.textContent = `${next.stats.contributors} / ${next.stats.contributors}`;
      },
      destroy() {},
    };
  }

  let hasInteracted = false;
  let hintFadeTimer: ReturnType<typeof setTimeout> | null = null;
  let lastCardKey: string | null = null;
  let lastCardPeerCount = -1;
  let destroyed = false;
  let isInViewport = true;
  let hasStartedInitialReplay = false;
  let rafId = 0;
  let lastFrameTime = performance.now();

  let evoBars: TimelineBarBucket[] = [];
  let evoBarEls: HTMLDivElement[] = [];
  let evoDotEls: HTMLSpanElement[] = [];
  let resolvedMilestones: ResolvedMilestone[] = [];
  let milestoneLabelEls: Array<{ milestone: ResolvedMilestone; el: HTMLButtonElement }> = [];
  let currentBarIdx = 0;
  let hoveredBarIdx = -1;
  let isScrubbingTimeline = false;

  const markInteracted = (): void => {
    if (hasInteracted) return;
    hasInteracted = true;
    hintFadeTimer = setTimeout(() => {
      whisperHint.classList.add("faded");
    }, 3500);
  };

  const syncPlayPauseIcon = (replaying: boolean): void => {
    tlIconPlay.style.display = replaying ? "none" : "block";
    tlIconPause.style.display = replaying ? "block" : "none";
  };

  const resolveStageForBar = (barIdx: number): EvolutionMilestoneId => {
    let stage: EvolutionMilestoneId = resolvedMilestones[0]?.id ?? "now";
    for (const m of resolvedMilestones) {
      if (barIdx >= m.barIdx) {
        stage = m.id;
      }
    }
    return stage;
  };

  const renderBarVisualState = (barIdx: number): void => {
    const total = Math.max(1, evoBars.length - 1);
    const clamped = Math.max(0, Math.min(total, barIdx));
    currentBarIdx = clamped;
    const pct = evoBars.length <= 1 ? 100 : (clamped / total) * 100;

    evoPlayhead.style.left = `${pct.toFixed(3)}%`;
    evoRailProgress.style.width = `${pct.toFixed(3)}%`;

    for (let i = 0; i < evoBarEls.length; i++) {
      const el = evoBarEls[i]!;
      el.classList.toggle("is-shown", i <= clamped);
      el.classList.toggle("is-current", i === clamped);
      el.classList.toggle("is-hovered", i === hoveredBarIdx);
    }
    for (let i = 0; i < evoDotEls.length; i++) {
      const dot = evoDotEls[i]!;
      dot.classList.toggle("is-shown", i <= clamped);
      dot.classList.toggle("is-current", i === clamped);
    }
    for (const item of milestoneLabelEls) {
      item.el.classList.toggle("is-reached", clamped >= item.milestone.barIdx);
      item.el.classList.toggle("is-active", clamped === item.milestone.barIdx);
    }

    const activeBar = evoBars[clamped];
    if (activeBar) {
      if (activeBar.isPrelude) {
        tlCurrentTag.textContent = clamped === 0 ? "init" : "pre-v0.1";
        tlCurrentDate.textContent = activeBar.date;
      } else {
        const tag = engine.dataset.tags[activeBar.endTagIdx];
        tlCurrentTag.textContent = tag?.name ?? activeBar.endTagName;
        tlCurrentDate.textContent = tag?.date ?? activeBar.date;
      }
      const stageId = resolveStageForBar(clamped);
      tlStagePill.textContent = copy.milestones[stageId].label;
      tlStagePill.dataset.stage = stageId;
    }
  };

  let lastSpotlightBarIdx = -1;

  const syncTimelinePoolSpotlight = (barIdx: number): void => {
    const bar = evoBars[barIdx];
    if (!bar) {
      clearTimelinePoolSpotlight();
      return;
    }

    const startIdx = bar.startTagIdx;
    const endIdx = bar.endTagIdx;

    // Highlight matching contributors inside the physics pool
    const activeMatched = engine.setTimelineHighlightRange(startIdx, endIdx);

    // Also resolve dataset contributors for this version bucket (works even while hovering future bars)
    let people: ContributorEntry[] = activeMatched;
    if (people.length === 0) {
      people = engine.dataset.contributors
        .filter((c) => c.firstTagIndex >= startIdx && c.firstTagIndex <= endIdx)
        .sort((a, b) => b.prs - a.prs || b.contributions - a.contributions);
    }

    if (people.length === 0) {
      verSpotlight.classList.remove("is-visible");
      verSpotlight.setAttribute("aria-hidden", "true");
      lastSpotlightBarIdx = -1;
      return;
    }

    if (lastSpotlightBarIdx !== barIdx) {
      lastSpotlightBarIdx = barIdx;
      verSpotlightTag.textContent = bar.isPrelude
        ? "07-26"
        : bar.startTagName === bar.endTagName
          ? bar.startTagName
          : `${bar.startTagName}–${bar.endTagName}`;

      verSpotlightList.innerHTML = "";
      const visibleLimit = engine.width < 460 ? 2 : 4;
      const shown = people.slice(0, visibleLimit);
      for (const person of shown) {
        const chip = doc.createElement("span");
        chip.className = "cp-ver-spotlight-person";
        const avWrap = doc.createElement("span");
        avWrap.className = "cp-ver-spotlight-av";
        avWrap.style.background = getMorandiColor(person.login);
        renderPoolAvatarNode(
          doc,
          avWrap,
          person,
          engine.getAvatar(person),
          "",
          getInitials(person.login),
          (item) => engine.prioritizeAvatar(item),
        );
        const name = doc.createElement("span");
        name.className = "cp-ver-spotlight-name";
        name.textContent = `@${person.login}`;
        chip.append(avWrap, name);
        verSpotlightList.append(chip);
      }
      if (people.length > visibleLimit) {
        const more = doc.createElement("span");
        more.className = "cp-ver-spotlight-more";
        more.textContent = `+${people.length - visibleLimit}`;
        verSpotlightList.append(more);
      }
    }

    verSpotlight.classList.add("is-visible");
    verSpotlight.setAttribute("aria-hidden", "false");
    whisperHint.classList.add("faded");
  };

  const clearTimelinePoolSpotlight = (): void => {
    lastSpotlightBarIdx = -1;
    engine.clearTimelineHighlight();
    verSpotlight.classList.remove("is-visible");
    verSpotlight.setAttribute("aria-hidden", "true");
  };

  const showBarTooltip = (barIdx: number): void => {
    const bar = evoBars[barIdx];
    if (!bar) {
      evoTooltip.classList.remove("is-visible");
      evoTooltip.setAttribute("aria-hidden", "true");
      clearTimelinePoolSpotlight();
      return;
    }
    syncTimelinePoolSpotlight(barIdx);
    const rangeLabel = bar.isPrelude
      ? barIdx === 0
        ? "init"
        : "init — v0.1.0"
      : bar.startTagName === bar.endTagName
        ? bar.startTagName
        : `${bar.startTagName} – ${bar.endTagName}`;

    evoTipRange.textContent = rangeLabel;

    const metaParts: string[] = [];
    if (bar.date) metaParts.push(bar.date);
    if (bar.milestoneId) {
      const mc = copy.milestones[bar.milestoneId];
      metaParts.push(`${mc.label} · ${mc.summary}`);
    } else if (bar.isPrelude) {
      metaParts.push(copy.tooltipInitPhase);
    } else {
      metaParts.push(copy.tooltipReleases(bar.releaseCount));
      if (bar.newContributors > 0) {
        metaParts.push(copy.tooltipNewContributors(bar.newContributors));
      } else {
        metaParts.push(copy.tooltipActivity(bar.activity));
      }
    }
    evoTipMeta.textContent = ` · ${metaParts.join(" · ")}`;

    const total = Math.max(1, evoBars.length - 1);
    const ratio = evoBars.length <= 1 ? 1 : barIdx / total;
    const trackRect = evoTrackArea.getBoundingClientRect();
    const trackW = Math.max(200, trackRect.width || 620);
    evoTooltip.classList.add("is-visible");
    evoTooltip.setAttribute("aria-hidden", "false");
    const tipW = evoTooltip.offsetWidth || 240;
    const rawLeft = ratio * trackW;
    const minLeft = tipW * 0.5 + 2;
    const maxLeft = Math.max(minLeft, trackW - tipW * 0.5 - 2);
    const clampedLeft = Math.max(minLeft, Math.min(maxLeft, rawLeft));
    evoTooltip.style.left = `${Math.round(clampedLeft)}px`;
  };

  const hideBarTooltip = (): void => {
    hoveredBarIdx = -1;
    evoTooltip.classList.remove("is-visible");
    evoTooltip.setAttribute("aria-hidden", "true");
    clearTimelinePoolSpotlight();
    for (let i = 0; i < evoBarEls.length; i++) {
      evoBarEls[i]!.classList.remove("is-hovered");
    }
  };

  const selectBarIndex = (barIdx: number, manual: boolean): void => {
    if (evoBars.length === 0) return;
    const clamped = Math.max(0, Math.min(evoBars.length - 1, barIdx));
    const bar = evoBars[clamped]!;
    if (manual) {
      markInteracted();
      engine.isReplaying = false;
      engine.syncPoolToTag(bar.endTagIdx, true);
    }
    renderBarVisualState(clamped);
    evoTrackArea.setAttribute("aria-valuenow", String(bar.endTagIdx));
  };

  const rebuildEvolutionTimeline = (dataset: ContributorsDataset): void => {
    const built = buildEvolutionTimeline(dataset);
    evoBars = built.bars;
    resolvedMilestones = built.milestones;
    evoBarEls = [];
    evoDotEls = [];
    milestoneLabelEls = [];

    evoBarsWrap.innerHTML = "";
    evoDotsWrap.innerHTML = "";
    tlMilestones.innerHTML = "";
    evoTrackArea.setAttribute("aria-valuemax", String(Math.max(0, dataset.tags.length - 1)));

    const total = Math.max(1, evoBars.length - 1);
    for (let i = 0; i < evoBars.length; i++) {
      const b = evoBars[i]!;
      const barCol = doc.createElement("div");
      barCol.className = "cp-evo-bar-col";
      if (b.milestoneId) barCol.classList.add("is-milestone");
      const barFill = doc.createElement("span");
      barFill.className = "cp-evo-bar-fill";
      barFill.style.height = `${b.heightPct}%`;
      barCol.append(barFill);
      evoBarsWrap.append(barCol);
      evoBarEls.push(barCol);

      const dot = doc.createElement("span");
      dot.className = "cp-evo-dot";
      if (b.milestoneId) {
        dot.classList.add("is-milestone");
      } else if (!b.hasReleaseDot) {
        dot.classList.add("is-empty");
      }
      dot.style.left = `${(i / total) * 100}%`;
      evoDotsWrap.append(dot);
      evoDotEls.push(dot);
    }

    for (let i = 0; i < resolvedMilestones.length; i++) {
      const m = resolvedMilestones[i]!;
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "cp-evo-milestone";
      if (!m.showBottomLabel) btn.classList.add("is-crowded-hidden");
      if (m.mobileVisible) btn.dataset.mobile = "true";
      btn.style.left = `${m.pct.toFixed(3)}%`;
      btn.dataset.pos = i === 0 ? "first" : i === resolvedMilestones.length - 1 ? "last" : "mid";

      const copyItem = copy.milestones[m.id];
      btn.title = `${m.displayTag} · ${m.date} · ${copyItem.summary}`;

      const tagSpan = doc.createElement("span");
      tagSpan.className = "cp-evo-ms-tag";
      tagSpan.textContent = m.displayTag;
      const nameSpan = doc.createElement("span");
      nameSpan.className = "cp-evo-ms-label";
      nameSpan.textContent = copyItem.label;
      btn.append(tagSpan, nameSpan);

      btn.addEventListener("click", () => {
        selectBarIndex(m.barIdx, true);
        showBarTooltip(m.barIdx);
      });
      btn.addEventListener("pointerenter", () => {
        hoveredBarIdx = m.barIdx;
        for (let j = 0; j < evoBarEls.length; j++) {
          evoBarEls[j]!.classList.toggle("is-hovered", j === m.barIdx);
        }
        showBarTooltip(m.barIdx);
      });
      btn.addEventListener("pointerleave", () => {
        if (!isScrubbingTimeline) {
          hideBarTooltip();
        }
      });
      tlMilestones.append(btn);
      milestoneLabelEls.push({ milestone: m, el: btn });
    }

    renderBarVisualState(Math.max(0, evoBars.length - 1));
  };

  const barIndexFromClientX = (clientX: number): number => {
    const rect = evoTrackArea.getBoundingClientRect();
    if (rect.width <= 0 || evoBars.length <= 1) return 0;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return Math.round(ratio * (evoBars.length - 1));
  };

  evoTrackArea.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    isScrubbingTimeline = true;
    evoTrackArea.setPointerCapture?.(e.pointerId);
    const idx = barIndexFromClientX(e.clientX);
    hoveredBarIdx = idx;
    selectBarIndex(idx, true);
    showBarTooltip(idx);
  });

  evoTrackArea.addEventListener("pointermove", (e) => {
    const idx = barIndexFromClientX(e.clientX);
    hoveredBarIdx = idx;
    if (isScrubbingTimeline) {
      selectBarIndex(idx, true);
    } else {
      for (let i = 0; i < evoBarEls.length; i++) {
        evoBarEls[i]!.classList.toggle("is-hovered", i === idx);
      }
    }
    showBarTooltip(idx);
  });

  const endTimelineScrub = (e: PointerEvent): void => {
    if (!isScrubbingTimeline) return;
    isScrubbingTimeline = false;
    if (evoTrackArea.hasPointerCapture?.(e.pointerId)) {
      evoTrackArea.releasePointerCapture(e.pointerId);
    }
    if (e.pointerType === "touch") {
      hideBarTooltip();
    }
  };
  evoTrackArea.addEventListener("pointerup", endTimelineScrub);
  evoTrackArea.addEventListener("pointercancel", endTimelineScrub);
  evoTrackArea.addEventListener("pointerleave", () => {
    if (!isScrubbingTimeline) {
      hideBarTooltip();
    }
  });
  evoTrackArea.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      selectBarIndex(currentBarIdx - 1, true);
    } else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      selectBarIndex(currentBarIdx + 1, true);
    } else if (e.key === "Home") {
      e.preventDefault();
      selectBarIndex(0, true);
    } else if (e.key === "End") {
      e.preventDefault();
      selectBarIndex(evoBars.length - 1, true);
    }
  });

  const hideHoverCard = (): void => {
    hoverCard.classList.remove("visible", "interactive");
    hoverCard.setAttribute("aria-hidden", "true");
    lastCardKey = null;
    lastCardPeerCount = -1;
  };

  const syncHoverCard = (
    body: PhysicsBody | null,
    peerCount: number,
    interactive: boolean,
  ): void => {
    if (!body || body.state !== "active") {
      hideHoverCard();
      return;
    }
    const c = body.data;
    const av = engine.getAvatar(c);
    const cardKey = `${c.login.toLowerCase()}|${c.avatar}|${av?.loaded ? "1" : "0"}|${c.contributions}|${c.prs}|${c.tier}`;
    if (lastCardKey !== cardKey || lastCardPeerCount !== peerCount) {
      lastCardKey = cardKey;
      lastCardPeerCount = peerCount;
      hcAvatarWrap.style.background = av ? av.color : "#52525b";
      hcAvatarWrap.innerHTML = "";
      renderPoolAvatarNode(doc, hcAvatarWrap, c, av, c.login, av ? av.initials : "?", (item) =>
        engine.prioritizeAvatar(item),
      );

      hcLogin.textContent = `@${c.login}`;
      hcTierDot.style.background = tierColorCssVar(c.tier);
      hcTierText.textContent = copy.tierLabels[c.tier];
      if (c.prs > 0) {
        hcPrPill.style.display = "";
        hcStats.classList.remove("single");
        hcPrVal.textContent = c.prs.toLocaleString();
      } else {
        hcPrPill.style.display = "none";
        hcStats.classList.add("single");
      }
      hcCommitVal.textContent = c.contributions.toLocaleString();
      hcFirstTag.textContent = c.firstTag;
      hcFirstDate.textContent = c.firstDate;
      hcGithubLink.href = c.url;

      const tags = engine.dataset.tags;
      const maxIdx = Math.max(0, tags.length - 1);
      const idx = c.firstTagIndex || 0;
      const loTag = tags[Math.max(0, idx - 3)]?.name ?? "";
      const hiTag = tags[Math.min(maxIdx, idx + 3)]?.name ?? "";
      hcCohortText.textContent = peerCount > 0 ? copy.cohortPeers(peerCount) : copy.cohortSolo;
      hcCohortWindow.textContent = peerCount > 0 ? `${loTag}~${hiTag}` : "";
    }

    hoverCard.classList.toggle("interactive", interactive);

    const cardW = Math.min(264, engine.width - 20);
    hoverCard.style.width = `${cardW}px`;
    const cardH = interactive ? 186 : 162;
    const margin = 10;

    let left: number;
    let top: number;
    if (interactive && (engine.selectedByTouch || engine.width < 480)) {
      left = (engine.width - cardW) * 0.5;
      top = body.y > engine.height * 0.48 ? margin : engine.height - cardH - margin;
    } else {
      const gap = body.r + 12;
      left = body.x - cardW * 0.5;
      top = body.y - gap - cardH;
      if (top < margin) {
        top = body.y + gap;
        if (top + cardH > engine.height - margin) {
          top = Math.max(margin, engine.height - cardH - margin);
        }
      }
      left = Math.max(margin, Math.min(engine.width - cardW - margin, left));
    }

    hoverCard.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
    hoverCard.classList.add("visible");
    hoverCard.setAttribute("aria-hidden", "false");
  };

  const engine = new ContributorsPoolEngine(
    initialDataset,
    {
      onInteracted: markInteracted,
      onTimelineProgress(tagIdx, replaying) {
        const tags = engine.dataset.tags;
        const tag = tags[tagIdx];
        if (!tag) return;
        tlCountRatio.textContent = `${tag.totalContributors} / ${engine.dataset.contributors.length}`;
        statReleases.textContent = String(tagIdx + 1);
        if (!isScrubbingTimeline) {
          let targetBar = evoBars.length - 1;
          for (let i = 0; i < evoBars.length; i++) {
            const b = evoBars[i]!;
            if (!b.isPrelude && tagIdx >= b.startTagIdx && tagIdx <= b.endTagIdx) {
              targetBar = i;
              break;
            }
          }
          // Keep user's explicit prelude bar position if parked before v0.1.0
          if (!(tagIdx === 0 && !replaying && evoBars[currentBarIdx]?.isPrelude)) {
            renderBarVisualState(targetBar);
          }
          evoTrackArea.setAttribute("aria-valuenow", String(tagIdx));
        }
        syncPlayPauseIcon(replaying);
      },
      onCardSync: syncHoverCard,
      onSearchCount(matchedCount) {
        if (engine.searchQuery) {
          searchBadge.textContent = String(matchedCount);
          searchBox.classList.add("has-query");
        } else {
          searchBadge.textContent = "";
          searchBox.classList.remove("has-query");
        }
      },
    },
    typeof win.Image === "function" ? win.Image : null,
  );

  rebuildEvolutionTimeline(initialDataset);

  // Reduced motion sync
  const reducedMotionQuery =
    typeof win.matchMedia === "function"
      ? win.matchMedia("(prefers-reduced-motion: reduce)")
      : null;
  engine.prefersReducedMotion = Boolean(reducedMotionQuery?.matches);
  const handleReducedMotion = (e: MediaQueryListEvent): void => {
    engine.prefersReducedMotion = Boolean(e.matches);
  };
  reducedMotionQuery?.addEventListener?.("change", handleReducedMotion);

  // Host theme sync
  const syncTheme = (): void => {
    engine.themeMode = detectHostTheme(doc, panel);
    panel.dataset.poolTheme = engine.themeMode;
  };
  syncTheme();
  const darkMediaQuery =
    typeof win.matchMedia === "function" ? win.matchMedia("(prefers-color-scheme: dark)") : null;
  darkMediaQuery?.addEventListener?.("change", syncTheme);
  let themeObserver: MutationObserver | null = null;
  if (typeof win.MutationObserver === "function") {
    themeObserver = new win.MutationObserver(syncTheme);
    if (doc.body) {
      themeObserver.observe(doc.body, {
        attributes: true,
        attributeFilter: ["data-ds-dark-theme", "data-theme", "class", "style"],
      });
    }
    if (doc.documentElement) {
      themeObserver.observe(doc.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "class", "style"],
      });
    }
    const rootNode = typeof panel.getRootNode === "function" ? panel.getRootNode() : null;
    const shadowHost = rootNode && "host" in rootNode ? (rootNode as ShadowRoot).host : null;
    if (shadowHost) {
      themeObserver.observe(shadowHost, {
        attributes: true,
        attributeFilter: ["data-theme", "class", "style"],
      });
    }
  }

  // Canvas resize
  const resizeCanvas = (): void => {
    const rect = inset.getBoundingClientRect();
    const w = Math.max(240, Math.floor(rect.width || 680));
    const h = Math.max(220, Math.floor(rect.height || 360));
    const dpr = Math.min(win.devicePixelRatio || 1, 2);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    engine.resize(w, h, dpr);
  };
  resizeCanvas();

  let resizeObserver: ResizeObserver | null = null;
  if (typeof win.ResizeObserver === "function") {
    resizeObserver = new win.ResizeObserver(resizeCanvas);
    resizeObserver.observe(inset);
  }

  // Pointer interaction (mobile-scroll-safe: touch on blank canvas scrolls page natively; touch on badge drags!)
  const getCanvasPos = (e: PointerEvent): { x: number; y: number } => {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const pos = getCanvasPos(e);
    const now = performance.now();
    const p = engine.pointer;
    const isTouch = e.pointerType === "touch";
    const hit = engine.hitTestBody(pos.x, pos.y, isTouch ? 6 : 0);

    // On coarse touch screens, let blank-canvas vertical swipes scroll the settings page naturally
    if (isTouch && !hit) {
      if (engine.selectedBody) {
        engine.clearLockedSelection();
      }
      return;
    }

    p.inside = true;
    p.pointerType = e.pointerType || "mouse";
    p.x = pos.x;
    p.y = pos.y;
    p.prevX = pos.x;
    p.prevY = pos.y;
    p.down = true;
    p.downX = pos.x;
    p.downY = pos.y;
    p.downTime = now;
    p.movedDist = 0;
    p.pointerId = e.pointerId;
    p.trail = [{ x: pos.x, y: pos.y, t: now }];

    if (hit) {
      if (isTouch) e.preventDefault();
      engine.blackHole.holdingBlank = false;
      p.dragBody = hit;
      p.dragOffsetX = hit.x - pos.x;
      p.dragOffsetY = hit.y - pos.y;
      if (!isTouch) p.hoverBody = hit;
      canvas.setPointerCapture?.(e.pointerId);
      canvas.classList.add("dragging");
      canvas.classList.remove("hovering");
      engine.updateCohortPeers(null);
      hideHoverCard();
      markInteracted();
    } else {
      engine.blackHole.holdingBlank = true;
      engine.blackHole.holdStart = now;
      engine.blackHole.x = pos.x;
      engine.blackHole.y = pos.y;
      canvas.setPointerCapture?.(e.pointerId);
    }
  });

  canvas.addEventListener("pointermove", (e) => {
    const pos = getCanvasPos(e);
    const now = performance.now();
    const p = engine.pointer;
    p.pointerType = e.pointerType || "mouse";
    if (!p.inside) {
      p.prevX = pos.x;
      p.prevY = pos.y;
    }
    p.inside = true;
    p.x = pos.x;
    p.y = pos.y;

    if (!p.dragBody && !engine.blackHole.active) {
      engine.recordWakePoint(pos.x, pos.y, now, p.speed);
    }

    if (p.down) {
      p.movedDist = Math.max(p.movedDist, Math.hypot(pos.x - p.downX, pos.y - p.downY));
      p.trail.push({ x: pos.x, y: pos.y, t: now });
      while (p.trail.length > 6) p.trail.shift();

      if (engine.blackHole.active) {
        engine.blackHole.x = Math.max(24, Math.min(engine.width - 24, pos.x));
        engine.blackHole.y = Math.max(24, Math.min(engine.height - 24, pos.y));
      } else if (engine.blackHole.holdingBlank && p.movedDist > 14) {
        engine.blackHole.holdingBlank = false;
      }
    }

    if (e.pointerType !== "touch" && !p.dragBody && !engine.blackHole.active) {
      const hit = engine.hitTestBody(pos.x, pos.y);
      p.hoverBody = hit;
      canvas.classList.toggle("hovering", Boolean(hit));
      if (hit) {
        engine.updateCohortPeers(hit);
        syncHoverCard(hit, engine.activeCohortPeers.length, hit === engine.selectedBody);
      } else if (engine.selectedBody && engine.selectedBody.state === "active") {
        engine.updateCohortPeers(engine.selectedBody);
        syncHoverCard(engine.selectedBody, engine.activeCohortPeers.length, true);
      } else {
        engine.updateCohortPeers(null);
        hideHoverCard();
      }
    }
  });

  const finishPointer = (e: PointerEvent | null, canceled: boolean): void => {
    const p = engine.pointer;
    if (!p.down) return;
    const now = performance.now();
    const dragged = p.dragBody;
    const isTouch = e?.pointerType === "touch" || p.pointerType === "touch";
    const wasVortex = engine.blackHole.active;

    if (engine.blackHole.active) {
      engine.releaseBlackHole();
    } else {
      engine.blackHole.holdingBlank = false;
    }

    const dtDown = now - p.downTime;
    const isTap = !canceled && p.movedDist < (isTouch ? 11 : 6.5) && dtDown < (isTouch ? 360 : 340);

    if (dragged) {
      if (isTap) {
        if (isTouch) {
          if (engine.selectedBody === dragged) {
            engine.clearLockedSelection();
          } else {
            engine.selectedBody = dragged;
            engine.selectedByTouch = true;
            dragged.vy = Math.min(dragged.vy, -140);
            engine.updateCohortPeers(dragged);
            syncHoverCard(dragged, engine.activeCohortPeers.length, true);
          }
        } else {
          dragged.vy = -210;
          dragged.omega += (Math.random() - 0.5) * 3;
          if (dragged.data.url) {
            win.open(dragged.data.url, "_blank", "noopener,noreferrer");
          }
        }
      } else if (p.trail.length >= 2) {
        let ref = p.trail[0]!;
        for (let i = p.trail.length - 1; i >= 0; i--) {
          if (now - p.trail[i]!.t <= 95) ref = p.trail[i]!;
          else break;
        }
        const last = p.trail[p.trail.length - 1]!;
        const spanSec = Math.max(0.012, (last.t - ref.t) / 1000);
        let tvx = ((last.x - ref.x) / spanSec) * 0.92;
        let tvy = ((last.y - ref.y) / spanSec) * 0.92;
        const mag = Math.hypot(tvx, tvy);
        if (mag > 1850) {
          tvx = (tvx / mag) * 1850;
          tvy = (tvy / mag) * 1850;
        }
        dragged.vx = tvx;
        dragged.vy = tvy;
        dragged.omega = (tvx / Math.max(14, dragged.r)) * 0.48;
      }
      p.dragBody = null;
      canvas.classList.remove("dragging");
    } else if (!wasVortex && isTap && engine.selectedBody) {
      engine.clearLockedSelection();
    }

    if (e && canvas.hasPointerCapture?.(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }
    if (isTouch) {
      p.inside = false;
      p.vx = 0;
      p.vy = 0;
      p.speed = 0;
    }
    p.down = false;
    p.pointerId = null;
    p.trail = [];
  };

  canvas.addEventListener("pointerup", (e) => finishPointer(e, false));
  canvas.addEventListener("pointercancel", (e) => finishPointer(e, true));
  canvas.addEventListener("pointerleave", () => {
    const p = engine.pointer;
    p.inside = false;
    p.vx = 0;
    p.vy = 0;
    p.speed = 0;
    if (!p.dragBody && !engine.blackHole.active) {
      p.hoverBody = null;
      canvas.classList.remove("hovering");
      if (engine.selectedBody && engine.selectedBody.state === "active") {
        engine.updateCohortPeers(engine.selectedBody);
        syncHoverCard(engine.selectedBody, engine.activeCohortPeers.length, true);
      } else {
        engine.updateCohortPeers(null);
        hideHoverCard();
      }
    }
  });

  // Controls
  searchInput.addEventListener("input", () => {
    markInteracted();
    engine.setSearchQuery(searchInput.value);
  });
  searchInput.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Escape") {
      searchInput.value = "";
      engine.setSearchQuery("");
      searchInput.blur();
    } else if (e.key === "Enter" && engine.searchQuery) {
      const hit = engine.bodies.find(
        (b) => b.state === "active" && b.data.login.toLowerCase().includes(engine.searchQuery),
      );
      if (hit?.data.url) {
        win.open(hit.data.url, "_blank", "noopener,noreferrer");
      }
    }
  });
  searchClear.addEventListener("click", () => {
    searchInput.value = "";
    engine.setSearchQuery("");
    searchInput.focus();
  });

  zeroGBtn.addEventListener("click", () => {
    const active = engine.toggleZeroG();
    zeroGBtn.classList.toggle("active", active);
    zeroGBtn.setAttribute("aria-pressed", active ? "true" : "false");
  });
  shakeBtn.addEventListener("click", () => engine.shakePool());
  replayBtn.addEventListener("click", () => {
    markInteracted();
    zeroGBtn.classList.remove("active");
    zeroGBtn.setAttribute("aria-pressed", "false");
    engine.startReplay();
  });
  tlPlayBtn.addEventListener("click", () => engine.togglePlayPause());
  hcCloseBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    engine.clearLockedSelection();
  });

  // Main animation loop (pauses cleanly when offscreen or aborted)
  const tick = (now: number): void => {
    if (destroyed || signal.aborted) return;
    if (!isInViewport) {
      rafId = 0;
      return;
    }
    const rawDt = (now - lastFrameTime) / 1000;
    lastFrameTime = now;
    const dt = Math.min(1 / 30, Math.max(0.001, rawDt));

    engine.step(dt, now);
    statContributors.textContent = Math.round(engine.displayedContributors).toLocaleString();
    statPrs.textContent = Math.round(engine.displayedPrs).toLocaleString();
    statCommits.textContent = Math.round(engine.displayedCommits).toLocaleString();

    const focus = engine.pointer.hoverBody || engine.selectedBody;
    if (focus && focus.state === "active" && !engine.pointer.dragBody && !engine.blackHole.active) {
      syncHoverCard(focus, engine.activeCohortPeers.length, focus === engine.selectedBody);
    }

    const subtitle = copy.watermarkSubtitle(
      Math.round(engine.displayedContributors),
      Math.round(engine.displayedPrs),
    );
    engine.render(ctx, now, subtitle);

    rafId = win.requestAnimationFrame(tick);
  };

  const ensureLoopRunning = (): void => {
    if (destroyed || signal.aborted || !isInViewport || rafId !== 0) return;
    if (!hasStartedInitialReplay) {
      hasStartedInitialReplay = true;
      if (engine.prefersReducedMotion) {
        engine.syncPoolToTag(Math.max(0, engine.dataset.tags.length - 1), true);
      } else {
        engine.startReplay();
      }
    }
    lastFrameTime = performance.now();
    rafId = win.requestAnimationFrame(tick);
  };

  let intersectionObserver: IntersectionObserver | null = null;
  if (typeof win.IntersectionObserver === "function") {
    intersectionObserver = new win.IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        isInViewport = entry.isIntersecting;
        engine.setAvatarLoadingVisible(isInViewport);
        if (isInViewport) {
          ensureLoopRunning();
        } else if (rafId !== 0) {
          win.cancelAnimationFrame(rafId);
          rafId = 0;
        }
      },
      { threshold: 0.05 },
    );
    intersectionObserver.observe(inset);
  }
  ensureLoopRunning();

  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    engine.dispose();
    if (rafId !== 0) {
      win.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (hintFadeTimer !== null) {
      clearTimeout(hintFadeTimer);
      hintFadeTimer = null;
    }
    resizeObserver?.disconnect();
    intersectionObserver?.disconnect();
    themeObserver?.disconnect();
    reducedMotionQuery?.removeEventListener?.("change", handleReducedMotion);
    darkMediaQuery?.removeEventListener?.("change", syncTheme);
  };

  signal.addEventListener("abort", destroy, { once: true });

  return {
    updateDataset(next) {
      if (destroyed) return;
      lastCardKey = null;
      lastCardPeerCount = -1;
      engine.updateDataset(next);
      rebuildEvolutionTimeline(next);
    },
    destroy,
  };
}
