import sponsorWechatQrUrl from "../assets/sponsor-wechat.png";
import { createRendererColoredBrandMark } from "../renderer-brand-mark.js";
import type { RendererSettingsPageDefinition, RendererSettingsPageMountContext } from "./core.js";
import { createGitHubStarControl, type GitHubStarClient } from "./github-star-control.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";
import {
  SPONSOR_CREDITS,
  type SponsorCostItem,
  type SponsorCreditEntry,
} from "./sponsor-messages.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const COPIED_FEEDBACK_MS = 2000;
const BURST_LINKED_MS = 2600;
const CHEER_WAVE_STEP_MS = 120;
const CHEER_WAVE_DURATION_MS = 840;
const PARTICLE_CLEANUP_MS = 1350;

const COMET_TAIL_LENGTH = 76;
const AMBIENT_TRAVEL_SECONDS = 1.05;
const AMBIENT_CYCLE_SECONDS = 4.6;
const AMBIENT_DEPARTURES = [0.16, 0.56, 0.96] as const;

const LINKED_TRAVEL_SECONDS = 0.78;
const LINKED_WAVE_SECONDS = 1.38;
const LINKED_DEPARTURES = [0.0, 0.04, 0.08] as const;

const ARRIVAL_ENERGIZE_SECONDS = 1.35;
const RIPPLE_SECONDS = 0.85;

interface WireNodes {
  readonly costId: SponsorCostItem["id"];
  readonly grad: SVGLinearGradientElement;
  readonly grp: SVGGElement;
  readonly base: SVGPathElement;
  readonly comet: SVGPathElement;
  readonly halo: SVGCircleElement;
  readonly head: SVGCircleElement;
  length: number;
}

interface CostCardNodes {
  readonly costId: SponsorCostItem["id"];
  readonly root: HTMLLIElement;
  readonly inDot: HTMLSpanElement;
  readonly ripple: HTMLSpanElement;
}

type ParticleKind = "heart" | "sparkle" | "dot";

interface ParticleSpec {
  readonly kind: ParticleKind;
  readonly tx: number;
  readonly ty: number;
  readonly size: number;
  readonly rot: number;
  readonly delay: number;
  readonly dur: number;
  readonly scale: number;
  readonly color: string;
}

const PARTICLE_PRESETS: readonly ParticleSpec[] = Object.freeze([
  {
    kind: "heart",
    tx: -68,
    ty: -62,
    size: 13,
    rot: -22,
    delay: 0,
    dur: 1120,
    scale: 1.08,
    color: "light-dark(#e11d48, #fb7185)",
  },
  {
    kind: "sparkle",
    tx: -46,
    ty: -82,
    size: 14,
    rot: 26,
    delay: 25,
    dur: 1160,
    scale: 1.12,
    color: "light-dark(#d97706, #fbbf24)",
  },
  {
    kind: "dot",
    tx: -26,
    ty: -68,
    size: 7,
    rot: 0,
    delay: 10,
    dur: 980,
    scale: 1,
    color: "light-dark(#ea580c, #fdba74)",
  },
  {
    kind: "heart",
    tx: -10,
    ty: -92,
    size: 15,
    rot: -12,
    delay: 40,
    dur: 1200,
    scale: 1.15,
    color: "light-dark(#f43f5e, #fda4af)",
  },
  {
    kind: "sparkle",
    tx: 16,
    ty: -88,
    size: 13,
    rot: -28,
    delay: 15,
    dur: 1140,
    scale: 1.06,
    color: "light-dark(#d97706, #fde047)",
  },
  {
    kind: "dot",
    tx: 34,
    ty: -66,
    size: 8,
    rot: 0,
    delay: 30,
    dur: 1020,
    scale: 1,
    color: "light-dark(#e11d48, #fb7185)",
  },
  {
    kind: "heart",
    tx: 54,
    ty: -76,
    size: 13,
    rot: 20,
    delay: 20,
    dur: 1150,
    scale: 1.05,
    color: "light-dark(#e11d48, #fb7185)",
  },
  {
    kind: "sparkle",
    tx: 74,
    ty: -54,
    size: 12,
    rot: 35,
    delay: 45,
    dur: 1080,
    scale: 1.04,
    color: "light-dark(#b45309, #fbbf24)",
  },
  {
    kind: "dot",
    tx: -76,
    ty: -28,
    size: 7,
    rot: 0,
    delay: 35,
    dur: 960,
    scale: 0.96,
    color: "light-dark(#d97706, #fbbf24)",
  },
  {
    kind: "sparkle",
    tx: -54,
    ty: -36,
    size: 11,
    rot: -32,
    delay: 50,
    dur: 1040,
    scale: 1,
    color: "light-dark(#e11d48, #fda4af)",
  },
  {
    kind: "dot",
    tx: 4,
    ty: -54,
    size: 6,
    rot: 0,
    delay: 0,
    dur: 940,
    scale: 1.1,
    color: "light-dark(#d97706, #fde68a)",
  },
  {
    kind: "heart",
    tx: 42,
    ty: -38,
    size: 11,
    rot: 16,
    delay: 55,
    dur: 1060,
    scale: 0.98,
    color: "light-dark(#f43f5e, #fb7185)",
  },
  {
    kind: "dot",
    tx: 72,
    ty: -22,
    size: 7,
    rot: 0,
    delay: 30,
    dur: 980,
    scale: 0.95,
    color: "light-dark(#ea580c, #fdba74)",
  },
  {
    kind: "sparkle",
    tx: -18,
    ty: -42,
    size: 10,
    rot: 18,
    delay: 60,
    dur: 1000,
    scale: 0.95,
    color: "light-dark(#d97706, #fbbf24)",
  },
]);

