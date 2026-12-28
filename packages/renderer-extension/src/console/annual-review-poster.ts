/*
 * Offline 2x Canvas PNG renderer and matching live DOM preview for the CodexHost
 * machine-wide Agent Annual Review commemorative poster.
 *
 * Visual layout informed by MIT-licensed open-source primitives:
 * - Kanshō KPI Metric Card & Token Budget Meter (MIT License)
 * - affectUI Clean Card grammar (MIT License)
 */

import { h } from "./dom.js";
import {
  ANNUAL_SERIES_HEX_DARK,
  ANNUAL_SERIES_HEX_LIGHT,
  type AnnualReviewPosterModel,
  type AnnualReviewPosterTheme,
} from "./annual-review-format.js";
import { RECEIPT_GITHUB_LABEL } from "./receipt-image.js";
import { createRendererSettingsBrandGlyph, createRendererSettingsIcon } from "../settings/icons.js";

const GITHUB_OCTOCAT_PATH =
  "M12 .297C5.37.297 0 5.67 0 12.297c0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.043-1.61-4.043-1.61-.546-1.387-1.333-1.756-1.333-1.756-1.09-.745.083-.729.083-.729 1.205.084 1.838 1.237 1.838 1.237 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.467-1.334-5.467-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23a11.5 11.5 0 0 1 3-.405c1.02.005 2.045.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12";

const UI_FONT =
  '-apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Hiragino Sans GB", "Segoe UI", "Microsoft YaHei", sans-serif';
const MONO_FONT =
  'ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, "Liberation Mono", "PingFang SC", sans-serif';

interface PosterPalette {
  readonly backdrop: string;
  readonly cardBg: string;
  readonly cardBorder: string;
  readonly tileBg: string;
  readonly tileBorder: string;
  readonly auraPrimary: string;
  readonly auraSecondary: string;
  readonly ink: string;
  readonly muted: string;
  readonly subtle: string;
  readonly accent: string;
  readonly accentSoft: string;
  readonly savingsInk: string;
  readonly savingsBg: string;
  readonly divider: string;
  readonly track: string;
  readonly barIdle: string;
  readonly barPeak: string;
  readonly shadow: string;
  readonly series: readonly string[];
}

const DARK_PALETTE: PosterPalette = {
  backdrop: "#0b0d12",
  cardBg: "#13161e",
  cardBorder: "rgba(255, 255, 255, 0.11)",
  tileBg: "rgba(255, 255, 255, 0.038)",
  tileBorder: "rgba(255, 255, 255, 0.08)",
  auraPrimary: "rgba(76, 154, 255, 0.24)",
  auraSecondary: "rgba(38, 189, 135, 0.12)",
  ink: "#f4f6fa",
  muted: "#a0a8b8",
  subtle: "#6d7586",
  accent: "#66aaf9",
  accentSoft: "rgba(102, 170, 249, 0.15)",
  savingsInk: "#4ade80",
  savingsBg: "rgba(74, 222, 128, 0.14)",
  divider: "rgba(255, 255, 255, 0.09)",
  track: "rgba(255, 255, 255, 0.08)",
  barIdle: "rgba(102, 170, 249, 0.34)",
  barPeak: "#66aaf9",
  shadow: "rgba(0, 0, 0, 0.56)",
  series: ANNUAL_SERIES_HEX_DARK,
};

const LIGHT_PALETTE: PosterPalette = {
  backdrop: "#e9e7e0",
  cardBg: "#fdfcf9",
  cardBorder: "rgba(15, 23, 42, 0.1)",
  tileBg: "rgba(15, 23, 42, 0.03)",
  tileBorder: "rgba(15, 23, 42, 0.075)",
  auraPrimary: "rgba(30, 110, 208, 0.13)",
  auraSecondary: "rgba(21, 148, 103, 0.09)",
  ink: "#12141a",
  muted: "#575f6e",
  subtle: "#7e8694",
  accent: "#0b75d1",
  accentSoft: "rgba(11, 117, 209, 0.1)",
  savingsInk: "#137a4c",
  savingsBg: "rgba(22, 120, 74, 0.1)",
  divider: "rgba(15, 23, 42, 0.09)",
  track: "rgba(15, 23, 42, 0.075)",
  barIdle: "rgba(11, 117, 209, 0.28)",
  barPeak: "#0b75d1",
  shadow: "rgba(15, 23, 42, 0.16)",
  series: ANNUAL_SERIES_HEX_LIGHT,
};

