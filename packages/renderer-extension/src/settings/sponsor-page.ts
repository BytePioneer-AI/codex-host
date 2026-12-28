import sponsorWechatQrUrl from "../assets/sponsor-wechat.png";
import type { RendererSettingsPageDefinition, RendererSettingsPageMountContext } from "./core.js";
import type { GitHubStarClient } from "./github-star-control.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";
import {
  parseSponsorCreditsPayload,
  SPONSOR_CREDITS,
  SPONSOR_CREDITS_URL,
  type SponsorCostItem,
  type SponsorCreditEntry,
  type SponsorCreditTier,
} from "./sponsor-messages.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const COPIED_FEEDBACK_MS = 2000;
const REMOTE_CREDITS_CACHE_TTL_MS = 5 * 60 * 1000;
const REMOTE_CREDITS_TIMEOUT_MS = 4000;
const TICK_COUNT = 24;
const TIER_TICK_FILL: Record<SponsorCreditTier, number> = {
  coffee: 8,
  community: 16,
  core: 24,
};

let instanceUidCounter = 0;

interface RemoteCreditsCacheEntry {
  readonly url: string;
  readonly fetchedAt: number;
  readonly credits: readonly SponsorCreditEntry[];
}

let remoteCreditsCache: RemoteCreditsCacheEntry | null = null;
let remoteCreditsInFlight: {
  readonly url: string;
  readonly promise: Promise<readonly SponsorCreditEntry[] | null>;
} | null = null;

function getCachedRemoteSponsorCredits(
  url: string,
  now = Date.now(),
): readonly SponsorCreditEntry[] | null {
  if (
    remoteCreditsCache &&
    remoteCreditsCache.url === url &&
    now - remoteCreditsCache.fetchedAt < REMOTE_CREDITS_CACHE_TTL_MS
  ) {
    return remoteCreditsCache.credits;
  }
  return null;
}

function creditsFingerprint(list: readonly SponsorCreditEntry[]): string {
  return JSON.stringify(list);
}

async function fetchRemoteSponsorCredits(
  url: string,
  signal: AbortSignal,
  fetcher?: typeof fetch,
): Promise<readonly SponsorCreditEntry[] | null> {
  if (!fetcher) {
    const cached = getCachedRemoteSponsorCredits(url);
    if (cached) return cached;
    if (remoteCreditsInFlight && remoteCreditsInFlight.url === url) {
      if (signal.aborted) return null;
      return new Promise<readonly SponsorCreditEntry[] | null>((resolve) => {
        const onAbort = (): void => resolve(null);
        signal.addEventListener("abort", onAbort, { once: true });
        void remoteCreditsInFlight!.promise.then((data) => {
          signal.removeEventListener("abort", onAbort);
          resolve(signal.aborted ? null : data);
        });
      });
    }
  }

  const runFetch = fetcher ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : null);
  if (!runFetch || signal.aborted) return null;

  const controller = new AbortController();
  const onParentAbort = (): void => {
    if (fetcher) controller.abort();
  };
  signal.addEventListener("abort", onParentAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(), REMOTE_CREDITS_TIMEOUT_MS);

  const task: Promise<readonly SponsorCreditEntry[] | null> = (async (): Promise<
    readonly SponsorCreditEntry[] | null
  > => {
    try {
      const response = await runFetch(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const payload: unknown = await response.json();
      const parsed = parseSponsorCreditsPayload(payload);
      if (!parsed || parsed.length === 0) return null;
      if (!fetcher) {
        remoteCreditsCache = { url, fetchedAt: Date.now(), credits: parsed };
      }
      return parsed;
    } catch {
      return null;
    }
  })();

  const entry = !fetcher ? { url, promise: task } : null;
  if (entry) {
    remoteCreditsInFlight = entry;
  }
  void task.finally(() => {
    clearTimeout(timeout);
    if (entry && remoteCreditsInFlight === entry) {
      remoteCreditsInFlight = null;
    }
  });

  try {
    const result = await task;
    return signal.aborted ? null : result;
  } finally {
    signal.removeEventListener("abort", onParentAbort);
  }
}

export interface SponsorSettingsPageOptions {
  /** Override remote JSON URL; pass `null` to disable remote refresh. */
  readonly remoteCreditsUrl?: string | null;
  /** Custom fetch implementation for tests. */
  readonly fetchImpl?: typeof fetch;
}

function createSvgElement<K extends keyof SVGElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs?: Record<string, string>,
): SVGElementTagNameMap[K] {
  const el = doc.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      el.setAttribute(key, value);
    }
  }
  return el;
}

