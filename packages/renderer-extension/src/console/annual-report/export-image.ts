/*
 * Zero-dependency Canvas 2D 2x DPR PNG renderer for CodexHost Annual Journal.
 *
 * Supports two handcrafted export layouts matching the scrapbook DOM design:
 *  - "poster": 9:16 social highlight poster (540×960 logical -> 1080×1920 @ 2x)
 *  - "spread": 16:9 open-notebook full overview (1280×720 logical -> 2560×1440 @ 2x)
 *
 * Avoids html2canvas and SVG foreignObject so Shadow DOM, WKWebView, and Chromium
 * export crisp CJK/Latin typography without cross-origin tainting.
 */

import type { AnnualReportClassification, AnnualReportResult } from "@codexhost/shared-contracts";

import { RECEIPT_GITHUB_LABEL } from "../receipt-image.js";
import { fill } from "../usage/format.js";
import {
  SCRAPBOOK_HARNESS_COLORS,
  buildAnnualFiveBuckets,
  buildHeatmapGrid,
  buildMonthlyChartModel,
  canDisplayCacheSavedUsd,
  canDisplayUsd,
  displayProjectLabel,
  formatAnnualDate,
  formatAnnualInteger,
  formatAnnualNightClock,
  formatAnnualPercent,
  formatAnnualTokens,
  formatAnnualUsd,
  formatHeroVolume,
  groupAnnualCreditsByHarness,
  resolveArchetypeDisplay,
  resolveJournalTitle,
  type AnnualReportFormatContext,
  type AnnualReportPrivacy,
  type AnnualReportTheme,
} from "./model.js";

export type AnnualReportExportFormat = "poster" | "spread";

export interface RenderAnnualReportCanvasOptions {
  readonly report: AnnualReportResult;
  readonly classification: AnnualReportClassification;
  readonly ctx: AnnualReportFormatContext;
  readonly theme: AnnualReportTheme;
  readonly privacy: AnnualReportPrivacy;
  readonly format: AnnualReportExportFormat;
  readonly scale?: number;
  readonly document?: Document;
}

interface ExportPalette {
  paperBg: string;
  deskBg: string;
  gridLine: string;
  cardBg: string;
  cardBorder: string;
  ink: string;
  muted: string;
  ticketBorder: string;
  ticketBg: string;
  accentBlue: string;
  accentOrange: string;
  accentTeal: string;
  accentGold: string;
  accentCrimson: string;
  yellowBg: string;
  folderBg: string;
  folderBorder: string;
  tapeBlue: string;
  tapeGold: string;
  tapeMint: string;
  heatLevels: readonly [string, string, string, string, string];
  shadow: string;
}

const DAY_PALETTE: ExportPalette = {
  paperBg: "#f8f4ea",
  deskBg: "#e6dfd1",
  gridLine: "rgba(130, 114, 90, 0.12)",
  cardBg: "#fffdf8",
  cardBorder: "rgba(130, 114, 90, 0.24)",
  ink: "#1c2d42",
  muted: "#6d6253",
  ticketBorder: "#2b6096",
  ticketBg: "#fbf5e8",
  accentBlue: "#2b6096",
  accentOrange: "#dc7038",
  accentTeal: "#3a9488",
  accentGold: "#d49f35",
  accentCrimson: "#b83b2e",
  yellowBg: "#fbf0be",
  folderBg: "#e3cdb0",
  folderBorder: "#c4a883",
  tapeBlue: "rgba(145, 188, 222, 0.56)",
  tapeGold: "rgba(232, 198, 128, 0.58)",
  tapeMint: "rgba(148, 204, 184, 0.54)",
  heatLevels: ["#ece7db", "#bdd4e6", "#78a7cc", "#ea9a76", "#dc6242"],
  shadow: "rgba(42, 34, 24, 0.14)",
};

const NIGHT_PALETTE: ExportPalette = {
  paperBg: "#101e33",
  deskBg: "#0a1322",
  gridLine: "rgba(166, 196, 232, 0.08)",
  cardBg: "#162944",
  cardBorder: "rgba(132, 174, 218, 0.26)",
  ink: "#f5efe0",
  muted: "#9bb3cf",
  ticketBorder: "#e09d48",
  ticketBg: "#f7efde",
  accentBlue: "#4f8fd4",
  accentOrange: "#e88448",
  accentTeal: "#4bb8a6",
  accentGold: "#f0ca72",
  accentCrimson: "#e26a5d",
  yellowBg: "#253957",
  folderBg: "#1e334f",
  folderBorder: "#4e7096",
  tapeBlue: "rgba(128, 186, 232, 0.36)",
  tapeGold: "rgba(240, 202, 114, 0.38)",
  tapeMint: "rgba(104, 200, 176, 0.38)",
  heatLevels: ["#1d3350", "#2f6c8a", "#4ab09c", "#e6a74c", "#e46b47"],
  shadow: "rgba(0, 0, 0, 0.42)",
};

const SANS_FONT =
  '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif';

function font(size: number, weight = 500): string {
  return `${weight} ${size}px ${SANS_FONT}`;
}

