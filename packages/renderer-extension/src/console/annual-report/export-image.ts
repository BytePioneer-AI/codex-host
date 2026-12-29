/*
 * Zero-dependency Canvas 2D 2x DPR vertical PNG renderer for CodexHost Annual Journal.
 *
 * Single unified 9:16 portrait export (540×960 logical -> 1080×1920 @ 2x) matching
 * the @Codex scrapbook aesthetic 1:1 across Day Cream, Midnight Starlight, and Privacy Shield modes.
 *
 * Avoids html2canvas and SVG foreignObject so Shadow DOM, WKWebView, and Chromium
 * export crisp CJK/Latin typography without cross-origin tainting.
 */

import type { AnnualReportClassification, AnnualReportResult } from "@codexhost/shared-contracts";

import { RECEIPT_GITHUB_LABEL, RECEIPT_GITHUB_OCTOCAT_PATH } from "../receipt-image.js";
import { fill } from "../usage/format.js";
import {
  SCRAPBOOK_HARNESS_COLORS,
  buildAnnualFiveBuckets,
  canDisplayUsd,
  displayProjectLabel,
  formatAnnualInteger,
  formatAnnualPercent,
  formatAnnualUsd,
  formatHeroVolume,
  groupAnnualCreditsByHarness,
  resolveArchetypeDisplay,
  resolveJournalTitle,
  type AnnualReportFormatContext,
  type AnnualReportPrivacy,
  type AnnualReportTheme,
} from "./model.js";
import { preloadOttoPosterAssets, type LoadedOttoPosterAssets } from "./otto-assets.js";

export interface RenderAnnualReportCanvasOptions {
  readonly report: AnnualReportResult;
  readonly classification: AnnualReportClassification;
  readonly ctx: AnnualReportFormatContext;
  readonly theme: AnnualReportTheme;
  readonly privacy: AnnualReportPrivacy;
  readonly scale?: number;
  readonly document?: Document;
}

interface ExportPalette {
  paperBg: string;
  gridLine: string;
  cardBg: string;
  cardBorder: string;
  ink: string;
  muted: string;
  ticketOuter: string;
  ticketBg: string;
  ticketFrame: string;
  accentBlue: string;
  accentOrange: string;
  accentTeal: string;
  accentGold: string;
  accentCrimson: string;
  folderBg: string;
  tapeBlue: string;
  tapeGold: string;
  tapeMint: string;
  shadow: string;
}

const DAY_PALETTE: ExportPalette = {
  paperBg: "#f8f3e8",
  gridLine: "rgba(138, 122, 98, 0.12)",
  cardBg: "#fffcf4",
  cardBorder: "rgba(138, 122, 98, 0.28)",
  ink: "#1a2d44",
  muted: "#665c4e",
  ticketOuter: "#2f659c",
  ticketBg: "#faf3e3",
  ticketFrame: "#dc733b",
  accentBlue: "#2b6096",
  accentOrange: "#dc7038",
  accentTeal: "#347f77",
  accentGold: "#d49f35",
  accentCrimson: "#b8372c",
  folderBg: "#eadbc1",
  tapeBlue: "rgba(146, 192, 226, 0.68)",
  tapeGold: "rgba(236, 202, 122, 0.72)",
  tapeMint: "rgba(140, 206, 184, 0.68)",
  shadow: "rgba(40, 30, 18, 0.18)",
};

const NIGHT_PALETTE: ExportPalette = {
  paperBg: "#0f2038",
  gridLine: "rgba(164, 198, 238, 0.09)",
  cardBg: "#142945",
  cardBorder: "rgba(138, 182, 224, 0.28)",
  ink: "#f6efe0",
  muted: "#9eb7d4",
  ticketOuter: "#f7eedc",
  ticketBg: "#f7eedc",
  ticketFrame: "#dc733b",
  accentBlue: "#5294da",
  accentOrange: "#ea8447",
  accentTeal: "#267262",
  accentGold: "#f1cc72",
  accentCrimson: "#e76c5e",
  folderBg: "#eadbc1",
  tapeBlue: "rgba(128, 186, 232, 0.44)",
  tapeGold: "rgba(240, 202, 114, 0.66)",
  tapeMint: "rgba(122, 206, 180, 0.56)",
  shadow: "rgba(0, 0, 0, 0.46)",
};

const SANS_FONT =
  '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif';