let gradientUidCounter = 0;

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
    "stroke-width": "2",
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

function createChevronDownIcon(doc: Document, size = 14): SVGSVGElement {
  const svg = createSvgElement(doc, "svg", {
    viewBox: "0 0 24 24",
    width: String(size),
    height: String(size),
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  });
  svg.classList.add("codexhost-settings-icon", "sponsor-credits-chevron");
  svg.append(createSvgElement(doc, "path", { d: "m6 9 6 6 6-6" }));
  return svg;
}

function createCoffeeCupIcon(doc: Document, size = 14): SVGSVGElement {
  const svg = createSvgElement(doc, "svg", {
    viewBox: "0 0 24 24",
    width: String(size),
    height: String(size),
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  });
  svg.classList.add("codexhost-settings-icon");
  for (const d of [
    "M10 2v2",
    "M14 2v2",
    "M16 8a1 1 0 0 1 1 1v8a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1h14a4 4 0 1 1 0 8h-1",
    "M6 2v2",
  ]) {
    svg.append(createSvgElement(doc, "path", { d }));
  }
  return svg;
}

function createParticleSvg(doc: Document, kind: ParticleKind): SVGSVGElement {
  const svg = createSvgElement(doc, "svg", { viewBox: "0 0 16 16", "aria-hidden": "true" });
  if (kind === "heart") {
    svg.append(
      createSvgElement(doc, "path", {
        d: "M8 13.7s-5.1-3.1-6.2-6.1C1 5.4 2.4 3.2 4.7 3.2c1.4 0 2.6.8 3.3 2 .7-1.2 1.9-2 3.3-2 2.3 0 3.7 2.2 2.9 4.4-1.1 3-6.2 6.1-6.2 6.1z",
        fill: "currentColor",
      }),
    );
    return svg;
  }
  if (kind === "sparkle") {
    svg.append(
      createSvgElement(doc, "path", {
        d: "M8 1.2 9.7 6.3 14.8 8 9.7 9.7 8 14.8 6.3 9.7 1.2 8 6.3 6.3 8 1.2z",
        fill: "currentColor",
      }),
    );
    return svg;
  }
  svg.append(createSvgElement(doc, "circle", { cx: "8", cy: "8", r: "5.2", fill: "currentColor" }));
  return svg;
}

function cubicEaseInOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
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

function createStarInlineGroup(
  document: Document,
  messages: RendererSettingsMessages,
  client: GitHubStarClient | null,
  signal: AbortSignal,
  label: string,
  punctuation: string,
  onInteract: () => void,
): HTMLSpanElement {
  const group = document.createElement("span");
  group.className = "sponsor-star-inline";
  const control = createGitHubStarControl(document, messages, client, signal, {
    inline: true,
    label,
    starredLabel: label,
  });
  control.addEventListener("click", onInteract);
  group.append(control, punctuation);
  return group;
}

function createHubDialSvg(doc: Document): {
  svg: SVGSVGElement;
  outerRingGroup: SVGGElement;
  innerRingGroup: SVGGElement;
} {
  const svg = createSvgElement(doc, "svg", {
    class: "sponsor-hub-svg",
    viewBox: "0 0 112 112",
    "aria-hidden": "true",
  });
  const cx = 56;
  const cy = 56;

  const outerRingGroup = createSvgElement(doc, "g");
  const tickCount = 36;
  for (let i = 0; i < tickCount; i++) {
    const angle = (i * 360) / tickCount;
    const rad = (angle * Math.PI) / 180;
    const isMajor = i % 3 === 0;
    const rInner = isMajor ? 47.5 : 49.5;
    const rOuter = 53.5;
    outerRingGroup.append(
      createSvgElement(doc, "line", {
        class: isMajor ? "sponsor-hub-tick sponsor-hub-tick--major" : "sponsor-hub-tick",
        x1: (cx + rInner * Math.cos(rad)).toFixed(2),
        y1: (cy + rInner * Math.sin(rad)).toFixed(2),
        x2: (cx + rOuter * Math.cos(rad)).toFixed(2),
        y2: (cy + rOuter * Math.sin(rad)).toFixed(2),
      }),
    );
  }

  const arcRadius = 43.5;
  const arcSpecs: ReadonlyArray<{ cls: string; startDeg: number; sweepDeg: number }> = [
    { cls: "sponsor-hub-arc sponsor-hub-arc--blue", startDeg: -38, sweepDeg: 46 },
    { cls: "sponsor-hub-arc sponsor-hub-arc--violet", startDeg: 82, sweepDeg: 46 },
    { cls: "sponsor-hub-arc sponsor-hub-arc--teal", startDeg: 202, sweepDeg: 46 },
  ];
  for (const spec of arcSpecs) {
    const startRad = (spec.startDeg * Math.PI) / 180;
    const endRad = ((spec.startDeg + spec.sweepDeg) * Math.PI) / 180;
    outerRingGroup.append(
      createSvgElement(doc, "path", {
        class: spec.cls,
        d: `M${(cx + arcRadius * Math.cos(startRad)).toFixed(2)} ${(cy + arcRadius * Math.sin(startRad)).toFixed(2)} A${arcRadius} ${arcRadius} 0 0 1 ${(cx + arcRadius * Math.cos(endRad)).toFixed(2)} ${(cy + arcRadius * Math.sin(endRad)).toFixed(2)}`,
      }),
    );
  }

  const innerRingGroup = createSvgElement(doc, "g");
  innerRingGroup.append(
    createSvgElement(doc, "circle", {
      class: "sponsor-hub-orbit",
      cx: String(cx),
      cy: String(cy),
      r: "35.5",
    }),
  );

  svg.append(outerRingGroup, innerRingGroup);
  return { svg, outerRingGroup, innerRingGroup };
}