export interface RenderAnnualPosterCanvasOptions {
  readonly model: AnnualReviewPosterModel;
  readonly theme: AnnualReviewPosterTheme;
  readonly scale?: number;
  readonly document?: Document;
}

const CARD_W = 460;
const OUTER_PAD = 24;
const INNER_PAD = 26;

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function truncateCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  font: string,
): string {
  if (maxWidth <= 0) return "";
  ctx.font = font;
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ellipsis = "…";
  const ellipsisW = ctx.measureText(ellipsis).width;
  if (ellipsisW >= maxWidth) return ellipsis;
  let end = text.length;
  while (end > 0 && ctx.measureText(text.slice(0, end)).width + ellipsisW > maxWidth) {
    end -= 1;
  }
  return `${text.slice(0, Math.max(0, end)).trimEnd()}${ellipsis}`;
}

function drawBrandMark(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  color: string,
): void {
  ctx.save();
  ctx.translate(x, y);
  const scale = size / 40;
  ctx.scale(scale, scale);
  ctx.translate(-12.8, -12.2);
  ctx.strokeStyle = color;
  ctx.lineWidth = 3.2;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.arc(32.8, 32.2, 14.35, 0.6, Math.PI * 2 - 0.6);
  ctx.stroke();
  ctx.fillStyle = color;
  roundRectPath(ctx, 27.6, 27, 10.4, 10.4, 2.4);
  ctx.fill();
  ctx.restore();
}

/**
 * Renders the commemorative Annual Review poster onto an offscreen HTMLCanvasElement at 2x DPR.
 * Every text drawn comes exclusively from the pre-sanitized `AnnualReviewPosterModel`.
 */