function font(size: number, weight = 600): string {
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

function drawFourPointStar(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  fillOrStroke: string,
  filled = true,
): void {
  ctx.beginPath();
  ctx.moveTo(cx, cy - r);
  ctx.quadraticCurveTo(cx, cy, cx + r, cy);
  ctx.quadraticCurveTo(cx, cy, cx, cy + r);
  ctx.quadraticCurveTo(cx, cy, cx - r, cy);
  ctx.quadraticCurveTo(cx, cy, cx, cy - r);
  ctx.closePath();
  if (filled) {
    ctx.fillStyle = fillOrStroke;
    ctx.fill();
  } else {
    ctx.strokeStyle = fillOrStroke;
    ctx.lineWidth = 1.6;
    ctx.stroke();
  }
}

function drawFivePointStar(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
  color: string,
): void {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const rad = i % 2 === 0 ? outerR : innerR;
    const angle = (Math.PI / 5) * i - Math.PI / 2;
    const px = cx + Math.cos(angle) * rad;
    const py = cy + Math.sin(angle) * rad;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

function drawGraphPaper(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  palette: ExportPalette,
  isNight: boolean,
): void {
  ctx.fillStyle = palette.paperBg;
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = palette.gridLine;
  ctx.lineWidth = 1;
  const step = 22;
  ctx.beginPath();
  for (let gx = 0; gx <= w; gx += step) {
    ctx.moveTo(gx + 0.5, 0);
    ctx.lineTo(gx + 0.5, h);
  }
  for (let gy = 0; gy <= h; gy += step) {
    ctx.moveTo(0, gy + 0.5);
    ctx.lineTo(w, gy + 0.5);
  }
  ctx.stroke();

  if (isNight) {
    // Glowing crescent moon top-left
    ctx.save();
    ctx.shadowColor = "rgba(247, 220, 132, 0.55)";
    ctx.shadowBlur = 12;
    ctx.fillStyle = "#f7dc84";
    ctx.beginPath();
    ctx.arc(46, 66, 15, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    ctx.fillStyle = palette.paperBg;
    ctx.beginPath();
    ctx.arc(53, 61, 12.5, 0, Math.PI * 2);
    ctx.fill();

    // Constellation lines top-right
    ctx.strokeStyle = "rgba(244, 211, 130, 0.65)";
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.moveTo(466, 124);
    ctx.lineTo(484, 108);
    ctx.lineTo(506, 88);
    ctx.moveTo(484, 108);
    ctx.lineTo(500, 128);
    ctx.stroke();
    for (const [cx, cy, r] of [
      [466, 124, 2.4],
      [484, 108, 2.8],
      [506, 88, 3.3],
      [500, 128, 2.4],
    ] as const) {
      ctx.fillStyle = "#fae7a6";
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
    }

    // Scattered 4-point sparkles
    for (const [sx, sy, sr] of [
      [34, 128, 7],
      [36, 372, 8],
      [506, 456, 8],
      [44, 622, 7],
    ] as const) {
      drawFourPointStar(ctx, sx, sy, sr, "#f7dc84", sr < 8);
    }
  } else {
    // Subtle day ink sparkles
    drawFourPointStar(ctx, 114, 58, 7, "#5a5248", false);
    drawFourPointStar(ctx, 490, 146, 7, "#5a5248", false);
    drawFourPointStar(ctx, 36, 560, 6.5, "#5a5248", false);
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

/** Draws an authentic perforated serrated ticket path (left/right teeth + central semicircular punch notches). */
function traceSerratedTicketPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  toothStep = 14,
  toothR = 3.8,
  notchR = 11,
): void {
  const midY = y + h / 2;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + w, y);

  const rightCuts: { cy: number; r: number }[] = [];
  for (let cy = y + 11; cy <= y + h - 11; cy += toothStep) {
    if (Math.abs(cy - midY) <= notchR + toothR + 1) continue;
    rightCuts.push({ cy, r: toothR });
  }
  rightCuts.push({ cy: midY, r: notchR });
  rightCuts.sort((a, b) => a.cy - b.cy);

  for (const cut of rightCuts) {
    ctx.lineTo(x + w, cut.cy - cut.r);
    ctx.arc(x + w, cut.cy, cut.r, -Math.PI / 2, Math.PI / 2, true);
  }
  ctx.lineTo(x + w, y + h);
  ctx.lineTo(x, y + h);

  // Left edge going up
  const leftCuts = [...rightCuts].reverse();
  for (const cut of leftCuts) {
    ctx.lineTo(x, cut.cy + cut.r);
    ctx.arc(x, cut.cy, cut.r, Math.PI / 2, -Math.PI / 2, true);
  }
  ctx.closePath();
}

function drawPerforatedTicket(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  outerColor: string,
  innerBg: string,
  frameColor: string,
  shadowColor: string,
  angleDeg = -1.2,
  notchR = 11,
): void {
  ctx.save();
  ctx.translate(x + w / 2, y + h / 2);
  ctx.rotate((angleDeg * Math.PI) / 180);
  ctx.translate(-(x + w / 2), -(y + h / 2));

  // Outer serrated paper with drop shadow
  ctx.save();
  ctx.shadowColor = shadowColor;
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 8;
  traceSerratedTicketPath(ctx, x, y, w, h, 14, 3.8, notchR);
  ctx.fillStyle = outerColor;
  ctx.fill();
  ctx.restore();

  // Inner cream sheet
  const padX = 16;
  const padY = 10;
  ctx.fillStyle = innerBg;
  roundRectPath(ctx, x + padX, y + padY, w - padX * 2, h - padY * 2, 5);
  ctx.fill();

  // Double terracotta frame
  ctx.strokeStyle = frameColor;
  ctx.lineWidth = 2;
  roundRectPath(ctx, x + padX + 2, y + padY + 2, w - padX * 2 - 4, h - padY * 2 - 4, 4);
  ctx.stroke();

  ctx.strokeStyle = "rgba(220, 115, 59, 0.45)";
  ctx.lineWidth = 1;
  roundRectPath(ctx, x + padX + 6, y + padY + 6, w - padX * 2 - 12, h - padY * 2 - 12, 3);
  ctx.stroke();

  ctx.restore();
}

function drawDetailedTrain(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  isNight: boolean,
): void {
  ctx.save();
  roundRectPath(ctx, x, y, w, h, 7);
  ctx.clip();

  if (isNight) {
    ctx.fillStyle = "#132944";
    ctx.fillRect(x, y, w, h);

    // Milky way diagonal glow
    ctx.fillStyle = "rgba(217, 157, 128, 0.2)";
    ctx.beginPath();
    ctx.moveTo(x + w * 0.2, y + h * 0.85);
    ctx.quadraticCurveTo(x + w * 0.48, y + h * 0.34, x + w * 0.72, y + h * 0.08);
    ctx.lineTo(x + w * 0.82, y + h * 0.2);
    ctx.quadraticCurveTo(x + w * 0.56, y + h * 0.5, x + w * 0.3, y + h * 0.92);
    ctx.closePath();
    ctx.fill();

    // Stars
    for (let i = 0; i < 16; i++) {
      ctx.fillStyle = "#fae4a4";
      ctx.beginPath();
      ctx.arc(
        x + ((i * 67 + 20) % w),
        y + ((i * 31 + 12) % (h * 0.5)),
        i % 3 === 0 ? 1.6 : 1.1,
        0,
        Math.PI * 2,
      );
      ctx.fill();
    }
    drawFourPointStar(ctx, x + w * 0.35, y + h * 0.25, 5, "#fff2be", true);
    drawFourPointStar(ctx, x + w * 0.78, y + h * 0.26, 4.2, "#fff2be", true);

    // Snow mountains
    ctx.fillStyle = "#203d61";
    ctx.beginPath();
    ctx.moveTo(x, y + h);
    ctx.lineTo(x + w * 0.13, y + h * 0.24);
    ctx.lineTo(x + w * 0.26, y + h * 0.65);
    ctx.lineTo(x + w * 0.36, y + h * 0.4);
    ctx.lineTo(x + w * 0.5, y + h);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = "#f5ebd5";
    ctx.beginPath();
    ctx.moveTo(x + w * 0.13, y + h * 0.24);
    ctx.lineTo(x + w * 0.095, y + h * 0.42);
    ctx.lineTo(x + w * 0.13, y + h * 0.37);
    ctx.lineTo(x + w * 0.165, y + h * 0.43);
    ctx.closePath();
    ctx.fill();

    // Valley floor
    ctx.fillStyle = "#1a3352";
    ctx.beginPath();
    ctx.moveTo(x, y + h * 0.82);
    ctx.quadraticCurveTo(x + w * 0.5, y + h * 0.68, x + w, y + h * 0.82);
    ctx.lineTo(x + w, y + h);
    ctx.lineTo(x, y + h);
    ctx.closePath();
    ctx.fill();

    // Headlight beam
    ctx.fillStyle = "rgba(252, 226, 154, 0.35)";
    ctx.beginPath();
    ctx.moveTo(x + w * 0.78, y + h * 0.65);
    ctx.lineTo(x + w, y + h * 0.45);
    ctx.lineTo(x + w, y + h * 0.88);
    ctx.lineTo(x + w * 0.78, y + h * 0.76);
    ctx.closePath();
    ctx.fill();

    // Night express body
    ctx.fillStyle = "#df6e36";
    ctx.beginPath();
    ctx.moveTo(x + w * 0.09, y + h * 0.77);
    ctx.quadraticCurveTo(x + w * 0.45, y + h * 0.62, x + w * 0.72, y + h * 0.52);
    ctx.lineTo(x + w * 0.78, y + h * 0.58);
    ctx.lineTo(x + w * 0.79, y + h * 0.78);
    ctx.lineTo(x + w * 0.09, y + h * 0.87);
    ctx.closePath();
    ctx.fill();

    // Cream stripe & glowing windows
    ctx.strokeStyle = "#f7eedb";
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(x + w * 0.1, y + h * 0.83);
    ctx.lineTo(x + w * 0.79, y + h * 0.73);
    ctx.stroke();

    ctx.fillStyle = "#fce49f";
    for (let i = 0; i < 10; i++) {
      const wx = x + w * (0.14 + i * 0.062);
      const wy = y + h * (0.76 - i * 0.017);
      roundRectPath(ctx, wx, wy, w * 0.044, h * 0.068, 1.5);
      ctx.fill();
    }
    ctx.fillStyle = "#fff9dc";
    ctx.beginPath();
    ctx.arc(x + w * 0.77, y + h * 0.68, 4.2, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
    return;
  }

  // --- DAY WOODCUT STEAM EXPRESS ---
  ctx.fillStyle = "#faf3e3";
  ctx.fillRect(x, y, w, h);

  // Pixel terraced steam cloud
  ctx.strokeStyle = "#df783c";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x + w * 0.34, y + h * 0.25);
  ctx.lineTo(x + w * 0.42, y + h * 0.14);
  ctx.lineTo(x + w * 0.56, y + h * 0.12);
  ctx.lineTo(x + w * 0.65, y + h * 0.22);
  ctx.lineTo(x + w * 0.6, y + h * 0.34);
  ctx.lineTo(x + w * 0.38, y + h * 0.34);
  ctx.closePath();
  ctx.stroke();

  drawFourPointStar(ctx, x + w * 0.84, y + h * 0.22, 6, "#df783c", false);

  // Blue mountain + snow cap
  ctx.fillStyle = "#2f608e";
  ctx.beginPath();
  ctx.moveTo(x, y + h * 0.74);
  ctx.lineTo(x + w * 0.17, y + h * 0.33);
  ctx.lineTo(x + w * 0.35, y + h * 0.62);
  ctx.lineTo(x + w * 0.5, y + h * 0.46);
  ctx.lineTo(x + w * 0.64, y + h * 0.76);
  ctx.lineTo(x, y + h * 0.78);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = "#faf3e3";
  ctx.beginPath();
  ctx.moveTo(x + w * 0.17, y + h * 0.33);
  ctx.lineTo(x + w * 0.11, y + h * 0.5);
  ctx.lineTo(x + w * 0.17, y + h * 0.45);
  ctx.lineTo(x + w * 0.22, y + h * 0.5);
  ctx.closePath();
  ctx.fill();

  // Terracotta hills left & right
  ctx.fillStyle = "#e08046";
  ctx.beginPath();
  ctx.moveTo(x, y + h * 0.62);
  ctx.quadraticCurveTo(x + w * 0.22, y + h * 0.54, x + w * 0.4, y + h * 0.78);
  ctx.lineTo(x, y + h);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(x + w * 0.68, y + h * 0.68);
  ctx.quadraticCurveTo(x + w * 0.84, y + h * 0.46, x + w, y + h * 0.6);
  ctx.lineTo(x + w, y + h);
  ctx.lineTo(x + w * 0.68, y + h);
  ctx.closePath();
  ctx.fill();

  // Foreground dark blue bushes & tracks
  ctx.fillStyle = "#224d78";
  ctx.beginPath();
  ctx.moveTo(x + w * 0.35, y + h);
  ctx.quadraticCurveTo(x + w * 0.6, y + h * 0.76, x + w * 0.86, y + h);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = "#1a3858";
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(x + w * 0.2, y + h * 0.86);
  ctx.quadraticCurveTo(x + w * 0.58, y + h * 0.7, x + w * 0.94, y + h);
  ctx.stroke();

  // Steam train cars & locomotive
  ctx.fillStyle = "#183350";
  ctx.beginPath();
  ctx.moveTo(x + w * 0.21, y + h * 0.76);
  ctx.lineTo(x + w * 0.75, y + h * 0.44);
  ctx.lineTo(x + w * 0.79, y + h * 0.72);
  ctx.lineTo(x + w * 0.23, y + h * 0.85);
  ctx.closePath();
  ctx.fill();

  // Smokestack & cowcatcher
  ctx.fillRect(x + w * 0.69, y + h * 0.34, 10, 14);
  ctx.fillStyle = "#df783c";
  ctx.beginPath();
  ctx.moveTo(x + w * 0.72, y + h * 0.68);
  ctx.lineTo(x + w * 0.8, y + h * 0.66);
  ctx.lineTo(x + w * 0.84, y + h * 0.82);
  ctx.lineTo(x + w * 0.71, y + h * 0.82);
  ctx.closePath();
  ctx.fill();

  // Cream windows
  ctx.fillStyle = "#faf3e3";
  for (let i = 0; i < 7; i++) {
    ctx.fillRect(x + w * (0.25 + i * 0.065), y + h * (0.74 - i * 0.036), 10, 7);
  }
  ctx.restore();
}

/** Draws an 8-lobed scalloped die-cut sticker. */
function drawScallopedMedallion(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  isNight: boolean,
  kicker: string,
  primary: string,
  showCoins: boolean,
): void {
  const traceScallop = (r: number): void => {
    const lobes = 8;
    const amp = r * 0.085;
    ctx.beginPath();
    for (let i = 0; i <= 96; i++) {
      const a = (i / 96) * Math.PI * 2;
      const rr = r + Math.cos(a * lobes) * amp;
      const px = cx + Math.cos(a) * rr;
      const py = cy + Math.sin(a) * rr;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  };

  ctx.save();
  ctx.shadowColor = isNight ? "rgba(92, 222, 180, 0.52)" : "rgba(40, 30, 18, 0.2)";
  ctx.shadowBlur = isNight ? 20 : 14;
  ctx.shadowOffsetY = isNight ? 4 : 6;
  traceScallop(radius);
  ctx.fillStyle = isNight ? "#dff6ea" : "#faf3e3";
  ctx.fill();
  ctx.restore();

  traceScallop(radius - 5);
  ctx.fillStyle = isNight ? "#267262" : "#347f77";
  ctx.fill();

  traceScallop(radius - 11);
  ctx.strokeStyle = isNight ? "#c8f0dd" : "#f5ebd5";
  ctx.lineWidth = 1.6;
  ctx.stroke();

  ctx.textAlign = "center";
  ctx.fillStyle = "#f9f3e2";
  ctx.font = font(18, 800);
  ctx.fillText(truncate(ctx, kicker, radius * 1.45, font(18, 800)), cx, cy - 48);

  const primarySize = primary.length >= 8 ? 24 : primary.length >= 7 ? 27 : 34;
  ctx.font = font(primarySize, 900);
  ctx.fillText(truncate(ctx, primary, radius * 1.48, font(primarySize, 900)), cx, cy - 16);

  if (showCoins) {
    // Stacked coins icon
    ctx.strokeStyle = "#f6ecd4";
    ctx.lineWidth = 1.5;
    for (const [ox, oy] of [
      [cx + 12, cy + 40],
      [cx + 12, cy + 34],
      [cx + 12, cy + 28],
      [cx - 10, cy + 44],
      [cx - 10, cy + 38],
    ] as const) {
      ctx.fillStyle = "#2b786d";
      ctx.beginPath();
      ctx.ellipse(ox, oy, 12, 4.5, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    drawFourPointStar(ctx, cx - 34, cy + 36, 5.5, "#f6ecd4", false);
    drawFourPointStar(ctx, cx + 34, cy + 36, 5.5, "#f6ecd4", false);
  }
}

/** Draws the warm cream flip calendar card with twin binder rings and 2×7 grid. */
function drawFlipCalendarCard(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  label: string,
  value: string,
  isNight: boolean,
): void {
  ctx.save();
  ctx.translate(x + w / 2, y + h / 2);
  ctx.rotate((3 * Math.PI) / 180);
  ctx.translate(-(x + w / 2), -(y + h / 2));

  // Shadowed cream card
  ctx.save();
  ctx.shadowColor = isNight ? "rgba(246, 218, 156, 0.36)" : "rgba(40, 30, 18, 0.2)";
  ctx.shadowBlur = isNight ? 18 : 14;
  ctx.shadowOffsetY = 6;
  ctx.fillStyle = "#faf3e3";
  roundRectPath(ctx, x, y, w, h, 18);
  ctx.fill();
  ctx.restore();

  // Orange header
  ctx.save();
  roundRectPath(ctx, x, y, w, h, 18);
  ctx.clip();
  ctx.fillStyle = "#dc7239";
  ctx.fillRect(x, y, w, 32);
  ctx.restore();

  ctx.strokeStyle = "#f0d7a8";
  ctx.lineWidth = 2;
  roundRectPath(ctx, x, y, w, h, 18);
  ctx.stroke();

  // Twin metal binder rings
  for (const rx of [x + 34, x + w - 44]) {
    ctx.fillStyle = "#faf3e3";
    roundRectPath(ctx, rx, y - 10, 12, 24, 6);
    ctx.fill();
    ctx.strokeStyle = "#2b3f57";
    ctx.lineWidth = 3;
    roundRectPath(ctx, rx, y - 10, 12, 24, 6);
    ctx.stroke();
  }

  ctx.textAlign = "center";
  ctx.fillStyle = "#1a2d44";
  ctx.font = font(17, 800);
  ctx.fillText(label, x + w / 2, y + 44);
  ctx.font = font(34, 900);
  ctx.fillText(truncate(ctx, value, w - 24, font(34, 900)), x + w / 2, y + 68);

  // 2×7 mini calendar cells
  const cellW = 16;
  const cellH = 12;
  const gap = 5;
  const gridW = 7 * cellW + 6 * gap;
  const gx0 = x + (w - gridW) / 2;
  const gy0 = y + h - 42;
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 7; col++) {
      ctx.fillStyle = row === 0 && col === 6 ? "#df6b35" : "#f0c29a";
      roundRectPath(ctx, gx0 + col * (cellW + gap), gy0 + row * (cellH + gap), cellW, cellH, 2.5);
      ctx.fill();
    }
  }

  ctx.restore();
}

/** Draws a curved golden/crimson laurel leaf wreath branch on Canvas 2D. */
function drawCanvasLaurel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  height: number,
  side: "left" | "right",
  color: string,
): void {
  ctx.save();
  ctx.translate(x, y);
  if (side === "right") ctx.scale(-1, 1);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(24, height);
  ctx.bezierCurveTo(-4, height * 0.78, -6, height * 0.3, 18, 0);
  ctx.stroke();

  const leaves = 7;
  for (let i = 0; i < leaves; i++) {
    const t = (i + 0.5) / leaves;
    const ly = height * (1 - t);
    const lx = 14 - Math.sin(t * Math.PI) * 12;
    ctx.save();
    ctx.translate(lx - 7, ly);
    ctx.rotate(-0.7);
    ctx.beginPath();
    ctx.ellipse(0, 0, 8, 3.3, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.translate(lx + 7, ly + 4);
    ctx.rotate(0.45);
    ctx.beginPath();
    ctx.ellipse(0, 0, 7.5, 3.1, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  ctx.restore();
}

/** Draws a miniature corner postage stamp on Canvas 2D. */
function drawCornerStamp(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  angleDeg: number,
  kind: "mountain" | "pines" | "night",
): void {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((angleDeg * Math.PI) / 180);
  ctx.shadowColor = "rgba(0,0,0,0.22)";
  ctx.shadowBlur = 8;
  ctx.shadowOffsetY = 3;
  ctx.fillStyle = "#fffdf6";
  ctx.fillRect(-24, -24, 48, 48);
  ctx.shadowColor = "transparent";

  if (kind === "night") {
    ctx.fillStyle = "#183150";
    ctx.fillRect(-19, -19, 38, 38);
    ctx.fillStyle = "#f8df8c";
    ctx.beginPath();
    ctx.arc(8, -8, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#dc6e38";
    ctx.beginPath();
    ctx.moveTo(-19, 19);
    ctx.lineTo(-4, -2);
    ctx.lineTo(10, 11);
    ctx.lineTo(19, 2);
    ctx.lineTo(19, 19);
    ctx.closePath();
    ctx.fill();
  } else if (kind === "mountain") {
    ctx.fillStyle = "#6995bd";
    ctx.fillRect(-19, -19, 38, 38);
    ctx.fillStyle = "#2e5c8a";
    ctx.beginPath();
    ctx.moveTo(-19, 19);
    ctx.lineTo(0, -10);
    ctx.lineTo(19, 19);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#fbf5e8";
    ctx.beginPath();
    ctx.moveTo(0, -10);
    ctx.lineTo(-7, 2);
    ctx.lineTo(0, -1);
    ctx.lineTo(7, 2);
    ctx.closePath();
    ctx.fill();
  } else {
    ctx.fillStyle = "#f4cca0";
    ctx.fillRect(-19, -19, 38, 38);
    ctx.fillStyle = "#d86e34";
    ctx.beginPath();
    ctx.moveTo(5, -11);
    ctx.lineTo(-5, 10);
    ctx.lineTo(15, 10);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#c45f2c";
    ctx.beginPath();
    ctx.moveTo(-7, -3);
    ctx.lineTo(-15, 13);
    ctx.lineTo(1, 13);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function renderVerticalPosterCanvas(
  ctx: CanvasRenderingContext2D,
  options: RenderAnnualReportCanvasOptions,
  palette: ExportPalette,
  ottoAssets?: LoadedOttoPosterAssets,
): void {
  const { report, classification, ctx: fmt, theme, privacy } = options;
  const isNight = theme === "night";
  const showUsd = canDisplayUsd(classification, privacy);
  const privacyActive = privacy.hideCost || privacy.maskNames;
  const W = 540;
  const H = 960;

  drawGraphPaper(ctx, W, H, palette, isNight);
  ctx.textBaseline = "top";

  // Top header row
  ctx.fillStyle = palette.ink;
  ctx.font = font(15, 800);
  ctx.textAlign = "left";
  ctx.fillText(fmt.messages.eyebrow, isNight ? 72 : 34, 28);

  ctx.save();
  ctx.translate(W - 64, 34);
  ctx.rotate((-4 * Math.PI) / 180);
  ctx.fillStyle = "#eadbc1";
  roundRectPath(ctx, -34, -14, 68, 28, 3);
  ctx.fill();
  ctx.strokeStyle = "rgba(120, 98, 68, 0.5)";
  ctx.setLineDash([3, 2]);
  ctx.beginPath();
  ctx.moveTo(-18, -12);
  ctx.lineTo(-18, 12);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = "#1d2e42";
  ctx.font = font(14, 800);
  ctx.textAlign = "center";
  ctx.fillText(String(report.year), 6, -7);
  ctx.restore();

  // Main title
  ctx.fillStyle = palette.ink;
  ctx.font = font(31, 900);
  ctx.textAlign = "center";
  ctx.fillText(
    truncate(ctx, resolveJournalTitle(report, classification, fmt.messages), W - 76, font(31, 900)),
    W / 2,
    68,
  );

  // Dotted flight trail
  ctx.save();
  ctx.strokeStyle = isNight ? "rgba(244, 211, 130, 0.7)" : "rgba(90, 82, 72, 0.6)";
  ctx.lineWidth = 1.5;
  ctx.setLineDash([5, 5]);
  ctx.beginPath();
  ctx.moveTo(156, 114);
  ctx.bezierCurveTo(212, 130, 290, 98, 368, 116);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();

  // --- HERO PERFORATED TRAIN TICKET ---
  const tx = 36;
  const ty = 132;
  const tw = W - 72;
  const th = 240;
  drawPerforatedTicket(
    ctx,
    tx,
    ty,
    tw,
    th,
    palette.ticketOuter,
    palette.ticketBg,
    palette.ticketFrame,
    palette.shadow,
    -1.4,
  );
  drawWashiTape(ctx, tx + 24, ty + 18, 86, 20, -30, isNight ? palette.tapeMint : palette.tapeBlue);
  drawWashiTape(ctx, tx + tw - 24, ty + th - 14, 82, 20, -28, palette.tapeGold);
  if (ottoAssets?.stamp) {
    ctx.save();
    ctx.translate(tx + tw - 6, ty + 24);
    ctx.rotate((7 * Math.PI) / 180);
    ctx.shadowColor = "rgba(0, 0, 0, 0.28)";
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 4;
    ctx.drawImage(ottoAssets.stamp, -30, -32, 60, 63);
    ctx.restore();
  } else if (isNight) {
    drawCornerStamp(ctx, tx + tw + 6, ty + 54, 10, "night");
  }
  if (ottoAssets?.postmark) {
    ctx.save();
    ctx.translate(tx + tw - 62, ty + th - 64);
    ctx.rotate((-8 * Math.PI) / 180);
    ctx.globalAlpha = 0.84;
    ctx.drawImage(ottoAssets.postmark, -44, -28, 88, 56);
    ctx.restore();
  }

  const hero = formatHeroVolume(report, classification, fmt);
  ctx.save();
  ctx.translate(W / 2, ty + th / 2);
  ctx.rotate((-1.4 * Math.PI) / 180);
  ctx.translate(-W / 2, -(ty + th / 2));

  ctx.fillStyle = "#162e49";
  ctx.font = font(34, 900);
  ctx.textAlign = "center";
  ctx.fillText(truncate(ctx, hero.primary, tw - 66, font(34, 900)), W / 2, ty + 24);

  const subParts: string[] = [];
  if (hero.secondary) subParts.push(hero.secondary);
  if (showUsd && report.totals.costUsd > 0) {
    subParts.push(
      fill(fmt.messages.equivalentCost, { cost: formatAnnualUsd(report.totals.costUsd) }),
    );
  }
  if (subParts.length > 0) {
    ctx.fillStyle = "#263f5b";
    ctx.font = font(16, 800);
    ctx.fillText(truncate(ctx, subParts.join(" · "), tw - 68, font(16, 800)), W / 2, ty + 68);
  }

  if (ottoAssets?.medal) {
    const medalH = 122;
    const medalW = Math.round((medalH * 384) / 370);
    ctx.save();
    ctx.shadowColor = "rgba(24, 18, 10, 0.2)";
    ctx.shadowBlur = 12;
    ctx.shadowOffsetY = 5;
    ctx.drawImage(ottoAssets.medal, W / 2 - medalW / 2, ty + 96, medalW, medalH);
    ctx.restore();
  } else {
    drawDetailedTrain(ctx, tx + 32, ty + 102, tw - 64, 114, isNight);
  }
  ctx.restore();

  const archetype = resolveArchetypeDisplay(
    classification.primaryArchetype,
    report,
    classification,
    fmt,
  );

  // ============================================================================
  // PRIVACY-SHIELD SHARE LAYOUT
  // ============================================================================
  if (privacyActive) {
    // Twin serrated mini stubs (Active Days + Cache Hit / Streak)
    const stubY = 398;
    const stubW = (W - 72 - 18) / 2;
    const stubH = 98;
    drawPerforatedTicket(
      ctx,
      36,
      stubY,
      stubW,
      stubH,
      "#fbf0be",
      "#fbf0be",
      "rgba(206, 154, 46, 0.58)",
      palette.shadow,
      -1.4,
      8,
    );
    drawWashiTape(ctx, 36 + stubW / 2, stubY + 2, 58, 15, -2, palette.tapeGold);
    ctx.fillStyle = "#1a2d44";
    ctx.textAlign = "center";
    ctx.font = font(14, 800);
    ctx.fillText(fmt.messages.activeDaysLabel, 36 + stubW / 2, stubY + 20);
    ctx.font = font(30, 900);
    ctx.fillText(
      fill(fmt.messages.activeDaysUnit, {
        count: formatAnnualInteger(report.streaks.activeDays, fmt.locale),
      }),
      36 + stubW / 2,
      stubY + 46,
    );

    const stub2X = 36 + stubW + 18;
    drawPerforatedTicket(
      ctx,
      stub2X,
      stubY,
      stubW,
      stubH,
      "#d9eaf6",
      "#d9eaf6",
      "rgba(56, 120, 174, 0.52)",
      palette.shadow,
      1.3,
      8,
    );
    drawWashiTape(ctx, stub2X + stubW / 2, stubY + 2, 58, 15, 2, palette.tapeBlue);
    ctx.fillStyle = "#1a2d44";
    ctx.font = font(14, 800);
    const rightStubLabel =
      classification.cacheHitRatePercent !== null
        ? fmt.messages.cacheBadgeTitle
        : fmt.messages.streakLabel;
    const rightStubVal =
      classification.cacheHitRatePercent !== null
        ? formatAnnualPercent(classification.cacheHitRatePercent, 1)
        : fill(fmt.messages.streakUnit, {
            count: formatAnnualInteger(report.streaks.longestStreak, fmt.locale),
          });
    ctx.fillText(rightStubLabel, stub2X + stubW / 2, stubY + 20);
    ctx.font = font(30, 900);
    ctx.fillText(
      truncate(ctx, rightStubVal, stubW - 32, font(30, 900)),
      stub2X + stubW / 2,
      stubY + 46,
    );

    // Binder-punched anonymized project distribution strip
    const distY = 516;
    const distH = 172;
    ctx.save();
    ctx.shadowColor = palette.shadow;
    ctx.shadowBlur = 14;
    ctx.shadowOffsetY = 5;
    ctx.fillStyle = "#faf3e3";
    roundRectPath(ctx, 36, distY, W - 72, distH, 8);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = "rgba(166, 148, 118, 0.52)";
    ctx.lineWidth = 1.4;
    roundRectPath(ctx, 36, distY, W - 72, distH, 8);
    ctx.stroke();
    drawWashiTape(ctx, W / 2, distY, 64, 16, -1, palette.tapeGold);

    // 5 Binder punch holes down the left side
    for (let i = 0; i < 5; i++) {
      ctx.fillStyle = palette.paperBg;
      ctx.beginPath();
      ctx.arc(54, distY + 24 + i * 31, 5.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "rgba(120, 106, 86, 0.42)";
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    ctx.fillStyle = "#162b44";
    ctx.font = font(16, 900);
    ctx.textAlign = "center";
    ctx.fillText(fmt.messages.posterShareDistTitle, W / 2 + 10, distY + 18);

    const projectSum = report.byProject.reduce((acc, p) => acc + (p.tokens || p.requests), 0);
    const top3 = report.byProject.slice(0, 3);
    const top3Sum = top3.reduce((acc, p) => acc + (p.tokens || p.requests), 0);
    const rows = top3.map((row, idx) => ({
      label: displayProjectLabel(row.project, idx, privacy, fmt),
      share: projectSum > 0 ? ((row.tokens || row.requests) / projectSum) * 100 : 0,
      color: SCRAPBOOK_HARNESS_COLORS[idx % SCRAPBOOK_HARNESS_COLORS.length]!,
    }));
    const rest = Math.max(0, projectSum - top3Sum);
    if (rest > 0 && report.byProject.length > 3) {
      rows.push({
        label: fmt.messages.posterOtherProjects,
        share: projectSum > 0 ? (rest / projectSum) * 100 : 0,
        color: SCRAPBOOK_HARNESS_COLORS[3],
      });
    }
    rows.slice(0, 4).forEach((entry, idx) => {
      const ry = distY + 50 + idx * 29;
      ctx.fillStyle = "#1c2e44";
      ctx.font = font(13.5, 800);
      ctx.textAlign = "left";
      ctx.fillText(
        truncate(
          ctx,
          `${entry.label} (${formatAnnualPercent(entry.share, 0)})`,
          166,
          font(13.5, 800),
        ),
        76,
        ry,
      );
      const bx = 250;
      const maxBw = W - 72 - 226;
      ctx.fillStyle = "rgba(28, 45, 66, 0.08)";
      roundRectPath(ctx, bx, ry + 1, maxBw, 15, 6);
      ctx.fill();
      ctx.fillStyle = entry.color;
      roundRectPath(ctx, bx, ry + 1, Math.max(14, (maxBw * entry.share) / 100), 15, 6);
      ctx.fill();
    });

    // Triple serrated colorful mini-stubs
    const triY = 708;
    const triW = (W - 72 - 20) / 3;
    const triH = 82;
    const c = report.collaboration;
    const triples = [
      {
        bg: "#fbf0be",
        border: "rgba(206, 154, 46, 0.58)",
        val: fill(fmt.messages.countUnitPeople, {
          count: formatAnnualInteger(Math.max(1, classification.activeHarnessesCount), fmt.locale),
        }),
        label: fmt.messages.triplePartners,
        angle: -1.1,
      },
      {
        bg: "#d9eaf6",
        border: "rgba(56, 120, 174, 0.52)",
        val:
          c.handoffsTotal > 0
            ? fill(fmt.messages.countUnitTimes, {
                count: formatAnnualInteger(c.handoffsTotal, fmt.locale),
              })
            : formatAnnualInteger(
                Math.max(1, report.totalModels || report.byModel.length),
                fmt.locale,
              ),
        label: c.handoffsTotal > 0 ? fmt.messages.tripleHandoffs : fmt.messages.tripleModels,
        angle: 0,
      },
      {
        bg: "#e9e0f6",
        border: "rgba(132, 100, 179, 0.52)",
        val:
          c.scheduleRunsTotal > 0
            ? fill(fmt.messages.countUnitTimes, {
                count: formatAnnualInteger(c.scheduleRunsTotal, fmt.locale),
              })
            : fill(fmt.messages.streakUnit, {
                count: formatAnnualInteger(report.streaks.longestStreak, fmt.locale),
              }),
        label: c.scheduleRunsTotal > 0 ? fmt.messages.tripleSchedules : fmt.messages.tripleStreak,
        angle: 1.1,
      },
    ];
    triples.forEach((item, idx) => {
      const ix = 36 + idx * (triW + 10);
      drawPerforatedTicket(
        ctx,
        ix,
        triY,
        triW,
        triH,
        item.bg,
        item.bg,
        item.border,
        palette.shadow,
        item.angle,
        7,
      );
      ctx.fillStyle = "#1a2d44";
      ctx.textAlign = "center";
      ctx.font = font(21, 900);
      ctx.fillText(truncate(ctx, item.val, triW - 26, font(21, 900)), ix + triW / 2, triY + 18);
      ctx.font = font(13, 800);
      ctx.fillText(item.label, ix + triW / 2, triY + 48);
    });

    // Crimson padlock archetype rubber stamp + corner stamps
    drawCornerStamp(ctx, 64, 856, -10, isNight ? "night" : "mountain");
    drawCornerStamp(ctx, 94, 876, 8, "pines");

    ctx.save();
    ctx.translate(W / 2 + 12, 852);
    ctx.rotate((-2 * Math.PI) / 180);
    ctx.strokeStyle = palette.accentCrimson;
    ctx.lineWidth = 3;
    roundRectPath(ctx, -142, -32, 284, 64, 10);
    ctx.stroke();
    ctx.lineWidth = 1.4;
    roundRectPath(ctx, -135, -25, 270, 50, 7);
    ctx.stroke();
    ctx.fillStyle = palette.accentCrimson;
    ctx.font = font(28, 900);
    ctx.textAlign = "center";
    ctx.fillText(truncate(ctx, archetype.title, 232, font(28, 900)), 0, -14);
    ctx.restore();

    // Bottom attribution with GitHub Octocat icon
    drawGithubAttributionFooter(ctx, W, H - 34, palette);
    return;
  }

  // ============================================================================
  // MIDNIGHT STARLIGHT & DAY ULTIMATE POSTER LAYOUT
  // ============================================================================
  const midY = 486;
  // Left: 8-lobed scalloped emerald sticker (Annual API Spend, or Longest Streak when USD hidden)
  const leftKicker =
    showUsd && report.totals.costUsd > 0 ? fmt.messages.annualSpendShort : fmt.messages.streakLabel;
  const leftVal =
    showUsd && report.totals.costUsd > 0
      ? formatAnnualUsd(report.totals.costUsd)
      : fill(fmt.messages.streakUnit, {
          count: formatAnnualInteger(report.streaks.longestStreak, fmt.locale),
        });
  drawScallopedMedallion(
    ctx,
    152,
    midY,
    92,
    isNight,
    leftKicker,
    leftVal,
    showUsd && report.totals.costUsd > 0,
  );
  drawWashiTape(ctx, 148, midY - 92, 68, 17, -9, palette.tapeGold);

  // Right: Warm cream flip calendar card
  drawFlipCalendarCard(
    ctx,
    296,
    midY - 88,
    196,
    182,
    fmt.messages.activeDaysLabel,
    fill(fmt.messages.activeDaysUnit, {
      count: formatAnnualInteger(report.streaks.activeDays, fmt.locale),
    }),
    isNight,
  );
  drawWashiTape(ctx, 430, midY - 86, 58, 16, 22, palette.tapeMint);

  // Compact 5-bucket or Credits summary ribbon in Day mode (or subtle separator in Night)
  const crestY = 636;
  const crestH = 248;

  if (!isNight && classification.visibility.showFiveBuckets) {
    const buckets = buildAnnualFiveBuckets(report.totals, fmt.messages);
    const trackX = 56;
    const trackY = 602;
    const trackW = W - 112;
    ctx.save();
    roundRectPath(ctx, trackX, trackY, trackW, 14, 7);
    ctx.clip();
    let curX = trackX;
    for (const b of buckets) {
      const segW = Math.max(6, b.share * trackW);
      ctx.fillStyle = b.color;
      ctx.fillRect(curX, trackY, segW, 14);
      curX += segW;
    }
    ctx.restore();
  } else if (!isNight && classification.visibility.showCredits) {
    const credits = groupAnnualCreditsByHarness(report.credits, fmt);
    if (credits[0]) {
      ctx.fillStyle = palette.muted;
      ctx.font = font(12.5, 700);
      ctx.textAlign = "center";
      ctx.fillText(
        credits
          .slice(0, 2)
          .map((c) => `${c.label} ${c.formatted}`)
          .join(" · "),
        W / 2,
        602,
      );
    }
  }

  // Grand Hexagonal / Arched Gilded Laurel Crest
  ctx.save();
  ctx.shadowColor = isNight ? "rgba(240, 202, 114, 0.28)" : palette.shadow;
  ctx.shadowBlur = 22;
  ctx.shadowOffsetY = 8;
  ctx.fillStyle = isNight ? "#12243e" : "#fffcf3";
  roundRectPath(ctx, 36, crestY, W - 72, crestH, 28);
  ctx.fill();
  ctx.restore();

  const crestBorder = isNight ? "#f0ca72" : palette.accentCrimson;
  ctx.strokeStyle = crestBorder;
  ctx.lineWidth = 3;
  roundRectPath(ctx, 36, crestY, W - 72, crestH, 28);
  ctx.stroke();

  ctx.strokeStyle = isNight ? "rgba(240, 202, 114, 0.56)" : "rgba(184, 55, 44, 0.45)";
  ctx.lineWidth = 1.6;
  roundRectPath(ctx, 44, crestY + 8, W - 88, crestH - 16, 22);
  ctx.stroke();

  // Top & Bottom 5-point stars
  drawFivePointStar(ctx, W / 2, crestY + 26, 11, 5, crestBorder);
  drawFivePointStar(ctx, W / 2, crestY + crestH - 26, 11, 5, crestBorder);

  // Horizontal decorative gold rules beside bottom star
  ctx.strokeStyle = crestBorder;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(W / 2 - 96, crestY + crestH - 26);
  ctx.lineTo(W / 2 - 22, crestY + crestH - 26);
  ctx.moveTo(W / 2 + 22, crestY + crestH - 26);
  ctx.lineTo(W / 2 + 96, crestY + crestH - 26);
  ctx.stroke();

  // Flanking golden/crimson laurel branches
  drawCanvasLaurel(ctx, 62, crestY + 42, crestH - 86, "left", crestBorder);
  drawCanvasLaurel(ctx, W - 62, crestY + 42, crestH - 86, "right", crestBorder);

  // Crest typography
  ctx.textAlign = "center";
  ctx.fillStyle = crestBorder;
  ctx.font = font(18, 800);
  ctx.fillText(fmt.messages.posterArchetypeLabel, W / 2, crestY + 52);

  ctx.fillStyle = isNight ? "#f7d982" : palette.accentCrimson;
  ctx.font = font(42, 900);
  ctx.fillText(truncate(ctx, archetype.title, W - 180, font(42, 900)), W / 2, crestY + 88);

  ctx.fillStyle = palette.ink;
  ctx.font = font(14, 600);
  ctx.fillText(truncate(ctx, archetype.subtitle, W - 186, font(14, 600)), W / 2, crestY + 148);

  ctx.fillStyle = palette.muted;
  ctx.font = font(12, 500);
  ctx.fillText(truncate(ctx, archetype.reason, W - 186, font(12, 500)), W / 2, crestY + 174);

  // Bottom attribution with GitHub Octocat icon
  drawGithubAttributionFooter(ctx, W, H - 34, palette);
}

function drawGithubAttributionFooter(
  ctx: CanvasRenderingContext2D,
  canvasWidth: number,
  y: number,
  palette: ExportPalette,
  prefixText?: string,
): void {
  ctx.save();
  const labelFont = font(11.5, 600);
  ctx.font = labelFont;
  const prefix = prefixText ? `${prefixText} · ` : "";
  const prefixW = prefix ? ctx.measureText(prefix).width : 0;
  const repoW = ctx.measureText(RECEIPT_GITHUB_LABEL).width;
  const iconSize = 13;
  const iconGap = 5;
  const totalW = prefixW + iconSize + iconGap + repoW;
  const startX = (canvasWidth - totalW) / 2;

  ctx.fillStyle = palette.muted;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  if (prefix) {
    ctx.fillText(prefix, startX, y);
  }

  ctx.save();
  ctx.fillStyle = palette.muted;
  ctx.translate(startX + prefixW, y - 0.5);
  ctx.scale(iconSize / 24, iconSize / 24);
  if (typeof Path2D === "function") {
    ctx.fill(new Path2D(RECEIPT_GITHUB_OCTOCAT_PATH));
  } else {
    ctx.beginPath();
    ctx.arc(12, 12, 10, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  ctx.fillStyle = palette.muted;
  ctx.font = labelFont;
  ctx.fillText(RECEIPT_GITHUB_LABEL, startX + prefixW + iconSize + iconGap, y);
  ctx.restore();
}

/** Renders the vertical annual journal poster (9:16) onto a 2x DPR Canvas (1080×1920). */
export function renderAnnualReportToCanvas(
  options: RenderAnnualReportCanvasOptions,
  ottoAssets?: LoadedOttoPosterAssets,
): HTMLCanvasElement {
  const scale = options.scale ?? 2;
  const doc = options.document ?? globalThis.document;
  const logicalW = 540;
  const logicalH = 960;

  const canvas = doc.createElement("canvas");
  canvas.width = Math.round(logicalW * scale);
  canvas.height = Math.round(logicalH * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;

  ctx.scale(scale, scale);
  const palette = options.theme === "night" ? NIGHT_PALETTE : DAY_PALETTE;
  renderVerticalPosterCanvas(ctx, options, palette, ottoAssets);
  return canvas;
}

/** Encodes the rendered annual journal Canvas as a 2x PNG Blob (preloading Retina Otto art). */
export async function renderAnnualReportPngBlob(
  options: RenderAnnualReportCanvasOptions,
): Promise<Blob> {
  const ottoAssets = await preloadOttoPosterAssets(options.theme);
  const canvas = renderAnnualReportToCanvas(options, ottoAssets);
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

export function annualReportFileName(year: number, theme: AnnualReportTheme): string {
  return `codexhost-annual-journal-${year}-${theme}.png`;
}