function createCostNode(document: Document, item: SponsorCostItem): CostCardNodes {
  const row = document.createElement("li");
  row.className = "sponsor-cost-node";
  row.dataset.costId = item.id;

  const sweep = document.createElement("span");
  sweep.className = "sponsor-cost-sweep";
  sweep.setAttribute("aria-hidden", "true");

  const inDot = document.createElement("span");
  inDot.className = "sponsor-cost-in-dot";
  inDot.setAttribute("aria-hidden", "true");

  const iconWrap = document.createElement("span");
  iconWrap.className = "sponsor-cost-icon-wrap";
  iconWrap.setAttribute("aria-hidden", "true");

  const ripple = document.createElement("span");
  ripple.className = "sponsor-cost-ripple";
  ripple.setAttribute("aria-hidden", "true");

  iconWrap.append(ripple, createRendererSettingsIcon(item.icon, 16));

  const body = document.createElement("div");
  body.className = "sponsor-cost-body";

  const title = document.createElement("span");
  title.className = "sponsor-cost-title";
  title.textContent = item.title;

  const desc = document.createElement("p");
  desc.className = "sponsor-cost-desc";
  desc.textContent = item.description;

  body.append(title, desc);
  row.append(sweep, inDot, iconWrap, body);
  return { costId: item.id, root: row, inDot, ripple };
}