export function renderAnnualReviewPosterToCanvas(
  options: RenderAnnualPosterCanvasOptions,
): HTMLCanvasElement {
  const { model, theme } = options;
  const scale = options.scale ?? 2;
  const doc = options.document ?? globalThis.document;
  const p = theme === "dark" ? DARK_PALETTE : LIGHT_PALETTE;

  const contentW = CARD_W - INNER_PAD * 2;
  const agentsCount = model.agents.length;
  const highlightsCount = model.highlights.length;

  // Compute exact dynamic height so poster fits every section with editorial breathing room.
  let cardH = INNER_PAD;
  cardH += 24; // top eyebrow row
  cardH += 16 + 64; // monumental year + archetype
  if (model.dateSpan || model.scopeLabel) cardH += 22;
  if (model.cacheSavedBadge) cardH += 28;
  cardH += 18; // gap before 2x2 metric grid
  cardH += 72 * 2 + 10; // 2x2 KPI tiles
  if (agentsCount > 0) {
    cardH += 20 + 16 + 10 + 10 + 12 + agentsCount * 24; // section head + segmented bar + rows
  }
  cardH += 20 + 16 + 56 + 14; // 12-month pulse sparkline + labels
  if (highlightsCount > 0) {
    cardH += 16 + 12 + highlightsCount * 30;
  }
  cardH += 20 + 1 + 16 + 18 + INNER_PAD; // divider + footer

  const logicalW = CARD_W + OUTER_PAD * 2;
  const logicalH = cardH + OUTER_PAD * 2;

  const canvas = doc.createElement("canvas");
  canvas.width = Math.round(logicalW * scale);
  canvas.height = Math.round(logicalH * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;

  ctx.scale(scale, scale);
  ctx.textBaseline = "top";

  // Backdrop
  ctx.fillStyle = p.backdrop;
  ctx.fillRect(0, 0, logicalW, logicalH);

  // Elevated card surface
  ctx.save();
  ctx.shadowColor = p.shadow;
  ctx.shadowBlur = 32;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 14;
  ctx.fillStyle = p.cardBg;
  roundRectPath(ctx, OUTER_PAD, OUTER_PAD, CARD_W, cardH, 20);
  ctx.fill();
  ctx.restore();

  // Ambient single-focus radial aura clipped inside the card
  ctx.save();
  roundRectPath(ctx, OUTER_PAD, OUTER_PAD, CARD_W, cardH, 20);
  ctx.clip();
  const aura1 = ctx.createRadialGradient(
    OUTER_PAD + CARD_W * 0.88,
    OUTER_PAD + 24,
    12,
    OUTER_PAD + CARD_W * 0.88,
    OUTER_PAD + 24,
    260,
  );
  aura1.addColorStop(0, p.auraPrimary);
  aura1.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = aura1;
  ctx.fillRect(OUTER_PAD, OUTER_PAD, CARD_W, 280);

  const aura2 = ctx.createRadialGradient(
    OUTER_PAD + CARD_W * 0.14,
    OUTER_PAD + cardH * 0.86,
    8,
    OUTER_PAD + CARD_W * 0.14,
    OUTER_PAD + cardH * 0.86,
    210,
  );
  aura2.addColorStop(0, p.auraSecondary);
  aura2.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = aura2;
  ctx.fillRect(OUTER_PAD, OUTER_PAD + cardH - 240, CARD_W, 240);
  ctx.restore();

  // Crisp card border
  ctx.save();
  ctx.strokeStyle = p.cardBorder;
  ctx.lineWidth = 1;
  roundRectPath(ctx, OUTER_PAD + 0.5, OUTER_PAD + 0.5, CARD_W - 1, cardH - 1, 20);
  ctx.stroke();
  ctx.restore();

  const leftX = OUTER_PAD + INNER_PAD;
  const rightX = OUTER_PAD + CARD_W - INNER_PAD;
  let y = OUTER_PAD + INNER_PAD;

  // Row 1: Brand mark + eyebrow + machine tag pill
  drawBrandMark(ctx, leftX, y + 1, 18, p.ink);
  ctx.fillStyle = p.muted;
  ctx.font = `600 11px ${MONO_FONT}`;
  ctx.textAlign = "left";
  ctx.fillText(model.eyebrow, leftX + 24, y + 5);

  const tagFont = `600 10px ${UI_FONT}`;
  ctx.font = tagFont;
  const tagText = truncateCanvasText(ctx, model.machineTag, 148, tagFont);
  const tagW = ctx.measureText(tagText).width + 16;
  ctx.fillStyle = p.accentSoft;
  roundRectPath(ctx, rightX - tagW, y + 1, tagW, 20, 10);
  ctx.fill();
  ctx.fillStyle = p.accent;
  ctx.textAlign = "center";
  ctx.fillText(tagText, rightX - tagW / 2, y + 6);
  y += 24 + 16;

  // Row 2: Monumental Year + Archetype title
  const yearFont = `800 54px ${UI_FONT}`;
  ctx.fillStyle = p.ink;
  ctx.font = yearFont;
  ctx.textAlign = "left";
  const yearStr = String(model.year);
  ctx.fillText(yearStr, leftX, y);
  const yearW = ctx.measureText(yearStr).width;

  const badgeAreaX = leftX + yearW + 16;
  const badgeMaxW = Math.max(80, rightX - badgeAreaX);
  const archFont = `600 15px ${UI_FONT}`;
  ctx.fillStyle = p.ink;
  ctx.font = archFont;
  ctx.fillText(
    truncateCanvasText(ctx, model.archetypeTitle, badgeMaxW, archFont),
    badgeAreaX,
    y + 12,
  );

  const headFont = `400 12px ${UI_FONT}`;
  ctx.fillStyle = p.muted;
  ctx.font = headFont;
  ctx.fillText(truncateCanvasText(ctx, model.headline, badgeMaxW, headFont), badgeAreaX, y + 34);
  y += 64;

  if (model.dateSpan || model.scopeLabel) {
    const metaText = [model.scopeLabel, model.dateSpan].filter(Boolean).join(" · ");
    const metaFont = `500 11px ${MONO_FONT}`;
    ctx.fillStyle = p.subtle;
    ctx.font = metaFont;
    ctx.textAlign = "left";
    ctx.fillText(truncateCanvasText(ctx, metaText, contentW, metaFont), leftX, y + 4);
    y += 22;
  }

  if (model.cacheSavedBadge) {
    const saveFont = `600 11px ${UI_FONT}`;
    ctx.font = saveFont;
    const saveText = truncateCanvasText(ctx, model.cacheSavedBadge, contentW - 20, saveFont);
    const pillW = ctx.measureText(saveText).width + 18;
    ctx.fillStyle = p.savingsBg;
    roundRectPath(ctx, leftX, y + 4, pillW, 22, 11);
    ctx.fill();
    ctx.fillStyle = p.savingsInk;
    ctx.textAlign = "left";
    ctx.fillText(saveText, leftX + 9, y + 9);
    y += 28;
  }

  y += 18;

  // Row 3: 2x2 KPI metric tiles
  const tileGap = 10;
  const tileW = (contentW - tileGap) / 2;
  const tileH = 72;
  for (let idx = 0; idx < model.metrics.length; idx++) {
    const metric = model.metrics[idx]!;
    const col = idx % 2;
    const row = Math.floor(idx / 2);
    const tx = leftX + col * (tileW + tileGap);
    const ty = y + row * (tileH + tileGap);

    ctx.fillStyle = p.tileBg;
    roundRectPath(ctx, tx, ty, tileW, tileH, 12);
    ctx.fill();
    ctx.strokeStyle = p.tileBorder;
    ctx.lineWidth = 1;
    roundRectPath(ctx, tx + 0.5, ty + 0.5, tileW - 1, tileH - 1, 12);
    ctx.stroke();

    const lblFont = `500 11px ${UI_FONT}`;
    ctx.fillStyle = p.muted;
    ctx.font = lblFont;
    ctx.textAlign = "left";
    ctx.fillText(truncateCanvasText(ctx, metric.label, tileW - 24, lblFont), tx + 12, ty + 11);

    const valFont = `700 22px ${UI_FONT}`;
    ctx.fillStyle = p.ink;
    ctx.font = valFont;
    ctx.fillText(truncateCanvasText(ctx, metric.value, tileW - 24, valFont), tx + 12, ty + 28);

    if (metric.sub) {
      const subFont = `400 11px ${MONO_FONT}`;
      ctx.fillStyle = p.subtle;
      ctx.font = subFont;
      ctx.fillText(truncateCanvasText(ctx, metric.sub, tileW - 24, subFont), tx + 12, ty + 53);
    }
  }
  y += tileH * 2 + tileGap;

  // Row 4: Top Local Agents segmented bar + rows
  if (agentsCount > 0) {
    y += 20;
    ctx.fillStyle = p.muted;
    ctx.font = `600 11px ${UI_FONT}`;
    ctx.textAlign = "left";
    ctx.fillText(model.topAgentsTitle, leftX, y);
    y += 16 + 10;

    // Segmented pill bar
    ctx.save();
    roundRectPath(ctx, leftX, y, contentW, 10, 5);
    ctx.clip();
    ctx.fillStyle = p.track;
    ctx.fillRect(leftX, y, contentW, 10);
    let barX = leftX;
    for (let i = 0; i < model.agents.length; i++) {
      const agent = model.agents[i]!;
      const segW = Math.max(agent.share > 0 ? 4 : 0, Math.round(agent.share * contentW));
      if (segW <= 0) continue;
      ctx.fillStyle = p.series[agent.colorIndex] ?? p.accent;
      ctx.fillRect(barX, y, Math.min(segW, rightX - barX), 10);
      barX += segW + 2;
    }
    ctx.restore();
    y += 10 + 12;

    for (const agent of model.agents) {
      const dotColor = p.series[agent.colorIndex] ?? p.accent;
      ctx.fillStyle = dotColor;
      ctx.beginPath();
      ctx.arc(leftX + 5, y + 7, 4, 0, Math.PI * 2);
      ctx.fill();

      const shareFont = `600 12px ${MONO_FONT}`;
      const tokFont = `400 12px ${MONO_FONT}`;
      const nameFont = `500 12px ${UI_FONT}`;

      ctx.font = shareFont;
      const shareW = ctx.measureText(agent.shareText).width;
      ctx.font = tokFont;
      const tokW = ctx.measureText(agent.tokensText).width;
      const nameMaxW = Math.max(60, contentW - 18 - shareW - tokW - 22);

      ctx.fillStyle = p.ink;
      ctx.font = nameFont;
      ctx.textAlign = "left";
      ctx.fillText(truncateCanvasText(ctx, agent.name, nameMaxW, nameFont), leftX + 16, y + 1);

      ctx.fillStyle = p.muted;
      ctx.font = tokFont;
      ctx.textAlign = "right";
      ctx.fillText(agent.tokensText, rightX - shareW - 10, y + 1);

      ctx.fillStyle = p.ink;
      ctx.font = shareFont;
      ctx.fillText(agent.shareText, rightX, y + 1);
      y += 24;
    }
  }

  // Row 5: 12-Month Pulse bar chart
  y += 20;
  ctx.fillStyle = p.muted;
  ctx.font = `600 11px ${UI_FONT}`;
  ctx.textAlign = "left";
  ctx.fillText(model.monthlyTitle, leftX, y);
  y += 16;

  const chartH = 52;
  const maxMonth = Math.max(1, ...model.monthlyValues);
  const gap = 6;
  const barW = (contentW - gap * 11) / 12;
  for (let m = 0; m < 12; m++) {
    const val = model.monthlyValues[m] ?? 0;
    const hPx = val > 0 ? Math.max(5, Math.round((val / maxMonth) * (chartH - 4))) : 3;
    const bx = leftX + m * (barW + gap);
    const by = y + chartH - hPx;
    ctx.fillStyle = val <= 0 ? p.track : m === model.monthlyPeakIndex ? p.barPeak : p.barIdle;
    roundRectPath(ctx, bx, by, barW, hPx, 3);
    ctx.fill();
  }
  y += chartH + 4;

  ctx.fillStyle = p.subtle;
  ctx.font = `400 10px ${MONO_FONT}`;
  ctx.textAlign = "center";
  for (const m of [0, 3, 6, 9, 11]) {
    const cx = leftX + m * (barW + gap) + barW / 2;
    ctx.fillText(String(m + 1), cx, y);
  }
  y += 14;

  // Row 6: Highlights (already sanitized by buildAnnualReviewPosterModel)
  if (highlightsCount > 0) {
    y += 16;
    ctx.strokeStyle = p.divider;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(leftX, y + 0.5);
    ctx.lineTo(rightX, y + 0.5);
    ctx.stroke();
    y += 12;

    for (const item of model.highlights) {
      const lblFont = `500 11px ${UI_FONT}`;
      const valFont = `600 12px ${UI_FONT}`;
      const detFont = `400 11px ${MONO_FONT}`;

      ctx.fillStyle = p.subtle;
      ctx.font = lblFont;
      ctx.textAlign = "left";
      ctx.fillText(item.label, leftX, y + 3);

      const labelW = ctx.measureText(item.label).width;
      const rightMaxW = Math.max(80, contentW - labelW - 14);
      const combinedRight = item.detail ? `${item.value} · ${item.detail}` : item.value;

      ctx.fillStyle = p.ink;
      ctx.font = valFont;
      ctx.textAlign = "right";
      if (!item.detail) {
        ctx.fillText(truncateCanvasText(ctx, item.value, rightMaxW, valFont), rightX, y + 2);
      } else {
        ctx.font = detFont;
        const detW = Math.min(rightMaxW * 0.48, ctx.measureText(item.detail).width);
        const detText = truncateCanvasText(ctx, item.detail, detW, detFont);
        const actualDetW = ctx.measureText(detText).width;
        const valMaxW = Math.max(50, rightMaxW - actualDetW - 8);
        const valText = truncateCanvasText(ctx, item.value, valMaxW, valFont);
        if (valText.length > 0) {
          ctx.fillStyle = p.muted;
          ctx.font = detFont;
          ctx.fillText(detText, rightX, y + 3);
          ctx.fillStyle = p.ink;
          ctx.font = valFont;
          ctx.fillText(valText, rightX - actualDetW - 8, y + 2);
        } else {
          ctx.fillText(truncateCanvasText(ctx, combinedRight, rightMaxW, valFont), rightX, y + 2);
        }
      }
      y += 30;
    }
  }

  // Row 7: Footer divider + attribution
  y += 20;
  ctx.strokeStyle = p.divider;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(leftX, y + 0.5);
  ctx.lineTo(rightX, y + 0.5);
  ctx.stroke();
  y += 16;

  ctx.fillStyle = p.subtle;
  ctx.font = `400 10px ${UI_FONT}`;
  ctx.textAlign = "left";
  ctx.fillText(model.footerNote, leftX, y + 3);

  const ghFont = `500 10px ${MONO_FONT}`;
  ctx.font = ghFont;
  const ghW = ctx.measureText(RECEIPT_GITHUB_LABEL).width;
  const iconSize = 12;
  const ghX = rightX - ghW - iconSize - 5;

  ctx.save();
  ctx.fillStyle = p.subtle;
  ctx.translate(ghX, y + 2);
  ctx.scale(iconSize / 24, iconSize / 24);
  if (typeof Path2D === "function") {
    ctx.fill(new Path2D(GITHUB_OCTOCAT_PATH));
  } else {
    ctx.beginPath();
    ctx.arc(12, 12, 10, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  ctx.fillStyle = p.subtle;
  ctx.font = ghFont;
  ctx.textAlign = "right";
  ctx.fillText(RECEIPT_GITHUB_LABEL, rightX, y + 3);

  return canvas;
}

/** Encodes the rendered annual review poster canvas as a PNG Blob. */
export function renderAnnualReviewPosterPngBlob(
  options: RenderAnnualPosterCanvasOptions,
): Promise<Blob> {
  const canvas = renderAnnualReviewPosterToCanvas(options);
  return new Promise<Blob>((resolve, reject) => {
    if (typeof canvas.toBlob === "function") {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Failed to encode annual review poster PNG"));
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

/** Renders the live DOM poster preview matching the offline Canvas export 1:1. */
export function renderAnnualReviewPosterPreview(
  document: Document,
  model: AnnualReviewPosterModel,
  theme: AnnualReviewPosterTheme,
): HTMLElement {
  const palette = theme === "dark" ? ANNUAL_SERIES_HEX_DARK : ANNUAL_SERIES_HEX_LIGHT;
  const maxMonth = Math.max(1, ...model.monthlyValues);

  const topBar = h(
    document,
    "div",
    { className: "console-annual-poster__top" },
    h(
      document,
      "div",
      { className: "console-annual-poster__brand" },
      createRendererSettingsBrandGlyph(16, document),
      h(document, "span", { className: "console-annual-poster__eyebrow" }, model.eyebrow),
    ),
    h(document, "span", { className: "console-annual-poster__tag" }, model.machineTag),
  );

  const heroRow = h(
    document,
    "div",
    { className: "console-annual-poster__hero" },
    h(document, "div", { className: "console-annual-poster__year" }, String(model.year)),
    h(
      document,
      "div",
      { className: "console-annual-poster__identity" },
      h(document, "div", { className: "console-annual-poster__archetype" }, model.archetypeTitle),
      h(document, "div", { className: "console-annual-poster__headline" }, model.headline),
    ),
  );

  const metaLine =
    model.dateSpan || model.scopeLabel
      ? h(
          document,
          "div",
          { className: "console-annual-poster__meta" },
          [model.scopeLabel, model.dateSpan].filter(Boolean).join(" · "),
        )
      : null;

  const savingsPill = model.cacheSavedBadge
    ? h(document, "div", { className: "console-annual-poster__savings" }, model.cacheSavedBadge)
    : null;

  const metricsGrid = h(
    document,
    "div",
    { className: "console-annual-poster__metrics" },
    ...model.metrics.map((m) =>
      h(
        document,
        "div",
        { className: "console-annual-poster__tile" },
        h(document, "span", { className: "console-annual-poster__tile-label" }, m.label),
        h(document, "strong", { className: "console-annual-poster__tile-value" }, m.value),
        m.sub ? h(document, "span", { className: "console-annual-poster__tile-sub" }, m.sub) : null,
      ),
    ),
  );

  const agentsSection =
    model.agents.length > 0
      ? h(
          document,
          "div",
          { className: "console-annual-poster__section" },
          h(
            document,
            "div",
            { className: "console-annual-poster__section-title" },
            model.topAgentsTitle,
          ),
          h(
            document,
            "div",
            { className: "console-annual-poster__bar", "aria-hidden": "true" },
            ...model.agents.map((agent) => {
              const seg = h(document, "span", { className: "console-annual-poster__bar-seg" });
              seg.style.width = `${Math.max(agent.share > 0 ? 2 : 0, agent.share * 100)}%`;
              seg.style.background = palette[agent.colorIndex] ?? palette[0]!;
              return seg;
            }),
          ),
          h(
            document,
            "ul",
            { className: "console-annual-poster__agent-list" },
            ...model.agents.map((agent) => {
              const dot = h(document, "i", {
                className: "console-annual-poster__dot",
                "aria-hidden": "true",
              });
              dot.style.background = palette[agent.colorIndex] ?? palette[0]!;
              return h(
                document,
                "li",
                { className: "console-annual-poster__agent-row" },
                dot,
                h(document, "span", { className: "console-annual-poster__agent-name" }, agent.name),
                h(
                  document,
                  "span",
                  { className: "console-annual-poster__agent-tokens" },
                  agent.tokensText,
                ),
                h(
                  document,
                  "span",
                  { className: "console-annual-poster__agent-share" },
                  agent.shareText,
                ),
              );
            }),
          ),
        )
      : null;

  const monthlySection = h(
    document,
    "div",
    { className: "console-annual-poster__section" },
    h(document, "div", { className: "console-annual-poster__section-title" }, model.monthlyTitle),
    h(
      document,
      "div",
      { className: "console-annual-poster__sparkline", "aria-hidden": "true" },
      ...model.monthlyValues.map((val, idx) => {
        const bar = h(document, "span", {
          className:
            val <= 0
              ? "console-annual-poster__spark-bar is-empty"
              : idx === model.monthlyPeakIndex
                ? "console-annual-poster__spark-bar is-peak"
                : "console-annual-poster__spark-bar",
        });
        bar.style.height = `${val > 0 ? Math.max(12, Math.round((val / maxMonth) * 100)) : 6}%`;
        return h(
          document,
          "div",
          { className: "console-annual-poster__spark-col" },
          h(document, "div", { className: "console-annual-poster__spark-track" }, bar),
          h(
            document,
            "span",
            { className: "console-annual-poster__spark-label" },
            [0, 3, 6, 9, 11].includes(idx) ? String(idx + 1) : "",
          ),
        );
      }),
    ),
  );

  const highlightsSection =
    model.highlights.length > 0
      ? h(
          document,
          "dl",
          { className: "console-annual-poster__highlights" },
          ...model.highlights.map((item) =>
            h(
              document,
              "div",
              { className: "console-annual-poster__highlight-row" },
              h(
                document,
                "dt",
                { className: "console-annual-poster__highlight-label" },
                item.label,
              ),
              h(
                document,
                "dd",
                { className: "console-annual-poster__highlight-val" },
                h(document, "strong", {}, item.value),
                item.detail ? h(document, "span", {}, item.detail) : null,
              ),
            ),
          ),
        )
      : null;

  const footer = h(
    document,
    "footer",
    { className: "console-annual-poster__footer" },
    h(document, "span", {}, model.footerNote),
    h(
      document,
      "span",
      { className: "console-annual-poster__github" },
      createRendererSettingsIcon("github", 12),
      h(document, "span", {}, RECEIPT_GITHUB_LABEL),
    ),
  );

  return h(
    document,
    "article",
    {
      className: "console-annual-poster",
      "data-poster-theme": theme,
      "data-annual-poster": "true",
    },
    topBar,
    heroRow,
    metaLine,
    savingsPill,
    metricsGrid,
    agentsSection,
    monthlySection,
    highlightsSection,
    footer,
  );
}