function truncate(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  fontSpec: string,
): string {
  ctx.font = fontSpec;
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ell = "…";
  const ellW = ctx.measureText(ell).width;
  let end = text.length;
  while (end > 0 && ctx.measureText(text.slice(0, end)).width + ellW > maxWidth) {
    end -= 1;
  }
  return `${text.slice(0, Math.max(0, end)).trimEnd()}${ell}`;
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function drawGraphPaper(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  palette: ExportPalette,
  isNight: boolean,
): void {
  ctx.fillStyle = palette.paperBg;
  ctx.fillRect(x, y, w, h);

  ctx.strokeStyle = palette.gridLine;
  ctx.lineWidth = 1;
  const step = 24;
  ctx.beginPath();
  for (let gx = x; gx <= x + w; gx += step) {
    ctx.moveTo(gx + 0.5, y);
    ctx.lineTo(gx + 0.5, y + h);
  }
  for (let gy = y; gy <= y + h; gy += step) {
    ctx.moveTo(x, gy + 0.5);
    ctx.lineTo(x + w, gy + 0.5);
  }
  ctx.stroke();

  if (isNight) {
    // Subtle decorative stars on midnight paper
    ctx.fillStyle = "rgba(246, 217, 138, 0.55)";
    for (let i = 0; i < 18; i++) {
      const sx = x + ((i * 197 + 43) % Math.max(1, Math.floor(w - 32))) + 16;
      const sy = y + ((i * 131 + 29) % Math.max(1, Math.floor(h - 32))) + 16;
      ctx.beginPath();
      ctx.arc(sx, sy, i % 3 === 0 ? 1.8 : 1.1, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

function drawWashiTape(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  w: number,
  h: number,
  angleDeg: number,
  color: string,
): void {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((angleDeg * Math.PI) / 180);
  ctx.fillStyle = color;
  ctx.fillRect(-w / 2, -h / 2, w, h);
  ctx.restore();
}

function drawTicketCard(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  borderColor: string,
  fillColor: string,
  shadowColor: string,
): void {
  ctx.save();
  ctx.shadowColor = shadowColor;
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 7;
  ctx.fillStyle = borderColor;
  roundRectPath(ctx, x, y, w, h, 10);
  ctx.fill();
  ctx.restore();

  ctx.fillStyle = fillColor;
  roundRectPath(ctx, x + 8, y + 8, w - 16, h - 16, 6);
  ctx.fill();

  ctx.strokeStyle = borderColor;
  ctx.lineWidth = 1.2;
  ctx.setLineDash([4, 3]);
  roundRectPath(ctx, x + 13, y + 13, w - 26, h - 26, 4);
  ctx.stroke();
  ctx.setLineDash([]);

  // Left & right ticket punch notches
  ctx.fillStyle = shadowColor === DAY_PALETTE.shadow ? DAY_PALETTE.paperBg : NIGHT_PALETTE.paperBg;
  for (const ny of [y + h * 0.35, y + h * 0.65]) {
    ctx.beginPath();
    ctx.arc(x, ny, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x + w, ny, 7, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawMiniTrain(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  isNight: boolean,
): void {
  ctx.save();
  roundRectPath(ctx, x, y, w, h, 6);
  ctx.clip();

  ctx.fillStyle = isNight ? "#152a45" : "#f9f1df";
  ctx.fillRect(x, y, w, h);

  // Far mountain
  ctx.fillStyle = isNight ? "#223f61" : "#3a6994";
  ctx.beginPath();
  ctx.moveTo(x, y + h);
  ctx.lineTo(x + w * 0.18, y + h * 0.32);
  ctx.lineTo(x + w * 0.38, y + h * 0.65);
  ctx.lineTo(x + w * 0.56, y + h * 0.4);
  ctx.lineTo(x + w * 0.78, y + h);
  ctx.closePath();
  ctx.fill();

  // Foreground hill
  ctx.fillStyle = isNight ? "#2b4d72" : "#df7d44";
  ctx.beginPath();
  ctx.moveTo(x, y + h * 0.8);
  ctx.quadraticCurveTo(x + w * 0.45, y + h * 0.55, x + w, y + h * 0.78);
  ctx.lineTo(x + w, y + h);
  ctx.lineTo(x, y + h);
  ctx.closePath();
  ctx.fill();

  // Train silhouette
  const trainY = y + h * 0.56;
  const trainH = h * 0.24;
  ctx.fillStyle = isNight ? "#e1743c" : "#1c3654";
  roundRectPath(ctx, x + w * 0.12, trainY + 3, w * 0.2, trainH - 3, 2);
  ctx.fill();
  roundRectPath(ctx, x + w * 0.34, trainY + 1, w * 0.22, trainH - 1, 2);
  ctx.fill();
  roundRectPath(ctx, x + w * 0.58, trainY - 2, w * 0.26, trainH + 2, 4);
  ctx.fill();

  // Windows
  ctx.fillStyle = isNight ? "#f5d078" : "#f7eedb";
  for (let i = 0; i < 6; i++) {
    ctx.fillRect(x + w * (0.15 + i * 0.11), trainY + 5, w * 0.06, trainH * 0.32);
  }

  if (isNight) {
    ctx.fillStyle = "rgba(248, 220, 140, 0.3)";
    ctx.beginPath();
    ctx.moveTo(x + w * 0.84, trainY + trainH * 0.45);
    ctx.lineTo(x + w, trainY + trainH * 0.1);
    ctx.lineTo(x + w, trainY + trainH * 0.9);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function drawCard(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  bg: string,
  border: string,
  shadow: string,
  radius = 10,
): void {
  ctx.save();
  ctx.shadowColor = shadow;
  ctx.shadowBlur = 14;
  ctx.shadowOffsetY = 5;
  ctx.fillStyle = bg;
  roundRectPath(ctx, x, y, w, h, radius);
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  roundRectPath(ctx, x + 0.5, y + 0.5, w - 1, h - 1, radius);
  ctx.stroke();
}

function renderPosterCanvas(
  ctx: CanvasRenderingContext2D,
  options: RenderAnnualReportCanvasOptions,
  palette: ExportPalette,
): void {
  const { report, classification, ctx: fmt, theme, privacy } = options;
  const isNight = theme === "night";
  const showUsd = canDisplayUsd(classification, privacy);
  const showSaved = canDisplayCacheSavedUsd(classification, privacy);
  const privacyActive = privacy.hideCost || privacy.maskNames;
  const W = 540;
  const H = 960;

  drawGraphPaper(ctx, 0, 0, W, H, palette, isNight);
  ctx.textBaseline = "top";

  // Top header
  ctx.fillStyle = palette.muted;
  ctx.font = font(14, 600);
  ctx.textAlign = "left";
  ctx.fillText(fmt.messages.eyebrow, 34, 28);

  if (privacyActive) {
    const badgeText = fmt.messages.privacyOnBadge;
    ctx.font = font(12, 600);
    const bw = ctx.measureText(badgeText).width + 24;
    ctx.fillStyle = isNight ? "rgba(75, 184, 166, 0.2)" : "rgba(58, 148, 136, 0.16)";
    roundRectPath(ctx, W - 34 - bw, 23, bw, 26, 13);
    ctx.fill();
    ctx.fillStyle = palette.accentTeal;
    ctx.textAlign = "center";
    ctx.fillText(badgeText, W - 34 - bw / 2, 29);
  } else {
    ctx.fillStyle = palette.folderBg;
    roundRectPath(ctx, W - 96, 22, 62, 26, 5);
    ctx.fill();
    ctx.fillStyle = isNight ? palette.ink : "#3e3222";
    ctx.font = font(13, 700);
    ctx.textAlign = "center";
    ctx.fillText(String(report.year), W - 65, 28);
  }

  // Main title
  ctx.fillStyle = palette.ink;
  ctx.font = font(30, 800);
  ctx.textAlign = "center";
  ctx.fillText(
    truncate(ctx, resolveJournalTitle(report, classification, fmt.messages), W - 64, font(30, 800)),
    W / 2,
    68,
  );

  // Hero ticket
  const tx = 36;
  const ty = 122;
  const tw = W - 72;
  const th = 248;
  drawTicketCard(ctx, tx, ty, tw, th, palette.ticketBorder, palette.ticketBg, palette.shadow);
  drawWashiTape(ctx, tx + 32, ty + 14, 82, 20, -24, palette.tapeMint);
  drawWashiTape(ctx, tx + tw - 34, ty + th - 12, 78, 20, -18, palette.tapeGold);

  const hero = formatHeroVolume(report, classification, fmt);
  const ticketInk = "#1c2d42";
  ctx.fillStyle = ticketInk;
  ctx.font = font(34, 800);
  ctx.textAlign = "center";
  ctx.fillText(truncate(ctx, hero.primary, tw - 48, font(34, 800)), W / 2, ty + 28);

  const subParts: string[] = [];
  if (hero.secondary) subParts.push(hero.secondary);
  if (showUsd && report.totals.costUsd > 0) {
    subParts.push(
      fill(fmt.messages.equivalentCost, { cost: formatAnnualUsd(report.totals.costUsd) }),
    );
  }
  if (subParts.length > 0) {
    ctx.fillStyle = "#5b5144";
    ctx.font = font(15, 600);
    ctx.fillText(truncate(ctx, subParts.join(" · "), tw - 48, font(15, 600)), W / 2, ty + 76);
  }

  drawMiniTrain(ctx, tx + 24, ty + 108, tw - 48, 114, isNight);

  // Middle stat twin cards
  const midY = 398;
  const cardW = (W - 72 - 18) / 2;
  const cardH = 126;

  // Left badge: Cache saved (if USD allowed) OR Cache hit rate OR Streak
  drawCard(
    ctx,
    36,
    midY,
    cardW,
    cardH,
    isNight ? "#1a3c3d" : "#dcefe9",
    palette.accentTeal,
    palette.shadow,
    16,
  );
  drawWashiTape(ctx, 36 + cardW / 2, midY, 56, 14, -2, palette.tapeGold);
  ctx.textAlign = "center";
  ctx.fillStyle = palette.accentTeal;
  ctx.font = font(13, 700);
  const leftLabel =
    classification.cacheHitRatePercent !== null
      ? fmt.messages.cacheBadgeTitle
      : fmt.messages.streakLabel;
  ctx.fillText(leftLabel, 36 + cardW / 2, midY + 24);
  ctx.fillStyle = isNight ? "#f4f2e8" : "#1c2d42";
  ctx.font = font(30, 800);
  const leftVal = showSaved
    ? formatAnnualUsd(report.totals.cacheSavedUsd)
    : classification.cacheHitRatePercent !== null
      ? formatAnnualPercent(classification.cacheHitRatePercent, 1)
      : fill(fmt.messages.streakUnit, {
          count: formatAnnualInteger(report.streaks.longestStreak, fmt.locale),
        });
  ctx.fillText(truncate(ctx, leftVal, cardW - 24, font(30, 800)), 36 + cardW / 2, midY + 54);
  ctx.fillStyle = palette.muted;
  ctx.font = font(12, 500);
  const leftSub =
    showSaved && classification.cacheHitRatePercent !== null
      ? fill(fmt.messages.cacheHitLabel, {
          rate: formatAnnualPercent(classification.cacheHitRatePercent, 1),
        })
      : fill(fmt.messages.streakUnit, {
          count: formatAnnualInteger(report.streaks.longestStreak, fmt.locale),
        });
  ctx.fillText(truncate(ctx, leftSub, cardW - 24, font(12, 500)), 36 + cardW / 2, midY + 94);

  // Right badge: Active Days
  const rightX = 36 + cardW + 18;
  drawCard(
    ctx,
    rightX,
    midY,
    cardW,
    cardH,
    isNight ? "#22344e" : "#fdf4d2",
    palette.accentOrange,
    palette.shadow,
    16,
  );
  drawWashiTape(ctx, rightX + cardW / 2, midY, 56, 14, 3, palette.tapeMint);
  ctx.fillStyle = palette.accentOrange;
  ctx.font = font(13, 700);
  ctx.fillText(fmt.messages.activeDaysLabel, rightX + cardW / 2, midY + 24);
  ctx.fillStyle = palette.ink;
  ctx.font = font(30, 800);
  ctx.fillText(
    fill(fmt.messages.activeDaysUnit, {
      count: formatAnnualInteger(report.streaks.activeDays, fmt.locale),
    }),
    rightX + cardW / 2,
    midY + 54,
  );
  ctx.fillStyle = palette.muted;
  ctx.font = font(12, 500);
  ctx.fillText(
    fill(fmt.messages.harnessesStamp, {
      count: Math.max(1, classification.activeHarnessesCount),
    }),
    rightX + cardW / 2,
    midY + 94,
  );

  // Middle lower section: 5-Bucket bar (or Credits list, or anonymized Project bars in privacy mode)
  const bandY = 550;
  const bandH = 152;
  drawCard(ctx, 36, bandY, W - 72, bandH, palette.cardBg, palette.cardBorder, palette.shadow, 12);

  if (privacyActive && report.byProject.length > 0) {
    ctx.fillStyle = palette.ink;
    ctx.font = font(14, 700);
    ctx.textAlign = "left";
    ctx.fillText(fmt.messages.posterShareDistTitle, 56, bandY + 16);

    const projectSum = report.byProject.reduce((acc, p) => acc + (p.tokens || p.requests), 0);
    const top3 = report.byProject.slice(0, 3);
    top3.forEach((row, idx) => {
      const share = projectSum > 0 ? ((row.tokens || row.requests) / projectSum) * 100 : 0;
      const ry = bandY + 46 + idx * 32;
      const label = `${displayProjectLabel(row.project, idx, privacy, fmt)} (${formatAnnualPercent(share, 0)})`;
      ctx.fillStyle = palette.ink;
      ctx.font = font(12.5, 600);
      ctx.textAlign = "left";
      ctx.fillText(truncate(ctx, label, 180, font(12.5, 600)), 56, ry);

      const barX = 248;
      const barMaxW = W - 72 - 232;
      ctx.fillStyle = isNight ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)";
      roundRectPath(ctx, barX, ry + 2, barMaxW, 13, 6);
      ctx.fill();
      ctx.fillStyle = SCRAPBOOK_HARNESS_COLORS[idx % SCRAPBOOK_HARNESS_COLORS.length]!;
      roundRectPath(ctx, barX, ry + 2, Math.max(12, (barMaxW * share) / 100), 13, 6);
      ctx.fill();
    });
  } else if (classification.visibility.showFiveBuckets) {
    const buckets = buildAnnualFiveBuckets(report.totals, fmt.messages);
    ctx.fillStyle = palette.ink;
    ctx.font = font(14, 700);
    ctx.textAlign = "left";
    ctx.fillText(fmt.messages.fiveBucketsTitle, 56, bandY + 18);

    const trackX = 56;
    const trackY = bandY + 48;
    const trackW = W - 112;
    const trackH = 22;
    ctx.save();
    roundRectPath(ctx, trackX, trackY, trackW, trackH, 9);
    ctx.clip();
    let curX = trackX;
    for (const b of buckets) {
      const segW = Math.max(6, b.share * trackW);
      ctx.fillStyle = b.color;
      ctx.fillRect(curX, trackY, segW, trackH);
      curX += segW;
    }
    ctx.restore();

    // Legend rows (2 columns)
    buckets.forEach((b, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const lx = 56 + col * 218;
      const ly = bandY + 84 + row * 21;
      ctx.fillStyle = b.color;
      ctx.beginPath();
      ctx.arc(lx + 5, ly + 7, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = palette.ink;
      ctx.font = font(12, 500);
      ctx.textAlign = "left";
      ctx.fillText(`${b.label} ${formatAnnualTokens(b.tokens, fmt.locale)}`, lx + 15, ly);
    });
  } else {
    const credits = groupAnnualCreditsByHarness(report.credits, fmt);
    ctx.fillStyle = palette.ink;
    ctx.font = font(14, 700);
    ctx.textAlign = "left";
    ctx.fillText(fmt.messages.creditsCardTitle, 56, bandY + 18);
    credits.slice(0, 3).forEach((entry, idx) => {
      const ry = bandY + 48 + idx * 30;
      ctx.fillStyle = palette.ink;
      ctx.font = font(13, 600);
      ctx.textAlign = "left";
      ctx.fillText(entry.label, 56, ry);
      ctx.textAlign = "right";
      ctx.fillStyle = palette.accentTeal;
      ctx.fillText(entry.formatted, W - 56, ry);
    });
  }

  // Grand Annual Archetype Crest
  const archetype = resolveArchetypeDisplay(
    classification.primaryArchetype,
    report,
    classification,
    fmt,
  );
  const crestY = 728;
  const crestH = 166;
  drawCard(
    ctx,
    36,
    crestY,
    W - 72,
    crestH,
    isNight ? "#122136" : "#fffbf2",
    isNight ? palette.accentGold : palette.accentCrimson,
    palette.shadow,
    18,
  );
  ctx.strokeStyle = isNight ? "rgba(240, 202, 114, 0.48)" : "rgba(184, 59, 46, 0.42)";
  ctx.lineWidth = 1.5;
  roundRectPath(ctx, 44, crestY + 8, W - 88, crestH - 16, 13);
  ctx.stroke();

  ctx.textAlign = "center";
  ctx.fillStyle = isNight ? palette.accentGold : palette.accentCrimson;
  ctx.font = font(13, 700);
  ctx.fillText(fmt.messages.posterArchetypeLabel, W / 2, crestY + 22);

  ctx.fillStyle = isNight ? "#f6d784" : palette.accentCrimson;
  ctx.font = font(34, 800);
  ctx.fillText(truncate(ctx, archetype.title, W - 110, font(34, 800)), W / 2, crestY + 48);

  ctx.fillStyle = palette.ink;
  ctx.font = font(13.5, 500);
  ctx.fillText(truncate(ctx, archetype.subtitle, W - 110, font(13.5, 500)), W / 2, crestY + 96);

  ctx.fillStyle = palette.muted;
  ctx.font = font(12, 400);
  ctx.fillText(truncate(ctx, archetype.reason, W - 110, font(12, 400)), W / 2, crestY + 124);

  // Bottom footer
  ctx.fillStyle = palette.muted;
  ctx.font = font(11.5, 500);
  ctx.textAlign = "center";
  const footerLine = privacyActive
    ? `${fmt.messages.privacyFooter} · ${RECEIPT_GITHUB_LABEL}`
    : `${fmt.messages.localSeal} · ${RECEIPT_GITHUB_LABEL}`;
  ctx.fillText(footerLine, W / 2, H - 38);
}

function renderSpreadCanvas(
  ctx: CanvasRenderingContext2D,
  options: RenderAnnualReportCanvasOptions,
  palette: ExportPalette,
): void {
  const { report, classification, ctx: fmt, theme, privacy } = options;
  const isNight = theme === "night";
  const showUsd = canDisplayUsd(classification, privacy);
  const showSaved = canDisplayCacheSavedUsd(classification, privacy);
  const privacyActive = privacy.hideCost || privacy.maskNames;
  const W = 1280;
  const H = 720;

  // Desk backdrop + open notebook page
  ctx.fillStyle = palette.deskBg;
  ctx.fillRect(0, 0, W, H);

  const bookX = 34;
  const bookY = 26;
  const bookW = W - 68;
  const bookH = H - 52;
  drawCard(
    ctx,
    bookX,
    bookY,
    bookW,
    bookH,
    palette.paperBg,
    palette.cardBorder,
    palette.shadow,
    14,
  );
  ctx.save();
  roundRectPath(ctx, bookX, bookY, bookW, bookH, 14);
  ctx.clip();
  drawGraphPaper(ctx, bookX, bookY, bookW, bookH, palette, isNight);

  // Center notebook spine crease
  const crease = ctx.createLinearGradient(W / 2 - 22, 0, W / 2 + 22, 0);
  crease.addColorStop(0, "rgba(0,0,0,0)");
  crease.addColorStop(0.48, isNight ? "rgba(0,0,0,0.34)" : "rgba(70,52,32,0.12)");
  crease.addColorStop(0.52, isNight ? "rgba(255,255,255,0.06)" : "rgba(255,255,255,0.28)");
  crease.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = crease;
  ctx.fillRect(W / 2 - 22, bookY, 44, bookH);
  ctx.restore();

  ctx.textBaseline = "top";

  // Header left: title
  ctx.fillStyle = palette.ink;
  ctx.font = font(30, 800);
  ctx.textAlign = "left";
  ctx.fillText(
    truncate(
      ctx,
      `CodexHost ${resolveJournalTitle(report, classification, fmt.messages)}`,
      680,
      font(30, 800),
    ),
    bookX + 38,
    bookY + 30,
  );
  ctx.fillStyle = palette.muted;
  ctx.font = font(13, 500);
  ctx.fillText(fmt.messages.subtitle, bookX + 38, bookY + 70);

  // Header right: 3 postal stamps
  const activeMachines = (report.machines ?? []).filter((m) => m.requests > 0 || m.tokens > 0);
  const stamps = [
    fill(fmt.messages.activeDaysStamp, {
      count: formatAnnualInteger(report.streaks.activeDays, fmt.locale),
    }),
    activeMachines.length >= 2
      ? fill(fmt.messages.machinesStamp, { count: activeMachines.length })
      : fill(fmt.messages.harnessesStamp, {
          count: Math.max(1, classification.activeHarnessesCount),
        }),
    privacyActive ? fmt.messages.privacyOnBadge : fmt.messages.localStampShort,
  ];
  stamps.forEach((label, idx) => {
    const sw = 122;
    const sx = bookX + bookW - 38 - (3 - idx) * (sw + 12) + 12;
    const sy = bookY + 28;
    drawCard(ctx, sx, sy, sw, 52, palette.folderBg, palette.folderBorder, palette.shadow, 5);
    ctx.strokeStyle = isNight ? "rgba(245,239,224,0.2)" : "rgba(80,60,36,0.22)";
    ctx.setLineDash([3, 2]);
    ctx.strokeRect(sx + 5, sy + 5, sw - 10, 42);
    ctx.setLineDash([]);
    ctx.fillStyle = palette.ink;
    ctx.font = font(12.5, 700);
    ctx.textAlign = "center";
    ctx.fillText(truncate(ctx, label, sw - 14, font(12.5, 700)), sx + sw / 2, sy + 18);
  });

  // --- Left column (x: 72..374) ---
  const col1X = bookX + 38;
  const col1W = 304;
  const hero = formatHeroVolume(report, classification, fmt);
  drawTicketCard(
    ctx,
    col1X,
    138,
    col1W,
    136,
    palette.ticketBorder,
    palette.ticketBg,
    palette.shadow,
  );
  drawWashiTape(ctx, col1X + col1W / 2, 138, 68, 16, -2, palette.tapeMint);

  ctx.fillStyle = "#1c2d42";
  ctx.font = font(26, 800);
  ctx.textAlign = "center";
  ctx.fillText(truncate(ctx, hero.primary, col1W - 32, font(26, 800)), col1X + col1W / 2, 166);
  ctx.fillStyle = "#5b5144";
  ctx.font = font(13.5, 600);
  const tSub = [
    hero.secondary,
    showUsd && report.totals.costUsd > 0
      ? fill(fmt.messages.equivalentCost, { cost: formatAnnualUsd(report.totals.costUsd) })
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
  ctx.fillText(truncate(ctx, tSub, col1W - 36, font(13.5, 600)), col1X + col1W / 2, 208);

  // Compact 5-bucket bar or Credits
  const barY = 294;
  drawCard(ctx, col1X, barY, col1W, 102, palette.cardBg, palette.cardBorder, palette.shadow, 10);
  if (classification.visibility.showFiveBuckets) {
    const buckets = buildAnnualFiveBuckets(report.totals, fmt.messages);
    ctx.save();
    roundRectPath(ctx, col1X + 14, barY + 16, col1W - 28, 16, 6);
    ctx.clip();
    let bx = col1X + 14;
    for (const b of buckets) {
      const bw = Math.max(5, b.share * (col1W - 28));
      ctx.fillStyle = b.color;
      ctx.fillRect(bx, barY + 16, bw, 16);
      bx += bw;
    }
    ctx.restore();
    buckets.slice(0, 4).forEach((b, i) => {
      const lx = col1X + 14 + (i % 2) * 140;
      const ly = barY + 44 + Math.floor(i / 2) * 22;
      ctx.fillStyle = b.color;
      ctx.beginPath();
      ctx.arc(lx + 4, ly + 6, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = palette.ink;
      ctx.font = font(11.5, 500);
      ctx.textAlign = "left";
      ctx.fillText(`${b.label} ${formatAnnualPercent(b.share * 100, 0)}`, lx + 12, ly);
    });
  } else {
    const credits = groupAnnualCreditsByHarness(report.credits, fmt);
    credits.slice(0, 3).forEach((c, i) => {
      const ly = barY + 16 + i * 26;
      ctx.fillStyle = palette.ink;
      ctx.font = font(12, 600);
      ctx.textAlign = "left";
      ctx.fillText(c.label, col1X + 14, ly);
      ctx.textAlign = "right";
      ctx.fillStyle = palette.accentTeal;
      ctx.fillText(c.formatted, col1X + col1W - 14, ly);
    });
  }

  // Cache Medallion circle
  const medCx = col1X + col1W / 2;
  const medCy = 528;
  ctx.save();
  ctx.shadowColor = palette.shadow;
  ctx.shadowBlur = 16;
  ctx.shadowOffsetY = 6;
  ctx.fillStyle = isNight ? "#1c4a49" : "#4b958e";
  ctx.beginPath();
  ctx.arc(medCx, medCy, 96, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  ctx.strokeStyle = "rgba(255,255,255,0.45)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(medCx, medCy, 86, 0, Math.PI * 2);
  ctx.stroke();

  ctx.textAlign = "center";
  ctx.fillStyle = "#f9f3e3";
  ctx.font = font(16, 700);
  ctx.fillText(
    classification.cacheHitRatePercent !== null
      ? fmt.messages.cacheBadgeTitle
      : fmt.messages.streakLabel,
    medCx,
    medCy - 44,
  );
  ctx.font = font(26, 800);
  const medBig =
    classification.cacheHitRatePercent !== null
      ? fill(fmt.messages.cacheHitLabel, {
          rate: formatAnnualPercent(classification.cacheHitRatePercent, 1),
        })
      : fill(fmt.messages.streakUnit, {
          count: formatAnnualInteger(report.streaks.longestStreak, fmt.locale),
        });
  ctx.fillText(truncate(ctx, medBig, 152, font(26, 800)), medCx, medCy - 12);
  if (showSaved) {
    ctx.fillStyle = "#f9e39e";
    ctx.font = font(15, 700);
    ctx.fillText(
      fill(fmt.messages.cacheSavedLabel, {
        saved: formatAnnualUsd(report.totals.cacheSavedUsd),
      }),
      medCx,
      medCy + 28,
    );
  }

  // --- Center column (x: 400..842) ---
  const col2X = col1X + col1W + 26;
  const col2W = 446;

  // Heatmap card
  drawCard(ctx, col2X, 138, col2W, 246, palette.cardBg, palette.cardBorder, palette.shadow, 12);
  drawWashiTape(ctx, col2X + col2W / 2, 138, 76, 16, 1, palette.tapeGold);
  ctx.fillStyle = palette.ink;
  ctx.font = font(16, 700);
  ctx.textAlign = "left";
  ctx.fillText(fill(fmt.messages.heatmapTitle, { year: report.year }), col2X + 20, 156);

  const heatGrid = buildHeatmapGrid(report.year, report.daily);
  const cellW = Math.min(6.2, (col2W - 40) / Math.max(1, heatGrid.weeks) - 1.5);
  const cellStep = cellW + 1.5;
  const hx0 = col2X + 20;
  const hy0 = 198;

  ctx.fillStyle = palette.muted;
  ctx.font = font(10, 500);
  for (const ms of heatGrid.monthStarts) {
    if (ms.month % 2 === 0 || fmt.messages.monthLabels[ms.month]!.length <= 3) {
      ctx.fillText(
        fmt.messages.monthLabels[ms.month] ?? String(ms.month + 1),
        hx0 + ms.week * cellStep,
        182,
      );
    }
  }
  for (const cell of heatGrid.cells) {
    ctx.fillStyle = palette.heatLevels[cell.level];
    ctx.fillRect(hx0 + cell.week * cellStep, hy0 + cell.dayOfWeek * (cellW + 2), cellW, cellW);
  }
  // Summary pills below heatmap
  const pillY = 342;
  ctx.fillStyle = isNight ? "#223b58" : "#f4e7d4";
  roundRectPath(ctx, col2X + 20, pillY, 150, 26, 13);
  ctx.fill();
  ctx.fillStyle = palette.ink;
  ctx.font = font(12, 600);
  ctx.textAlign = "center";
  ctx.fillText(
    `${fmt.messages.streakLabel} ${fill(fmt.messages.streakUnit, { count: report.streaks.longestStreak })}`,
    col2X + 95,
    pillY + 6,
  );
  if (report.streaks.peakDay) {
    ctx.fillStyle = isNight ? "#332a3c" : "#f7dfd2";
    roundRectPath(ctx, col2X + 182, pillY, 174, 26, 13);
    ctx.fill();
    ctx.fillStyle = palette.ink;
    ctx.fillText(
      `${fmt.messages.peakDayTitle} ${formatAnnualDate(report.streaks.peakDay.date, fmt.locale)}`,
      col2X + 269,
      pillY + 6,
    );
  }

  // 12-Month Migration Chart card
  const mCardY = 404;
  drawCard(ctx, col2X, mCardY, col2W, 240, palette.cardBg, palette.cardBorder, palette.shadow, 12);
  ctx.fillStyle = palette.ink;
  ctx.font = font(16, 700);
  ctx.textAlign = "left";
  ctx.fillText(
    fill(fmt.messages.migrationChartTitle, { count: Math.max(1, report.byHarness.length) }),
    col2X + 20,
    mCardY + 18,
  );
  const monthly = buildMonthlyChartModel(
    report,
    fmt.harnessName,
    fmt.locale.startsWith("zh") ? "其他" : "Other",
  );
  const plotX = col2X + 22;
  const plotY = mCardY + 52;
  const plotW = col2W - 44;
  const plotH = 128;
  const barStep = plotW / 12;
  const barW = Math.min(22, barStep - 8);
  monthly.columns.forEach((col, idx) => {
    const cx = plotX + idx * barStep + barStep / 2;
    const totalH = monthly.maxTotal > 0 ? (col.total / monthly.maxTotal) * (plotH - 6) : 0;
    let yCursor = plotY + plotH;
    for (const seg of col.segments) {
      const segH = col.total > 0 ? Math.max(2, (seg.value / col.total) * totalH) : 0;
      yCursor -= segH;
      ctx.fillStyle = seg.color;
      ctx.fillRect(cx - barW / 2, Math.max(plotY, yCursor), barW, segH);
    }
    ctx.fillStyle = palette.muted;
    ctx.font = font(11, 500);
    ctx.textAlign = "center";
    ctx.fillText(String(col.month), cx, plotY + plotH + 6);
  });
  // Legend strip
  let legX = col2X + 22;
  monthly.series.slice(0, 4).forEach((s) => {
    ctx.fillStyle = s.color;
    ctx.fillRect(legX, mCardY + 210, 9, 9);
    ctx.fillStyle = palette.ink;
    ctx.font = font(11, 600);
    ctx.textAlign = "left";
    const text = `${s.label} ${formatAnnualPercent(s.share * 100, 0)}`;
    ctx.fillText(text, legX + 13, mCardY + 208);
    legX += Math.min(110, ctx.measureText(text).width + 24);
  });

  // --- Right column (x: 872..1208) ---
  const col3X = col2X + col2W + 26;
  const col3W = bookX + bookW - 38 - col3X;

  // Kraft folder Top Projects
  drawCard(ctx, col3X, 138, col3W, 214, palette.folderBg, palette.folderBorder, palette.shadow, 12);
  ctx.fillStyle = palette.ink;
  ctx.font = font(16, 700);
  ctx.textAlign = "left";
  ctx.fillText(
    fill(fmt.messages.topProjectsTitle, { shown: Math.min(3, report.byProject.length) }),
    col3X + 20,
    158,
  );
  const projectSum = report.byProject.reduce((acc, p) => acc + (p.tokens || p.requests), 0);
  report.byProject.slice(0, 3).forEach((p, idx) => {
    const py = 198 + idx * 46;
    const share = projectSum > 0 ? ((p.tokens || p.requests) / projectSum) * 100 : 0;
    ctx.fillStyle = palette.ink;
    ctx.font = font(13.5, 600);
    ctx.textAlign = "left";
    ctx.fillText(
      truncate(
        ctx,
        `${idx + 1}. ${displayProjectLabel(p.project, idx, privacy, fmt)}`,
        col3W - 108,
        font(13.5, 600),
      ),
      col3X + 20,
      py,
    );
    ctx.textAlign = "right";
    ctx.fillText(
      showUsd && p.costUsd > 0 ? formatAnnualUsd(p.costUsd) : formatAnnualPercent(share, 0),
      col3X + col3W - 20,
      py,
    );
    ctx.fillStyle = isNight ? "rgba(255,255,255,0.12)" : "rgba(102,78,52,0.14)";
    roundRectPath(ctx, col3X + 20, py + 23, col3W - 40, 6, 3);
    ctx.fill();
    ctx.fillStyle = palette.accentOrange;
    roundRectPath(ctx, col3X + 20, py + 23, Math.max(10, ((col3W - 40) * share) / 100), 6, 3);
    ctx.fill();
  });

  // Yellow sticky note (Collab or Models)
  drawCard(
    ctx,
    col3X,
    376,
    col3W - 70,
    210,
    palette.yellowBg,
    palette.cardBorder,
    palette.shadow,
    10,
  );
  const c = report.collaboration;
  const stickyLines: string[] = [];
  if (c.handoffsTotal > 0)
    stickyLines.push(fill(fmt.messages.handoffsTitle, { count: c.handoffsTotal }));
  if (c.delegationsTotal + c.subagentsTotal > 0) {
    stickyLines.push(
      fill(fmt.messages.delegationSpawned, { count: c.delegationsTotal + c.subagentsTotal }),
    );
  }
  if (c.groupRoomsActive > 0)
    stickyLines.push(fill(fmt.messages.groupRooms, { count: c.groupRoomsActive }));
  if (c.scheduleRunsTotal > 0) {
    stickyLines.push(
      fill(fmt.messages.schedulesRuns, {
        count: c.scheduleRunsTotal,
        rate: formatAnnualPercent(
          (c.scheduleSucceededRuns / Math.max(1, c.scheduleRunsTotal)) * 100,
          0,
        ),
      }),
    );
  }
  const hasCollab = stickyLines.length > 0;
  ctx.fillStyle = palette.ink;
  ctx.font = font(15, 700);
  ctx.textAlign = "left";
  ctx.fillText(
    hasCollab
      ? fmt.messages.collabPageTitle
      : fill(fmt.messages.topModelsTitle, {
          shown: Math.min(3, report.byModel.length),
          total: report.totalModels || report.byModel.length,
        }),
    col3X + 16,
    396,
  );
  const listLines = hasCollab
    ? stickyLines
    : report.byModel.slice(0, 4).map((m, i) => `${i + 1}. ${fmt.modelName(m.model, m.harness)}`);
  listLines.slice(0, 4).forEach((line, idx) => {
    ctx.fillStyle = palette.ink;
    ctx.font = font(12.5, 500);
    ctx.fillText(truncate(ctx, line, col3W - 102, font(12.5, 500)), col3X + 16, 430 + idx * 32);
  });

  // Wax seal Archetype emblem at bottom right
  const archetype = resolveArchetypeDisplay(
    classification.primaryArchetype,
    report,
    classification,
    fmt,
  );
  const sealCx = col3X + col3W - 64;
  const sealCy = 574;
  ctx.save();
  ctx.shadowColor = palette.shadow;
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 6;
  ctx.fillStyle = "#1d3859";
  ctx.beginPath();
  ctx.arc(sealCx, sealCy, 76, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  ctx.strokeStyle = "#f0ca72";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(sealCx, sealCy, 66, 0, Math.PI * 2);
  ctx.stroke();

  ctx.textAlign = "center";
  ctx.fillStyle = "#d9c597";
  ctx.font = font(11.5, 600);
  ctx.fillText(fmt.messages.posterArchetypeLabel, sealCx, sealCy - 34);
  ctx.fillStyle = "#f7dc92";
  ctx.font = font(18, 800);
  ctx.fillText(truncate(ctx, archetype.title, 118, font(18, 800)), sealCx, sealCy - 10);
  if (report.clock.latestNightTime) {
    ctx.fillStyle = "#c8d9ee";
    ctx.font = font(11.5, 500);
    ctx.fillText(
      formatAnnualNightClock(report.clock.latestNightTime, fmt.locale),
      sealCx,
      sealCy + 20,
    );
  }

  // Footer attribution inside notebook bottom margin
  ctx.fillStyle = palette.muted;
  ctx.font = font(11, 500);
  ctx.textAlign = "left";
  ctx.fillText(
    privacyActive ? fmt.messages.privacyFooter : fmt.messages.localSeal,
    bookX + 38,
    bookY + bookH - 26,
  );
  ctx.textAlign = "right";
  ctx.fillText(RECEIPT_GITHUB_LABEL, bookX + bookW - 38, bookY + bookH - 26);
}

/** Renders the annual report poster (9:16) or open-notebook spread (16:9) onto a 2x DPR Canvas. */
export function renderAnnualReportToCanvas(
  options: RenderAnnualReportCanvasOptions,
): HTMLCanvasElement {
  const scale = options.scale ?? 2;
  const doc = options.document ?? globalThis.document;
  const logicalW = options.format === "spread" ? 1280 : 540;
  const logicalH = options.format === "spread" ? 720 : 960;

  const canvas = doc.createElement("canvas");
  canvas.width = Math.round(logicalW * scale);
  canvas.height = Math.round(logicalH * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;

  ctx.scale(scale, scale);
  const palette = options.theme === "night" ? NIGHT_PALETTE : DAY_PALETTE;
  if (options.format === "spread") {
    renderSpreadCanvas(ctx, options, palette);
  } else {
    renderPosterCanvas(ctx, options, palette);
  }
  return canvas;
}

/** Encodes the rendered annual report Canvas as a 2x PNG Blob. */
export function renderAnnualReportPngBlob(options: RenderAnnualReportCanvasOptions): Promise<Blob> {
  const canvas = renderAnnualReportToCanvas(options);
  return new Promise<Blob>((resolve, reject) => {
    if (typeof canvas.toBlob === "function") {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Failed to encode annual journal PNG"));
      }, "image/png");
      return;
    }
    try {
      const dataUrl = canvas.toDataURL("image/png");
      const base64 = dataUrl.split(",")[1] ?? "";
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      resolve(new Blob([bytes], { type: "image/png" }));
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export function annualReportFileName(
  year: number,
  format: AnnualReportExportFormat,
  theme: AnnualReportTheme,
): string {
  return `codexhost-annual-journal-${year}-${format}-${theme}.png`;
}