export function createSponsorSettingsPage(
  messages: RendererSettingsMessages,
  getClient: () => GitHubStarClient | null = () => null,
  credits: readonly SponsorCreditEntry[] = SPONSOR_CREDITS,
): RendererSettingsPageDefinition {
  const copy = messages.sponsor;
  return Object.freeze({
    id: "sponsor",
    label: messages.pageLabels.sponsor,
    icon: "heart",
    mount(context: RendererSettingsPageMountContext) {
      const document = context.content.ownerDocument;
      const ownerWindow = document.defaultView;
      const uid = ++gradientUidCounter;
      let disposed = false;
      let copyTimer: ReturnType<typeof setTimeout> | undefined;
      let burstTimer: ReturnType<typeof setTimeout> | undefined;
      const activeTimers = new Set<ReturnType<typeof setTimeout>>();

      const schedule = (fn: () => void, ms: number): void => {
        const timer = setTimeout(() => {
          activeTimers.delete(timer);
          if (!disposed && !context.signal.aborted) fn();
        }, ms);
        activeTimers.add(timer);
      };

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

      // ================= Upper Zone: Hero + 1 -> 3 Open-Source Energy Topology =================
      const heroCard = document.createElement("section");
      heroCard.className = "sponsor-hero-card";

      const heroHead = document.createElement("div");
      heroHead.className = "sponsor-hero-head";

      const heroTitleRow = document.createElement("div");
      heroTitleRow.className = "sponsor-hero-title-row";

      const heroIcon = document.createElement("span");
      heroIcon.className = "sponsor-hero-icon";
      heroIcon.setAttribute("aria-hidden", "true");
      heroIcon.append(createRendererSettingsIcon("heart", 17));

      const heroTitle = document.createElement("h2");
      heroTitle.className = "sponsor-hero-title";
      heroTitle.textContent = copy.heroTitle;

      heroTitleRow.append(heroIcon, heroTitle);

      let hoverSources = 0;
      let burstActive = false;
      let hoveredLaneIndex: number | null = null;
      let linkedActive = false;
      let linkedElapsed = 0;

      const syncLinkedState = (): void => {
        const nextLinked = hoverSources > 0 || burstActive;
        if (nextLinked && !linkedActive) {
          linkedElapsed = 0;
        }
        linkedActive = nextLinked;
        page.classList.toggle("is-linked", linkedActive);
      };

      const triggerSurgeBurst = (): void => {
        if (disposed) return;
        burstActive = true;
        linkedElapsed = 0;
        syncLinkedState();
        if (burstTimer !== undefined) clearTimeout(burstTimer);
        burstTimer = setTimeout(() => {
          burstTimer = undefined;
          if (disposed) return;
          burstActive = false;
          syncLinkedState();
        }, BURST_LINKED_MS);
      };

      // Two-line balanced intro
      const intro = document.createElement("div");
      intro.className = "sponsor-hero-intro";

      const introLine1 = document.createElement("p");
      introLine1.className = "sponsor-hero-intro-line";
      introLine1.textContent = copy.introLine1;

      const introLine2 = document.createElement("p");
      introLine2.className = "sponsor-hero-intro-line";
      introLine2.append(
        copy.introLine2BeforeStar,
        createStarInlineGroup(
          document,
          messages,
          getClient(),
          context.signal,
          copy.introStarLabel,
          copy.introStarPunctuation,
          triggerSurgeBurst,
        ),
        copy.introLine2AfterStar,
      );

      intro.append(introLine1, introLine2);
      heroHead.append(heroTitleRow, intro);

      const costsSection = document.createElement("div");
      costsSection.className = "sponsor-costs-section";

      const costsHeading = document.createElement("h3");
      costsHeading.className = "sponsor-costs-heading";
      costsHeading.textContent = copy.costsHeading;

      const topology = document.createElement("div");
      topology.className = "sponsor-topology";

      const wiresSvg = createSvgElement(document, "svg", {
        class: "sponsor-wires",
        "aria-hidden": "true",
      });
      const wireDefs = createSvgElement(document, "defs");
      wiresSvg.append(wireDefs);

      const hubCol = document.createElement("div");
      hubCol.className = "sponsor-hub-col";

      const hubStage = document.createElement("div");
      hubStage.className = "sponsor-hub-stage";

      const hubAura = document.createElement("div");
      hubAura.className = "sponsor-hub-aura";
      hubAura.setAttribute("aria-hidden", "true");

      const { svg: dialSvg, outerRingGroup, innerRingGroup } = createHubDialSvg(document);

      const hubCore = document.createElement("div");
      hubCore.className = "sponsor-hub-core";
      hubCore.setAttribute("aria-hidden", "true");

      const hubHeart = document.createElement("span");
      hubHeart.className = "sponsor-hub-heart";
      hubHeart.append(createRendererSettingsIcon("heart", 22));
      hubCore.append(hubHeart);

      const hubOutDot = document.createElement("span");
      hubOutDot.className = "sponsor-hub-out-dot";
      hubOutDot.setAttribute("aria-hidden", "true");

      hubStage.append(hubAura, dialSvg, hubCore, hubOutDot);

      const hubBrand = document.createElement("div");
      hubBrand.className = "sponsor-hub-brand";
      const hubBrandName = document.createElement("span");
      hubBrandName.className = "sponsor-hub-brand-name";
      hubBrandName.textContent = "CodexHost";
      hubBrand.append(createRendererColoredBrandMark(document, 15), hubBrandName);

      hubCol.append(hubStage, hubBrand);

      const costsList = document.createElement("ul");
      costsList.className = "sponsor-cost-list";
      const costNodes: CostCardNodes[] = [];
      const wires: WireNodes[] = [];

      for (let index = 0; index < copy.costItems.length; index++) {
        const item = copy.costItems[index];
        if (!item) continue;
        const node = createCostNode(document, item);
        costNodes.push(node);
        costsList.append(node.root);

        const gradId = `sp-comet-grad-${uid}-${index}`;
        const grad = createSvgElement(document, "linearGradient", {
          id: gradId,
          gradientUnits: "userSpaceOnUse",
        });
        grad.append(
          createSvgElement(document, "stop", { offset: "0%", class: "sponsor-wire-stop--tail" }),
          createSvgElement(document, "stop", { offset: "62%", class: "sponsor-wire-stop--mid" }),
          createSvgElement(document, "stop", { offset: "100%", class: "sponsor-wire-stop--head" }),
        );
        wireDefs.append(grad);

        const grp = createSvgElement(document, "g", {
          class: "sponsor-wire",
          "data-cost-id": item.id,
        });
        const base = createSvgElement(document, "path", { class: "sponsor-wire-base" });
        const comet = createSvgElement(document, "path", {
          class: "sponsor-wire-comet",
          stroke: `url(#${gradId})`,
          opacity: "0",
        });
        const halo = createSvgElement(document, "circle", {
          class: "sponsor-wire-halo",
          r: "8.5",
          opacity: "0",
        });
        const head = createSvgElement(document, "circle", {
          class: "sponsor-wire-head",
          r: "3",
          opacity: "0",
        });
        grp.append(base, comet, halo, head);
        wiresSvg.append(grp);
        wires.push({ costId: item.id, grad, grp, base, comet, halo, head, length: 0 });
      }

      topology.append(wiresSvg, hubCol, costsList);
      costsSection.append(costsHeading, topology);
      heroCard.append(heroHead, costsSection);

      // ================= Lower Zone: WeChat Reward Card + Commercial Contact & Coffee Cheer =================
      const channelsGrid = document.createElement("div");
      channelsGrid.className = "sponsor-channels-grid";

      const personalCard = document.createElement("section");
      personalCard.className = "sponsor-qr-card";

      const personalBadge = document.createElement("span");
      personalBadge.className = "sponsor-wechat-badge";
      const personalBadgeText = document.createElement("span");
      personalBadgeText.textContent = copy.personalBadge;
      personalBadge.append(createWechatBadgeIcon(document, 13), personalBadgeText);

      const qrStage = document.createElement("div");
      qrStage.className = "sponsor-qr-stage";

      const qrFrame = document.createElement("div");
      qrFrame.className = "sponsor-qr-frame";
      const qrImage = document.createElement("img");
      qrImage.src = sponsorWechatQrUrl;
      qrImage.alt = copy.personalQrAlt;
      qrImage.width = 124;
      qrImage.height = 124;
      qrImage.decoding = "async";
      qrImage.className = "sponsor-qr-image";
      qrFrame.append(qrImage);
      qrStage.append(qrFrame);

      const personalHint = document.createElement("p");
      personalHint.className = "sponsor-qr-hint";
      personalHint.textContent = copy.personalHint;

      personalCard.append(personalBadge, qrStage, personalHint);

      const commercialCard = document.createElement("section");
      commercialCard.className = "sponsor-commercial-card";

      const commercialTop = document.createElement("div");
      commercialTop.className = "sponsor-commercial-top";

      const commercialHeader = document.createElement("div");
      commercialHeader.className = "sponsor-commercial-header";

      const commercialIcon = document.createElement("span");
      commercialIcon.className = "sponsor-commercial-icon";
      commercialIcon.setAttribute("aria-hidden", "true");
      commercialIcon.append(createRendererSettingsIcon("handshake", 16));

      const commercialTitle = document.createElement("h3");
      commercialTitle.className = "sponsor-card-title";
      commercialTitle.textContent = copy.commercialTitle;

      commercialHeader.append(commercialIcon, commercialTitle);

      const commercialDesc = document.createElement("p");
      commercialDesc.className = "sponsor-commercial-desc";
      commercialDesc.textContent = copy.commercialDescription;

      // Sleek channel switcher (Email / WeChat) + Kettu-style single-line recessed copy bar
      type ContactChannel = "email" | "wechat";
      let activeChannel: ContactChannel = "email";

      const contactSection = document.createElement("div");
      contactSection.className = "sponsor-contact-section";

      const channelSwitch = document.createElement("div");
      channelSwitch.className = "sponsor-channel-switch";
      channelSwitch.setAttribute("role", "tablist");
      channelSwitch.setAttribute("aria-label", copy.contactChannelAriaLabel);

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
        triggerSurgeBurst();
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

      commercialTop.append(commercialHeader, commercialDesc, contactSection);

      // Footer thanks + interactive coffee cheer button
      const thanksRow = document.createElement("div");
      thanksRow.className = "sponsor-thanks-row";

      const thanksCopy = document.createElement("div");
      thanksCopy.className = "sponsor-thanks-copy";
      const thanksHeart = document.createElement("span");
      thanksHeart.className = "sponsor-thanks-heart";
      thanksHeart.setAttribute("aria-hidden", "true");
      thanksHeart.append(createRendererSettingsIcon("heart", 14));
      const thanksText = document.createElement("span");
      thanksText.textContent = copy.thanksFooter;
      thanksCopy.append(thanksHeart, thanksText);

      const cheerWrap = document.createElement("div");
      cheerWrap.className = "sponsor-cheer-wrap";

      const particleLayer = document.createElement("div");
      particleLayer.className = "sponsor-particle-layer";
      particleLayer.setAttribute("aria-hidden", "true");

      const cheerButton = document.createElement("button");
      cheerButton.type = "button";
      cheerButton.className = "sponsor-cheer-btn";
      cheerButton.setAttribute("aria-label", copy.cheerAriaLabel);

      const cheerIconWrap = document.createElement("span");
      cheerIconWrap.className = "sponsor-cheer-icon";
      cheerIconWrap.setAttribute("aria-hidden", "true");
      cheerIconWrap.append(createCoffeeCupIcon(document, 14));

      const cheerLabel = document.createElement("span");
      cheerLabel.textContent = copy.cheerIdleLabel;

      const cheerCountEl = document.createElement("span");
      cheerCountEl.className = "sponsor-cheer-count";
      cheerCountEl.hidden = true;

      cheerButton.append(cheerIconWrap, cheerLabel, cheerCountEl);
      cheerWrap.append(particleLayer, cheerButton);

      let cheerCount = 0;

      const spawnCheerParticles = (): void => {
        const ripple = document.createElement("span");
        ripple.className = "sponsor-cheer-ripple";
        particleLayer.append(ripple);
        schedule(() => ripple.remove(), 750);

        for (const spec of PARTICLE_PRESETS) {
          const jitterX = (Math.random() - 0.5) * 14;
          const jitterY = (Math.random() - 0.5) * 10;
          const particle = document.createElement("span");
          particle.className = "sponsor-particle";
          particle.style.setProperty("--tx", `${(spec.tx + jitterX).toFixed(1)}px`);
          particle.style.setProperty("--ty", `${(spec.ty + jitterY).toFixed(1)}px`);
          particle.style.setProperty("--p-size", `${spec.size}px`);
          particle.style.setProperty("--p-rot", `${spec.rot}deg`);
          particle.style.setProperty("--p-delay", `${spec.delay}ms`);
          particle.style.setProperty("--p-dur", `${spec.dur}ms`);
          particle.style.setProperty("--p-scale", String(spec.scale));
          particle.style.setProperty("--p-color", spec.color);
          particle.append(createParticleSvg(document, spec.kind));
          particleLayer.append(particle);
          schedule(() => particle.remove(), PARTICLE_CLEANUP_MS);
        }
      };

      const triggerCostWave = (): void => {
        for (let index = 0; index < costNodes.length; index++) {
          const node = costNodes[index];
          if (!node) continue;
          schedule(() => {
            node.root.classList.remove("is-wave-lit");
            void node.root.offsetWidth;
            node.root.classList.add("is-wave-lit");
            schedule(() => node.root.classList.remove("is-wave-lit"), CHEER_WAVE_DURATION_MS);
          }, index * CHEER_WAVE_STEP_MS);
        }
      };

      cheerButton.addEventListener("click", () => {
        cheerCount += 1;
        cheerButton.classList.add("is-active");
        cheerLabel.textContent = copy.cheerActivePrefix;
        cheerCountEl.textContent = `×${cheerCount}`;
        cheerCountEl.hidden = false;

        cheerButton.classList.remove("is-bouncing");
        cheerCountEl.classList.remove("is-popping");
        heroCard.classList.remove("is-cheered");
        void cheerButton.offsetWidth;
        cheerButton.classList.add("is-bouncing");
        cheerCountEl.classList.add("is-popping");
        heroCard.classList.add("is-cheered");

        schedule(() => cheerButton.classList.remove("is-bouncing"), 520);
        schedule(() => cheerCountEl.classList.remove("is-popping"), 420);
        schedule(() => heroCard.classList.remove("is-cheered"), 620);

        spawnCheerParticles();
        triggerCostWave();
        triggerSurgeBurst();
      });

      thanksRow.append(thanksCopy, cheerWrap);
      commercialCard.append(commercialTop, thanksRow);

      channelsGrid.append(personalCard, commercialCard);

      // ================= Collapsible Sponsor Credits Bar =================
      const creditsCard = document.createElement("section");
      creditsCard.className = "sponsor-credits-card";

      const creditsPanelId = `sponsor-credits-panel-${uid}`;
      const creditsToggle = document.createElement("button");
      creditsToggle.type = "button";
      creditsToggle.className = "sponsor-credits-toggle";
      creditsToggle.dataset.sponsorCreditsToggle = "true";
      creditsToggle.setAttribute("aria-expanded", "false");
      creditsToggle.setAttribute("aria-controls", creditsPanelId);

      const creditsTitleGroup = document.createElement("span");
      creditsTitleGroup.className = "sponsor-credits-title-group";

      const creditsIcon = document.createElement("span");
      creditsIcon.className = "sponsor-credits-icon";
      creditsIcon.setAttribute("aria-hidden", "true");
      creditsIcon.append(createRendererSettingsIcon("sparkles", 14));

      const creditsTitle = document.createElement("span");
      creditsTitle.className = "sponsor-credits-title";
      creditsTitle.textContent = copy.creditsTitle;

      const creditsSubtitle = document.createElement("span");
      creditsSubtitle.className = "sponsor-credits-subtitle";
      creditsSubtitle.textContent = copy.creditsSubtitle;

      creditsTitleGroup.append(creditsIcon, creditsTitle);
      if (credits.length > 0) {
        const creditsCount = document.createElement("span");
        creditsCount.className = "sponsor-credits-count";
        creditsCount.textContent = String(credits.length);
        creditsTitleGroup.append(creditsCount);
      }
      creditsTitleGroup.append(creditsSubtitle);

      creditsToggle.append(creditsTitleGroup, createChevronDownIcon(document, 14));

      const creditsPanel = document.createElement("div");
      creditsPanel.id = creditsPanelId;
      creditsPanel.className = "sponsor-credits-panel";
      creditsPanel.hidden = true;

      if (credits.length === 0) {
        const emptyHint = document.createElement("p");
        emptyHint.className = "sponsor-credits-empty";
        emptyHint.textContent = copy.creditsEmptyHint;
        creditsPanel.append(emptyHint);
      } else {
        const creditsList = document.createElement("ul");
        creditsList.className = "sponsor-credits-list";
        for (const entry of credits) {
          const item = document.createElement("li");
          item.className = "sponsor-credits-item";
          if (entry.github) {
            const link = document.createElement("a");
            link.className = "sponsor-credits-pill sponsor-credits-pill--link";
            link.href = `https://github.com/${encodeURIComponent(entry.github)}`;
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            link.textContent = entry.name || `@${entry.github}`;
            item.append(link);
          } else {
            const pill = document.createElement("span");
            pill.className = "sponsor-credits-pill";
            pill.textContent = entry.name;
            item.append(pill);
          }
          creditsList.append(item);
        }
        creditsPanel.append(creditsList);
      }

      creditsToggle.addEventListener("click", () => {
        const expanded = Boolean(creditsPanel.hidden);
        creditsPanel.hidden = !expanded;
        creditsCard.classList.toggle("is-expanded", expanded);
        creditsToggle.setAttribute("aria-expanded", String(expanded));
      });

      creditsCard.append(creditsToggle, creditsPanel);

      page.append(header, heroCard, channelsGrid, creditsCard);
      context.content.append(page);

      // ================= Linkage Event Listeners =================
      const cleanups: Array<() => void> = [];

      const bindHoverLink = (target: HTMLElement, onActiveChange?: (active: boolean) => void) => {
        let active = false;
        const enter = (): void => {
          if (active) return;
          active = true;
          hoverSources += 1;
          onActiveChange?.(true);
          syncLinkedState();
        };
        const leave = (): void => {
          if (!active) return;
          active = false;
          hoverSources = Math.max(0, hoverSources - 1);
          onActiveChange?.(false);
          syncLinkedState();
        };
        target.addEventListener("mouseenter", enter);
        target.addEventListener("mouseleave", leave);
        cleanups.push(() => {
          target.removeEventListener("mouseenter", enter);
          target.removeEventListener("mouseleave", leave);
        });
      };

      bindHoverLink(personalCard, (active) => personalCard.classList.toggle("is-active", active));
      bindHoverLink(commercialCard);

      for (let index = 0; index < costNodes.length; index++) {
        const node = costNodes[index];
        if (!node) continue;
        const enter = (): void => {
          hoveredLaneIndex = index;
        };
        const leave = (): void => {
          if (hoveredLaneIndex === index) hoveredLaneIndex = null;
        };
        node.root.addEventListener("mouseenter", enter);
        node.root.addEventListener("mouseleave", leave);
        cleanups.push(() => {
          node.root.removeEventListener("mouseenter", enter);
          node.root.removeEventListener("mouseleave", leave);
        });
      }

      // ================= Wire Geometry & Precision Anchor Alignment =================
      const layoutWires = (): void => {
        if (disposed || typeof topology.getBoundingClientRect !== "function") return;
        const frameRect = topology.getBoundingClientRect();
        if (!frameRect.width || !frameRect.height) return;

        wiresSvg.setAttribute("viewBox", `0 0 ${frameRect.width} ${frameRect.height}`);

        const relBox = (el: Element) => {
          const r = el.getBoundingClientRect();
          return {
            x: r.left - frameRect.left + r.width / 2,
            y: r.top - frameRect.top + r.height / 2,
            l: r.left - frameRect.left,
            r: r.right - frameRect.left,
            t: r.top - frameRect.top,
            b: r.bottom - frameRect.top,
          };
        };

        const vertical = ownerWindow?.getComputedStyle?.(topology)?.flexDirection === "column";
        const orig = relBox(hubOutDot);
        const startPt = vertical ? { x: orig.x, y: orig.b - 1 } : { x: orig.r - 1, y: orig.y };

        for (let index = 0; index < wires.length; index++) {
          const wire = wires[index];
          const node = costNodes[index];
          if (!wire || !node) continue;
          const dest = relBox(node.inDot);
          const endPt = vertical ? { x: dest.x, y: dest.t + 1 } : { x: dest.l + 1, y: dest.y };

          let d: string;
          if (!vertical) {
            const dx = Math.max(24, (endPt.x - startPt.x) * 0.54);
            d = `M${startPt.x.toFixed(2)} ${startPt.y.toFixed(2)} C${(startPt.x + dx).toFixed(2)} ${startPt.y.toFixed(2)} ${(endPt.x - dx).toFixed(2)} ${endPt.y.toFixed(2)} ${endPt.x.toFixed(2)} ${endPt.y.toFixed(2)}`;
          } else {
            const dy = Math.max(18, (endPt.y - startPt.y) * 0.54);
            d = `M${startPt.x.toFixed(2)} ${startPt.y.toFixed(2)} C${startPt.x.toFixed(2)} ${(startPt.y + dy).toFixed(2)} ${endPt.x.toFixed(2)} ${(endPt.y - dy).toFixed(2)} ${endPt.x.toFixed(2)} ${endPt.y.toFixed(2)}`;
          }

          wire.base.setAttribute("d", d);
          wire.comet.setAttribute("d", d);
          wire.length =
            typeof wire.base.getTotalLength === "function" ? wire.base.getTotalLength() : 0;
        }
      };

      const renderComet = (wire: WireNodes, progress: number, boost: boolean): void => {
        if (!wire.length || progress <= 0 || progress >= 1) {
          wire.comet.style.opacity = "0";
          wire.head.style.opacity = "0";
          wire.halo.style.opacity = "0";
          return;
        }
        const headDist = cubicEaseInOut(progress) * wire.length;
        const maxTail = boost ? COMET_TAIL_LENGTH * 1.18 : COMET_TAIL_LENGTH;
        const tailLen = Math.min(maxTail, headDist);
        if (tailLen < 0.8 || typeof wire.base.getPointAtLength !== "function") {
          wire.comet.style.opacity = "0";
          wire.head.style.opacity = "0";
          wire.halo.style.opacity = "0";
          return;
        }
        const tailPt = wire.base.getPointAtLength(headDist - tailLen);
        const headPt = wire.base.getPointAtLength(headDist);
        wire.comet.style.strokeDasharray = `${tailLen.toFixed(2)} ${(wire.length + maxTail).toFixed(2)}`;
        wire.comet.style.strokeDashoffset = String(-(headDist - tailLen));
        wire.grad.setAttribute("x1", tailPt.x.toFixed(2));
        wire.grad.setAttribute("y1", tailPt.y.toFixed(2));
        wire.grad.setAttribute("x2", headPt.x.toFixed(2));
        wire.grad.setAttribute("y2", headPt.y.toFixed(2));

        const fadeIn = progress < 0.08 ? progress / 0.08 : 1;
        const fadeOut = progress > 0.9 ? (1 - progress) / 0.1 : 1;
        const alpha = Math.min(fadeIn, fadeOut);
        wire.comet.style.opacity = alpha.toFixed(3);
        wire.head.style.opacity = alpha.toFixed(3);
        wire.halo.style.opacity = ((boost ? 0.28 : 0.19) * alpha).toFixed(3);
        wire.head.setAttribute("r", boost ? "3.4" : "2.9");
        wire.halo.setAttribute("r", boost ? "10" : "8");
        wire.head.setAttribute("cx", headPt.x.toFixed(2));
        wire.head.setAttribute("cy", headPt.y.toFixed(2));
        wire.halo.setAttribute("cx", headPt.x.toFixed(2));
        wire.halo.setAttribute("cy", headPt.y.toFixed(2));
      };

      const renderRipple = (el: HTMLSpanElement, progress: number, boost: boolean): void => {
        if (progress <= 0 || progress >= 1) {
          el.style.opacity = "0";
          el.style.transform = "scale(1)";
          return;
        }
        const eased = 1 - Math.pow(1 - progress, 2);
        const scale = 1 + eased * (boost ? 0.62 : 0.52);
        const opacity = (1 - eased) * (boost ? 0.72 : 0.56);
        el.style.opacity = opacity.toFixed(3);
        el.style.transform = `scale(${scale.toFixed(3)})`;
      };

      // ================= Animation Loop =================
      let ambientElapsed = 0.75;
      let outerAngle = 14;
      let innerAngle = -8;
      let currentSpeed = 12;
      let lastTimestamp = 0;
      let rafId: number | null = null;

      const renderStaticReducedMotion = (): void => {
        outerRingGroup.setAttribute("transform", "rotate(18 56 56)");
        innerRingGroup.setAttribute("transform", "rotate(-12 56 56)");
        for (let index = 0; index < wires.length; index++) {
          const wire = wires[index];
          const node = costNodes[index];
          if (!wire || !node) continue;
          renderComet(wire, -1, false);
          renderRipple(node.ripple, -1, false);
          wire.base.classList.add("is-lit");
          node.inDot.classList.add("is-lit");
          node.root.classList.remove("is-energized");
        }
      };

      const renderFrame = (dt: number): void => {
        if (wires.some((w) => w.length === 0)) {
          layoutWires();
        }

        const targetSpeed = linkedActive ? 74 : 11;
        currentSpeed += (targetSpeed - currentSpeed) * Math.min(1, dt * 6.5);
        outerAngle = (outerAngle + currentSpeed * dt) % 360;
        innerAngle = (innerAngle - currentSpeed * 0.58 * dt) % 360;
        outerRingGroup.setAttribute("transform", `rotate(${outerAngle.toFixed(2)} 56 56)`);
        innerRingGroup.setAttribute("transform", `rotate(${innerAngle.toFixed(2)} 56 56)`);

        if (linkedActive) {
          linkedElapsed = (linkedElapsed + dt) % LINKED_WAVE_SECONDS;

          for (let index = 0; index < wires.length; index++) {
            const wire = wires[index];
            const node = costNodes[index];
            const dep = LINKED_DEPARTURES[index] ?? 0;
            if (!wire || !node) continue;

            const prog = (linkedElapsed - dep) / LINKED_TRAVEL_SECONDS;
            renderComet(wire, prog, true);
            wire.base.classList.add("is-lit");
            node.inDot.classList.add("is-lit");
            node.root.classList.add("is-energized");

            const arr = dep + LINKED_TRAVEL_SECONDS;
            const sinceArr =
              linkedElapsed >= arr
                ? linkedElapsed - arr
                : linkedElapsed + (LINKED_WAVE_SECONDS - arr);
            renderRipple(node.ripple, sinceArr / RIPPLE_SECONDS, true);
          }

          hubStage.classList.add("is-pulse");
          hubOutDot.classList.add("is-pulse");
          return;
        }

        ambientElapsed = (ambientElapsed + dt) % AMBIENT_CYCLE_SECONDS;
        let dispatching = false;

        for (let index = 0; index < wires.length; index++) {
          const wire = wires[index];
          const node = costNodes[index];
          const dep = AMBIENT_DEPARTURES[index] ?? 0;
          if (!wire || !node) continue;

          const prog = (ambientElapsed - dep) / AMBIENT_TRAVEL_SECONDS;
          const isLaneHovered = hoveredLaneIndex === index;
          renderComet(wire, prog, isLaneHovered);

          if (ambientElapsed >= dep && ambientElapsed < dep + 0.32) {
            dispatching = true;
          }

          const arr = dep + AMBIENT_TRAVEL_SECONDS;
          const sinceArr = ambientElapsed - arr;
          const energized = isLaneHovered || (sinceArr >= 0 && sinceArr < ARRIVAL_ENERGIZE_SECONDS);
          const railLit =
            isLaneHovered || (ambientElapsed >= dep + 0.25 && ambientElapsed < arr + 1.65);

          wire.base.classList.toggle("is-lit", railLit);
          node.inDot.classList.toggle("is-lit", energized);
          node.root.classList.toggle("is-energized", energized);
          renderRipple(
            node.ripple,
            sinceArr >= 0 && sinceArr < RIPPLE_SECONDS ? sinceArr / RIPPLE_SECONDS : -1,
            false,
          );
        }

        hubStage.classList.toggle("is-pulse", dispatching);
        hubOutDot.classList.toggle("is-pulse", dispatching);
      };

      const reduceMotionQuery =
        typeof ownerWindow?.matchMedia === "function"
          ? ownerWindow.matchMedia("(prefers-reduced-motion: reduce)")
          : null;

      const stopLoop = (): void => {
        if (rafId !== null) {
          ownerWindow?.cancelAnimationFrame?.(rafId);
          rafId = null;
        }
      };

      const tick = (timestamp: number): void => {
        if (disposed) return;
        const dt = lastTimestamp ? Math.min(0.08, (timestamp - lastTimestamp) / 1000) : 0;
        lastTimestamp = timestamp;
        renderFrame(dt);
        if (ownerWindow?.requestAnimationFrame) {
          rafId = ownerWindow.requestAnimationFrame(tick);
        }
      };

      const startLoop = (): void => {
        if (disposed) return;
        stopLoop();
        lastTimestamp = 0;
        if (reduceMotionQuery?.matches || !ownerWindow?.requestAnimationFrame) {
          layoutWires();
          renderStaticReducedMotion();
        } else {
          layoutWires();
          renderFrame(0);
          rafId = ownerWindow.requestAnimationFrame(tick);
        }
      };

      let resizeObserver: ResizeObserver | null = null;
      if (typeof ownerWindow?.ResizeObserver === "function") {
        resizeObserver = new ownerWindow.ResizeObserver(layoutWires);
        resizeObserver.observe(topology);
      }

      if (document.fonts?.ready && typeof document.fonts.ready.then === "function") {
        void document.fonts.ready.then(() => {
          if (!disposed) layoutWires();
        });
      }

      const onMotionChange = (): void => startLoop();
      reduceMotionQuery?.addEventListener?.("change", onMotionChange);
      startLoop();

      return () => {
        disposed = true;
        stopLoop();
        resizeObserver?.disconnect();
        resizeObserver = null;
        reduceMotionQuery?.removeEventListener?.("change", onMotionChange);
        for (const cleanup of cleanups) cleanup();
        for (const timer of activeTimers) clearTimeout(timer);
        activeTimers.clear();
        if (copyTimer !== undefined) {
          clearTimeout(copyTimer);
          copyTimer = undefined;
        }
        if (burstTimer !== undefined) {
          clearTimeout(burstTimer);
          burstTimer = undefined;
        }
      };
    },
  });
}