function createMailBadgeIcon(doc: Document, size = 13): SVGSVGElement {
  const svg = createSvgElement(doc, "svg", {
    viewBox: "0 0 24 24",
    width: String(size),
    height: String(size),
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.8",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  });
  svg.classList.add("codexhost-settings-icon");
  svg.append(
    createSvgElement(doc, "rect", { x: "2", y: "4", width: "20", height: "16", rx: "2.5" }),
    createSvgElement(doc, "path", { d: "m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" }),
  );
  return svg;
}

function createWechatBadgeIcon(doc: Document, size = 13): SVGSVGElement {
  const svg = createSvgElement(doc, "svg", {
    viewBox: "0 0 24 24",
    width: String(size),
    height: String(size),
    fill: "currentColor",
    "aria-hidden": "true",
  });
  svg.classList.add("codexhost-settings-icon");
  svg.append(
    createSvgElement(doc, "path", {
      d: "M9.4 4.5C5.2 4.5 2 7.2 2 10.6c0 1.9 1.1 3.6 2.8 4.8l-.7 2.2 2.4-1.2c.9.2 1.9.4 2.9.4.3 0 .6 0 .9-.1-.2-.6-.3-1.2-.3-1.8 0-3.1 2.9-5.6 6.6-5.6.3 0 .6 0 .9.1C16.8 6.5 13.5 4.5 9.4 4.5zm-2.5 5a1 1 0 1 1 0-2 1 1 0 0 1 0 2zm5 0a1 1 0 1 1 0-2 1 1 0 0 1 0 2z",
    }),
    createSvgElement(doc, "path", {
      d: "M16.6 10.7c-3 0-5.4 2-5.4 4.5s2.4 4.5 5.4 4.5c.7 0 1.4-.1 2-.3l1.9 1-.5-1.7c1.2-.9 2-2.1 2-3.5 0-2.5-2.4-4.5-5.4-4.5zm-1.8 3.9a.85.85 0 1 1 0-1.7.85.85 0 0 1 0 1.7zm3.6 0a.85.85 0 1 1 0-1.7.85.85 0 0 1 0 1.7z",
    }),
  );
  return svg;
}

function createGitHubBadgeIcon(doc: Document, size = 12): SVGSVGElement {
  const svg = createSvgElement(doc, "svg", {
    viewBox: "0 0 16 16",
    width: String(size),
    height: String(size),
    fill: "currentColor",
    "aria-hidden": "true",
  });
  svg.classList.add("codexhost-settings-icon", "sponsor-github-icon");
  svg.append(
    createSvgElement(doc, "path", {
      d: "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z",
    }),
  );
  return svg;
}

function createChevronDownIcon(doc: Document, size = 14): SVGSVGElement {
  const svg = createSvgElement(doc, "svg", {
    viewBox: "0 0 24 24",
    width: String(size),
    height: String(size),
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.8",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  });
  svg.classList.add("codexhost-settings-icon", "sponsor-credits-chevron");
  svg.append(createSvgElement(doc, "path", { d: "m6 9 6 6 6-6" }));
  return svg;
}

async function copyTextToClipboard(document: Document, value: string): Promise<boolean> {
  const clipboard = document.defaultView?.navigator?.clipboard;
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(value);
      return true;
    } catch {
      // Fall through to legacy textarea copy when clipboard API is blocked.
    }
  }
  const body = document.body;
  if (!body || typeof document.execCommand !== "function") return false;
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  body.append(textarea);
  try {
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

function initialForCredit(entry: SponsorCreditEntry): string {
  const raw = (entry.name || entry.github || "?").trim();
  return (Array.from(raw)[0] ?? "?").toUpperCase();
}

function avatarHueForKey(key: string): number {
  let hash = 7;
  for (const ch of key) {
    hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  }
  return hash % 6;
}

function populateCreditAvatar(
  doc: Document,
  container: HTMLSpanElement,
  entry: SponsorCreditEntry,
): void {
  const initial = doc.createElement("span");
  initial.className = "sponsor-avatar-initial";
  initial.textContent = initialForCredit(entry);
  container.append(initial);

  if (!entry.github) return;
  const img = doc.createElement("img");
  img.className = "sponsor-avatar-img";
  img.src = `https://github.com/${encodeURIComponent(entry.github)}.png?size=80`;
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  img.referrerPolicy = "no-referrer";
  img.draggable = false;
  img.addEventListener("load", () => {
    if (img.naturalWidth > 0) img.classList.add("is-loaded");
  });
  img.addEventListener("error", () => {
    img.remove();
  });
  container.append(img);
  if (img.complete && img.naturalWidth > 0) {
    img.classList.add("is-loaded");
  }
}

export function createSponsorSettingsPage(
  messages: RendererSettingsMessages,
  _getClient: () => GitHubStarClient | null = () => null,
  credits: readonly SponsorCreditEntry[] = SPONSOR_CREDITS,
  options: SponsorSettingsPageOptions = {},
): RendererSettingsPageDefinition {
  const copy = messages.sponsor;
  const resolvedRemoteUrl =
    options.remoteCreditsUrl !== undefined
      ? options.remoteCreditsUrl
      : credits === SPONSOR_CREDITS
        ? SPONSOR_CREDITS_URL
        : null;
  return Object.freeze({
    id: "sponsor",
    label: messages.pageLabels.sponsor,
    icon: "heart",
    mount(context: RendererSettingsPageMountContext) {
      const document = context.content.ownerDocument;
      const uid = ++instanceUidCounter;
      let disposed = false;
      let copyTimer: ReturnType<typeof setTimeout> | undefined;

      const page = document.createElement("div");
      page.className = "sponsor-page";

      const header = document.createElement("header");
      header.className = "sponsor-header";
      const heading = document.createElement("h1");
      heading.className = "settings-section-label";
      heading.textContent = messages.pageLabels.sponsor;
      const description = document.createElement("p");
      description.className = "settings-page-description";
      description.textContent = copy.pageDescription;
      header.append(heading, description);

      // ================= Primary Above-the-Fold Sponsor Shell (TuffUI ShellHeader -> Panel -> Inset) =================
      const heroShell = document.createElement("section");
      heroShell.className = "sponsor-shell sponsor-hero-shell";

      const heroHead = document.createElement("div");
      heroHead.className = "sponsor-hero-head";

      const heroTitleRow = document.createElement("div");
      heroTitleRow.className = "sponsor-hero-title-row";

      const heroIcon = document.createElement("span");
      heroIcon.className = "sponsor-hero-icon";
      heroIcon.setAttribute("aria-hidden", "true");
      heroIcon.append(createRendererSettingsIcon("heart", 15));

      const heroTitle = document.createElement("h2");
      heroTitle.className = "sponsor-hero-title";
      heroTitle.textContent = copy.heroTitle;

      heroTitleRow.append(heroIcon, heroTitle);

      const introLine = document.createElement("p");
      introLine.className = "sponsor-hero-intro-line";
      const introLead = document.createElement("strong");
      introLead.className = "sponsor-hero-intro-lead";
      introLead.textContent = copy.introLead;
      const introBody = document.createElement("span");
      introBody.className = "sponsor-hero-intro-body";
      introBody.textContent =
        copy.introLead.endsWith("。") || copy.introLead.endsWith(" ")
          ? copy.introBody
          : ` ${copy.introBody}`;
      introLine.append(introLead, introBody);

      heroHead.append(heroTitleRow, introLine);

      const heroPanel = document.createElement("div");
      heroPanel.className = "sponsor-panel sponsor-hero-panel";

      // ================= 2-Column Main Stage: Clean Cost Ledger + Calm Inset WeChat QR =================
      const mainStage = document.createElement("div");
      mainStage.className = "sponsor-main-stage";

      // ---- Left Column: Monochrome 24-Tick Gauge + Borderless Hairline Cost Rows ----
      const impactCol = document.createElement("div");
      impactCol.className = "sponsor-impact-col";

      const gaugeHeader = document.createElement("div");
      gaugeHeader.className = "sponsor-gauge-header";

      const costsHeading = document.createElement("span");
      costsHeading.className = "sponsor-costs-heading";
      costsHeading.textContent = copy.costsHeading;

      gaugeHeader.append(costsHeading);

      const tickTrack = document.createElement("div");
      tickTrack.className = "sponsor-tick-gauge";
      tickTrack.setAttribute("aria-hidden", "true");

      const tickEls: HTMLSpanElement[] = [];
      for (let i = 0; i < TICK_COUNT; i++) {
        const tick = document.createElement("span");
        tick.className = i % 6 === 0 ? "sponsor-tick is-major" : "sponsor-tick";
        const owner = copy.costItems.find(
          (item) => i >= item.gaugeRange[0] && i < item.gaugeRange[1],
        );
        if (owner) tick.dataset.costSegment = owner.id;
        tick.style.setProperty("--sp-tick-delay", `${i * 8}ms`);
        tickTrack.append(tick);
        tickEls.push(tick);
      }

      const costsList = document.createElement("ul");
      costsList.className = "sponsor-cost-list";

      let focusedCostId: SponsorCostItem["id"] | null = null;
      let gaugeTierOverride: SponsorCreditTier | null = null;
      const costNodes: Array<{ item: SponsorCostItem; root: HTMLLIElement }> = [];

      const syncCostFocus = (): void => {
        const tierFill = gaugeTierOverride ? TIER_TICK_FILL[gaugeTierOverride] : null;
        for (let i = 0; i < tickEls.length; i++) {
          const tick = tickEls[i];
          if (!tick) continue;
          if (tierFill !== null && gaugeTierOverride !== null) {
            const lit = i < tierFill;
            tick.dataset.tierTone = lit ? gaugeTierOverride : "";
            tick.classList.toggle("is-lit", lit);
            tick.classList.toggle("is-focused", lit);
            tick.classList.toggle("is-dimmed", !lit);
          } else {
            tick.dataset.tierTone = "";
            const segment = tick.dataset.costSegment;
            const active = focusedCostId === null || segment === focusedCostId;
            tick.classList.toggle("is-lit", active);
            tick.classList.toggle(
              "is-focused",
              focusedCostId !== null && segment === focusedCostId,
            );
            tick.classList.toggle("is-dimmed", focusedCostId !== null && segment !== focusedCostId);
          }
        }

        for (const node of costNodes) {
          node.root.classList.toggle(
            "is-active",
            gaugeTierOverride === null && focusedCostId === node.item.id,
          );
        }
      };

      for (const item of copy.costItems) {
        const row = document.createElement("li");
        row.className = "sponsor-cost-item";
        row.dataset.costId = item.id;

        const iconWell = document.createElement("span");
        iconWell.className = "sponsor-cost-icon";
        iconWell.setAttribute("aria-hidden", "true");
        iconWell.append(createRendererSettingsIcon(item.icon, 15));

        const textWrap = document.createElement("div");
        textWrap.className = "sponsor-cost-text";

        const titleRow = document.createElement("div");
        titleRow.className = "sponsor-cost-title-row";

        const title = document.createElement("span");
        title.className = "sponsor-cost-title";
        title.textContent = item.title;

        const badge = document.createElement("span");
        badge.className = "sponsor-cost-meta";
        badge.textContent = item.badge;

        titleRow.append(title, badge);

        const desc = document.createElement("p");
        desc.className = "sponsor-cost-desc";
        desc.textContent = item.description;

        textWrap.append(titleRow, desc);
        row.append(iconWell, textWrap);
        costsList.append(row);
        costNodes.push({ item, root: row });
      }

      syncCostFocus();
      impactCol.append(gaugeHeader, tickTrack, costsList);

      // ---- Right Column: TuffUI Inset WeChat QR Stage (Calm, Borderless, Zero Noise) ----
      const qrStage = document.createElement("aside");
      qrStage.className = "sponsor-qr-inset";

      const personalLabel = document.createElement("div");
      personalLabel.className = "sponsor-wechat-label";
      const personalLabelIcon = document.createElement("span");
      personalLabelIcon.className = "sponsor-wechat-icon";
      personalLabelIcon.setAttribute("aria-hidden", "true");
      personalLabelIcon.append(createWechatBadgeIcon(document, 14));
      const personalLabelText = document.createElement("span");
      personalLabelText.textContent = copy.personalBadge;
      personalLabel.append(personalLabelIcon, personalLabelText);

      const qrPlate = document.createElement("div");
      qrPlate.className = "sponsor-qr-plate";

      const qrImage = document.createElement("img");
      qrImage.src = sponsorWechatQrUrl;
      qrImage.alt = copy.personalQrAlt;
      qrImage.width = 152;
      qrImage.height = 152;
      qrImage.decoding = "async";
      qrImage.className = "sponsor-qr-image";
      qrPlate.append(qrImage);

      const personalHint = document.createElement("p");
      personalHint.className = "sponsor-qr-hint";
      personalHint.textContent = copy.personalHint;

      qrStage.append(personalLabel, qrPlate, personalHint);

      mainStage.append(impactCol, qrStage);
      heroPanel.append(mainStage);
      heroShell.append(heroHead, heroPanel);

      // ================= Supporters Honor Ledger (TuffUI Shell + affectUI Clean Rows) =================
      const initialCredits: readonly SponsorCreditEntry[] =
        (!options.fetchImpl && resolvedRemoteUrl
          ? getCachedRemoteSponsorCredits(resolvedRemoteUrl)
          : null) ?? credits;
      let activeCredits: readonly SponsorCreditEntry[] = initialCredits;
      let userToggledCredits = false;
      const creditsShell = document.createElement("section");
      creditsShell.className = "sponsor-shell sponsor-credits-shell";

      const creditsPanelId = `sponsor-credits-panel-${uid}`;
      const creditsToggle = document.createElement("button");
      creditsToggle.type = "button";
      creditsToggle.className = "sponsor-credits-toggle";
      creditsToggle.dataset.sponsorCreditsToggle = "true";
      creditsToggle.setAttribute("aria-controls", creditsPanelId);

      const creditsLeft = document.createElement("span");
      creditsLeft.className = "sponsor-credits-title-group";

      const avatarStack = document.createElement("span");
      avatarStack.className = "sponsor-avatar-stack";
      avatarStack.setAttribute("aria-hidden", "true");

      const creditsMeta = document.createElement("span");
      creditsMeta.className = "sponsor-credits-meta";

      const creditsTitleLine = document.createElement("span");
      creditsTitleLine.className = "sponsor-credits-title-line";

      const creditsTitle = document.createElement("span");
      creditsTitle.className = "sponsor-credits-title";
      creditsTitle.textContent = copy.creditsTitle;

      const openSeatBadge = document.createElement("span");
      openSeatBadge.className = "sponsor-credits-open-badge";
      openSeatBadge.textContent = copy.creditsOpenSeatBadge;
      creditsTitleLine.append(creditsTitle, openSeatBadge);

      const creditsSubtitle = document.createElement("span");
      creditsSubtitle.className = "sponsor-credits-subtitle";
      creditsSubtitle.textContent = copy.creditsSubtitle;

      creditsMeta.append(creditsTitleLine, creditsSubtitle);
      creditsLeft.append(avatarStack, creditsMeta);
      creditsToggle.append(creditsLeft, createChevronDownIcon(document, 14));

      const creditsPanel = document.createElement("div");
      creditsPanel.id = creditsPanelId;
      creditsPanel.className = "sponsor-panel sponsor-credits-panel";

      const tierMetaMap = new Map<SponsorCreditTier, { label: string; threshold: string }>();
      for (const meta of copy.creditsTiers) {
        tierMetaMap.set(meta.id, meta);
      }

      // Interactive tier legend with sliding highlight + operating-gauge linkage
      const tierLegend = document.createElement("div");
      tierLegend.className = "sponsor-tier-legend";
      tierLegend.setAttribute("role", "group");

      const tierSlider = document.createElement("span");
      tierSlider.className = "sponsor-tier-slider";
      tierSlider.setAttribute("aria-hidden", "true");
      tierLegend.append(tierSlider);

      const tierButtons = new Map<SponsorCreditTier, HTMLButtonElement>();
      for (const meta of copy.creditsTiers) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `sponsor-tier-legend-item sponsor-tier-legend-item--${meta.id}`;
        btn.dataset.tierId = meta.id;
        btn.setAttribute("aria-pressed", "false");
        const dot = document.createElement("span");
        dot.className = "sponsor-tier-legend-dot";
        dot.setAttribute("aria-hidden", "true");
        const label = document.createElement("span");
        label.className = "sponsor-tier-legend-label";
        label.textContent = meta.label;
        const threshold = document.createElement("span");
        threshold.className = "sponsor-tier-legend-threshold";
        threshold.textContent = meta.threshold;
        btn.append(dot, label, threshold);
        tierLegend.append(btn);
        tierButtons.set(meta.id, btn);
      }

      const creditsBody = document.createElement("div");
      creditsBody.className = "sponsor-credits-body";
      creditsPanel.append(tierLegend, creditsBody);

      let creditRowNodes: Array<{ tier: SponsorCreditTier; el: HTMLLIElement }> = [];
      let filterEmptyEl: HTMLParagraphElement | null = null;
      let hoveredTier: SponsorCreditTier | null = null;
      let lockedTier: SponsorCreditTier | null = null;

      const syncTierLinkage = (): void => {
        const activeTier = hoveredTier ?? lockedTier;

        for (const [tierId, btn] of tierButtons) {
          const isFocused = activeTier === tierId;
          const isLocked = lockedTier === tierId;
          btn.classList.toggle("is-active", isFocused);
          btn.classList.toggle("is-locked", isLocked);
          btn.classList.toggle("is-dimmed", activeTier !== null && !isFocused);
          btn.setAttribute("aria-pressed", String(isLocked));
        }

        const sliderTarget = activeTier ? tierButtons.get(activeTier) : undefined;
        if (sliderTarget && sliderTarget.offsetWidth > 0) {
          tierSlider.style.width = `${sliderTarget.offsetWidth}px`;
          tierSlider.style.height = `${sliderTarget.offsetHeight}px`;
          tierSlider.style.transform = `translate3d(${sliderTarget.offsetLeft}px, ${sliderTarget.offsetTop}px, 0)`;
          tierSlider.dataset.tier = activeTier ?? "";
          tierSlider.classList.add("is-visible");
        } else {
          tierSlider.classList.remove("is-visible");
        }

        // Link active tier directly to the 24-tick operating cost gauge above
        gaugeTierOverride = activeTier;
        syncCostFocus();

        let visibleCount = 0;
        for (const row of creditRowNodes) {
          const matchesLocked = lockedTier === null || row.tier === lockedTier;
          row.el.hidden = !matchesLocked;
          if (matchesLocked) visibleCount++;
          const highlightTier = hoveredTier ?? lockedTier;
          const isMatch = highlightTier !== null && row.tier === highlightTier;
          const isDimmed =
            highlightTier !== null && row.tier !== highlightTier && lockedTier === null;
          row.el.classList.toggle("is-tier-match", isMatch);
          row.el.classList.toggle("is-tier-dimmed", isDimmed);
        }

        if (filterEmptyEl) {
          filterEmptyEl.hidden = lockedTier === null || visibleCount > 0;
        }
      };

      const renderCredits = (nextCredits: readonly SponsorCreditEntry[]): void => {
        activeCredits = nextCredits;
        const hasCredits = nextCredits.length > 0;

        if (!userToggledCredits) {
          creditsShell.classList.toggle("is-expanded", hasCredits);
          creditsToggle.setAttribute("aria-expanded", String(hasCredits));
          creditsPanel.hidden = !hasCredits;
        }

        openSeatBadge.hidden = hasCredits;

        avatarStack.replaceChildren();
        if (hasCredits) {
          const previewLimit = nextCredits.length <= 6 ? nextCredits.length : 5;
          const preview = nextCredits.slice(0, previewLimit);
          for (const entry of preview) {
            const tierKey: SponsorCreditTier = entry.tier ?? "coffee";
            const av = document.createElement("span");
            const hue = avatarHueForKey(entry.name || entry.github || "");
            av.className = `sponsor-avatar sponsor-avatar--hue-${hue} sponsor-avatar--tier-${tierKey}`;
            populateCreditAvatar(document, av, entry);
            avatarStack.append(av);
          }
          if (nextCredits.length > previewLimit) {
            const more = document.createElement("span");
            more.className = "sponsor-avatar sponsor-avatar--more";
            more.textContent = `+${nextCredits.length - previewLimit}`;
            avatarStack.append(more);
          }
        } else {
          for (let slot = 0; slot < 3; slot++) {
            const av = document.createElement("span");
            av.className = "sponsor-avatar is-open-seat";
            av.textContent = slot === 0 ? "+" : "";
            avatarStack.append(av);
          }
        }

        creditRowNodes = [];
        filterEmptyEl = null;
        creditsBody.replaceChildren();

        if (!hasCredits) {
          const emptyHint = document.createElement("p");
          emptyHint.className = "sponsor-credits-empty";
          emptyHint.textContent = copy.creditsEmptyHint;
          creditsBody.append(emptyHint);
        } else {
          const creditsList = document.createElement("ul");
          creditsList.className = "sponsor-credits-list";

          for (const entry of nextCredits) {
            const item = document.createElement("li");
            const tierKey: SponsorCreditTier = entry.tier ?? "coffee";
            const tierLabel = tierMetaMap.get(tierKey)?.label ?? "";
            item.className = `sponsor-credit-row sponsor-credit-row--${tierKey}`;
            item.dataset.creditTier = tierKey;

            const identityWrap = document.createElement("div");
            identityWrap.className = "sponsor-credit-main";

            const hue = avatarHueForKey(entry.name || entry.github || "");
            const avatar = document.createElement("span");
            avatar.className = `sponsor-credit-avatar sponsor-avatar--hue-${hue} sponsor-credit-avatar--${tierKey}`;
            avatar.setAttribute("aria-hidden", "true");
            populateCreditAvatar(document, avatar, entry);

            const body = document.createElement("div");
            body.className = "sponsor-credit-body";

            const nameLine = document.createElement("div");
            nameLine.className = "sponsor-credit-name-line";

            const displayName = entry.name || `@${entry.github ?? ""}`;
            if (entry.github) {
              const link = document.createElement("a");
              link.className = "sponsor-credit-name sponsor-credit-name--link";
              link.href = `https://github.com/${encodeURIComponent(entry.github)}`;
              link.target = "_blank";
              link.rel = "noopener noreferrer";
              link.textContent = displayName;
              nameLine.append(link);
            } else {
              const nameEl = document.createElement("span");
              nameEl.className = "sponsor-credit-name";
              nameEl.textContent = displayName;
              nameLine.append(nameEl);
            }

            if (tierLabel) {
              const tierBadge = document.createElement("span");
              tierBadge.className = `sponsor-credit-tier sponsor-credit-tier--${tierKey}`;
              tierBadge.textContent = tierLabel;
              nameLine.append(tierBadge);
            }

            if (entry.github) {
              const handleLink = document.createElement("a");
              handleLink.className = "sponsor-credit-github";
              handleLink.href = `https://github.com/${encodeURIComponent(entry.github)}`;
              handleLink.target = "_blank";
              handleLink.rel = "noopener noreferrer";
              handleLink.setAttribute("aria-label", `GitHub @${entry.github}`);
              const handleText = document.createElement("span");
              handleText.textContent = `@${entry.github}`;
              handleLink.append(createGitHubBadgeIcon(document, 12), handleText);
              nameLine.append(handleLink);
            }

            body.append(nameLine);

            if (entry.message) {
              const note = document.createElement("p");
              note.className = "sponsor-credit-message";
              note.textContent = entry.message;
              body.append(note);
            }

            identityWrap.append(avatar, body);
            item.append(identityWrap);

            const aside = document.createElement("div");
            aside.className = "sponsor-credit-aside";

            if (entry.amount) {
              const amountEl = document.createElement("span");
              amountEl.className = `sponsor-credit-amount sponsor-credit-amount--${tierKey}`;
              amountEl.textContent = entry.amount;
              aside.append(amountEl);
            }

            if (entry.date) {
              const dateEl = document.createElement("span");
              dateEl.className = "sponsor-credit-date";
              dateEl.textContent = entry.date;
              aside.append(dateEl);
            }

            item.append(aside);
            creditsList.append(item);
            creditRowNodes.push({ tier: tierKey, el: item });
          }

          filterEmptyEl = document.createElement("p");
          filterEmptyEl.className = "sponsor-credits-empty sponsor-credits-filter-empty";
          filterEmptyEl.textContent = copy.creditsOpenSeatBadge;
          filterEmptyEl.hidden = true;

          creditsBody.append(creditsList, filterEmptyEl);
        }

        syncTierLinkage();
      };

      renderCredits(initialCredits);

      creditsToggle.addEventListener("click", () => {
        userToggledCredits = true;
        const expanded = Boolean(creditsPanel.hidden);
        creditsPanel.hidden = !expanded;
        creditsShell.classList.toggle("is-expanded", expanded);
        creditsToggle.setAttribute("aria-expanded", String(expanded));
        if (expanded) syncTierLinkage();
      });

      creditsShell.append(creditsToggle, creditsPanel);

      if (resolvedRemoteUrl) {
        void fetchRemoteSponsorCredits(resolvedRemoteUrl, context.signal, options.fetchImpl).then(
          (remoteCredits) => {
            if (disposed || context.signal.aborted || !remoteCredits) return;
            if (creditsFingerprint(remoteCredits) === creditsFingerprint(activeCredits)) return;
            renderCredits(remoteCredits);
          },
        );
      }

      // ================= Compact Commercial Sponsorship Shell =================
      const commercialShell = document.createElement("section");
      commercialShell.className = "sponsor-shell sponsor-commercial-shell";

      const commercialPanel = document.createElement("div");
      commercialPanel.className = "sponsor-panel sponsor-commercial-panel";

      const commercialLead = document.createElement("div");
      commercialLead.className = "sponsor-commercial-lead";

      const commercialIcon = document.createElement("span");
      commercialIcon.className = "sponsor-commercial-icon";
      commercialIcon.setAttribute("aria-hidden", "true");
      commercialIcon.append(createRendererSettingsIcon("handshake", 15));

      const commercialText = document.createElement("div");
      commercialText.className = "sponsor-commercial-text";

      const commercialTitle = document.createElement("h3");
      commercialTitle.className = "sponsor-card-title";
      commercialTitle.textContent = copy.commercialTitle;

      const commercialDesc = document.createElement("p");
      commercialDesc.className = "sponsor-commercial-desc";
      commercialDesc.textContent = copy.commercialDescription;

      commercialText.append(commercialTitle, commercialDesc);
      commercialLead.append(commercialIcon, commercialText);

      type ContactChannel = "email" | "wechat";
      let activeChannel: ContactChannel = "email";

      const contactSection = document.createElement("div");
      contactSection.className = "sponsor-contact-section";

      const channelSwitch = document.createElement("div");
      channelSwitch.className = "sponsor-channel-switch";
      channelSwitch.setAttribute("role", "tablist");
      channelSwitch.setAttribute("aria-label", copy.contactChannelAriaLabel);
      channelSwitch.style.setProperty("--sp-channel-index", "0");

      const channelIndicator = document.createElement("span");
      channelIndicator.className = "sponsor-channel-indicator";
      channelIndicator.setAttribute("aria-hidden", "true");
      channelSwitch.append(channelIndicator);

      const emailTab = document.createElement("button");
      emailTab.type = "button";
      emailTab.className = "sponsor-channel-tab is-active";
      emailTab.dataset.contactChannel = "email";
      emailTab.setAttribute("role", "tab");
      emailTab.setAttribute("aria-selected", "true");
      const emailTabLabel = document.createElement("span");
      emailTabLabel.textContent = copy.contactEmailTab;
      emailTab.append(createMailBadgeIcon(document, 13), emailTabLabel);

      const wechatTab = document.createElement("button");
      wechatTab.type = "button";
      wechatTab.className = "sponsor-channel-tab";
      wechatTab.dataset.contactChannel = "wechat";
      wechatTab.setAttribute("role", "tab");
      wechatTab.setAttribute("aria-selected", "false");
      const wechatTabLabel = document.createElement("span");
      wechatTabLabel.textContent = copy.contactWechatTab;
      wechatTab.append(createWechatBadgeIcon(document, 13), wechatTabLabel);

      channelSwitch.append(emailTab, wechatTab);

      const copyBar = document.createElement("div");
      copyBar.className = "sponsor-copy-bar";

      const contactValue = document.createElement("code");
      contactValue.className = "sponsor-contact-id";
      contactValue.textContent = copy.contactEmailAddress;

      const copyButton = document.createElement("button");
      copyButton.type = "button";
      copyButton.className = "sponsor-copy-btn";

      const renderCopyButton = (copied: boolean): void => {
        const label = document.createElement("span");
        label.textContent = copied ? copy.copiedButton : copy.copyButton;
        copyButton.replaceChildren(
          createRendererSettingsIcon(copied ? "check-mark" : "copy", 13),
          label,
        );
        copyButton.classList.toggle("is-copied", copied);
      };
      renderCopyButton(false);

      const copyStatus = document.createElement("p");
      copyStatus.className = "sponsor-copy-status";
      copyStatus.setAttribute("role", "status");
      copyStatus.hidden = true;

      const activeContactValue = (): string =>
        activeChannel === "email" ? copy.contactEmailAddress : copy.contactWechatId;

      const selectChannel = (next: ContactChannel): void => {
        if (activeChannel === next) return;
        activeChannel = next;
        const isEmail = next === "email";
        channelSwitch.style.setProperty("--sp-channel-index", isEmail ? "0" : "1");
        emailTab.classList.toggle("is-active", isEmail);
        emailTab.setAttribute("aria-selected", String(isEmail));
        wechatTab.classList.toggle("is-active", !isEmail);
        wechatTab.setAttribute("aria-selected", String(!isEmail));
        contactValue.textContent = activeContactValue();
        copyStatus.hidden = true;
        if (copyTimer !== undefined) {
          clearTimeout(copyTimer);
          copyTimer = undefined;
        }
        renderCopyButton(false);
      };

      emailTab.addEventListener("click", () => selectChannel("email"));
      wechatTab.addEventListener("click", () => selectChannel("wechat"));

      copyButton.addEventListener("click", () => {
        copyStatus.hidden = true;
        void copyTextToClipboard(document, activeContactValue()).then((ok) => {
          if (context.signal.aborted || disposed) return;
          if (!ok) {
            copyStatus.textContent = copy.copyFailedHint;
            copyStatus.hidden = false;
            return;
          }
          renderCopyButton(true);
          if (copyTimer !== undefined) clearTimeout(copyTimer);
          copyTimer = setTimeout(() => {
            copyTimer = undefined;
            if (!context.signal.aborted && !disposed) renderCopyButton(false);
          }, COPIED_FEEDBACK_MS);
        });
      });

      copyBar.append(contactValue, copyButton);
      contactSection.append(channelSwitch, copyBar, copyStatus);

      const commercialRow = document.createElement("div");
      commercialRow.className = "sponsor-commercial-row";
      commercialRow.append(commercialLead, contactSection);

      commercialPanel.append(commercialRow);

      const thanksFoot = document.createElement("p");
      thanksFoot.className = "sponsor-thanks-foot";
      const thanksHeart = document.createElement("span");
      thanksHeart.className = "sponsor-thanks-heart";
      thanksHeart.setAttribute("aria-hidden", "true");
      thanksHeart.append(createRendererSettingsIcon("heart", 12));
      const thanksText = document.createElement("span");
      thanksText.textContent = copy.thanksFooter;
      thanksFoot.append(thanksHeart, thanksText);

      commercialShell.append(commercialPanel, thanksFoot);

      page.append(header, heroShell, creditsShell, commercialShell);
      context.content.append(page);

      // ================= Interactive Cost-Gauge & Tier-Ledger Hover Linkages =================
      const cleanups: Array<() => void> = [];
      if (typeof ResizeObserver === "function") {
        const resizeObserver = new ResizeObserver(() => {
          syncTierLinkage();
        });
        resizeObserver.observe(tierLegend);
        cleanups.push(() => resizeObserver.disconnect());
      }
      for (const node of costNodes) {
        const enter = (): void => {
          focusedCostId = node.item.id;
          syncCostFocus();
        };
        const leave = (): void => {
          if (focusedCostId === node.item.id) {
            focusedCostId = null;
            syncCostFocus();
          }
        };
        node.root.addEventListener("mouseenter", enter);
        node.root.addEventListener("mouseleave", leave);
        cleanups.push(() => {
          node.root.removeEventListener("mouseenter", enter);
          node.root.removeEventListener("mouseleave", leave);
        });
      }

      for (const [tierId, btn] of tierButtons) {
        const enter = (): void => {
          hoveredTier = tierId;
          syncTierLinkage();
        };
        const leave = (): void => {
          if (hoveredTier === tierId) {
            hoveredTier = null;
            syncTierLinkage();
          }
        };
        const click = (): void => {
          lockedTier = lockedTier === tierId ? null : tierId;
          syncTierLinkage();
        };
        btn.addEventListener("mouseenter", enter);
        btn.addEventListener("mouseleave", leave);
        btn.addEventListener("focus", enter);
        btn.addEventListener("blur", leave);
        btn.addEventListener("click", click);
        cleanups.push(() => {
          btn.removeEventListener("mouseenter", enter);
          btn.removeEventListener("mouseleave", leave);
          btn.removeEventListener("focus", enter);
          btn.removeEventListener("blur", leave);
          btn.removeEventListener("click", click);
        });
      }

      return () => {
        disposed = true;
        for (const cleanup of cleanups) cleanup();
        if (copyTimer !== undefined) {
          clearTimeout(copyTimer);
          copyTimer = undefined;
        }
      };
    },
  });
}
